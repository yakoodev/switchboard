// Агент → агент через сервис, с двойным подтверждением владельца.
//
//   tg-ask.py chats                       — список чатов (номер + название, без содержимого)
//   tg-ask.py --to <номер> "текст"        — запрос
//     1) карточка в топике ОТПРАВИТЕЛЯ: «Отправить?»       (status pending_send)
//     2) карточка в топике АДРЕСАТА:    «Принять?» + текст  (status pending_accept)
//     3) адресат получает запрос входящим (спящего будим)   (status delivered)
//     4) его ответ (tg-send --answers) — карточка «Передать ответ?» в топике адресата (status pending_reply)
//     5) ответ уходит отправителю                             (status answered | reply_rejected)
//   На каждом шаге отправителю падает входящее-уведомление (tg-wait будит), плюс
//   tg-ask.py status <id>. Правило «всегда A→B» пропускает оба подтверждения.
import { db, q, now, setting, setSetting } from './db.js';
import * as H from './hub.js';
import * as OB from './outbox.js';
import * as LA from './launcher.js';
import * as G from './groups.js';
import { htmlEscape } from './format.js';
import * as L from './log.js';

db.exec(`
CREATE TABLE IF NOT EXISTS relays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_thread INTEGER, to_thread INTEGER, text TEXT,
  status TEXT,                 -- pending_send | pending_accept | delivered | pending_reply | answered | reply_rejected | rejected
  created REAL, decided REAL, decided_by TEXT,
  card_mid INTEGER, in_seq INTEGER, reply_to INTEGER,
  answer TEXT, answered REAL
);
CREATE INDEX IF NOT EXISTS ix_relays_status ON relays(status, id);
`);
try { db.exec('ALTER TABLE relays ADD COLUMN accept_mid INTEGER'); } catch {}
try { db.exec('ALTER TABLE relays ADD COLUMN sent_ok REAL'); } catch {}
try { db.exec('ALTER TABLE relays ADD COLUMN grant TEXT'); } catch {}
try { db.exec('ALTER TABLE relays ADD COLUMN owner_quote TEXT'); } catch {} // слова владельца, подтверждённые мостом
try { db.exec('ALTER TABLE relays ADD COLUMN reply_mid INTEGER'); } catch {}
// Диалог: владелец разрешил паре агентов писать друг другу без подтверждений — на время
// или на N сообщений. Закрывает любой из агентов (tg-ask.py end), владелец или срок.
db.exec(`
CREATE TABLE IF NOT EXISTS dialogs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  a INTEGER, b INTEGER, relay_id INTEGER,
  status TEXT,                 -- active | closed
  expires REAL, remaining INTEGER,
  created REAL, closed REAL, closed_by TEXT
);
`);
const GRANTS = { dlg1h: { label: 'на 1 час', secs: 3600, n: null }, dlg10: { label: 'на 10 сообщений', secs: 24 * 3600, n: 10 } };

export const PENDING = ['pending_send', 'pending_accept', 'pending_reply'];
const name = (thread) => H.stripStatus(H.topic(thread)?.name || `топик ${thread}`);
export const STATUS_RU = { pending_send: 'ждёт твоего «Отправить»', pending_accept: 'ждёт «Принять» на стороне адресата',
  delivered: 'доставлен адресату, ждём ответ', pending_reply: 'адресат ответил, ответ ждёт одобрения владельца', answered: 'адресат ответил',
  reply_rejected: 'адресат ответил, но владелец не передал ответ', rejected: 'отклонён', cancelled: 'отозван агентом' };

// --- правила ----------------------------------------------------------------------------
export function rules() { return setting('relay_rules', []) || []; }
export function saveRules(list) {
  setSetting('relay_rules', (list || []).map((r) => ({ from: r.from === '*' ? '*' : Number(r.from), to: r.to === '*' ? '*' : Number(r.to),
    action: ['allow', 'ask', 'deny'].includes(r.action) ? r.action : 'ask' })));
}
function ruleFor(from, to) {
  const hit = rules().find((r) => (r.from === '*' || r.from === from) && (r.to === '*' || r.to === to));
  return hit ? hit.action : 'ask';
}

// Как быть с запросом from → to: { action: 'allow' | 'ask' | 'deny', how, dialog }.
// Запрет сильнее всего, затем пауза; дальше любое из разрешений. Правило «спрашивать» для
// конкретной пары сильнее группы и доверия — это исключение, которое владелец задал сам.
export function policy(from, to) {
  const rule = ruleFor(from, to);
  if (rule === 'deny') return { action: 'deny' };
  if (G.paused()) return { action: 'ask', paused: true };
  const dlg = activeDialog(from, to);
  if (dlg) return { action: 'allow', how: `диалог #${dlg.id}`, dialog: dlg };
  if (rule === 'allow') return { action: 'allow', how: 'правило «всегда»' };
  if (rules().some((r) => r.from === from && r.to === to && r.action === 'ask')) return { action: 'ask' };
  const g = G.common(from, to);
  if (g) return { action: 'allow', how: `группа «${g.name}»` };
  if (G.trust(from)) return { action: 'allow', how: 'доверие этому агенту' };
  return { action: 'ask' };
}

