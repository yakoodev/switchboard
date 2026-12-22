// API веб-интерфейса / Mini App: топики, история, отправка от человека (дублируется в
// группу), кнопки, «▶ Запустить», админка (бот, чат, прокси, туннель, лаунчер, сервис).
import fs from 'node:fs';
import os from 'node:os';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { q, now, setting, setSetting } from './db.js';
import { MEDIA, CONFIG_ENV, readEnvFile, writeEnvValue, parseIds, ROOT } from './config.js';
import * as H from './hub.js';
import * as OB from './outbox.js';
import * as TG from './telegram.js';
import * as LA from './launcher.js';
import * as P from './poller.js';
import * as TU from './tunnel.js';
import * as A from './auth.js';
import { htmlEscape } from './format.js';
import * as RL from './relay.js';
import * as G from './groups.js';
import * as GR from './graph.js';
import * as SH from './shares.js';
import * as L from './log.js';

export const runtime = { started: now(), bot: null, chatInfo: null, version: JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version };

// --- топики -------------------------------------------------------------------------
export function topicView(t) {
  const counts = q(`SELECT
      SUM(CASE WHEN read IS NULL AND answered IS NULL AND withdrawn IS NULL THEN 1 ELSE 0 END) unread,
      SUM(CASE WHEN read IS NOT NULL AND answered IS NULL AND withdrawn IS NULL THEN 1 ELSE 0 END) owed,
      SUM(CASE WHEN urgent IS NOT NULL AND answered IS NULL AND withdrawn IS NULL THEN 1 ELSE 0 END) urgent,
      MIN(CASE WHEN answered IS NULL AND withdrawn IS NULL THEN ts END) oldest
    FROM messages WHERE thread=? AND dir='in'`).get(t.thread);
  const last = q("SELECT * FROM messages WHERE thread=? AND kind != 'progress' ORDER BY id DESC LIMIT 1").get(t.thread);
  const d = LA.desktopFor(t.session_id);
  const pres = LA.presence(t);
  return {
    thread: t.thread, name: t.name, base: H.stripStatus(t.name || ''), cwd: t.cwd, status: t.status,
    state: Object.entries(H.STATUS_EMOJI).find(([, e]) => (t.name || '').startsWith(e + ' '))?.[0] || null,
    session: t.session_id, desktop: d ? { localId: d.localId, title: d.title, archived: d.archived, lost: !!d.superseded, lastActivity: d.lastActivity,
      link: `claude://claude.ai/epitaxy/${d.localId}` } : null,
    autoWake: t.auto_wake || 0, stop: !!t.stop_requested,
    unread: counts.unread || 0, owed: counts.owed || 0, urgent: counts.urgent || 0, oldestOpen: counts.oldest || null,
    lastWait: t.last_wait, lastAgent: t.last_agent, presence: pres,
    last: last ? { text: (last.text || '').replace(/<[^>]+>/g, '').slice(0, 140), dir: last.dir, ts: last.ts, from: last.from_name, kind: last.kind } : null,
    updated: last?.ts || t.updated,
  };
}

function topics(all) {
  const rows = q(`SELECT * FROM topics ${all ? '' : "WHERE status='open'"}`).all();
  return rows.map(topicView).sort((a, b) => (b.updated || 0) - (a.updated || 0));
}

function messages(thread, before, limit, around = 0) {
  if (around) {
    // Открыть историю на конкретном сообщении (ссылка из Mini App на большой файл).
    const older = q('SELECT * FROM messages WHERE thread=? AND id<=? ORDER BY id DESC LIMIT ?').all(thread, around, limit);
    const newer = q('SELECT * FROM messages WHERE thread=? AND id>? ORDER BY id LIMIT ?').all(thread, around, limit);
    return [...older.reverse(), ...newer].map(H.messageView);
  }
  const rows = before
    ? q('SELECT * FROM messages WHERE thread=? AND id<? ORDER BY id DESC LIMIT ?').all(thread, before, limit)
    : q('SELECT * FROM messages WHERE thread=? ORDER BY id DESC LIMIT ?').all(thread, limit);
  return rows.reverse().map(H.messageView);
}

