// Ядро: топики, входящая очередь агента, жизненный цикл сообщений (delivered → read →
// answered), статус-пузыри, исходящие. Всё, что раньше было размазано по tglib.py и
// state/*.jsonl, теперь здесь, поверх одной SQLite-базы.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { db, q, tx, now, nextSeq, meta, setting, setSetting } from './db.js';
import { STATE, MEDIA } from './config.js';
import * as OB from './outbox.js';
import * as TG from './telegram.js';
import { mdToHtml, chunkText, htmlEscape, MAX_MSG } from './format.js';
import * as L from './log.js';

export const bus = new EventEmitter();
bus.setMaxListeners(1000);

let CHAT = null;
export function setChat(c) { CHAT = c; }
export function chat() { return CHAT; }

export const EMOJI_ANSWERED = '\u{1F44C}'; // 👌 (✅ не годится как реакция)
const STATUS_LABELS = { delivered: '⏳ ожидаю', read: '✍️ читаю', answered: '✅ ответил' };
export const STATUS_EMOJI = { working: '🟢', waiting: '🟡', blocked: '🔴', error: '🔴', done: '✅' };

// --- топики -------------------------------------------------------------------
export function topic(thread) {
  return q('SELECT * FROM topics WHERE thread=?').get(Number(thread));
}

export function ensureTopic(thread, fields = {}) {
  thread = Number(thread);
  const t = topic(thread);
  if (!t) {
    q(`INSERT INTO topics(thread, name, cwd, status, created, updated) VALUES(?,?,?,?,?,?)`).run(
      thread, fields.name || `topic ${thread}`, fields.cwd || null, fields.status || 'open', now(), now());
  }
  const set = Object.entries(fields).filter(([, v]) => v !== undefined);
  if (set.length) {
    q(`UPDATE topics SET ${set.map(([k]) => `${k}=?`).join(', ')}, updated=? WHERE thread=?`).run(...set.map(([, v]) => v), now(), thread);
  }
  const res = topic(thread);
  bus.emit('topic', thread);
  return res;
}

export function touchAgent(thread) {
  q('UPDATE topics SET last_agent=? WHERE thread=?').run(now(), Number(thread));
}

export function stripStatus(name) {
  for (const e of new Set(Object.values(STATUS_EMOJI))) {
    if (name.startsWith(e + ' ')) return name.slice(e.length + 1);
    if (name === e) return '';
  }
  return name;
}

// --- привязка сессия ⇄ топик (жёсткая изоляция, как в старом скилле) ---------------
// host — сессия приложения (local_…), из которой работает агент. Нужна, чтобы узнать, что окно
// начало новый разговор и прежний агент топика потерян.
try { db.exec('ALTER TABLE sessions ADD COLUMN host TEXT'); } catch {}
const lockNoticeAt = new Map(); // thread -> когда последний раз предупреждали о чужом топике
export function sessionHost(sid) {
  return sid ? q('SELECT host FROM sessions WHERE session_id=?').get(sid)?.host || null : null;
}
export function sessionThread(sid) {
  const r = q('SELECT thread FROM sessions WHERE session_id=?').get(sid);
  return r ? r.thread : null;
}
export function bindSession(sid, thread, host = null) {
  q('INSERT INTO sessions(session_id, thread, bound, host) VALUES(?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET thread=excluded.thread, bound=excluded.bound, host=COALESCE(excluded.host, host)').run(sid, Number(thread), now(), host);
  q('UPDATE topics SET session_id=? WHERE thread=?').run(sid, Number(thread));
}
export function unbindThread(thread) {
  q('DELETE FROM sessions WHERE thread=?').run(Number(thread));
}

export class Refusal extends Error {}

// Журнал попыток выйти за свой топик. Видно в админке; агенту в его же топик падает
// предупреждение — владелец сразу видит, кто полез в чужое.
export function audit(kind, { session = null, own = null, thread = null, detail = '' } = {}) {
  q('INSERT INTO audit(ts, kind, session, own_thread, thread, detail) VALUES(?,?,?,?,?,?)').run(now(), kind, session, own, thread, detail);
  L.warn(`аудит: ${kind} сессия=${session || '—'} свой=${own ?? '—'} цель=${thread ?? '—'} ${detail}`);
  bus.emit('audit');
}

