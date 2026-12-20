// Побудка агентов Codex — штатным путём Codex: `codex queue` ставит сообщение в очередь чата,
// Codex app сам берёт его в работу в том же окне (как если бы владелец написал туда). Ссылка
// codex://threads/wake/<чат> будит приложение, если оно было закрыто, — оно разберёт очередь.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { q, now, setting } from './db.js';
import * as H from './hub.js';
import * as L from './log.js';

const running = new Map(); // thread -> true (пока codex queue работает)

export const isCodex = (sid) => String(sid || '').startsWith('codex-');
export const codexRunning = (thread) => running.has(Number(thread));

// Какой Codex запускать: сначала тот, что внутри Codex app (всегда самый свежий — старый не знает
// новых моделей), затем его копия в LocalAppData, затем npm-пакет. → [программа, первые аргументы]
let appBin = null;
async function codexBin() {
  const custom = setting('codex_js', null);
  if (custom) return [process.execPath, [custom]];
  if (!appBin || !fs.existsSync(appBin)) appBin = await findAppBin();
  if (appBin) return [appBin, []];
  const js = process.env.APPDATA && path.join(process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (js && fs.existsSync(js)) return [process.execPath, [js]];
  throw new Error('не нашёл Codex (ни Codex app, ни npm @openai/codex)');
}
function findAppBin() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage OpenAI.Codex).InstallLocation'], { windowsHide: true, timeout: 20000 }, (e, out) => {
      const dir = String(out || '').trim().split(/\r?\n/).pop();
      const exe = dir && path.join(dir, 'app', 'resources', 'codex.exe');
      if (exe && fs.existsSync(exe)) return resolve(exe);
      try {
        const root = path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
        const all = fs.readdirSync(root).map((d) => path.join(root, d, 'codex.exe')).filter((f) => fs.existsSync(f));
        resolve(all.sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs)[0] || null);
      } catch { resolve(null); }
    });
  });
}
async function spawnCodex(args, stdio) {
  const [bin, pre] = await codexBin();
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('CLAUDE_CODE_') || k.startsWith('CODEX_THREAD') || k === 'CODEX_SESSION_ID') delete env[k];
  return spawn(bin, [...pre, ...args], { env, windowsHide: true, stdio });
}

// Короткий разговор с `codex app-server` (штатный протокол Codex): fn получает call(method, params).
async function withServer(fn) {
  const child = await spawnCodex(['app-server'], ['pipe', 'pipe', 'ignore']);
  const wait = new Map();
  let n = 0, buf = '', dead = null;
  const die = (e) => { dead = e; for (const w of wait.values()) w.reject(e); wait.clear(); };
  child.on('error', die);
  child.on('exit', () => die(new Error('codex app-server закрылся')));
  child.stdin.on('error', () => {});
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => {
    buf += c;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      const w = !m.method && wait.get(m.id);
      if (!w) continue;
      wait.delete(m.id);
      if (m.error) w.reject(new Error(m.error.message || 'ошибка app-server')); else w.resolve(m.result);
    }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    if (dead) return reject(dead);
    const id = ++n;
    wait.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
  const timer = setTimeout(() => die(new Error('codex app-server не ответил за 30 с')), 30000);
  try {
    await call('initialize', { clientInfo: { name: 'switchboard', version: '1' }, capabilities: { experimentalApi: true } });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    return await fn(call);
  } finally { clearTimeout(timer); try { child.kill(); } catch {} }
}

// --- модель и размышление ---------------------------------------------------------------
const threadId = (t) => String(t.session_id).slice('codex-'.length);
export const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Только уровни, которые понимает и инструмент приложения (есть ещё служебные вроде persistent).
const KNOWN_EFFORTS = [...DEFAULT_EFFORTS, 'ultra'];

// Список моделей — у самого Codex (новые появляются сами), кэш на 10 минут.
let modelsCache = { at: 0, list: [] };
export const modelsCached = () => modelsCache.list;
async function loadModels(call) {
  const r = await call('model/list', {});
  const list = (r.data || []).filter((m) => !m.hidden).map((m) => ({ id: m.model, name: m.displayName || m.model, efforts: (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort).filter((e) => KNOWN_EFFORTS.includes(e)) }));
  if (list.length) modelsCache = { at: now(), list };
  return modelsCache.list;
}
export async function codexModels() {
  if (modelsCache.list.length && now() - modelsCache.at < 600) return modelsCache.list;
  try { return await withServer(loadModels); } catch (e) { L.info(`codex: список моделей не получил: ${e.message}`); return modelsCache.list; }
}
export const effortsOf = (model) => { const e = modelsCache.list.find((m) => m.id === model)?.efforts; return e?.length ? e : DEFAULT_EFFORTS; };

