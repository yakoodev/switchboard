// Импорт состояния старого скилла (~/.claude/tg/state) в SQLite. Идемпотентен: повторный
// запуск с --force стирает импортированное и заливает заново (нужно в момент переезда,
// когда старый демон уже остановлен и всё, что он успел записать, должно попасть в базу).
import fs from 'node:fs';
import path from 'node:path';
import { db, q, tx, now, meta, setMeta } from './db.js';
import { STATE } from './config.js';
import * as L from './log.js';

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch {}
  }
  return out;
}
const readInt = (f, d = 0) => { try { return parseInt(fs.readFileSync(f, 'utf8').trim(), 10) || d; } catch { return d; } };
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

export function importLegacy({ force = false } = {}) {
  if (meta('legacy_imported') && !force) return { skipped: true };
  if (!fs.existsSync(STATE)) return { skipped: true, reason: 'нет state/' };
  const files = fs.readdirSync(STATE);
  const stats = { topics: 0, messages: 0, sessions: 0 };

  tx(() => {
    if (force) {
      db.exec("DELETE FROM messages WHERE dir='in' AND source='legacy'");
    }
    // Топики
    const topics = {};
    for (const r of readJsonl(path.join(STATE, 'topics.jsonl'))) {
      if (r.thread_id == null) continue;
      topics[r.thread_id] = { ...(topics[r.thread_id] || {}), ...r };
    }
    for (const [tid, r] of Object.entries(topics)) {
      q(`INSERT INTO topics(thread, name, cwd, status, created, updated) VALUES(?,?,?,?,?,?)
         ON CONFLICT(thread) DO UPDATE SET name=excluded.name, cwd=excluded.cwd, status=excluded.status`).run(
        Number(tid), r.name || `topic ${tid}`, r.cwd || null, r.status || 'open', r.ts || now(), r.ts || now());
      stats.topics++;
    }
    // Сессии
    const sessions = readJson(path.join(STATE, 'sessions.json'), {});
    for (const [sid, th] of Object.entries(sessions)) {
      q('INSERT INTO sessions(session_id, thread, bound) VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET thread=excluded.thread').run(sid, Number(th), now());
      q(`INSERT INTO topics(thread, name, status, created, updated) VALUES(?,?,?,?,?) ON CONFLICT(thread) DO NOTHING`).run(Number(th), `topic ${th}`, 'open', now(), now());
      q('UPDATE topics SET session_id=? WHERE thread=?').run(sid, Number(th));
      stats.sessions++;
    }
    // Курсоры, последние сообщения, прогресс, стоп
    for (const f of files) {
      let m;
      if ((m = f.match(/^consumed\.(\d+)$/))) q('UPDATE topics SET consumed_seq=? WHERE thread=?').run(readInt(path.join(STATE, f)), Number(m[1]));
      else if ((m = f.match(/^lastmsgid\.(\d+)$/))) q('UPDATE topics SET last_mid=? WHERE thread=?').run(readInt(path.join(STATE, f)), Number(m[1]));
      else if ((m = f.match(/^progress\.(\d+)$/))) q('UPDATE topics SET progress_mid=? WHERE thread=?').run(readInt(path.join(STATE, f)), Number(m[1]));
      else if ((m = f.match(/^stop\.(\d+)$/))) q('UPDATE topics SET stop_requested=? WHERE thread=?').run(now(), Number(m[1]));
    }
    // Лента + жизненный цикл
    const ledgers = {};
    const statusMaps = {};
    for (const f of files) {
      let m;
      if ((m = f.match(/^ledger\.(\d+)\.jsonl$/))) {
        const st = {};
        for (const e of readJsonl(path.join(STATE, f))) {
          if (e.seq == null) continue;
          const s = (st[e.seq] = st[e.seq] || {});
          if (['delivered', 'read', 'answered', 'withdrawn', 'urgent'].includes(e.status)) s[e.status] = s[e.status] || e.ts;
          if (e.answer_mid) s.answer_mid = e.answer_mid;
        }
        ledgers[m[1]] = st;
      } else if ((m = f.match(/^statusmsg\.(\d+)\.json$/))) statusMaps[m[1]] = readJson(path.join(STATE, f), {});
    }
    const ins = q(`INSERT INTO messages(seq, thread, dir, source, mid, from_name, kind, text, rec, ts, delivered, read, answered, withdrawn, urgent, status_mid, answer_mid, reply_to_mid, edited)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(seq) DO NOTHING`);
    for (const r of readJsonl(path.join(STATE, 'spool.jsonl'))) {
      if (r.seq == null) continue;
      const th = String(r.thread_id ?? '0');
      if (th === '0') continue;
      const l = ledgers[th]?.[r.seq] || {};
      const statusMid = statusMaps[th]?.[String(r.seq)] ?? null;
      ins.run(r.seq, Number(th), 'in', 'legacy', r.mid ?? null, r.from || '', r.kind || 'text', r.transcript || r.text || '',
        JSON.stringify(r), r.ts || now(), l.delivered || r.ts || now(), l.read || null, l.answered || null, l.withdrawn || null,
        l.urgent || null, statusMid, l.answer_mid || null, r.reply_to?.mid ?? null, r.edited ? 1 : 0);
      stats.messages++;
    }
    // Номера: продолжаем со старого spool.seq / offset.
    const seq = Math.max(readInt(path.join(STATE, 'spool.seq')), parseInt(meta('seq', '0'), 10));
    setMeta('seq', seq);
    const off = readInt(path.join(STATE, 'offset'));
    if (off && off > parseInt(meta('offset', '0'), 10)) setMeta('offset', off);
    setMeta('legacy_imported', now());
  });
  L.info(`импорт старого состояния: ${JSON.stringify(stats)}`);
  return stats;
}
