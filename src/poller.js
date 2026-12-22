// Единственный getUpdates-поллер группы (порт tg-daemon.py). Раскладывает входящие по
// топикам, качает медиа, отвечает на служебные команды, обрабатывает кнопки.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { q, now, meta, setMeta, setting } from './db.js';
import { ROOT, readEnvFile, parseIds } from './config.js';
import * as TG from './telegram.js';
import * as OB from './outbox.js';
import * as H from './hub.js';
import * as CX from './codex.js';
import * as G from './groups.js';
import * as CF from './conf.js';
import * as SH from './shares.js';
import * as GU from './guests.js';
import * as L from './log.js';

const MAX_DOWNLOAD = 20 * 1024 * 1024;
export const state = { running: false, lastPoll: 0, lastOk: 0, lastError: null, handled: 0, started: 0, progress: 0 };
let commandHooks = {};
export function setCommandHooks(h) { commandHooks = h; }

export function allowedIds() {
  const fromSettings = setting('allowed_ids');
  if (Array.isArray(fromSettings)) return new Set(fromSettings);
  return new Set(parseIds(readEnvFile().TG_ALLOWED_USER_IDS));
}

// --- разбор сообщения -----------------------------------------------------------
function utf16Slice(text, off, len) {
  const b = Buffer.from(text, 'utf16le');
  return b.subarray(off * 2, (off + len) * 2).toString('utf16le');
}

export function extractLinks(text, entities) {
  const links = [];
  if (!text || !entities) return links;
  for (const e of entities) {
    const s = utf16Slice(text, e.offset || 0, e.length || 0);
    if (e.type === 'text_link' && e.url) links.push({ text: s, url: e.url });
    else if (e.type === 'url') links.push({ text: s, url: s });
    else if (e.type === 'text_mention' && e.user) links.push({ text: s, url: `tg://user?id=${e.user.id}` });
  }
  return links;
}

async function grabMedia(fileId, tag, uid, size) {
  if (size && size > MAX_DOWNLOAD) return [null, `файл ${Math.floor(size / 1048576)} МБ — больше лимита Bot API (20 МБ), не скачан`];
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const info = await TG.call('getFile', { file_id: fileId }, { timeout: 30 });
      const fp = info.file_path || '';
      const dest = H.mediaPath(tag, uid, path.extname(fp));
      await TG.download(fp, dest);
      return [dest, null];
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  return [null, `не удалось скачать после 4 попыток: ${last?.message || last}`];
}

export function senderName(u) {
  if (!u) return '';
  return ((u.first_name || '') + (u.last_name ? ' ' + u.last_name : '')).trim() || u.username || '';
}

