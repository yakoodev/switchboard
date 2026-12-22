// «▶ Запустить»: разбудить агента, который перестал слушать свой топик.
//
// Работает через приложение Claude: сервис кладёт заявку, сессия-диспетчер (скилл
// /tg-dispatcher) штатно шлёт сообщение нужной сессии, и агент продолжает в своём окне, со
// своими правами и MCP — как будто ему написал человек.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { q, now, setting, setSetting } from './db.js';
import * as H from './hub.js';
import * as L from './log.js';
import * as CX from './codex.js';

// --- сессии приложения (claude-code-sessions/**/local_*.json) -------------------------
let desktopCache = { at: 0, byCli: new Map(), byLocal: new Map() };

export function claudeDataDirs() {
  const custom = setting('claude_data_dir');
  if (custom) return [custom];
  const base = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Claude-Data');
  try {
    return fs.readdirSync(base).map((d) => path.join(base, d)).filter((d) => fs.existsSync(path.join(d, 'claude-code-sessions')));
  } catch { return []; }
}

export function desktopSessions(force = false) {
  if (!force && Date.now() - desktopCache.at < 20000) return desktopCache;
  const all = [];
  for (const dir of claudeDataDirs()) {
    const walk = (d, depth) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = path.join(d, e.name);
        if (e.isDirectory() && depth < 3) walk(p, depth + 1);
        else if (e.isFile() && /^local_.*\.json$/.test(e.name)) {
          try {
            const j = JSON.parse(fs.readFileSync(p, 'utf8'));
            const s = { localId: j.sessionId, cliId: j.cliSessionId, title: j.title, cwd: j.cwd, archived: !!j.isArchived,
              lastActivity: j.lastActivityAt ? j.lastActivityAt / 1000 : null, permissionMode: j.permissionMode };
            if (s.localId) all.push(s);
          } catch {}
        }
      }
    };
    walk(path.join(dir, 'claude-code-sessions'), 0);
  }
  // Одна сессия приложения встречается в нескольких файлах (бэкапы, старые папки аккаунта):
  // правда — самый свежий. Если в нём уже другой cli id, прежний разговор окна потерян.
  all.sort((a, b) => (a.lastActivity || 0) - (b.lastActivity || 0));
  const byCli = new Map(), byLocal = new Map();
  for (const s of all) byLocal.set(s.localId, s);
  for (const s of all) {
    const cur = byLocal.get(s.localId);
    if (s.cliId) byCli.set(s.cliId, cur.cliId === s.cliId ? cur : { ...s, superseded: true, currentCliId: cur.cliId, title: cur.title });
  }
  // Запомнить окно каждой известной сессии агента, пока файл приложения его помнит: после
  // нового разговора в окне старый cli id из файла пропадает, а знать, где он жил, надо.
  for (const s of all) if (s.cliId) q('UPDATE sessions SET host=? WHERE session_id=? AND host IS NULL').run(s.localId, s.cliId);
  desktopCache = { at: Date.now(), byCli, byLocal };
  return desktopCache;
}

export function desktopFor(sessionId) {
  return sessionId ? desktopSessions().byCli.get(sessionId) || null : null;
}

// Разговор агента потерян: окно приложения, где он жил, уже ведёт другой разговор.
export function sessionLost(sessionId) {
  if (desktopFor(sessionId)?.superseded) return true;
  const host = H.sessionHost(sessionId);
  const win = host && desktopSessions().byLocal.get(host);
  return !!(win && win.cliId && win.cliId !== sessionId);
}

// session id агента должен принадлежать той сессии приложения, из которой он запущен.
H.setHostCheck((session, host) => {
  if (String(session).startsWith('codex-')) return true; // Codex: окна приложения Claude нет, сверять не с чем
  const d = desktopFor(session) || desktopSessions(true).byCli.get(session);
  if (!d) return true; // сессии нет в приложении (CLI) — сверять не с чем
  // Сессия из приложения: агент обязан прийти из этой же сессии приложения. Подставить
  // чужой CLAUDE_CODE_SESSION_ID без её CLAUDE_CODE_HOST_SESSION_ID не выйдет.
  return !!host && d.localId === host;
});

