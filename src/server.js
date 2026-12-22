// switchboard — коммутатор: агенты Claude Code ⇄ форум-группа Telegram ⇄ веб/Mini App.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { q, now, setting, meta, setMeta } from './db.js';
import { ROOT, STATE, MEDIA, SERVICE_FILE, readEnvFile } from './config.js';
import * as L from './log.js';
import * as TG from './telegram.js';
import * as H from './hub.js';
import * as OB from './outbox.js';
import * as P from './poller.js';
import * as LA from './launcher.js';
import * as TU from './tunnel.js';
import * as A from './auth.js';
import * as AG from './agentapi.js';
import * as W from './webapi.js';
import { importLegacy } from './migrate.js';
import * as RL from './relay.js';
import * as CF from './conf.js';
import * as SH from './shares.js';
import * as DV from './devices.js';

const PORT = Number(process.env.SWITCHBOARD_PORT || setting('port', 8787));
const HOST = process.env.SWITCHBOARD_HOST || setting('host', '0.0.0.0');
const NO_POLL = !!process.env.SWITCHBOARD_NO_POLL;
W.runtime.port = PORT;
W.runtime.host = HOST;

// --- старт ---------------------------------------------------------------------------
const env = readEnvFile();
TG.setToken(env.TG_TOKEN || '');
H.setChat(env.TG_SUPERGROUP_ID || null);
if (!env.TG_TOKEN || !env.TG_SUPERGROUP_ID) L.error('в config.env нет TG_TOKEN / TG_SUPERGROUP_ID — сервис поднимется, но Telegram работать не будет');

if (process.argv.includes('--reimport')) importLegacy({ force: true });
else importLegacy();

const firstPw = A.ensureAdminPassword();
if (firstPw) L.info('сгенерирован пароль администратора — лежит в ~/.claude/tg/admin-password.txt');

OB.start();
P.setCommandHooks({
  wake: (thread, by) => LA.wake(thread, by, { trigger: 'telegram' }),
  relay: (id, action, by, step, mid) => RL.decide(id, action, by, step, mid),
  endDialog: (id, by) => RL.endDialog(id, by),
  extendDialog: (id, grant, by) => RL.extendDialog(id, grant, by),
  presence: (thread) => { const t = H.topic(thread); return t ? `agent: ${LA.presence(t).label}` : ''; },
  session: LA,
});
if (!NO_POLL && env.TG_TOKEN) P.run();
else L.warn('поллер выключен (SWITCHBOARD_NO_POLL)');
TU.start();

// Фоновые проверки: маршруты, бот, чистка.
async function refreshBot() {
  try { W.runtime.bot = await TG.call('getMe', {}, { timeout: 20 }); H.setBotUsername(W.runtime.bot.username, W.runtime.bot.has_main_web_app); } catch {}
  try { W.runtime.chatInfo = await TG.call('getChat', { chat_id: H.chat() }, { timeout: 20 }); } catch {}
  // Команды в меню «/» группы.
  try {
    await TG.call('setMyCommands', { commands: P.COMMANDS.map(([command, description]) => ({ command, description })),
      scope: { type: 'chat', chat_id: H.chat() } }, { timeout: 20 });
  } catch (e) { L.warn('setMyCommands', e.message); }
}
if (env.TG_TOKEN) setTimeout(refreshBot, 1500);
setInterval(() => TG.probeAll().catch(() => {}), 60000).unref();
setInterval(() => {
  OB.prune();
  const days = parseInt(readEnvFile().RETENTION_DAYS || '14', 10);
  if (days > 0) pruneMedia(days);
}, 6 * 3600 * 1000).unref();

// Сторож: поллер жив, но Telegram молчит дольше 3 минут (то самое «тг висит») — перезапуск
// процесса: новые сокеты, новые агенты прокси. Не чаще раза в 10 минут, чтобы при настоящей
// недоступности Telegram не крутиться в цикле рестартов.
setInterval(() => {
  if (NO_POLL || !P.state.running) return;
  const t = now();
  const quiet = t - Math.max(P.state.lastOk || 0, P.state.progress || 0, P.state.started || 0);
  if (quiet < 180) return;
  const last = parseFloat(meta('watchdog_restart', '0'));
  if (t - last < 600) return;
  setMeta('watchdog_restart', t);
  L.error(`сторож: getUpdates молчит ${Math.round(quiet)} с (${P.state.lastError || 'без ошибки'}) — перезапускаю сервис`);
  setTimeout(() => process.exit(75), 500);
}, 30000).unref();

