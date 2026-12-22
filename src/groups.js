// Группы чатов, доверие агенту и общая пауза — кто кому может писать без карточек владельца.
//
//   Группа   — агенты внутри неё пишут друг другу свободно, наружу всё идёт через владельца.
//   Доверие  — агент пишет кому угодно без карточек: на час, на сутки или пока не отменят.
//   Пауза    — перекрывает всё (группы, доверие, диалоги, «всегда»): каждый запрос ждёт владельца.
//
// Решение по конкретному запросу принимает policy() в relay.js. Здесь — хранение и меню /groups.
import { db, q, now, setting, setSetting } from './db.js';
import * as H from './hub.js';
import * as RL from './relay.js';
import { htmlEscape } from './format.js';
import * as L from './log.js';

db.exec(`
CREATE TABLE IF NOT EXISTS agent_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, created REAL);
CREATE TABLE IF NOT EXISTS agent_group_members (group_id INTEGER, thread INTEGER, PRIMARY KEY (group_id, thread));
CREATE TABLE IF NOT EXISTS agent_trusts (thread INTEGER PRIMARY KEY, until REAL, by_whom TEXT, created REAL);
`);

const topicName = (thread) => H.stripStatus(H.topic(thread)?.name || `топик ${thread}`);
const short = (s, n = 34) => { const a = [...String(s)]; return a.length > n ? a.slice(0, n - 1).join('') + '…' : a.join(''); };
const cleanName = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 40);

// --- группы -------------------------------------------------------------------------------
const members = (id) => q('SELECT thread FROM agent_group_members WHERE group_id=? ORDER BY thread').all(id).map((r) => r.thread);
export function get(id) {
  const g = q('SELECT * FROM agent_groups WHERE id=?').get(Number(id));
  return g ? { id: g.id, name: g.name, members: members(g.id) } : null;
}
export function list() {
  return q('SELECT * FROM agent_groups ORDER BY id').all().map((g) => ({ id: g.id, name: g.name, members: members(g.id) }));
}
export function common(a, b) {
  return q(`SELECT g.id, g.name FROM agent_groups g JOIN agent_group_members x ON x.group_id=g.id AND x.thread=?
            JOIN agent_group_members y ON y.group_id=g.id AND y.thread=? ORDER BY g.id LIMIT 1`).get(Number(a), Number(b)) || null;
}
function freeName() {
  const used = new Set(list().map((g) => g.name));
  let n = 1;
  while (used.has(`Группа ${n}`)) n++;
  return `Группа ${n}`;
}
export function create(name, threads = [], by = '') {
  const title = cleanName(name) || freeName();
  if (list().some((g) => g.name.toLowerCase() === title.toLowerCase())) return { error: `группа «${title}» уже есть` };
  const id = Number(q('INSERT INTO agent_groups(name, created) VALUES(?,?)').run(title, now()).lastInsertRowid);
  for (const t of threads) addMember(id, t);
  changed(`группа «${title}» создана (${threads.length} чатов), ${by}`);
  return { group: get(id) };
}
export function addMember(id, thread) {
  if (!get(id) || !H.topic(Number(thread))) return { error: 'нет такой группы или чата' };
  q('INSERT OR IGNORE INTO agent_group_members(group_id, thread) VALUES(?,?)').run(Number(id), Number(thread));
  return { ok: true };
}
export function setMember(id, thread, on, by = '') {
  const g = get(id);
  if (!g) return { error: 'группы уже нет' };
  if (on) { const r = addMember(id, thread); if (r.error) return r; }
  else q('DELETE FROM agent_group_members WHERE group_id=? AND thread=?').run(g.id, Number(thread));
  changed(`группа «${g.name}»: ${on ? 'добавлен' : 'убран'} чат ${thread}, ${by}`);
  return { ok: true };
}
export function rename(id, name) {
  const title = cleanName(name);
  if (!title) return { error: 'пустое название' };
  if (!get(id)) return { error: 'группы уже нет' };
  if (list().some((g) => g.id !== Number(id) && g.name.toLowerCase() === title.toLowerCase())) return { error: `группа «${title}» уже есть` };
  q('UPDATE agent_groups SET name=? WHERE id=?').run(title, Number(id));
  changed(`группа ${id} теперь «${title}»`);
  return { ok: true };
}
export function remove(id, by = '') {
  const g = get(id);
  if (!g) return { error: 'группы уже нет' };
  q('DELETE FROM agent_group_members WHERE group_id=?').run(g.id);
  q('DELETE FROM agent_groups WHERE id=?').run(g.id);
  changed(`группа «${g.name}» удалена, ${by}`);
  return { ok: true };
}
function changed(what) { L.info(what); H.bus.emit('relay', 0); }