// --- присутствие агента -----------------------------------------------------------
const waiters = new Map(); // thread -> count активных tg-wait
export function waiterEnter(thread) { waiters.set(thread, (waiters.get(thread) || 0) + 1); q('UPDATE topics SET last_wait=? WHERE thread=?').run(now(), thread); H.bus.emit('topic', thread); }
export function waiterLeave(thread) {
  waiters.set(thread, Math.max(0, (waiters.get(thread) || 1) - 1));
  q('UPDATE topics SET last_wait=? WHERE thread=?').run(now(), thread);
  // Через пару секунд проверим, перевзвёл ли агент ожидание; если нет — топик «уснул».
  setTimeout(() => { H.bus.emit('topic', thread); maybeAutoWake(thread); }, 20000);
}
export function listening(t) {
  if ((waiters.get(t.thread) || 0) > 0) return true;
  return !!t.last_wait && now() - t.last_wait < 15;
}

// Человеческое состояние топика для веба и /status.
export function presence(t) {
  const run = activeWake(t.thread);
  if (listening(t)) return { state: 'listening', label: 'слушает' };
  if (run) return { state: 'waking', label: run.status === 'pending' ? 'будим…' : 'разбудили', wake: run.id };
  if (t.last_agent && now() - t.last_agent < 300) return { state: 'busy', label: 'занят' };
  return { state: 'idle', label: 'не слушает' };
}

// --- диспетчер ----------------------------------------------------------------------
const dispatcher = { last: 0, waiting: 0, session: null, title: null };
const WAKE_TTL = 1800;
const wakeListeners = new Set();
export function dispatcherOnline() { return dispatcher.waiting > 0 || now() - dispatcher.last < 90; }
export function dispatcherInfo() { return { online: dispatcherOnline(), last: dispatcher.last || null, session: dispatcher.session, title: dispatcher.title }; }

export function pendingWakes() {
  // Заявка, взятая диспетчером и не подтверждённая за 5 минут, возвращается в очередь.
  q("UPDATE wakes SET status='pending' WHERE mode='desktop' AND status='running' AND dispatched < ?").run(now() - 300);
  // Заявка старше WAKE_TTL неактуальна — будить «вчерашним» запросом нельзя. Срок больше
  // интервала проверки по расписанию (15 мин), чтобы упавшего диспетчера успели поднять.
  q("UPDATE wakes SET status='failed', result='диспетчер не забрал заявку за 30 минут', ended=? WHERE status='pending' AND created < ?").run(now(), now() - WAKE_TTL);
  return q("SELECT * FROM wakes WHERE mode='desktop' AND status='pending' ORDER BY id").all();
}

// Диспетчер — одна закреплённая сессия. Другая может занять место, как только прежний не на
// связи: живой диспетчер держит long-poll постоянно, так что 90 секунд тишины — значит, его
// нет (например, перезапустили Claude app). Раньше ждали 10 минут, и побудки всё это время висели.
export function claimDispatcher(session, host) {
  if (!session) return 'NO_SESSION: диспетчер должен работать из сессии Claude app';
  if (!H.checkSession(session, host)) return 'SESSION_MISMATCH: сессия не совпадает с сессией приложения';
  // Диспетчер — отдельная сессия: агент со своим топиком им быть не может.
  if (H.sessionThread(session) != null) {
    H.audit('dispatcher-claim', { session, own: H.sessionThread(session), detail: 'агент с топиком пытался стать диспетчером' });
    return 'NOT_DISPATCHER: у этой сессии есть свой топик — диспетчером может быть только отдельная сессия /tg-dispatcher';
  }
  // Выведенная из работы сессия (перезапуск диспетчера с новыми инструкциями) получает отказ
  // и по своему промпту останавливается, не перевзводя ожидание.
  if ((setting('dispatcher_retired', []) || []).includes(session)) return 'NOT_DISPATCHER: эта сессия диспетчера выведена из работы — ответь «ок» и остановись';
  const pinned = setting('dispatcher_session');
  if (pinned && pinned !== session && dispatcherOnline() && dispatcher.session === pinned) {
    H.audit('dispatcher-busy', { session, detail: 'диспетчер уже закреплён за другой сессией' });
    return 'DISPATCHER_BUSY: диспетчер уже работает в другой сессии';
  }
  if (pinned !== session) {
    setSetting('dispatcher_session', session);
    const d = desktopFor(session);
    L.warn(`диспетчер закреплён за сессией «${d?.title || session}»`);
  }
  return null;
}
export function resetDispatcher() { setSetting('dispatcher_session', null); dispatcher.session = null; dispatcher.last = 0; }