async function readInfo(call, id) {
  const { thread } = await call('thread/read', { threadId: id, includeTurns: false });
  return { model: thread.model, effort: thread.reasoningEffort };
}
const okLine = (i) => `ok model=${i.model || '?'} effort=${i.effort || '?'}`;

// Узнать или сменить. Чат, закрытый в Codex app, переключаем сами. Открытый приложение держит
// за собой (has an active writer), снаружи его настройки не меняются — тогда просим агента
// этого чата: у него есть штатный инструмент приложения, который меняет модель и размышление.
// report(результат) — один раз, когда смена подтвердилась или не вышла; asked() — попросили агента.
export async function codexSession(t, op, value, report, asked) {
  const id = threadId(t);
  try {
    let want = null, direct = null;
    const info = await withServer(async (call) => {
      const cur = await readInfo(call, id);
      if (op === 'info') return cur;
      const list = await loadModels(call);
      want = { model: op === 'model' ? value : cur.model, effort: op === 'effort' ? value : cur.effort };
      const m = list.find((x) => x.id === want.model);
      if (op === 'model' && !m) throw new Error(`такой модели у Codex нет, есть: ${list.map((x) => x.id).join(', ')}`);
      if (m?.efforts.length && !m.efforts.includes(want.effort)) {
        if (op === 'effort') throw new Error(`у ${m.name} такого уровня нет, есть: ${m.efforts.join(', ')}`);
        want.effort = m.efforts[m.efforts.length - 1]; // новая модель не умеет прежний уровень — её высший
      }
      if (cur.model === want.model && cur.effort === want.effort) return cur;
      try {
        await call('thread/resume', { threadId: id });
        await call('thread/settings/update', { threadId: id, model: want.model, effort: want.effort });
        await new Promise((r) => setTimeout(r, 1000));
        direct = await readInfo(call, id);
        return direct;
      } catch (e) {
        if (!/active writer/i.test(e.message)) throw e;
        return null;
      }
    });
    if (info) {
      if (direct && (direct.model !== want.model || direct.effort !== want.effort)) throw new Error('Codex принял команду, но настройки не изменились');
      return report(okLine(info));
    }
    await queueMessage(id, switchPrompt(t, id, want));
    asked();
    confirm(t, id, want, report);
  } catch (e) { report(`error: ${e.message}`); }
}

function switchPrompt(t, id, want) {
  const next = `📨 тг: настройки этого чата сменены (модель ${want.model}, размышление ${want.effort}). Проверь tg-status.py: если тебя ждут — ответь и продолжай работу, если нет — просто закончи ход.`;
  return `⚙️ тг: владелец попросил в Telegram сменить настройки ЭТОГО чата: модель ${want.model}, размышление ${want.effort}. ` +
    'Вызови инструмент Codex app send_message_to_thread (codex_app) один раз и больше ничего не делай:\n' +
    `threadId: ${id} (это твой собственный чат)\nmodel: ${want.model}\nthinking: ${want.effort}\nprompt: ${next}\n` +
    'После вызова сразу закончи ход. Если инструмент отказал или его нет — не обходи отказ, а напиши текст ошибки в свой топик через tg-send.py.';
}

// Агент мог быть занят ходом — ждём до получаса, сверяясь с настройками чата всё реже.
const CHECKS = [15, 20, 30, 60, 120, 300, 600, 600];
function confirm(t, id, want, report, i = 0) {
  if (i >= CHECKS.length) return report('error: за полчаса настройки не изменились. Открой этот чат в Codex app: там может ждать запрос на разрешение');
  setTimeout(async () => {
    const cur = await withServer((call) => readInfo(call, id)).catch(() => null);
    if (cur && cur.model === want.model && cur.effort === want.effort) return report(okLine(cur));
    confirm(t, id, want, report, i + 1);
  }, CHECKS[i] * 1000).unref?.();
}