// Совместимость: свежий daemon.lock не даёт старым скриптам поднять второй getUpdates-поллер.
function legacyLock() {
  try {
    fs.writeFileSync(path.join(STATE, 'daemon.lock'), JSON.stringify({ pid: process.pid, heartbeat: now(), started: W.runtime.started, status: 'switchboard' }));
  } catch {}
}
legacyLock();
setInterval(legacyLock, 20000).unref();

function pruneMedia(days) {
  const cutoff = Date.now() - days * 86400000;
  let n = 0;
  const walk = (dir) => {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      try {
        const s = fs.statSync(p);
        if (s.isDirectory()) walk(p);
        else if (s.mtimeMs < cutoff) { fs.unlinkSync(p); n++; }
      } catch {}
    }
  };
  walk(MEDIA);
  if (n) L.info(`удалено старых медиа: ${n}`);
}

// --- HTTP ----------------------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.pdf': 'application/pdf', '.webm': 'video/webm', '.mov': 'video/quicktime' };

function send(res, status, obj, headers = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { req.destroy(); reject(W.httpErr(413, 'слишком большой запрос')); } else chunks.push(c); });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      if (!s) return resolve({});
      try { resolve(JSON.parse(s)); } catch { reject(W.httpErr(400, 'ожидался JSON')); }
    });
    req.on('error', reject);
  });
}

// X-Forwarded-For верим только от прокси в локальной сети — иначе лимит попыток пароля
// обходится подделкой заголовка.
function clientIp(req) {
  const remote = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const trusted = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fc|fd)/.test(remote);
  return trusted && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : remote;
}
// Прямое локальное подключение (не через прокси публичного адреса): ключ ПК работает только так.
function directLocal(req) {
  const remote = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (!/^(127\.|::1$)/.test(remote)) return false;
  const h = req.headers;
  return !(h['x-forwarded-for'] || h['cf-connecting-ip'] || h['x-real-ip'] || h['forwarded'] || h['cf-ray']);
}
// Подбор ключей агента извне: после 30 неудач за 10 минут с одного адреса — пауза на 10 минут.
const badKeys = new Map(); // ip -> { n, since }
function keyLimited(ip) { const b = badKeys.get(ip); return !!b && b.n >= 30 && Date.now() - b.since < 600000; }
function keyFailed(ip) {
  const b = badKeys.get(ip);
  if (!b || Date.now() - b.since > 600000) badKeys.set(ip, { n: 1, since: Date.now() }); else b.n++;
  if (badKeys.size > 5000) badKeys.clear();
}
function bearer(req, url) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return h.slice(7);
  return url.searchParams.get('t') || null;
}

const AGENT_ROUTES = {
  '/api/agent/topic': AG.topicCmd, '/api/agent/wait': AG.wait, '/api/agent/inbox': AG.inbox, '/api/agent/send': AG.send,
  '/api/agent/photo': AG.photo, '/api/agent/share': AG.share, '/api/agent/progress': AG.progress, '/api/agent/react': AG.react, '/api/agent/typing': AG.typing,
  '/api/agent/status': AG.status, '/api/agent/ask': AG.ask, '/api/agent/conf': AG.conf, '/api/agent/dispatch/wait': AG.dispatchWait, '/api/agent/dispatch/alive': AG.dispatchAlive, '/api/agent/usage': AG.usage, '/api/agent/dispatch/report': AG.dispatchReport,
};

// Что можно агентам других устройств: переписка в своём топике. Без диспетчера, лимитов, службы.
const DEVICE_ROUTES = new Set(['/api/agent/topic', '/api/agent/wait', '/api/agent/inbox', '/api/agent/send', '/api/agent/photo',
  '/api/agent/share', '/api/agent/progress', '/api/agent/react', '/api/agent/typing', '/api/agent/status', '/api/agent/ask', '/api/agent/conf']);

// Устройство скачивает файл из своего топика (фото/голосовое владельца и т.п.): только то, что
// упомянуто в сообщениях его топика, или свои же загрузки.
function sendDeviceFile(req, res, device, body) {
  let thread;
  try { thread = H.resolveThread({ thread: body.thread, session: body.session }); } catch (e) { return send(res, 200, { out: e.message, code: 1 }); }
  const fp = path.resolve(String(body.path || ''));
  const mine = DV.inside(DV.uploadDir(device), fp);
  const listed = DV.inside(MEDIA, fp) && q('SELECT 1 FROM messages WHERE thread=? AND instr(rec, ?) > 0 LIMIT 1').get(thread, JSON.stringify(fp).slice(1, -1));
  if (!(mine || listed || (DV.inside(MEDIA, fp) && CF.hasFile(thread, fp))) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) return send(res, 404, { error: 'нет такого файла в твоём топике' });
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(fp).size });
  fs.createReadStream(fp).pipe(res);
}