// Long-poll диспетчера: отдаёт заявки, как только они появятся.
export function dispatcherWait(session, timeoutSec = 50) {
  dispatcher.last = now();
  dispatcher.session = session || dispatcher.session;
  const d = desktopFor(session);
  if (d) dispatcher.title = d.title;
  // Выданные заявки сразу помечаются взятыми — второй диспетчер / повторный wait их не получит.
  // Кроме побудок диспетчер выполняет и задания «модель / размышление» сессии (session_ops).
  const ready = () => ({ wakes: pendingWakes(), ops: pendingOps() });
  const claim = (r) => {
    for (const w of r.wakes) q("UPDATE wakes SET status='running', dispatched=? WHERE id=? AND status='pending'").run(now(), w.id);
    for (const o of r.ops) q("UPDATE session_ops SET status='running', dispatched=? WHERE id=? AND status='pending'").run(now(), o.id);
    return r;
  };
  const has = (r) => r.wakes.length || r.ops.length;
  const first = ready();
  if (has(first)) return Promise.resolve(claim(first));
  dispatcher.waiting++;
  return new Promise((resolve) => {
    const done = (r) => {
      clearTimeout(t); wakeListeners.delete(fn);
      dispatcher.waiting--; dispatcher.last = now();
      resolve(claim(r));
    };
    const fn = () => { const r = ready(); if (has(r)) done(r); };
    const t = setTimeout(() => done({ wakes: [], ops: [] }), timeoutSec * 1000);
    wakeListeners.add(fn);
  });
}

// --- модель и размышление сессии ------------------------------------------------------
// Менять и узнавать их умеет только сессия Claude app (инструменты приложения), поэтому это
// тоже задание диспетчеру. Последние известные значения — в настройке session_info:<thread>.
q(`CREATE TABLE IF NOT EXISTS session_ops (id INTEGER PRIMARY KEY AUTOINCREMENT, thread INTEGER, local_id TEXT,
  op TEXT, value TEXT, status TEXT, by_whom TEXT, notify INTEGER, created REAL, dispatched REAL, ended REAL, result TEXT)`).run();
try { q('ALTER TABLE session_ops ADD COLUMN edit_msg INTEGER').run(); } catch {} // ответ — правкой этого сообщения (/limits)
export const INFO_PENDING = '🧠 Модель и размышление этого чата сейчас узнаю…';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Id — как в списке моделей приложения (его выдаёт set_session_model на неизвестный id).
export const MODELS = [['claude-opus-5-6', 'Opus 5.6'], ['claude-fable-5-2', 'Fable 5.2'], ['claude-sonnet-5-6', 'Sonnet 5.6'],
  ['claude-haiku-5-5', 'Haiku 5.5'], ['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-5-5', 'Sonnet 5.5']];
// claude-opus-4-8 → «Opus 4.8», если модели нет в кнопках.
export const modelName = (id) => MODELS.find((m) => m[0] === id)?.[1] || CX.modelsCached().find((m) => m.id === id)?.name
  || (/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id || '') || []).slice(1).reduce((a, x, i) => (x == null ? a : i === 0 ? x[0].toUpperCase() + x.slice(1) : a + (i === 1 ? ' ' : '.') + x), '')
  || id || '?';
// «opus» / «sonnet 5.5» / полный id → id модели.
export const resolveModel = (s, thread = null) => {
  const k = String(s || '').toLowerCase().replace(/\s+/g, '');
  if (thread != null && isCodexThread(thread)) { // «6.3-astra» / «astra» (самая новая) / полный id
    const list = CX.modelsCached(), n = String(s || '').toLowerCase().trim().replace(/\s+/g, '-');
    return (list.find((m) => m.id === n) || list.find((m) => m.id === 'gpt-' + n) || list.find((m) => m.id.endsWith('-' + n)))?.id || n;
  }
  return MODELS.find((m) => m[0] === k || m[1].toLowerCase().replace(/\s+/g, '') === k || m[0].split('-')[1] === k)?.[0] || k;
};
export const sessionInfo = (thread) => setting(`session_info:${Number(thread)}`, null);

