// Плеер для пульта и страницы «поделиться»: свои контролы вместо системных, чтобы жесты
// работали одинаково везде.
//   зажать слева — 0.5×, справа — 2× (отпустил — прежняя скорость);
//   двойной тап слева / справа — ∓10 с; тап — показать/спрятать панель;
//   ⟳ — поворот на 90° (контролы поворачиваются вместе с видео — держишь телефон боком).
// Поворот есть и у картинок: makeRotatable(stage, box).

const CSS = `
.pl-stage{position:relative;overflow:hidden;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
.pl-box{position:absolute;left:50%;top:50%;width:100%;height:100%;transform:translate(-50%,-50%);transition:transform .25s ease}
.pl-box>img,.pl-box>video{width:100%;height:100%;object-fit:contain;display:block;background:transparent}
.pl-ui{position:absolute;inset:0;color:#fff;font:13px/1.2 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.pl-zones{position:absolute;inset:0;display:flex}
.pl-zone{flex:1;-webkit-tap-highlight-color:transparent;touch-action:pan-y}
.pl-zone.m{flex:.25}
.pl-center{position:absolute;left:50%;top:50%;width:68px;height:68px;margin:-34px 0 0 -34px;border:0;border-radius:50%;background:rgb(0 0 0/.45);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);color:#fff;display:grid;place-items:center;cursor:pointer;transition:opacity .2s,transform .15s}
.pl-center:active{transform:scale(.92)}
.pl-center svg{width:30px;height:30px}
.pl-spin{position:absolute;left:50%;top:50%;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;border:3px solid rgb(255 255 255/.25);border-top-color:#fff;animation:pl-spin .8s linear infinite;pointer-events:none;display:none}
.pl.waiting .pl-spin{display:block}
.pl.waiting .pl-center{opacity:0}
@keyframes pl-spin{to{transform:rotate(360deg)}}
.pl-pill{position:absolute;top:14px;left:50%;transform:translate(-50%,-8px);padding:6px 12px;border-radius:999px;background:rgb(0 0 0/.6);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);font-weight:600;letter-spacing:.02em;opacity:0;transition:opacity .15s,transform .15s;pointer-events:none;white-space:nowrap}
.pl-pill.on{opacity:1;transform:translate(-50%,0)}
.pl-ripple{position:absolute;top:50%;width:84px;height:84px;margin-top:-42px;border-radius:50%;background:rgb(255 255 255/.16);display:grid;place-items:center;font-weight:600;opacity:0;pointer-events:none;transition:opacity .25s}
.pl-ripple.l{left:12%}.pl-ripple.r{right:12%}
.pl-ripple.on{opacity:1;transition:none}
.pl-bar{position:absolute;left:0;right:0;bottom:0;padding:22px 10px calc(8px + var(--pl-safe,0px));display:flex;align-items:center;gap:6px;background:linear-gradient(transparent,rgb(0 0 0/.7));transition:opacity .2s}
.pl-bar button{border:0;background:transparent;color:#fff;min-width:36px;height:36px;border-radius:10px;display:grid;place-items:center;cursor:pointer;font:600 13px system-ui,sans-serif;padding:0 6px}
.pl-bar button:active{background:rgb(255 255 255/.15)}
.pl-bar svg{width:22px;height:22px}
.pl-time{font-variant-numeric:tabular-nums;opacity:.9;white-space:nowrap;font-size:12px}
.pl-seek{flex:1;min-width:40px;height:28px;margin:0 4px;-webkit-appearance:none;appearance:none;background:transparent;cursor:pointer;touch-action:none}
.pl-seek::-webkit-slider-runnable-track{height:4px;border-radius:2px;background:linear-gradient(90deg,#fff var(--p,0%),rgb(255 255 255/.45) var(--p,0%) var(--b,0%),rgb(255 255 255/.2) var(--b,0%))}
.pl-seek::-moz-range-track{height:4px;border-radius:2px;background:linear-gradient(90deg,#fff var(--p,0%),rgb(255 255 255/.45) var(--p,0%) var(--b,0%),rgb(255 255 255/.2) var(--b,0%))}
.pl-seek::-webkit-slider-thumb{-webkit-appearance:none;width:14px;height:14px;margin-top:-5px;border-radius:50%;background:#fff;box-shadow:0 0 0 4px rgb(255 255 255/.15)}
.pl-seek::-moz-range-thumb{width:14px;height:14px;border:0;border-radius:50%;background:#fff}
.pl.idle .pl-bar,.pl.idle .pl-center{opacity:0;pointer-events:none}
.pl-volw{position:relative;display:flex}
.pl-vol{position:absolute;bottom:44px;left:50%;transform:translateX(-50%);width:40px;height:132px;border-radius:12px;background:rgb(0 0 0/.78);display:none;align-items:center;justify-content:center}
.pl-vol.open{display:flex}
.pl-volr{width:108px;height:32px;transform:rotate(-90deg);-webkit-appearance:none;appearance:none;background:transparent;cursor:pointer;touch-action:none;margin:0}
.pl-volr::-webkit-slider-runnable-track{height:4px;border-radius:2px;background:linear-gradient(90deg,#fff var(--p,100%),rgb(255 255 255/.25) var(--p,100%))}
.pl-volr::-moz-range-track{height:4px;border-radius:2px;background:linear-gradient(90deg,#fff var(--p,100%),rgb(255 255 255/.25) var(--p,100%))}
.pl-volr::-webkit-slider-thumb{-webkit-appearance:none;width:14px;height:14px;margin-top:-5px;border-radius:50%;background:#fff}
.pl-volr::-moz-range-thumb{width:14px;height:14px;border:0;border-radius:50%;background:#fff}
.pl.idle{cursor:none}
`;