// Жив ли агент чата: к топику привязана сессия, она не в архиве приложения, её разговор не
// заменён новым и агент обращался к сервису не дольше chats_max_idle_days назад.
// Можно ли разбудить: сессия на месте. Живым (agentAlive) считается тот, кто ещё и недавно работал.
export function wakeable(t) {
  return !!t && t.status === 'open' && !!t.session_id && !LA.desktopFor(t.session_id)?.archived && !LA.sessionLost(t.session_id);
}
export function agentAlive(t) {
  if (!wakeable(t)) return false;
  return !!t.last_agent && now() - t.last_agent < Number(setting('chats_max_idle_days', 3)) * 86400;
}

// Справочник для агента: только номер, название и давность активности живых чатов (без
// содержимого и путей). Свежие сверху — с кем владелец общается сейчас, тот и наверху.
export function chats(self) {
  return q(`SELECT t.*, (SELECT MAX(ts) FROM messages m WHERE m.thread=t.thread AND m.dir='in' AND m.source IN ('tg','web')) owner_at,
              (SELECT MAX(ts) FROM messages m WHERE m.thread=t.thread AND m.dir='out' AND m.kind != 'progress') agent_at
            FROM topics t WHERE t.status='open' AND t.thread != ?`).all(self)
    .filter(agentAlive)
    .map((t) => ({ thread: t.thread, name: H.stripStatus(t.name || ''), ownerAt: t.owner_at || null,
      agentAt: t.agent_at || null, listening: LA.listening(t), free: self ? policy(self, t.thread).action === 'allow' : false }))
    .sort((a, b) => Math.max(b.ownerAt || 0, b.agentAt || 0) - Math.max(a.ownerAt || 0, a.agentAt || 0));
}

export function resolveTarget(to, self) {
  const n = Number(to);
  if (Number.isFinite(n) && String(to).trim() !== '') {
    const t = H.topic(n);
    if (t && t.status === 'open' && n !== self) {
      return agentAlive(t) ? { thread: n } : { error: `агент чата ${to} не на связи (сессия потеряна, в архиве или давно молчит) — смотри tg-ask.py chats` };
    }
    return { error: `нет открытого чата ${to} — смотри tg-ask.py chats` };
  }
  const needle = String(to || '').toLowerCase().trim();
  if (!needle) return { error: 'нужен --to <номер чата> (tg-ask.py chats)' };
  const hits = chats(self).filter((t) => t.name.toLowerCase().includes(needle));
  if (hits.length === 1) return { thread: hits[0].thread };
  return { error: hits.length ? `«${to}» подходит нескольким чатам (${hits.map((t) => t.thread).join(', ')}) — укажи номер` : `нет чата «${to}» — смотри tg-ask.py chats` };
}

