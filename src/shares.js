// «Поделиться файлом»: публичная ссылка /s/<код> на файл (или подборку файлов) из истории
// топика — без входа в пульт. Живёт days дней (по умолчанию 7), её можно отозвать (кнопка в
// ТГ, пульт). У подборки — «Скачать всё» одним zip (без сжатия, собирается на лету).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { db, q, now, setting } from './db.js';
import * as H from './hub.js';
import * as L from './log.js';

db.exec(`
CREATE TABLE IF NOT EXISTS shares (
  token TEXT PRIMARY KEY,
  file TEXT, name TEXT, size INTEGER,
  thread INTEGER, msg_id INTEGER,
  created REAL, expires REAL, created_by TEXT,
  revoked REAL, downloads INTEGER DEFAULT 0
);
`);
try { db.exec('ALTER TABLE shares ADD COLUMN files TEXT'); } catch {} // подборка: [{file, name, size}]

export const DEFAULT_DAYS = 7;

export function publicBase() {
  return (setting('public_url', '') || '').replace(/\/$/, '') || null;
}
export const shareUrl = (token) => `${publicBase()}/s/${token}`;

// Файл сообщения (первый или i-й вложенный).
export function messageFile(m, i = 0) {
  const rec = H.recOf(m);
  const files = rec.files || (rec.file ? [rec.file] : []);
  const file = files[i];
  if (!file) return null;
  return { file, name: rec.filename && files.length === 1 ? rec.filename : path.basename(file) };
}

export function create(m, { i = 0, days = DEFAULT_DAYS, by = null } = {}) {
  return createMany([{ m, i }], { days, by });
}

// Ссылка на один файл или подборку: entries = [{ m: строка messages, i: номер вложения }].
export function createMany(entries, { days = DEFAULT_DAYS, by = null } = {}) {
  if (!publicBase()) return { error: 'адрес пульта не задан в админке — ссылке некуда вести' };
  const files = [];
  const seen = new Set();
  for (const { m, i = 0 } of entries) {
    const f = m && messageFile(m, i);
    if (!f) return { error: 'в сообщении нет файла' };
    const abs = path.resolve(f.file);
    if (seen.has(abs)) continue;
    seen.add(abs);
    try { files.push({ file: abs, name: f.name, size: fs.statSync(abs).size, thread: m.thread, msgId: m.id }); } catch { return { error: `файла ${f.name} уже нет на диске` }; }
  }
  return createFiles(files, { days, by });
}

// Ссылка, которую делает агент (tg-share.py): папки целиком (с подпапками — в архиве они
// сохранятся) и отдельные файлы.
export function createFromPaths(paths, { thread, days = DEFAULT_DAYS, by = null } = {}) {
  if (!publicBase()) return { error: 'адрес пульта не задан в админке — ссылке некуда вести' };
  const files = [];
  const seen = new Set();
  const add = (abs, name) => {
    if (seen.has(abs)) return;
    seen.add(abs);
    files.push({ file: abs, name, size: fs.statSync(abs).size, thread, msgId: null });
  };
  for (const p of paths) {
    const abs = path.resolve(String(p));
    let st;
    try { st = fs.statSync(abs); } catch { return { error: `нет такого пути: ${abs}` }; }
    if (st.isFile()) { add(abs, path.basename(abs)); continue; }
    const walk = (dir, rel) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, e.name), r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(full, r);
        else if (e.isFile()) add(full, r);
        if (files.length > 200) return;
      }
    };
    walk(abs, paths.length > 1 ? path.basename(abs) : '');
  }
  const one = paths.length === 1 && files.length > 1 ? path.basename(path.resolve(String(paths[0]))) : null;
  return createFiles(files, { days, by, name: one });
}