// Сессия может работать только со своим топиком. В отличие от старого скрипта: нет обхода
// через TG_ADMIN и через пустой CLAUDE_CODE_SESSION_ID, а session id сверяется с сессией
// приложения (CLAUDE_CODE_HOST_SESSION_ID), если она известна.
let hostCheck = () => true;
export function setHostCheck(fn) { hostCheck = fn; }
export function checkSession(session, host) { return hostCheck(session, host); }
export function resolveThread({ thread, session, host, admin }) {
  const want = thread == null || thread === '' ? null : Number(thread);
  if (!session) {
    audit('no-session', { thread: want, detail: admin ? 'TG_ADMIN' : '' });
    throw new Refusal('NO_SESSION: нет CLAUDE_CODE_SESSION_ID — работа с топиками только из сессии Claude, к которой привязан топик');
  }
  if (!hostCheck(session, host)) {
    audit('session-spoof', { session, thread: want, detail: `host=${host}` });
    throw new Refusal('SESSION_MISMATCH: CLAUDE_CODE_SESSION_ID не совпадает с сессией приложения — отказ');
  }
  const bound = sessionThread(session);
  if (bound == null) {
    if (want != null) audit('no-topic', { session, thread: want });
    throw new Refusal('NO_TOPIC: no topic is bound to this session yet — run `tg-topic.py create --name "..."` first and use the THREAD_ID it prints');
  }
  if (want != null && want !== bound) {
    audit('cross-topic', { session, own: bound, thread: want, detail: admin ? 'TG_ADMIN' : '' });
    // Одно предупреждение в топик за 10 минут: агент обычно пробует несколько раз подряд.
    if (!(now() - (lockNoticeAt.get(bound) || 0) < 600)) {
      lockNoticeAt.set(bound, now());
      notice(bound, '⚠️ Агент этого топика попытался обратиться к чужому топику — заблокировано (подробности в админке → Агенты).');
    }
    throw new Refusal(`SESSION_LOCK: this session owns thread ${bound} — refusing --thread ${want} (cross-topic access blocked).
` +
      'To message the agent of another chat use: python tg-ask.py chats, then python tg-ask.py --to <chat number> "text" ' +
      '(the owner approves it). Never contact other agents any other way (no direct session messages, no files).');
  }
  if (host) q('UPDATE sessions SET host=? WHERE session_id=? AND host IS NOT ?').run(host, session, host);
  return bound;
}

// --- входящие -----------------------------------------------------------------
function legacyMirror(rec) {
  // Зеркало в старый spool.jsonl: агенты, у которых в момент переезда уже висел старый
  // tg-wait, всё равно проснутся. Дёшево и делает переезд незаметным.
  if (setting('legacy_mirror', false) !== true) return;
  try {
    fs.appendFileSync(path.join(STATE, 'spool.jsonl'), JSON.stringify(rec) + '\n');
    fs.writeFileSync(path.join(STATE, 'spool.seq'), String(rec.seq));
  } catch {}
}

const isConf = (thread) => { try { return !!q('SELECT 1 FROM confs WHERE thread=?').get(thread); } catch { return false; } };