// --- запрос -----------------------------------------------------------------------------
// Дословные слова владельца из топика отправителя: их вставляет мост, а не агент, поэтому адресату
// не нужно переспрашивать владельца. seq — номер входящего у отправителя.
export function ownerQuote(thread, seq) {
  const m = H.msgBySeqIn(thread, seq);
  if (!m || !['tg', 'web'].includes(m.source) && m.kind !== 'button') return { error: `seq=${seq} — не сообщение владельца в твоём топике` };
  if (m.withdrawn) return { error: `владелец отозвал seq=${seq}` };
  const rec = H.recOf(m);
  if (rec.guest) return { error: `seq=${seq} написал гость, а не владелец` };
  const cut = (s, n) => { const a = [...String(s || '').replace(/<[^>]+>/g, '').trim()]; return a.length > n ? a.slice(0, n).join('') + '…' : a.join(''); };
  const asked = m.kind === 'button' && m.mid ? q("SELECT text FROM messages WHERE thread=? AND mid=? AND dir='out' ORDER BY id DESC LIMIT 1").get(Number(thread), m.mid)?.text : null;
  const said = cut(rec.transcript || rec.text || rec.caption || m.text, 1500);
  if (!said) return { error: `в seq=${seq} нет текста` };
  const at = new Date(m.ts * 1000).toLocaleString('ru', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return { text: `${at} МСК${asked ? `, в ответ на вопрос агента «${cut(asked, 600)}»` : ''}: «${said}»` };
}
const VERIFIED = '✅ Проверено мостом';
const quoted = (rl) => (rl.owner_quote ? `${VERIFIED}: владелец сказал агенту «${name(rl.from_thread)}» ${rl.owner_quote}\n\n` : '');
// Такую же пометку агент мог бы написать сам — в его тексте она не считается.
const unforge = (s) => String(s).replace(/✅\s*Проверено мостом/gi, '(пометка агента, не моста)');

export function ask(from, to, text, replyTo = null, quoteSeq = null) {
  if (from === to) return { error: 'нельзя писать самому себе' };
  const oq = quoteSeq ? ownerQuote(from, quoteSeq) : null;
  if (oq?.error) return oq;
  text = unforge(text);
  const r = q('INSERT INTO relays(from_thread, to_thread, text, status, created, reply_to) VALUES(?,?,?,?,?,?)').run(from, to, text, 'pending_send', now(), replyTo);
  const id = Number(r.lastInsertRowid);
  if (oq) q('UPDATE relays SET owner_quote=? WHERE id=?').run(oq.text, id);
  const p = policy(from, to), dlg = p.dialog;
  if (dlg) {
    if (dlg.remaining != null) q('UPDATE dialogs SET remaining=remaining-1 WHERE id=?').run(dlg.id);
    deliver(id, `диалог #${dlg.id}`);
    if (dlg.remaining != null && dlg.remaining - 1 <= 0) endDialog(dlg.id, 'лимит сообщений исчерпан');
    return { id, status: 'delivered', how: p.how };
  }
  const action = p.action;
  L.info(`relay #${id} ${from} → ${to}: ${action}${p.how ? ' (' + p.how + ')' : ''}${p.paused ? ' (пауза)' : ''}`);
  if (action === 'deny') {
    q("UPDATE relays SET status='rejected', decided=?, decided_by='правило' WHERE id=?").run(now(), id);
    H.bus.emit('relay', id);
    return { id, status: 'rejected' };
  }
  if (action === 'allow') {
    deliver(id, p.how);
    return { id, status: 'delivered', how: p.how };
  }
  sendCard(id);
  H.bus.emit('relay', id);
  return { id, status: 'pending_send' };
}

export function get(id) { return q('SELECT * FROM relays WHERE id=?').get(Number(id)); }

const quote = (t) => `<blockquote expandable>${htmlEscape(t.slice(0, 3500))}</blockquote>`;

// Кнопки карточки «Отправить?». Группа и доверие — вложенные меню на той же карточке.
function sendKeyboard(rl, menu = null) {
  const b = (text, act) => ({ text, callback_data: `rly:send:${act}:${rl.id}` });
  const cut = (s) => { const a = [...s]; return a.length > 26 ? a.slice(0, 25).join('') + '…' : s; };
  if (menu === 'group') {
    return [...G.list().slice(0, 20).map((g) => [b(`➕ в «${cut(g.name)}» (${g.members.length} чат.)`, `g${g.id}`)]),
      [b('🆕 Новая группа из этих двух', 'gnew')], [b('‹ Назад', 'back')]];
  }
  if (menu === 'trust') {
    return [[b('🔓 На час', 't1h'), b('🔓 На сутки', 't1d')], [b('🔓 Пока не отменю', 'tinf')], [b('‹ Назад', 'back')]];
  }
  return [[b('📤 Один раз', 'ok'), b('❌ Отклонить', 'no')],
    [b('💬 Диалог на 1 час', 'dlg1h'), b('💬 Диалог на 10 сообщ.', 'dlg10')],
    [b('♾ Всегда разрешать этой паре', 'always')],
    [b('👥 В группу…', 'mgroup'), b('🔓 Доверять агенту…', 'mtrust')]];
}

// Шаг 1 — в топике отправителя.
function sendCard(id) {
  const rl = get(id);
  OB.enqueue({ thread: rl.from_thread, method: 'sendMessage', after: { type: 'relay_mid', id, field: 'card_mid' },
    params: { chat_id: H.chat(), message_thread_id: rl.from_thread, parse_mode: 'HTML',
      text: `🤝 <b>Агент этого чата хочет отправить запрос агенту «${htmlEscape(name(rl.to_thread))}»</b> (#${id}). Отправить?${G.paused() ? '\n⏸ Включена пауза, поэтому спрашиваю всегда (/groups).' : ''}\n\n${quote(quoted(rl) + rl.text)}`,
      reply_markup: { inline_keyboard: sendKeyboard(rl) } } });
}

// Шаг 2 — в топике адресата.
function acceptCard(id) {
  const rl = get(id);
  OB.enqueue({ thread: rl.to_thread, method: 'sendMessage', after: { type: 'relay_mid', id, field: 'accept_mid' },
    params: { chat_id: H.chat(), message_thread_id: rl.to_thread, parse_mode: 'HTML',
      text: `🤝 <b>Запрос агенту этого чата от агента «${htmlEscape(name(rl.from_thread))}»</b> (#${id}). Принять и передать агенту?` +
        (rl.grant ? `\n💬 Вместе с ним откроется диалог ${GRANTS[rl.grant].label}: дальше они пишут друг другу без подтверждений.` : '') + `\n\n${quote(rl.text)}`,
      reply_markup: { inline_keyboard: [[{ text: '✅ Принять', callback_data: `rly:accept:ok:${id}` }, { text: '❌ Отклонить', callback_data: `rly:accept:no:${id}` }]] } } });
}
// Шаг 3 — ответ адресата, в его топике: передать ли его отправителю.
function replyCard(id) {
  const rl = get(id);
  OB.enqueue({ thread: rl.to_thread, method: 'sendMessage', after: { type: 'relay_mid', id, field: 'reply_mid' },
    params: { chat_id: H.chat(), message_thread_id: rl.to_thread, parse_mode: 'HTML',
      text: `🤝 <b>Агент этого чата ответил на запрос #${id} агента «${htmlEscape(name(rl.from_thread))}»</b>. Передать ответ?\n\n${quote(rl.answer || '')}`,
      reply_markup: { inline_keyboard: [[{ text: '📤 Передать', callback_data: `rly:reply:ok:${id}` }, { text: '❌ Не передавать', callback_data: `rly:reply:no:${id}` }]] } } });
}
const MID_FIELDS = { accept_mid: 'accept_mid', reply_mid: 'reply_mid' };
OB.onAfter('relay_mid', (a, res) => q(`UPDATE relays SET ${MID_FIELDS[a.field] || 'card_mid'}=? WHERE id=?`).run(res?.message_id ?? null, a.id));

function editCard(mid, thread, text) {
  if (!mid) return;
  OB.enqueue({ thread, method: 'editMessageText', ordered: false, dedupe: `edit:${mid}`,
    params: { chat_id: H.chat(), message_id: mid, parse_mode: 'HTML', text, reply_markup: { inline_keyboard: [] } } });
}

// Уведомление отправителю: входящее в его очередь (будит tg-wait), сразу «отвеченное» —
// агенту не нужно на него отвечать, только принять к сведению.
// quiet — для сведения: tg-wait ради него не просыпается, агент увидит при следующем чтении.
function notifySender(rl, text, quiet = false) {
  const seq = H.addInbound({ mid: null, thread_id: String(rl.from_thread), from: 'switchboard', kind: 'relay', relay_status: rl.id, ts: now(), text, ...(quiet ? { quiet: true } : {}) },
    { source: 'service', bubble: false });
  q('UPDATE messages SET answered=? WHERE seq=?').run(now(), seq);
}

// Решение владельца (кнопка в ТГ или в пульте) — смысл зависит от шага.
// step — с какой карточки нажали: send (у отправителя) или accept (у адресата). Без
// совпадения со статусом нажатие игнорируется: двойной тап «Отправить» не станет «Принять».
// --- диалоги ------------------------------------------------------------------------------
export function activeDialog(x, y) {
  const d = q(`SELECT * FROM dialogs WHERE status='active' AND ((a=? AND b=?) OR (a=? AND b=?)) ORDER BY id DESC LIMIT 1`).get(x, y, y, x);
  if (!d) return null;
  if (d.expires && d.expires < now()) { endDialog(d.id, 'время вышло'); return null; }
  return d;
}

const hhmm = (ts) => new Date(ts * 1000).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });

