// Супервизор для не-Windows (на Windows то же делает scripts/run.cmd — без второго Node).
// Держит server.js запущенным. Рестарт из админки/агентом = выход сервера с
// кодом 75, супервизор поднимает его заново. Падение — тоже поднимает (с паузой).
// Если сервис уже отвечает на порту — второй экземпляр не запускается.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { ROOT, TG_HOME } from './config.js';

const PORT = Number(process.env.SWITCHBOARD_PORT || 8787);
const PIDFILE = path.join(TG_HOME, 'switchboard.supervisor.pid');
const LOG = path.join(TG_HOME, 'switchboard.stdout.log');

function healthy() {
  return new Promise((resolve) => {
    const r = http.get({ host: '127.0.0.1', port: PORT, path: '/api/me', timeout: 2000 }, (res) => { res.resume(); resolve(true); });
    r.on('error', () => resolve(false));
    r.on('timeout', () => { r.destroy(); resolve(false); });
  });
}

function otherSupervisorAlive() {
  try {
    const pid = parseInt(fs.readFileSync(PIDFILE, 'utf8'), 10);
    if (!pid || pid === process.pid) return false;
    process.kill(pid, 0);
    return true;
  } catch { return false; }
}

if (otherSupervisorAlive() || await healthy()) {
  console.log('switchboard уже запущен');
  process.exit(0);
}
fs.writeFileSync(PIDFILE, String(process.pid));

let fastFails = 0;
function start() {
  const out = fs.openSync(LOG, 'a');
  const t0 = Date.now();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src', 'server.js'), ...process.argv.slice(2)],
    { cwd: ROOT, stdio: ['ignore', out, out], windowsHide: true, env: { ...process.env } });
  child.on('exit', (code) => {
    fs.closeSync(out);
    const quick = Date.now() - t0 < 5000;
    if (code === 99) process.exit(0); // порт занят другим экземпляром
    fastFails = quick && code !== 75 ? fastFails + 1 : 0;
    const delay = code === 75 ? 200 : Math.min(1000 * 2 ** fastFails, 60000);
    fs.appendFileSync(LOG, `[supervisor] server exited code=${code}; restart in ${delay}ms\n`);
    // Повторный --reimport при рестарте не нужен.
    process.argv = process.argv.filter((a) => a !== '--reimport');
    setTimeout(start, delay);
  });
}
start();

const cleanup = () => { try { if (fs.readFileSync(PIDFILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PIDFILE); } catch {} process.exit(0); };
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
