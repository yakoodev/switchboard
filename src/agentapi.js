// API для скриптов агентов (tg-*.py). Каждый обработчик возвращает {out, code}: ровно тот
// текст и код выхода, что печатал старый скрипт, — чтобы агенты не заметили переезда.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { q, now, setting } from './db.js';
import { MEDIA } from './config.js';
import * as H from './hub.js';
import * as OB from './outbox.js';
import * as TG from './telegram.js';
import * as LA from './launcher.js';
import { mdToHtml } from './format.js';
import * as RL from './relay.js';
import * as CF from './conf.js';
import * as SH from './shares.js';
import * as L from './log.js';

const res = (out, code = 0) => ({ out, code });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ctx(b) {
  const thread = H.resolveThread({ thread: b.thread, session: b.session, host: b.host_session, admin: b.admin });
  H.touchAgent(thread);
  return thread;
}

// --- tg-topic.py ---------------------------------------------------------------------
export async function topicCmd(b) {
  const cmd = b.cmd;
  if ((cmd === 'create' || cmd === 'list') && b.session && !H.checkSession(b.session, b.host_session)) {
    H.audit('session-spoof', { session: b.session, detail: `topic ${cmd}` });
    return res('SESSION_MISMATCH: CLAUDE_CODE_SESSION_ID не совпадает с сессией приложения — отказ', 1);
  }
  if (cmd === 'create') {
    if (!b.name) return res('create needs --name', 1);
    const sid = b.session || null;
    if (sid) {
      const bound = H.sessionThread(sid);
      if (bound != null && H.topic(bound)?.status === 'open') {
        H.touchAgent(bound);
        return res(`THREAD_ID=${bound}\nreusing this session's own topic (thread ${bound})`);
      }
    }
    const r = await TG.call('createForumTopic', { chat_id: H.chat(), name: String(b.name).slice(0, 128) }, { timeout: 20 });
    const thread = r.message_thread_id;
    H.ensureTopic(thread, { name: b.name, cwd: b.cwd || null, status: 'open', session_id: sid, device: b.device || null,
      agent_kind: b.device ? (/^[a-z]{2,20}$/.test(b.client || '') ? b.client : 'remote') : null, ...(b.device && b.conv_hint ? { conv_id: b.conv_hint } : {}) });
    if (sid) H.bindSession(sid, thread, b.host_session || null);
    H.touchAgent(thread);
    L.info(`создан топик ${thread} «${b.name}» сессия=${sid || '—'}${b.device ? ` устройство=${b.device}` : ''}`);
    return res(`THREAD_ID=${thread}\ncreated topic '${b.name}' (thread ${thread})${sid ? ' [bound to this session]' : ''}`);
  }
  if (cmd === 'list') {
    // Агент видит только свой топик: про чужие ему знать незачем (для переписки — tg-ask.py chats).
    const own = b.session ? H.sessionThread(b.session) : null;
    const t = own != null ? H.topic(own) : null;
    if (!t) return res('(no topics created yet)');
    return res(`thread ${String(t.thread).padEnd(12)} [${t.status}] ${t.name}  (${t.cwd || ''})`);
  }
  const thread = ctx(b);
  const t = H.topic(thread) || H.ensureTopic(thread);
  if (cmd === 'close' || cmd === 'reopen') {
    await topicCall(cmd === 'close' ? 'closeForumTopic' : 'reopenForumTopic', thread);
    // Привязка сессии сохраняется: закрытый топик можно открыть снова той же сессией.
    H.ensureTopic(thread, { status: cmd === 'close' ? 'closed' : 'open' });
    return res(`${cmd}d topic thread ${thread}`);
  }
  if (cmd === 'rename') {
    if (!b.name) return res('rename needs --name', 1);
    await topicCall('editForumTopic', thread, { name: String(b.name).slice(0, 128) });
    H.ensureTopic(thread, { name: b.name, status: 'open' });
    return res(`renamed thread ${thread} -> '${b.name}'`);
  }
  if (cmd === 'status') {
    if (!H.STATUS_EMOJI[b.state]) return res(`status needs --state ${[...new Set(Object.keys(H.STATUS_EMOJI))].sort().join('|')}`, 1);
    const base = H.stripStatus(t.name || '') || `topic ${thread}`;
    const name = `${H.STATUS_EMOJI[b.state]} ${base}`.slice(0, 128);
    await topicCall('editForumTopic', thread, { name });
    H.ensureTopic(thread, { name, status: 'open' });
    return res(`status thread ${thread} -> ${name}`);
  }
  if (cmd === 'conv') {
    // Агент другого устройства сообщает id своего разговора — по нему сайдкар его будит.
    if (!b.device) return res('conv — только для агентов других устройств (Antigravity)', 1);
    const conv = String(b.conv || '').trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(conv)) return res('conv needs your conversation id: tg-topic.py conv <id> (folder name of your artifacts dir under .gemini/antigravity/brain/)', 1);
    H.ensureTopic(thread, { conv_id: conv });
    L.info(`топик ${thread}: разговор агента ${conv} (устройство ${b.device})`);
    return res(`conversation ${conv} registered for thread ${thread} — the bridge can now wake you here when the owner writes`);
  }
  if (cmd === 'stop-ack') {
    H.ensureTopic(thread, { stop_requested: null });
    return res(`stop flag cleared for thread ${thread}`);
  }
  return res(`unknown command ${cmd}`, 1);
}

