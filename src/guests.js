// Гостевой доступ: владелец пускает человека (например, друга со своим мостом) поговорить с
// агентом одного топика. Гость пишет боту в личку; его сообщения зеркалятся в топик цитатой
// «👤 Имя (гость)» и уходят агенту входящими с пометкой гостя; ответы агента и реплики
// владельца (цитатой) уходят гостю в личку. Срок выбирает владелец; закрыть может он, гость
// (/stop) или срок.
//
//   /guest в топике          — кнопки срока → одноразовая ссылка t.me/<бот>?start=g_<код> (сутки на вход)
//   /guest off               — закрыть всех гостей топика
//   гость пишет /start сам   — карточка владельцу в General: выбрать топик и срок / отклонить / блок
//
// Агенту гость не владелец: в каждом его сообщении пометка, опасное — только с «да» владельца.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, q, now, setting, setSetting } from './db.js';
import * as H from './hub.js';
import * as OB from './outbox.js';
import * as TG from './telegram.js';
import { htmlEscape, chunkText } from './format.js';
import * as L from './log.js';

db.exec(`
CREATE TABLE IF NOT EXISTS guests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER, name TEXT, username TEXT,
  thread INTEGER,
  status TEXT,                 -- active | closed
  created REAL, expires REAL, closed REAL, closed_by TEXT, granted_by TEXT
);
CREATE INDEX IF NOT EXISTS ix_guests_active ON guests(status, thread);
CREATE TABLE IF NOT EXISTS guest_invites (
  code TEXT PRIMARY KEY, thread INTEGER, dur TEXT,
  created REAL, expires REAL, created_by TEXT, card_mid INTEGER,
  used REAL, used_by INTEGER, revoked REAL
);
CREATE TABLE IF NOT EXISTS guest_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER, name TEXT, username TEXT, text TEXT,
  status TEXT,                 -- pending | granted | denied | banned
  created REAL, decided REAL, decided_by TEXT, card_mid INTEGER
);
CREATE TABLE IF NOT EXISTS guest_out (grant_id INTEGER, msg_id INTEGER, PRIMARY KEY (grant_id, msg_id));
`);

export const DURS = { h1: { label: 'на 1 час', btn: '1 час', secs: 3600 }, d1: { label: 'на сутки', btn: 'Сутки', secs: 86400 }, d7: { label: 'на неделю', btn: 'Неделя', secs: 7 * 86400 } };
const INVITE_TTL = 86400;
const CAPTIONABLE = ['photo', 'document', 'video', 'animation', 'voice', 'audio'];
const name = (thread) => H.stripStatus(H.topic(thread)?.name || `топик ${thread}`);
const hhmm = (ts) => new Date(ts * 1000).toLocaleString('ru', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', ...(ts - now() > 20 * 3600 ? { day: 'numeric', month: 'short' } : {}) });
const userName = (u) => ((u?.first_name || '') + (u?.last_name ? ' ' + u.last_name : '')).trim() || u?.username || `id ${u?.id}`;
const quote = (t) => (t ? `<blockquote expandable>${htmlEscape(t)}</blockquote>` : '');
const banned = () => new Set(setting('guest_banned', []) || []);
// Очередь лички гостя — отдельная (thread < 0): заблокировал бота — не держит очередь топика.
const dmKey = (userId) => -Math.abs(Number(userId));

function dm(userId, text, { markup = null, replyTo = null, html = true } = {}) {
  const chunks = chunkText(text);
  chunks.forEach((ch, i) => OB.enqueue({ thread: dmKey(userId), method: 'sendMessage', params: {
    chat_id: userId, text: ch, parse_mode: html ? 'HTML' : undefined, link_preview_options: { is_disabled: true },
    reply_parameters: i === 0 && replyTo ? TG.replyParams(replyTo) : undefined,
    reply_markup: markup && i === chunks.length - 1 ? markup : undefined } }));
}
function dmCopy(userId, fromChat, mid, { caption = null, replyTo = null } = {}) {
  OB.enqueue({ thread: dmKey(userId), method: 'copyMessage', params: {
    chat_id: userId, from_chat_id: fromChat, message_id: Number(mid),
    caption: caption ?? undefined, parse_mode: caption ? 'HTML' : undefined,
    reply_parameters: replyTo ? TG.replyParams(replyTo) : undefined } });
}
function edit(chatId, mid, text, markup = []) {
  if (!mid) return;
  OB.enqueue({ thread: null, ordered: false, method: 'editMessageText', params: { chat_id: chatId, message_id: mid, text, parse_mode: 'HTML',
    link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: markup } } });
}
// Уведомление агенту входящим (будит tg-wait), сразу «отвеченное» — отвечать не нужно.
function agentNotice(thread, text) {
  const seq = H.addInbound({ mid: null, thread_id: String(thread), from: 'switchboard', kind: 'guest', ts: now(), text }, { source: 'service', bubble: false });
  q('UPDATE messages SET answered=? WHERE seq=?').run(now(), seq);
}

