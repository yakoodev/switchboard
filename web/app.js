// Switchboard — веб/Mini App. Без сборки: один модуль, хэш-роутинг, живые обновления по SSE.
// SDK Telegram подключаем только внутри Mini App (Telegram кладёт tgWebApp… в адрес) —
// в обычном браузере недоступный telegram.org не держит страницу белой.
import { mountVideo, makeRotatable } from './player.js';

let TGW = null;
let inTelegram = false;
function loadTelegramSdk() {
  if (!/tgWebApp/.test(location.hash + location.search)) return Promise.resolve();
  return new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = 'https://telegram.org/js/telegram-web-app.js?59';
    s.onload = s.onerror = () => resolve();
    document.head.appendChild(s);
    setTimeout(resolve, 8000);
  });
}
const $app = document.getElementById('app');
const S = {
  token: null, me: null, topics: new Map(), dispatcher: null, filter: load('filter', 'all'), query: '',
  msgs: new Map(), hasMore: new Map(), partial: new Set(), replyTo: null, relays: [], adminTab: load('adminTab', 'overview'), es: null, esTimer: null,
};

// --- утилиты ---------------------------------------------------------------------------
function load(k, d) { try { return localStorage.getItem('sb.' + k) ?? d; } catch { return d; } }
function save(k, v) { try { localStorage.setItem('sb.' + k, v); } catch {} }
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const h = (strings, ...vals) => strings.reduce((a, s, i) => a + s + (i < vals.length ? (vals[i]?.__html ?? esc(vals[i])) : ''), '');
const raw = (s) => ({ __html: s });
const svg = {
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>',
  dots: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>',
  send: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3.4 20.4l17.45-7.48a1 1 0 000-1.84L3.4 3.6a1 1 0 00-1.39 1.2L4.3 12l-2.29 7.2a1 1 0 001.39 1.2z"/></svg>',
  clip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>',
  file: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/></svg>',
  x: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 4v6h-6M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>',
  graph: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="6" r="2.5"/><circle cx="19" cy="8" r="2.5"/><circle cx="11" cy="19" r="2.5"/><path d="M7.4 6.4l9.1 1.2M6 8.3l4 8.4M17.5 10l-5 7"/></svg>',
  gallery: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>',
};

function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2600);
}
function haptic(kind = 'light') { try { TGW?.HapticFeedback?.impactOccurred(kind); } catch {} }

function ago(ts) {
  if (!ts) return '';
  const d = Date.now() / 1000 - ts;
  if (d < 60) return 'сейчас';
  if (d < 3600) return `${Math.floor(d / 60)} мин`;
  const dt = new Date(ts * 1000);
  if (d < 86400 && dt.getDate() === new Date().getDate()) return dt.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
  return dt.toLocaleDateString('ru', { day: 'numeric', month: 'short' });
}
const hhmm = (ts) => new Date(ts * 1000).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
const dayLabel = (ts) => {
  const d = new Date(ts * 1000), n = new Date();
  if (d.toDateString() === n.toDateString()) return 'Сегодня';
  if (d.toDateString() === new Date(Date.now() - 864e5).toDateString()) return 'Вчера';
  return d.toLocaleDateString('ru', { day: 'numeric', month: 'long' });
};

