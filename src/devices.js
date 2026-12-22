// Другие устройства (ноут и т.п.). Их агенты ходят в этот сервис издалека (через SSH-туннель)
// со своим ключом устройства вместо локального agent.token. Сессия Claude app у них нет, поэтому
// агент называет себя сессией вида dev-<устройство>-<случайное>: клиент заводит её сам на папку
// проекта. Сервис следит, чтобы устройство говорило только от имени своих сессий и трогало на
// диске ПК только свою папку загрузок.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, q, now, setting } from './db.js';
import { MEDIA, TG_HOME as TG_HOME_DIR } from './config.js';

// Клиенты, нужные агенту на другом устройстве (служебные — tg-service, диспетчер — там не нужны).
const CLIENT_FILES = ['sbclient.py', 'tg-wake-sidecar.py', 'tg-dispatch.py', 'tg-topic.py', 'tg-send.py', 'tg-inbox.py', 'tg-wait.py', 'tg-status.py', 'tg-progress.py',
  'tg-photo.py', 'tg-share.py', 'tg-ask.py', 'tg-conf.py', 'tg-react.py', 'tg-typing.py'];

db.exec(`CREATE TABLE IF NOT EXISTS devices (
  name TEXT PRIMARY KEY, label TEXT, kind TEXT, token_hash TEXT NOT NULL,
  created REAL, last_seen REAL, revoked REAL)`);
try { db.exec('ALTER TABLE topics ADD COLUMN device TEXT'); } catch {}
try { db.exec('ALTER TABLE topics ADD COLUMN agent_kind TEXT'); } catch {}
try { db.exec('ALTER TABLE topics ADD COLUMN conv_id TEXT'); } catch {}

export const NAME_RE = /^[a-z][a-z0-9]{1,15}$/;
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

export function add(name, { label = null, kind = null } = {}) {
  if (!NAME_RE.test(name)) throw new Error('имя устройства: латиница/цифры, 2–16 символов, с буквы (например laptop)');
  if (name === 'pc') throw new Error('pc — это сам ПК');
  const token = 'dev_' + name + '_' + crypto.randomBytes(24).toString('hex');
  q(`INSERT INTO devices(name, label, kind, token_hash, created) VALUES(?,?,?,?,?)
     ON CONFLICT(name) DO UPDATE SET token_hash=excluded.token_hash, label=COALESCE(excluded.label, label),
     kind=COALESCE(excluded.kind, kind), revoked=NULL`).run(name, label, kind, hash(token), now());
  return token;
}
export function revoke(name) { return q('UPDATE devices SET revoked=? WHERE name=?').run(now(), name).changes > 0; }
export function list() { return q('SELECT name, label, kind, created, last_seen, revoked FROM devices ORDER BY name').all(); }
export function get(name) { return name ? q('SELECT * FROM devices WHERE name=?').get(name) || null : null; }