// Операции над топиком: сразу, а если Telegram недоступен — в очередь (имя/статус в базе
// уже обновлены, в группе догонит).
async function topicCall(method, thread, extra = {}) {
  const params = { chat_id: H.chat(), message_thread_id: thread, ...extra };
  try {
    await TG.call(method, params, { timeout: 12 });
  } catch (e) {
    if (e instanceof TG.TGError && !/TOPIC_NOT_MODIFIED/i.test(e.description)) throw e;
    if (!(e instanceof TG.TGError)) OB.enqueue({ thread, method, params, ordered: false, dedupe: `${method}:${thread}` });
  }
}

// --- tg-wait.py ------------------------------------------------------------------------
// Long-poll кусками ≤55 с; клиент крутит цикл до своего дедлайна. Пока висит запрос —
// топик считается «слушающим» (это и видит веб, и по этому решается «▶ Запустить»).
export async function wait(b) {
  const thread = ctx(b);
  const budget = Math.max(1, Math.min(Number(b.chunk || 50), 55)) * 1000;
  LA.waiterEnter(thread);
  try {
    const deadline = Date.now() + budget;
    const has = () => H.hasLoud(thread, H.topic(thread)?.consumed_seq) || (b.stop_wake && H.topic(thread)?.stop_requested);
    while (Date.now() < deadline) {
      if (has()) {
        // Дебаунс: собираем пачку, чтобы агент получил всё разом.
        let latest = H.latestSeqFor(thread);
        const settleStart = Date.now();
        let quietUntil = Date.now() + 2500;
        while (Date.now() < quietUntil && Date.now() - settleStart < 15000) {
          await sleep(500);
          const nl = H.latestSeqFor(thread);
          if (nl > latest) { latest = nl; quietUntil = Date.now() + 2500; }
        }
        return { state: 'arrived', out: `TG_MESSAGE_ARRIVED new=${latest} thread=${thread}`, code: 0 };
      }
      await new Promise((resolve) => {
        const t = setTimeout(done, Math.max(0, deadline - Date.now()));
        function on(th) { if (Number(th) === thread) done(); }
        function done() { clearTimeout(t); H.bus.off('inbound', on); H.bus.off('topic', on); resolve(); }
        H.bus.on('inbound', on);
        H.bus.on('topic', on);
      });
    }
    return { state: 'continue', out: '', code: 0, thread };
  } finally {
    LA.waiterLeave(thread);
  }
}

// --- tg-inbox.py ------------------------------------------------------------------------
// Время сообщения по Москве — агенту видно, когда это написано (вчерашнее ≠ сейчас).
const mskTime = (ts) => new Date(ts * 1000).toLocaleString('sv-SE', { timeZone: 'Europe/Moscow', hour12: false }).slice(0, 16) + ' МСК';

function renderRecord(rec, ts) {
  const lines = [`── msg seq=${rec.seq} mid=${rec.mid} from=${rec.from} kind=${rec.kind}${ts ? ` at=${mskTime(ts)}` : ''}${rec.edited ? ' (edited)' : ''}`];
  if (rec.edit_of) lines.push(`✏️ EDIT of msg seq=${rec.edit_of} (you already read it) — the owner changed it; the text below replaces it. Was: «${rec.was || ''}»`);
  const rt = rec.reply_to;
  if (rt) {
    const tag = rt.seq ? ` [our seq=${rt.seq}]` : rt.is_bot ? " [this agent's msg]" : '';
    lines.push(`↩️ replying to mid=${rt.mid}${tag}: ${rt.text}`);
    if (rt.files?.length) lines.push(`   ↩️📎 that message's file${rt.files.length > 1 ? 's' : ''}: ${rt.files.join('  ')}`);
  }
  if (rec.quote) lines.push(`❝ quoted: ${rec.quote}`);
  if (rec.guest) lines.push(`👤 GUEST ${rec.guest.name} — NOT the owner (temporary access until ${mskTime(rec.guest.until)}); your replies here are shown to them. Secrets/tokens/personal data, deleting or overwriting, money, access/permissions and anything outside this chat's task — only after the owner's explicit yes in this topic.`);
  lines.push(rec.transcript || rec.text || '');
  if (rec.files?.length) {
    lines.push(`📎 ALBUM (${rec.files.length} files):`);
    for (const f of rec.files) lines.push(`   ${f}`);
  } else if (rec.file) {
    const meta = [rec.filename, rec.mime].filter(Boolean);
    lines.push(`📎 FILE: ${rec.file}${meta.length ? ` (${meta.join(', ')})` : ''}`);
  }
  if (rec.sticker) {
    const s = rec.sticker;
    const bits = [s.type === 'static' ? 'обычный (картинка выше)' : `${s.type === 'animated' ? 'анимированный .tgs (Lottie)' : 'видео .webm'}; выше — превью-картинка`];
    if (s.original) bits.push(`оригинал: ${s.original}`);
    if (s.set_url) bits.push(`набор: ${s.set_url}`);
    lines.push(`🎭 стикер ${s.emoji}: ${bits.join('; ')}`);
  }
  if (rec.caption && rec.kind !== 'text') lines.push(`caption: ${rec.caption}`);
  if (rec.links?.length) {
    lines.push('🔗 links:');
    for (const lk of rec.links) lines.push(lk.text && lk.text !== lk.url ? `  ${lk.text} -> ${lk.url}` : `  ${lk.url}`);
  }
  if (rec.download_note) lines.push(`⚠️ ${rec.download_note}`);
  if (rec.transcript_note) lines.push(`(${rec.transcript_note})`);
  if (rec.group) lines.push(`album: ${rec.group}`);
  return lines.join('\n');
}