// uidPrefix — для лички гостя: номера сообщений там свои и не должны совпасть с файлами группы.
export async function parseMessage(m, edited = false, uidPrefix = '') {
  const mid = m.message_id;
  const uid = uidPrefix + String(mid);
  const thread = m.message_thread_id ?? '0';
  const caption = m.caption;
  const rec = { mid, thread_id: String(thread), from: senderName(m.from), ts: now() };
  if (edited) rec.edited = true;
  const links = [...extractLinks(m.text, m.entities), ...extractLinks(m.caption, m.caption_entities)];
  if (links.length) rec.links = links;

  const rt = m.reply_to_message;
  if (rt) {
    const isAnchor = 'forum_topic_created' in rt || String(rt.message_id) === String(thread);
    if (!isAnchor) {
      let rtFrom = rt.from ? (rt.from.first_name || rt.from.username || '') : '';
      if (rt.from?.is_bot) rtFrom = (rtFrom || 'bot') + ' (this agent)';
      const replyTo = { mid: rt.message_id, from: rtFrom.trim(), text: (rt.text || rt.caption || '[media/non-text]').slice(0, 200), is_bot: !!rt.from?.is_bot };
      const prior = H.inboundByMid(rt.message_id);
      if (prior) replyTo.seq = prior.seq;
      if (!rt.text) { const f = H.filesForMid(thread, rt.message_id); if (f.length) replyTo.files = f; }
      rec.reply_to = replyTo;
    }
  }
  if (m.quote?.text) rec.quote = m.quote.text;

  if (m.text != null) { rec.kind = 'text'; rec.text = m.text; return rec; }

  const media = async (obj, tag) => {
    rec.file_id = obj.file_id;
    const [p, note] = await grabMedia(obj.file_id, tag, uid, obj.file_size);
    if (p) rec.file = p;
    if (note) rec.download_note = note;
  };
  if (m.photo) {
    rec.kind = 'photo';
    await media(m.photo[m.photo.length - 1], 'photo');
    rec.caption = caption || '';
    rec.text = ('[photo] ' + (caption || '')).trim();
    if (m.media_group_id) rec.group = m.media_group_id;
    return rec;
  }
  if (m.document) {
    const d = m.document;
    rec.kind = 'document';
    rec.filename = d.file_name || 'file';
    rec.mime = d.mime_type || '';
    await media(d, 'doc');
    rec.caption = caption || '';
    rec.text = (`[document ${rec.filename}] ` + (caption || '')).trim();
    return rec;
  }
  for (const kind of ['video', 'animation']) {
    if (m[kind]) {
      const v = m[kind];
      rec.kind = kind;
      rec.filename = v.file_name || kind;
      rec.mime = v.mime_type || '';
      await media(v, kind);
      rec.caption = caption || '';
      rec.text = (`[${kind}] ` + (caption || '')).trim();
      return rec;
    }
  }
  for (const kind of ['voice', 'audio', 'video_note']) {
    if (m[kind]) {
      const v = m[kind];
      rec.kind = kind;
      await media(v, kind);
      rec.caption = caption || '';
      rec.duration = v.duration;
      rec.text = `[${kind} ${v.duration ?? '?'}s]`;
      return rec;
    }
  }
  if (m.sticker) {
    // Обычный стикер — картинка .webp, её агент и пульт видят как фото. Анимированный (.tgs —
    // Lottie) и видео (.webm) агент не откроет: в файл кладём превью-картинку, оригинал — рядом.
    const s = m.sticker;
    rec.kind = 'sticker';
    rec.text = `[sticker ${s.emoji || ''}]`.replace(' ]', ']');
    const type = s.is_animated ? 'animated' : s.is_video ? 'video' : 'static';
    rec.sticker = { emoji: s.emoji || '', type };
    if (s.set_name) { rec.sticker.set = s.set_name; rec.sticker.set_url = `https://t.me/addstickers/${s.set_name}`; }
    if (type === 'static') await media(s, 'sticker');
    else {
      const [orig, note] = await grabMedia(s.file_id, 'sticker', uid, s.file_size);
      if (orig) rec.sticker.original = orig;
      const th = s.thumbnail || s.thumb;
      if (th) {
        const [p] = await grabMedia(th.file_id, 'sticker_preview', uid, th.file_size);
        if (p) rec.file = p;
      }
      if (note && !rec.file) rec.download_note = note;
    }
    return rec;
  }
  rec.kind = 'other';
  rec.text = '[unhandled message type]';
  return rec;
}