// Агенту — без номеров и названий чужих топиков (он вообще не должен про них знать).
function redact(text) {
  return String(text).replace(/(thread|топик|цель|свой)[= ]-?\d+/gi, '$1=…').replace(/«[^»]*»/g, '«…»').replace(/\d+ → \d+/g, '… → …')
    .replace(/(сессия|session|host|data)=\S+/gi, '$1=…').replace(/local_[0-9a-f-]+/gi, 'local_…')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '…');
}

async function agentService(p, body, url) {
  if (p === '/api/agent/service/health') {
    return { ok: true, pid: process.pid, version: W.runtime.version, uptime: Math.round(now() - W.runtime.started), root: ROOT,
      poller: P.state, outbox: OB.stats(), route: TG.currentRoute()?.label || null, dispatcher: LA.dispatcherInfo(), tunnel: TU.status().state };
  }
  if (p === '/api/agent/service/logs') return { logs: L.recent(+url.searchParams.get('n') || 200, url.searchParams.get('level') || null).map((l) => ({ ...l, msg: redact(l.msg) })) };
  if (p === '/api/agent/service/doctor') return { checks: await W.doctor() };
  if (p === '/api/agent/service/outbox') return { stats: OB.stats(), pending: OB.pendingList(100).map((j) => ({ ...j, thread: '…' })) };
  if (p === '/api/agent/service/retry') { OB.retryNow(); return { ok: true }; }
  if (p === '/api/agent/service/restart') { setTimeout(() => process.exit(75), 300); return { ok: true, note: 'перезапуск через супервизор' }; }
  if (p === '/api/agent/service/routes') return { routes: TG.routeHealth().map(({ rawUrl, ...r }) => r), active: TG.currentRoute()?.label };
  throw W.httpErr(404, 'нет такого метода');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    // --- агенты ---
    if (p.startsWith('/api/agent/')) {
      const ip = clientIp(req);
      if (keyLimited(ip)) return send(res, 429, { error: 'слишком много неверных ключей — подожди 10 минут' });
      const pcKey = A.isAgent(req);
      if (pcKey && !directLocal(req)) return send(res, 403, { error: 'ключ ПК работает только локально; другому устройству нужен свой ключ (node src/devices.js bundle)' });
      const device = pcKey ? 'pc' : DV.byToken(req.headers['x-agent-token']);
      if (!device) { keyFailed(ip); return send(res, 401, { error: 'нужен X-Agent-Token' }); }
      const body = req.method === 'POST' ? await readBody(req, device === 'pc' ? undefined : 80 * 1024 * 1024) : {};
      if (device !== 'pc') {
        // Другое устройство: только свои сессии, только своя папка загрузок, без служебного.
        if (p === '/api/agent/service/health') return send(res, 200, { ok: true, device, version: W.runtime.version, route: TG.currentRoute()?.label || null });
        // Сайдкар устройства: ждёт заявки на побудку своих агентов и отчитывается.
        const lane = body.kind === 'claude' ? 'claude' : 'app';
        if (p === '/api/agent/device/wait') return send(res, 200, { wakes: await LA.deviceWait(device, Math.max(1, Math.min(Number(body.chunk) || 50, 55)), lane) });
        if (p === '/api/agent/device/alive') return send(res, 200, { alive: LA.deviceWakerOnline(device, lane) });
        if (p === '/api/agent/device/report') return send(res, 200, { ok: LA.deviceReport(device, body.id, String(body.result || '')) });
        if (!DEVICE_ROUTES.has(p) && p !== '/api/agent/upload' && p !== '/api/agent/file') return send(res, 403, { error: `с устройства «${device}» этот метод недоступен` });
        const refuse = (out) => send(res, 200, { out, code: 1 });
        if (!String(body.session || '').startsWith(DV.sessionPrefix(device)) || !DV.SESSION_RE.test(body.session)) return refuse(`NO_SESSION: устройство «${device}» говорит только от сессий ${DV.sessionPrefix(device)}… (её заводит клиент)`);
        delete body.host_session; delete body.admin;
        // Claude на устройстве: id его окна в Claude app (local_…) — куда диспетчер устройства шлёт побудку.
        if (body.conv_hint && /^local_[A-Za-z0-9-]{8,80}$/.test(body.conv_hint)) {
          const th = H.sessionThread(body.session);
          const tt = th && H.topic(th);
          if (tt && tt.device === device && tt.conv_id !== body.conv_hint) H.ensureTopic(th, { conv_id: body.conv_hint });
        } else delete body.conv_hint;
        const dir = DV.uploadDir(device);
        if (p !== '/api/agent/file') for (const f of [body.path, ...(body.paths || [])].filter((x) => x != null)) {
          if (!DV.inside(dir, f)) return refuse('файл должен быть сначала загружен клиентом (он делает это сам) — путь вне папки загрузок устройства');
        }
        if (p === '/api/agent/upload') {
          try { return send(res, 200, DV.saveUpload(device, body)); } catch (e) { return refuse(`upload failed: ${e.message}`); }
        }
        if (p === '/api/agent/file') return sendDeviceFile(req, res, device, body);
      } else if (DV.deviceOfSession(body.session)) {
        return send(res, 200, { out: 'NO_SESSION: эта сессия принадлежит другому устройству', code: 1 });
      }
      if (p.startsWith('/api/agent/service/')) return send(res, 200, await agentService(p, body, url));
      const fn = AGENT_ROUTES[p];
      if (!fn) return send(res, 404, { error: 'нет такого метода' });
      if (device !== 'pc') body.device = device;
      try {
        return send(res, 200, await fn(body));
      } catch (e) {
        if (e instanceof H.Refusal) return send(res, 200, { out: e.message, code: 1 });
        if (e instanceof TG.TGError) return send(res, 200, { out: `TG ${e.code}: ${e.description}`, code: 1 });
        throw e;
      }
    }

    // --- «поделиться файлом»: один файл по ссылке, без входа ---
    let sm;
    if ((sm = p.match(/^\/s\/([\w-]+)(?:\/(file|zip|f\/(\d+)))?$/)) && req.method === 'GET') {
      const s = SH.get(sm[1]);
      if (!s) { res.writeHead(410, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Ссылка не работает. ' + SH.deadReason(sm[1])); }
      if (!sm[2]) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' }); return res.end(SH.page(s)); }
      if (sm[2] === 'zip') {
        const files = SH.filesOf(s);
        SH.counted(s.token);
        return SH.streamZip(res, files, `${s.name}.zip`).catch((e) => { if (!res.headersSent) send(res, e.status || 500, { error: e.message }); else res.destroy(); });
      }
      const f = sm[3] != null ? (s.files ? JSON.parse(s.files)[+sm[3]] : null) : (s.files ? null : { file: s.file, name: s.name });
      if (!f) { res.writeHead(404); return res.end(); }
      if (url.searchParams.get('dl') && !req.headers.range) SH.counted(s.token);
      return streamFile(req, res, f.file, { dl: !!url.searchParams.get('dl'), name: f.name });
    }

    // --- вход ---
    if (p === '/api/auth/password' && req.method === 'POST') { const b = await readBody(req); const r = await A.loginPassword(b.password, clientIp(req)); return send(res, r.error ? 401 : 200, r); }
    if (p === '/api/auth/telegram' && req.method === 'POST') { const b = await readBody(req); const r = A.loginTelegram(b.initData); return send(res, r.error ? 401 : 200, r); }

    // --- веб (нужна сессия) ---
    if (p === '/media' && H.mediaSigOk(url.searchParams.get('p'), url.searchParams.get('e'), url.searchParams.get('s'))) return media(req, res, url);
    if (p.startsWith('/api/') || p === '/media') {
      const tok = bearer(req, url);
      const who = A.webUser(tok);
      if (!who) return send(res, 401, { error: 'нужно войти' });
      if (p === '/api/auth/logout') { A.logout(tok); return send(res, 200, { ok: true }); }
      if (p === '/api/events') return sse(req, res);
      if (p === '/media') return media(req, res, url);
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) && !p.endsWith('/upload') ? await readBody(req) : {};
      return send(res, 200, await W.handle(req, url, body, who));
    }

    // --- статика ---
    return staticFile(res, p);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) L.error(`${req.method} ${p}`, e);
    if (!res.headersSent) send(res, status, { error: e.description || e.message || String(e) });
    else res.end();
  }
});

