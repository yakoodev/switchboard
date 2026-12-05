// Откат на старый tg-скилл (файловый спул + tg-daemon). Ничего не теряет:
//  * offset getUpdates и курсоры агентов пишутся из базы обратно в state/ — старый демон не
//    перечитает уже обработанные апдейты, агенты не увидят прочитанное повторно;
//  * сообщения, пришедшие при сервисе, уже лежат в state/spool.jsonl (зеркало);
//  * скрипты из ~/.claude/skills/tg/legacy возвращаются на место.
// Запуск: node scripts/rollback.js   (сервис останавливается этим же скриптом)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const TG_HOME = path.join(os.homedir(), '.claude', 'tg');
const STATE = path.join(TG_HOME, 'state');
const SKILL = path.join(os.homedir(), '.claude', 'skills', 'tg');
const LEGACY = path.join(SKILL, 'legacy');
const kill = (pid) => { try { execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' }); return true; } catch { return false; } };

if (!fs.existsSync(LEGACY)) throw new Error(`нет ${LEGACY} — откатывать не на что`);

// 1. Остановить сервис (сначала супервизор, чтобы не поднял сервер обратно).
try { const p = fs.readFileSync(path.join(TG_HOME, 'switchboard.supervisor.pid'), 'utf8').trim(); if (kill(p)) console.log(`супервизор ${p} остановлен`); } catch {}
try { const j = JSON.parse(fs.readFileSync(path.join(TG_HOME, 'switchboard.json'), 'utf8')); if (kill(j.pid)) console.log(`сервер ${j.pid} остановлен`); } catch {}

// 2. Состояние из базы → файлы старого скилла.
const db = new DatabaseSync(path.join(TG_HOME, 'switchboard.db'));
const meta = (k) => db.prepare('SELECT v FROM meta WHERE k=?').get(k)?.v;
if (meta('offset')) fs.writeFileSync(path.join(STATE, 'offset'), String(meta('offset')));
if (meta('seq')) fs.writeFileSync(path.join(STATE, 'spool.seq'), String(meta('seq')));
let n = 0;
for (const t of db.prepare('SELECT thread, consumed_seq, last_mid FROM topics').all()) {
  if (t.consumed_seq) { fs.writeFileSync(path.join(STATE, `consumed.${t.thread}`), String(t.consumed_seq)); n++; }
  if (t.last_mid) fs.writeFileSync(path.join(STATE, `lastmsgid.${t.thread}`), String(t.last_mid));
}
// Ответы, данные через сервис, — в ledger, чтобы старый tg-inbox не числил их «долгами».
for (const m of db.prepare("SELECT seq, thread, mid, read, answered FROM messages WHERE dir='in' AND source != 'legacy' AND seq IS NOT NULL").all()) {
  const f = path.join(STATE, `ledger.${m.thread}.jsonl`);
  const lines = [{ seq: m.seq, status: 'delivered', ts: m.read || Date.now() / 1000, mid: m.mid }];
  if (m.read) lines.push({ seq: m.seq, status: 'read', ts: m.read, mid: m.mid });
  if (m.answered) lines.push({ seq: m.seq, status: 'answered', ts: m.answered, mid: m.mid });
  fs.appendFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}
const sessions = Object.fromEntries(db.prepare('SELECT session_id, thread FROM sessions').all().map((r) => [r.session_id, r.thread]));
fs.writeFileSync(path.join(STATE, 'sessions.json'), JSON.stringify(sessions));
console.log(`курсоры: ${n}, offset=${meta('offset')}, seq=${meta('seq')}, сессий: ${Object.keys(sessions).length}`);

// 3. Вернуть старые скрипты.
for (const f of ['sbclient.py', 'tg-service.py', 'tg-dispatch.py']) fs.rmSync(path.join(SKILL, f), { force: true });
for (const f of fs.readdirSync(LEGACY)) fs.copyFileSync(path.join(LEGACY, f), path.join(SKILL, f));
fs.rmSync(path.join(SKILL, '__pycache__'), { recursive: true, force: true });
fs.rmSync(path.join(STATE, 'daemon.lock'), { force: true });
console.log('старые скрипты возвращены; tg-daemon поднимется сам при первом tg-wait');