// --- доступы ------------------------------------------------------------------------------
export function activeFor(userId) {
  const g = q("SELECT * FROM guests WHERE status='active' AND user_id=? ORDER BY id DESC LIMIT 1").get(Number(userId));
  if (g && g.expires < now()) { endGrant(g.id, 'время вышло'); return null; }
  return g || null;
}
export function activeIn(thread) {
  return q("SELECT * FROM guests WHERE status='active' AND thread=? AND expires>=? ORDER BY id").all(Number(thread), now());
}
export function list(thread = null) {
  return thread ? activeIn(thread) : q('SELECT * FROM guests ORDER BY id DESC LIMIT 50').all();
}

function openGrant(user, thread, dur, by) {
  const d = DURS[dur] || DURS.h1;
  const old = activeFor(user.id);
  if (old) endGrant(old.id, 'открыт доступ к другому чату');
  const expires = now() + d.secs;
  const r = q("INSERT INTO guests(user_id, name, username, thread, status, created, expires, granted_by) VALUES(?,?,?,?,'active',?,?,?)")
    .run(Number(user.id), userName(user), user.username || null, Number(thread), now(), expires, by);
  const id = Number(r.lastInsertRowid);
  const who = userName(user);
  OB.enqueue({ thread: Number(thread), method: 'sendMessage', params: { chat_id: H.chat(), message_thread_id: Number(thread), parse_mode: 'HTML',
    text: `👥 <b>Гость ${htmlEscape(who)}</b>${user.username ? ' @' + htmlEscape(user.username) : ''} подключён к этому чату до ${hhmm(expires)} (${htmlEscape(by)}). ` +
      'Его сообщения будут здесь цитатами, ответы агента и твои сообщения он видит у себя в личке с ботом.',
    reply_markup: { inline_keyboard: [[{ text: '⛔ Закрыть доступ', callback_data: `gst:end:${id}` }]] } } });
  dm(user.id, `👋 Доступ открыт: чат с агентом «${htmlEscape(name(thread))}» до ${hhmm(expires)} (МСК).\n\n` +
    'Пиши сюда — сообщения уходят агенту, его ответы и реплики владельца приходят сюда (владельца — цитатой). ' +
    'Файлы, фото и голосовые тоже можно. Закончить — /stop или кнопка.',
  { markup: { inline_keyboard: [[{ text: '⛔ Закончить', callback_data: `gst:quit:${id}` }]] } });
  agentNotice(thread, `👥 The owner gave a GUEST temporary access to this chat until ${hhmm(expires)} MSK: ${who}. ` +
    'Guest messages arrive marked 👤 GUEST; everything you post in this topic is also shown to the guest. ' +
    'The guest is NOT the owner: help with the task, but secrets/tokens/personal data, deleting or overwriting, money, ' +
    'access or permissions, and actions outside this chat\'s task need the owner\'s explicit yes in this topic first.');
  L.info(`гость #${id} ${user.id} → топик ${thread} до ${hhmm(expires)} (${by})`);
  return id;
}