function transcribe(rec) {
  if (!['voice', 'audio', 'video_note'].includes(rec.kind) || !rec.file) return Promise.resolve();
  state.progress = now(); // долгая расшифровка — работа, а не зависание (для сторожа)
  return new Promise((resolve) => {
    const env = readEnvFile();
    const py = setting('python', 'python');
    const p = spawn(py, [path.join(ROOT, 'tools', 'transcribe.py'), rec.file], { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    let out = '';
    const t = setTimeout(() => p.kill(), 300000);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', (e) => { rec.transcript_note = `transcription failed: ${e.message}`; clearTimeout(t); resolve(); });
    p.on('close', () => {
      clearTimeout(t);
      try {
        const j = JSON.parse(out);
        if (j.text) { rec.transcript = j.text; rec.text = `[${rec.kind}] ${j.text}`; } else rec.transcript_note = j.note || 'transcription produced no text';
      } catch { rec.transcript_note = 'transcription unavailable'; }
      void env;
      resolve();
    });
  });
}

const isContent = (m) => ['text', 'photo', 'document', 'video', 'animation', 'voice', 'audio', 'video_note', 'sticker'].some((k) => m[k] != null);

// --- служебные команды ----------------------------------------------------------
export const COMMANDS = [
  ['wake', 'Разбудить агента этого топика в Claude app'], ['wakeup', 'То же, что /wake'], ['status', 'Непрочитано / без ответа / активность'],
  ['stop', 'Остановить текущую задачу агента'], ['web', 'Открыть пульт на этом топике'], ['delete', 'Отозвать сообщение (ответом на него)'],
  ['limits', 'Лимиты агента этого топика (Claude или Codex)'], ['think', 'Режим размышления агента'], ['model', 'Модель агента'], ['share', 'Ссылка на файл (ответом на сообщение с файлом)'], ['groups', 'Группы агентов: кто кому пишет без карточек'], ['guest', 'Пустить гостя в этот чат (ссылка) / закрыть'], ['ping', 'Жив ли сервис'], ['help', 'Список команд'],
];

const HELP = '🤖 Команды:\n/ping — жив ли сервис\n/status — непрочитано / висит без ответа / последняя активность\n' +
  '/wake (/wakeup) — разбудить агента этого топика в Claude app или Codex app\n/delete — отозвать сообщение: отправь реплаем на него\n' +
  '/stop — остановить текущую задачу (агент свернётся на ближайшем шаге)\n/limits — лимиты агента этого топика (Claude или Codex) и его модель с размышлением\n/think — режим размышления агента: кнопками или /think high (low, medium, high, xhigh, max; у Codex ещё ultra)\n/model — модель агента: кнопками или /model sonnet (у Codex — /model 6.2-sol)\n/share — ссылка на один файл без входа в пульт: ответом на сообщение с файлом (/share 1 — на сутки, по умолчанию 7 дней)\n/guest — пустить гостя в этот чат: одноразовая ссылка для его лички с ботом (/guest off — закрыть всех гостей)\n/groups — группы агентов, доверие и пауза: кто кому пишет без карточек (/groups Инфра — новая группа)\n/web — открыть пульт на этом топике\n/help — это сообщение';

function controlCommand(text) {
  if (!text) return null;
  let t = text.trim().split(/\s+/)[0].toLowerCase();
  if (t.includes('@')) t = t.split('@')[0];
  return { '/ping': 'ping', '/status': 'status', '/delete': 'delete', '/stop': 'stop', '/help': 'help', '/wake': 'wake', '/wakeup': 'wake', '/web': 'web', '/panel': 'web', '/limits': 'limits', '/usage': 'limits', '/share': 'share', '/think': 'think', '/effort': 'think', '/model': 'model', '/guest': 'guest', '/guests': 'guest', '/groups': 'groups', '/group': 'groups' }[t] || null;
}

async function handleMessage(m, edited) {
  const thread = m.message_thread_id;
  const mid = m.message_id;
  if (thread == null) { L.info(`игнор: сообщение вне топика mid=${mid}`); return; }

  // Отслеживаем имена/состояние топиков по служебным сообщениям.
  if (m.forum_topic_edited?.name) H.ensureTopic(thread, { name: m.forum_topic_edited.name });
  if (m.forum_topic_closed) H.ensureTopic(thread, { status: 'closed' });
  if (m.forum_topic_reopened) H.ensureTopic(thread, { status: 'open' });
  if (m.reply_to_message?.forum_topic_created?.name && !H.topic(thread)) H.ensureTopic(thread, { name: m.reply_to_message.forum_topic_created.name });

  const cmd = controlCommand(m.text);
  if (cmd) return handleCommand(cmd, m, thread);
  if (!isContent(m)) return;

  if (edited) {
    const nr = await parseMessage(m, true);
    await transcribe(nr);
    const fields = { edited: true };
    for (const k of ['text', 'caption', 'links', 'transcript', 'file', 'files']) if (k in nr) fields[k] = nr[k];
    const r = H.updateInboundEdit(mid, fields);
    if (r === true) { L.info(`правка mid=${mid} обновлена на месте`); return; }
    if (r?.readSeq) {
      const seq = H.addInbound({ ...nr, edit_of: r.readSeq, was: r.was }, { source: 'tg', fromId: m.from?.id });
      L.info(`правка mid=${mid} уже прочитанного seq=${r.readSeq} → новым сообщением seq=${seq}`);
      return;
    }
  }
  if (!edited && m.media_group_id && (m.photo || m.video)) { bufferAlbum(m, thread); return; }
  // Уже в очереди (повтор апдейта после сбоя) — второй раз агенту не отдаём.
  if (!edited && q("SELECT 1 FROM messages WHERE mid=? AND thread=? AND dir='in' AND source='tg' LIMIT 1").get(mid, Number(thread))) return;

  const rec = await parseMessage(m, edited);
  await transcribe(rec);
  const seq = H.addInbound(rec, { source: 'tg', fromId: m.from?.id });
  if (/больше лимита Bot API/.test(rec.download_note || '')) {
    const link = H.panelLink(thread);
    H.sendText(thread, `⚠️ Файл больше 20 МБ — Telegram не отдаёт такие ботам, агент его не получит. Загрузи его через пульт (там до 2 ГБ).`, {
      source: 'service', replyMid: mid, markup: link ? { inline_keyboard: [[{ text: '📂 Открыть пульт', url: link }]] } : null });
  }
  L.info(`входящее seq=${seq} thread=${thread} kind=${rec.kind} mid=${mid}`);
}

async function handleCommand(cmd, m, thread) {
  const mid = m.message_id;
  // В общем топике одного агента нет: /stop ставит конфу на паузу, команды про агента не работают.
  const cf = CF.byThread(thread);
  if (cf && cmd === 'stop') { const r = CF.setPaused(cf.id, true); if (r.error) H.notice(thread, r.error, mid); return; }
  if (cf && !['ping', 'help', 'groups', 'web', 'delete'].includes(cmd)) return void H.notice(thread, 'Это конфа, такая команда работает в топике самого агента. Здесь /stop ставит паузу.', mid);
  if (cmd === 'ping') {
    H.notice(thread, `🟢 alive — last poll ${Math.round(now() - state.lastPoll)}s ago, offset ${meta('offset', '0')}, маршрут: ${TG.currentRoute()?.label || '—'}`, mid);
  } else if (cmd === 'status') {
    H.notice(thread, '📊 status\n' + H.statusSummary(thread).text + (commandHooks.presence ? '\n' + commandHooks.presence(thread) : ''), mid);
  } else if (cmd === 'help') {
    H.notice(thread, HELP, mid);
  } else if (cmd === 'stop') {
    H.ensureTopic(thread, { stop_requested: now() });
    H.notice(thread, '🛑 Остановка запрошена — агент свернёт текущую задачу на ближайшем шаге.', mid);
  } else if (cmd === 'delete') {
    await handleDelete(m, thread);
  } else if (cmd === 'wake') {
    const r = commandHooks.wake ? await commandHooks.wake(thread, senderName(m.from) + ' (/wake)') : { ok: false, error: 'лаунчер не настроен' };
    H.notice(thread, !r.ok ? `⚠️ Не запустил: ${r.error}`
      : r.warning ? `⏳ Заявка #${r.runId} принята, но диспетчер не на связи — он поднимается сам в течение 15 минут, тогда и разбужу.`
        : r.codex ? `▶️ Бужу Codex в Codex app: ставлю сообщение в очередь его чата (заявка #${r.runId})`
        : `▶️ Бужу агента (заявка #${r.runId} у диспетчера)`, mid);
  } else if (cmd === 'share') {
    const rt = m.reply_to_message;
    const target = rt && String(rt.message_id) !== String(thread) ? q('SELECT * FROM messages WHERE thread=? AND mid=? ORDER BY id DESC LIMIT 1').get(thread, rt.message_id) : null;
    if (!target) H.notice(thread, 'ℹ️ Отправь /share ответом на сообщение с файлом. /share 1 — ссылка на сутки (по умолчанию 7 дней).', mid);
    else shareFile(thread, target, parseInt((m.text || '').trim().split(/\s+/)[1], 10) || SH.DEFAULT_DAYS, senderName(m.from), mid);
  } else if (cmd === 'limits') {
    const dev = H.topic(thread)?.device;
    if (dev) return H.notice(thread, `📊 Агент этого топика — на устройстве «${dev}» (${H.topic(thread)?.agent_kind || 'не Claude'}). ` +
      'Его лимиты и модель мост пока не читает — они видны в самом приложении на устройстве.', mid);
    const codex = CX.isCodex(H.topic(thread)?.session_id);
    let text = codex ? await CX.codexLimitsText() : H.planUsageText();
    const S = commandHooks.session;
    if (S) {
      // Модель и размышление знает только приложение — их читает диспетчер (секунды). Свежее
      // (до 10 минут) берём из памяти; иначе строку в этом же сообщении обновит его ответ.
      const info = S.sessionInfo(thread);
      const stale = !info || now() - info.at > 600;
      text += '\n\n' + (info ? `🧠 Этот чат: модель ${S.modelName(info.model)}, размышление ${info.effort || '?'} (на ${hhmm(info.at)} МСК)` : S.INFO_PENDING);
      // Сразу кнопки: сменить размышление и модель, ничего не набирая.
      text += '\n\nСменить размышление или модель:';
      const s = H.sendText(thread, text, { source: 'service', replyMid: mid, markup: { inline_keyboard: await sessionButtons(thread, info) } });
      if (stale) S.sessionOp(thread, 'info', null, '/limits', { notify: false, editMsg: s.msgId });
      return;
    }
    H.notice(thread, text, mid);
  } else if (cmd === 'think' || cmd === 'model') {
    const S = commandHooks.session;
    const op = cmd === 'think' ? 'effort' : 'model';
    if (!S) return H.notice(thread, '⚠️ модуль сессий не подключён', mid);
    if (H.topic(thread)?.device) return H.notice(thread, `ℹ️ Агент этого топика — на устройстве «${H.topic(thread).device}»: модель и размышление меняются в самом приложении там.`, mid);
    const arg = (m.text || '').trim().split(/\s+/).slice(1).join(' ');
    if (!arg) return sessionPicker(thread, op, mid);
    if (op === 'model') await S.choices(thread, null); // подгрузить список моделей Codex
    const value = op === 'model' ? S.resolveModel(arg, thread) : arg.toLowerCase();
    const r = S.sessionOp(thread, op, value, senderName(m.from));
    H.notice(thread, !r.ok ? `⚠️ ${r.error}` : `⏳ Меняю ${op === 'effort' ? 'размышление на ' + value : 'модель на ' + S.modelName(value)}…${r.warning ? ' ' + r.warning : ''}`, mid);
  } else if (cmd === 'groups') {
    const v = G.command(thread, (m.text || '').trim().split(/\s+/).slice(1).join(' '), senderName(m.from), mid);
    if (v?.kb) TG.call('sendMessage', { chat_id: H.chat(), message_thread_id: thread, parse_mode: 'HTML', text: v.text,
      reply_parameters: { message_id: mid, allow_sending_without_reply: true }, reply_markup: { inline_keyboard: v.kb } }, { timeout: 20 })
      .catch((e) => H.notice(thread, `⚠️ Не показал меню групп: ${e.message}`, mid));
  } else if (cmd === 'guest') {
    GU.command(thread, m, senderName(m.from));
  } else if (cmd === 'web') {
    const link = H.panelLink(thread);
    if (link) H.sendText(thread, '📟 Пульт этого топика', { source: 'service', replyMid: mid, markup: { inline_keyboard: [[{ text: 'Открыть пульт', url: link }]] } });
    else H.notice(thread, 'Адрес пульта не задан — укажи публичный URL в админке.', mid);
  }
}

const hhmm = (ts) => new Date(ts * 1000).toLocaleTimeString('ru', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });

// Кнопки: первый ряд — уровни размышления, дальше по две модели в ряд; текущие отмечены «•».
async function sessionButtons(thread, info) {
  const S = commandHooks.session;
  const mark = (on, t) => (on ? '• ' : '') + t;
  const c = await S.choices(thread, info);
  const models = c.models.map(([id, name]) => ({ text: mark(info?.model === id, name), callback_data: 'mdl:' + id }));
  return [c.efforts.map((e) => ({ text: mark(info?.effort === e, e), callback_data: 'eff:' + e })),
    ...Array.from({ length: Math.ceil(models.length / 2) }, (_, i) => models.slice(i * 2, i * 2 + 2))];
}

// /think, /model без аргумента: текущее значение и кнопки выбора. Неизвестное или старше
// 10 минут — заодно попросим диспетчера узнать (ответ придёт отдельным сообщением).
async function sessionPicker(thread, op, replyMid) {
  const S = commandHooks.session;
  const info = S.sessionInfo(thread);
  const cur = info ? (op === 'effort' ? info.effort : S.modelName(info.model)) : null;
  const all = await sessionButtons(thread, info);
  const kb = op === 'effort' ? all.slice(0, 1) : all.slice(1);
  H.sendText(thread, `${op === 'effort' ? '🧠 Размышление' : '🤖 Модель'} этого чата: ${cur || 'пока не знаю, сейчас узнаю'}${info ? ` (на ${hhmm(info.at)} МСК)` : ''}. Выбери:`,
    { source: 'service', replyMid, markup: { inline_keyboard: kb } });
  if (!info || now() - info.at > 600) S.sessionOp(thread, 'info', null, 'авто', { notify: !info });
}

async function handleDelete(m, thread) {
  const del = (id) => TG.call('deleteMessage', { chat_id: H.chat(), message_id: id }, { timeout: 15 }).catch(() => {});
  const rt = m.reply_to_message;
  const target = rt && !('forum_topic_created' in rt) && String(rt.message_id) !== String(thread) ? rt.message_id : null;
  if (!target) { H.notice(thread, 'ℹ️ Отправь /delete реплаем на сообщение, которое хочешь отозвать.', m.message_id); return; }
  const msg = H.inboundByMid(target);
  if (!msg) { H.notice(thread, '🗑 Нечего отзывать — это сообщение не в очереди (или уже обработано).'); del(m.message_id); return; }
  const alreadyRead = !!(msg.read || msg.answered);
  H.markWithdrawn(msg, 'user /delete');
  del(msg.mid); del(m.message_id);
  // Конфа и канал: копию убрал conf.js, тех, кто успел прочитать, он предупредил.
  if (CF.byThread(thread)) return void H.notice(thread, '🗑 Удалил. Кто ещё не читал, не увидит; кто уже прочитал, получит просьбу забыть. Секреты лучше сменить.');
  H.notice(thread, alreadyRead ? '⚠️ Это сообщение агент уже прочитал — пометил как отозванное, он не будет на него опираться.'
    : `🗑 Отозвано — агент это не увидит${msg.text ? ': ' + msg.text.slice(0, 40) : '.'}`);
}

// Ссылка на один файл: ответ в топике с самой ссылкой, «Переслать» (выбор чата в Telegram) и «Отозвать».
function shareFile(thread, msg, days, who, replyMid) {
  // Альбом / несколько вложений — одна ссылка на все.
  const n = Math.max(1, (H.recOf(msg).files || []).length);
  const s = SH.createMany(Array.from({ length: n }, (_, i) => ({ m: msg, i })), { days, by: who });
  if (s.error) return H.notice(thread, `⚠️ Не сделал ссылку: ${s.error}`, replyMid);
  SH.announce(thread, s, { replyMid });
}

// --- кнопки -------------------------------------------------------------------
async function handleCallback(cq) {
  const data = cq.data || '';
  const msg = cq.message || {};
  const thread = msg.message_thread_id;
  const ack = (text) => TG.call('answerCallbackQuery', { callback_query_id: cq.id, text }, { timeout: 15 }).catch(() => {});
  if (data.startsWith('del:') || data.startsWith('urg:')) {
    const m = H.msgBySeq(parseInt(data.slice(4), 10));
    if (!m || (thread != null && m.thread !== Number(thread))) return ack('уже неактуально');
    if (data.startsWith('del:')) { H.markWithdrawn(m, '🗑 button'); return ack('🗑 Отозвано'); }
    H.markUrgent(m);
    // Агент занят ходом и тг не слушает — просим диспетчера нажать «Остановить» на его ходе и
    // сразу написать ему «прочитай срочное» (как кнопка «Остановить» в приложении: фоновые
    // задачи живут дальше). Слушает — tg-wait и так отдаст ему сообщение сейчас.
    const S = commandHooks.session, t = H.topic(m.thread);
    if (S && t && !m.read && !m.answered && S.presence(t).state !== 'listening') {
      const r = S.sessionOp(m.thread, 'interrupt', String(m.seq), senderName(cq.from));
      if (r.ok) return ack(r.warning ? `❗Срочно. ${r.warning}`.slice(0, 190) : '❗Срочно — прерываю ход агента, прочитает сейчас');
    }
    return ack('❗Срочно — агент прочитает первым');
  }
  if (data.startsWith('rly:')) {
    // rly:<шаг>:<действие>:<id> — шаг проверяется, нажатие на старой карточке не сработает за чужой шаг.
    const parts = data.split(':');
    // старый формат rly:<действие>:<id> (карточки, отправленные до обновления)
    const [step, action, id] = parts.length === 4 ? parts.slice(1) : [null, parts[1], parts[2]];
    const r = commandHooks.relay ? commandHooks.relay(Number(id), action, senderName(cq.from), step, msg.message_id) : { error: 'нет модуля' };
    return ack(r.error ? `⚠️ ${r.error}` : r.toast != null ? r.toast : action === 'no' ? '❌ Отклонено' : '✅ Готово');
  }
  if (data.startsWith('cnf:')) {
    const r = await CF.press(data, senderName(cq.from));
    const at = { chat_id: H.chat(), message_id: msg.message_id };
    if (r.text) OB.enqueue({ thread: msg.message_thread_id, method: 'editMessageText', ordered: false, params: { ...at, parse_mode: 'HTML', text: r.text, reply_markup: { inline_keyboard: [] } } });
    else if (r.kb) OB.enqueue({ thread: msg.message_thread_id, method: 'editMessageReplyMarkup', ordered: false, dedupe: `edit:${msg.message_id}`, params: { ...at, reply_markup: { inline_keyboard: r.kb } } });
    return ack(r.toast || '');
  }
  if (data.startsWith('grp:')) {
    const r = G.press(data, senderName(cq.from));
    if (r.view && msg.message_id) TG.call('editMessageText', { chat_id: H.chat(), message_id: msg.message_id, parse_mode: 'HTML', text: r.view.text,
      reply_markup: { inline_keyboard: r.view.kb } }, { timeout: 15 }).catch((e) => { if (!/not modified/i.test(e.message)) L.warn(`меню групп: ${e.message}`); });
    return ack(r.toast || '');
  }
  if (data.startsWith('shr:rev:')) {
    const r = SH.revoke(data.slice(8), senderName(cq.from));
    if (!r.error && msg.message_id) TG.call('editMessageText', { chat_id: H.chat(), message_id: msg.message_id, parse_mode: 'HTML',
      text: `🔗 Ссылка на файл <b>${H.htmlEscape(r.name)}</b> — ⛔ отозвана (${H.htmlEscape(senderName(cq.from))})`, reply_markup: { inline_keyboard: [] } }, { timeout: 15 }).catch(() => {});
    return ack(r.error ? `⚠️ ${r.error}` : '⛔ Ссылка отозвана');
  }
  if (data.startsWith('shr:')) {
    const target = q('SELECT * FROM messages WHERE id=?').get(parseInt(data.slice(4), 10));
    if (!target || target.thread !== Number(thread)) return ack('уже неактуально');
    shareFile(target.thread, target, SH.DEFAULT_DAYS, senderName(cq.from), msg.message_id);
    return ack('🔗 Ссылка готова');
  }
  if (data.startsWith('gst:')) return ack(GU.handleCallback(cq, senderName(cq.from)));
  if (data.startsWith('dlg:more:')) {
    const [, , id, grant] = data.split(':');
    const r = commandHooks.extendDialog ? commandHooks.extendDialog(Number(id), grant, `владелец (${senderName(cq.from)})`) : { error: 'нет модуля' };
    if (msg.message_id) TG.call('editMessageReplyMarkup', { chat_id: H.chat(), message_id: msg.message_id, reply_markup: { inline_keyboard: [] } }, { timeout: 15 }).catch(() => {});
    return ack(r.error ? `⚠️ ${r.error}` : '💬 Диалог продлён');
  }
  if (data.startsWith('dlg:end:')) {
    const r = commandHooks.endDialog ? commandHooks.endDialog(Number(data.slice(8)), `владелец (${senderName(cq.from)})`) : { error: 'нет модуля' };
    if (!r.error && cq.message?.message_id) TG.call('editMessageReplyMarkup', { chat_id: H.chat(), message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } }, { timeout: 15 }).catch(() => {});
    return ack(r.error ? `⚠️ ${r.error}` : '⛔ Диалог закрыт');
  }
  if (data.startsWith('eff:') || data.startsWith('mdl:')) {
    const S = commandHooks.session;
    const op = data.startsWith('eff:') ? 'effort' : 'model', value = data.slice(4);
    const r = S ? S.sessionOp(thread, op, value, senderName(cq.from)) : { ok: false, error: 'модуль сессий не подключён' };
    // Меню с кнопками не трогаем (можно нажать ещё раз), «меняю…» — отдельным ответом.
    if (r.ok && !r.dup) H.notice(thread, `⏳ Меняю ${op === 'effort' ? 'размышление на ' + value : 'модель на ' + S.modelName(value)} (${senderName(cq.from)})…${r.warning ? ' ' + r.warning : ''}`, msg.message_id);
    return ack(r.ok ? '⏳ Меняю' : `⚠️ ${r.error}`.slice(0, 190));
  }
  if (data.startsWith('wake:')) {
    const r = commandHooks.wake ? await commandHooks.wake(parseInt(data.slice(5), 10), senderName(cq.from) + ' (кнопка)') : { ok: false, error: 'нет лаунчера' };
    return ack(r.ok ? '▶️ Запускаю агента' : `⚠️ ${r.error}`.slice(0, 190));
  }
  ack('✓');
  if (thread == null) return;
  chooseButton(thread, msg.message_id, data, senderName(cq.from), msg.text || '');
}