// Положить входящее сообщение в очередь агента. rec — запись в формате старого спула.
export function addInbound(rec, { source = 'tg', fromId = null, bubble = true } = {}) {
  const thread = Number(rec.thread_id);
  ensureTopic(thread);
  const row = tx(() => {
    const seq = nextSeq();
    rec = { ...rec, seq, ts: rec.ts || now() };
    const r = q(`INSERT INTO messages(seq, thread, dir, source, mid, from_name, from_id, kind, text, rec, ts, delivered, reply_to_mid)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      seq, thread, 'in', source, rec.mid ?? null, rec.from || '', fromId, rec.kind || 'text',
      rec.transcript || rec.text || '', JSON.stringify(rec), rec.ts, now(), rec.reply_to?.mid ?? null);
    if (rec.mid && rec.kind !== 'button') q('UPDATE topics SET last_mid=?, updated=? WHERE thread=?').run(rec.mid, now(), thread);
    return { id: Number(r.lastInsertRowid), seq };
  });
  legacyMirror({ ...rec, seq: row.seq });
  // В конфе пузырь «ожидаю» не нужен: там не один агент, а сообщение раздаётся сразу.
  if (bubble && rec.mid && rec.kind !== 'button' && !isConf(thread) && setting('status_bubbles', true) !== false) postStatusBubble(thread, row.id, row.seq, rec.mid);
  emitMessage(row.id);
  bus.emit('inbound', thread, row.seq);
  return row.seq;
}

export function msgBySeq(seq) { return q('SELECT * FROM messages WHERE seq=?').get(Number(seq)); }
// Только сообщения этого топика: агент не может «ответить» на чужой seq (как и в старом ledger).
export function msgBySeqIn(thread, seq) { return q('SELECT * FROM messages WHERE seq=? AND thread=?').get(Number(seq), Number(thread)); }
export function inboundByMid(mid) {
  if (mid == null) return null;
  return q("SELECT * FROM messages WHERE mid=? AND dir='in' ORDER BY id DESC LIMIT 1").get(Number(mid));
}
// Файл(ы) сообщения топика по его mid — для ответа на фото/видео/файл: агенту отдаём путь.
// Входящее или отправленное агентом; фото из альбома ищем по имени файла (photo_<mid>.jpg).
export function filesForMid(thread, mid) {
  if (mid == null) return [];
  const m = q('SELECT rec FROM messages WHERE mid=? AND thread=? ORDER BY id DESC LIMIT 1').get(Number(mid), Number(thread));
  const r = m ? recOf(m) : null;
  if (r?.file) return [r.file];
  const own = (files) => files.find((x) => x.replace(/\.\w+$/, '').endsWith('_' + Number(mid)));
  if (r?.files?.length) return own(r.files) ? [own(r.files)] : r.files;
  const a = q("SELECT rec FROM messages WHERE thread=? AND kind='album' AND rec LIKE ? ORDER BY id DESC LIMIT 1").get(Number(thread), `%_${Number(mid)}.%`);
  const f = a ? own(recOf(a).files || []) : null;
  return f ? [f] : [];
}
export function recOf(m) { try { return { ...JSON.parse(m.rec || '{}'), seq: m.seq }; } catch { return { seq: m.seq }; } }

// Правка входящего. Ещё не прочитано агентом — меняем на месте (он увидит уже новый текст).
// Уже прочитано — на месте менять бесполезно (агент не перечитывает): возвращаем
// { readSeq, was }, и правка уходит агенту новым сообщением со ссылкой на старое.
export function updateInboundEdit(mid, fields) {
  const m = inboundByMid(mid);
  if (!m) return false;
  if (m.read) {
    const old = recOf(m);
    q('UPDATE messages SET edited=1 WHERE id=?').run(m.id);
    return { readSeq: m.seq, was: String(old.transcript || old.text || old.caption || '').slice(0, 300) };
  }
  const rec = { ...recOf(m), ...fields };
  q('UPDATE messages SET rec=?, text=?, edited=1 WHERE id=?').run(JSON.stringify(rec), rec.transcript || rec.text || '', m.id);
  emitMessage(m.id);
  return true;
}

// --- статус-пузырь ------------------------------------------------------------
function statusText(stage, urgent) { return (urgent ? '❗СРОЧНО · ' : '') + (STATUS_LABELS[stage] || stage); }
function statusMarkup(seq, urgent, stage) {
  if (stage === 'answered') return { inline_keyboard: [] };
  const row = [{ text: '🗑 Удалить', callback_data: `del:${seq}` }];
  if (!urgent) row.push({ text: '❗Срочно', callback_data: `urg:${seq}` });
  return { inline_keyboard: [row] };
}
export function stageOf(m) { return m.answered ? 'answered' : m.read ? 'read' : 'delivered'; }

function postStatusBubble(thread, msgId, seq, userMid) {
  OB.enqueue({
    thread, method: 'sendMessage', ordered: false, maxAttempts: 8,
    params: { chat_id: CHAT, message_thread_id: thread, text: statusText('delivered', false),
      reply_parameters: TG.replyParams(userMid), reply_markup: statusMarkup(seq, false, 'delivered') },
    after: { type: 'status_mid', msg_id: msgId },
  });
}
OB.onAfter('status_mid', (a, res) => {
  q('UPDATE messages SET status_mid=? WHERE id=?').run(res?.message_id ?? null, a.msg_id);
  // Пузырь мог уйти позже, чем агент прочитал/ответил (очередь) — догоняем стадию.
  const m = q('SELECT * FROM messages WHERE id=?').get(a.msg_id);
  if (m && (m.read || m.answered || m.urgent)) editStatus(m);
});

// Поправить текст уже отправленного служебного сообщения (кнопки остаются те же).
// false — сообщение ещё не ушло в Telegram (нет mid), править нечего.
export function editOutText(msgId, text) {
  const m = q('SELECT * FROM messages WHERE id=?').get(msgId);
  if (!m?.mid) return false;
  q('UPDATE messages SET text=? WHERE id=?').run(text, msgId);
  OB.enqueue({ thread: m.thread, method: 'editMessageText', ordered: false, maxAttempts: 6,
    params: { chat_id: CHAT, message_id: m.mid, text, parse_mode: m.html ? 'HTML' : undefined, reply_markup: recOf(m).markup || undefined } });
  emitMessage(msgId);
  return true;
}

export function editStatus(m, override = null) {
  if (!m.status_mid) return;
  const stage = stageOf(m);
  const text = override || statusText(stage, !!m.urgent);
  OB.enqueue({
    thread: m.thread, method: 'editMessageText', ordered: false, maxAttempts: 6, dedupe: `edit:${m.status_mid}`,
    params: { chat_id: CHAT, message_id: m.status_mid, text, reply_markup: override ? { inline_keyboard: [] } : statusMarkup(m.seq, !!m.urgent, stage) },
  });
}

// --- жизненный цикл -----------------------------------------------------------
export function markRead(m) {
  const first = !m.read;
  q('UPDATE messages SET read=COALESCE(read, ?) WHERE id=?').run(now(), m.id);
  const nm = q('SELECT * FROM messages WHERE id=?').get(m.id);
  if (first && !nm.answered) editStatus(nm);
  emitMessage(m.id);
}

export function markAnswered(thread, seqs, answerMsgId) {
  for (const seq of seqs) {
    const m = msgBySeqIn(thread, seq);
    if (!m) continue;
    q('UPDATE messages SET answered=COALESCE(answered, ?), read=COALESCE(read, ?), answer_mid=? WHERE id=?').run(now(), now(), answerMsgId, m.id);
    const nm = q('SELECT * FROM messages WHERE id=?').get(m.id);
    editStatus(nm);
    if (m.mid && m.kind !== 'button') {
      OB.enqueue({ thread: m.thread, method: 'setMessageReaction', ordered: false, maxAttempts: 6,
        params: { chat_id: CHAT, message_id: m.mid, reaction: [{ type: 'emoji', emoji: EMOJI_ANSWERED }] } });
    }
    emitMessage(m.id);
  }
}

export function markUrgent(m) {
  q('UPDATE messages SET urgent=COALESCE(urgent, ?) WHERE id=?').run(now(), m.id);
  editStatus(q('SELECT * FROM messages WHERE id=?').get(m.id));
  emitMessage(m.id);
  bus.emit('inbound', m.thread, m.seq);
}

export function markWithdrawn(m, reason) {
  q('UPDATE messages SET withdrawn=COALESCE(withdrawn, ?) WHERE id=?').run(now(), m.id);
  const nm = q('SELECT * FROM messages WHERE id=?').get(m.id);
  if (nm.status_mid) editStatus(nm, '🗑 Отозвано');
  L.info(`отозвано seq=${m.seq} thread=${m.thread} (${reason})`);
  bus.emit('withdrawn', m);
  emitMessage(m.id);
}

// --- выборки для агента -------------------------------------------------------
export function unread(thread) {
  return q(`SELECT * FROM messages WHERE thread=? AND dir='in' AND read IS NULL AND answered IS NULL AND withdrawn IS NULL ORDER BY seq`).all(Number(thread));
}
export function owed(thread) {
  return q(`SELECT * FROM messages WHERE thread=? AND dir='in' AND read IS NOT NULL AND answered IS NULL AND withdrawn IS NULL ORDER BY seq`).all(Number(thread));
}
// Последнее, ради чего стоит будить: тихие уведомления (rec.quiet) ждут следующего чтения.
export function hasLoud(thread, after) {
  return !!q("SELECT 1 FROM messages WHERE thread=? AND seq>? AND dir='in' AND withdrawn IS NULL AND json_extract(rec, '$.quiet') IS NULL LIMIT 1").get(Number(thread), Number(after) || 0);
}
export function latestSeqFor(thread) {
  return q("SELECT MAX(seq) s FROM messages WHERE thread=? AND dir='in'").get(Number(thread)).s || 0;
}
export function pendingAfter(thread, after) {
  return q("SELECT * FROM messages WHERE thread=? AND dir='in' AND seq>? ORDER BY seq").all(Number(thread), after);
}

// --- ссылки в Mini App / пульт -------------------------------------------------------
// Имя бота запоминается в базе: сразу после рестарта getMe ещё не ответил, и без этого
// кнопки «Открыть файл» уходили бы на сайт пульта вместо Mini App.
let BOT_USERNAME = null;
let BOT_MAIN_APP = false;
export function setBotUsername(u, mainApp = false) {
  BOT_USERNAME = u; BOT_MAIN_APP = !!mainApp;
  setSetting('bot_identity', { username: u, mainApp: !!mainApp });
}
function botIdentity() {
  if (!BOT_USERNAME) { const b = setting('bot_identity'); if (b) { BOT_USERNAME = b.username; BOT_MAIN_APP = !!b.mainApp; } }
}
export function botUsername() { botIdentity(); return BOT_USERNAME; }
// Ссылка, открывающая пульт на нужном топике (и сообщении): Mini App, если заведён, иначе веб.
export function panelLink(thread, msgId = null) {
  botIdentity();
  const short = setting('miniapp_short_name', '');
  const sp = `t${thread}${msgId ? `_m${msgId}` : ''}`;
  if (short && BOT_USERNAME) return `https://t.me/${BOT_USERNAME}/${short}?startapp=${sp}`;
  // Главная Mini App бота (BotFather → Configure Mini App): короткое имя не нужно.
  if (BOT_MAIN_APP && BOT_USERNAME) return `https://t.me/${BOT_USERNAME}?startapp=${sp}`;
  const pub = (setting('public_url', '') || '').replace(/\/$/, '');
  if (pub) return `${pub}/#/t/${thread}${msgId ? `/m/${msgId}` : ''}`;
  return null;
}
export const bigFileLimit = () => Math.max(1, Number(setting('big_file_mb', 20))) * 1048576;
const mb = (n) => (n / 1048576).toFixed(n < 10485760 ? 1 : 0);

// --- исходящие ----------------------------------------------------------------
// Записать исходящее в историю (для веба) и поставить в очередь. Возвращает {msgId, jobIds}.
export function sendText(thread, text, { html = false, md = false, replyMid = null, markup = null, source = 'agent', fromName = null, kind = 'text', extra = null } = {}) {
  thread = Number(thread);
  if (md) { text = mdToHtml(text); html = true; }
  const r = q(`INSERT INTO messages(thread, dir, source, from_name, kind, text, html, rec, ts, reply_to_mid)
               VALUES(?,?,?,?,?,?,?,?,?,?)`).run(thread, 'out', source, fromName, kind, text, html ? 1 : 0,
    JSON.stringify({ markup: markup || null, ...(extra || {}) }), now(), replyMid);
  const msgId = Number(r.lastInsertRowid);
  const chunks = chunkText(text);
  const jobIds = chunks.map((ch, i) => OB.enqueue({
    thread, method: 'sendMessage',
    params: {
      chat_id: CHAT, message_thread_id: thread, text: ch,
      parse_mode: html ? 'HTML' : undefined,
      reply_parameters: i === 0 && replyMid ? TG.replyParams(replyMid) : undefined,
      reply_markup: markup && i === chunks.length - 1 ? markup : undefined,
    },
    after: { type: i === 0 ? 'msg_mid' : 'msg_chunk', msg_id: msgId },
  }));
  emitMessage(msgId);
  return { msgId, jobIds, chunks: chunks.length };
}

export function sendFile(thread, filePath, { method = 'sendDocument', field = 'document', ctype, caption = null, html = false, replyMid = null, source = 'agent', fromName = null, kind = 'file', name = null } = {}) {
  thread = Number(thread);
  const r = q(`INSERT INTO messages(thread, dir, source, from_name, kind, text, html, rec, ts, reply_to_mid)
               VALUES(?,?,?,?,?,?,?,?,?,?)`).run(thread, 'out', source, fromName, kind, caption || '', html ? 1 : 0,
    JSON.stringify({ file: filePath, filename: name || path.basename(filePath), method }), now(), replyMid);
  const msgId = Number(r.lastInsertRowid);
  let size = 0;
  try { size = fs.statSync(filePath).size; } catch {}
  if (size > bigFileLimit()) {
    // Больше порога — в группу не грузим (Bot API режет), а даём кнопку на файл в Mini App.
    const link = panelLink(thread, msgId);
    const nm = name || path.basename(filePath);
    const text = `📦 <b>${htmlEscape(nm)}</b> · ${mb(size)} МБ\n` + (caption ? (html ? caption : htmlEscape(caption)) + '\n' : '') +
      (link ? 'Файл больше лимита Telegram — открой его в пульте.' : 'Файл больше лимита Telegram и лежит в пульте (адрес пульта не настроен в админке).');
    q('UPDATE messages SET rec=? WHERE id=?').run(JSON.stringify({ file: filePath, filename: nm, method, size, viaPanel: true }), msgId);
    const jobId = OB.enqueue({ thread, method: 'sendMessage', after: { type: 'msg_mid', msg_id: msgId },
      params: { chat_id: CHAT, message_thread_id: thread, text, parse_mode: 'HTML', reply_parameters: replyMid ? TG.replyParams(replyMid) : undefined,
        reply_markup: link ? { inline_keyboard: [[{ text: '📂 Открыть файл', url: link }, { text: '🔗 Поделиться', callback_data: `shr:${msgId}` }]] } : undefined } });
    emitMessage(msgId);
    return { msgId, jobIds: [jobId], viaPanel: true, size };
  }
  const params = { chat_id: CHAT, message_thread_id: thread, caption: caption || undefined,
    parse_mode: caption && html ? 'HTML' : undefined, reply_parameters: replyMid ? TG.replyParams(replyMid) : undefined };
  if (method === 'sendVideo') params.supports_streaming = true;
  const jobId = OB.enqueue({ thread, method, params, file: { field, path: filePath, name: name || path.basename(filePath), ctype },
    after: { type: 'msg_mid', msg_id: msgId } });
  emitMessage(msgId);
  return { msgId, jobIds: [jobId], size };
}

OB.onAfter('msg_mid', (a, res) => {
  q('UPDATE messages SET mid=?, send_error=NULL WHERE id=?').run(res?.message_id ?? null, a.msg_id);
  emitMessage(a.msg_id);
});
// Остальные куски длинного сообщения: ответ на любой из них — ответ на это сообщение.
OB.onAfter('msg_chunk', (a, res) => {
  const m = res?.message_id ? q('SELECT rec FROM messages WHERE id=?').get(a.msg_id) : null;
  if (!m) return;
  const rec = JSON.parse(m.rec || '{}');
  rec.chunks = [...(rec.chunks || []), res.message_id];
  q('UPDATE messages SET rec=? WHERE id=?').run(JSON.stringify(rec), a.msg_id);
});
OB.onFail('msg_mid', (a, err) => {
  q('UPDATE messages SET send_error=? WHERE id=?').run(err, a.msg_id);
  emitMessage(a.msg_id);
});

// Служебное сообщение в топик (ответ на /ping, уведомления сервиса).
export function notice(thread, text, replyMid = null, markup = null) {
  return sendText(thread, text, { source: 'service', replyMid, markup });
}

// --- события для веба -----------------------------------------------------------
export function emitMessage(id) { bus.emit('message', id); }

// Подписанные ссылки на вложения: в адресе нет сессионного токена (он не утечёт во внешний
// браузер / менеджер загрузок), ссылка живёт 7 дней.
function mediaSecret() {
  let s = setting('media_secret');
  if (!s) { s = crypto.randomBytes(32).toString('hex'); setSetting('media_secret', s); }
  return s;
}
const sig = (p, e) => crypto.createHmac('sha256', mediaSecret()).update(`${p}|${e}`).digest('base64url').slice(0, 32);
export function mediaUrl(p) {
  const e = Math.floor(now()) + 7 * 86400;
  return `/media?p=${encodeURIComponent(p)}&e=${e}&s=${sig(p, e)}`;
}
export function mediaSigOk(p, e, s) {
  if (!p || !e || !s || Number(e) < now()) return false;
  const want = sig(p, e);
  return s.length === want.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(want));
}

export function messageView(m) {
  const rec = recOf(m);
  const files = rec.files || (rec.file ? [rec.file] : []);
  return {
    id: m.id, seq: m.seq, thread: m.thread, dir: m.dir, source: m.source, mid: m.mid,
    from: m.from_name, kind: m.kind, text: m.text, html: !!m.html, ts: m.ts,
    stage: m.dir === 'in' ? stageOf(m) : null, urgent: !!m.urgent, withdrawn: !!m.withdrawn,
    edited: !!m.edited, chosen: m.chosen, error: m.send_error, pending: m.dir === 'out' && !m.mid && !m.send_error,
    replyTo: rec.reply_to || null, quote: rec.quote || null,
    file: rec.file || null, files: rec.files || null, urls: files.map(mediaUrl), filename: rec.filename || null, mime: rec.mime || null, size: rec.size || null,
    links: rec.links || null, markup: rec.markup || null, button: rec.button || null,
    transcript: rec.transcript || null, note: rec.download_note || rec.transcript_note || null,
  };
}

export function statusSummary(thread, daemonAlive = true) {
  const un = unread(thread), ow = owed(thread);
  const st = q(`SELECT MAX(delivered) li, MAX(answered) la FROM messages WHERE thread=? AND dir='in'`).get(Number(thread));
  const t = topic(thread) || {};
  const ago = (ts) => {
    if (!ts) return '—';
    const d = Math.floor(now() - ts);
    return d < 60 ? `${d}s ago` : d < 3600 ? `${Math.floor(d / 60)}m ago` : `${Math.floor(d / 3600)}h ago`;
  };
  const urgent = un.filter((m) => m.urgent);
  const lines = [
    `daemon: ${daemonAlive ? 'alive' : 'DOWN'}`,
    `unread (delivered, not read): ${un.length}`,
    `pending (read, not answered): ${ow.length}`,
    `last incoming: ${ago(st.li)}`,
    `last answer: ${ago(st.la)}`,
  ];
  if (urgent.length) lines.splice(1, 0, `❗ urgent unread: ${urgent.length} (read these first)`);
  if (t.stop_requested) lines.push('🛑 STOP REQUESTED — wrap up and clear it (tg-topic stop-ack)');
  return { text: lines.join('\n'), counts: { unread: un.length, pending: ow.length, urgent: urgent.length, stop: !!t.stop_requested } };
}

// Лимиты плана Claude. Живые данные есть только у сессий Claude (инструмент get_usage),
// поэтому их приносит ежечасная проверка диспетчера; здесь — хранение и текст для людей.
export function planUsage() { return setting('plan_usage', null); }
export function setPlanUsage(plan) {
  const windows = (plan?.windows || []).filter((w) => w && w.label).map((w) => ({
    label: String(w.label).slice(0, 60), percentUsed: Number(w.percentUsed) || 0, resetsAt: w.resetsAt || null }));
  if (!windows.length) return false;
  setSetting('plan_usage', { plan: plan.plan || null, windows, at: now() });
  L.info(`лимиты обновлены: ${windows.map((w) => w.label + ' ' + w.percentUsed + '%').join(', ')}`);
  bus.emit('usage');
  return true;
}
const LABELS_RU = { '5-hour limit': '5 часов', 'Weekly · all models': 'неделя, все модели', 'Weekly · Fable': 'неделя, Fable' };
export function planUsageText() {
  const u = planUsage();
  if (!u) return 'Данных о лимитах пока нет — их приносит ежечасная проверка диспетчера.';
  const fmt = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    return d.toLocaleString('ru', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  };
  const mins = Math.round((now() - u.at) / 60);
  return `📊 Лимиты Claude${u.plan ? ' (' + u.plan + ')' : ''}:\n` +
    u.windows.map((w) => `• ${LABELS_RU[w.label] || w.label}: ${w.percentUsed}% использовано${w.resetsAt ? ', сброс ' + fmt(w.resetsAt) + ' МСК' : ''}`).join('\n') +
    `\n(обновлено ${mins < 2 ? 'только что' : mins + ' мин назад'})`;
}

export function mediaPath(tag, uid, ext) {
  return path.join(MEDIA, `${tag}_${uid}${ext || ''}`);
}

export { htmlEscape, MAX_MSG };