// Сообщение человека из веба: бот дублирует его в топик, агент получает как обычное входящее.
async function webSend(thread, who, text, replyToId) {
  const t = H.topic(thread);
  if (!t) throw httpErr(404, 'нет такого топика');
  const name = who.name || 'web';
  const replyMsg = replyToId ? q('SELECT * FROM messages WHERE id=?').get(replyToId) : null;
  const rec = { mid: null, thread_id: String(thread), from: name, kind: 'text', text, ts: now(), via: 'web' };
  if (replyMsg) {
    rec.reply_to = { mid: replyMsg.mid, from: replyMsg.dir === 'out' ? 'bot (this agent)' : replyMsg.from_name, text: (replyMsg.text || '').replace(/<[^>]+>/g, '').slice(0, 200), is_bot: replyMsg.dir === 'out' };
    if (replyMsg.seq) rec.reply_to.seq = replyMsg.seq;
  }
  const seq = H.addInbound(rec, { source: 'web', fromId: who.id || null, bubble: false });
  const m = H.msgBySeq(seq);
  OB.enqueue({
    thread, method: 'sendMessage',
    params: { chat_id: H.chat(), message_thread_id: thread, parse_mode: 'HTML', text: `💬 <b>${htmlEscape(name)}</b> · веб\n${htmlEscape(text)}`,
      reply_parameters: replyMsg?.mid ? TG.replyParams(replyMsg.mid) : undefined },
    after: { type: 'web_mid', msg_id: m.id },
  });
  return seq;
}
OB.onAfter('web_mid', (a, r) => {
  const m = q('SELECT * FROM messages WHERE id=?').get(a.msg_id);
  if (!m) return;
  const rec = { ...H.recOf(m), mid: r.message_id };
  q('UPDATE messages SET mid=?, rec=? WHERE id=?').run(r.message_id, JSON.stringify(rec), m.id);
  q('UPDATE topics SET last_mid=? WHERE thread=?').run(r.message_id, m.thread);
  if (m.answered) {
    OB.enqueue({ thread: m.thread, method: 'setMessageReaction', ordered: false, maxAttempts: 6,
      params: { chat_id: H.chat(), message_id: r.message_id, reaction: [{ type: 'emoji', emoji: H.EMOJI_ANSWERED }] } });
  }
  H.emitMessage(m.id);
});

async function webUpload(thread, who, req, query) {
  const name = path.basename(String(query.get('name') || 'file')).replace(/[^\w.\-а-яА-ЯёЁ ]/g, '_').slice(0, 120) || 'file';
  const caption = String(query.get('caption') || '');
  const dir = path.join(MEDIA, 'web');
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, `${Date.now()}_${name}`);
  let size = 0;
  const limiter = new Transform({ transform(c, _e, cb) { size += c.length; cb(size > 2 * 1024 ** 3 ? httpErr(413, 'файл больше 2 ГБ') : null, c); } });
  try {
    await pipeline(req, limiter, fs.createWriteStream(fp));
  } catch (e) {
    fs.rm(fp, { force: true }, () => {});
    throw e.status ? e : httpErr(400, 'загрузка прервана');
  }
  const isImg = /\.(png|jpe?g|webp)$/i.test(name);
  const rec = { mid: null, thread_id: String(thread), from: who.name || 'web', kind: isImg ? 'photo' : 'document', file: fp, filename: name,
    caption, text: (isImg ? `[photo] ${caption}` : `[document ${name}] ${caption}`).trim(), ts: now(), via: 'web' };
  const seq = H.addInbound(rec, { source: 'web', fromId: who.id || null, bubble: false });
  const m = H.msgBySeq(seq);
  size = fs.statSync(fp).size;
  if (size > H.bigFileLimit()) {
    // Большой файл в группу не дублируем — только отметка с кнопкой в пульт.
    const link = H.panelLink(thread, m.id);
    OB.enqueue({ thread, method: 'sendMessage', after: { type: 'web_mid', msg_id: m.id },
      params: { chat_id: H.chat(), message_thread_id: thread, parse_mode: 'HTML',
        text: `💬 <b>${htmlEscape(who.name || 'web')}</b> · веб\n📦 ${htmlEscape(name)} · ${(size / 1048576).toFixed(0)} МБ${caption ? '\n' + htmlEscape(caption) : ''}`,
        reply_markup: link ? { inline_keyboard: [[{ text: '📂 Открыть файл', url: link }, { text: '🔗 Поделиться', callback_data: `shr:${m.id}` }]] } : undefined } });
    return seq;
  }
  OB.enqueue({ thread, method: isImg ? 'sendPhoto' : 'sendDocument',
    params: { chat_id: H.chat(), message_thread_id: thread, caption: `💬 ${who.name || 'web'} · веб${caption ? '\n' + caption : ''}` },
    file: { field: isImg ? 'photo' : 'document', path: fp, name }, after: { type: 'web_mid', msg_id: m.id } });
  return seq;
}