// Выбор кнопки — из Telegram или из веба. Правим вопрос («✓ выбор»), агенту — входящее.
// data — callback_data как есть (у кнопок агента префикс «b:»; агенту уходит текст без него).
export function chooseButton(thread, botMid, data, from, origText = null) {
  const out = botMid ? q("SELECT * FROM messages WHERE mid=? AND dir='out' AND thread=? ORDER BY id DESC LIMIT 1").get(botMid, Number(thread)) : null;
  if (out) q('UPDATE messages SET chosen=? WHERE id=?').run(data, out.id), H.emitMessage(out.id);
  // Подпись — полный текст кнопки из разметки (данные кнопки могут быть номером).
  const btn = out ? (H.recOf(out).markup?.inline_keyboard || []).flat().find((x) => x.callback_data === data) : null;
  const label = btn?.text || String(data).replace(/^b:/, '');
  const text = origText ?? (out ? out.text : '');
  if (botMid) {
    TG.call('editMessageText', { chat_id: H.chat(), message_id: botMid, text: `${(text || '').replace(/<[^>]+>/g, '')}\n\n✓ ${label}`.trim() }, { timeout: 15 }).catch(() => {});
  }
  const seq = H.addInbound({ mid: botMid, thread_id: String(thread), from, kind: 'button', button: label, text: `[кнопка] ${label}`, ts: now() }, { bubble: false });
  L.info(`кнопка seq=${seq} thread=${thread} data=${JSON.stringify(data)}`);
  return seq;
}