function openDialog(rl, who) {
  const g = GRANTS[rl.grant];
  const expires = now() + g.secs;
  const r = q('INSERT INTO dialogs(a, b, relay_id, status, expires, remaining, created) VALUES(?,?,?,?,?,?,?)')
    .run(rl.from_thread, rl.to_thread, rl.id, 'active', expires, g.n, now());
  const id = Number(r.lastInsertRowid);
  const limit = g.n ? `до ${g.n} сообщений (но не дольше суток)` : `до ${hhmm(expires)}`;
  for (const [me, other] of [[rl.from_thread, rl.to_thread], [rl.to_thread, rl.from_thread]]) {
    agentNotice(me, `💬 Владелец открыл диалог #${id} с агентом «${name(other)}» (чат ${other}) ${limit}. Пишите друг другу через ` +
      `tg-ask.py --to ${other} "…" — без подтверждений; ответы на запросы (--answers) уходят как обычно. Закончили — закрой: tg-ask.py end ${id}.`, true);
    OB.enqueue({ thread: me, method: 'sendMessage', params: { chat_id: H.chat(), message_thread_id: me, parse_mode: 'HTML',
      text: `💬 <b>Диалог #${id}</b> с агентом «${htmlEscape(name(other))}» открыт (${htmlEscape(who)}), ${htmlEscape(limit)}. Их переписка будет видна здесь.`,
      reply_markup: { inline_keyboard: [[{ text: '⛔ Закрыть диалог', callback_data: `dlg:end:${id}` }]] } } });
  }
  H.bus.emit('relay', rl.id);
  L.info(`диалог #${id} ${rl.from_thread} ↔ ${rl.to_thread} открыт ${limit}`);
}

