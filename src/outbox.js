// Надёжная исходящая очередь. Всё, что сервис шлёт в Telegram, сначала пишется в таблицу
// outbox и только потом отправляется — с повторами, сменой маршрута и сохранением порядка
// внутри топика. Упал прокси на 10 минут — сообщения дойдут, когда он вернётся, а не
// потеряются, как было со старыми скриптами («send_status failed … timed out»).
import { db, q, now } from './db.js';
import * as TG from './telegram.js';
import { stripHtml } from './format.js';
import * as L from './log.js';

const afterHandlers = {};
const failHandlers = {};
const waiters = new Map(); // job id -> [resolve]
const inflight = new Set();
const CONCURRENCY = 4;
let kickTimer = null;
let running = false;

export function onAfter(type, fn) { afterHandlers[type] = fn; }
export function onFail(type, fn) { failHandlers[type] = fn; }

export function enqueue({ thread = null, method, params, file = null, after = null, dedupe = null, ordered = true, maxAttempts = 50 }) {
  if (dedupe) {
    // Правка одного и того же сообщения: важна только последняя — старые снимаем.
    q('UPDATE outbox SET failed=?, last_error=? WHERE dedupe=? AND done IS NULL AND failed IS NULL').run(now(), 'superseded', dedupe);
  }
  const r = q(`INSERT INTO outbox(thread, method, params, file, after, dedupe, ordered, max_attempts, created, next_at)
               VALUES(?,?,?,?,?,?,?,?,?,0)`).run(
    thread, method, JSON.stringify(params), file ? JSON.stringify(file) : null,
    after ? JSON.stringify(after) : null, dedupe, ordered ? 1 : 0, maxAttempts, now());
  kick();
  return Number(r.lastInsertRowid);
}

// Дождаться результата задачи (не дольше timeoutMs). Возвращает {done, result} | {failed, error} | {pending}.
export function waitJob(id, timeoutMs = 20000) {
  const row = q('SELECT done, failed, result, last_error FROM outbox WHERE id=?').get(id);
  if (row?.done) return Promise.resolve({ done: true, result: JSON.parse(row.result || 'null') });
  if (row?.failed) return Promise.resolve({ failed: true, error: row.last_error });
  return new Promise((resolve) => {
    const t = setTimeout(() => { remove(); resolve({ pending: true }); }, timeoutMs);
    const fn = (r) => { clearTimeout(t); resolve(r); };
    const list = waiters.get(id) || [];
    list.push(fn);
    waiters.set(id, list);
    function remove() { const l = waiters.get(id) || []; waiters.set(id, l.filter((x) => x !== fn)); }
  });
}

function settle(id, r) {
  const list = waiters.get(id);
  waiters.delete(id);
  for (const fn of list || []) fn(r);
}

// Таймер всегда переносится на более РАННИЙ срок: отложенный на минуту повтор одной задачи
// не должен держать всю очередь (раньше новый kick() просто игнорировался).
let kickDue = 0;
export function kick(delay = 0) {
  const due = Date.now() + delay;
  if (kickTimer && kickDue <= due) return;
  if (kickTimer) clearTimeout(kickTimer);
  kickDue = due;
  kickTimer = setTimeout(() => { kickTimer = null; kickDue = 0; tick(); }, delay);
}
const inflightDedupe = new Set();

export function stats() {
  return {
    pending: q('SELECT COUNT(*) c FROM outbox WHERE done IS NULL AND failed IS NULL').get().c,
    failed24h: q('SELECT COUNT(*) c FROM outbox WHERE failed > ? AND last_error != ?').get(now() - 86400, 'superseded').c,
    oldestPending: q('SELECT MIN(created) t FROM outbox WHERE done IS NULL AND failed IS NULL').get().t,
  };
}

export function pendingList(limit = 50) {
  return q(`SELECT id, thread, method, attempts, created, next_at, last_error FROM outbox
            WHERE done IS NULL AND failed IS NULL ORDER BY id LIMIT ?`).all(limit);
}

export function retryNow() {
  q('UPDATE outbox SET next_at=0 WHERE done IS NULL AND failed IS NULL').run();
  kick();
}