// --- API -------------------------------------------------------------------------------
async function api(path, opts = {}) {
  const r = await fetch(path, {
    method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'),
    headers: { Authorization: `Bearer ${S.token}`, ...(opts.raw ? {} : { 'Content-Type': 'application/json' }) },
    body: opts.raw ? opts.body : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/api/auth/password') {
    if (inTelegram && !opts.retried && await telegramLogin()) return api(path, { ...opts, retried: true });
    logout(true);
    throw new Error('нужно войти');
  }
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
async function telegramLogin() {
  try {
    const r = await fetch('/api/auth/telegram', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: TGW.initData }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    S.token = j.token;
    sessionStorage.setItem('sb.token', S.token);
    return true;
  } catch (e) { S.loginError = e.message; return false; }
}

// В Telegram модальные confirm() ненадёжны — свой диалог Mini App.
function ask(text) {
  if (inTelegram && TGW.showConfirm && TGW.isVersionAtLeast?.('6.2')) return new Promise((resolve) => TGW.showConfirm(text, resolve));
  return Promise.resolve(confirm(text));
}
function openExternal(url) {
  const abs = new URL(url, location.href).href;
  if (inTelegram && TGW.openLink) TGW.openLink(abs); else window.open(abs, '_blank', 'noopener');
}

// --- вход ------------------------------------------------------------------------------
async function boot() {
  if (!TGW) {
    await loadTelegramSdk();
    TGW = window.Telegram?.WebApp || null;
    inTelegram = !!(TGW && TGW.initData);
    if (TGW) {
      TGW.ready();
      TGW.expand();
      // Свайп вниз по ленте не должен сворачивать Mini App.
      try { if (TGW.isVersionAtLeast?.('7.7')) TGW.disableVerticalSwipes(); } catch {}
      applyTelegramTheme();
      TGW.onEvent?.('themeChanged', applyTelegramTheme);
      TGW.BackButton?.onClick(() => { location.hash = '#/'; });
    }
  }
  S.token = sessionStorage.getItem('sb.token') || load('token', null);
  if (inTelegram && !S.token && !(await telegramLogin())) return renderLogin(`Mini App: ${S.loginError}`);
  if (!S.token) return renderLogin();
  try {
    S.me = await api('/api/me');
    S.usage = S.me.usage;
  } catch { return; }
  connect();
  await refreshTopics();
  // Mini App, открытый по ссылке ?startapp=t<thread>, сразу ведёт в нужный топик.
  const sp = TGW?.initDataUnsafe?.start_param;
  const spm = sp && sp.match(/^t(-?\d+)(?:_m(\d+))?$/);
  // Telegram кладёт свои параметры запуска в #tgWebAppData=… — это не наш маршрут.
  if (spm && !location.hash.startsWith('#/') && sessionStorage.getItem('sb.sp') !== sp) {
    sessionStorage.setItem('sb.sp', sp);
    if (spm[2]) S.autoOpen = +spm[2];
    history.replaceState(null, '', `#/t/${spm[1]}${spm[2] ? `/m/${spm[2]}` : ''}`);
  }
  route();
}

function applyTelegramTheme() {
  const p = TGW?.themeParams;
  if (!p || !p.bg_color) return;
  const r = document.documentElement.style;
  const set = (k, v) => v && r.setProperty(k, v);
  set('--bg', p.bg_color); set('--surface', p.secondary_bg_color || p.section_bg_color); set('--surface-2', p.section_bg_color || p.secondary_bg_color);
  set('--text', p.text_color); set('--muted', p.hint_color); set('--accent', p.button_color); set('--accent-text', p.button_text_color);
  set('--line', p.section_separator_color || 'color-mix(in srgb, ' + p.hint_color + ' 25%, transparent)');
  set('--mine', 'color-mix(in srgb, ' + p.button_color + ' 30%, ' + p.bg_color + ')');
  set('--mine-text', p.text_color);
  document.documentElement.dataset.theme = TGW.colorScheme;
  try { TGW.setHeaderColor(p.bg_color); TGW.setBackgroundColor(p.bg_color); } catch {}
}

function renderLogin(err) {
  $app.innerHTML = h`<form class="login" id="login">
    <h1>Switchboard</h1>
    <p>Пульт агентов Claude. Пароль — в <span class="mono">~/.claude/tg/admin-password.txt</span> на машине с сервисом, или открой пульт как Mini App из группы.</p>
    <label class="field"><span>Пароль</span><input type="password" name="pw" autocomplete="current-password" required autofocus></label>
    ${raw(err ? `<p class="err">${esc(err)}</p>` : '')}
    <button class="btn primary" type="submit">Войти</button>
  </form>`;
  document.getElementById('login').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await fetch('/api/auth/password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: e.target.pw.value }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      S.token = j.token;
      save('token', S.token);
      boot();
    } catch (er) { renderLogin(er.message); }
  };
}

function logout(silent) {
  if (!silent && S.token) fetch('/api/auth/logout', { headers: { Authorization: `Bearer ${S.token}` } }).catch(() => {});
  S.token = null;
  try { localStorage.removeItem('sb.token'); sessionStorage.removeItem('sb.token'); } catch {}
  S.es?.close();
  clearTimeout(S.esTimer);
  renderLogin(inTelegram && S.loginError ? `Mini App: ${S.loginError}` : undefined);
}

// --- живые обновления -------------------------------------------------------------------
function connect() {
  S.es?.close();
  clearTimeout(S.esTimer);
  if (!S.token) return;
  const es = new EventSource(`/api/events?t=${S.token}`);
  S.es = es;
  es.addEventListener('message', (e) => onMessage(JSON.parse(e.data)));
  es.addEventListener('topic', (e) => onTopic(JSON.parse(e.data)));
  es.addEventListener('usage', (e) => { S.usage = JSON.parse(e.data); renderUsage(); });
  es.addEventListener('relays', (e) => {
    S.relays = JSON.parse(e.data).pending;
    if (S.relays.length) haptic('medium');
    renderRelayBanner();
    if (document.getElementById('relay-sheet')) relaySheet();
  });
  es.addEventListener('log', (e) => { if (curRoute().name === 'admin' && S.adminTab === 'logs') appendLog(JSON.parse(e.data)); });
  es.onerror = () => {
    S.wasDown = true;
    if (es.readyState === 2) S.esTimer = setTimeout(async () => {
      // Закрыто сервером: проверим, жив ли токен (401 → вход заново), потом переподключимся.
      try { await api('/api/me'); connect(); } catch {}
    }, 4000);
  };
  es.onopen = () => { if (S.wasDown) { S.wasDown = false; resync(); } };
}

function onTopic(t) {
  S.topics.set(t.thread, t);
  const r = curRoute();
  if (r.name === 'list') renderListBody();
  else if (r.name === 'chat' && r.thread === t.thread) renderChatChrome();
}

// Свежие сообщения после разрыва связи: данные обновляем, экран не перестраиваем.
async function resync() {
  try { await refreshTopics(); } catch { return; }
  const r = curRoute();
  for (const th of [...S.msgs.keys()]) if (!(r.name === 'chat' && r.thread === th)) { S.msgs.delete(th); S.partial.delete(th); }
  if (r.name === 'list') { renderListBody(); renderRelayBanner(); }
  if (r.name === 'chat') {
    renderChatChrome();
    if (!S.partial.has(r.thread)) {
      const j = await api(`/api/topics/${r.thread}/messages?limit=60`).catch(() => null);
      if (j) for (const m of j.messages) onMessage(m);
    }
  }
}

function onMessage(m) {
  const list = S.msgs.get(m.thread);
  if (!list) return;
  const i = list.findIndex((x) => x.id === m.id);
  const r = curRoute();
  const here = r.name === 'chat' && r.thread === m.thread;
  if (i >= 0) {
    list[i] = m;
    const el = here && document.querySelector(`[data-mid="${m.id}"]`);
    if (el) el.outerHTML = msgHtml(m);
    return;
  }
  // Обновление сообщения старше загруженного окна — не наше дело (его просто нет на экране).
  if (list.length && m.id < list[0].id) return;
  if (S.partial.has(m.thread)) return; // открыто окно вокруг старого сообщения — новое подтянется при возврате к ленте
  let at = list.length;
  while (at > 0 && list[at - 1].id > m.id) at--;
  list.splice(at, 0, m);
  if (!here) return;
  const feed = document.getElementById('feed');
  const nearBottom = feed && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 160;
  if (at === list.length - 1 && feed) {
    // Новое — дописываем в конец, остальную ленту (и играющее видео) не трогаем.
    feed.querySelector('.empty')?.remove();
    const prev = list[at - 1];
    const day = dayLabel(m.ts);
    if (!prev || dayLabel(prev.ts) !== day) feed.insertAdjacentHTML('beforeend', `<div class="day">${day}</div>`);
    feed.insertAdjacentHTML('beforeend', msgHtml(m));
    if (nearBottom || m.dir === 'in') stickBottom(feed);
  } else renderFeed(nearBottom);
}

// Внизу и остаёмся, даже когда картинки догрузятся и вытянут ленту.
function stickBottom(feed) {
  feed.scrollTop = feed.scrollHeight;
  feed.querySelectorAll('img.media').forEach((img) => { if (!img.complete) img.addEventListener('load', () => { feed.scrollTop = feed.scrollHeight; }, { once: true }); });
}

async function refreshTopics() {
  const j = await api(`/api/topics?all=1`);
  S.topics = new Map(j.topics.map((t) => [t.thread, t]));
  S.dispatcher = j.dispatcher;
  S.relays = (await api('/api/relays?status=pending')).relays;
}

// --- роутинг ---------------------------------------------------------------------------
function curRoute() {
  const hsh = location.hash.replace(/^#/, '');
  let m;
  if ((m = hsh.match(/^\/t\/(-?\d+)(?:\/m\/(\d+))?/))) return { name: 'chat', thread: +m[1], focus: m[2] ? +m[2] : null };
  if (hsh.startsWith('/admin')) return { name: 'admin' };
  if (hsh.startsWith('/graph')) return { name: 'graph' };
  return { name: 'list' };
}
window.addEventListener('hashchange', route);
function route() {
  if (!S.token) return;
  const r = curRoute();
  closeSheet();
  if (TGW?.BackButton) {
    if (r.name === 'list') TGW.BackButton.hide(); else TGW.BackButton.show();
  }
  if (r.name === 'chat') return renderChat(r.thread, r.focus);
  if (r.name === 'admin') return renderAdmin();
  if (r.name === 'graph') return renderGraph();
  renderList();
}

// --- список топиков ----------------------------------------------------------------------
const FILTERS = [['all', 'Активные'], ['attention', 'Ждут меня'], ['idle', 'Не слушают'], ['closed', 'Закрытые']];

function renderList() {
  document.title = 'Switchboard';
  $app.innerHTML = h`<header class="bar">
      <h1>Пульт агентов<span class="sub" id="disp"></span></h1>
      <button class="icon-btn" id="reload" aria-label="Обновить">${raw(svg.refresh)}</button>
      <a class="icon-btn" href="#/graph" aria-label="Кто с кем общается">${raw(svg.graph)}</a>
      <a class="icon-btn" href="#/admin" aria-label="Админка">${raw(svg.gear)}</a>
    </header>
    <div class="filters" role="toolbar">${raw(FILTERS.map(([k, l]) => `<button class="chip" data-f="${k}" aria-pressed="${S.filter === k}">${l}</button>`).join(''))}</div>
    <div id="usage" class="usage"></div>
    <div id="relay-banner"></div>
    <div class="search"><input type="search" id="q" placeholder="Поиск по названию или проекту" value="${S.query}"></div>
    <div class="list" id="list"></div>`;
  $app.querySelectorAll('.chip').forEach((b) => b.onclick = () => { S.filter = b.dataset.f; save('filter', S.filter); renderList(); });
  document.getElementById('q').oninput = (e) => { S.query = e.target.value; renderListBody(); };
  document.getElementById('reload').onclick = async () => { await refreshTopics(); renderListBody(); renderRelayBanner(); toast('Обновлено'); };
  renderListBody();
  renderRelayBanner();
  renderUsage();
}

// Лимиты Claude: одна строка-полоска под шапкой.
const USAGE_LABEL = { '5-hour limit': '5 ч', 'Weekly · all models': 'неделя' };
function renderUsage() {
  const el = document.getElementById('usage');
  if (!el) return;
  const u = S.usage;
  if (!u) { el.innerHTML = ''; return; }
  const resets = (iso) => iso ? new Date(iso).toLocaleString('ru', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  el.innerHTML = u.windows.filter((w) => USAGE_LABEL[w.label] || /week/i.test(w.label)).slice(0, 3).map((w) => {
    const pct = Math.min(100, Math.max(0, w.percentUsed));
    const cls = pct >= 90 ? 'bad' : pct >= 70 ? 'warn' : '';
    return `<div class="u-row" title="сброс ${esc(resets(w.resetsAt))}"><span>${esc(USAGE_LABEL[w.label] || w.label)}</span><span class="u-bar"><i class="${cls}" style="width:${pct}%"></i></span><b>${pct}%</b><small class="muted">↻ ${esc(resets(w.resetsAt))}</small></div>`;
  }).join('') + `<div class="u-at muted">лимиты Claude · обновлено ${esc(ago(u.at))}</div>`;
}

// --- запросы агент → агент ----------------------------------------------------------------
function renderRelayBanner() {
  const el = document.getElementById('relay-banner');
  if (!el) return;
  const n = S.relays.length;
  el.innerHTML = n ? `<button class="banner relay-banner" id="open-relays"><span class="grow">🤝 Запросы агентов ждут тебя: <b>${n}</b></span><span>›</span></button>` : '';
  if (n) document.getElementById('open-relays').onclick = relaySheet;
}

function relaySheet() {
  const root = document.getElementById('sheet-root');
  if (!S.relays.length) { closeSheet(); return; }
  root.innerHTML = `<div class="scrim" id="scrim"><div class="sheet" id="relay-sheet" role="dialog" aria-label="Запросы агентов"><div class="grip"></div>
    <h3>Запросы агентов</h3>
    ${S.relays.map((r) => `<div class="relay">
      <div class="relay-head">${r.status === 'pending_send' ? '📤 Отправить?' : r.status === 'pending_reply' ? '↩️ Передать ответ?' : '📥 Принять?'} ${r.status === 'pending_reply' ? `<b>${esc(r.toName)}</b> → <b>${esc(r.fromName)}</b>` : `<b>${esc(r.fromName)}</b> → <b>${esc(r.toName)}</b>`} <span class="muted">#${r.id} · ${esc(ago(r.created))}</span></div>
      <div class="relay-text">${linkify(r.status === 'pending_reply' ? r.answer || '' : r.text)}</div>
      <div class="btns"><button class="btn primary" data-rd="ok" data-id="${r.id}">${r.status === 'pending_send' ? 'Один раз' : r.status === 'pending_reply' ? 'Передать' : 'Принять'}</button>${r.status === 'pending_send' ? `<button class="btn" data-rd="dlg1h" data-id="${r.id}">Диалог 1 ч</button><button class="btn" data-rd="dlg10" data-id="${r.id}">Диалог ×10</button>` : ''}<button class="btn" data-rd="no" data-id="${r.id}">Отклонить</button>${r.status === 'pending_send' ? `<button class="btn" data-rd="always" data-id="${r.id}" title="Больше не спрашивать для этой пары">Всегда</button>` : ''}</div>
    </div>`).join('')}
  </div></div>`;
  document.getElementById('scrim').onclick = (e) => { if (e.target.id === 'scrim') closeSheet(); };
  root.querySelectorAll('[data-rd]').forEach((b) => b.onclick = async () => {
    b.closest('.relay').querySelectorAll('button').forEach((x) => (x.disabled = true));
    haptic();
    try {
      const rl = S.relays.find((x) => x.id === +b.dataset.id);
      await api(`/api/relays/${b.dataset.id}/decide`, { body: { action: b.dataset.rd, step: rl?.status === 'pending_accept' ? 'accept' : rl?.status === 'pending_reply' ? 'reply' : 'send' } });
      S.relays = (await api('/api/relays?status=pending')).relays;
      toast(b.dataset.rd === 'no' ? 'Отклонено' : 'Готово');
      renderRelayBanner();
      relaySheet();
    } catch (e) { toast(e.message); }
  });
}

function visibleTopics() {
  const q = S.query.trim().toLowerCase();
  return [...S.topics.values()].filter((t) => {
    if (q && !`${t.name} ${t.cwd} ${t.desktop?.title || ''}`.toLowerCase().includes(q)) return false;
    if (S.filter === 'closed') return t.status === 'closed';
    if (t.status === 'closed') return false;
    if (S.filter === 'attention') return t.unread + t.owed > 0 || t.state === 'waiting' || t.state === 'blocked';
    if (S.filter === 'idle') return t.presence.state === 'idle' && !!t.session;
    return true;
  }).sort((a, b) => (b.updated || 0) - (a.updated || 0));
}

function renderListBody() {
  const el = document.getElementById('list');
  if (!el) return;
  const d = document.getElementById('disp');
  if (d) d.textContent = S.dispatcher?.online ? 'диспетчер на связи' : 'диспетчер не на связи — «Запустить» встанет в очередь';
  const ts = visibleTopics();
  if (!ts.length) { el.innerHTML = '<div class="empty">Ничего нет</div>'; return; }
  el.innerHTML = ts.map(rowHtml).join('');
  el.querySelectorAll('[data-wake]').forEach((b) => b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); wake(+b.dataset.wake, b); });
}

function rowHtml(t) {
  const p = t.presence;
  const badges = [
    t.urgent ? `<span class="badge urgent" title="срочных">❗${t.urgent}</span>` : '',
    t.unread ? `<span class="badge unread" title="не прочитано агентом">${t.unread}</span>` : '',
    t.owed ? `<span class="badge owed" title="прочитано, без ответа">${t.owed}</span>` : '',
  ].join('');
  const canWake = t.status === 'open' && t.session && (p.state === 'idle' || p.state === 'busy');
  const last = t.last ? `${t.last.dir === 'in' ? (t.last.from || 'Ты').split(' ')[0] + ': ' : ''}${t.last.text}` : (t.cwd || '');
  return h`<a class="row" href="#/t/${t.thread}">
    <span class="lamp ${p.state}" title="${p.label}"></span>
    <div style="min-width:0"><div class="title">${t.name}</div><div class="meta">${p.label} · ${last}</div></div>
    <div class="right"><span class="time">${ago(t.updated)}</span>
      <div class="badges">${raw(badges)}${raw(canWake && (t.unread || t.owed) ? `<button class="wake-btn" data-wake="${t.thread}">▶</button>` : '')}</div></div>
  </a>`;
}

async function wake(thread, btn) {
  const t = S.topics.get(thread);
  if (t?.presence.state === 'busy' && !(await ask('Агент был активен в последние минуты — возможно, ещё работает. Всё равно будить?'))) return;
  if (btn) btn.disabled = true;
  haptic('medium');
  try {
    const r = await api(`/api/topics/${thread}/wake`, { body: { force: t?.presence.state === 'busy' } });
    if (!r.ok) throw new Error(r.error);
    toast(r.warning || 'Бужу агента…');
  } catch (e) { toast(`Не запустил: ${e.message}`); if (btn) btn.disabled = false; }
}

// --- чат -------------------------------------------------------------------------------
async function renderChat(thread, focus = null) {
  const t = S.topics.get(thread);
  $app.innerHTML = h`<div class="chat">
    <header class="bar">
      ${raw(inTelegram ? '' : `<a class="icon-btn" href="#/" aria-label="Назад">${svg.back}</a>`)}
      <span class="lamp" id="lamp"></span>
      <h1 id="ttl">${t?.name || 'Топик ' + thread}<span class="sub" id="tsub"></span></h1>
      <button class="icon-btn" id="mediabtn" aria-label="Медиа и файлы">${raw(svg.gallery)}</button>
      <button class="icon-btn" id="menu" aria-label="Действия">${raw(svg.dots)}</button>
    </header>
    <div id="banner"></div>
    <div class="feed" id="feed"><div class="empty">Загрузка…</div></div>
    <div id="replying"></div>
    <form class="composer" id="composer">
      <button class="icon-btn" type="button" id="attach" aria-label="Файл">${raw(svg.clip)}</button>
      <input type="file" id="file" hidden>
      <textarea id="text" rows="1" placeholder="Сообщение агенту…" enterkeyhint="send"></textarea>
      <button class="send" type="submit" aria-label="Отправить">${raw(svg.send)}</button>
    </form>
  </div>`;
  document.getElementById('menu').onclick = () => topicMenu(thread);
  document.getElementById('mediabtn').onclick = () => mediaSheet(thread);
  const ta = document.getElementById('text');
  const draftKey = `draft.${thread}`;
  ta.value = load(draftKey, '');
  const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, window.innerHeight * 0.4) + 'px'; };
  ta.oninput = () => { save(draftKey, ta.value); grow(); };
  grow();
  ta.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !matchMedia('(pointer: coarse)').matches) { e.preventDefault(); document.getElementById('composer').requestSubmit(); } };
  document.getElementById('composer').onsubmit = async (e) => {
    e.preventDefault();
    const text = ta.value.trim();
    if (!text) return;
    const reply = S.replyTo;
    ta.value = ''; save(draftKey, ''); grow(); setReply(null);
    try { await api(`/api/topics/${thread}/send`, { body: { text, replyTo: reply?.id || null } }); haptic(); }
    catch (er) { toast(er.message); ta.value = text; save(draftKey, text); grow(); setReply(reply); }
  };
  document.getElementById('attach').onclick = () => document.getElementById('file').click();
  document.getElementById('file').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const caption = ta.value.trim();
    toast(`Загружаю ${f.name}…`);
    try {
      await api(`/api/topics/${thread}/upload?name=${encodeURIComponent(f.name)}&caption=${encodeURIComponent(caption)}`, { method: 'POST', body: f, raw: true });
      if (caption) { ta.value = ''; save(draftKey, ''); grow(); }
    } catch (er) { toast(er.message); }
    e.target.value = '';
  };
  setReply(null);
  renderChatChrome();
  if (focus && !S.msgs.get(thread)?.some((x) => x.id === focus)) {
    const j = await api(`/api/topics/${thread}/messages?limit=40&around=${focus}`);
    S.msgs.set(thread, j.messages);
    S.hasMore.set(thread, true);
    S.partial.add(thread); // окно вокруг старого сообщения — при следующем открытии перезагрузим ленту
  } else if (!S.msgs.has(thread) || (!focus && S.partial.has(thread))) {
    S.partial.delete(thread);
    const j = await api(`/api/topics/${thread}/messages?limit=60`);
    S.msgs.set(thread, j.messages);
    S.hasMore.set(thread, j.messages.length >= 60);
  }
  renderFeed(!focus);
  if (focus) {
    history.replaceState(null, '', `#/t/${thread}`); // переподключение не вернёт к старому сообщению
    const el = document.querySelector(`[data-mid="${focus}"]`);
    if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('focus'); setTimeout(() => el.classList.remove('focus'), 2500); }
    // Пришли по кнопке «Открыть файл» — сразу открываем его (просмотр или загрузчик).
    if (el && S.autoOpen === focus) {
      S.autoOpen = null;
      el.querySelector('[data-view], [data-dl]')?.click();
    }
  }
}