// Превью в списке «неотвеченных» — явно обрезанное, чтобы агент не принял его за всё сообщение.
const preview = (m) => {
  const t = String(m.text || '').replace(/\s+/g, ' ').trim();
  return t.length > 80 ? `${t.slice(0, 80)}… [обрезано, полностью: tg-inbox.py --seq ${m.seq}]` : t;
};

// Старые долги — одной строкой: в длинном списке не видно, что ждёт ответа сейчас.
function owedLines(owed) {
  const fresh = owed.filter((m) => m.urgent || m.ts > now() - 2 * 86400).slice(-12);
  const old = owed.filter((m) => !fresh.includes(m));
  const lines = fresh.map((m) => `  seq=${m.seq} mid=${m.mid ?? '?'}: ${preview(m)}`);
  if (old.length) lines.push(`  … и ещё ${old.length} старых (seq ${old.slice(-30).map((m) => m.seq).join(',')}). Если они уже закрыты делом, закрой их одним ответом: --answers с этими номерами`);
  return lines.join('\n');
}

export function inbox(b) {
  const thread = ctx(b);
  // --seq N: перечитать одно своё сообщение целиком (ничего не отмечает).
  if (b.seq != null) {
    const m = H.msgBySeqIn(thread, Number(b.seq));
    if (!m) return res(`no message seq=${b.seq} in this topic`, 1);
    return res(renderRecord(H.recOf(m), m.ts));
  }
  const peek = !!b.peek;
  const t = H.topic(thread);
  const pending = H.pendingAfter(thread, t.consumed_seq || 0);
  const visible = pending.filter((m) => !m.withdrawn).sort((a, c) => ((a.urgent ? 0 : 1) - (c.urgent ? 0 : 1)) || a.seq - c.seq);
  const out = [];
  for (const m of visible) {
    let block = renderRecord(H.recOf(m), m.ts);
    if (m.urgent) block = '❗URGENT — handle this first\n' + block;
    out.push(block);
    if (!peek) {
      H.markRead(m);
      // Конфа ответа через --answers не ждёт: прочитал — закрыто.
      // Ответ агента на запрос — тоже: продолжают новым tg-ask, владельцу отвечать нечего.
      if (m.kind === 'conf' || H.recOf(m).relay_reply) q('UPDATE messages SET answered=COALESCE(answered, ?) WHERE id=?').run(now(), m.id);
    }
  }
  if (pending.length && !peek) q('UPDATE topics SET consumed_seq=? WHERE thread=?').run(Math.max(...pending.map((m) => m.seq)), thread);

  // Всё прочитано — побудка, которую ещё не доставили, уже ни к чему.
  if (!peek) LA.dropStaleWakes(thread);

  out.push(...CF.unseen(thread, !peek));

  const retracted = q(`SELECT seq FROM messages WHERE thread=? AND dir='in' AND withdrawn IS NOT NULL AND (read IS NOT NULL OR answered IS NOT NULL) ORDER BY seq`).all(thread);
  if (retracted.length) out.push('⚠️ RETRACTED by user — disregard these (do not act on them): ' + retracted.map((r) => `seq=${r.seq}`).join(', '));
  const owed = H.owed(thread);
  if (owed.length) {
    out.push('\n‼️ OWED REPLIES (read but not answered) — answer with tg-send --answers <seq>:\n' +
      owedLines(owed));
  }
  const skipped = pending.length - visible.length;
  const header = `new=${visible.length}${peek ? ' [peek]' : ''}${skipped ? ` (skipped ${skipped} retracted)` : ''} owed=${owed.length} thread=${thread}`;
  const text = header + (out.length ? '\n\n' + out.join('\n\n') : '  (nothing new)');
  return res(text);
}

// --- tg-send.py ------------------------------------------------------------------------
async function firstMid(jobIds, timeoutMs = 25000) {
  const r = await OB.waitJob(jobIds[0], timeoutMs);
  if (r.done) return { mid: r.result?.message_id ?? '-' };
  if (r.failed) return { error: r.error };
  return { mid: 'pending', queued: true };
}