function staticFile(res, p) {
  const webRoot = path.join(ROOT, 'web');
  let decoded;
  try { decoded = decodeURIComponent(p); } catch { res.writeHead(400); return res.end(); } // мусорные адреса сканеров
  let fp = path.normalize(path.join(webRoot, decoded));
  if (!fp.startsWith(webRoot)) { res.writeHead(403); return res.end(); }
  if (p === '/' || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) fp = path.join(webRoot, 'index.html');
  const ext = path.extname(fp);
  const st = fs.statSync(fp);
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  if (res.req.headers['if-none-match'] === etag) { res.writeHead(304); return res.end(); }
  // no-cache + ETag: после обновления кода телефон сразу получает свежий фронтенд.
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: etag });
  fs.createReadStream(fp).pipe(res);
}

function media(req, res, url) {
  return streamFile(req, res, W.mediaAllowed(url.searchParams.get('p') || ''), { dl: !!url.searchParams.get('dl') });
}

function streamFile(req, res, fp, { dl = false, name = null } = {}) {
  let stat = null;
  try { stat = fp ? fs.statSync(fp) : null; } catch {}
  if (!stat || !stat.isFile()) { res.writeHead(404); return res.end(); }
  const type = MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range;
  // Встраиваем только картинки/видео/аудио/pdf; html/svg и прочее — всегда скачиванием.
  const inlineOk = /^(image\/(png|jpeg|webp|gif)|video\/|audio\/|application\/pdf)/.test(type);
  const disp = dl || !inlineOk ? 'attachment' : 'inline';
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', 'sandbox');
  if (range) {
    const [s, e] = range.replace('bytes=', '').split('-');
    const start = parseInt(s, 10) || 0;
    const end = Math.min(e ? parseInt(e, 10) : stat.size - 1, stat.size - 1);
    if (!(start >= 0 && start <= end)) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
    res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
    return fs.createReadStream(fp, { start, end }).on('error', () => res.destroy()).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400',
    'Content-Disposition': `${disp}; filename*=UTF-8''${encodeURIComponent(path.basename(name || fp))}` });
  fs.createReadStream(fp).on('error', () => res.destroy()).pipe(res);
}