function renderChatChrome() {
  const r = curRoute();
  const t = S.topics.get(r.thread);
  if (!t) return;
  document.title = t.base || t.name;
  const lamp = document.getElementById('lamp');
  if (lamp) { lamp.className = `lamp ${t.presence.state}`; lamp.title = t.presence.label; }
  const ttl = document.getElementById('ttl');
  if (ttl) ttl.firstChild.textContent = t.name;
  const sub = document.getElementById('tsub');
  if (sub) sub.textContent = [t.presence.label, t.cwd].filter(Boolean).join(' · ');
  const b = document.getElementById('banner');
  if (!b) return;
  let html = '';
  if (t.stop) html = '<div class="banner stop"><span class="grow">🛑 Запрошена остановка — агент свернётся на ближайшем шаге</span></div>';
  else if (t.status === 'open' && t.session && ['idle', 'busy'].includes(t.presence.state) && (t.unread || t.owed)) {
    html = h`<div class="banner"><span class="grow">${t.presence.state === 'busy' ? 'Агент занят и не слушает топик' : 'Агент не слушает топик'} · ${t.unread} непрочитано${t.owed ? `, ${t.owed} без ответа` : ''}</span>
      <button class="wake-btn" id="bwake">▶ Запустить</button></div>`;
  } else if (t.presence.state === 'waking') html = '<div class="banner"><span class="grow">⏳ Будим агента…</span></div>';
  b.innerHTML = html;
  const bw = document.getElementById('bwake');
  if (bw) bw.onclick = () => wake(t.thread, bw);
}

function renderFeed(scrollBottom) {
  const r = curRoute();
  const feed = document.getElementById('feed');
  const list = S.msgs.get(r.thread);
  if (!feed || !list) return;
  const prevH = feed.scrollHeight, prevTop = feed.scrollTop;
  let html = S.hasMore.get(r.thread) ? '<button class="more" id="more">Показать раньше</button>' : '';
  let lastDay = '';
  for (const m of list) {
    const d = dayLabel(m.ts);
    if (d !== lastDay) { html += `<div class="day">${d}</div>`; lastDay = d; }
    html += msgHtml(m);
  }
  if (!list.length) html = '<div class="empty">Сообщений пока нет</div>';
  feed.innerHTML = html;
  const more = document.getElementById('more');
  if (more) more.onclick = () => loadMore(r.thread);
  if (scrollBottom) stickBottom(feed);
  else feed.scrollTop = prevTop;
}

async function loadMore(thread) {
  const list = S.msgs.get(thread);
  const feed = document.getElementById('feed');
  const before = list[0]?.id;
  const j = await api(`/api/topics/${thread}/messages?limit=60&before=${before}`);
  const have = new Set(list.map((x) => x.id));
  S.msgs.set(thread, [...j.messages.filter((x) => !have.has(x.id)), ...list]);
  S.hasMore.set(thread, j.messages.length >= 60);
  const prevH = feed.scrollHeight, prevTop = feed.scrollTop;
  renderFeed(false);
  feed.scrollTop = prevTop + feed.scrollHeight - prevH;
}