function tick() {
  if (running) return;
  running = true;
  try {
    const t = now();
    // Берём «голову» каждого топика + неупорядоченные: длинная очередь одного топика не
    // заслоняет остальные (раньше LIMIT 200 по id мог занять весь один топик).
    const rows = q(`SELECT * FROM outbox WHERE done IS NULL AND failed IS NULL AND (ordered = 0 OR id IN
                      (SELECT MIN(id) FROM outbox WHERE done IS NULL AND failed IS NULL AND ordered = 1 GROUP BY thread))
                    ORDER BY id LIMIT 300`).all();
    const busyThreads = new Set([...inflight].map((id) => rows.find((r) => r.id === id)).filter((r) => r && r.ordered).map((r) => r.thread));
    const seenThreads = new Set();
    let nextWake = Infinity;
    for (const r of rows) {
      const key = r.ordered ? r.thread : null;
      if (r.ordered) {
        // Порядок внутри топика: пока не ушло первое — следующие ждут.
        if (seenThreads.has(key)) continue;
        seenThreads.add(key);
        if (busyThreads.has(key)) continue;
      }
      if (inflight.has(r.id)) continue;
      // Правки одного сообщения не идут параллельно — иначе старая может прийти после новой.
      if (r.dedupe && inflightDedupe.has(r.dedupe)) continue;
      if (r.next_at > t) { nextWake = Math.min(nextWake, r.next_at); continue; }
      if (inflight.size >= CONCURRENCY) break; // освободится слот — .finally() сам дёрнет kick
      inflight.add(r.id);
      if (r.dedupe) inflightDedupe.add(r.dedupe);
      if (r.ordered) busyThreads.add(key);
      run(r).finally(() => { inflight.delete(r.id); if (r.dedupe) inflightDedupe.delete(r.dedupe); kick(); });
    }
    if (nextWake !== Infinity) kick(Math.max(50, (nextWake - t) * 1000));
  } catch (e) {
    L.error('outbox tick', e);
    kick(2000);
  } finally {
    running = false;
  }
}

async function run(r) {
  let params = JSON.parse(r.params);
  const file = r.file ? JSON.parse(r.file) : null;
  const after = r.after ? JSON.parse(r.after) : null;
  const attempts = r.attempts + 1;
  try {
    // Короткий таймаут на маршрут: подвис — сразу следующий маршрут, а не 40 с ожидания.
    const opts = { timeout: file ? 180 : 15 };
    if (file) opts.files = { [file.field]: { path: file.path, name: file.name, ctype: file.ctype } };
    const result = await TG.call(r.method, params, opts);
    finish(r, after, result, attempts);
  } catch (e) {
    const desc = String(e.description || e.message || e);
    // Локальная ошибка (файла нет / нет доступа) повтором не лечится — сразу в отказ, иначе
    // упорядоченная очередь топика стояла бы за ней ~45 минут.
    if (['ENOENT', 'EISDIR', 'EACCES', 'EPERM'].includes(e.code)) return fail(r, after, `файл: ${desc}`, attempts);
    if (e instanceof TG.TGError) {
      if (/message is not modified/i.test(desc)) return finish(r, after, null, attempts);
      if (/can't parse entities|unsupported start tag|can't find end/i.test(desc) && params.parse_mode) {
        // Битая разметка — доставляем как обычный текст.
        delete params.parse_mode;
        if (params.text) params.text = stripHtml(params.text);
        if (params.caption) params.caption = stripHtml(params.caption);
        q('UPDATE outbox SET params=?, attempts=?, next_at=0, last_error=? WHERE id=?').run(JSON.stringify(params), attempts, desc, r.id);
        L.warn(`outbox #${r.id}: HTML отвергнут (${desc}) — шлю без разметки`);
        return;
      }
      if (e.code === 429) {
        const wait = (e.retryAfter || 5) + 1;
        q('UPDATE outbox SET attempts=?, next_at=?, last_error=? WHERE id=?').run(attempts, now() + wait, desc, r.id);
        return;
      }
      if (e.code >= 400 && e.code < 500) return fail(r, after, desc, attempts);
    }
    if (attempts >= r.max_attempts) return fail(r, after, desc, attempts);
    const backoff = Math.min(2 ** Math.min(attempts, 6), 60);
    q('UPDATE outbox SET attempts=?, next_at=?, last_error=? WHERE id=?').run(attempts, now() + backoff, desc, r.id);
    if (attempts === 1 || attempts % 5 === 0) L.warn(`outbox #${r.id} ${r.method} попытка ${attempts}: ${desc}; повтор через ${backoff}s`);
  }
}

function finish(r, after, result, attempts) {
  q('UPDATE outbox SET done=?, attempts=?, result=?, last_error=NULL WHERE id=?').run(now(), attempts, JSON.stringify(result), r.id);
  if (after && afterHandlers[after.type]) {
    try { afterHandlers[after.type](after, result); } catch (e) { L.error('outbox after', after.type, e); }
  }
  settle(r.id, { done: true, result });
}

function fail(r, after, desc, attempts) {
  q('UPDATE outbox SET failed=?, attempts=?, last_error=? WHERE id=?').run(now(), attempts, desc, r.id);
  L.warn(`outbox #${r.id} ${r.method} не доставлено: ${desc}`);
  if (after && failHandlers[after.type]) {
    try { failHandlers[after.type](after, desc); } catch (e) { L.error('outbox fail', e); }
  }
  settle(r.id, { failed: true, error: desc });
}

// Чистка: выполненные задачи старше недели не нужны.
export function prune() {
  q('DELETE FROM outbox WHERE (done IS NOT NULL OR failed IS NOT NULL) AND created < ?').run(now() - 7 * 86400);
}

export function start() {
  // После рестарта то, что было «в полёте», снова в очереди — забираем.
  kick();
  setInterval(() => kick(), 5000).unref();
}