export function codexPrompt(t) {
  const un = H.unread(t.thread).length;
  return `📨 тг: в твоём Telegram-топике «${H.stripStatus(t.name || '')}» тебя ждут (${un} непрочитанных). ` +
    'Работай по скиллу tg: tg-status.py и tg-inbox.py, ответь на всё в топик (--answers), продолжай работу.';
}

function finish(t, wakeId, ok, result) {
  running.delete(t.thread);
  q('UPDATE wakes SET status=?, result=?, ended=? WHERE id=?').run(ok ? 'dispatched' : 'failed', result, ok ? null : now(), wakeId);
  L.info(`wake #${wakeId} thread=${t.thread}: ${result}`);
  const w = q('SELECT trigger FROM wakes WHERE id=?').get(wakeId);
  if (ok) H.notice(t.thread, '📨 Разбудил Codex в Codex app («тг: проверь топик»).');
  else if (w?.trigger !== 'auto') H.notice(t.thread, `⚠️ Не разбудил Codex: ${result}`);
  H.bus.emit('topic', t.thread);
}

// Лимиты Codex — живые, у `codex app-server` (account/rateLimits/read), кэш на минуту.
let limitsCache = null;
const readLimits = () => withServer((call) => call('account/rateLimits/read'));

export async function codexLimitsText() {
  let r;
  try {
    if (!limitsCache || now() - limitsCache.at > 60) limitsCache = { at: now(), r: await readLimits() };
    r = limitsCache.r;
  } catch (e) { return `⚠️ Не узнал лимиты Codex: ${e.message}`; }
  const rl = r.rateLimits || {};
  const fmt = (sec) => new Date(sec * 1000).toLocaleString('ru', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const win = (w) => {
    const m = w.windowDurationMins;
    const name = m === 300 ? '5 часов' : m === 10080 ? 'неделя' : m >= 1440 ? Math.round(m / 1440) + ' дн.' : Math.round(m / 60) + ' ч';
    return `• ${name}: ${w.usedPercent}% использовано${w.resetsAt ? ', сброс ' + fmt(w.resetsAt) + ' МСК' : ''}`;
  };
  const lines = [`📊 Лимиты Codex${rl.planType ? ' (' + rl.planType + ')' : ''}:`];
  for (const w of [rl.primary, rl.secondary]) if (w) lines.push(win(w));
  if (rl.rateLimitReachedType) lines.push('⛔ Лимит исчерпан — Codex сейчас не работает.');
  const resets = (r.rateLimitResetCredits?.credits || []).filter((c) => c.status === 'available');
  if (resets.length) lines.push(`🎁 Бесплатных сбросов лимитов: ${resets.length} (сгорают ${resets.map((c) => fmt(c.expiresAt)).join(', ')}) — применяются в Codex app.`);
  return lines.join(String.fromCharCode(10));
}

// Сообщение в очередь чата. Приложение могло быть закрыто — ссылка поднимет его и разберёт
// очередь (если открыто — ничего не делает).
async function queueMessage(id, text, onSpawn) {
  const child = await spawnCodex(['queue', '--thread', id, '--message', text], ['ignore', 'pipe', 'pipe']);
  onSpawn?.(child);
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const timer = setTimeout(() => { try { child.kill(); } catch {} }, 60000);
  const code = await new Promise((resolve) => { child.on('error', (e) => { out += e.message; resolve(-1); }); child.on('close', resolve); });
  clearTimeout(timer);
  if (code !== 0 || !/Queued message/i.test(out)) {
    const why = out.split(/\r?\n/).filter((l) => l && !/rmcp::/.test(l)).join(' ').slice(-400);
    throw new Error(`codex queue: ${why || 'код ' + code}`);
  }
  try {
    spawn('cmd.exe', ['/d', '/c', `start "" "codex://threads/wake/${id}"`],
      { windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore', detached: true }).unref();
  } catch {}
}

export function codexWake(t, wakeId) {
  running.set(t.thread, true);
  q("UPDATE wakes SET status='running', dispatched=? WHERE id=?").run(now(), wakeId);
  queueMessage(threadId(t), codexPrompt(t), (child) => q('UPDATE wakes SET pid=? WHERE id=?').run(child.pid || null, wakeId))
    .then(() => finish(t, wakeId, true, 'delivered: сообщение в очереди чата Codex app'))
    .catch((e) => finish(t, wakeId, false, `error: ${e.message}`));
  return { ok: true, runId: wakeId };
}