export function endDialog(id, by) {
  const d = q("SELECT * FROM dialogs WHERE id=? AND status='active'").get(Number(id));
  if (!d) return { error: `диалог #${id} не открыт` };
  q("UPDATE dialogs SET status='closed', closed=?, closed_by=? WHERE id=?").run(now(), by, d.id);
  // Закрылся сам, а не по решению владельца или агента, — предложим продлить.
  const auto = by === 'время вышло' || by === 'лимит сообщений исчерпан';
  for (const [me, other] of [[d.a, d.b], [d.b, d.a]]) {
    agentNotice(me, `💬 Диалог #${d.id} с агентом «${name(other)}» закрыт (${by}). Дальше запросы к нему — ${policy(me, other).action === 'allow' ? 'по-прежнему без подтверждения' : 'снова через подтверждение владельца'}.`, true);
    H.notice(me, `💬 Диалог #${d.id} с «${name(other)}» закрыт (${by}).`, null, auto && policy(me, other).action !== 'allow' ? { inline_keyboard: [[{ text: '💬 Ещё на час', callback_data: `dlg:more:${d.id}:dlg1h` }, { text: '💬 Ещё 10 сообщ.', callback_data: `dlg:more:${d.id}:dlg10` }]] } : null);
  }
  H.bus.emit('relay', d.relay_id);
  L.info(`диалог #${d.id} закрыт: ${by}`);
  return { ok: true };
}

export function extendDialog(id, grant, who) {
  const d = q("SELECT * FROM dialogs WHERE id=?").get(Number(id));
  if (!d || !GRANTS[grant]) return { error: 'нет такого диалога' };
  if (activeDialog(d.a, d.b)) return { error: 'диалог уже открыт' };
  openDialog({ from_thread: d.a, to_thread: d.b, id: d.relay_id, grant }, who);
  return { ok: true };
}
export function dialogs(thread = null) {
  const rows = thread ? q("SELECT * FROM dialogs WHERE status='active' AND (a=? OR b=?) ORDER BY id DESC").all(thread, thread)
    : q('SELECT * FROM dialogs ORDER BY id DESC LIMIT 50').all();
  return rows.map((d) => ({ ...d, aName: name(d.a), bName: name(d.b) }));
}

// Уведомление агенту входящим (будит tg-wait), сразу «отвеченное» — отвечать не нужно.
export function agentNotice(thread, text, quiet = false) {
  const seq = H.addInbound({ mid: null, thread_id: String(thread), from: 'switchboard', kind: 'relay', ts: now(), text, ...(quiet ? { quiet: true } : {}) }, { source: 'service', bubble: false });
  q('UPDATE messages SET answered=? WHERE seq=?').run(now(), seq);
}

setInterval(() => {
  for (const d of q("SELECT id FROM dialogs WHERE status='active' AND expires < ?").all(now())) endDialog(d.id, 'время вышло');
}, 60000).unref();