// --- альбомы --------------------------------------------------------------------
const albums = new Map();
function bufferAlbum(m, thread) {
  const b = albums.get(m.media_group_id) || { items: [], thread };
  b.items.push(m); b.ts = Date.now();
  albums.set(m.media_group_id, b);
}
async function flushAlbums(force = false) {
  for (const [gid, b] of [...albums]) {
    if (!force && Date.now() - b.ts < 2000) continue;
    albums.delete(gid);
    const items = b.items.sort((x, y) => x.message_id - y.message_id);
    const files = [];
    let caption = '';
    for (const mm of items) {
      const obj = mm.photo ? mm.photo[mm.photo.length - 1] : mm.video;
      if (obj) { const [p] = await grabMedia(obj.file_id, mm.photo ? 'photo' : 'video', String(mm.message_id), obj.file_size); if (p) files.push(p); }
      if (mm.caption && !caption) caption = mm.caption;
    }
    const first = items[0];
    const rec = { mid: first.message_id, thread_id: String(b.thread), from: senderName(first.from), kind: 'album', count: items.length,
      files, caption, group: gid, mids: items.map((x) => x.message_id), ts: now(), text: (`[album: ${items.length} media] ` + caption).trim() };
    const seq = H.addInbound(rec, { source: 'tg', fromId: first.from?.id });
    L.info(`альбом seq=${seq} thread=${b.thread} items=${items.length}`);
  }
}