function createFiles(files, { days = DEFAULT_DAYS, by = null, name: bundleName = null } = {}) {
  if (!files.length) return { error: 'нечем делиться' };
  if (files.length > 200) return { error: 'не больше 200 файлов в одной ссылке' };
  // Одинаковые имена в zip перезаписали бы друг друга — нумеруем.
  const names = new Map();
  for (const f of files) {
    const n = names.get(f.name) || 0;
    names.set(f.name, n + 1);
    if (n) { const ext = path.extname(f.name); f.name = `${path.basename(f.name, ext)} (${n + 1})${ext}`; }
  }
  days = Math.max(1, Math.min(Number(days) || DEFAULT_DAYS, 30));
  const token = crypto.randomBytes(12).toString('base64url');
  const expires = now() + days * 86400;
  const one = files.length === 1 ? files[0] : null;
  const size = files.reduce((a, f) => a + f.size, 0);
  const name = one ? one.name : bundleName || `${files.length} ${plural(files.length, 'файл', 'файла', 'файлов')}`;
  q('INSERT INTO shares(token, file, name, size, thread, msg_id, created, expires, created_by, files) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(token, one ? one.file : null, name, size, files[0].thread, one ? one.msgId : null, now(), expires, by,
      one ? null : JSON.stringify(files.map(({ file, name: n, size: sz }) => ({ file, name: n, size: sz }))));
  L.info(`ссылка на ${name} (топик ${files[0].thread}) на ${days} дн., ${by || '?'}`);
  return { token, url: shareUrl(token), name, size, count: files.length, expires, days };
}
// Сообщение со ссылкой в топике: сама ссылка, «Переслать» (выбор чата в Telegram) и «Отозвать».
export function announce(thread, s, { replyMid = null } = {}) {
  const fwd = `https://t.me/share/url?url=${encodeURIComponent(s.url)}&text=${encodeURIComponent(s.name)}`;
  const what = s.count > 1 ? `${s.name} (${s.count} ${plural(s.count, 'файл', 'файла', 'файлов')}, ${sizeText(s.size)})` : `файл ${s.name} (${sizeText(s.size)})`;
  return H.sendText(thread, `🔗 Ссылка на <b>${H.htmlEscape(what)}</b> — открывается без входа в пульт, только ${s.count > 1 ? 'эти файлы' : 'этот файл'}.\n` +
    `${s.url}\nДействует до ${expiresText(s.expires)}.`, { html: true, source: 'service', replyMid,
    markup: { inline_keyboard: [[{ text: '↗️ Переслать', url: fwd }, { text: '⛔ Отозвать', callback_data: `shr:rev:${s.token}` }]] } });
}

const plural = (n, one, few, many) => (n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many);

// Файлы ссылки: у одиночной — один, у подборки — все, что ещё лежат на диске.
export function filesOf(s) {
  const list = s.files ? JSON.parse(s.files) : [{ file: s.file, name: s.name, size: s.size }];
  return list.filter((f) => { try { return fs.statSync(f.file).isFile(); } catch { return false; } });
}

// Живая ссылка: не отозвана, не истекла, файл на месте.
export function get(token) {
  if (!/^[\w-]{10,40}$/.test(String(token || ''))) return null;
  const s = q('SELECT * FROM shares WHERE token=?').get(token);
  if (!s || s.revoked || s.expires < now()) return null;
  return filesOf(s).length ? s : null;
}

// Почему ссылка не открывается — текст для получателя.
export function deadReason(token) {
  const s = /^[\w-]{10,40}$/.test(String(token || '')) && q('SELECT * FROM shares WHERE token=?').get(token);
  if (!s) return 'Такой ссылки нет — проверь, что она скопирована целиком.';
  if (s.revoked) return 'Ссылку отозвал владелец.';
  if (s.expires < now()) return `Срок ссылки истёк ${expiresText(s.expires)}. Попроси прислать новую.`;
  return 'Файла больше нет на компьютере владельца (удалён или перенесён). Попроси прислать ссылку заново.';
}

