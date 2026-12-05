// Markdown → Telegram HTML и нарезка длинных сообщений (порт из tglib.py, поведение то же).
export const MAX_MSG = 4096;

export const htmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// В Telegram: ||секрет|| → спойлер (скрыт до нажатия), `код` → моноширинный, копируется
// нажатием, ```lang …``` → блок с кнопкой «Копировать». Заголовки → жирный, списки → «•»,
// таблицы → выровненный моноширинный блок, длинная цитата сворачивается.
export function mdToHtml(text) {
  const stash = [];
  const keep = (html) => { stash.push(html); return `\x00${stash.length - 1}\x00`; };
  text = String(text).replace(/\r\n/g, '\n');
  text = text.replace(/```([\w+#.-]*)[^\S\n]*\n?([\s\S]*?)```/g, (_, lang, c) => {
    const code = htmlEscape(c.replace(/\n+$/, ''));
    return keep(lang ? `<pre><code class="language-${lang}">${code}</code></pre>` : `<pre>${code}</pre>`);
  });
  text = tables(text, keep);
  text = text.replace(/`([^`\n]+)`/g, (_, c) => keep('<code>' + htmlEscape(c) + '</code>'));
  text = text.replace(/\\([\\`*_~|>#[\]()+-])/g, (_, c) => keep(htmlEscape(c)));
  text = htmlEscape(text);
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|tg:\/\/[^\s)]+)\)/g, (_, t, u) => `<a href="${u}">${t}</a>`);
  text = text.replace(/^[^\S\n]*#{1,6}[^\S\n]+(.+?)[^\S\n]*#*$/gm, '<b>$1</b>');
  text = text.replace(/^[^\S\n]*(?:-{3,}|\*{3,}|_{3,})[^\S\n]*$/gm, '──────────');
  text = text.replace(/^([^\S\n]*)[-*+][^\S\n]+\[([ xX])\][^\S\n]+/gm, (_, ind, x) => `${ind}${x === ' ' ? '☐' : '☑'} `);
  text = text.replace(/^([^\S\n]*)[-*+][^\S\n]+/gm, '$1• ');
  text = text.replace(/\|\|(?!\s)([^|\n]+?)(?<!\s)\|\|/g, '<tg-spoiler>$1</tg-spoiler>');
  text = text.replace(/\*\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*\*/g, '<b><i>$1</i></b>');
  text = text.replace(/\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*/g, '<b>$1</b>');
  text = text.replace(/(?<![\w_])__(?!\s)([^_\n]+?)(?<!\s)__(?![\w_])/g, '<b>$1</b>');
  text = text.replace(/(?<![*\w])\*(?![\s*])([^*\n]+?)(?<![\s*])\*(?![*\w])/g, '<i>$1</i>');
  text = text.replace(/(?<![\w_])_(?![\s_])([^_\n]+?)(?<![\s_])_(?![\w_])/g, '<i>$1</i>');
  text = text.replace(/~~(?!\s)([^~\n]+?)(?<!\s)~~/g, '<s>$1</s>');
  const out = [];
  let buf = [];
  const flush = () => {
    if (buf.length) out.push(`<blockquote${buf.length > 6 ? ' expandable' : ''}>` + buf.join('\n') + '</blockquote>');
    buf = [];
  };
  for (const ln of text.split('\n')) {
    if (ln === '&gt;' || ln.startsWith('&gt; ')) buf.push(ln.startsWith('&gt; ') ? ln.slice(5) : '');
    else { flush(); out.push(ln); }
  }
  flush();
  text = out.join('\n');
  for (let i = stash.length - 1; i >= 0; i--) text = text.split(`\x00${i}\x00`).join(stash[i]);
  return text;
}

// Markdown-таблица (строки с «|» и разделитель |---|) → моноширинный блок с выравниванием:
// в Telegram таблиц нет, а так колонки читаются.
function tables(text, keep) {
  const lines = text.split('\n');
  const out = [];
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isSep = (l) => /^\s*\|(\s*:?-{2,}:?\s*\|)+\s*$/.test(l);
  for (let i = 0; i < lines.length; i++) {
    if (!(isRow(lines[i]) && i + 1 < lines.length && isSep(lines[i + 1]))) { out.push(lines[i]); continue; }
    const rows = [];
    let j = i;
    for (; j < lines.length && isRow(lines[j]); j++) if (!isSep(lines[j])) rows.push(cells(lines[j]));
    const n = Math.max(...rows.map((r) => r.length));
    const w = Array.from({ length: n }, (_, c) => Math.max(...rows.map((r) => (r[c] || '').length)));
    const fmt = (r) => r.concat(Array(n - r.length).fill('')).map((c, k) => c.padEnd(w[k])).join('  ').trimEnd();
    const body = [fmt(rows[0]), w.map((x) => '─'.repeat(x)).join('  '), ...rows.slice(1).map(fmt)];
    out.push(keep('<pre>' + htmlEscape(body.join('\n')) + '</pre>'));
    i = j - 1;
  }
  return out.join('\n');
}
const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim().replace(/\*\*|__|`/g, ''));

// Грубое снятие разметки: используется, когда Telegram отверг HTML (can't parse entities) —
// лучше доставить текст без форматирования, чем не доставить вовсе.
export function stripHtml(s) {
  return String(s).replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

export function chunkText(text, limit = MAX_MSG) {
  if (text.length <= limit) return [text];
  const chunks = [];
  let cur = '';
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) || []) {
    if (line.length > limit) {
      if (cur) { chunks.push(cur); cur = ''; }
      for (let i = 0; i < line.length; i += limit) {
        const piece = line.slice(i, i + limit);
        if (piece.length === limit) chunks.push(piece); else cur = piece;
      }
      continue;
    }
    if (cur.length + line.length > limit) { chunks.push(cur); cur = line; } else cur += line;
  }
  if (cur) chunks.push(cur);
  return chunks;
}