// --- доверие --------------------------------------------------------------------------------
export const TRUST = { t1h: { label: 'на час', secs: 3600 }, t1d: { label: 'на сутки', secs: 86400 }, tinf: { label: 'пока не отменишь', secs: null } };
export function trust(thread) {
  const t = q('SELECT * FROM agent_trusts WHERE thread=?').get(Number(thread));
  if (!t) return null;
  if (t.until && t.until < now()) { q('DELETE FROM agent_trusts WHERE thread=?').run(t.thread); return null; }
  return t;
}
export function trusts() {
  return q('SELECT thread FROM agent_trusts').all().map((r) => trust(r.thread)).filter(Boolean).map((t) => ({ ...t, name: topicName(t.thread) }));
}
export function setTrust(thread, kind, by = '') {
  const k = TRUST[kind];
  if (!k) return { error: 'неизвестный срок' };
  q('INSERT OR REPLACE INTO agent_trusts(thread, until, by_whom, created) VALUES(?,?,?,?)').run(Number(thread), k.secs ? now() + k.secs : null, by, now());
  changed(`доверие чату ${thread} ${k.label}, ${by}`);
  return { ok: true };
}
export function dropTrust(thread, by = '') {
  q('DELETE FROM agent_trusts WHERE thread=?').run(Number(thread));
  changed(`доверие чату ${thread} снято, ${by}`);
  return { ok: true };
}

// --- пауза -----------------------------------------------------------------------------------
export const paused = () => !!setting('relay_paused', false);
export function setPaused(on, by = '') { setSetting('relay_paused', !!on); changed(`${on ? 'пауза запросов включена' : 'пауза запросов снята'}, ${by}`); return { ok: true }; }

// Всё для пульта: живые чаты — кого можно отметить в группе или кому доверять.
export const state = () => ({ groups: list(), trusts: trusts(), paused: paused(), chats: RL.chats(0).map((c) => ({ thread: c.thread, name: c.name })) });

