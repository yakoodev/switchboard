// Лог: файл + кольцевой буфер в памяти (его показывает админка и `tg-service.py logs`).
import fs from 'node:fs';
import { LOG_FILE } from './config.js';

const RING = [];
const MAX = 2000;
const listeners = new Set();

function rotate() {
  try {
    if (fs.statSync(LOG_FILE).size > 10 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
  } catch {}
}
rotate();

export function log(level, ...parts) {
  const msg = parts.map((p) => (p instanceof Error ? (p.stack || p.message) : typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
  const ts = new Date();
  const line = `[${ts.toISOString().replace('T', ' ').slice(0, 19)}] ${level.toUpperCase().padEnd(5)} ${msg}`;
  RING.push({ ts: ts.getTime() / 1000, level, msg });
  if (RING.length > MAX) RING.splice(0, RING.length - MAX);
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
  if (process.stdout.isTTY || process.env.SWITCHBOARD_STDOUT) process.stdout.write(line + '\n');
  for (const l of listeners) l({ ts: ts.getTime() / 1000, level, msg });
}
export const info = (...a) => log('info', ...a);
export const warn = (...a) => log('warn', ...a);
export const error = (...a) => log('error', ...a);
export const recent = (n = 200, level = null) => RING.filter((r) => !level || r.level === level).slice(-n);
export const onLog = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