// Разметка Telegram HTML → безопасный HTML (белый список тегов).
const ALLOWED = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'INS', 'S', 'STRIKE', 'DEL', 'CODE', 'PRE', 'A', 'BLOCKQUOTE', 'TG-SPOILER', 'SPAN', 'BR']);
function sanitize(html) {
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
  const walk = (node) => {
    for (const ch of [...node.childNodes]) {
      if (ch.nodeType === 1) {
        if (!ALLOWED.has(ch.tagName)) { ch.replaceWith(...ch.childNodes); walk(node); return; }
        for (const a of [...ch.attributes]) if (!(ch.tagName === 'A' && a.name === 'href')) ch.removeAttribute(a.name);
        if (ch.tagName === 'A') {
          if (!/^(https?:|tg:)/i.test(ch.getAttribute('href') || '')) ch.removeAttribute('href');
          ch.setAttribute('target', '_blank'); ch.setAttribute('rel', 'noopener');
        }
        walk(ch);
      }
    }
  };
  const root = doc.body.firstChild;
  walk(root);
  return root.innerHTML;
}
const linkify = (s) => esc(s).replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`);

const STAGE = { delivered: '⏳', read: '✍️', answered: '✓✓' };
function msgHtml(m) {
  const service = m.source === 'service';
  const cls = ['msg', service ? 'service' : m.dir === 'in' ? 'in' : 'out', m.withdrawn ? 'withdrawn' : ''].join(' ');
  let body = m.html ? sanitize(m.text || '') : linkify(m.text || '');
  if (m.kind === 'button') body = `<i>нажата кнопка</i> «${esc(m.button)}»`;
  const parts = [];
  if (m.dir === 'in' && m.from && m.kind !== 'button') parts.push(`<div class="who">${esc(m.from)}${m.urgent ? ' · ❗срочно' : ''}</div>`);
  if (m.dir === 'out' && !service && m.source === 'agent') parts.push('<div class="who">Агент</div>');
  if (m.replyTo) parts.push(`<div class="reply">↩ ${esc(m.replyTo.from || '')}: ${esc(m.replyTo.text || '')}</div>`);
  if (m.quote) parts.push(`<div class="reply">❝ ${esc(m.quote)}</div>`);
  const files = m.files || (m.file ? [m.file] : []);
  files.forEach((f, i) => {
    const u = m.urls?.[i] || '';
    const kind = fileKind(f);
    if (kind === 'image') parts.push(`<button class="media-btn" data-view="${m.id}:${i}"><img class="media" loading="lazy" src="${esc(u)}" alt=""></button>`);
    else if (kind === 'video') parts.push(`<div class="media-wrap"><video class="media" controls playsinline preload="metadata" src="${esc(u)}"></video><button class="expand" data-view="${m.id}:${i}" aria-label="На весь экран">⤢</button></div>`);
    else if (kind === 'audio') parts.push(`<audio controls preload="none" src="${esc(u)}" style="width:100%"></audio>`);
    else {
      const nm = m.filename || f.split(/[\\/]/).pop();
      const size = m.size ? `<small class="muted">${(m.size / 1048576).toFixed(1)} МБ</small>` : '';
      const peek = kind === 'text' || kind === 'pdf' ? `data-view="${m.id}:${i}"` : `data-dl="${esc(nm)}"`;
      parts.push(`<div class="file-row"><a class="file" href="${esc(u)}&dl=1" target="_blank" ${peek}>${svg.file}<span>${esc(nm)}</span>${size}</a><button class="icon-btn" data-share="${m.id}:${i}" aria-label="Поделиться ссылкой" title="Ссылка на этот файл без входа">🔗</button></div>`);
    }
  });
  const text = m.kind === 'photo' || m.kind === 'document' ? (m.text || '').replace(/^\[(photo|document[^\]]*)\]\s*/, '') : null;
  if (text !== null) body = linkify(text);
  if (body) parts.push(`<div class="body">${body}</div>`);
  if (m.note) parts.push(`<div class="muted" style="font-size:12px">${esc(m.note)}</div>`);
  if (m.markup?.inline_keyboard?.length) {
    parts.push('<div class="kb">' + m.markup.inline_keyboard.flat().map((b) => {
      if (b.url) return /^(https:|tg:)/i.test(b.url) ? `<a class="kb-link" href="${esc(b.url)}" target="_blank" rel="noopener">${esc(b.text)} ↗</a>` : '';
      if (!b.callback_data) return '';
      const chosen = m.chosen === b.callback_data;
      return `<button data-btn="${m.id}" data-v="${esc(b.callback_data)}" class="${chosen ? 'chosen' : ''}" ${m.chosen ? 'disabled' : ''}>${esc(b.text)}</button>`;
    }).join('') + '</div>');
  }
  const foot = [m.edited ? 'изм.' : '', hhmm(m.ts)];
  if (m.dir === 'in' && m.kind !== 'button') foot.push(`<span class="stage" title="${m.stage}">${m.withdrawn ? '🗑' : STAGE[m.stage] || ''}</span>`);
  if (m.dir === 'out' && m.pending) foot.push('<span title="в очереди на отправку">🕓</span>');
  if (m.error) foot.push(`<span class="err" title="${esc(m.error)}">не доставлено</span>`);
  parts.push(`<div class="foot">${foot.filter(Boolean).join(' ')}</div>`);
  return `<div class="${cls}" data-mid="${m.id}">${parts.join('')}</div>`;
}

// «Поделиться»: ссылка /s/<код> на один файл, без входа в пульт, на 7 дней.
async function shareFile(id, i) { return shareItems([{ id, i }]); }
// Одна ссылка на один файл или подборку: в Mini App — сразу «переслать», иначе системное
// «поделиться» или копирование.
async function shareItems(items) {
  haptic();
  let s;
  try { s = await api('/api/share', { body: { items } }); } catch (er) { toast(`Не сделал ссылку: ${er.message}`); return false; }
  if (inTelegram) {
    try { TGW.openTelegramLink(`https://t.me/share/url?url=${encodeURIComponent(s.url)}&text=${encodeURIComponent(s.name)}`); return; } catch {}
  }
  if (navigator.share) {
    try { await navigator.share({ title: s.name, url: s.url }); return; } catch (er) { if (er.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(s.url); toast('Ссылка скопирована — действует 7 дней'); } catch { prompt('Ссылка (7 дней):', s.url); }
  return true;
}

document.addEventListener('click', async (e) => {
  const share = e.target.closest('[data-share]');
  if (share) { e.preventDefault(); e.stopPropagation(); const [id, i] = share.dataset.share.split(':'); shareFile(+id, +i); return; }
  const view = e.target.closest('[data-view]');
  if (view) { e.preventDefault(); const [mid, i] = view.dataset.view.split(':'); openViewer(+mid, +i); return; }
  const dl = e.target.closest('[data-dl]');
  if (dl && inTelegram) {
    // В Mini App обычные ссылки на скачивание не работают: у Telegram свой загрузчик,
    // в старых клиентах — открываем во внешнем браузере (токен в ссылке).
    e.preventDefault();
    const abs = new URL(dl.getAttribute('href'), location.href).href;
    try {
      if (TGW.downloadFile && TGW.isVersionAtLeast?.('8.0')) TGW.downloadFile({ url: abs, file_name: dl.dataset.dl });
      else TGW.openLink(abs);
    } catch (er) {
      // Окно загрузки уже открыто (повторный тап / автооткрытие) — это не ошибка.
      if (!/PopupOpened/i.test(er.message)) toast(er.message);
    }
    return;
  }
  const kb = e.target.closest('[data-btn]');
  if (kb) {
    const thread = curRoute().thread;
    kb.parentElement.querySelectorAll('button').forEach((b) => (b.disabled = true));
    kb.classList.add('chosen');
    haptic();
    try { await api(`/api/topics/${thread}/button`, { body: { id: +kb.dataset.btn, data: kb.dataset.v } }); }
    catch (er) {
      toast(er.message);
      kb.classList.remove('chosen');
      kb.parentElement.querySelectorAll('button').forEach((b) => (b.disabled = false));
    }
    return;
  }
  // В Mini App внешние ссылки — через Telegram, иначе WebView уходит со страницы пульта.
  const ext = inTelegram && e.target.closest('a[target="_blank"]');
  if (ext && ext.getAttribute('href')) { e.preventDefault(); openExternal(ext.getAttribute('href')); return; }
  const sp = e.target.closest('tg-spoiler');
  if (sp) { sp.classList.toggle('open'); return; }
  const msg = e.target.closest('.msg');
  if (msg && !e.target.closest('a, button, video, audio, .media-wrap')) {
    const thread = curRoute().thread;
    const m = S.msgs.get(thread)?.find((x) => x.id === +msg.dataset.mid);
    if (m && m.source !== 'service') messageMenu(m);
  }
});

function setReply(m) {
  S.replyTo = m;
  const el = document.getElementById('replying');
  if (!el) return;
  el.innerHTML = m ? `<div class="replying">↩<span>${esc((m.text || '').replace(/<[^>]+>/g, ''))}</span><button class="icon-btn" id="noreply" aria-label="Отменить">${svg.x}</button></div>` : '';
  if (m) { document.getElementById('noreply').onclick = () => setReply(null); document.getElementById('text')?.focus(); }
}

// --- нижние листы ------------------------------------------------------------------------
function sheet(title, items) {
  const root = document.getElementById('sheet-root');
  root.innerHTML = `<div class="scrim" id="scrim"><div class="sheet" role="dialog" aria-label="${esc(title)}"><div class="grip"></div>
    ${title ? `<h3>${esc(title)}</h3>` : ''}
    ${items.map((it, i) => it.href
      ? `<a class="item" href="${esc(it.href)}" target="_blank" rel="noopener">${it.label}${it.hint ? `<small>${esc(it.hint)}</small>` : ''}</a>`
      : `<button class="item ${it.danger ? 'danger' : ''}" data-i="${i}"><span>${it.label}${it.hint ? `<small>${esc(it.hint)}</small>` : ''}</span></button>`).join('')}
  </div></div>`;
  document.getElementById('scrim').onclick = (e) => { if (e.target.id === 'scrim') closeSheet(); };
  root.querySelectorAll('[data-i]').forEach((b) => b.onclick = () => { closeSheet(); items[+b.dataset.i].run(); });
}
function closeSheet() { const r = document.getElementById('sheet-root'); if (r) r.innerHTML = ''; }

function topicMenu(thread) {
  const t = S.topics.get(thread);
  if (!t) return;
  const aw = t.autoWake === 1 ? 'вкл' : t.autoWake === -1 ? 'выкл' : 'как в настройках';
  const items = [];
  if (t.status === 'open' && t.session) items.push({ label: '▶ Запустить агента', hint: S.dispatcher?.online ? 'через диспетчер в Claude app' : 'диспетчер не на связи — заявка подождёт', run: () => wake(thread) });
  if (t.desktop) items.push({ label: '🖥 Открыть сессию в Claude app', hint: t.desktop.title, href: t.desktop.link });
  items.push({ label: '🛑 Остановить задачу', hint: 'то же, что /stop', run: async () => { await api(`/api/topics/${thread}/stop`, { body: {} }); toast('Остановка запрошена'); } });
  items.push({ label: `🔁 Автозапуск: ${aw}`, hint: 'будить агента, если он не слушает и пришло сообщение', run: () => autoWakeMenu(thread) });
  items.push({ label: '✏️ Переименовать', run: () => renameSheet(thread) });
  items.push(t.status === 'open'
    ? { label: '📁 Закрыть топик', danger: true, run: async () => { if (await ask('Закрыть топик в группе?')) await api(`/api/topics/${thread}`, { method: 'PATCH', body: { status: 'closed' } }).catch((e) => toast(e.message)); } }
    : { label: '📂 Открыть топик снова', run: () => api(`/api/topics/${thread}`, { method: 'PATCH', body: { status: 'open' } }).catch((e) => toast(e.message)) });
  sheet(t.name, items);
}

// Переименование своим листом: prompt() в WebView Telegram работает не везде.
function renameSheet(thread) {
  const t = S.topics.get(thread);
  const root = document.getElementById('sheet-root');
  root.innerHTML = `<div class="scrim" id="scrim"><form class="sheet" id="rename" role="dialog" aria-label="Переименовать"><div class="grip"></div>
    <h3>Название топика</h3>
    <label class="field" style="margin:0 8px 12px"><input name="n" value="${esc(t?.name || '')}" maxlength="128" required></label>
    <div class="btns" style="margin:0 8px"><button class="btn primary" type="submit">Сохранить</button><button class="btn" type="button" id="cancel">Отмена</button></div>
  </form></div>`;
  document.getElementById('scrim').onclick = (e) => { if (e.target.id === 'scrim') closeSheet(); };
  document.getElementById('cancel').onclick = closeSheet;
  document.getElementById('rename').onsubmit = async (e) => {
    e.preventDefault();
    const n = e.target.n.value.trim();
    closeSheet();
    if (n && n !== t?.name) await api(`/api/topics/${thread}`, { method: 'PATCH', body: { name: n } }).catch((er) => toast(er.message));
  };
  root.querySelector('input').focus();
}

// --- просмотр медиа ---------------------------------------------------------------------
const fileKind = (f) => /\.(jpe?g|png|webp|gif)$/i.test(f) ? 'image' : /\.(mp4|mov|webm|m4v)$/i.test(f) ? 'video'
  : /\.(ogg|oga|mp3|m4a|wav)$/i.test(f) ? 'audio' : /\.pdf$/i.test(f) ? 'pdf'
    : /\.(txt|log|md|json|jsonl|ya?ml|toml|ini|env|csv|tsv|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|ps1|bat|cmd|sql|diff|patch)$/i.test(f) ? 'text' : 'file';

// Все вложения топика (для листания), в порядке ленты.
function topicMedia(thread) {
  const out = [];
  for (const m of S.msgs.get(thread) || []) {
    const files = m.files || (m.file ? [m.file] : []);
    files.forEach((f, i) => out.push({ m, i, f, url: m.urls?.[i] || '', kind: fileKind(f), name: m.filename && files.length === 1 ? m.filename : f.split(/[\\/]/).pop() }));
  }
  return out;
}

function openViewer(mid, idx, list = null) {
  const thread = curRoute().thread;
  const items = list || topicMedia(thread);
  let pos = items.findIndex((x) => x.m.id === mid && x.i === idx);
  if (pos < 0) return;
  const v = document.getElementById('viewer');
  const visual = items.filter((x) => x.kind === 'image' || x.kind === 'video');
  let player = null, rot = null;
  const drop = () => { player?.destroy(); rot?.destroy(); player = rot = null; };
  const show = async () => {
    drop();
    const it = items[pos];
    const nav = (it.kind === 'image' || it.kind === 'video') && visual.length > 1;
    let body = '';
    if (it.kind === 'image') body = `<div class="pl-stage" id="vstage"><div class="pl-box"><img src="${esc(it.url)}" alt=""></div></div>`;
    else if (it.kind === 'video') body = '<div id="vstage"></div>';
    else if (it.kind === 'pdf') body = `<iframe src="${esc(it.url)}" title="${esc(it.name)}"></iframe>`;
    else body = '<pre class="viewer-text">Загрузка…</pre>';
    v.innerHTML = `<div class="viewer-bar"><span>${esc(it.name)}</span>${it.kind === 'image' ? '<button class="icon-btn" id="vrot" aria-label="Повернуть" title="Повернуть">⟳</button>' : ''}<button class="icon-btn" data-share="${it.m.id}:${it.i}" aria-label="Поделиться ссылкой" title="Ссылка на этот файл без входа">🔗</button><a class="icon-btn" href="${esc(it.url)}&dl=1" target="_blank" data-dl="${esc(it.name)}" aria-label="Скачать">⬇</a><button class="icon-btn" id="vclose" aria-label="Закрыть">${svg.x}</button></div>
      <div class="viewer-body">${body}</div>
      ${nav ? '<button class="viewer-nav prev" id="vprev" aria-label="Предыдущее">‹</button><button class="viewer-nav next" id="vnext" aria-label="Следующее">›</button>' : ''}`;
    v.hidden = false;
    const stage = document.getElementById('vstage');
    if (it.kind === 'video') player = mountVideo(stage, it.url, { autoplay: true });
    if (it.kind === 'image') { rot = makeRotatable(stage, stage.querySelector('.pl-box')); document.getElementById('vrot').onclick = () => rot.rotate(); }
    document.getElementById('vclose').onclick = close;
    const step = (d) => {
      let p = pos;
      do { p = (p + d + items.length) % items.length; } while (!['image', 'video'].includes(items[p].kind) && p !== pos);
      pos = p; show();
    };
    document.getElementById('vprev')?.addEventListener('click', () => step(-1));
    document.getElementById('vnext')?.addEventListener('click', () => step(1));
    if (it.kind === 'text') {
      // Первые 200 КБ текста — для логов и кода хватает; дальше — скачать.
      try {
        const r = await fetch(it.url, { headers: { Range: 'bytes=0-204799' } });
        const t = await r.text();
        const pre = v.querySelector('.viewer-text');
        if (pre) pre.textContent = t + (t.length >= 204000 ? '\n\n… файл длиннее — скачай целиком (⬇)' : '');
      } catch (e) { const pre = v.querySelector('.viewer-text'); if (pre) pre.textContent = `Не загрузилось: ${e.message}`; }
    }
    // Свайп вниз — закрыть, вбок — листать.
    const bodyEl = v.querySelector('.viewer-body');
    let x0 = null, y0 = null;
    bodyEl.ontouchstart = (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; };
    bodyEl.ontouchend = (e) => {
      if (x0 === null) return;
      const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
      x0 = null;
      if (it.kind === 'text' || it.kind === 'pdf') return;
      if (dy > 90 && Math.abs(dx) < 60) close();
      else if (nav && Math.abs(dx) > 60 && Math.abs(dy) < 60) step(dx < 0 ? 1 : -1);
    };
  };
  const close = () => { drop(); v.hidden = true; v.innerHTML = ''; document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); else if (e.key === 'ArrowRight') document.getElementById('vnext')?.click(); else if (e.key === 'ArrowLeft') document.getElementById('vprev')?.click(); };
  document.addEventListener('keydown', onKey);
  show();
}