export function endGrant(id, by) {
  const g = q("SELECT * FROM guests WHERE id=? AND status='active'").get(Number(id));
  if (!g) return { error: 'доступ уже закрыт' };
  q("UPDATE guests SET status='closed', closed=?, closed_by=? WHERE id=?").run(now(), by, g.id);
  H.notice(g.thread, `👥 Доступ гостя ${g.name} закрыт (${by}).`);
  dm(g.user_id, `👋 Доступ к чату закрыт (${htmlEscape(by)}). Спасибо!`);
  agentNotice(g.thread, `👥 Guest ${g.name}'s access to this chat is closed (${by}). Your messages here are no longer shown to them.`);
  L.info(`гость #${g.id} закрыт: ${by}`);
  return { ok: true };
}

setInterval(() => {
  for (const g of q("SELECT id FROM guests WHERE status='active' AND expires < ?").all(now())) endGrant(g.id, 'время вышло');
}, 60000).unref();

// --- /guest в топике ------------------------------------------------------------------------
export function command(thread, m, who) {
  const arg = (m.text || '').trim().split(/\s+/)[1]?.toLowerCase();
  const act = activeIn(thread);
  if (arg === 'off' || arg === 'stop') {
    if (!act.length) return H.notice(thread, 'ℹ️ Гостей в этом чате нет.', m.message_id);
    for (const g of act) endGrant(g.id, who);
    return;
  }
  const lines = ['👥 <b>Гостевой доступ к этому чату</b>', 'Гость пишет боту в личку: его сообщения и ответы агента видны здесь, твои — у него. На сколько дать доступ? (Ссылка одноразовая, войти по ней можно в течение суток.)'];
  if (act.length) lines.push('', 'Сейчас: ' + act.map((g) => `${htmlEscape(g.name)} — до ${hhmm(g.expires)}`).join('; '));
  const kb = [Object.entries(DURS).map(([k, d]) => ({ text: d.btn, callback_data: `gst:inv:${thread}:${k}` }))];
  for (const g of act) kb.push([{ text: `⛔ Закрыть: ${g.name}`.slice(0, 60), callback_data: `gst:end:${g.id}` }]);
  H.sendText(thread, lines.join('\n'), { html: true, source: 'service', replyMid: m.message_id, markup: { inline_keyboard: kb } });
}

function inviteLink(code) {
  const bot = H.botUsername();
  return bot ? `https://t.me/${bot}?start=g_${code}` : null;
}