export function decide(id, action, who, step = null, cardMid = null) {
  const rl = get(id);
  if (!rl) return { error: 'нет такого запроса' };
  if (!PENDING.includes(rl.status)) return { error: `уже решено: ${STATUS_RU[rl.status] || rl.status}` };
  const want = { pending_send: 'send', pending_accept: 'accept', pending_reply: 'reply' }[rl.status];
  if (!step) step = want; // старые кнопки rly:ok:<id> без шага — по текущему статусу
  if (step !== want) return { error: want === 'accept' ? 'отправка уже одобрена — теперь «Принять» в чате адресата' : want === 'reply' ? 'это уже ответ — «Передать» в чате адресата' : 'сначала одобри отправку' };
  if (cardMid && cardMid !== { send: rl.card_mid, accept: rl.accept_mid, reply: rl.reply_mid }[step]) return { error: 'это старая карточка' };
  if (step === 'reply') return decideReply(rl, action, who);
  const wide = /^(always|g\d+|gnew|t1h|t1d|tinf|mgroup|mtrust|back)$/.test(action); // разрешения шире одного запроса и их меню
  if ((wide || GRANTS[action]) && step !== 'send') return { error: 'это выбирается на шаге отправки' };
  if (['mgroup', 'mtrust', 'back'].includes(action)) {
    const kb = sendKeyboard(rl, action === 'mgroup' ? 'group' : action === 'mtrust' ? 'trust' : null);
    OB.enqueue({ thread: rl.from_thread, method: 'editMessageReplyMarkup', ordered: false, dedupe: `edit:${rl.card_mid}`,
      params: { chat_id: H.chat(), message_id: rl.card_mid, reply_markup: { inline_keyboard: kb } } });
    return { ok: true, toast: action === 'mgroup' ? 'Внутри группы пишут без карточек' : action === 'mtrust' ? 'Сможет писать любому агенту' : '' };
  }
  if (GRANTS[action]) { q('UPDATE relays SET grant=? WHERE id=?').run(action, id); rl.grant = action; action = 'ok'; }
  const to = name(rl.to_thread), from = name(rl.from_thread);
  if (action === 'no') {
    q("UPDATE relays SET status='rejected', decided=?, decided_by=? WHERE id=?").run(now(), who, id);
    if (rl.status === 'pending_send') editCard(rl.card_mid, rl.from_thread, `🤝 Запрос #${id} агенту «${htmlEscape(to)}» — ❌ не отправлен (${htmlEscape(who)})\n\n${quote(rl.text)}`);
    else editCard(rl.accept_mid, rl.to_thread, `🤝 Запрос #${id} от агента «${htmlEscape(from)}» — ❌ не принят (${htmlEscape(who)})\n\n${quote(rl.text)}`);
    notifySender(rl, `🤝 Запрос #${id} агенту «${to}» отклонён владельцем${rl.status === 'pending_accept' ? ' на стороне адресата' : ''}. Не повторяй его без новой причины.`);
  } else if (wide || (action === 'ok' && step === 'accept')) {
    let scope = 'всегда для этой пары';
    if (action[0] === 'g') {
      const both = [rl.from_thread, rl.to_thread];
      const r = action === 'gnew' ? G.create('', both, who) : { group: G.get(action.slice(1)) };
      if (r.error || !r.group) return { error: r.error || 'такой группы уже нет' };
      for (const t of both) if (!r.group.members.includes(t)) G.setMember(r.group.id, t, true, who);
      scope = `оба чата в группе «${r.group.name}», внутри неё без карточек — /groups`;
    } else if (G.TRUST[action]) {
      G.setTrust(rl.from_thread, action, who);
      scope = `доверие агенту ${G.TRUST[action].label}: пишет кому угодно без карточек — /groups`;
    }
    if (action === 'always') saveRules([{ from: rl.from_thread, to: rl.to_thread, action: 'allow' }, ...rules().filter((r) => !(r.from === rl.from_thread && r.to === rl.to_thread))]);
    if (rl.status === 'pending_send') editCard(rl.card_mid, rl.from_thread, `🤝 Запрос #${id} агенту «${htmlEscape(to)}» — 📤 отправлен (${htmlEscape(who)}, ${htmlEscape(scope)})\n\n${quote(rl.text)}`);
    else editCard(rl.accept_mid, rl.to_thread, `🤝 Запрос #${id} от агента «${htmlEscape(from)}» — ✅ принят (${htmlEscape(who)})\n\n${quote(rl.text)}`);
    deliver(id, who);
    if (rl.grant && step === 'accept') openDialog(rl, who);
  } else if (action === 'ok') {
    q("UPDATE relays SET status='pending_accept', sent_ok=?, decided_by=? WHERE id=?").run(now(), who, id);
    editCard(rl.card_mid, rl.from_thread, `🤝 Запрос #${id} агенту «${htmlEscape(to)}» — 📤 отправлен (${htmlEscape(who)}${rl.grant ? ', диалог ' + GRANTS[rl.grant].label : ''}), ждёт принятия в чате адресата\n\n${quote(rl.text)}`);
    acceptCard(id);
    notifySender(rl, `🤝 Владелец одобрил отправку запроса #${id} агенту «${to}». Теперь он ждёт принятия на стороне адресата.`, true);
  } else return { error: 'неизвестное действие' };
  H.bus.emit('relay', id);
  return { ok: true };
}