const seenAt = new Map();
// Ключ устройства → имя устройства (или null).
export function byToken(token) {
  const t = String(token || '');
  const m = t.match(/^dev_([a-z0-9]+)_[0-9a-f]{48}$/);
  if (!m) return null;
  const d = get(m[1]);
  if (!d || d.revoked) return null;
  const a = Buffer.from(hash(t)), b = Buffer.from(d.token_hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (now() - (seenAt.get(d.name) || 0) > 60) { seenAt.set(d.name, now()); q('UPDATE devices SET last_seen=? WHERE name=?').run(now(), d.name); }
  return d.name;
}

export const sessionPrefix = (device) => `dev-${device}-`;
export const SESSION_RE = /^dev-([a-z0-9]+)-[A-Za-z0-9_-]{8,64}$/;
export function deviceOfSession(sid) { const m = String(sid || '').match(SESSION_RE); return m ? m[1] : null; }

// Папка на ПК, куда устройство кладёт свои файлы (фото/документы для отправки, папки для ссылок).
export function uploadDir(device) {
  const d = path.join(MEDIA, 'devices', device);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
export function inside(dir, p) {
  if (!p) return false;
  const rel = path.relative(path.resolve(dir), path.resolve(String(p)));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Сохранить присланный устройством файл. rel — имя (может с подпапками, для папки целиком),
// batch — общий каталог одной загрузки.
export function saveUpload(device, { batch, rel, data }) {
  const b = /^[A-Za-z0-9_-]{4,40}$/.test(batch || '') ? batch : `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const parts = String(rel || 'file').replace(/\\/g, '/').split('/').filter((s) => s && s !== '.' && s !== '..')
    .map((s) => s.replace(/[<>:"|?*\x00-\x1f]/g, '_').slice(0, 120));
  if (!parts.length) parts.push('file');
  const root = path.join(uploadDir(device), b);
  const dest = path.join(root, ...parts);
  if (!inside(uploadDir(device), dest)) throw new Error('плохое имя файла');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, Buffer.from(String(data || ''), 'base64'));
  return { batch: b, root, path: dest, size: fs.statSync(dest).size };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'))) {
  const [cmd, name, ...rest] = process.argv.slice(2);
  if (cmd === 'add' && name) {
    const token = add(name, { label: rest.join(' ') || null, kind: 'antigravity' });
    console.log(`DEVICE=${name}\nTOKEN=${token}\n(ключ показывается один раз — положи его на устройство в remote.json)`);
  } else if (cmd === 'bundle' && name) {
    // Пакет для установки на устройство: клиенты, скилл Antigravity, install.ps1 и remote.json
    // с новым ключом (старый ключ устройства перестаёт работать).
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..');
    const out = path.join(TG_HOME_DIR, 'devices', name, 'bundle');
    // Ключ сохраняем, если прежний пакет есть и ключ живой (обновление без перевыпуска); --new-key — новый.
    let old = null;
    try { old = JSON.parse(fs.readFileSync(path.join(out, 'remote.json'), 'utf8')).token; } catch {}
    const keep = !rest.includes('--new-key') && old && byToken(old) === name;
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(out, { recursive: true });
    for (const f of CLIENT_FILES) fs.copyFileSync(path.join(root, 'skill', f), path.join(out, f));
    for (const f of ['SKILL.md', 'install.ps1']) fs.copyFileSync(path.join(root, 'skill-antigravity', f), path.join(out, f));
    // Для Claude Code на устройстве: его скилл /tg и диспетчер побудки (install.ps1 -Agent claude).
    fs.mkdirSync(path.join(out, 'claude'), { recursive: true });
    fs.copyFileSync(path.join(root, 'skill', 'SKILL.md'), path.join(out, 'claude', 'tg.SKILL.md'));
    fs.copyFileSync(path.join(root, 'skill-dispatcher', 'SKILL.md'), path.join(out, 'claude', 'tg-dispatcher.SKILL.md'));
    const label = rest.filter((x) => !x.startsWith('--')).join(' ') || null;
    const token = keep ? old : add(name, { label, kind: 'antigravity' });
    if (keep) console.log('ключ устройства прежний (новый — с --new-key)');
    // ssh-хост ПК с точки зрения устройства (Host из его ~/.ssh/config): настройка device_ssh_host.
    const pcHost = setting('device_ssh_host', null) || '<ssh-хост ПК>';
    // Адреса выбирает install.ps1: публичный HTTPS моста (public_url), SSH-туннель — запасной или
    // единственный, если публичного адреса нет; на самом ПК — напрямую 127.0.0.1.
    const pub = (setting('public_url', '') || '').replace(/\/$/, '');
    fs.writeFileSync(path.join(out, 'remote.json'), JSON.stringify({ url: 'http://127.0.0.1:18787', token, device: name, client: 'antigravity',
      ...(pub ? { public_url: pub } : {}), ...(setting('device_ssh_host', null) ? { pc_host: pcHost } : {}) }, null, 1));
    console.log(`пакет: ${out}\nна устройстве:\n  scp -r ${pcHost}:${out.replace(/\\/g, '/')} "$env:TEMP\\sb-bundle"\n  powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\\sb-bundle\\install.ps1"`);
  } else if (cmd === 'revoke' && name) console.log(revoke(name) ? 'revoked' : 'нет такого устройства');
  else if (cmd === 'list') for (const d of list()) console.log(d.name, d.kind || '', d.label || '', d.revoked ? 'REVOKED' : '', d.last_seen ? new Date(d.last_seen * 1000).toISOString() : 'never');
  else console.log('usage: node src/devices.js add <name> [label] | revoke <name> | list');
}