// --- кнопки в группе (только владелец: поллер уже проверил allowlist) ------------------------
export function handleCallback(cq, who) {
  const p = (cq.data || '').split(':');
  const msg = cq.message || {};
  const chat = H.chat();
  if (p[1] === 'inv') {
    const thread = Number(p[2]), d = DURS[p[3]];
    if (!d || !H.topic(thread)) return 'уже неактуально';
    const code = crypto.randomBytes(9).toString('base64url');
    q('INSERT INTO guest_invites(code, thread, dur, created, expires, created_by, card_mid) VALUES(?,?,?,?,?,?,?)')
      .run(code, thread, p[3], now(), now() + INVITE_TTL, who, msg.message_id || null);
    const link = inviteLink(code);
    edit(chat, msg.message_id, link
      ? `👥 Ссылка для гостя — доступ ${d.label} с момента входа (${htmlEscape(who)}):\n\n${link}\n\nОдноразовая, войти можно до ${hhmm(now() + INVITE_TTL)}. Перешли её гостю.`
      : '⚠️ Бот ещё не узнал своё имя (getMe) — попробуй через минуту.',
    link ? [[{ text: '⛔ Отозвать ссылку', callback_data: `gst:rev:${code}` }]] : []);
    return '🔗 Ссылка готова';
  }
  if (p[1] === 'rev') {
    const inv = q('SELECT * FROM guest_invites WHERE code=?').get(p[2]);
    if (!inv || inv.used || inv.revoked) return 'уже неактуально';
    q('UPDATE guest_invites SET revoked=? WHERE code=?').run(now(), p[2]);
    edit(chat, msg.message_id, `👥 Ссылка для гостя — ⛔ отозвана (${htmlEscape(who)})`);
    return '⛔ Ссылка отозвана';
  }
  if (p[1] === 'end') {
    const r = endGrant(Number(p[2]), `владелец (${who})`);
    if (!r.error && msg.message_id) OB.enqueue({ thread: null, ordered: false, method: 'editMessageReplyMarkup', params: { chat_id: chat, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } } });
    return r.error ? `⚠️ ${r.error}` : '⛔ Доступ закрыт';
  }
  // Запрос доступа от самого гостя: gst:t:<req>:<thread> → gst:d:<req>:<thread>:<срок>
  const rq = q('SELECT * FROM guest_requests WHERE id=?').get(Number(p[2]));
  if (!rq) return 'уже неактуально';
  if (rq.status !== 'pending') return `уже решено: ${rq.status}`;
  const head = `🙋 <b>${htmlEscape(rq.name)}</b>${rq.username ? ' @' + htmlEscape(rq.username) : ''} (id ${rq.user_id}) просит доступ к агенту`;
  if (p[1] === 't') {
    const thread = Number(p[3]);
    if (!H.topic(thread)) return 'нет такого топика';
    edit(chat, msg.message_id, `${head}\n${quote(rq.text)}\nЧат: «${htmlEscape(name(thread))}». На сколько?`,
      [Object.entries(DURS).map(([k, d]) => ({ text: d.btn, callback_data: `gst:d:${rq.id}:${thread}:${k}` })), [{ text: '❌ Отклонить', callback_data: `gst:no:${rq.id}` }]]);
    return 'Выбери срок';
  }
  if (p[1] === 'd') {
    const thread = Number(p[3]), d = DURS[p[4]];
    if (!d || !H.topic(thread)) return 'уже неактуально';
    q("UPDATE guest_requests SET status='granted', decided=?, decided_by=? WHERE id=?").run(now(), who, rq.id);
    openGrant({ id: rq.user_id, first_name: rq.name, username: rq.username }, thread, p[4], `по запросу, ${who}`);
    edit(chat, msg.message_id, `${head}\n${quote(rq.text)}\n✅ Доступ дан: «${htmlEscape(name(thread))}» ${d.label} (${htmlEscape(who)})`);
    return '✅ Доступ открыт';
  }
  if (p[1] === 'no' || p[1] === 'ban') {
    const ban = p[1] === 'ban';
    q('UPDATE guest_requests SET status=?, decided=?, decided_by=? WHERE id=?').run(ban ? 'banned' : 'denied', now(), who, rq.id);
    if (ban) setSetting('guest_banned', [...banned(), rq.user_id]);
    else dm(rq.user_id, '🙅 Владелец не дал доступ.');
    edit(chat, msg.message_id, `${head}\n${quote(rq.text)}\n${ban ? '🚫 Заблокирован — его сообщения бот больше не показывает' : '❌ Отклонено'} (${htmlEscape(who)})`);
    return ban ? '🚫 Заблокирован' : '❌ Отклонено';
  }
  return '✓';
}