// «Медиа и файлы» топика: всё сразу, сеткой и списком.
async function mediaSheet(thread) {
  const root = document.getElementById('sheet-root');
  root.innerHTML = '<div class="scrim" id="scrim"><div class="sheet" role="dialog" aria-label="Медиа и файлы"><div class="grip"></div><h3>Медиа и файлы</h3><p class="muted" style="margin:0 10px">Загрузка…</p></div></div>';
  document.getElementById('scrim').onclick = (e) => { if (e.target.id === 'scrim') closeSheet(); };
  let msgs;
  try { msgs = (await api(`/api/topics/${thread}/media`)).messages; } catch (e) { toast(e.message); closeSheet(); return; }
  const items = [];
  for (const m of msgs) (m.files || (m.file ? [m.file] : [])).forEach((f, i, all) => items.push({ m, i, f, url: m.urls?.[i] || '', kind: fileKind(f), name: m.filename && all.length === 1 ? m.filename : f.split(/[\\/]/).pop() }));
  const vis = items.filter((x) => x.kind === 'image' || x.kind === 'video');
  const docs = items.filter((x) => !(x.kind === 'image' || x.kind === 'video'));
  const sheetEl = root.querySelector('.sheet');
  sheetEl.classList.add('media-sheet');
  // Режим выбора: «Выбрать» (или долгое нажатие на файл) → отметить → одна ссылка на всё.
  const picked = new Set();
  let selecting = false;
  sheetEl.innerHTML = `<div class="grip"></div><div class="media-head"><h3>Медиа и файлы <span class="muted">(${items.length})</span></h3>
      ${items.length ? '<button class="btn small" id="msel">Выбрать</button>' : ''}</div>
    ${vis.length ? `<div class="grid">${vis.map((x) => `<button class="tile" data-g="${items.indexOf(x)}">${x.kind === 'image' ? `<img loading="lazy" src="${esc(x.url)}" alt="">` : `<video preload="metadata" muted src="${esc(x.url)}#t=0.1"></video><span class="play">▶</span>`}<span class="check" aria-hidden="true"></span></button>`).join('')}</div>` : ''}
    ${docs.length ? `<div class="doclist">${docs.map((x) => `<button class="item" data-g="${items.indexOf(x)}">${svg.file}<span>${esc(x.name)}<small>${esc(ago(x.m.ts))}${x.m.size ? ' · ' + (x.m.size / 1048576).toFixed(1) + ' МБ' : ''}</small></span><span class="check" aria-hidden="true"></span></button>`).join('')}</div>` : ''}
    ${items.length ? '' : '<p class="muted" style="margin:0 10px 10px">Вложений нет</p>'}
    <div class="select-bar" hidden><button class="btn" id="mall">Все</button><button class="btn primary" id="mshare" disabled>🔗 Поделиться</button><button class="btn" id="mcancel">Отмена</button></div>`;
  const bar = sheetEl.querySelector('.select-bar');
  const paint = () => {
    sheetEl.classList.toggle('selecting', selecting);
    bar.hidden = !selecting;
    sheetEl.querySelectorAll('[data-g]').forEach((b) => b.classList.toggle('picked', picked.has(+b.dataset.g)));
    const btn = sheetEl.querySelector('#mshare');
    btn.disabled = !picked.size;
    btn.textContent = picked.size ? `🔗 Поделиться (${picked.size})` : '🔗 Поделиться';
    sheetEl.querySelector('#mall').textContent = picked.size === items.length ? 'Снять' : 'Все';
    const sel = sheetEl.querySelector('#msel');
    if (sel) sel.hidden = selecting;
  };
  const startSelect = (g = null) => { selecting = true; if (g != null) picked.add(g); haptic(); paint(); };
  sheetEl.querySelector('#msel')?.addEventListener('click', () => startSelect());
  sheetEl.querySelector('#mcancel').onclick = () => { selecting = false; picked.clear(); paint(); };
  sheetEl.querySelector('#mall').onclick = () => { if (picked.size === items.length) picked.clear(); else items.forEach((_, n) => picked.add(n)); paint(); };
  sheetEl.querySelector('#mshare').onclick = async (e) => {
    e.target.disabled = true;
    const ok = await shareItems([...picked].map((g) => ({ id: items[g].m.id, i: items[g].i })));
    if (ok) closeSheet(); else paint();
  };
  sheetEl.querySelectorAll('[data-g]').forEach((b) => {
    const g = +b.dataset.g;
    let lp = null, long = false;
    b.addEventListener('pointerdown', () => { long = false; lp = setTimeout(() => { long = true; if (!selecting) startSelect(g); }, 450); });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, () => clearTimeout(lp));
    b.addEventListener('contextmenu', (e) => e.preventDefault());
    b.onclick = () => {
      if (long) { long = false; return; }
      if (selecting) { picked.has(g) ? picked.delete(g) : picked.add(g); haptic(); paint(); return; }
      const x = items[g];
      if (x.kind === 'file' || x.kind === 'audio') { closeSheet(); openExternal(x.url + '&dl=1'); return; }
      closeSheet();
      openViewer(x.m.id, x.i, items);
    };
  });
}

function autoWakeMenu(thread) {
  const set = (v) => api(`/api/topics/${thread}`, { method: 'PATCH', body: { autoWake: v } }).then(() => toast('Сохранено')).catch((e) => toast(e.message));
  sheet('Автозапуск', [
    { label: 'Включить для этого топика', run: () => set(1) },
    { label: 'Выключить для этого топика', run: () => set(-1) },
    { label: 'Как в общих настройках', run: () => set(0) },
  ]);
}

function messageMenu(m) {
  const items = [{ label: '↩ Ответить', run: () => setReply(m) }];
  if (m.dir === 'in' && !m.withdrawn && m.stage !== 'answered') {
    if (!m.urgent) items.push({ label: '❗ Срочно', hint: 'агент прочитает первым', run: () => api(`/api/messages/${m.id}/urgent`, { body: {} }).catch((e) => toast(e.message)) });
    items.push({ label: '🗑 Отозвать', hint: m.stage === 'read' ? 'агент уже прочитал — попросим не опираться' : 'агент не увидит', danger: true,
      run: () => api(`/api/messages/${m.id}/withdraw`, { body: {} }).catch((e) => toast(e.message)) });
  }
  if (m.text) items.push({ label: '📋 Скопировать текст', run: () => navigator.clipboard?.writeText((m.text || '').replace(/<[^>]+>/g, '')).then(() => toast('Скопировано')) });
  sheet('', items);
}

// --- граф: кто с кем общается ------------------------------------------------------------
// Кружок — чат, линия — пара, толщина — сколько сообщений дошло. Цвет — группа (места закреплены
// за группами по порядку создания). Под графом тот же список строками: на телефоне так проще попасть.
const GRAPH_DAYS = [[7, '7 дней'], [14, '14 дней'], [30, '30 дней'], [0, 'Всё время']];
const GRAPH_SLOTS = 6;
const shortName = (s, n = 15) => { const t = String(s).replace(/^[^\p{L}\p{N}]+/u, '').split(':')[0].trim() || String(s); const a = [...t]; return a.length > n ? a.slice(0, n - 1).join('').trimEnd() + '…' : t; };

// Одинаковое начало («storeforge: …» у нескольких чатов) — короткое имя остаётся у самого активного, остальных
// подписываем тем, что после двоеточия.
function graphNames(nodes) {
  const n = new Map();
  for (const x of [...nodes].sort((a, b) => b.count - a.count)) { const k = shortName(x.name, 99); if (!n.has(k)) n.set(k, x.thread); }
  return new Map(nodes.map((x) => { const tail = String(x.name).split(':').slice(1).join(':').trim(); return [x.thread, n.get(shortName(x.name, 99)) !== x.thread && tail ? tail : shortName(x.name, 99)]; }));
}
const cutText = (s, n) => { const a = [...String(s)]; return a.length > n ? a.slice(0, n - 1).join('').trimEnd() + '…' : a.join(''); };

async function renderGraph() {
  document.title = 'Кто с кем общается · Switchboard';
  const days = Number(load('graphDays', 14));
  $app.innerHTML = h`<header class="bar">
      ${raw(inTelegram ? '' : `<a class="icon-btn" href="#/" aria-label="Назад">${svg.back}</a>`)}
      <h1>Кто с кем общается</h1>
    </header>
    <div class="filters" role="toolbar" aria-label="Период">${raw(GRAPH_DAYS.map(([d, l]) => `<button class="chip" data-d="${d}" aria-pressed="${d === days}">${l}</button>`).join(''))}</div>
    <div class="graph-page" id="graph"><div class="empty">Загрузка…</div></div>`;
  $app.querySelectorAll('[data-d]').forEach((b) => b.onclick = () => { save('graphDays', +b.dataset.d); renderGraph(); });
  try {
    const g = await api(`/api/graph?days=${days}`);
    if (curRoute().name === 'graph') { S.graph = g; S.graphSel = null; S.graphNames = graphNames(g.nodes); drawGraph(); }
  } catch (e) { const el = document.getElementById('graph'); if (el) el.innerHTML = `<div class="card err">${esc(e.message)}</div>`; }
}

// Раскладка: пружины по линиям, отталкивание, затем раздвигаем прямоугольники «кружок + подпись».
// Без случайности: те же данные дают ту же картину.
function layoutGraph(g, W, H0) {
  const N = g.nodes.length, max = Math.max(1, ...g.nodes.map((n) => n.count));
  const ps = g.nodes.map((n, i) => {
    const ang = (i / N) * Math.PI * 2, label = cutText(S.graphNames.get(n.thread), 15);
    return { ...n, label, r: 7 + 9 * Math.sqrt(n.count / max), hw: Math.max(20, [...label].length * 3.5 + 5), x: W / 2 + Math.cos(ang) * W * 0.36, y: H0 / 2 + Math.sin(ang) * H0 * 0.36 };
  });
  const by = new Map(ps.map((p) => [p.thread, p])), lmax = Math.max(1, ...g.links.map((l) => l.n)), k = Math.sqrt((W * H0) / Math.max(1, N)) * 0.8;
  for (let s = 0; s < 420; s++) {
    const cool = 1 - s / 420;
    for (const p of ps) { p.dx = (W / 2 - p.x) * 0.02; p.dy = (H0 / 2 - p.y) * 0.02; }
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
      const a = ps[i], b = ps[j]; let x = a.x - b.x, y = a.y - b.y; if (!x && !y) x = 0.1 * (j - i);
      const d2 = Math.max(60, x * x + y * y), f = (k * k) / d2;
      a.dx += x * f * 0.12; a.dy += y * f * 0.12; b.dx -= x * f * 0.12; b.dy -= y * f * 0.12;
    }
    for (const l of g.links) {
      const a = by.get(l.a), b = by.get(l.b), x = b.x - a.x, y = b.y - a.y, d = Math.hypot(x, y) || 1, f = ((d - k * 0.9) / d) * (0.03 + 0.05 * Math.sqrt(l.n / lmax));
      a.dx += x * f; a.dy += y * f; b.dx -= x * f; b.dy -= y * f;
    }
    for (const p of ps) { const d = Math.hypot(p.dx, p.dy) || 1, st = Math.min(d, 2 + 22 * cool); p.x += (p.dx / d) * st; p.y += (p.dy / d) * st; }
  }
  // Вписываем в рамку целиком (а не прижимаем к краям), потом разводим наложения.
  const fit = (key, lo, hi) => { const v = ps.map((p) => p[key]), a = Math.min(...v), b = Math.max(...v); for (const p of ps) p[key] = b - a < 1 ? (lo + hi) / 2 : lo + ((p[key] - a) / (b - a)) * (hi - lo); };
  fit('x', 50, W - 50); fit('y', 26, H0 - 38);
  for (let s = 0; s < 200; s++) {
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
      const a = ps[i], b = ps[j], ox = a.hw + b.hw + 4 - Math.abs(a.x - b.x), oy = (a.r + b.r) + 24 - Math.abs(a.y - b.y);
      if (ox <= 0 || oy <= 0) continue;
      if (ox < oy) { const m = (ox / 2) * (a.x < b.x ? -1 : 1); a.x += m; b.x -= m; } else { const m = (oy / 2) * (a.y < b.y ? -1 : 1); a.y += m; b.y -= m; }
    }
    for (const p of ps) { p.x = Math.min(W - p.hw - 2, Math.max(p.hw + 2, p.x)); p.y = Math.min(H0 - p.r - 22, Math.max(p.r + 6, p.y)); }
  }
  return { ps, by, lmax };
}

