// Побудка агентов Codex — штатным путём Codex: `codex queue` ставит сообщение в очередь чата,
// Codex app сам берёт его в работу в том же окне (как если бы владелец написал туда). Ссылка
// codex://threads/wake/<чат> будит приложение, если оно было закрыто, — оно разберёт очередь.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { q, now, setting } from './db.js';
import * as H from './hub.js';
import * as L from './log.js';

const running = new Map(); // thread -> child (пока codex queue работает)

export const isCodex = (sid) => String(sid || '').startsWith('codex-');
export const codexRunning = (thread) => running.has(Number(thread));

function codexCli() {
  const custom = setting('codex_js', null);
  if (custom) return custom;
  const npm = process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : null;
  const js = npm && path.join(npm, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  return js && fs.existsSync(js) ? js : null;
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
function readLimits() {
  const cli = codexCli();
  if (!cli) return Promise.reject(new Error('не нашёл Codex CLI (npm @openai/codex)'));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'app-server'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('codex app-server не ответил за 20 с')); }, 20000);
    const send = (o) => child.stdin.write(JSON.stringify(o) + String.fromCharCode(10));
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c;
      for (let i; (i = buf.indexOf(String.fromCharCode(10))) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) { send({ method: 'initialized' }); send({ id: 2, method: 'account/rateLimits/read' }); }
        if (m.id === 2) {
          clearTimeout(timer); try { child.kill(); } catch {}
          if (m.error) reject(new Error(m.error.message || 'ошибка app-server')); else resolve(m.result);
        }
      }
    });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'switchboard', version: '1' } } });
  });
}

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

export function codexWake(t, wakeId) {
  const id = String(t.session_id).slice('codex-'.length);
  const cli = codexCli();
  if (!cli) return { ok: false, error: 'не нашёл Codex CLI (npm @openai/codex)' };
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('CLAUDE_CODE_') || k.startsWith('CODEX_THREAD') || k === 'CODEX_SESSION_ID') delete env[k];
  let child;
  try {
    child = spawn(process.execPath, [cli, 'queue', '--thread', id, '--message', codexPrompt(t)], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { return { ok: false, error: `не запустился codex: ${e.message}` }; }
  running.set(t.thread, child);
  q("UPDATE wakes SET status='running', dispatched=?, pid=? WHERE id=?").run(now(), child.pid || null, wakeId);
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const timer = setTimeout(() => { try { child.kill(); } catch {} }, 60000);
  child.on('exit', (code) => {
    clearTimeout(timer);
    const text = out.split(/\r?\n/).filter((l) => l && !/rmcp::/.test(l)).join(' ').slice(-400);
    if (code !== 0 || !/Queued message/i.test(out)) return finish(t, wakeId, false, `error: codex queue: ${text || 'код ' + code}`);
    // Приложение могло быть закрыто — ссылка поднимет его и разберёт очередь (если открыто — no-op).
    try {
      spawn('cmd.exe', ['/d', '/c', `start "" "codex://threads/wake/${id}"`],
        { windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore', detached: true }).unref();
    } catch {}
    finish(t, wakeId, true, 'delivered: сообщение в очереди чата Codex app');
  });
  return { ok: true, runId: wakeId };
}