export function revoke(token, by = null) {
  const s = q('SELECT * FROM shares WHERE token=?').get(String(token));
  if (!s) return { error: 'нет такой ссылки' };
  if (s.revoked) return { error: 'уже отозвана' };
  q('UPDATE shares SET revoked=? WHERE token=?').run(now(), token);
  L.info(`ссылка на ${s.name} отозвана (${by || '?'})`);
  return { ok: true, name: s.name };
}

export function counted(token) { q('UPDATE shares SET downloads=downloads+1 WHERE token=?').run(token); }

export function list({ thread = null, limit = 100 } = {}) {
  const rows = thread ? q('SELECT * FROM shares WHERE thread=? ORDER BY created DESC LIMIT ?').all(thread, limit)
    : q('SELECT * FROM shares ORDER BY created DESC LIMIT ?').all(limit);
  return rows.map((s) => ({ token: s.token, url: shareUrl(s.token), name: s.name, size: s.size, thread: s.thread, msgId: s.msg_id, count: s.files ? JSON.parse(s.files).length : 1,
    created: s.created, expires: s.expires, by: s.created_by, revoked: s.revoked, downloads: s.downloads,
    live: !s.revoked && s.expires >= now() }));
}

const fmtDate = (sec) => new Date(sec * 1000).toLocaleString('ru', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
export const sizeText = (n) => n >= 1048576 ? (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' МБ' : Math.max(1, Math.round(n / 1024)) + ' КБ';
export const expiresText = (sec) => fmtDate(sec) + ' МСК';

const KIND = (name) => {
  const ext = path.extname(name).toLowerCase();
  return ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext) ? 'image' : ['.mp4', '.webm', '.mov', '.m4v'].includes(ext) ? 'video'
    : ['.mp3', '.m4a', '.ogg', '.oga', '.wav', '.opus'].includes(ext) ? 'audio' : 'file';
};

// Страница для получателя: превью (картинки, видео с плеером пульта, аудио) и «Скачать»;
// у подборки — список файлов и «Скачать всё».
export function page(s) {
  const esc = H.htmlEscape;
  const files = filesOf(s);
  const many = !!s.files;
  const raw = (n) => many ? `/s/${s.token}/f/${n}` : `/s/${s.token}/file`;
  const card = (f, n) => {
    const k = KIND(f.name), u = raw(n);
    const media = k === 'image' ? `<a class="media" href="${u}" target="_blank" rel="noopener"><img src="${u}" alt="" loading="lazy"></a>`
      : k === 'video' ? `<div class="stage" data-video="${u}"></div>`
        : k === 'audio' ? `<audio src="${u}" controls preload="none"></audio>` : '';
    return `<section class="item">${media}<div class="row"><div class="meta"><b>${esc(f.name)}</b><span>${sizeText(f.size)}</span></div>
      <a class="dl" href="${u}?dl=1" download aria-label="Скачать ${esc(f.name)}">⬇</a></div></section>`;
  };
  const total = files.reduce((a, f) => a + f.size, 0);
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex"><title>${esc(s.name)}</title><style>
:root{--bg:#f4f4f1;--card:#fff;--fg:#1c1c1a;--muted:#6d6d67;--accent:#2f6fde;--line:#e3e3de;--stage:#0d0d0c}
@media (prefers-color-scheme:dark){:root{--bg:#121211;--card:#1c1c1b;--fg:#ececea;--muted:#9b9b94;--accent:#6c9cff;--line:#2f2f2c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:720px;margin:0 auto;padding:24px 16px 48px}
header{margin:8px 4px 18px}h1{font-size:22px;margin:0 0 4px;word-break:break-word}header p{margin:0;color:var(--muted);font-size:14px}
.all{display:flex;align-items:center;justify-content:center;gap:8px;margin:0 0 18px;padding:13px;border-radius:12px;background:var(--accent);color:#fff;text-decoration:none;font-weight:600}
.item{background:var(--card);border:1px solid var(--line);border-radius:16px;overflow:hidden;margin-bottom:12px}
.media{display:block;background:var(--stage)}.media img{display:block;width:100%;max-height:75vh;object-fit:contain}
.stage{background:var(--stage);height:min(72vh,520px)}
audio{display:block;width:calc(100% - 24px);margin:12px 12px 0}
.row{display:flex;align-items:center;gap:12px;padding:12px 12px 12px 16px}
.meta{flex:1;min-width:0;display:flex;flex-direction:column}.meta b{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.meta span{color:var(--muted);font-size:13px}
.dl{flex:none;width:44px;height:44px;border-radius:12px;display:grid;place-items:center;background:color-mix(in srgb,var(--accent) 14%,transparent);color:var(--accent);text-decoration:none;font-size:20px}
footer{color:var(--muted);font-size:12.5px;text-align:center;margin-top:20px}
</style></head><body><main>
<header><h1>${many ? '📦' : '📄'} ${esc(s.name)}</h1><p>${sizeText(total)} · ссылка действует до ${esc(expiresText(s.expires))}</p></header>
${many && files.length > 1 ? `<a class="all" href="/s/${s.token}/zip">⬇ Скачать всё одним архивом</a>` : ''}
${files.map((f, n) => card(f, many ? (JSON.parse(s.files).findIndex((x) => x.file === f.file)) : 0)).join('')}
<footer>Открывается только то, чем с тобой поделились.</footer>
</main><script type="module">
import { mountVideo } from '/player.js';
for (const el of document.querySelectorAll('[data-video]')) mountVideo(el, el.dataset.video);
</script></body></html>`;
}

// --- zip без сжатия, потоком (видео и картинки всё равно не жмутся) ---------------------
// Размер известен заранее — отдаём Content-Length, и браузер показывает прогресс.
// Без zip64: подборки до 4 ГБ.
const dosTime = (d) => ({ time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() });
export function zipSize(files) {
  return files.reduce((a, f) => a + 30 + Buffer.byteLength(f.name) + f.size + 16 + 46 + Buffer.byteLength(f.name), 22);
}
export async function streamZip(res, files, zipName) {
  const total = zipSize(files);
  if (total > 0xffffffff) throw Object.assign(new Error('подборка больше 4 ГБ — скачай файлы по одному'), { status: 413 });
  res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': total, 'Cache-Control': 'no-store',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}` });
  const write = (buf) => new Promise((ok, bad) => { if (res.destroyed) return bad(new Error('закрыто')); res.write(buf) ? ok() : res.once('drain', ok); });
  const central = [];
  let offset = 0;
  const { time, date } = dosTime(new Date());
  for (const f of files) {
    const name = Buffer.from(f.name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0808, 6); head.writeUInt16LE(0, 8);
    head.writeUInt16LE(time, 10); head.writeUInt16LE(date, 12); head.writeUInt16LE(name.length, 26);
    await write(Buffer.concat([head, name]));
    let crc = 0, size = 0;
    for await (const chunk of fs.createReadStream(f.file)) { crc = zlib.crc32(chunk, crc); size += chunk.length; await write(chunk); }
    if (size !== f.size) throw new Error(`файл ${f.name} изменился во время скачивания`);
    const desc = Buffer.alloc(16);
    desc.writeUInt32LE(0x08074b50, 0); desc.writeUInt32LE(crc >>> 0, 4); desc.writeUInt32LE(size, 8); desc.writeUInt32LE(size, 12);
    await write(desc);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0808, 8); c.writeUInt16LE(0, 10);
    c.writeUInt16LE(time, 12); c.writeUInt16LE(date, 14); c.writeUInt32LE(crc >>> 0, 16); c.writeUInt32LE(size, 20); c.writeUInt32LE(size, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([c, name]));
    offset += 30 + name.length + size + 16;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  await write(Buffer.concat([cd, end]));
  res.end();
}