function drawGraph() {
  const el = document.getElementById('graph'), g = S.graph;
  if (!el || !g) return;
  if (!g.links.length) { el.innerHTML = '<div class="empty">За это время агенты друг другу не писали.</div>'; return; }
  const W = Math.max(300, Math.min(el.clientWidth - 24, 836)), H0 = Math.round(Math.max(W < 500 ? 400 : 420, Math.min(760, g.nodes.length * (W < 500 ? 27 : 20))));
  const slot = (id) => { const i = g.groups.findIndex((x) => x.id === id); return i >= 0 && i < GRAPH_SLOTS ? i + 1 : 0; };
  const { ps, by, lmax } = layoutGraph(g, W, H0);
  const common = (a, b) => a.groups.find((x) => b.groups.includes(x));
  const f = (n) => n.toFixed(1);
  el.innerHTML = `<div class="graph-box"><svg id="gsvg" viewBox="0 0 ${W} ${H0}" width="${W}" height="${H0}" role="group" aria-label="Граф общения агентов: ${g.nodes.length} чатов, ${g.links.length} пар">
      ${g.links.slice().reverse().map((l) => { const a = by.get(l.a), b = by.get(l.b), c = common(a, b); const at = `x1="${f(a.x)}" y1="${f(a.y)}" x2="${f(b.x)}" y2="${f(b.y)}"`;
        return `<g class="g-link" data-l="${l.a}:${l.b}"><line class="hit" ${at}/><line class="ln ${c ? 'gs' + slot(c) : ''}" ${at} stroke-width="${f(1.5 + 8 * Math.sqrt(l.n / lmax))}"/></g>`; }).join('')}
      ${ps.map((p) => `<g class="g-node ${p.alive ? '' : 'gone'}" data-n="${p.thread}" tabindex="0" role="button" aria-label="${esc(p.name)}, сообщений: ${p.count}"><circle class="hit" cx="${f(p.x)}" cy="${f(p.y)}" r="${f(Math.max(20, p.r + 6))}"/>
        <circle class="dot gs${slot(p.groups[0])}" cx="${f(p.x)}" cy="${f(p.y)}" r="${f(p.r)}"/><text x="${f(p.x)}" y="${f(p.y + p.r + 13)}" text-anchor="middle">${esc(p.label)}</text></g>`).join('')}
    </svg><div class="graph-tip" id="gtip" hidden></div></div>
    <div class="graph-legend">${g.groups.filter((x) => g.nodes.some((n) => n.groups.includes(x.id))).map((x) => `<span><i class="gs${slot(x.id)}"></i>${esc(x.name)}</span>`).join('')}<span><i class="gs0"></i>без группы</span>${g.nodes.some((n) => !n.alive) ? '<span><i class="gone"></i>не на связи</span>' : ''}<span class="muted">толще линия — чаще пишут</span></div>
    <div id="glist"></div>
    ${g.silent.length ? `<p class="muted graph-note">Живые, но ни с кем не переписывались: ${g.silent.map((x) => esc(shortName(x.name, 30))).join(', ')}.</p>` : ''}
    <p class="muted graph-note">Группы, доверие и пауза — в <a href="#/admin" id="gadmin">админке, вкладка «Агенты»</a>.</p>`;
  document.getElementById('gadmin').onclick = () => { S.adminTab = 'agents'; save('adminTab', 'agents'); };
  const box = document.getElementById('gsvg'), tip = document.getElementById('gtip');
  const pick = (t) => { S.graphSel = S.graphSel === t ? null : t; haptic(); graphSelect(); };
  box.onclick = (e) => {
    const n = e.target.closest('[data-n]'), l = e.target.closest('[data-l]');
    if (n) pick(+n.dataset.n); else if (l) pairSheet(...l.dataset.l.split(':').map(Number)); else if (S.graphSel) pick(S.graphSel);
  };
  box.onkeydown = (e) => { const n = e.target.closest('[data-n]'); if (n && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); pick(+n.dataset.n); } };
  box.onpointermove = (e) => {
    if (e.pointerType !== 'mouse') return;
    const n = e.target.closest('[data-n]'), l = e.target.closest('[data-l]');
    if (!n && !l) { tip.hidden = true; return; }
    if (n) { const p = by.get(+n.dataset.n); tip.textContent = `${p.name} · ${p.count} сообщ.${p.alive ? '' : ' · не на связи'}`; }
    else { const x = g.links.find((y) => `${y.a}:${y.b}` === l.dataset.l); tip.textContent = `${cutText(S.graphNames.get(x.a), 24)} ↔ ${cutText(S.graphNames.get(x.b), 24)} · ${x.n} сообщ.`; }
    tip.hidden = false;
    const r = box.getBoundingClientRect(), left = e.clientX - r.left;
    tip.style.left = Math.max(0, Math.min(r.width - tip.offsetWidth, left - tip.offsetWidth / 2)) + 'px';
    tip.style.top = Math.max(0, e.clientY - r.top - tip.offsetHeight - 12) + 'px';
  };
  box.onpointerleave = () => { tip.hidden = true; };
  graphSelect();
}

// Выбран чат — остальное бледнеет, список ниже показывает только его пары.
function graphSelect() {
  const g = S.graph, sel = S.graphSel, svgEl = document.getElementById('gsvg'), list = document.getElementById('glist');
  if (!svgEl || !list) return;
  const near = new Set(g.links.filter((l) => l.a === sel || l.b === sel).flatMap((l) => [l.a, l.b]));
  svgEl.classList.toggle('picked', !!sel);
  svgEl.querySelectorAll('[data-n]').forEach((n) => { n.classList.toggle('on', near.has(+n.dataset.n)); n.classList.toggle('me', +n.dataset.n === sel); n.setAttribute('aria-pressed', +n.dataset.n === sel); });
  svgEl.querySelectorAll('[data-l]').forEach((l) => l.classList.toggle('on', l.dataset.l.split(':').includes(String(sel))));
  const nm = S.graphNames, full = new Map(g.nodes.map((n) => [n.thread, n.name]));
  const links = sel ? g.links.filter((l) => l.a === sel || l.b === sel) : g.links;
  const row = (l) => { const [x, y] = l.b === sel ? [l.b, l.a] : [l.a, l.b]; return `<button class="graph-row" data-p="${l.a}:${l.b}"><span class="grow">${sel ? esc(cutText(nm.get(y), 60)) : `${esc(cutText(nm.get(x), 26))} ↔ ${esc(cutText(nm.get(y), 26))}`}</span><b>${l.n}</b><span class="muted">${esc(ago(l.last))}</span></button>`; };
  const cut = sel || S.graphAll ? links : links.slice(0, 10);
  list.innerHTML = `<div class="graph-list-head"><h4>${sel ? esc(full.get(sel)) : 'Пары'}</h4>${sel ? `<a class="btn" href="#/t/${sel}">Открыть чат</a>` : ''}</div>
    <div class="graph-rows">${cut.map(row).join('')}</div>${links.length > cut.length ? `<button class="btn" id="gmore">Показать все ${links.length}</button>` : ''}`;
  list.querySelectorAll('[data-p]').forEach((b) => b.onclick = () => pairSheet(...b.dataset.p.split(':').map(Number)));
  const more = document.getElementById('gmore');
  if (more) more.onclick = () => { S.graphAll = true; graphSelect(); };
}

