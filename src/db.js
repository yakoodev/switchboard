// SQLite-хранилище. Заменяет россыпь state/*.jsonl старого скилла: один файл, индексы,
// транзакции — tg-wait больше не парсит многомегабайтный спул раз в секунду.
import { DatabaseSync } from 'node:sqlite';
import { DB_FILE } from './config.js';

export const db = new DatabaseSync(process.env.SWITCHBOARD_DB || DB_FILE);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);

CREATE TABLE IF NOT EXISTS topics (
  thread INTEGER PRIMARY KEY,
  name TEXT, cwd TEXT,
  status TEXT DEFAULT 'open',          -- open | closed
  session_id TEXT,
  consumed_seq INTEGER DEFAULT 0,       -- курсор агента (как state/consumed.<thread>)
  last_mid INTEGER DEFAULT 0,           -- последнее сообщение человека (для reply)
  progress_mid INTEGER,
  stop_requested REAL,
  auto_wake INTEGER DEFAULT 0,
  last_wait REAL,                       -- последний раз агент держал tg-wait
  last_agent REAL,                      -- последний вызов любого скрипта агентом
  created REAL, updated REAL
);

CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, thread INTEGER, bound REAL);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  seq INTEGER UNIQUE,                   -- номер во входящей очереди агента; NULL у исходящих
  thread INTEGER NOT NULL,
  dir TEXT NOT NULL,                    -- in | out | sys
  source TEXT,                          -- tg | web | agent | service
  mid INTEGER,                          -- message_id в Telegram (NULL пока в очереди)
  from_name TEXT, from_id INTEGER,
  kind TEXT, text TEXT, html INTEGER DEFAULT 0,
  rec TEXT,                             -- JSON: запись в формате старого спула / доп. поля
  ts REAL NOT NULL,
  delivered REAL, read REAL, answered REAL, withdrawn REAL, urgent REAL,
  status_mid INTEGER, answer_mid INTEGER, reply_to_mid INTEGER,
  edited INTEGER DEFAULT 0, chosen TEXT, send_error TEXT
);
CREATE INDEX IF NOT EXISTS ix_msg_thread ON messages(thread, id);
CREATE INDEX IF NOT EXISTS ix_msg_mid ON messages(mid);
CREATE INDEX IF NOT EXISTS ix_msg_seq_thread ON messages(thread, seq);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread INTEGER,
  method TEXT NOT NULL,
  params TEXT NOT NULL,
  file TEXT,                            -- JSON {field, path, name, ctype} для multipart
  after TEXT,                           -- JSON-действие после успеха
  dedupe TEXT,
  attempts INTEGER DEFAULT 0,
  max_attempts INTEGER DEFAULT 50,
  ordered INTEGER DEFAULT 1,            -- держать порядок внутри топика
  next_at REAL DEFAULT 0,
  created REAL, done REAL, failed REAL,
  last_error TEXT, result TEXT
);
CREATE INDEX IF NOT EXISTS ix_outbox_pending ON outbox(done, failed, next_at);

CREATE TABLE IF NOT EXISTS wakes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread INTEGER, session_id TEXT, local_id TEXT,
  mode TEXT,                            -- desktop (через диспетчер) | cli (claude --resume)
  status TEXT,                          -- pending | dispatched | running | done | failed
  trigger TEXT, by_whom TEXT, prompt TEXT,
  created REAL, dispatched REAL, ended REAL,
  pid INTEGER, exit_code INTEGER, log TEXT, result TEXT
);
CREATE INDEX IF NOT EXISTS ix_wakes_status ON wakes(status, id);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts REAL, kind TEXT, session TEXT, own_thread INTEGER, thread INTEGER, detail TEXT
);

CREATE TABLE IF NOT EXISTS web_sessions (token TEXT PRIMARY KEY, who TEXT, created REAL, seen REAL);
`);

export const now = () => Date.now() / 1000;

export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const stmtCache = new Map();
export function q(sql) {
  let s = stmtCache.get(sql);
  if (!s) { s = db.prepare(sql); stmtCache.set(sql, s); }
  return s;
}

export function meta(k, def = null) {
  const r = q('SELECT v FROM meta WHERE k=?').get(k);
  return r ? r.v : def;
}
export function setMeta(k, v) {
  q('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));
}

export function setting(k, def = null) {
  const r = q('SELECT v FROM settings WHERE k=?').get(k);
  if (!r) return def;
  try { return JSON.parse(r.v); } catch { return def; }
}
export function setSetting(k, v) {
  q('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v));
}

// Следующий seq входящей очереди. Продолжает нумерацию старого spool.seq.
export function nextSeq() {
  const s = parseInt(meta('seq', '0'), 10) + 1;
  setMeta('seq', s);
  return s;
}
