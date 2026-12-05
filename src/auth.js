// Доступ. Три вида клиентов:
//  * агенты (tg-*.py) — токен из ~/.claude/tg/agent.token (файл читают только локальные процессы);
//  * браузер — пароль администратора → сессионный токен;
//  * Telegram Mini App — подпись initData ботом, пользователь из allowlist.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { q, now, setting, setSetting } from './db.js';
import { ADMIN_PASSWORD_FILE, agentToken } from './config.js';
import * as TG from './telegram.js';
import { allowedIds } from './poller.js';

export const AGENT_TOKEN = agentToken();

function hashPw(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
}
// Асинхронно: синхронный scrypt на потоке логинов замораживал бы long-poll агентов.
function checkPw(pw, stored) {
  if (!stored) return Promise.resolve(false);
  const [salt, h] = stored.split(':');
  return new Promise((resolve) => crypto.scrypt(pw, salt, 32, (err, key) => {
    if (err) return resolve(false);
    const a = Buffer.from(key.toString('hex'));
    const b = Buffer.from(h);
    resolve(a.length === b.length && crypto.timingSafeEqual(a, b));
  }));
}

// Первый запуск: генерируем пароль и кладём его в файл рядом с config.env.
export function ensureAdminPassword() {
  if (setting('admin_password')) return null;
  const pw = crypto.randomBytes(9).toString('base64url');
  setSetting('admin_password', hashPw(pw));
  fs.writeFileSync(ADMIN_PASSWORD_FILE, pw + '\n');
  return pw;
}
export function setAdminPassword(pw, keepToken = null) {
  setSetting('admin_password', hashPw(pw));
  try { fs.unlinkSync(ADMIN_PASSWORD_FILE); } catch {}
  // Смена пароля выкидывает все остальные сессии.
  q('DELETE FROM web_sessions WHERE token != ?').run(keepToken || '');
}

function issue(who) {
  const tok = crypto.randomBytes(24).toString('hex');
  q('INSERT INTO web_sessions(token, who, created, seen) VALUES(?,?,?,?)').run(tok, JSON.stringify(who), now(), now());
  return tok;
}

const loginFails = new Map();
let globalFails = { n: 0, since: Date.now() };
export async function loginPassword(pw, ip) {
  const t = Date.now();
  for (const [k, v] of loginFails) if (v.until < t && t - v.last > 600000) loginFails.delete(k);
  if (t - globalFails.since > 60000) globalFails = { n: 0, since: t };
  const f = loginFails.get(ip) || { n: 0, until: 0, last: t };
  if (f.until > t || globalFails.n > 30) return { error: 'слишком много попыток, подожди минуту' };
  if (!(await checkPw(String(pw || ''), setting('admin_password')))) {
    f.n++; f.last = t; globalFails.n++;
    if (f.n >= 5) { f.until = t + 60000; f.n = 0; }
    loginFails.set(ip, f);
    return { error: 'неверный пароль' };
  }
  loginFails.delete(ip);
  return { token: issue({ kind: 'password', name: 'admin' }), who: { kind: 'password', name: 'admin' } };
}

// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
export function loginTelegram(initData) {
  const p = new URLSearchParams(initData || '');
  const hash = p.get('hash');
  if (!hash) return { error: 'нет подписи initData' };
  if (!TG.token()) return { error: 'сервис без токена бота — вход через Mini App невозможен' };
  p.delete('hash');
  const dcs = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(TG.token()).digest();
  const calc = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return { error: 'подпись initData не сошлась' };
  const age = now() - parseInt(p.get('auth_date') || '0', 10);
  if (age > 86400) return { error: 'initData устарели — переоткрой Mini App' };
  let user = {};
  try { user = JSON.parse(p.get('user') || '{}'); } catch {}
  // Mini App пускает только людей из allowlist. Пустой allowlist = вход только по паролю:
  // ссылка на Mini App публичная, и подпись initData есть у любого пользователя Telegram.
  const allowed = allowedIds();
  if (!allowed.size) return { error: 'allowlist пуст — вход через Mini App выключен, войди по паролю' };
  if (!allowed.has(user.id)) return { error: `пользователь ${user.id} не в allowlist` };
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || String(user.id);
  return { token: issue({ kind: 'telegram', id: user.id, name }), who: { id: user.id, name } };
}

export function webUser(token) {
  if (!token) return null;
  const r = q('SELECT who, seen FROM web_sessions WHERE token=?').get(token);
  if (!r) return null;
  if (now() - r.seen > 30 * 86400) { q('DELETE FROM web_sessions WHERE token=?').run(token); return null; }
  const who = JSON.parse(r.who);
  // Убрали из allowlist — доступ пропадает сразу, а не через 30 дней.
  if (who.kind === 'telegram' && !allowedIds().has(who.id)) { q('DELETE FROM web_sessions WHERE token=?').run(token); return null; }
  if (now() - r.seen > 300) q('UPDATE web_sessions SET seen=? WHERE token=?').run(now(), token);
  return who;
}
// Админка: вход по паролю или пользователь Telegram из allowlist.
export function isAdmin(who) {
  if (!who) return false;
  if (who.kind === 'password') return true;
  return who.kind === 'telegram' && allowedIds().has(who.id);
}

export function logout(token) { q('DELETE FROM web_sessions WHERE token=?').run(token); }

export function isAgent(req) {
  const t = req.headers['x-agent-token'] || '';
  return t.length === AGENT_TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(AGENT_TOKEN));
}