const when = (ts) => (ts ? 'до ' + new Date(ts * 1000).toLocaleString('ru', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' МСК' : 'пока не отменишь');

// --- меню /groups ------------------------------------------------------------------------------
// Одно сообщение, которое кнопки перерисовывают на месте. callback: grp:<действие>[:<id>[:<чат>]]
export function mainView() {
  const gs = list(), ts = trusts(), p = paused();
  const lines = ['👥 <b>Кто кому пишет без карточек</b>'];
  if (p) lines.push('\n⏸ <b>Пауза:</b> группы, доверие, диалоги и «всегда» не действуют, каждый запрос ждёт тебя.');
  lines.push(gs.length ? '\n<b>Группы</b> (внутри пишут свободно):' : '\nГрупп пока нет. Внутри группы агенты пишут друг другу свободно, наружу — через тебя.');
  for (const g of gs) lines.push(`• <b>${htmlEscape(g.name)}</b> — ${g.members.length ? g.members.map((t) => htmlEscape(short(topicName(t), 40))).join('; ') : 'пусто'}`);
  if (ts.length) { lines.push('\n<b>Доверие</b> (пишут кому угодно):'); for (const t of ts) lines.push(`• ${htmlEscape(short(t.name, 40))} — ${when(t.until)}`); }
  const kb = gs.map((g) => [{ text: `✏️ ${short(g.name)} (${g.members.length})`, callback_data: `grp:open:${g.id}` }]);
  kb.push([{ text: '➕ Новая группа', callback_data: 'grp:new' }]);
  for (const t of ts) kb.push([{ text: `🔒 Не доверять: ${short(t.name, 28)}`, callback_data: `grp:untrust:${t.thread}` }]);
  kb.push([p ? { text: '▶️ Снять паузу', callback_data: 'grp:resume' } : { text: '⏸ Пауза: все запросы через меня', callback_data: 'grp:pause' }]);
  return { text: lines.join('\n'), kb };
}
export function groupView(id) {
  const g = get(id);
  if (!g) return mainView();
  // Живые чаты плюс те, кто уже в группе (агент мог замолчать — убрать его всё равно можно).
  const ids = [...new Set([...g.members, ...RL.chats(0).map((c) => c.thread)])].slice(0, 40);
  const kb = ids.map((t) => { const on = g.members.includes(t); return [{ text: `${on ? '✅' : '▫️'} ${short(topicName(t), 40)}`, callback_data: `grp:${on ? 'rm' : 'add'}:${g.id}:${t}` }]; });
  kb.push([{ text: '🗑 Удалить группу', callback_data: `grp:del:${g.id}` }, { text: '‹ Назад', callback_data: 'grp:main' }]);
  return { text: `👥 <b>Группа «${htmlEscape(g.name)}»</b>\nОтметь чаты. Каждый отмеченный сможет писать каждому без карточек.\n<i>Переименовать: /groups ${g.id} Новое имя</i>`, kb };
}

// Команда /groups: без текста — меню; «/groups Инфра» — новая группа; «/groups 2 Инфра» — переименовать.
export function command(thread, arg, by, replyMid) {
  arg = String(arg || '').trim();
  const say = (t) => H.notice(thread, t, replyMid);
  let view = null;
  if (arg) {
    const m = /^(\d+)\s+(.+)$/.exec(arg);
    if (m && get(m[1])) {
      const r = rename(m[1], m[2]);
      if (r.error) return say(`⚠️ ${r.error}`);
      view = groupView(m[1]);
    } else {
      const r = create(arg, [], by);
      if (r.error) return say(`⚠️ ${r.error}`);
      view = groupView(r.group.id);
    }
  }
  return view || mainView();
}

// Нажатие в меню → { view, toast }.
export function press(data, by) {
  const [, act, id, thread] = data.split(':');
  const done = (r, view, toast) => (r.error ? { toast: `⚠️ ${r.error}`, view: mainView() } : { view, toast });
  if (act === 'main') return { view: mainView() };
  if (act === 'open') return { view: groupView(id) };
  if (act === 'new') { const r = create('', [], by); return done(r, r.group && groupView(r.group.id), 'Создал, отметь чаты'); }
  if (act === 'add' || act === 'rm') { const r = setMember(id, thread, act === 'add', by); return done(r, groupView(id), act === 'add' ? 'Добавил' : 'Убрал'); }
  if (act === 'del') {
    const g = get(id);
    if (!g) return { view: mainView(), toast: 'группы уже нет' };
    return { view: { text: `Удалить группу <b>«${htmlEscape(g.name)}»</b>? Её чаты снова будут писать друг другу через тебя.`,
      kb: [[{ text: '🗑 Да, удалить', callback_data: `grp:delok:${g.id}` }, { text: '‹ Нет', callback_data: `grp:open:${g.id}` }]] } };
  }
  if (act === 'delok') { const r = remove(id, by); return done(r, mainView(), 'Удалил'); }
  if (act === 'untrust') { dropTrust(id, by); return { view: mainView(), toast: 'Снова через тебя' }; }
  if (act === 'pause' || act === 'resume') { setPaused(act === 'pause', by); return { view: mainView(), toast: act === 'pause' ? '⏸ Все запросы ждут тебя' : '▶️ Пауза снята' }; }
  return { toast: 'неизвестная кнопка' };
}