export function sessionOp(thread, op, value = null, byWhom = '', { notify = true, editMsg = null } = {}) {
  thread = Number(thread);
  const t = H.topic(thread);
  if (!t?.session_id) return { ok: false, error: 'к топику не привязана сессия' };
  if (t.device) return { ok: false, error: `агент на устройстве «${t.device}» — ${op === 'interrupt' ? 'прерывать' : 'менять модель'} его мост не умеет` };
  if (CX.isCodex(t.session_id)) return codexOp(t, op, value, byWhom, notify, editMsg);
  const d = desktopFor(t.session_id);
  if (!d) return { ok: false, error: 'сессия этого топика не найдена в приложении Claude' };
  if (op === 'effort' && !EFFORTS.includes(value)) return { ok: false, error: `такого уровня нет, есть: ${EFFORTS.join(', ')}` };
  const warning = dispatcherOnline() ? null : 'диспетчер сейчас не на связи — выполню, когда он поднимется (до 15 минут)';
  const dup = q("SELECT id FROM session_ops WHERE thread=? AND op=? AND IFNULL(value,'')=IFNULL(?,'') AND status IN ('pending','running')").get(thread, op, value);
  if (dup) return { ok: true, id: dup.id, dup: true, warning };
  const r = q('INSERT INTO session_ops(thread, local_id, op, value, status, by_whom, notify, created, edit_msg) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(thread, d.localId, op, value, 'pending', byWhom || '', notify ? 1 : 0, now(), editMsg);
  const id = Number(r.lastInsertRowid);
  L.info(`session-op #${id} thread=${thread} ${op}${value ? '=' + value : ''} by=${byWhom}`);
  for (const fn of wakeListeners) fn();
  return { ok: true, id, warning };
}

// Codex: диспетчер не нужен, всё делает сам сервис (src/codex.js). Статус 'codex' — чтобы
// задание не забрал диспетчер Claude.
q("UPDATE session_ops SET status='failed', result='сервис перезапущен', ended=? WHERE status='codex'").run(now());
function codexOp(t, op, value, byWhom, notify, editMsg) {
  if (op === 'interrupt') return { ok: false, error: 'прервать ход Codex снаружи нельзя — приложение этого не даёт' };
  // Одна смена за раз: вторая поверх незаконченной затёрла бы её значения.
  const cur = q("SELECT * FROM session_ops WHERE thread=? AND op!='info' AND status='codex'").get(t.thread);
  if (cur && op !== 'info') return cur.op === op && cur.value === value ? { ok: true, id: cur.id, dup: true } : { ok: false, error: 'прошлая смена ещё не закончилась, подожди её' };
  const id = Number(q('INSERT INTO session_ops(thread, local_id, op, value, status, by_whom, notify, created, dispatched, edit_msg) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(t.thread, t.session_id, op, value, 'codex', byWhom || '', notify ? 1 : 0, now(), now(), editMsg).lastInsertRowid);
  L.info(`session-op #${id} thread=${t.thread} ${op}${value ? '=' + value : ''} by=${byWhom} (codex)`);
  CX.codexSession(t, op, value, (result) => opReport(id, result),
    () => H.notice(t.thread, '⏳ Чат открыт в Codex app, снаружи его не переключить — попросил агента сделать это самому. Если он занят, сделает после текущего хода.'));
  return { ok: true, id };
}

// Модели и уровни размышления для кнопок — свои у Claude и у Codex.
const isCodexThread = (thread) => CX.isCodex(H.topic(Number(thread))?.session_id);
export async function choices(thread, info) {
  if (!isCodexThread(thread)) return { models: MODELS, efforts: EFFORTS };
  const list = await CX.codexModels();
  return { models: list.map((m) => [m.id, m.name]), efforts: CX.effortsOf(info?.model) };
}

export function pendingOps() {
  q("UPDATE session_ops SET status='pending' WHERE status='running' AND dispatched < ?").run(now() - 300);
  q("UPDATE session_ops SET status='failed', result='диспетчер не забрал задание за 30 минут', ended=? WHERE status='pending' AND created < ?").run(now(), now() - WAKE_TTL);
  return q("SELECT * FROM session_ops WHERE status='pending' ORDER BY id").all();
}

// Диспетчер отчитался: «ok model=… effort=…» или «error: …».
export function opReport(id, result) {
  const o = q('SELECT * FROM session_ops WHERE id=?').get(id);
  if (!o || !['running', 'pending', 'codex'].includes(o.status)) return false;
  result = String(result || '');
  const ok = /^ok\b/i.test(result);
  q('UPDATE session_ops SET status=?, result=?, ended=? WHERE id=?').run(ok ? 'done' : 'failed', result, now(), id);
  L.info(`session-op #${id} thread=${o.thread}: ${result}`);
  const model = /model=([\w.:-]+)/.exec(result)?.[1], effort = /effort=(\w+)/.exec(result)?.[1];
  if (ok && (model || effort)) setSetting(`session_info:${o.thread}`, { model, effort, at: now() });
  const what = `модель ${modelName(model)}, размышление ${effort || '?'}`;
  if (o.op === 'interrupt') {
    const m = H.msgBySeq(o.value);
    H.notice(o.thread, !ok ? `⚠️ Прервать ход агента не вышло: ${result.replace(/^error:\s*/i, '')}. Срочное он прочитает первым, когда заглянет в тг.`
      : /idle/i.test(result) ? '⚡ Агент не работал — разбудил, читает срочное.' : '⚡ Прервал ход агента — читает срочное, потом продолжит прерванное.', m?.mid);
    return true;
  }
  // /limits: дописываем строку прямо в его сообщение, а не отдельным.
  if (o.edit_msg) {
    const m = q('SELECT text FROM messages WHERE id=?').get(o.edit_msg);
    const line = ok ? `🧠 Этот чат: ${what}` : `⚠️ Модель и размышление узнать не вышло: ${result.replace(/^error:\s*/i, '')}`;
    const text = m && m.text.replace(/🧠 (Этот чат:[^\n]*|Модель и размышление этого чата сейчас узнаю…)/, line);
    if (text && text !== m.text && H.editOutText(o.edit_msg, text)) return true;
  }
  if (o.notify || o.edit_msg) {
    H.notice(o.thread, !ok ? `⚠️ Не получилось ${o.op === 'info' ? 'узнать модель и размышление' : 'поменять'}: ${result.replace(/^error:\s*/i, '')}`
      : o.op === 'info' ? `🧠 Этот чат: ${what}.` : `✅ Готово, со следующего хода агента: ${what}.`);
  }
  return true;
}

export function dispatcherReport(id, result) {
  const w = q('SELECT * FROM wakes WHERE id=?').get(id);
  if (!w || !['running', 'pending'].includes(w.status)) return false;
  // Диспетчер не шлёт дубль, если прежняя побудка ещё ждёт в очереди агента (он занят ходом) —
  // это не ошибка: агент прочитает её, когда закончит ход.
  const dup = /not re-sent|duplicate|still queued|already queued/i.test(result || '');
  if (dup) result = `queued (${result.replace(/^error:\s*/i, '')})`;
  const ok = /^(delivered|queued)/i.test(result || '');
  q('UPDATE wakes SET status=?, dispatched=?, result=?, ended=? WHERE id=?').run(ok ? 'dispatched' : 'failed', now(), result, ok ? null : now(), id);
  L.info(`wake #${id} thread=${w.thread}: ${result}`);
  if (dup) { if (w.trigger !== 'auto') H.notice(w.thread, '⏳ Агент занят ходом — побудка уже ждёт у него в очереди, прочитает, когда закончит.'); }
  else if (ok && /^queued/i.test(result)) H.notice(w.thread, '⏳ Агент занят ходом — побудка встала к нему в очередь, прочитает, когда закончит.');
  else if (ok) H.notice(w.thread, '📨 Разбудил агента в Claude app («тг: проверь топик»).');
  // Неудачу автозапуска в топик не пишем — только в лог и пульт; ручную (/wake, ▶) — пишем.
  else if (w.trigger !== 'auto') H.notice(w.thread, `⚠️ Не удалось разбудить агента: ${result}`);
  H.bus.emit('topic', w.thread);
  return true;
}

// --- побудка агентов других устройств ---------------------------------------------------
// На устройстве живёт сайдкар Antigravity (tg-wake-sidecar.py): он ждёт здесь заявки своего
// устройства и передаёт их в разговор агента (agentapi send-message <разговор> <текст>).
// На устройстве два «будильника»: сайдкар Antigravity (полоса app) и диспетчер Claude (полоса
// claude, сессия Claude app на том устройстве). Каждый берёт только заявки своих агентов.
export const laneOf = (t) => (t?.agent_kind === 'claude' ? 'claude' : 'app');
const deviceWaiters = new Map(); // `${device}:${lane}` -> { waiting, last }
export function deviceWakerOnline(dev, lane = 'app') {
  const w = deviceWaiters.get(`${dev}:${lane}`);
  return !!w && (w.waiting > 0 || now() - w.last < 90);
}
export function devicePrompt(t) {
  const un = H.unread(t.thread).length, ow = H.owed(t.thread).length;
  return `📨 тг: в твоём Telegram-топике «${H.stripStatus(t.name || '') || t.thread}» тебя ждут (${un} непрочитанных, ${ow} без ответа). ` +
    'Продолжи в режиме /tg (скилл tg): tg-status.py и tg-inbox.py, ответь на всё (--answers), продолжай работу. ' +
    'Можешь закончить ход, когда ответил — мост разбудит тебя снова на следующее сообщение.';
}
function deviceRows(dev, lane) {
  q("UPDATE wakes SET status='pending' WHERE mode='device' AND status='running' AND dispatched < ?").run(now() - 300);
  q("UPDATE wakes SET status='failed', result='устройство не забрало заявку за 30 минут', ended=? WHERE mode='device' AND status='pending' AND created < ?").run(now(), now() - WAKE_TTL);
  return q(`SELECT w.id, w.thread, w.local_id AS conv, w.prompt FROM wakes w JOIN topics t ON t.thread=w.thread
            WHERE w.mode='device' AND w.status='pending' AND t.device=?
              AND (CASE WHEN t.agent_kind='claude' THEN 'claude' ELSE 'app' END)=? ORDER BY w.id`).all(dev, lane);
}
export async function deviceWait(dev, chunkSec, lane = 'app') {
  const key = `${dev}:${lane}`;
  const st = deviceWaiters.get(key) || { waiting: 0, last: 0 };
  deviceWaiters.set(key, st);
  st.waiting++; st.last = now();
  try {
    let rows = deviceRows(dev, lane);
    if (!rows.length) {
      await new Promise((resolve) => {
        const fn = () => { clearTimeout(timer); wakeListeners.delete(fn); resolve(); };
        const timer = setTimeout(fn, chunkSec * 1000);
        wakeListeners.add(fn);
      });
      rows = deviceRows(dev, lane);
    }
    for (const w of rows) q("UPDATE wakes SET status='running', dispatched=? WHERE id=?").run(now(), w.id);
    return rows;
  } finally { st.waiting--; st.last = now(); }
}
export function deviceReport(dev, id, result) {
  const w = q(`SELECT w.* FROM wakes w JOIN topics t ON t.thread=w.thread WHERE w.id=? AND w.mode='device' AND t.device=?`).get(Number(id), dev);
  if (!w || !['running', 'pending'].includes(w.status)) return false;
  const ok = /^delivered/i.test(result || '');
  q('UPDATE wakes SET status=?, dispatched=?, result=?, ended=? WHERE id=?').run(ok ? 'dispatched' : 'failed', now(), String(result).slice(0, 500), ok ? null : now(), w.id);
  L.info(`wake #${w.id} thread=${w.thread}: ${result} (устройство ${dev})`);
  if (ok) H.notice(w.thread, `📨 Разбудил агента на устройстве «${dev}».`);
  else if (w.trigger !== 'auto') H.notice(w.thread, `⚠️ Не удалось разбудить агента на «${dev}»: ${String(result).slice(0, 300)}`);
  H.bus.emit('topic', w.thread);
  return true;
}

// --- запуск -------------------------------------------------------------------------
export function activeWake(thread) {
  const w = q("SELECT * FROM wakes WHERE thread=? AND status IN ('pending','running','dispatched') ORDER BY id DESC LIMIT 1").get(thread);
  if (!w) return null;
  if (w.status === 'dispatched') {
    const at = w.dispatched || w.created;
    // «queued» — побудка ждёт в очереди занятого агента: новую не создаём, пока он не ожил
    // (вызвал любой tg-скрипт) или не прошло 30 минут. Иначе — дошло, дальше агент сам.
    if (/^queued/i.test(w.result || '')) {
      const t = H.topic(thread);
      if ((t?.last_agent || 0) > at || now() - at > WAKE_TTL) return null;
    } else if (now() - at > 120) return null;
  }
  if (w.mode === 'codex') return CX.codexRunning(thread) ? w : null;
  if (w.status === 'running' && now() - (w.dispatched || w.created) > 300) return null; // диспетчер взял и пропал
  if (w.status === 'pending' && now() - w.created > WAKE_TTL) {
    q("UPDATE wakes SET status='failed', result='диспетчер не забрал заявку за 30 минут', ended=? WHERE id=?").run(now(), w.id);
    return null;
  }
  return w;
}

// Агент сам всё прочитал — автоматическую побудку, которую ещё не доставили, отменяем.
// Нажатие владельца («Запустить», /wake) не трогаем.
export function dropStaleWakes(thread) {
  if (H.unread(thread).length) return;
  const n = q("UPDATE wakes SET status='failed', result='не понадобилась: агент сам всё прочитал', ended=? WHERE thread=? AND status='pending' AND trigger IN ('relay','auto')").run(now(), Number(thread)).changes;
  if (n) H.bus.emit('topic', Number(thread));
}
export function wakePrompt(t) {
  const un = H.unread(t.thread).length;
  const ow = H.owed(t.thread).length;
  const tpl = setting('wake_prompt', null) ||
    '📨 switchboard: в твоём Telegram-топике «{name}» (thread {thread}) тебя ждут ({unread} непрочитанных, {owed} без ответа), а ты не слушаешь tg-wait. ' +
    'Продолжи в режиме /tg: tg-status.py и tg-inbox.py, ответь на всё (--answers), продолжай работу и перед концом хода снова держи tg-wait.py в фоне.';
  return tpl.replace(/\{name\}/g, t.name || '').replace(/\{thread\}/g, t.thread).replace(/\{unread\}/g, un).replace(/\{owed\}/g, ow);
}

export async function wake(thread, byWhom, { trigger = 'manual', force = false } = {}) {
  thread = Number(thread);
  const t = H.topic(thread);
  if (!t) return { ok: false, error: 'нет такого топика' };
  if (!t.session_id) return { ok: false, error: 'к топику не привязана сессия Claude' };
  if (t.status !== 'open') return { ok: false, error: 'топик закрыт' };
  const act = activeWake(thread);
  if (act && !force) return { ok: false, error: `уже будим (заявка #${act.id}${act.mode === 'desktop' && act.status === 'pending' && !dispatcherOnline() ? ', ждёт диспетчера: он сейчас не на связи, поднимется в течение 15 минут' : ''})`, runId: act.id };
  if (listening(t) && !force) return { ok: false, error: 'агент и так слушает топик' };
  if (t.device) {
    // Агент другого устройства (Antigravity): будит сайдкар на том устройстве через agentapi.
    if (!t.conv_id) return { ok: false, error: `агент на устройстве «${t.device}» не сообщил id своего разговора (tg-topic.py conv) — будить некого` };
    const r = q(`INSERT INTO wakes(thread, session_id, local_id, mode, status, trigger, by_whom, prompt, created)
                 VALUES(?,?,?,?,?,?,?,?,?)`).run(thread, t.session_id, t.conv_id, 'device', 'pending', trigger, byWhom || '', laneOf(t) === 'claude' ? wakePrompt(t) : devicePrompt(t), now());
    const id = Number(r.lastInsertRowid);
    L.info(`wake #${id} thread=${thread} trigger=${trigger} by=${byWhom} (устройство ${t.device})`);
    for (const fn of wakeListeners) fn();
    H.bus.emit('topic', thread);
    if (!deviceWakerOnline(t.device, laneOf(t))) return { ok: true, runId: id, warning: laneOf(t) === 'claude'
      ? `диспетчер Claude на устройстве «${t.device}» сейчас не на связи — разбужу, когда он появится (до 30 минут)`
      : `устройство «${t.device}» сейчас не на связи — разбужу, когда появится (до 30 минут)` };
    return { ok: true, runId: id };
  }

  if (CX.isCodex(t.session_id)) {
    // Codex: диспетчер не нужен — сервис сам продолжает разговор через codex exec resume.
    if (CX.codexRunning(thread)) return { ok: false, error: 'Codex уже работает над этим топиком' };
    const r = q(`INSERT INTO wakes(thread, session_id, local_id, mode, status, trigger, by_whom, prompt, created)
                 VALUES(?,?,?,?,?,?,?,?,?)`).run(thread, t.session_id, null, 'codex', 'running', trigger, byWhom || '', CX.codexPrompt(t), now());
    const id = Number(r.lastInsertRowid);
    L.info(`wake #${id} thread=${thread} trigger=${trigger} by=${byWhom} (codex)`);
    const res = CX.codexWake(t, id);
    if (!res.ok) q("UPDATE wakes SET status='failed', result=?, ended=? WHERE id=?").run('error: ' + res.error, now(), id);
    H.bus.emit('topic', thread);
    return res.ok ? { ok: true, runId: id, codex: true } : res;
  }
  const d = desktopFor(t.session_id);
  if (!d) return { ok: false, error: 'сессия этого топика не найдена в приложении Claude' };
  if (d.archived) return { ok: false, error: 'сессия в архиве приложения — разархивируй её' };
  if (d.superseded || sessionLost(t.session_id)) return { ok: false, error: `в окне «${d.title || d.localId}» Claude app начат новый разговор — прежний, к которому привязан топик, потерян, будить некого` };

  const prompt = wakePrompt(t);
  const r = q(`INSERT INTO wakes(thread, session_id, local_id, mode, status, trigger, by_whom, prompt, created)
               VALUES(?,?,?,?,?,?,?,?,?)`).run(thread, t.session_id, d.localId, 'desktop', 'pending', trigger, byWhom || '', prompt, now());
  const id = Number(r.lastInsertRowid);
  L.info(`wake #${id} thread=${thread} trigger=${trigger} by=${byWhom}`);
  for (const fn of wakeListeners) fn();
  H.bus.emit('topic', thread);
  if (!dispatcherOnline()) return { ok: true, runId: id, warning: 'диспетчер сейчас не на связи — он поднимается сам в течение 15 минут, заявка его дождётся' };
  return { ok: true, runId: id };
}

export function cancelWake(id) {
  q("UPDATE wakes SET status='failed', result='отменено', ended=? WHERE id=? AND status='pending'").run(now(), id);
  return true;
}

// --- автозапуск ------------------------------------------------------------------------
const autoTimers = new Map();
export function maybeAutoWake(thread) {
  const t = H.topic(thread);
  if (!t || t.status !== 'open' || !t.session_id) return;
  const enabled = autoWakeEnabled(t);
  if (!enabled || autoTimers.has(thread)) return;
  const delay = Math.max(20, Number(setting('auto_wake_delay', 90))) * 1000;
  autoTimers.set(thread, setTimeout(async () => {
    autoTimers.delete(thread);
    const tt = H.topic(thread);
    if (!tt || listening(tt) || activeWake(thread) || autoWakeRedundant(tt)) return;
    if (!H.unread(thread).length) return;
    const last = q("SELECT created FROM wakes WHERE thread=? AND trigger='auto' ORDER BY id DESC LIMIT 1").get(thread);
    if (last && now() - last.created < 300) return; // не чаще раза в 5 минут
    await wake(thread, 'автозапуск', { trigger: 'auto' });
  }, delay));
}

// Подметание раз в минуту: непрочитанное у спящего агента будим, как только есть кому —
// в том числе сообщения, написанные пока Claude app был закрыт (тогда заявки протухали).
function autoWakeEnabled(t) {
  if (t.device && (!t.conv_id || !deviceWakerOnline(t.device, laneOf(t)))) return false;
  return t.auto_wake === 1 || (t.auto_wake !== -1 && setting('auto_wake_all', false));
}

// Не будить зря: агент сейчас работает (сам дочитает топик в конце хода), или прошлая побудка
// уже лежит у него в очереди, а он с тех пор ни разу не обращался к сервису.
function autoWakeRedundant(t) {
  if (t.last_agent && now() - t.last_agent < 120) return true;
  const since = t.last_agent || 0;
  // Побудка уже доставлена или стоит в очереди сессии, а агент с тех пор не появлялся: она и
  // так дойдёт (её текст — «проверь топик», он покрывает и новые сообщения). Повтор — петля.
  if (q("SELECT 1 FROM wakes WHERE thread=? AND status='dispatched' AND dispatched > ? LIMIT 1").get(t.thread, since)) return true;
  const last = q("SELECT status, dispatched, created, ended FROM wakes WHERE thread=? ORDER BY id DESC LIMIT 1").get(t.thread);
  if (!last) return false;
  const at = last.dispatched || last.ended || last.created;
  return since < at && now() - at < (last.status === 'failed' ? 3600 : 1800);
}
setInterval(async () => {
  const rows = q(`SELECT t.* FROM topics t WHERE t.status='open' AND t.session_id IS NOT NULL AND EXISTS (
                    SELECT 1 FROM messages m WHERE m.thread=t.thread AND m.dir='in' AND m.read IS NULL AND m.answered IS NULL
                    AND m.withdrawn IS NULL AND m.delivered < ? AND m.delivered > ?)`)
    // только свежее: давно заброшенные топики (сообщения старше N часов) сами не будим
    .all(now() - 20, now() - Number(setting('auto_wake_max_age_h', 6)) * 3600);
  for (const t of rows) {
    if (!t.device && !dispatcherOnline()) continue;
    if (!autoWakeEnabled(t) || listening(t) || activeWake(t.thread) || autoWakeRedundant(t)) continue;
    const last = q("SELECT created FROM wakes WHERE thread=? AND trigger='auto' ORDER BY id DESC LIMIT 1").get(t.thread);
    if (last && now() - last.created < 300) continue;
    await wake(t.thread, 'автозапуск', { trigger: 'auto' });
  }
}, 60000).unref();

H.bus.on('inbound', (thread) => {
  const t = H.topic(thread);
  if (t && !listening(t)) maybeAutoWake(thread);
});