// Карточка запроса — в General группы (или в топик из настройки guest_home_thread).
function requestCard(rq) {
  const topics = q("SELECT thread, name FROM topics WHERE COALESCE(status,'open') != 'closed' AND thread > 1 ORDER BY COALESCE(updated, created) DESC LIMIT 8").all();
  const kb = [];
  for (let i = 0; i < topics.length; i += 2) kb.push(topics.slice(i, i + 2).map((t) => ({ text: H.stripStatus(t.name || `топик ${t.thread}`).slice(0, 30), callback_data: `gst:t:${rq.id}:${t.thread}` })));
  kb.push([{ text: '❌ Отклонить', callback_data: `gst:no:${rq.id}` }, { text: '🚫 Блок', callback_data: `gst:ban:${rq.id}` }]);
  const home = Number(setting('guest_home_thread', 0)) || undefined;
  OB.enqueue({ thread: home || 0, method: 'sendMessage', after: { type: 'guest_card', req: rq.id }, params: { chat_id: H.chat(), message_thread_id: home, parse_mode: 'HTML',
    text: `🙋 <b>${htmlEscape(rq.name)}</b>${rq.username ? ' @' + htmlEscape(rq.username) : ''} (id ${rq.user_id}) просит доступ к агенту\n${quote(rq.text)}\nК какому чату пустить? (Или /guest в нужном топике — ссылкой.)`,
    reply_markup: { inline_keyboard: kb } } });
}
OB.onAfter('guest_card', (a, res) => q('UPDATE guest_requests SET card_mid=? WHERE id=?').run(res?.message_id ?? null, a.req));

// --- личка с ботом ------------------------------------------------------------------------
// hooks: { parse(m, uidPrefix), transcribe(rec), owners: Set }
export async function handleDm(m, hooks) {
  const u = m.from || {};
  if (!u.id || u.is_bot) return;
  const text = (m.text || '').trim();
  const cmd = text.startsWith('/') ? text.split(/\s+/)[0].split('@')[0].toLowerCase() : null;
  const arg = text.split(/\s+/)[1] || '';
  if (hooks.owners?.has(u.id)) {
    if (cmd === '/start') dm(u.id, 'Это твой бот: агенты живут в топиках группы. Гостю дай ссылку командой /guest в нужном топике.');
    return;
  }
  if (banned().has(u.id)) return;

  if (cmd === '/start' && arg.startsWith('g_')) {
    const inv = q('SELECT * FROM guest_invites WHERE code=?').get(arg.slice(2));
    if (!inv || inv.revoked || inv.used || inv.expires < now() || !H.topic(inv.thread)) {
      dm(u.id, '⚠️ Ссылка недействительна (уже использована, отозвана или устарела). Попроси новую.');
      return;
    }
    q('UPDATE guest_invites SET used=?, used_by=? WHERE code=?').run(now(), u.id, inv.code);
    openGrant(u, inv.thread, inv.dur, `по ссылке от ${inv.created_by}`);
    edit(H.chat(), inv.card_mid, `👥 Ссылка для гостя — ✅ по ней вошёл ${htmlEscape(userName(u))} (доступ ${DURS[inv.dur]?.label || ''})`);
    return;
  }
  const g = activeFor(u.id);
  if (['/stop', '/end', '/exit', '/quit'].includes(cmd)) {
    if (g) endGrant(g.id, `гость (${userName(u)})`); else dm(u.id, 'Открытого доступа нет.');
    return;
  }
  if (!g) return requestAccess(u, text);
  if (cmd === '/start' || cmd === '/help') {
    dm(u.id, `Ты в чате с агентом «${htmlEscape(name(g.thread))}» до ${hhmm(g.expires)} (МСК). Пиши сюда; закончить — /stop.`);
    return;
  }
  return fromGuest(g, m, hooks);
}

function requestAccess(u, text) {
  const last = q('SELECT * FROM guest_requests WHERE user_id=? ORDER BY id DESC LIMIT 1').get(u.id);
  if (last?.status === 'pending' && now() - last.created < 86400) return dm(u.id, '⏳ Запрос уже у владельца — напишу, когда он решит.');
  if (last?.status === 'denied' && now() - last.decided < 3600) return; // отказали — не спамим владельца
  if (q("SELECT COUNT(*) c FROM guest_requests WHERE status='pending' AND created > ?").get(now() - 86400).c >= 10) return;
  const t = text && !/^\/start\b/.test(text) ? text.slice(0, 300) : '';
  const r = q("INSERT INTO guest_requests(user_id, name, username, text, status, created) VALUES(?,?,?,?,'pending',?)").run(u.id, userName(u), u.username || null, t, now());
  requestCard({ id: Number(r.lastInsertRowid), user_id: u.id, name: userName(u), username: u.username, text: t });
  dm(u.id, '👋 Это бот моста агентов. Доступа у тебя пока нет — я отправил запрос владельцу; он выберет чат и срок, и я напишу.');
  L.info(`запрос гостевого доступа от ${u.id}`);
}