const ICON = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.6-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4.2" height="14" rx="1.2"/><rect x="13.8" y="5" width="4.2" height="14" rx="1.2"/></svg>',
  rotate: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
  full: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
  mute: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 9l4 6M21 9l-4 6"/></svg>',
  sound: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 8.5a5 5 0 0 1 0 7M19.5 6a8.5 8.5 0 0 1 0 12"/></svg>',
};
const SPEEDS = [1, 1.25, 1.5, 2, 0.5];

function injectCss() {
  if (document.getElementById('pl-css')) return;
  const s = document.createElement('style');
  s.id = 'pl-css';
  s.textContent = CSS;
  document.head.appendChild(s);
}

const fmt = (t) => {
  if (!isFinite(t)) return '0:00';
  t = Math.max(0, Math.floor(t));
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

// Поворот содержимого stage на 90° шагами: box вписывается в stage и при боковом повороте
// меняет ширину с высотой.
export function makeRotatable(stage, box) {
  injectCss();
  let deg = 0;
  const fit = () => {
    const side = deg % 180 !== 0;
    box.style.width = side ? `${stage.clientHeight}px` : '100%';
    box.style.height = side ? `${stage.clientWidth}px` : '100%';
    box.style.transform = `translate(-50%,-50%) rotate(${deg}deg)`;
  };
  const ro = new ResizeObserver(fit);
  ro.observe(stage);
  return {
    rotate() { deg += 90; fit(); return deg % 360; },
    get deg() { return deg % 360; },
    destroy() { ro.disconnect(); },
  };
}

// Видео-плеер внутри stage. src — адрес видео. Возвращает { video, destroy }.
export function mountVideo(stage, src, { autoplay = false } = {}) {
  injectCss();
  stage.classList.add('pl-stage', 'pl');
  stage.innerHTML = `<div class="pl-box"><video playsinline preload="metadata"></video>
    <div class="pl-ui">
      <div class="pl-zones"><div class="pl-zone l"></div><div class="pl-zone m"></div><div class="pl-zone r"></div></div>
      <div class="pl-ripple l">−10 с</div><div class="pl-ripple r">+10 с</div>
      <div class="pl-pill"></div><div class="pl-spin"></div>
      <button class="pl-center" aria-label="Воспроизвести">${ICON.play}</button>
      <div class="pl-bar">
        <button class="pl-play" aria-label="Воспроизвести">${ICON.play}</button>
        <span class="pl-time">0:00</span>
        <input class="pl-seek" type="range" min="0" max="1000" step="1" value="0" aria-label="Перемотка">
        <span class="pl-time pl-dur">0:00</span>
        <button class="pl-speed" aria-label="Скорость">1×</button>
        <span class="pl-volw"><button class="pl-mute" aria-label="Громкость">${ICON.sound}</button>
          <span class="pl-vol"><input class="pl-volr" type="range" min="0" max="100" step="1" value="100" aria-label="Громкость"></span></span>
        <button class="pl-rot" aria-label="Повернуть">${ICON.rotate}</button>
        <button class="pl-full" aria-label="На весь экран">${ICON.full}</button>
      </div>
    </div></div>`;
  const $ = (s) => stage.querySelector(s);
  const v = $('video'), box = $('.pl-box'), bar = $('.pl-bar'), seek = $('.pl-seek');
  const pill = $('.pl-pill'), center = $('.pl-center'), playBtn = $('.pl-play'), speedBtn = $('.pl-speed'), muteBtn = $('.pl-mute');
  v.src = src;
  const rot = makeRotatable(stage, box);

  // --- панель: прячется через 2.5 с во время воспроизведения ---
  let idleT = null;
  const wake = () => {
    stage.classList.remove('idle');
    clearTimeout(idleT);
    if (!v.paused) idleT = setTimeout(() => { stage.classList.add('idle'); stage.querySelector('.pl-vol')?.classList.remove('open'); }, 2500);
  };
  const toggle = () => (v.paused || v.ended ? v.play().catch(() => {}) : v.pause());
  const sync = () => {
    const icon = v.paused ? ICON.play : ICON.pause;
    center.innerHTML = icon; playBtn.innerHTML = icon;
    center.style.opacity = v.paused ? '' : '0';
    center.style.pointerEvents = v.paused ? '' : 'none';
    wake();
  };
  v.addEventListener('play', sync);
  v.addEventListener('pause', sync);
  v.addEventListener('ended', sync);
  v.addEventListener('waiting', () => stage.classList.add('waiting'));
  for (const e of ['playing', 'canplay', 'pause']) v.addEventListener(e, () => stage.classList.remove('waiting'));

  // --- время и перемотка ---
  let dragging = false;
  const paint = () => {
    const d = v.duration || 0;
    const p = d ? (v.currentTime / d) * 100 : 0;
    let b = 0;
    for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.5) b = Math.max(b, v.buffered.end(i));
    seek.style.setProperty('--p', p + '%');
    seek.style.setProperty('--b', (d ? (b / d) * 100 : 0) + '%');
    if (!dragging) seek.value = Math.round(p * 10);
    $('.pl-time').textContent = fmt(v.currentTime);
    $('.pl-dur').textContent = fmt(d);
  };
  v.addEventListener('timeupdate', paint);
  v.addEventListener('progress', paint);
  v.addEventListener('loadedmetadata', paint);
  seek.addEventListener('input', () => {
    dragging = true;
    if (v.duration) v.currentTime = (seek.value / 1000) * v.duration;
    seek.style.setProperty('--p', seek.value / 10 + '%');
    $('.pl-time').textContent = fmt(v.currentTime);
    wake();
  });
  seek.addEventListener('change', () => { dragging = false; });

  // --- кнопки ---
  center.onclick = (e) => { e.stopPropagation(); toggle(); };
  playBtn.onclick = toggle;
  let speedIdx = 0;
  speedBtn.onclick = () => {
    speedIdx = (speedIdx + 1) % SPEEDS.length;
    v.playbackRate = SPEEDS[speedIdx];
    speedBtn.textContent = SPEEDS[speedIdx] + '×';
    flash(SPEEDS[speedIdx] + '×');
    wake();
  };
  // Громкость: тап по динамику открывает ползунок (0 = без звука). На iPhone громкость видео
  // из страницы не меняется — там кнопка просто вкл/выкл звук.
  const volBox = $('.pl-vol'), volR = $('.pl-volr');
  const canVol = (() => { const was = v.volume; v.volume = 0.5; const ok = Math.abs(v.volume - 0.5) < 0.01; v.volume = was; return ok; })();
  if (canVol) { try { const sv = parseFloat(localStorage.getItem('pl-vol')); if (sv >= 0 && sv <= 1) v.volume = sv; } catch {} }
  const syncMute = () => {
    const silent = v.muted || v.volume === 0;
    muteBtn.innerHTML = silent ? ICON.mute : ICON.sound;
    const pct = silent ? 0 : Math.round(v.volume * 100);
    volR.value = pct;
    volR.style.setProperty('--p', pct + '%');
  };
  v.addEventListener('volumechange', syncMute);
  muteBtn.onclick = () => {
    if (!canVol) { v.muted = !v.muted; syncMute(); return wake(); }
    volBox.classList.toggle('open');
    wake();
  };
  volR.addEventListener('input', () => {
    const val = volR.value / 100;
    v.volume = val;
    v.muted = val === 0;
    try { if (val > 0) localStorage.setItem('pl-vol', String(val)); } catch {}
    syncMute();
    wake();
  });
  const closeVol = (e) => {
    if (!stage.isConnected) return document.removeEventListener('pointerdown', closeVol);
    if (!e.target.closest?.('.pl-volw')) volBox.classList.remove('open');
  };
  document.addEventListener('pointerdown', closeVol);
  $('.pl-rot').onclick = () => { rot.rotate(); wake(); };
  const fullBtn = $('.pl-full');
  const TGW = window.Telegram?.WebApp;
  if (!document.fullscreenEnabled && !document.webkitFullscreenEnabled && !v.webkitEnterFullscreen) fullBtn.remove();
  fullBtn.onclick = () => {
    if (document.fullscreenElement || document.webkitFullscreenElement) return (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    const req = stage.requestFullscreen || stage.webkitRequestFullscreen;
    if (req) req.call(stage).catch?.(() => {});
    else if (v.webkitEnterFullscreen) v.webkitEnterFullscreen(); // iPhone: только системный плеер
    else if (TGW?.requestFullscreen) TGW.requestFullscreen();
  };
  bar.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });

  // --- жесты на зонах: тап / двойной тап / удержание ---
  let pillT = null;
  function flash(text, hold = false) {
    pill.textContent = text;
    pill.classList.add('on');
    clearTimeout(pillT);
    if (!hold) pillT = setTimeout(() => pill.classList.remove('on'), 700);
  }
  const ripple = (side) => {
    const r = stage.querySelector(`.pl-ripple.${side}`);
    r.classList.add('on');
    setTimeout(() => r.classList.remove('on'), 30);
  };
  let press = null, lastTap = null, tapT = null;
  stage.querySelectorAll('.pl-zone').forEach((z) => {
    const side = z.classList.contains('l') ? 'l' : z.classList.contains('r') ? 'r' : 'm';
    z.addEventListener('contextmenu', (e) => e.preventDefault());
    z.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      const rate = v.playbackRate;
      press = { side, x: e.clientX, y: e.clientY, held: false, rate };
      if (side === 'm' || v.paused) return;
      press.timer = setTimeout(() => {
        if (!press) return;
        press.held = true;
        v.playbackRate = side === 'r' ? 2 : 0.5;
        flash(side === 'r' ? '2× ▶▶' : '◀◀ 0.5×', true);
        navigator.vibrate?.(10);
      }, 280);
    });
    z.addEventListener('pointermove', (e) => {
      if (press && !press.held && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 12) { clearTimeout(press.timer); press = null; }
    });
    const end = () => {
      if (!press) return;
      clearTimeout(press.timer);
      const p = press;
      press = null;
      if (p.held) { v.playbackRate = p.rate; pill.classList.remove('on'); return; }
      // Двойной тап по краю — перемотка; одиночный — панель (на паузе — играть).
      const now = Date.now();
      if (side !== 'm' && lastTap && lastTap.side === side && now - lastTap.t < 300) {
        clearTimeout(tapT);
        lastTap = { side, t: now };
        v.currentTime = Math.max(0, Math.min((v.duration || 0), v.currentTime + (side === 'r' ? 10 : -10)));
        ripple(side);
        return;
      }
      lastTap = { side, t: now };
      clearTimeout(tapT);
      tapT = setTimeout(() => {
        if (v.paused) toggle();
        else if (stage.classList.contains('idle')) wake();
        else { stage.classList.add('idle'); clearTimeout(idleT); }
      }, side === 'm' ? 0 : 260);
    };
    z.addEventListener('pointerup', end);
    z.addEventListener('pointercancel', () => { if (press?.held) { v.playbackRate = press.rate; pill.classList.remove('on'); } if (press) clearTimeout(press.timer); press = null; });
    z.addEventListener('pointerleave', () => { if (press?.held) end(); });
  });
  stage.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') wake(); });

  // Клавиатура (десктоп): пробел — пауза, ←/→ не трогаем (листают просмотрщик), j/l — ∓10 с.
  const onKey = (e) => {
    if (!stage.isConnected) return document.removeEventListener('keydown', onKey);
    if (e.target.closest?.('input,textarea')) return;
    if (e.key === ' ' || e.key === 'k') { e.preventDefault(); toggle(); }
    else if (e.key === 'j') v.currentTime -= 10;
    else if (e.key === 'l') v.currentTime += 10;
  };
  document.addEventListener('keydown', onKey);

  syncMute();
  sync();
  if (autoplay) v.play().catch(() => { v.muted = true; syncMute(); v.play().catch(() => {}); });
  return { video: v, rotate: () => rot.rotate(), destroy() { rot.destroy(); document.removeEventListener('keydown', onKey); document.removeEventListener('pointerdown', closeVol); v.pause(); v.removeAttribute('src'); v.load(); } };
}
