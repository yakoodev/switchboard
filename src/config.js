// Пути и конфиг. Секреты (токен бота, прокси) по-прежнему живут в ~/.claude/tg/config.env —
// тот же файл, что читал старый скилл, так что переезд не требует перенастройки.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TG_HOME = path.resolve(process.env.TG_HOME || path.join(os.homedir(), '.claude', 'tg'));
export const CONFIG_ENV = path.join(TG_HOME, 'config.env');
export const STATE = path.join(TG_HOME, 'state');
export const MEDIA = path.join(TG_HOME, 'media');
export const RUNS = path.join(TG_HOME, 'runs');
export const DB_FILE = path.join(TG_HOME, 'switchboard.db');
export const AGENT_TOKEN_FILE = path.join(TG_HOME, 'agent.token');
export const SERVICE_FILE = path.join(TG_HOME, 'switchboard.json');
export const LOG_FILE = path.join(TG_HOME, 'switchboard.log');
export const ADMIN_PASSWORD_FILE = path.join(TG_HOME, 'admin-password.txt');

for (const d of [TG_HOME, STATE, MEDIA, RUNS]) fs.mkdirSync(d, { recursive: true });

export function readEnvFile(file = CONFIG_ENV) {
  const env = {};
  if (!fs.existsSync(file)) return env;
  for (let line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return env;
}

// Переписать одно значение в config.env, сохранив комментарии и порядок строк.
export function writeEnvValue(key, value, file = CONFIG_ENV) {
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : [];
  let found = false;
  const out = lines.map((l) => {
    const t = l.trim();
    if (!t.startsWith('#') && t.startsWith(key + '=')) { found = true; return `${key}=${value}`; }
    return l;
  });
  if (!found) out.push(`${key}=${value}`);
  fs.copyFileSync(file, `${file}.bak.switchboard`);
  fs.writeFileSync(file, out.join('\n'));
}

export function parseIds(s) {
  return String(s || '').split(/[\s,]+/).map((x) => parseInt(x, 10)).filter((x) => Number.isFinite(x));
}

export function agentToken() {
  if (fs.existsSync(AGENT_TOKEN_FILE)) {
    const t = fs.readFileSync(AGENT_TOKEN_FILE, 'utf8').trim();
    if (t) return t;
  }
  const t = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(AGENT_TOKEN_FILE, t);
  return t;
}