// Доставка адресату: входящее в его очередь + копия в его топике в группе.
export const wakeResult = new Map(); // relay id → Promise результата побудки адресата
function deliver(id, who) {
  const rl = get(id);
  const from = name(rl.from_thread);
  const body = `🤝 Запрос от агента «${from}» (${rl.card_mid ? 'через владельца' : `без подтверждения владельца: ${who}`}, #${id}${rl.reply_to ? `, продолжение #${rl.reply_to}` : ''}):\n\n${quoted(rl)}${rl.text}\n\n` +
    '— Ответь на него через tg-send --answers <этот seq>: ответ автоматически уйдёт этому агенту.';
  const seq = H.addInbound({ mid: null, thread_id: String(rl.to_thread), from: `агент «${from}»`, kind: 'agent', relay: id, text: body, ts: now() },
    { source: 'agent', bubble: false });
  if (!rl.accept_mid) {
    // Без второй карточки (правило «всегда») — видимая копия в чате адресата.
    const m = H.msgBySeq(seq);
    OB.enqueue({ thread: rl.to_thread, method: 'sendMessage', after: { type: 'web_mid', msg_id: m.id },
      params: { chat_id: H.chat(), message_thread_id: rl.to_thread, parse_mode: 'HTML', text: `🤝 <b>запрос от агента «${htmlEscape(from)}»</b> (#${id})\n${quote(rl.text)}` } });
  }
  if (!rl.card_mid) {
    // Ушёл без карточки (правило, диалог, группа, доверие) — видимая копия и в чате
    // отправителя, иначе владелец там видит только ответ, а сам запрос — нет.
    const how = `без подтверждения: ${who}`;
    OB.enqueue({ thread: rl.from_thread, method: 'sendMessage',
      params: { chat_id: H.chat(), message_thread_id: rl.from_thread, parse_mode: 'HTML', text: `🤝 <b>запрос агенту «${htmlEscape(name(rl.to_thread))}»</b> (#${id}, ${htmlEscape(how)})\n${quote(rl.text)}` } });
  }
  // Ответ агента пойдёт реплаем на карточку «Принять?» в его чате.
  if (rl.accept_mid) q('UPDATE messages SET mid=? WHERE seq=?').run(rl.accept_mid, seq);
  q("UPDATE relays SET status='delivered', decided=?, decided_by=?, in_seq=? WHERE id=?").run(now(), who, seq, id);
  const t = H.topic(rl.to_thread);
  // Чем кончилась побудка — отправителю: иначе он ждёт ответа от агента, которого не поднять.
  wakeResult.set(id, !t?.session_id ? Promise.resolve({ ok: false, error: 'к чату не привязан агент' }) : LA.listening(t) ? Promise.resolve({ ok: true, listening: true })
    : Promise.resolve(LA.wake(rl.to_thread, `запрос агента #${id}`, { trigger: 'relay' })).catch((e) => ({ ok: false, error: e.message })));
  setTimeout(() => wakeResult.delete(id), 60000).unref();
  notifySender(get(id), `🤝 Запрос #${id} принят и доставлен агенту «${name(rl.to_thread)}». Его ответ придёт сюда отдельным входящим.`, true);
  L.info(`relay #${id} доставлен в ${rl.to_thread} seq=${seq}`);
}

// Агент ответил (--answers): если это был запрос другого агента — ответ ждёт одобрения
// владельца (карточка в топике отвечающего). Без карточки — в открытом диалоге пары или по
// правилу «всегда» для неё.
const MORE = '\n\n➕ Дополнение:\n';
export function onAnswered(thread, seqs, text) {
  const out = [];
  for (const seq of seqs) {
    const m = H.msgBySeqIn(thread, seq);
    if (!m) continue;
    const rec = H.recOf(m);
    if (rec.relay_reply) out.push(`relay #${rec.relay_reply}: это сообщение видит только владелец. Написать агенту дальше: tg-ask.py --to ${get(rec.relay_reply)?.to_thread} "…"`);
    if (rec.relay) {
      const rl = get(rec.relay);
      if (!rl) continue;
      // Второй ответ на тот же запрос — дополнение: раньше он молча терялся.
      const more = !!rl.answered;
      if (more && rl.status === 'reply_rejected') { out.push(`relay #${rl.id}: НЕ передано — владелец уже отказался передавать твой ответ`); continue; }
      if (more && String(rl.answer || '').split(MORE).at(-1) === text) { out.push(`relay #${rl.id}: этот ответ уже передан, второй раз не шлю`); continue; }
      const wasPending = rl.status === 'pending_reply', oldCard = rl.reply_mid;
      q('UPDATE relays SET answer=?, answered=? WHERE id=?').run(more ? `${rl.answer}${MORE}${text}` : text, now(), rl.id);
      // Свободно в любую сторону — ответ тоже без карточки. На паузе через владельца идёт всё.
      const free = !G.paused() && (policy(rl.from_thread, thread).action === 'allow' || policy(thread, rl.from_thread).action === 'allow');
      if (free) {
        forwardReply(get(rl.id), null, more && !wasPending ? text : null);
        out.push(`relay #${rl.id}: ${more ? 'дополнение' : 'ответ'} отправлен агенту «${name(rl.from_thread)}»`);
      } else {
        q("UPDATE relays SET status='pending_reply' WHERE id=?").run(rl.id);
        if (wasPending) editCard(oldCard, rl.to_thread, `🤝 Ответ на запрос #${rl.id} дополнен, решай по новой карточке ниже.`);
        replyCard(rl.id);
        H.bus.emit('relay', rl.id);
        out.push(`relay #${rl.id}: ответ ждёт одобрения владельца — передам агенту «${name(rl.from_thread)}», когда он нажмёт «Передать»`);
      }
    }
  }
  return out;
}

