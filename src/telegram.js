// Клиент Bot API с несколькими маршрутами (прокси / туннель / напрямую) и автопереключением.
// Старый скилл ходил одним TG_PROXY: умер прокси — умер бот. Здесь маршрутов несколько, у
// каждого своё здоровье, и запрос, упавший по сети, тут же повторяется следующим маршрутом.
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { setting, setSetting, meta, setMeta } from './db.js';
import { readEnvFile } from './config.js';
import * as L from './log.js';

export class TGError extends Error {
  constructor(code, description, retryAfter) {
    super(`TG ${code}: ${description}`);
    this.code = code;
    this.description = description;
    this.retryAfter = retryAfter;
  }
}

let TOKEN = '';
export function setToken(t) { TOKEN = t; }
export function token() { return TOKEN; }

// --- маршруты -----------------------------------------------------------------
// Последний рабочий маршрут переживает рестарт — иначе после каждого перезапуска запросы
// снова сперва упираются в мёртвый первый маршрут.
let activeRoute = null;
export function currentRoute() { return activeRoute; }
function restoreActive() {
  if (activeRoute) return;
  const id = meta('active_route');
  if (id) activeRoute = routes().find((r) => r.id === id) || null;
}
const health = new Map();   // id -> {ok, latency, error, checked, failUntil, used}
const agents = new Map();   // url -> http.Agent

export function routes() {
  let list = setting('proxies');
  if (!Array.isArray(list)) {
    // Первый запуск: берём TG_PROXY из config.env, прямой канал — запасным.
    const env = readEnvFile();
    list = [];
    if (env.TG_PROXY) list.push({ id: 'p1', label: 'TG_PROXY из config.env', url: env.TG_PROXY, enabled: true });
    list.push({ id: 'direct', label: 'Напрямую', url: '', enabled: true });
    setSetting('proxies', list);
  }
  return list;
}

export function saveRoutes(list) {
  setSetting('proxies', list);
  for (const id of [...health.keys()]) if (!list.find((r) => r.id === id)) health.delete(id);
}

function agentFor(url) {
  const key = url || 'direct';
  let a = agents.get(key);
  if (a) return a;
  if (!url) a = new https.Agent({ keepAlive: true, maxSockets: 16 });
  else if (/^socks/i.test(url)) a = new SocksProxyAgent(url, { keepAlive: true });
  else a = new HttpsProxyAgent(url, { keepAlive: true });
  agents.set(key, a);
  return a;
}

export function resetAgents() {
  for (const a of agents.values()) try { a.destroy(); } catch {}
  agents.clear();
}

export function routeHealth() {
  return routes().map((r) => ({ ...r, url: maskUrl(r.url), rawUrl: r.url, ...(health.get(r.id) || {}) }));
}

export function maskUrl(u) {
  return u ? u.replace(/(:\/\/[^:@/]+:)[^@]+@/, '$1***@') : '';
}

function h(id) {
  let x = health.get(id);
  if (!x) { x = { ok: null, failUntil: 0, fails: 0 }; health.set(id, x); }
  return x;
}

// Порядок попыток: сначала маршрут, который последним сработал (липкий), затем остальные
// здоровые по списку, затем «остывающие». Иначе каждый запрос сперва бьётся в подвисший
// первый маршрут и ждёт таймаута — так и было с мёртвым прокси.
function pickRoutes() {
  restoreActive();
  const t = Date.now();
  const en = routes().filter((r) => r.enabled !== false);
  const good = en.filter((r) => (h(r.id).failUntil || 0) <= t);
  const sticky = activeRoute && good.findIndex((r) => r.id === activeRoute.id);
  if (sticky > 0) good.unshift(...good.splice(sticky, 1));
  const cooling = en.filter((r) => (h(r.id).failUntil || 0) > t).sort((a, b) => h(a.id).failUntil - h(b.id).failUntil);
  return [...good, ...cooling];
}


function markFail(r, err) {
  const x = h(r.id);
  x.ok = false;
  x.fails = (x.fails || 0) + 1;
  x.error = String(err.message || err);
  x.failUntil = Date.now() + Math.min(15000 * x.fails, 120000);
}
function markOk(r, ms) {
  const x = h(r.id);
  x.ok = true; x.fails = 0; x.failUntil = 0; x.error = null; x.latency = ms; x.used = Date.now() / 1000;
  if (!activeRoute || activeRoute.id !== r.id) {
    if (activeRoute) L.warn(`маршрут Telegram: ${activeRoute.label} → ${r.label}`);
    activeRoute = r;
    setMeta('active_route', r.id);
  }
}

// --- запросы ------------------------------------------------------------------
function encodeForm(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    sp.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  return Buffer.from(sp.toString(), 'utf8');
}

function encodeMultipart(params, files) {
  const boundary = '----sb' + crypto.randomBytes(12).toString('hex');
  const parts = [];
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n`, 'utf8'));
    parts.push(Buffer.from(typeof v === 'object' ? JSON.stringify(v) : String(v), 'utf8'));
    parts.push(Buffer.from('\r\n'));
  }
  for (const [field, f] of Object.entries(files || {})) {
    const content = f.buffer || fs.readFileSync(f.path);
    const name = (f.name || path.basename(f.path || 'file')).replace(/"/g, '');
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\nContent-Type: ${f.ctype || 'application/octet-stream'}\r\n\r\n`, 'utf8'));
    parts.push(content);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), ctype: `multipart/form-data; boundary=${boundary}` };
}

