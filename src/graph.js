// Кто с кем общается — данные для графа в пульте.
// Линия — пара чатов; вес — сколько сообщений реально дошло: запросы tg-ask и посты в конфах и
// общем канале, которыми один агент разбудил другого. Отклонённое и неотправленное не считается.
import { q, now } from './db.js';
import * as H from './hub.js';
import * as RL from './relay.js';
import * as G from './groups.js';
import * as CF from './conf.js';

const name = (t) => H.stripStatus(H.topic(t)?.name || `чат ${t}`);
const parse = (s) => { try { return JSON.parse(s || '[]'); } catch { return []; } };

export function graph(days) {
  const since = days > 0 ? now() - days * 86400 : 0;
  const links = new Map(), nodes = new Map();
  const add = (from, to, ts) => {
    if (from === to) return;
    const a = Math.min(from, to), b = Math.max(from, to), key = `${a}:${b}`;
    const l = links.get(key) || { a, b, ab: 0, ba: 0, last: 0 };
    if (from === a) l.ab++; else l.ba++;
    l.last = Math.max(l.last, ts);
    links.set(key, l);
    for (const t of [from, to]) nodes.set(t, (nodes.get(t) || 0) + 1);
  };
  for (const r of q('SELECT from_thread f, to_thread t, created FROM relays WHERE in_seq IS NOT NULL AND created > ?').all(since)) add(r.f, r.t, r.created);
  for (const m of q('SELECT thread, woke, ts FROM conf_messages WHERE thread IS NOT NULL AND woke IS NOT NULL AND ts > ?').all(since)) for (const t of parse(m.woke)) add(m.thread, t, m.ts);
  const groups = G.list();
  const node = (thread, count) => ({ thread, name: name(thread), count, alive: RL.agentAlive(H.topic(thread)), trust: !!G.trust(thread),
    groups: groups.filter((g) => g.members.includes(thread)).map((g) => g.id) });
  return { nodes: [...nodes].map(([t, c]) => node(t, c)), links: [...links.values()].map((l) => ({ ...l, n: l.ab + l.ba })).sort((x, y) => y.n - x.n || y.last - x.last),
    silent: RL.chats(0).filter((c) => !nodes.has(c.thread)).map((c) => ({ thread: c.thread, name: c.name })),
    groups: groups.map((g) => ({ id: g.id, name: g.name })), paused: G.paused() };
}

const pairRule = (from, to) => RL.rules().find((r) => r.from === from && r.to === to)?.action || null;
export function pair(a, b) {
  const dir = (from, to) => { const p = RL.policy(from, to); return { from, to, fromName: name(from), toName: name(to), action: p.action, how: p.how || null, paused: !!p.paused, rule: pairRule(from, to) }; };
  const items = q('SELECT * FROM relays WHERE (from_thread=? AND to_thread=?) OR (from_thread=? AND to_thread=?) ORDER BY id DESC LIMIT 40').all(a, b, b, a)
    .map((r) => ({ id: r.id, from: r.from_thread, text: r.text, answer: r.answer, status: RL.STATUS_RU[r.status] || r.status, done: r.status === 'answered', ts: r.created }));
  for (const m of q('SELECT * FROM conf_messages WHERE thread IN (?,?) AND woke IS NOT NULL ORDER BY id DESC LIMIT 200').all(a, b)) {
    const c = CF.get(m.conf_id);
    if (c && parse(m.woke).includes(m.thread === a ? b : a)) items.push({ from: m.thread, text: m.text, conf: c.kind === 'channel' ? 'общий канал' : `конфа «${c.title}»`, ts: m.ts });
  }
  return { a, b, dirs: [dir(a, b), dir(b, a)], items: items.sort((x, y) => y.ts - x.ts).slice(0, 40) };
}

// Правило для пары из графа: ставим первым — иначе его перекрыло бы более общее.
export function setPairRule(from, to, action) {
  if (!H.topic(from) || !H.topic(to)) return { error: 'нет такого чата' };
  if (action && !['allow', 'ask', 'deny'].includes(action)) return { error: 'неизвестное правило' };
  const rest = RL.rules().filter((r) => !(r.from === from && r.to === to));
  RL.saveRules(action ? [{ from, to, action }, ...rest] : rest);
  H.bus.emit('relay', 0);
  return { ok: true };
}
