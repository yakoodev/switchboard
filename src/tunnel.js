// SSH-туннель до сервера, откуда Telegram доступен всегда (замена ~/.claude/tg/tunnel.sh).
// Сервис держит ssh -D сам: упал — поднимает, админка показывает состояние и лог.
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setting, setSetting } from './db.js';
import * as L from './log.js';

const DEFAULT = {
  enabled: false,
  host: '', // user@сервер — задаётся в админке (Сеть → Туннель)
  key: path.join(os.homedir(), '.ssh', 'id_ed25519'),
  port: 11080,
  extra: ['-o', 'StrictHostKeyChecking=no', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3'],
};

const st = { state: 'off', pid: null, since: null, restarts: 0, lastExit: null, log: [] };
let proc = null;
let timer = null;
let gen = 0;

export function config() { return { ...DEFAULT, ...(setting('tunnel') || {}) }; }
export function save(cfg) { setSetting('tunnel', { ...config(), ...cfg }); restart(); }
export function status() { return { ...st, config: config(), log: st.log.slice(-40) }; }

function note(line) {
  st.log.push(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
  if (st.log.length > 200) st.log.splice(0, st.log.length - 200);
}

export function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    s.setTimeout(1500);
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.on('timeout', () => { s.destroy(); resolve(false); });
  });
}

let ensuring = false;
async function ensure() {
  timer = null;
  if (ensuring) return;
  ensuring = true;
  try { await ensureInner(); } finally { ensuring = false; }
}
async function ensureInner() {
  const c = config();
  if (!c.enabled) { st.state = 'off'; return; }
  if (!c.host) { st.state = 'off'; note('не задан сервер туннеля (user@host) — укажи его в админке'); return; }
  if (proc) return;
  if (await portOpen(c.port)) {
    // Порт уже слушает кто-то другой (например, старый tunnel.sh) — не мешаем.
    if (st.state !== 'external') note(`порт ${c.port} уже занят внешним процессом — использую его`);
    st.state = 'external';
    timer = setTimeout(ensure, 15000);
    return;
  }
  const args = [...c.extra, '-i', c.key, '-N', '-D', `127.0.0.1:${c.port}`, c.host];
  note(`ssh ${args.join(' ')}`);
  st.state = 'starting';
  const my = ++gen;
  proc = spawn(setting('ssh_path', 'ssh'), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  st.pid = proc.pid;
  st.since = Date.now() / 1000;
  const onData = (d) => String(d).split(/\r?\n/).filter(Boolean).forEach(note);
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  setTimeout(async () => { if (proc && await portOpen(c.port)) { st.state = 'up'; note('туннель поднят'); } }, 3000);
  proc.on('exit', (code) => {
    if (my !== gen) return; // это был перезапуск — новый процесс уже в пути
    proc = null;
    st.pid = null;
    st.lastExit = { code, at: Date.now() / 1000 };
    st.restarts++;
    st.state = 'down';
    note(`ssh завершился (код ${code}) — переподключаюсь через 5 с`);
    L.warn(`туннель упал (код ${code})`);
    if (config().enabled) timer = setTimeout(ensure, 5000);
  });
  proc.on('error', (e) => {
    note(`не запустился: ${e.message}`);
    if (my !== gen) return;
    proc = null; st.pid = null; st.state = 'down';
    if (config().enabled) timer = setTimeout(ensure, 15000);
  });
}

export function restart() {
  if (timer) { clearTimeout(timer); timer = null; }
  gen++;
  if (proc) { const p = proc; proc = null; try { p.kill(); } catch {} }
  setTimeout(ensure, 500);
}

export function start() { ensure(); }
export function stop() { if (proc) try { proc.kill(); } catch {} }