async function pairSheet(a, b) {
  try { drawPair(await api(`/api/graph/${a}/${b}`)); } catch (e) { toast(e.message); }
}
function drawPair(p) {
  const RULES = [['', 'как обычно'], ['allow', 'разрешать'], ['ask', 'спрашивать'], ['deny', 'запрещать']];
  const now = (d) => (d.action === 'deny' ? '⛔ запрещено' : d.action === 'allow' ? `✅ без карточек: ${d.how}` : d.paused ? '⏸ пауза, через тебя' : '✋ через тебя');
  const nm = { [p.dirs[0].from]: p.dirs[0].fromName, [p.dirs[0].to]: p.dirs[0].toName };
  const root = document.getElementById('sheet-root');
  root.innerHTML = `<div class="scrim" id="scrim"><div class="sheet pair-sheet" role="dialog" aria-label="Переписка пары"><div class="grip"></div>
    <h3>${esc(shortName(nm[p.a], 30))} ↔ ${esc(shortName(nm[p.b], 30))}</h3>
    ${p.dirs.map((d, i) => `<label class="pair-dir"><span class="grow">${esc(shortName(d.fromName, 22))} → ${esc(shortName(d.toName, 22))}<small>${esc(now(d))}</small></span>
      <select data-dir="${i}">${RULES.map(([v, l]) => `<option value="${v}" ${(d.rule || '') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>`).join('')}
    <div class="pair-items">${p.items.length ? p.items.map((m) => `<article><header><b>${esc(shortName(nm[m.from], 26))}</b> <span class="muted">${m.id ? '#' + m.id + ' · ' : ''}${esc(m.conf || (m.done ? '' : m.status))}${m.conf || !m.done ? ' · ' : ''}${esc(dayLabel(m.ts))} ${hhmm(m.ts)}</span></header>
      <div class="pair-text">${linkify(m.text || '')}</div>${m.answer ? `<div class="answer"><div class="pair-text"><b>Ответ:</b> ${linkify(m.answer)}</div></div>` : ''}</article>`).join('') : '<p class="muted">Переписки ещё не было.</p>'}</div>
  </div></div>`;
  document.getElementById('scrim').onclick = (e) => { if (e.target.id === 'scrim') closeSheet(); };
  root.querySelectorAll('.pair-text').forEach((t) => t.onclick = (e) => { if (!e.target.closest('a')) t.classList.toggle('open'); });
  root.querySelectorAll('[data-dir]').forEach((s) => s.onchange = async () => {
    const d = p.dirs[+s.dataset.dir];
    try { drawPair(await api('/api/admin/pair-rule', { body: { from: d.from, to: d.to, action: s.value || null } })); toast('Сохранено'); } catch (e) { toast(e.message); drawPair(p); }
  });
}

// --- админка -----------------------------------------------------------------------------
const TABS = [['overview', 'Обзор'], ['telegram', 'Telegram'], ['routes', 'Прокси'], ['agents', 'Агенты'], ['logs', 'Логи']];

async function renderAdmin() {
  document.title = 'Админка · Switchboard';
  $app.innerHTML = h`<header class="bar">
      ${raw(inTelegram ? '' : `<a class="icon-btn" href="#/" aria-label="Назад">${svg.back}</a>`)}
      <h1>Админка</h1>
    </header>
    <div class="tabs" role="tablist">${raw(TABS.map(([k, l]) => `<button class="tab" role="tab" data-t="${k}" aria-selected="${S.adminTab === k}">${l}</button>`).join(''))}</div>
    <div class="panel" id="panel"><div class="empty">Загрузка…</div></div>`;
  $app.querySelectorAll('.tab').forEach((b) => b.onclick = () => { S.adminTab = b.dataset.t; save('adminTab', S.adminTab); renderAdmin(); });
  try {
    S.ov = await api('/api/admin/overview');
    ({ overview: adminOverview, telegram: adminTelegram, routes: adminRoutes, agents: adminAgents, logs: adminLogs }[S.adminTab] || adminOverview)();
  } catch (e) { document.getElementById('panel').innerHTML = `<div class="card err">${esc(e.message)}</div>`; }
}
const panel = () => document.getElementById('panel');
const kv = (rows) => `<dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`;
const okbad = (ok, text) => `<span class="${ok ? 'ok' : 'bad'}">${esc(text)}</span>`;

function adminOverview() {
  const o = S.ov;
  const p = o.poller;
  panel().innerHTML = `
    <div class="card"><h4>Сервис</h4>${kv([
      ['Версия', esc(o.service.version)], ['Работает', esc(ago(o.service.started) + ' (pid ' + o.service.pid + ')')],
      ['Адрес', `<span class="mono">${esc(o.service.host)}:${esc(o.service.port)}</span>`],
      ['Поллер', p.running ? okbad(p.lastOk && Date.now() / 1000 - p.lastOk < 120, 'последний ok ' + (p.lastOk ? ago(p.lastOk) : '—')) + (p.lastError ? `<br><small class="bad">${esc(p.lastError)}</small>` : '') : okbad(false, 'остановлен')],
      ['Маршрут', esc(o.route || '—')],
      ['Очередь', `${o.outbox.pending} ждут · ${o.outbox.failed24h} не доставлено за сутки`],
      ['Диспетчер', o.dispatcher.online ? okbad(true, 'на связи' + (o.dispatcher.title ? ' · ' + o.dispatcher.title : '')) : okbad(false, 'не на связи')],
      ['Код', `<span class="mono">${esc(o.service.root)}</span>`],
    ])}
    <div class="btns" style="margin-top:12px"><button class="btn" id="doc">Диагностика</button><button class="btn" id="retry">Повторить очередь</button><button class="btn danger" id="restart">Перезапустить</button><button class="btn" id="logout">Выйти</button></div></div>
    <div class="card" id="doctor" hidden></div>
    <div class="card"><h4>Публичный адрес и Mini App</h4>
      <label class="field"><span>Публичный URL (https, на который ты привяжешь домен)</span><input id="pub" placeholder="https://board.example.com" value="${esc(o.settings.public_url || '')}"></label>
      <label class="field"><span>Short name Mini App (BotFather → /newapp, URL = публичный адрес)</span><input id="short" placeholder="board" value="${esc(o.settings.miniapp_short_name || '')}"></label>
      <div class="btns"><button class="btn primary" id="savepub">Сохранить</button><button class="btn" id="post">Кнопка пульта в группу</button><button class="btn" id="menuBtn">Кнопка в ЛС бота</button></div>
      <p class="muted" style="font-size:12.5px">В группах Telegram открывает Mini App только по ссылке t.me/бот/имя — поэтому для группы нужна регистрация в BotFather.</p></div>
    <div class="card"><h4>Пароль веба</h4><label class="field"><span>Новый пароль (от 8 символов)</span><input id="pw" type="password" autocomplete="new-password"></label><button class="btn" id="setpw">Сменить</button></div>`;
  document.getElementById('doc').onclick = runDoctor;
  document.getElementById('retry').onclick = () => api('/api/admin/outbox/retry', { body: {} }).then(() => toast('Повторяю'));
  document.getElementById('restart').onclick = async () => { if (!(await ask('Перезапустить сервис? Агенты переподключатся сами.'))) return; await api('/api/admin/restart', { body: {} }); toast('Перезапуск…'); setTimeout(() => location.reload(), 3500); };
  document.getElementById('logout').onclick = () => logout();
  document.getElementById('savepub').onclick = () => saveSettings({ public_url: document.getElementById('pub').value.trim(), miniapp_short_name: document.getElementById('short').value.trim() });
  document.getElementById('post').onclick = () => api('/api/admin/miniapp/post', { body: {} }).then((r) => toast('Отправил: ' + r.link)).catch((e) => toast(e.message));
  document.getElementById('menuBtn').onclick = () => api('/api/admin/miniapp/menu', { body: {} }).then(() => toast('Кнопка «Пульт» в ЛС бота установлена')).catch((e) => toast(e.message));
  document.getElementById('setpw').onclick = () => api('/api/admin/password', { body: { password: document.getElementById('pw').value } }).then(() => toast('Пароль сменён')).catch((e) => toast(e.message));
}

async function runDoctor() {
  const el = document.getElementById('doctor');
  el.hidden = false;
  el.innerHTML = '<h4>Диагностика</h4><p class="muted">Проверяю…</p>';
  try {
    const r = await api('/api/admin/doctor', { body: {} });
    el.innerHTML = '<h4>Диагностика</h4><ul class="checks">' + r.checks.map((c) => `<li><span>${{ pass: '✅', warn: '⚠️', fail: '❌' }[c.level]}</span><span>${esc(c.msg)}</span></li>`).join('') + '</ul>';
  } catch (e) { el.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}

async function saveSettings(obj) {
  try { S.ov = await api('/api/admin/settings', { method: 'PUT', body: obj }); toast('Сохранено'); } catch (e) { toast(e.message); }
}

function adminTelegram() {
  const o = S.ov;
  panel().innerHTML = `
    <div class="card"><h4>Бот и группа</h4>${kv([
      ['Бот', o.bot ? '@' + esc(o.bot.username) : '—'],
      ['Группа', esc(o.chat.title || '') + ` <span class="mono">${esc(o.chat.id)}</span>`],
      ['Темы', o.chat.is_forum === undefined ? '—' : o.chat.is_forum ? okbad(true, 'включены') : okbad(false, 'выключены')],
    ])}
      <label class="field" style="margin-top:12px"><span>ID супергруппы</span><input id="chatid" class="mono" value="${esc(o.chat.id || '')}"></label>
      <button class="btn" id="savechat">Сменить группу</button></div>
    <div class="card"><h4>Кто может управлять агентами</h4>
      <label class="field"><span>Telegram user id через запятую (пусто — любой участник группы)</span><textarea id="allow" rows="2" class="mono">${esc(o.allowlist.join(', '))}</textarea></label>
      <button class="btn primary" id="saveallow">Сохранить</button></div>
    <div class="card"><h4>Поведение в группе</h4>
      <label class="check"><input type="checkbox" id="bubbles" ${o.settings.status_bubbles !== false ? 'checked' : ''}>Статус-пузыри ⏳ / ✍️ / ✅ под сообщениями</label>
      <label class="check"><input type="checkbox" id="mirror" ${o.settings.legacy_mirror === true ? 'checked' : ''}>Дублировать входящие в старый spool.jsonl (только для отката; там видны все чаты)</label>
      <label class="field"><span>Файлы от агента больше скольких МБ слать кнопкой в Mini App, а не в группу</span><input id="bigmb" type="number" min="1" max="50" value="${esc(o.settings.big_file_mb ?? 20)}"></label>
      <button class="btn" id="savebeh">Сохранить</button></div>`;
  document.getElementById('savechat').onclick = () => api('/api/admin/chat', { method: 'PUT', body: { id: document.getElementById('chatid').value } }).then((r) => { S.ov = r; toast('Группа сменена'); adminTelegram(); }).catch((e) => toast(e.message));
  document.getElementById('saveallow').onclick = () => api('/api/admin/allowlist', { method: 'PUT', body: { ids: document.getElementById('allow').value.split(/[\s,]+/).filter(Boolean) } }).then((r) => { S.ov = r; toast('Сохранено'); }).catch((e) => toast(e.message));
  document.getElementById('savebeh').onclick = () => saveSettings({ status_bubbles: document.getElementById('bubbles').checked, legacy_mirror: document.getElementById('mirror').checked, big_file_mb: +document.getElementById('bigmb').value || 20 });
}

function adminRoutes() {
  const o = S.ov;
  S.routesDraft = o.routes.map((r) => ({ id: r.id, label: r.label, url: r.url, enabled: r.enabled !== false }));
  const tu = o.tunnel;
  const draw = () => {
    panel().innerHTML = `
      <div class="card"><h4>Маршруты до Telegram</h4>
        <p class="muted" style="font-size:12.5px;margin-top:0">Идут по порядку: первый здоровый используется, при сетевой ошибке запрос сразу повторяется следующим. Форматы: socks5h://user:pass@host:port, http://host:port, пусто = напрямую.</p>
        ${S.routesDraft.map((r, i) => {
          const live = o.routes.find((x) => x.id === r.id) || {};
          const st = live.ok ? `<span class="ok">ok ${live.latency} мс</span>` : live.ok === false ? `<span class="bad" title="${esc(live.error || '')}">ошибка</span>` : '<span class="muted">—</span>';
          return `<div class="route"><input type="checkbox" data-en="${i}" ${r.enabled ? 'checked' : ''} aria-label="включён">
            <div><input class="mono" data-lb="${i}" value="${esc(r.label)}" style="width:100%;border:0;background:transparent;font-weight:600;padding:0">
              <input class="u" data-u="${i}" value="${esc(r.url)}" placeholder="(напрямую)" style="width:100%;border:0;background:transparent;padding:2px 0"></div>
            <div class="st">${st}<br><button class="btn" data-test="${i}" style="padding:3px 8px;font-size:12px">тест</button> <button class="btn" data-up="${i}" style="padding:3px 8px;font-size:12px">↑</button> <button class="btn danger" data-del="${i}" style="padding:3px 8px;font-size:12px">✕</button></div></div>`;
        }).join('')}
        <div class="btns" style="margin-top:10px"><button class="btn" id="add">+ Маршрут</button><button class="btn primary" id="saveroutes">Сохранить</button></div></div>
      <div class="card"><h4>SSH-туннель (замена tunnel.sh)</h4>
        ${kv([['Состояние', esc(tu.state) + (tu.pid ? ` (pid ${tu.pid})` : '')], ['Перезапусков', esc(tu.restarts)]])}
        <label class="check" style="margin-top:10px"><input type="checkbox" id="tuen" ${tu.config.enabled ? 'checked' : ''}>Держать туннель (ssh -D)</label>
        <label class="field"><span>Сервер</span><input id="tuhost" class="mono" value="${esc(tu.config.host)}"></label>
        <label class="field"><span>Ключ</span><input id="tukey" class="mono" value="${esc(tu.config.key)}"></label>
        <label class="field"><span>Локальный SOCKS-порт</span><input id="tuport" type="number" value="${esc(tu.config.port)}"></label>
        <div class="btns"><button class="btn primary" id="savetu">Сохранить</button><button class="btn" id="rtu">Переподключить</button></div>
        ${tu.log.length ? `<div class="logs" style="margin-top:10px;max-height:200px">${esc(tu.log.join('\n'))}</div>` : ''}</div>`;
    const p = panel();
    p.querySelectorAll('[data-en]').forEach((x) => x.onchange = () => (S.routesDraft[+x.dataset.en].enabled = x.checked));
    p.querySelectorAll('[data-lb]').forEach((x) => x.oninput = () => (S.routesDraft[+x.dataset.lb].label = x.value));
    p.querySelectorAll('[data-u]').forEach((x) => x.oninput = () => (S.routesDraft[+x.dataset.u].url = x.value));
    p.querySelectorAll('[data-del]').forEach((x) => x.onclick = () => { S.routesDraft.splice(+x.dataset.del, 1); draw(); });
    p.querySelectorAll('[data-up]').forEach((x) => x.onclick = () => { const i = +x.dataset.up; if (i > 0) { [S.routesDraft[i - 1], S.routesDraft[i]] = [S.routesDraft[i], S.routesDraft[i - 1]]; draw(); } });
    p.querySelectorAll('[data-test]').forEach((x) => x.onclick = async () => {
      const r = S.routesDraft[+x.dataset.test];
      x.textContent = '…';
      const live = o.routes.find((y) => y.id === r.id);
      const body = live && live.url === r.url ? { id: r.id } : { url: r.url };
      const res = await api('/api/admin/routes/test', { body }).catch((e) => ({ ok: false, error: e.message }));
      toast(res.ok ? `ok, ${res.latency} мс` : `ошибка: ${res.error}`);
      x.textContent = 'тест';
    });
    document.getElementById('add').onclick = () => { S.routesDraft.push({ id: '', label: 'Новый', url: 'socks5h://127.0.0.1:1080', enabled: true }); draw(); };
    document.getElementById('saveroutes').onclick = () => api('/api/admin/routes', { method: 'PUT', body: { routes: S.routesDraft } }).then((r) => { S.ov = r; toast('Сохранено'); adminRoutes(); }).catch((e) => toast(e.message));
    document.getElementById('savetu').onclick = () => api('/api/admin/tunnel', { method: 'PUT', body: {
      enabled: document.getElementById('tuen').checked, host: document.getElementById('tuhost').value.trim(),
      key: document.getElementById('tukey').value.trim(), port: +document.getElementById('tuport').value } }).then((r) => { S.ov = r; toast('Сохранено'); setTimeout(renderAdmin, 3500); }).catch((e) => toast(e.message));
    document.getElementById('rtu').onclick = () => api('/api/admin/tunnel/restart', { body: {} }).then(() => { toast('Переподключаю'); setTimeout(renderAdmin, 3500); });
  };
  draw();
}

// Группы, доверие и пауза: каждое нажатие сохраняется сразу.
function drawGroups(r) {
  const el = document.getElementById('groups');
  if (!el) return;
  el.classList.remove('muted');
  const alive = r.chats;
  const nm = (th) => { const t = S.topics.get(th); return t ? t.base || t.name : 'чат ' + th; };
  const chatsFor = (g) => [...new Set([...g.members, ...alive.map((t) => t.thread)])];
  el.innerHTML = `<label class="check"><input type="checkbox" id="gpause" ${r.paused ? 'checked' : ''}>Пауза: все запросы ждут меня</label>
    ${r.groups.map((g) => `<div class="group" data-g="${g.id}"><div class="group-head"><input value="${esc(g.name)}" maxlength="40" aria-label="Название группы" data-gname><button class="btn danger" data-gdel>Удалить</button></div>
      <div class="group-chats">${chatsFor(g).map((t) => `<button class="chip" aria-pressed="${g.members.includes(t)}" data-gm="${t}">${esc(nm(t))}</button>`).join('')}</div></div>`).join('')}
    <div class="btns"><button class="btn" id="gnew">+ Группа</button></div>
    <h5 class="group-sub">Доверие: пишет кому угодно без карточек</h5>
    ${r.trusts.map((t) => `<div class="route" style="grid-template-columns:1fr auto"><div>${esc(t.name)}<div class="u">${t.until ? 'до ' + new Date(t.until * 1000).toLocaleString('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'пока не отменишь'}</div></div><button class="btn danger" data-untrust="${t.thread}">Снять</button></div>`).join('')}
    <div class="trust-add"><select id="tchat" aria-label="Чат"><option value="">Выбери чат…</option>${alive.map((t) => `<option value="${t.thread}">${esc(nm(t.thread))}</option>`).join('')}</select>
      <select id="tkind" aria-label="Срок"><option value="t1h">на час</option><option value="t1d">на сутки</option><option value="tinf">пока не отменю</option></select><button class="btn" id="tadd">Доверять</button></div>`;
  const save = (body, ok = 'Сохранено') => api('/api/admin/groups', { body }).then((x) => { drawGroups(x); toast(ok); }).catch((e) => { toast(e.message); drawGroups(r); });
  document.getElementById('gpause').onchange = (e) => save({ act: 'pause', on: e.target.checked }, e.target.checked ? 'Все запросы ждут тебя' : 'Пауза снята');
  document.getElementById('gnew').onclick = () => save({ act: 'create', name: '' }, 'Группа создана, отметь чаты');
  document.getElementById('tadd').onclick = () => { const v = +document.getElementById('tchat').value; if (v) save({ act: 'trust', thread: v, kind: document.getElementById('tkind').value }); else toast('Выбери чат'); };
  el.querySelectorAll('[data-untrust]').forEach((b) => b.onclick = () => save({ act: 'trust', thread: +b.dataset.untrust, kind: null }, 'Доверие снято'));
  el.querySelectorAll('[data-g]').forEach((box) => {
    const id = +box.dataset.g, inp = box.querySelector('[data-gname]');
    inp.onchange = () => save({ act: 'rename', id, name: inp.value });
    box.querySelector('[data-gdel]').onclick = () => { if (confirm(`Удалить группу «${inp.value}»? Её чаты снова будут писать друг другу через тебя.`)) save({ act: 'remove', id }, 'Группа удалена'); };
    box.querySelectorAll('[data-gm]').forEach((b) => b.onclick = () => save({ act: 'member', id, thread: +b.dataset.gm, on: b.getAttribute('aria-pressed') !== 'true' }));
  });
}

function adminAgents() {
  const o = S.ov;
  const s = o.settings;
  panel().innerHTML = `
    <div class="card"><h4>Диспетчер «▶ Запустить»</h4>
      ${kv([['Состояние', o.dispatcher.online ? okbad(true, 'на связи') : okbad(false, 'не на связи')], ['Сессия', esc(o.dispatcher.title || o.dispatcher.session || '—')], ['Последний контакт', esc(o.dispatcher.last ? ago(o.dispatcher.last) : '—')]])}
      <p class="muted" style="font-size:12.5px">Диспетчер — отдельная сессия в Claude app со скиллом <b>/tg-dispatcher</b>. Она ждёт заявки и пересылает спящей сессии сообщение «продолжай» — агент просыпается в своём окне приложения.</p></div>
    <div class="card"><h4>Автозапуск</h4>
      <label class="check"><input type="checkbox" id="awall" ${s.auto_wake_all ? 'checked' : ''}>Будить агентов автоматически во всех топиках</label>
      <label class="field"><span>Через сколько секунд после сообщения будить, если агент не слушает</span><input id="awdelay" type="number" min="20" value="${esc(s.auto_wake_delay ?? 90)}"></label>
      <p class="muted" style="font-size:12.5px">Для отдельного топика можно включить/выключить в его меню. Не чаще раза в 5 минут на топик.</p>
      <label class="field"><span>Текст, который получает разбуженная сессия ({name}, {thread}, {unread}, {owed})</span><textarea id="wprompt" rows="4" placeholder="по умолчанию">${esc(s.wake_prompt || '')}</textarea></label>
      <button class="btn primary" id="saveaw">Сохранить</button></div>
    <div class="card"><h4>Группы агентов</h4>
      <p class="muted" style="font-size:12.5px;margin-top:0">Внутри группы агенты пишут друг другу без карточек, наружу — через тебя.</p>
      <div id="groups" class="muted">Загрузка…</div></div>
    <div class="card"><h4>Агент → агент: правила</h4>
      <p class="muted" style="font-size:12.5px;margin-top:0">Для отдельных пар. «Запрещать» и «спрашивать» для пары сильнее группы и доверия. Без правил, группы и доверия запрос приходит тебе на разрешение.</p>
      <div id="rules"></div>
      <div class="btns" style="margin-top:8px"><button class="btn" id="addrule">+ Правило</button><button class="btn primary" id="saverules">Сохранить</button></div></div>
    <div class="card"><h4>Открытые диалоги агентов</h4><div id="dialogs" class="muted">Загрузка…</div></div>
    <div class="card"><h4>Агент → агент: журнал</h4><div id="relaylog" class="muted">Загрузка…</div></div>
    <div class="card"><h4>Попытки выйти за свой топик</h4><div id="audit" class="muted">Загрузка…</div></div>
    <div class="card"><h4>Сессии Claude app</h4><div id="dsess" class="muted">Загрузка…</div></div>`;
  api('/api/relays').then((r) => {
    const opts = (v) => `<option value="*" ${v === '*' ? 'selected' : ''}>любой</option>` + [...S.topics.values()].filter((t) => t.status === 'open')
      .map((t) => `<option value="${t.thread}" ${v === t.thread ? 'selected' : ''}>${esc(t.base || t.name)}</option>`).join('');
    drawGroups(r);
    const ACT = { allow: 'разрешать', ask: 'спрашивать', deny: 'запрещать' };
    let rules = r.rules.slice();
    const draw = () => {
      document.getElementById('rules').innerHTML = rules.length ? rules.map((x, i) => `<div class="rule"><select data-rf="${i}">${opts(x.from)}</select><span>→</span><select data-rt="${i}">${opts(x.to)}</select>
        <select data-ra="${i}">${Object.entries(ACT).map(([k, l]) => `<option value="${k}" ${x.action === k ? 'selected' : ''}>${l}</option>`).join('')}</select><button class="btn danger" data-rx="${i}">✕</button></div>`).join('') : '<span class="muted">правил нет — всё через тебя</span>';
      const val = (v) => (v === '*' ? '*' : +v);
      document.querySelectorAll('[data-rf]').forEach((s) => s.onchange = () => (rules[+s.dataset.rf].from = val(s.value)));
      document.querySelectorAll('[data-rt]').forEach((s) => s.onchange = () => (rules[+s.dataset.rt].to = val(s.value)));
      document.querySelectorAll('[data-ra]').forEach((s) => s.onchange = () => (rules[+s.dataset.ra].action = s.value));
      document.querySelectorAll('[data-rx]').forEach((b) => b.onclick = () => { rules.splice(+b.dataset.rx, 1); draw(); });
    };
    draw();
    document.getElementById('addrule').onclick = () => { rules.push({ from: '*', to: '*', action: 'ask' }); draw(); };
    document.getElementById('saverules').onclick = () => api('/api/admin/relay-rules', { method: 'PUT', body: { rules } }).then((x) => { rules = x.rules; draw(); toast('Сохранено'); }).catch((e) => toast(e.message));
    const act = (r.dialogs || []).filter((d) => d.status === 'active');
    document.getElementById('dialogs').innerHTML = act.length ? act.map((d) => `<div class="route" style="grid-template-columns:1fr auto"><div><b>${esc(d.aName)}</b> ↔ <b>${esc(d.bName)}</b> <span class="muted">#${d.id}</span><div class="u">${d.remaining != null ? 'осталось ' + d.remaining + ' сообщ.' : 'до ' + new Date(d.expires * 1000).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })}</div></div><div class="st"><button class="btn danger" data-dend="${d.id}">Закрыть</button></div></div>`).join('') : 'нет';
    document.querySelectorAll('[data-dend]').forEach((b) => b.onclick = () => api(`/api/dialogs/${b.dataset.dend}/end`, { body: {} }).then(() => { toast('Диалог закрыт'); adminAgents(); }).catch((e) => toast(e.message)));
    const ST = { pending_send: '📤 ждёт «Отправить»', pending_accept: '📥 ждёт «Принять»', delivered: '📨 доставлено', pending_reply: '↩️ ответ ждёт «Передать»', answered: '✅ ответил', reply_rejected: '🚫 ответ не передан', rejected: '❌ отклонено', cancelled: '↩️ отозван агентом' };
    document.getElementById('relaylog').innerHTML = r.relays.length ? r.relays.slice(0, 40).map((x) => `<div class="route" style="grid-template-columns:1fr auto"><div><b>${esc(x.fromName)}</b> → <b>${esc(x.toName)}</b> <span class="muted">#${x.id}</span><div class="u">${esc(x.text.slice(0, 160))}</div>${x.answer ? `<div class="u">↩ ${esc(x.answer.slice(0, 160))}</div>` : ''}</div><div class="st">${ST[x.status] || esc(x.status)}<br><span class="muted">${esc(ago(x.created))}</span></div></div>`).join('') : 'пока пусто';
  }).catch((e) => { document.getElementById('relaylog').textContent = e.message; });
  api('/api/admin/audit').then((r) => {
    const KIND = { 'cross-topic': 'чужой топик', 'no-session': 'без сессии', 'session-spoof': 'подмена сессии', 'no-topic': 'без своего топика' };
    document.getElementById('audit').innerHTML = r.audit.length ? r.audit.map((a) => `<div class="route" style="grid-template-columns:1fr auto"><div><b>${esc(KIND[a.kind] || a.kind)}</b> · ${esc(a.title || a.ownName || a.session || '—')} → ${esc(a.name || a.thread || '—')}<div class="u">${esc(a.detail || '')}</div></div><div class="st muted">${esc(ago(a.ts))}</div></div>`).join('') : 'пусто — никто не лез';
  }).catch((e) => { document.getElementById('audit').textContent = e.message; });
  document.getElementById('saveaw').onclick = () => saveSettings({ auto_wake_all: document.getElementById('awall').checked, auto_wake_delay: +document.getElementById('awdelay').value || 90, wake_prompt: document.getElementById('wprompt').value.trim() || null });
  api('/api/admin/desktop-sessions').then((r) => {
    const byS = new Map([...S.topics.values()].filter((t) => t.session).map((t) => [t.session, t]));
    document.getElementById('dsess').innerHTML = r.sessions.slice(0, 40).map((x) => {
      const t = byS.get(x.cliId);
      return `<div class="route" style="grid-template-columns:1fr auto"><div><b>${esc(x.title || '(без названия)')}</b>${x.archived ? ' <span class="muted">· архив</span>' : ''}<div class="u">${esc(x.cwd || '')}</div></div>
        <div class="st">${t ? `<a href="#/t/${t.thread}">топик</a>` : '<span class="muted">без топика</span>'}<br><span class="muted">${esc(ago(x.lastActivity))}</span></div></div>`;
    }).join('') || 'нет';
  }).catch((e) => { document.getElementById('dsess').textContent = e.message; });
}