// --- доктор ----------------------------------------------------------------------------
export async function doctor() {
  const out = [];
  const add = (level, msg) => out.push({ level, msg });
  const env = readEnvFile();
  add(env.TG_TOKEN ? 'pass' : 'fail', `TG_TOKEN ${env.TG_TOKEN ? 'задан' : 'НЕ задан'} (${CONFIG_ENV})`);
  add(env.TG_SUPERGROUP_ID ? 'pass' : 'fail', `TG_SUPERGROUP_ID ${env.TG_SUPERGROUP_ID || 'не задан'}`);
  let me = null;
  try { me = await TG.call('getMe', {}, { timeout: 20 }); runtime.bot = me; add('pass', `бот @${me.username} доступен (маршрут: ${TG.currentRoute()?.label || '—'})`); }
  catch (e) { add('fail', `getMe: ${e.message}`); }
  for (const r of TG.routeHealth()) {
    if (r.enabled === false) continue;
    const p = await TG.probe(r);
    add(p.ok ? 'pass' : 'warn', `маршрут «${r.label}»: ${p.ok ? `ok ${p.latency} мс` : p.error}`);
  }
  if (me) {
    try { const wh = await TG.call('getWebhookInfo'); add(wh.url ? 'fail' : 'pass', wh.url ? `webhook установлен (${wh.url}) — getUpdates не работает` : 'webhook не установлен (polling ok)'); } catch (e) { add('warn', `webhook: ${e.message}`); }
    try {
      const c = await TG.call('getChat', { chat_id: H.chat() });
      runtime.chatInfo = c;
      add(c.type === 'supergroup' && c.is_forum ? 'pass' : 'fail', `чат «${c.title}»: ${c.type}${c.is_forum ? ', темы включены' : ', ТЕМЫ ВЫКЛЮЧЕНЫ'}`);
      const cm = await TG.call('getChatMember', { chat_id: H.chat(), user_id: me.id });
      add(['administrator', 'creator'].includes(cm.status) && (cm.can_manage_topics || cm.status === 'creator') ? 'pass' : 'fail',
        `права бота: ${cm.status}${cm.can_manage_topics ? ', может управлять темами' : ', НЕТ права на темы'}${cm.can_delete_messages ? ', может удалять' : ''}`);
    } catch (e) { add('fail', `чат: ${e.message}`); }
  }
  const allow = P.allowedIds();
  add(allow.size ? 'pass' : 'warn', allow.size ? `allowlist: ${[...allow].join(', ')}` : 'allowlist пуст — управлять агентами может любой участник группы');
  add(P.state.lastOk && now() - P.state.lastOk < 120 ? 'pass' : 'fail', `поллер: последний успешный getUpdates ${P.state.lastOk ? Math.round(now() - P.state.lastOk) + ' с назад' : 'ещё не было'}${P.state.lastError ? ' · ' + P.state.lastError : ''}`);
  const ob = OB.stats();
  add(ob.pending > 20 ? 'warn' : 'pass', `исходящая очередь: ${ob.pending} в ожидании, ${ob.failed24h} не доставлено за сутки`);
  const di = LA.dispatcherInfo();
  add(di.online ? 'pass' : 'warn', di.online ? `диспетчер на связи (${di.title || di.session || '?'})` : 'диспетчер не на связи — «▶ Запустить» через приложение не сработает (запусти сессию со скиллом /tg-dispatcher)');
  const tu = TU.status();
  if (tu.config.enabled) add(['up', 'external'].includes(tu.state) ? 'pass' : 'warn', `туннель: ${tu.state}`);
  return out;
}