// Через socks5h адрес Telegram ищет сервер туннеля и идёт по IPv6, а IPv6 оттуда до
// Telegram теряет ~10% соединений (запрос висит до таймаута). Даём туннелю IPv4-адрес.
// Только своему туннелю: внешний прокси пускает к Telegram лишь по имени.
let v4 = { ip: null, at: 0 };
async function apiHost(route) {
  if (!/^socks\w*:\/\/(127\.0\.0\.1|localhost)[:/]/i.test(route.url || '')) return 'api.telegram.org';
  if (!v4.ip || Date.now() - v4.at > 600000) {
    try { v4 = { ip: (await dns.promises.lookup('api.telegram.org', { family: 4 })).address, at: Date.now() }; } catch {}
  }
  return v4.ip || 'api.telegram.org';
}

async function request(route, urlPath, body, ctype, timeoutMs, tok) {
  const host = await apiHost(route);
  return new Promise((resolve, reject) => {
    const req = https.request({
      host, servername: 'api.telegram.org', path: urlPath, method: body ? 'POST' : 'GET',
      agent: agentFor(route.url),
      headers: { Host: 'api.telegram.org', ...(body ? { 'Content-Type': ctype, 'Content-Length': body.length } : {}) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    // «Неоднозначный» таймаут — тело уже ушло, ответа нет: запрос мог выполниться.
    let written = false;
    const hard = setTimeout(() => { const e = new Error(`timeout ${Math.round(timeoutMs / 1000)}s`); e.ambiguous = written; req.destroy(e); }, timeoutMs);
    req.on('finish', () => { written = true; });
    req.on('close', () => clearTimeout(hard));
    req.on('error', (e) => { clearTimeout(hard); reject(e); });
    if (body) req.write(body);
    req.end();
  });
}

// Вызов метода Bot API. При сетевой ошибке пробует следующий маршрут; ошибки самого
// Telegram (400/403/429…) не маскирует — бросает TGError.
const NON_IDEMPOTENT = new Set(['sendMessage', 'sendPhoto', 'sendDocument', 'sendVideo', 'sendAnimation', 'createForumTopic', 'forwardMessage', 'copyMessage']);

export async function call(method, params = {}, opts = {}) {
  const tok = opts.token || TOKEN;
  if (!tok) throw new TGError(-1, 'TG_TOKEN не задан');
  const timeoutMs = (opts.timeout || 30) * 1000;
  const { body, ctype } = opts.files ? encodeMultipart(params, opts.files)
    : { body: encodeForm(params), ctype: 'application/x-www-form-urlencoded' };
  const list = opts.route ? [opts.route] : pickRoutes();
  if (!list.length) throw new TGError(-1, 'нет включённых маршрутов до Telegram');
  let lastErr;
  for (const route of list.slice(0, opts.maxRoutes || 3)) {
    const t0 = Date.now();
    let res;
    try {
      res = await request(route, `/bot${tok}/${method}`, body, ctype, timeoutMs);
    } catch (e) {
      lastErr = e;
      if (!opts.route) markFail(route, e);
      if (!opts.route) L.warn(`${method} через «${route.label}»: ${e.message || e}`);
      // Отправка могла дойти, а ответ — нет (таймаут после записи тела): повтор через другой
      // маршрут прямо сейчас дал бы дубль. Отдаём наверх — outbox повторит позже.
      if (e.ambiguous && NON_IDEMPOTENT.has(method)) throw e;
      continue;
    }
    let j;
    try { j = JSON.parse(res.buf.toString('utf8')); } catch {
      // HTML-страница прокси (403/407/502) — это поломка маршрута, а не ответ Telegram.
      lastErr = new Error(`маршрут «${route.label}» вернул не-JSON (HTTP ${res.status})`);
      if (!opts.route) markFail(route, lastErr);
      continue;
    }
    if (!opts.route) markOk(route, method === 'getUpdates' ? h(route.id).latency : Date.now() - t0); // long-poll — не задержка
    else { const x = h(route.id); x.ok = true; x.latency = Date.now() - t0; x.error = null; }
    if (!j.ok) throw new TGError(j.error_code || res.status, j.description || 'not ok', j.parameters?.retry_after);
    return j.result;
  }
  throw lastErr || new Error('все маршруты недоступны');
}

export async function download(filePath, dest, timeoutSec = 120) {
  const list = pickRoutes();
  let lastErr;
  for (const route of list.slice(0, 3)) {
    try {
      const res = await request(route, `/file/bot${TOKEN}/${filePath}`, null, null, timeoutSec * 1000);
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      fs.writeFileSync(dest + '.part', res.buf);
      fs.renameSync(dest + '.part', dest);
      return dest;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

// Проверка конкретного маршрута (для админки и фонового health-check).
export async function probe(route) {
  const t0 = Date.now();
  try {
    const me = await call('getMe', {}, { route, timeout: 15 });
    const x = h(route.id);
    x.ok = true; x.latency = Date.now() - t0; x.error = null; x.checked = Date.now() / 1000; x.failUntil = 0; x.fails = 0;
    return { ok: true, latency: x.latency, bot: me.username };
  } catch (e) {
    const x = h(route.id);
    x.ok = false; x.error = String(e.message || e); x.checked = Date.now() / 1000;
    return { ok: false, error: x.error };
  }
}

export async function probeAll() {
  return Promise.all(routes().filter((r) => r.enabled !== false).map(async (r) => ({ id: r.id, ...(await probe(r)) })));
}

export const isNetworkError = (e) => !(e instanceof TGError) || e.code === -1;
export const replyParams = (mid) => (mid ? { message_id: Number(mid), allow_sending_without_reply: true } : undefined);