async function adminLogs() {
  panel().innerHTML = `<div class="card"><div class="btns" style="margin-bottom:10px"><button class="btn" data-l="">Все</button><button class="btn" data-l="warn">Предупреждения</button><button class="btn" data-l="error">Ошибки</button></div><div class="logs" id="logs">Загрузка…</div></div>
    <div class="card"><h4>Исходящая очередь</h4><div id="ob" class="muted">…</div></div>`;
  const loadLogs = async (level) => {
    const r = await api(`/api/admin/logs?n=400${level ? '&level=' + level : ''}`);
    const el = document.getElementById('logs');
    el.innerHTML = r.logs.map(logLine).join('\n');
    el.scrollTop = el.scrollHeight;
  };
  panel().querySelectorAll('[data-l]').forEach((b) => b.onclick = () => loadLogs(b.dataset.l));
  loadLogs('');
  const ob = await api('/api/admin/outbox');
  document.getElementById('ob').innerHTML = ob.pending.length
    ? ob.pending.map((j) => `<div class="mono">#${j.id} ${esc(j.method)} топик ${j.thread} · попыток ${j.attempts}${j.last_error ? ' · ' + esc(j.last_error) : ''}</div>`).join('')
    : 'пусто — всё доставлено';
}
const logLine = (l) => `<span class="${l.level}">${new Date(l.ts * 1000).toLocaleTimeString('ru')} ${esc(l.msg)}</span>`;
function appendLog(l) {
  const el = document.getElementById('logs');
  if (!el) return;
  el.insertAdjacentHTML('beforeend', '\n' + logLine(l));
  el.scrollTop = el.scrollHeight;
}

boot();