export async function send(b) {
  const thread = ctx(b);
  let text = String(b.text ?? '');
  let html = !!b.html;
  if (!text.trim()) return res('send failed: пустой текст — Telegram не принимает пустые сообщения', 1);
  if (/^[-—]{1,2}[\w-]+$/.test(text.trim())) return res(`send failed: «${text.trim()}» похоже на флаг, а не на текст — справка: tg-send.py --help`, 1);
  // Старые клиенты: --file с путём вместо текста слал message.txt с самим путём внутри.
  if (b.as_file && /^["']?(?:[A-Za-z]:[\\/]|[\\/]|~[\\/])[^\r\n]*\.[A-Za-z0-9]{1,8}["']?$/.test(text.trim()))
    return res('send failed: вместо текста передан путь к файлу. --file шлёт вложением сам ТЕКСТ; отправить файл — tg-photo.py <путь> --doc, текст из файла — tg-send.py --text-file <путь>', 1);
  // Markdown — по умолчанию (спойлеры, код с копированием, жирный…); --plain шлёт как есть.
  if (!html && !b.plain) { text = mdToHtml(text); html = true; }
  const answers = (b.answers || []).map(Number).filter(Number.isFinite);
  const t = H.topic(thread);
  let replyMid = null;
  if (answers.length && !b.no_reply) replyMid = H.msgBySeqIn(thread, Math.min(...answers))?.mid || null;
  else if (!b.no_reply && !answers.length) replyMid = t.last_mid || null;
  const qnote = ' (queued: Telegram недоступен — доставлю автоматически)';

  // Ответы на запросы других агентов уходят им сразу (как и отметка «отвечено»), а не после
  // доставки в Telegram — иначе при сбое отправки ответ терялся бы.
  let notesOut = null;
  const relayNote = () => {
    if (notesOut === null) notesOut = answers.length ? RL.onAnswered(thread, answers, String(b.text ?? '')) : [];
    return notesOut.length ? '\n' + notesOut.join('\n') : '';
  };

  if (b.as_file) {
    const dir = path.join(MEDIA, 'out');
    fs.mkdirSync(dir, { recursive: true });
    const fp = path.join(dir, `message-${Date.now()}.txt`);
    fs.writeFileSync(fp, String(b.text ?? '')); // в файл — исходный текст, не HTML
    const s = H.sendFile(thread, fp, { name: 'message.txt', ctype: 'text/plain', replyMid, kind: 'file' });
    if (answers.length) H.markAnswered(thread, answers, s.msgId);
    relayNote();
    const r = await firstMid(s.jobIds);
    if (r.error) return res(`send failed: ${r.error}`, 1);
    return res(`sent file mid=${r.mid} thread=${thread} answered=${answers.join(',') || '-'}${r.queued ? qnote : ''}${relayNote()}`);
  }

  if (answers.length && !(b.buttons && b.buttons.length)) {
    const rm = H.msgBySeqIn(thread, Math.max(...answers))?.mid || null;
    const s = H.sendText(thread, text, { html, replyMid: rm });
    H.markAnswered(thread, answers, s.msgId);
    relayNote();
    const r = await firstMid(s.jobIds);
    if (r.error) return res(`send failed: ${r.error}`, 1);
    return res(`answered seqs=${answers.join(',')} posted=${r.mid}${r.queued ? qnote : ''} thread=${thread}${relayNote()}`);
  }

  let markup = null;
  // callback_data у Telegram — до 64 БАЙТ (кириллица = 2 байта на букву). Длинный текст
  // кнопки заменяем номером: что нажато, сервис восстановит по разметке сообщения.
  if (b.buttons?.length) {
    const btns = b.buttons.map((x, i) => ({ text: x,
      callback_data: Buffer.byteLength('b:' + x) <= 64 ? 'b:' + x : `b#${i}:${Date.now().toString(36)}` }));
    // На телефоне подписи в одном ряду обрезаются уже с ~8 символов («Сабаген…»): в один ряд —
    // только совсем короткие, иначе по одной в ряд. Варианты целиком — всегда текстом под
    // сообщением (кроме коротких «Да / Нет»), чтобы их было видно и при обрезанной кнопке.
    const tiny = b.buttons.every((x) => x.length <= 4);
    const oneRow = b.buttons.every((x) => x.length <= 7) && b.buttons.join('').length <= 20;
    markup = { inline_keyboard: oneRow ? [btns] : btns.map((x) => [x]) };
    if (!tiny) {
      const esc = html ? H.htmlEscape : (x) => x;
      text += `\n\n${html ? '<b>Варианты:</b>' : 'Варианты:'}\n` + b.buttons.map((x, i) => `${i + 1}. ${esc(x)}`).join('\n');
    }
  }
  const s = H.sendText(thread, text, { html, replyMid, markup });
  if (answers.length) H.markAnswered(thread, answers, s.msgId);
  relayNote();
  const r = await firstMid(s.jobIds);
  if (r.error) return res(`send failed: ${r.error}`, 1);
  return res(`sent ok mid=${r.mid} thread=${thread}${s.chunks > 1 ? ` (${s.chunks} chunks)` : ''}${r.queued ? qnote : ''}${relayNote()}`);
}

// --- tg-photo.py -----------------------------------------------------------------------
export async function photo(b) {
  const thread = ctx(b);
  const p = b.path;
  if (!p || !fs.existsSync(p)) return res(`no such file: ${p}`, 1);
  const ext = path.extname(p).toLowerCase();
  let method, field, ctype;
  // Фото — только картинки; архивы, логи и прочее — документом (иначе IMAGE_PROCESS_FAILED).
  if (b.as_doc || !['.gif', '.mp4', '.mov', '.m4v', '.png', '.jpg', '.jpeg', '.webp'].includes(ext)) [method, field, ctype] = ['sendDocument', 'document', 'application/octet-stream'];
  else if (ext === '.gif') [method, field, ctype] = ['sendAnimation', 'animation', 'image/gif'];
  else if (['.mp4', '.mov', '.m4v'].includes(ext)) [method, field, ctype] = ['sendVideo', 'video', 'video/mp4'];
  else [method, field, ctype] = ['sendPhoto', 'photo', 'image/' + (ext.slice(1) || 'png')];
  const answers = (b.answers || []).map(Number).filter(Number.isFinite);
  let replyMid = null;
  if (answers.length && !b.no_reply) replyMid = H.msgBySeqIn(thread, Math.min(...answers))?.mid || null;
  else if (!b.no_reply && !answers.length) replyMid = H.topic(thread).last_mid || null;
  let caption = b.caption || null, capHtml = !!b.html;
  if (caption && !capHtml && !b.plain) { caption = mdToHtml(caption); capHtml = true; }
  const s = H.sendFile(thread, p, { method, field, ctype, caption, html: capHtml, replyMid, kind: field });
  if (answers.length) H.markAnswered(thread, answers, s.msgId);
  const r = await firstMid(s.jobIds, 120000);
  if (r.error) return res(`send failed: ${r.error}`, 1);
  const via = s.viaPanel ? ' — больше лимита Telegram: в топик ушла кнопка на файл в Mini App' : '';
  const notes = answers.length ? RL.onAnswered(thread, answers, `[файл] ${p}${b.caption ? ' — ' + b.caption : ''}`) : [];
  return res(`sent ${field} mid=${r.mid} thread=${thread} (${fs.statSync(p).size} bytes)${via}${notes.length ? '\n' + notes.join('\n') : ''}`);
}

// --- tg-share.py -----------------------------------------------------------------------
// Ссылка «Поделиться» на папку целиком или на файлы — по просьбе владельца. В топик уходит
// сообщение со ссылкой и кнопками «Переслать» / «Отозвать».
export async function share(b) {
  const thread = ctx(b);
  const paths = (b.paths || []).filter(Boolean);
  if (!paths.length) return res('usage: tg-share.py <папка или файл> [ещё…] [--days N]', 1);
  const s = SH.createFromPaths(paths, { thread, days: b.days || SH.DEFAULT_DAYS, by: 'агент' });
  if (s.error) return res(`share failed: ${s.error}`, 1);
  const r = await firstMid(SH.announce(thread, s).jobIds || [], 60000);
  if (r.error) return res(`link ${s.url} created, but the topic message failed: ${r.error}`, 1);
  return res(`shared ${s.count} file(s), ${SH.sizeText(s.size)}: ${s.url}\nvalid until ${SH.expiresText(s.expires)}; the link with Forward/Revoke buttons is posted in the topic (mid=${r.mid}).`);
}

// --- tg-progress.py --------------------------------------------------------------------
export async function progress(b) {
  const thread = ctx(b);
  if (b.clear) { H.ensureTopic(thread, { progress_mid: null }); return res(`progress cleared thread=${thread}`); }
  if (b.text == null) return res('need text (or --clear)', 1);
  const t = H.topic(thread);
  if (t.progress_mid) {
    try {
      await TG.call('editMessageText', { chat_id: H.chat(), message_id: t.progress_mid, text: b.text }, { timeout: 12 });
      logOut(thread, b.text, 'progress', t.progress_mid);
      return res(`progress edited mid=${t.progress_mid} thread=${thread}`);
    } catch (e) {
      if (/not modified/i.test(e.description || '')) return res(`progress unchanged mid=${t.progress_mid} thread=${thread}`);
      if (!(e instanceof TG.TGError)) {
        OB.enqueue({ thread, method: 'editMessageText', ordered: false, dedupe: `edit:${t.progress_mid}`, params: { chat_id: H.chat(), message_id: t.progress_mid, text: b.text } });
        logOut(thread, b.text, 'progress', t.progress_mid);
        return res(`progress edited mid=${t.progress_mid} thread=${thread} (queued)`);
      }
    }
  }
  const s = H.sendText(thread, b.text, { kind: 'progress' });
  const r = await firstMid(s.jobIds);
  if (r.error) return res(`progress failed: ${r.error}`, 1);
  if (Number.isFinite(r.mid)) H.ensureTopic(thread, { progress_mid: r.mid });
  return res(`progress new mid=${r.mid} thread=${thread}`);
}

// Прогресс правится на месте — в истории веба держим одну запись на сообщение.
function logOut(thread, text, kind, mid) {
  const m = q("SELECT id FROM messages WHERE mid=? AND dir='out' ORDER BY id DESC LIMIT 1").get(mid);
  if (m) { q('UPDATE messages SET text=?, ts=? WHERE id=?').run(text, now(), m.id); H.emitMessage(m.id); }
}

// --- tg-react.py -----------------------------------------------------------------------
export async function react(b) {
  const thread = ctx(b);
  const mid = b.mid || H.topic(thread).last_mid;
  if (!b.clear && !b.emoji) return res('need an emoji (or --clear)', 1);
  if (!mid) return res(`no --mid and no known last message for thread ${thread}`, 1);
  // message_id общие на весь чат — реагировать можно только на сообщения своего топика.
  if (!q('SELECT 1 FROM messages WHERE (mid=? OR status_mid=?) AND thread=? LIMIT 1').get(Number(mid), Number(mid), thread)) {
    H.audit('cross-topic', { session: b.session, own: thread, detail: `react mid=${mid}` });
    return res(`SESSION_LOCK: mid ${mid} is not in this session's topic`, 1);
  }
  const params = { chat_id: H.chat(), message_id: Number(mid), reaction: b.clear ? [] : [{ type: 'emoji', emoji: b.emoji }] };
  if (b.big && !b.clear) params.is_big = true;
  await TG.call('setMessageReaction', params, { timeout: 12 });
  return res(`reacted ${b.emoji || '(cleared)'} on mid=${mid} thread=${thread}${b.clear ? ' (cleared)' : ''}`);
}

// --- tg-typing.py (один пинок; цикл — в клиенте) ----------------------------------------
export async function typing(b) {
  const thread = ctx(b);
  try {
    await TG.call('sendChatAction', { chat_id: H.chat(), message_thread_id: thread, action: b.action || 'typing' }, { timeout: 10 });
    return res('ok');
  } catch (e) { return res(`chat action error: ${e.message}`); }
}

// --- tg-status.py ----------------------------------------------------------------------
export async function status(b) {
  const thread = ctx(b);
  const { text, counts } = H.statusSummary(thread, true);
  let out = text;
  if (b.post) {
    H.notice(thread, '📊 status\n' + text);
  }
  return res(out, counts.unread + counts.pending || counts.stop ? 10 : 0);
}

// --- tg-conf.py ------------------------------------------------------------------------
export async function conf(b) {
  const thread = ctx(b);
  const bad = (e) => res(`CONF_ERROR: ${e}`, 1);
  if (b.cmd === 'list') { const l = CF.listFor(thread); return res(l.length ? l.join('\n') : '(конф нет)'); }
  if (b.cmd === 'create') {
    const r = await CF.create(thread, String(b.to || '').split(',').map((x) => x.trim()).filter(Boolean), b.title, b.text);
    if (r.error) return bad(r.error);
    return res(r.status === 'open'
      ? `CONF_CREATED id=${r.id}: топик создан, первое сообщение разбудит всех. Ответы придут входящими — держи tg-wait. Писать дальше: tg-conf.py say ${r.id} "…"`
      : `CONF_PENDING id=${r.id}: владелец решает, создавать ли конфу. Ответ придёт входящим — держи tg-wait, второй раз не создавай.`);
  }
  if (b.cmd === 'channel' || (b.cmd === 'say' && b.id === 'channel')) {
    const r = await CF.channelPost(thread, b.text, String(b.about || '').split(',').map((x) => x.trim()).filter(Boolean));
    if (r.error) return bad(r.error);
    if (r.paused) return res('CONF_PAUSED: владелец поставил канал на паузу, сообщение НЕ отправлено. Когда продолжит, придёт входящее.', 1);
    return res(`CHANNEL_SENT: ${r.offline.length ? `не на связи, не разбудить: ${r.offline.join(', ')}. ` : ''}${r.woken.length ? 'разбудил ' + r.woken.join(', ') : 'никого не разбудил, агенты увидят при следующем чтении'}` +
      `${r.tooMany ? `. Подошло слишком много чатов (${r.tooMany}) — уточни --about` : ''}${r.noAll ? '. Разбудить всех (@все) в канале может только владелец' : ''}${r.unknown.length ? `. Нет таких: ${r.unknown.join(', ')}` : ''}. Ответы придут входящими`);
  }
  if (b.id === 'channel') { const o = await CF.openChannel(); if (o.error) return bad(o.error); }
  if (!b.id) return bad(`нужен номер конфы: tg-conf.py ${b.cmd} <id>`);
  if (b.cmd === 'read') { const r = CF.history(b.id, thread); return r.error ? bad(r.error) : res(r.text); }
  if (b.cmd === 'say') {
    const r = CF.say(b.id, thread, b.text);
    if (r.error) return bad(r.error);
    if (r.paused) return res('CONF_PAUSED: конфа на паузе, сообщение НЕ отправлено. Когда владелец её продолжит, придёт входящее — не повторяй раньше.', 1);
    return res(`CONF_SENT id=${b.id}: ${r.offline.length ? `не на связи, не разбудить: ${r.offline.join(', ')}. ` : ''}${r.woken.length ? 'разбудил ' + r.woken.join(', ') : 'никого не разбудил, увидят при следующем чтении (позвать — @номер)'}` +
      `${r.unknown.length ? `. Нет таких участников: ${r.unknown.join(', ')}` : ''}. До паузы осталось сообщений: ${r.left}`);
  }
  if (b.cmd === 'end') {
    const c = CF.get(b.id);
    if (!c || c.creator !== thread) return bad('закончить может только тот, кто собрал конфу, или владелец');
    if (c.status === 'pending') { const r = CF.cancel(c.id); return r.error ? bad(r.error) : res(`CONF_CANCELLED id=${c.id}: владельцу решать больше нечего, карточка закрыта`); }
    const r = CF.end(c.id, H.stripStatus(H.topic(thread)?.name || ''), String(b.text || '').trim());
    return r.error ? bad(r.error) : res(`CONF_ENDED id=${c.id}`);
  }
  return bad('неизвестная команда');
}

// --- tg-ask.py: написать другому агенту (через двойное подтверждение владельца) ------------
// Поднимется ли адресат — одной фразой для отправителя.
async function wakeNote(id) {
  const w = await Promise.race([RL.wakeResult.get(id), sleep(8000)]);
  if (!w) return '';
  if (w.listening) return ' Адресат на связи.';
  if (w.ok) return w.warning ? ` Адресат спит: ${w.warning}.` : ' Адресата бужу.';
  if (/уже (будим|работает)/i.test(w.error || '')) return ' Адресата уже будят.';
  return ` ⚠️ Адресата не разбудить: ${w.error}. Прочитает, когда откроют его чат, — не жди его.`;
}

export async function ask(b) {
  const thread = ctx(b);
  if (b.cmd === 'chats') {
    const rows = RL.chats(thread);
    const ago = (ts) => {
      if (!ts) return '—';
      const s = now() - ts;
      return s < 3600 ? `${Math.max(1, Math.round(s / 60))} мин назад` : s < 86400 ? `${Math.round(s / 3600)} ч назад` : `${Math.round(s / 86400)} дн назад`;
    };
    return res(rows.length
      ? 'Живые чаты, свежие сверху (tg-ask.py --to <номер> "текст"). «владелец» — когда владелец писал туда, «агент» — когда агент чата последний раз отвечал:\n' +
        rows.map((t) => `  ${t.thread}  ${t.name}\n         владелец писал ${ago(t.ownerAt)} · агент отвечал ${ago(t.agentAt)}${t.listening ? ' · слушает сейчас' : ''}${t.free ? ' · можно без подтверждения владельца' : ''}`).join('\n')
      : '(других живых чатов нет)');
  }
  if (b.cmd === 'end') {
    let id = b.id ? Number(b.id) : null;
    if (!id && b.to) id = RL.activeDialog(thread, Number(b.to))?.id || null;
    const d = id ? q("SELECT * FROM dialogs WHERE id=?").get(id) : null;
    if (!d || (d.a !== thread && d.b !== thread)) return res(`ASK_ERROR: у тебя нет диалога ${b.id ? '#' + b.id : 'с этим чатом'}`, 1);
    const r = RL.endDialog(id, `агент «${H.stripStatus(H.topic(thread)?.name || '')}»`);
    return r.error ? res(`ASK_ERROR: ${r.error}`, 1) : res(`DIALOG_CLOSED id=${id}`);
  }
  if (b.cmd === 'dialogs') {
    const rows = RL.dialogs(thread);
    if (!rows.length) return res('(открытых диалогов нет)');
    return res(rows.map((d) => {
      const other = d.a === thread ? d.b : d.a;
      const left = d.remaining != null ? `осталось ${d.remaining} сообщ.` : `до ${new Date(d.expires * 1000).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })}`;
      return `#${d.id} ↔ «${d.a === thread ? d.bName : d.aName}» (чат ${other}), ${left}`;
    }).join('\n'));
  }
  if (b.cmd === 'cancel') {
    if (!b.id) return res('usage: tg-ask.py cancel <id>', 1);
    const r = RL.cancel(Number(b.id), thread);
    return r.error ? res(`ASK_ERROR: ${r.error}`, 1) : res(`ASK_CANCELLED id=${b.id}: запрос отозван, карточки у владельца закрыты`);
  }
  if (b.cmd === 'status' || b.cmd === 'list') {
    const rows = RL.listFor(thread, b.id ? Number(b.id) : null);
    if (!rows.length) return res(b.id ? `нет запроса #${b.id}` : '(запросов нет)');
    return res(rows.slice(0, 20).map((r) => r.from_thread === thread
      ? `#${r.id} → «${r.toName}»: ${RL.STATUS_RU[r.status] || r.status} — ${r.text.slice(0, 80)}`
      : `#${r.id} ← от «${r.fromName}»: ${r.status === 'answered' ? 'ты ответил' : 'ждёт твоего ответа (--answers ' + r.in_seq + ')'} — ${r.text.slice(0, 80)}`).join('\n'));
  }
  const text = String(b.text || '').trim();
  if (!text) return res('usage: tg-ask.py --to <номер чата> "текст"   (список: tg-ask.py chats)', 1);
  const tgt = RL.resolveTarget(b.to, thread);
  if (tgt.error) return res(`ASK_ERROR: ${tgt.error}`, 1);
  const r = RL.ask(thread, tgt.thread, text, null, b.quote ? Number(b.quote) : null);
  const who = `«${H.stripStatus(H.topic(tgt.thread)?.name || '')}»`;
  if (r.error) return res(`ASK_ERROR: ${r.error}`, 1);
  if (r.status === 'rejected') return res(`ASK_DENIED id=${r.id}: правило владельца запрещает писать ${who}`, 1);
  if (r.status === 'delivered') return res(`ASK_DELIVERED id=${r.id} → ${who} (без подтверждения: ${r.how}).${await wakeNote(r.id)} Ответ придёт в твой топик входящим сообщением — держи tg-wait.`);
  return res(`ASK_PENDING id=${r.id} → ${who}: нужно два подтверждения владельца (отправить, затем принять у адресата), ответ адресата он тоже одобряет. ` +
    'О каждом шаге и об ответе узнаешь входящими сообщениями в своём топике — держи tg-wait. Состояние: tg-ask.py status ' + r.id);
}

// --- tg-dispatcher -----------------------------------------------------------------------
// Дешёвая проверка для запуска по расписанию: нужен ли ещё один диспетчер. Ничего не
// закрепляет — запуск, увидев ALIVE, сразу заканчивается, не тратя лимиты.
export function dispatchAlive() {
  const i = LA.dispatcherInfo();
  const u = H.planUsage();
  const limits = !u || now() - u.at > 50 * 60 ? '\nLIMITS_STALE' : '';
  return res((i.online ? `DISPATCHER_ALIVE (${i.title || 'сессия ' + (i.session || '?').slice(0, 8)})` : 'DISPATCHER_NEEDED') + limits);
}

// Лимиты плана приносит сессия Claude (get_usage) — сервис только хранит и показывает.
export function usage(b) {
  let plan = b.plan;
  if (typeof plan === 'string') { try { plan = JSON.parse(plan); } catch { return res('USAGE_ERROR: не JSON', 1); } }
  if (plan && plan.plan && plan.plan.windows) plan = plan.plan; // передали весь ответ get_usage
  return H.setPlanUsage(plan) ? res('USAGE_SAVED') : res('USAGE_ERROR: нет windows с label/percentUsed', 1);
}

export async function dispatchWait(b) {
  const deny = LA.claimDispatcher(b.session, b.host_session);
  if (deny) return res(deny, 1);
  const { wakes: rows, ops } = await LA.dispatcherWait(b.session, Math.min(Number(b.chunk || 50), 55));
  if (!rows.length && !ops.length) return { state: 'continue', out: '', code: 0 };
  const d = LA.desktopSessions(true);
  // Вывод сам говорит, что делать по шагам: диспетчер на Haiku не должен ничего додумывать
  // (однажды он склеил отчёт с ожиданием в одну фоновую команду и потерял заявку).
  const py = `python "${path.join(os.homedir(), '.claude', 'skills', 'tg', 'tg-dispatch.py')}"`;
  let n = 0;
  const lines = rows.map((w) => {
    const t = H.topic(w.thread) || {};
    const s = d.byLocal.get(w.local_id) || {};
    return `WAKE id=${w.id} session_id=${w.local_id} thread=${w.thread} title=${JSON.stringify(s.title || t.name || '')}\nMESSAGE: ${w.prompt}\n` +
      `STEP ${++n}: SendMessage to="${w.local_id}" with exactly the MESSAGE text above (ToolSearch "select:SendMessage" if the tool is deferred).\n` +
      `STEP ${++n}: in the FOREGROUND run: ${py} report --id ${w.id} --result "<delivered|queued|error: reason — what SendMessage returned>"`;
  });
  const MG = 'mcp__ccd_session_mgmt__';
  for (const o of ops) {
    const sid = o.local_id;
    if (o.op === 'interrupt') {
      const msg = `❗ Срочно: владелец нажал «Срочно» на своём сообщении в тг (seq=${o.value}) — мост прервал твой ход. ` +
        'Сейчас: tg-inbox.py, ответь на срочное (--answers). Потом продолжи прерванную работу с того места, где остановился; ' +
        'если команда оборвалась на середине — перезапусти её. Перед концом хода снова держи tg-wait.py в фоне.';
      lines.push(`SESSION_OP id=op${o.id} session_id=${sid} thread=${o.thread} op=interrupt
` +
        `WHY: the owner (${o.by_whom || 'owner'}) pressed «Срочно» in Telegram — interrupt that agent's turn so it reads the urgent message now. This is part of your dispatcher job (tg-dispatcher skill, SESSION_OP), not out of scope.
` +
        `MESSAGE: ${msg}
` +
        `STEP ${++n}: call ${MG}stop_session with session_id="${sid}" (ToolSearch "select:${MG}stop_session" if deferred) — the same as pressing Stop; if it says the session is idle, that is fine, go on.
` +
        `STEP ${++n}: SendMessage to="${sid}" with exactly the MESSAGE text above (ToolSearch "select:SendMessage" if deferred).
` +
        `STEP ${++n}: in the FOREGROUND run: ${py} report --id op${o.id} --result "ok stopped" (or "ok idle" if stop_session said it was idle) — or --result "error: <what the tool returned>"`);
      continue;
    }
    const set = o.op === 'effort' ? `${MG}set_session_effort with session_id="${sid}" effort="${o.value}", then `
      : o.op === 'model' ? `${MG}set_session_model with session_id="${sid}" model="${o.value}", then ` : '';
    const who = o.by_whom && o.by_whom !== 'авто' && o.by_whom !== '/limits' ? `the owner (${o.by_whom}) pressed the button in Telegram` : 'the owner opened /limits in Telegram';
    const what = o.op === 'info' ? 'see the current model and thinking effort of' : `switch the ${o.op === 'effort' ? 'thinking effort' : 'model'} of`;
    lines.push(`SESSION_OP id=op${o.id} session_id=${sid} thread=${o.thread} op=${o.op}${o.value ? ' value=' + o.value : ''}\n` +
      `WHY: ${who} to ${what} this session — this is part of your dispatcher job (tg-dispatcher skill, SESSION_OP), not out of scope.\n` +
      `STEP ${++n}: call ${set}${MG}get_session with session_id="${sid}" (ToolSearch "select:${MG}get_session,${MG}set_session_effort,${MG}set_session_model" if deferred). Do not ask anything, do not change anything else.\n` +
      `STEP ${++n}: in the FOREGROUND run: ${py} report --id op${o.id} --result "ok model=<model from get_session> effort=<effort from get_session>"  — or --result "error: <what the tool returned>" if a call failed or was refused`);
  }
  return { state: 'arrived', code: 0,
    out: `WAKE_REQUESTS ${rows.length}${ops.length ? ` SESSION_OPS ${ops.length}` : ''}\n=== ACTION REQUIRED NOW — do every step in order, one command per step ===\n\n${lines.join('\n\n')}\n\n` +
      `LAST STEP: re-arm in the BACKGROUND (run_in_background: true), as its own separate command: ${py} wait\n` +
      'Never put report and wait into one command. Never end your turn before the last step.' };
}

export function dispatchReport(b) {
  const deny = LA.claimDispatcher(b.session, b.host_session);
  if (deny) return res(deny, 1);
  const op = /^op(\d+)$/.exec(String(b.id || ''));
  const ok = op ? LA.opReport(Number(op[1]), String(b.result || '')) : LA.dispatcherReport(Number(b.id), String(b.result || ''));
  return res(ok ? `reported ${op ? 'session op' : 'wake'} ${b.id}: ${b.result}` : `no such ${op ? 'session op' : 'wake'} ${b.id}`, ok ? 0 : 1);
}