// --- живые обновления (SSE) ------------------------------------------------------------
function sse(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const topicTimers = new Map();
  const onMessage = (id) => {
    const m = q('SELECT * FROM messages WHERE id=?').get(id);
    if (m) emit('message', H.messageView(m));
    onTopic(m?.thread);
  };
  const onTopic = (thread) => {
    if (thread == null || topicTimers.has(thread)) return;
    // Склеиваем всплески (пачка статусов → одно обновление карточки).
    topicTimers.set(thread, setTimeout(() => {
      topicTimers.delete(thread);
      const t = H.topic(thread);
      if (t) emit('topic', W.topicView(t));
    }, 300));
  };
  const onLog = (l) => { if (l.level !== 'info') emit('log', l); };
  const onRelay = () => emit('relays', { pending: RL.list({ status: 'pending' }) });
  const onUsage = () => emit('usage', H.planUsage());
  H.bus.on('usage', onUsage);
  H.bus.on('relay', onRelay);
  H.bus.on('message', onMessage);
  H.bus.on('topic', onTopic);
  const offLog = L.onLog(onLog);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    H.bus.off('message', onMessage);
    H.bus.off('topic', onTopic);
    H.bus.off('relay', onRelay);
    H.bus.off('usage', onUsage);
    offLog();
    for (const t of topicTimers.values()) clearTimeout(t);
  });
}

server.requestTimeout = 0; // long-poll агентов и SSE
server.headersTimeout = 30000;
server.listen(PORT, HOST, () => {
  L.info(`switchboard ${W.runtime.version} слушает http://${HOST}:${PORT} (pid ${process.pid})`);
  fs.writeFileSync(SERVICE_FILE, JSON.stringify({ url: `http://127.0.0.1:${PORT}`, port: PORT, host: HOST, pid: process.pid, root: ROOT,
    node: process.execPath, started: W.runtime.started }, null, 2));
});
server.on('error', (e) => {
  L.error('http', e);
  // Порт занят другим экземпляром — код 99 говорит циклу запуска (scripts/run.cmd) не повторять.
  if (e.code === 'EADDRINUSE') process.exit(99);
});

function shutdown() { L.info('остановка'); P.stop(); TU.stop(); setTimeout(() => process.exit(0), 200); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (e) => L.error('unhandledRejection', e));
process.on('uncaughtException', (e) => { L.error('uncaughtException', e); });