// --- админские настройки -------------------------------------------------------------
// Пути к исполняемым файлам (python, ssh) и каталогам из веба не меняются — иначе веб-сессия
// = запуск произвольной программы на машине. Их правят агенты в базе / коде.
const SETTINGS_KEYS = ['public_url', 'miniapp_short_name', 'big_file_mb', 'status_bubbles', 'legacy_mirror', 'wake_prompt', 'auto_wake_all', 'auto_wake_delay'];
const SECRET_KEYS = [];

function adminOverview() {
  const env = readEnvFile();
  const s = {};
  for (const k of SETTINGS_KEYS) s[k] = setting(k);
  for (const k of SECRET_KEYS) s[k] = setting(k) ? '••••••' : '';
  return {
    service: { version: runtime.version, pid: process.pid, started: runtime.started, node: process.version, root: ROOT, port: runtime.port, host: runtime.host },
    bot: runtime.bot, chat: runtime.chatInfo ? { id: runtime.chatInfo.id, title: runtime.chatInfo.title, is_forum: runtime.chatInfo.is_forum } : { id: H.chat() },
    poller: P.state, outbox: OB.stats(), route: TG.currentRoute()?.label || null,
    routes: TG.routeHealth().map(({ rawUrl, ...r }) => r), tunnel: TU.status(), dispatcher: LA.dispatcherInfo(),
    allowlist: [...P.allowedIds()], allowlistSource: Array.isArray(setting('allowed_ids')) ? 'settings' : 'config.env',
    settings: s, configEnv: { TG_SUPERGROUP_ID: env.TG_SUPERGROUP_ID, RETENTION_DAYS: env.RETENTION_DAYS },
  };
}

// --- маршрутизация --------------------------------------------------------------------
export function httpErr(code, msg) { const e = new Error(msg); e.status = code; return e; }