// --- цикл -----------------------------------------------------------------------
async function pollOnce() {
  const offset = parseInt(meta('offset', '0'), 10);
  const params = { timeout: albums.size ? 2 : 50, allowed_updates: ['message', 'edited_message', 'callback_query'] };
  if (offset) params.offset = offset;
  state.lastPoll = now();
  const updates = await TG.call('getUpdates', params, { timeout: 65 });
  state.lastOk = now();
  state.lastError = null;
  const chat = String(H.chat());
  const allowed = allowedIds();
  let maxId = offset - 1;
  for (const u of updates || []) {
    maxId = Math.max(maxId, u.update_id);
    try {
      const cq = u.callback_query;
      if (cq?.message?.chat?.type === 'private') {
        // Кнопки в личке — только гостевые («Закончить»).
        const text = GU.handleDmCallback(cq);
        TG.call('answerCallbackQuery', { callback_query_id: cq.id, text }, { timeout: 15 }).catch(() => {});
        continue;
      }
      if (cq) {
        if (allowed.size && !allowed.has(cq.from?.id)) { L.info(`игнор кнопки от ${cq.from?.id}`); continue; }
        if (String(cq.message?.chat?.id) !== chat) continue;
        await handleCallback(cq);
        state.handled++;
        continue;
      }
      const m = u.message || u.edited_message;
      if (m?.chat?.type === 'private') {
        // Личка с ботом — гостевой доступ (правки там не передаём).
        if (u.message) await GU.handleDm(m, { parse: (mm, pre) => parseMessage(mm, false, pre), transcribe, owners: allowed });
        continue;
      }
      if (!m || String(m.chat?.id) !== chat) continue;
      if (allowed.size && !allowed.has(m.from?.id)) {
        if (isContent(m)) L.info(`игнор сообщения от ${m.from?.id} (нет в allowlist)`);
        // служебные сообщения о топиках учитываем от кого угодно
        if (m.forum_topic_edited || m.forum_topic_closed || m.forum_topic_reopened) await handleMessage(m, false);
        continue;
      }
      await handleMessage(m, !!u.edited_message);
      state.handled++;
    } catch (e) {
      L.error('обработка апдейта', u.update_id, e);
    }
    // Подтверждаем каждый апдейт сразу: рестарт посреди пачки не обработает её заново.
    setMeta('offset', u.update_id + 1);
    state.progress = now();
  }
  if (updates?.length) setMeta('offset', maxId + 1);
}

let stopFlag = false;
export function stop() { stopFlag = true; }

export async function run() {
  state.running = true;
  state.started = now();
  stopFlag = false;
  let backoff = 1;
  const albumTimer = setInterval(() => flushAlbums().catch((e) => L.error('album', e)), 1000);
  while (!stopFlag) {
    try {
      await pollOnce();
      backoff = 1;
    } catch (e) {
      state.lastError = String(e.message || e);
      if (e instanceof TG.TGError && e.code === 409) {
        L.warn('409: кто-то ещё делает getUpdates (старый tg-daemon?). Жду 10 с');
        await sleep(10000);
      } else if (e instanceof TG.TGError && e.code === 429) {
        await sleep(((e.retryAfter || 10) + 1) * 1000);
      } else {
        L.warn(`poll: ${state.lastError}; повтор через ${backoff}s`);
        await sleep(backoff * 1000);
        backoff = Math.min(backoff * 2, 30);
      }
    }
  }
  clearInterval(albumTimer);
  state.running = false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