export function handleDmCallback(cq) {
  const p = (cq.data || '').split(':');
  if (p[0] !== 'gst' || p[1] !== 'quit') return '✓';
  const g = q("SELECT * FROM guests WHERE id=? AND status='active'").get(Number(p[2]));
  if (!g || g.user_id !== cq.from?.id) return 'уже неактуально';
  endGrant(g.id, `гость (${g.name})`);
  return '⛔ Доступ закрыт';
}

// --- зеркало: гость → топик (и другим гостям) -------------------------------------------------
async function fromGuest(g, m, hooks) {
  const rec = await hooks.parse(m, `g${g.user_id}_`);
  if (rec.reply_to) { delete rec.reply_to.seq; delete rec.reply_to.files; } // номера сообщений лички — не топика
  await hooks.transcribe(rec);
  rec.thread_id = String(g.thread);
  rec.mid = null;
  rec.dm_mid = m.message_id;
  rec.from = `${g.name} (гость)`;
  rec.guest = { id: g.id, name: g.name, until: g.expires };
  const seq = H.addInbound(rec, { source: 'guest', fromId: g.user_id, bubble: false });
  const row = H.msgBySeq(seq);
  const head = `👤 <b>${htmlEscape(g.name)}</b> (гость):`;
  const thread = Number(g.thread);
  const base = { chat_id: H.chat(), message_thread_id: thread };
  const after = { type: 'guest_in', msg_id: row.id };
  if (rec.kind === 'text') {
    OB.enqueue({ thread, method: 'sendMessage', after, params: { ...base, parse_mode: 'HTML', text: `${head}\n${quote(rec.text)}`, link_preview_options: { is_disabled: true } } });
  } else if (CAPTIONABLE.includes(rec.kind)) {
    const cap = rec.transcript ? `${head}\n${quote('🎙 ' + rec.transcript)}` : `${head}${rec.caption ? '\n' + quote(rec.caption) : ''}`;
    OB.enqueue({ thread, method: 'copyMessage', after, params: { ...base, from_chat_id: g.user_id, message_id: m.message_id, caption: cap.slice(0, 1000), parse_mode: 'HTML' } });
  } else {
    OB.enqueue({ thread, method: 'sendMessage', params: { ...base, parse_mode: 'HTML', text: head } });
    OB.enqueue({ thread, method: 'copyMessage', after, params: { ...base, from_chat_id: g.user_id, message_id: m.message_id } });
  }
  // Другим гостям этого чата — тоже (цитатой).
  for (const o of activeIn(thread)) if (o.id !== g.id) relayTo(o, { head, rec, fromChat: g.user_id, mid: m.message_id });
  L.info(`гость #${g.id} → seq=${seq} thread=${thread} kind=${rec.kind}`);
}
OB.onAfter('guest_in', (a, res) => {
  const mid = res?.message_id;
  if (!mid) return;
  const row = q('SELECT * FROM messages WHERE id=?').get(a.msg_id);
  if (!row) return;
  q("UPDATE messages SET mid=?, rec=json_set(rec, '$.mid', ?) WHERE id=?").run(mid, mid, row.id);
  q('UPDATE topics SET last_mid=? WHERE thread=?').run(mid, row.thread);
  H.emitMessage(row.id);
});