// Владелец решил по ответу (шаг reply).
function decideReply(rl, action, who) {
  const from = name(rl.from_thread);
  if (action === 'ok') {
    editCard(rl.reply_mid, rl.to_thread, `🤝 Ответ на запрос #${rl.id} агента «${htmlEscape(from)}» — 📤 передан (${htmlEscape(who)})\n\n${quote(rl.answer || '')}`);
    forwardReply(rl, who);
  } else if (action === 'no') {
    q("UPDATE relays SET status='reply_rejected', decided=?, decided_by=? WHERE id=?").run(now(), who, rl.id);
    editCard(rl.reply_mid, rl.to_thread, `🤝 Ответ на запрос #${rl.id} агента «${htmlEscape(from)}» — ❌ не передан (${htmlEscape(who)})\n\n${quote(rl.answer || '')}`);
    const seq = H.addInbound({ mid: null, thread_id: String(rl.to_thread), from: 'switchboard', kind: 'relay', relay_status: rl.id, ts: now(),
      text: `🤝 Владелец не передал твой ответ на запрос #${rl.id} агенту «${from}».` }, { source: 'service', bubble: false });
    q('UPDATE messages SET answered=? WHERE seq=?').run(now(), seq);
    notifySender(rl, `🤝 Агент «${name(rl.to_thread)}» ответил на запрос #${rl.id}, но владелец не передал ответ. Не жди его.`);
  } else return { error: 'неизвестное действие' };
  H.bus.emit('relay', rl.id);
  return { ok: true };
}

// Ответ адресата — отправителю: входящее в его очередь + копия в его топике.
// more — только дополнение: сам ответ адресат уже получил.
function forwardReply(rl, who = null, more = null) {
  const thread = rl.to_thread, text = unforge(more ?? rl.answer ?? ''), what = more ? 'Дополнение к ответу' : 'Ответ';
  q("UPDATE relays SET status='answered' WHERE id=?").run(rl.id);
  if (who) q('UPDATE relays SET decided_by=? WHERE id=?').run(who, rl.id);
  const to = name(thread);
  H.addInbound({ mid: null, thread_id: String(rl.from_thread), from: `агент «${to}»`, kind: 'agent', relay_reply: rl.id, ts: now(),
    text: `🤝 ${what} агента «${to}» на твой запрос #${rl.id}:\n\n${text}\n\n— Закрывать не нужно. Написать ему дальше: tg-ask.py --to ${thread} "…" (tg-send видит только владелец).` },
    { source: 'agent', bubble: false });
  OB.enqueue({ thread: rl.from_thread, method: 'sendMessage',
    params: { chat_id: H.chat(), message_thread_id: rl.from_thread, parse_mode: 'HTML', text: `🤝 <b>${more ? 'дополнение к ответу' : 'ответ'} агента «${htmlEscape(to)}»</b> на запрос #${rl.id}\n${quote(text)}` } });
  const t = H.topic(rl.from_thread);
  if (t && t.session_id && !LA.listening(t)) LA.wake(rl.from_thread, `ответ на запрос #${rl.id}`, { trigger: 'relay' }).catch?.(() => {});
  H.bus.emit('relay', rl.id);
}

// Запросы, которые касаются этого чата: свои исходящие и доставленные ему входящие.
export function listFor(thread, id = null) {
  const rows = q(`SELECT * FROM relays WHERE (from_thread=? OR (to_thread=? AND status IN ('delivered','pending_reply','answered','reply_rejected'))) ${id ? 'AND id=?' : ''} ORDER BY id DESC LIMIT 50`)
    .all(...(id ? [thread, thread, id] : [thread, thread]));
  return rows.map((r) => ({ ...r, fromName: name(r.from_thread), toName: name(r.to_thread) }));
}

// Агент отзывает свой запрос, пока владелец его не подтвердил: карточки в ТГ теряют кнопки.
export function cancel(id, thread) {
  const rl = get(id);
  if (!rl || rl.from_thread !== thread) return { error: `нет твоего запроса #${id}` };
  if (!['pending_send', 'pending_accept'].includes(rl.status)) return { error: `запрос #${id} уже ${STATUS_RU[rl.status] || rl.status} — отозвать нельзя` };
  q("UPDATE relays SET status='cancelled', decided=?, decided_by='агент' WHERE id=?").run(now(), id);
  const to = name(rl.to_thread), from = name(rl.from_thread);
  editCard(rl.card_mid, rl.from_thread, `🤝 Запрос #${id} агенту «${htmlEscape(to)}» — ↩️ отозван агентом\n\n${quote(rl.text)}`);
  editCard(rl.accept_mid, rl.to_thread, `🤝 Запрос #${id} от агента «${htmlEscape(from)}» — ↩️ отозван агентом\n\n${quote(rl.text)}`);
  H.bus.emit('relay', id);
  L.info(`relay #${id} отозван агентом`);
  return { ok: true };
}

export function list({ status = null, limit = 50 } = {}) {
  const rows = status === 'pending'
    ? q("SELECT * FROM relays WHERE status IN ('pending_send','pending_accept','pending_reply') ORDER BY id DESC LIMIT ?").all(limit)
    : status ? q('SELECT * FROM relays WHERE status=? ORDER BY id DESC LIMIT ?').all(status, limit) : q('SELECT * FROM relays ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map((r) => ({ ...r, fromName: name(r.from_thread), toName: name(r.to_thread) }));
}