export async function handle(req, url, body, who) {
  const p = url.pathname;
  const m = (re) => p.match(re);
  let r;

  if (p === '/api/me') return { who, bot: runtime.bot ? { username: runtime.bot.username } : null, miniapp: setting('miniapp_short_name', ''), usage: H.planUsage() };
  if (p === '/api/topics') return { topics: topics(url.searchParams.get('all') === '1'), dispatcher: LA.dispatcherInfo() };
  if ((r = m(/^\/api\/topics\/(-?\d+)$/))) {
    const t = H.topic(+r[1]);
    if (!t) throw httpErr(404, 'нет такого топика');
    if (req.method === 'PATCH') {
      const f = {};
      if ('autoWake' in body) f.auto_wake = Number(body.autoWake);
      if (body.name) {
        const nm = String(body.name).slice(0, 128);
        await TG.call('editForumTopic', { chat_id: H.chat(), message_thread_id: t.thread, name: nm });
        f.name = nm;
      }
      if (body.status === 'closed' || body.status === 'open') {
        await TG.call(body.status === 'closed' ? 'closeForumTopic' : 'reopenForumTopic', { chat_id: H.chat(), message_thread_id: t.thread }).catch((e) => { if (!/NOT_MODIFIED/.test(e.message)) throw e; });
        f.status = body.status;
      }
      H.ensureTopic(t.thread, f);
    }
    return { topic: topicView(H.topic(t.thread)) };
  }
  if ((r = m(/^\/api\/topics\/(-?\d+)\/messages$/))) {
    const limit = Math.max(1, Math.min(+url.searchParams.get('limit') || 60, 200));
    return { messages: messages(+r[1], +url.searchParams.get('before') || 0, limit, +url.searchParams.get('around') || 0) };
  }
  if ((r = m(/^\/api\/topics\/(-?\d+)\/media$/))) {
    const rows = q(`SELECT * FROM messages WHERE thread=? AND (json_extract(rec, '$.file') IS NOT NULL OR json_array_length(json_extract(rec, '$.files')) > 0)
                    ORDER BY id DESC LIMIT 300`).all(+r[1]);
    return { messages: rows.map(H.messageView) };
  }
  if ((r = m(/^\/api\/topics\/(-?\d+)\/send$/)) && req.method === 'POST') {
    const text = String(body.text || '').trim();
    if (!text) throw httpErr(400, 'пустое сообщение');
    return { seq: await webSend(+r[1], who, text, body.replyTo || null) };
  }
  if ((r = m(/^\/api\/topics\/(-?\d+)\/upload$/)) && req.method === 'POST') return { seq: await webUpload(+r[1], who, req, url.searchParams) };
  if ((r = m(/^\/api\/topics\/(-?\d+)\/button$/)) && req.method === 'POST') {
    const out = q("SELECT * FROM messages WHERE id=? AND dir='out' AND thread=?").get(body.id, +r[1]);
    if (!out) throw httpErr(404, 'нет такого сообщения');
    if (out.chosen) throw httpErr(409, 'уже выбрано');
    const kb = (H.recOf(out).markup?.inline_keyboard || []).flat();
    if (!kb.some((b) => b.callback_data === String(body.data))) throw httpErr(400, 'нет такой кнопки');
    q('UPDATE messages SET chosen=? WHERE id=?').run(String(body.data), out.id);
    H.emitMessage(out.id);
    return { seq: P.chooseButton(+r[1], out.mid, String(body.data), who.name || 'web', null) };
  }
  if ((r = m(/^\/api\/topics\/(-?\d+)\/wake$/)) && req.method === 'POST') return LA.wake(+r[1], who.name, { force: !!body.force });
  if ((r = m(/^\/api\/topics\/(-?\d+)\/stop$/)) && req.method === 'POST') {
    H.ensureTopic(+r[1], { stop_requested: now() });
    H.notice(+r[1], `🛑 Остановка запрошена из веба (${who.name}) — агент свернёт задачу на ближайшем шаге.`);
    H.bus.emit('inbound', +r[1], 0);
    return { ok: true };
  }
  if ((r = m(/^\/api\/topics\/(-?\d+)\/wakes$/))) return { wakes: q('SELECT id, status, trigger, by_whom, created, dispatched, ended, result FROM wakes WHERE thread=? ORDER BY id DESC LIMIT 20').all(+r[1]) };
  if ((r = m(/^\/api\/messages\/(\d+)\/(urgent|withdraw)$/)) && req.method === 'POST') {
    const msg = q("SELECT * FROM messages WHERE id=? AND dir='in'").get(+r[1]);
    if (!msg) throw httpErr(404, 'нет такого сообщения');
    if (r[2] === 'urgent') H.markUrgent(msg); else H.markWithdrawn(msg, `веб (${who.name})`);
    return { ok: true };
  }
  if ((r = m(/^\/api\/wakes\/(\d+)\/cancel$/)) && req.method === 'POST') return { ok: LA.cancelWake(+r[1]) };
  if ((r = m(/^\/api\/messages\/(\d+)\/share$/)) && req.method === 'POST') {
    const msg = q('SELECT * FROM messages WHERE id=?').get(+r[1]);
    if (!msg) throw httpErr(404, 'нет такого сообщения');
    const s = SH.create(msg, { i: +body.i || 0, days: body.days, by: who.name || 'веб' });
    if (s.error) throw httpErr(400, s.error);
    return s;
  }
  if (p === '/api/share' && req.method === 'POST') {
    const entries = (Array.isArray(body.items) ? body.items : []).map((x) => ({ m: q('SELECT * FROM messages WHERE id=?').get(+x.id), i: +x.i || 0 }));
    const s = SH.createMany(entries, { days: body.days, by: who.name || 'веб' });
    if (s.error) throw httpErr(400, s.error);
    return s;
  }
  if (p === '/api/shares') return { shares: SH.list({ thread: +url.searchParams.get('thread') || null }) };
  if ((r = m(/^\/api\/shares\/([\w-]+)\/revoke$/)) && req.method === 'POST') {
    const s = SH.revoke(r[1], who.name || 'веб');
    if (s.error) throw httpErr(400, s.error);
    return s;
  }
  if (p === '/api/relays') return { relays: RL.list({ status: url.searchParams.get('status') || null, limit: 100 }), rules: RL.rules(), dialogs: RL.dialogs(), ...G.state() };
  if ((r = m(/^\/api\/dialogs\/(\d+)\/end$/)) && req.method === 'POST') {
    const d = RL.endDialog(+r[1], `владелец (${who.name || 'веб'})`);
    if (d.error) throw httpErr(409, d.error);
    return d;
  }
  if ((r = m(/^\/api\/relays\/(\d+)\/decide$/)) && req.method === 'POST') {
    const d = RL.decide(+r[1], String(body.action), who.name || 'веб', body.step || null);
    if (d.error) throw httpErr(409, d.error);
    return d;
  }
  if (p === '/api/admin/dispatcher/reset' && req.method === 'POST') {
    if (!A.isAdmin(who)) throw httpErr(403, 'только администратор');
    LA.resetDispatcher();
    return { ok: true };
  }
  if (p === '/api/graph') return GR.graph(Number(url.searchParams.get('days')) || 0);
  if ((r = m(/^\/api\/graph\/(-?\d+)\/(-?\d+)$/))) return GR.pair(+r[1], +r[2]);

  // --- админка: только вход по паролю или пользователь Telegram из allowlist ---
  if (p.startsWith('/api/admin/') && !A.isAdmin(who)) throw httpErr(403, 'админка доступна только администратору');
  if (p === '/api/admin/relay-rules' && req.method === 'PUT') { RL.saveRules(body.rules); return { rules: RL.rules() }; }
  if (p === '/api/admin/pair-rule' && req.method === 'POST') {
    const d = GR.setPairRule(Number(body.from), Number(body.to), body.action || null);
    if (d.error) throw httpErr(400, d.error);
    return GR.pair(Number(body.from), Number(body.to));
  }
  if (p === '/api/admin/groups' && req.method === 'POST') {
    const by = who.name || 'веб', { act, id, thread, name, on, kind } = body;
    const d = act === 'create' ? G.create(name, [], by) : act === 'rename' ? G.rename(id, name) : act === 'remove' ? G.remove(id, by)
      : act === 'member' ? G.setMember(id, thread, !!on, by) : act === 'trust' ? (kind ? G.setTrust(thread, kind, by) : G.dropTrust(thread, by))
      : act === 'pause' ? G.setPaused(!!on, by) : { error: 'неизвестное действие' };
    if (d.error) throw httpErr(400, d.error);
    return G.state();
  }
  if (p === '/api/admin/overview') return adminOverview();
  if (p === '/api/admin/doctor' && req.method === 'POST') return { checks: await doctor() };
  if (p === '/api/admin/logs') return { logs: L.recent(+url.searchParams.get('n') || 300, url.searchParams.get('level') || null) };
  if (p === '/api/admin/outbox') return { stats: OB.stats(), pending: OB.pendingList(100) };
  if (p === '/api/admin/outbox/retry' && req.method === 'POST') { OB.retryNow(); return { ok: true }; }
  if (p === '/api/admin/restart' && req.method === 'POST') { setTimeout(() => process.exit(75), 300); return { ok: true }; }
  if (p === '/api/admin/settings' && req.method === 'PUT') {
    for (const [k, v] of Object.entries(body || {})) {
      if (SETTINGS_KEYS.includes(k)) setSetting(k, v);
      else if (SECRET_KEYS.includes(k) && v !== '••••••') setSetting(k, v || null);
    }
    return adminOverview();
  }
  if (p === '/api/admin/password' && req.method === 'POST') {
    if (String(body.password || '').length < 8) throw httpErr(400, 'минимум 8 символов');
    A.setAdminPassword(String(body.password), (req.headers.authorization || '').replace(/^Bearer /, ''));
    return { ok: true };
  }
  if (p === '/api/admin/allowlist' && req.method === 'PUT') {
    const ids = parseIds((body.ids || []).join(','));
    setSetting('allowed_ids', ids);
    try { writeEnvValue('TG_ALLOWED_USER_IDS', ids.join(',')); } catch (e) { L.warn('config.env', e.message); }
    return adminOverview();
  }
  if (p === '/api/admin/chat' && req.method === 'PUT') {
    const id = String(body.id || '').trim();
    if (!/^-100\d+$/.test(id)) throw httpErr(400, 'id супергруппы вида -100…');
    const c = await TG.call('getChat', { chat_id: id });
    writeEnvValue('TG_SUPERGROUP_ID', id);
    H.setChat(id);
    runtime.chatInfo = c;
    return adminOverview();
  }
  if (p === '/api/admin/routes' && req.method === 'PUT') {
    const list = (body.routes || []).map((x, i) => {
      const prev = TG.routes().find((o) => o.id === x.id);
      let u = String(x.url || '').trim();
      if (prev && u === TG.maskUrl(prev.url)) u = prev.url; // маска пришла обратно — пароль не менялся
      return { id: x.id || `r${Date.now()}${i}`, label: String(x.label || u || 'Напрямую').slice(0, 60), url: u, enabled: x.enabled !== false };
    });
    if (!list.length) throw httpErr(400, 'нужен хотя бы один маршрут');
    TG.saveRoutes(list);
    TG.resetAgents();
    const first = list.find((x) => x.enabled && x.url);
    try { writeEnvValue('TG_PROXY', first ? first.url : ''); } catch {}
    return adminOverview();
  }
  if (p === '/api/admin/routes/test' && req.method === 'POST') {
    const route = body.id ? TG.routes().find((x) => x.id === body.id) : { id: 'test', label: 'test', url: String(body.url || '') };
    if (!route) throw httpErr(404, 'нет маршрута');
    return TG.probe(route);
  }
  if (p === '/api/admin/tunnel' && req.method === 'PUT') {
    // Только безопасные поля: никаких своих аргументов ssh (-o ProxyCommand=… = запуск кода).
    const cfg = { enabled: !!body.enabled };
    if (body.host !== undefined) {
      if (!/^[\w.-]+@[\w.-]+$/.test(String(body.host))) throw httpErr(400, 'сервер в виде user@host');
      cfg.host = String(body.host);
    }
    if (body.key !== undefined) {
      const k = path.resolve(String(body.key));
      if (!k.startsWith(path.join(os.homedir(), '.ssh') + path.sep) || !fs.existsSync(k)) throw httpErr(400, 'ключ должен лежать в ~/.ssh');
      cfg.key = k;
    }
    if (body.port !== undefined) {
      const port = Number(body.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw httpErr(400, 'порт 1024–65535');
      cfg.port = port;
    }
    TU.save(cfg);
    return adminOverview();
  }
  if (p === '/api/admin/tunnel/restart' && req.method === 'POST') { TU.restart(); return { ok: true }; }
  if (p === '/api/admin/miniapp/post' && req.method === 'POST') {
    // Кнопка для группы: web_app-кнопки в группах запрещены, поэтому ссылка на Direct Link Mini App.
    const short = setting('miniapp_short_name', '');
    if (!short || !runtime.bot) throw httpErr(400, 'задай short name Mini App (BotFather → /newapp)');
    const link = `https://t.me/${runtime.bot.username}/${short}`;
    const thread = body.thread ? Number(body.thread) : null;
    await TG.call('sendMessage', { chat_id: H.chat(), message_thread_id: thread || undefined, text: '📟 Пульт агентов',
      reply_markup: { inline_keyboard: [[{ text: 'Открыть пульт', url: thread ? `${link}?startapp=t${thread}` : link }]] } });
    return { ok: true, link };
  }
  if (p === '/api/admin/miniapp/menu' && req.method === 'POST') {
    const u = setting('public_url', '');
    if (!/^https:\/\//.test(u)) throw httpErr(400, 'нужен публичный https-адрес (Сервис → публичный URL)');
    await TG.call('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Пульт', web_app: { url: u } } });
    return { ok: true };
  }
  if (p === '/api/admin/audit') {
    return { audit: q('SELECT * FROM audit ORDER BY id DESC LIMIT 100').all().map((a) => ({ ...a,
      ownName: a.own_thread ? H.topic(a.own_thread)?.name : null, name: a.thread ? H.topic(a.thread)?.name : null,
      title: a.session ? LA.desktopFor(a.session)?.title : null })) };
  }
  if (p === '/api/admin/desktop-sessions') {
    const d = LA.desktopSessions(true);
    return { sessions: [...d.byCli.values()].sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0)).slice(0, 100) };
  }
  throw httpErr(404, 'нет такого метода');
}

export function mediaAllowed(fp) {
  if (!fp) return null;
  const abs = path.resolve(fp);
  // Только файлы, которые реально числятся вложениями сообщений (поле file / files), —
  // а не любой путь, упомянутый где-то в тексте.
  const hit = q(`SELECT 1 FROM messages WHERE json_extract(rec, '$.file') = ?
                 OR EXISTS (SELECT 1 FROM json_each(rec, '$.files') WHERE value = ?) LIMIT 1`).get(abs, abs);
  if (hit) return abs;
  // Свои загрузки из веба лежат в media/web — их тоже ищем по записи.
  return null;
}