// Чужая реплика гостю: текст — цитатой с подписью, медиа — копией с подписью.
function relayTo(g, { head, rec, fromChat, mid, mids = null, replyTo = null }) {
  if (rec.kind === 'button') return;
  if (rec.kind === 'text' || !mid) {
    const body = rec.kind === 'text' ? rec.text : (rec.transcript || rec.caption || rec.text || '');
    if (!mid && rec.file && fs.existsSync(rec.file)) {
      OB.enqueue({ thread: dmKey(g.user_id), method: 'sendDocument', file: { field: 'document', path: rec.file, name: rec.filename || path.basename(rec.file) },
        params: { chat_id: g.user_id, caption: `${head}${body ? '\n' + quote(body) : ''}`.slice(0, 1000), parse_mode: 'HTML' } });
      return;
    }
    return dm(g.user_id, `${head}\n${quote(body)}`, { replyTo });
  }
  if (rec.kind === 'album' && mids?.length) {
    dm(g.user_id, `${head}${rec.caption ? '\n' + quote(rec.caption) : ''}`);
    OB.enqueue({ thread: dmKey(g.user_id), method: 'copyMessages', params: { chat_id: g.user_id, from_chat_id: fromChat, message_ids: mids } });
    return;
  }
  if (CAPTIONABLE.includes(rec.kind)) {
    const cap = rec.transcript ? `${head}\n${quote('🎙 ' + rec.transcript)}` : `${head}${rec.caption ? '\n' + quote(rec.caption) : ''}`;
    return dmCopy(g.user_id, fromChat, mid, { caption: cap.slice(0, 1000), replyTo });
  }
  dm(g.user_id, head);
  dmCopy(g.user_id, fromChat, mid);
}

// --- зеркало: владелец (тг / пульт) → гостям ---------------------------------------------------
H.bus.on('inbound', (thread, seq) => {
  try {
    const act = activeIn(thread);
    if (!act.length) return;
    const row = H.msgBySeq(seq);
    if (!row || !['tg', 'web'].includes(row.source)) return;
    const rec = H.recOf(row);
    if (rec.edit_of || rec.kind === 'button') return;
    const head = `👤 <b>${htmlEscape(row.from_name || 'владелец')}</b>:`;
    for (const g of act) relayTo(g, { head, rec, fromChat: H.chat(), mid: row.source === 'tg' ? row.mid : null, mids: rec.mids, replyTo: guestReplyMid(g, row.reply_to_mid) });
  } catch (e) { L.error('гости: зеркало входящего', e); }
});

// Ответ на сообщение гостя в топике → в личке ответом на его исходное сообщение.
function guestReplyMid(g, topicMid) {
  if (!topicMid) return null;
  const m = q("SELECT rec FROM messages WHERE thread=? AND mid=? AND source='guest' AND from_id=? ORDER BY id DESC LIMIT 1").get(g.thread, topicMid, g.user_id);
  if (!m) return null;
  try { return JSON.parse(m.rec).dm_mid || null; } catch { return null; }
}

// --- зеркало: агент → гостям (когда сообщение уже ушло в топик) --------------------------------
H.bus.on('message', (id) => {
  try {
    const row = q('SELECT * FROM messages WHERE id=?').get(id);
    if (!row || row.dir !== 'out' || row.source !== 'agent' || !row.mid) return;
    for (const g of activeIn(row.thread)) {
      if (row.ts < g.created) continue;
      if (q('INSERT OR IGNORE INTO guest_out(grant_id, msg_id) VALUES(?,?)').run(g.id, row.id).changes === 0) continue;
      const rec = H.recOf(row);
      const replyTo = guestReplyMid(g, row.reply_to_mid);
      if (row.kind === 'text' || !rec.file) dm(g.user_id, row.text || '', { html: !!row.html, replyTo });
      else if (rec.viaPanel) dm(g.user_id, `📦 ${htmlEscape(rec.filename || 'файл')} — больше лимита Telegram, сюда не пролезает. Попроси владельца переслать.`, { replyTo });
      else dmCopy(g.user_id, H.chat(), row.mid, { replyTo });
    }
  } catch (e) { L.error('гости: зеркало ответа агента', e); }
});
