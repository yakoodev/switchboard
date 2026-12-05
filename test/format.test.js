import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mdToHtml, chunkText, stripHtml } from '../src/format.js';

test('md → Telegram HTML: экранирование, код, ссылки, цитаты', () => {
  assert.equal(mdToHtml('**a** < b & `x<y>`'), '<b>a</b> &lt; b &amp; <code>x&lt;y&gt;</code>');
  assert.equal(mdToHtml('[t](https://e.com/a)'), '<a href="https://e.com/a">t</a>');
  assert.equal(mdToHtml('> q1\n> q2\nok'), '<blockquote>q1\nq2</blockquote>\nok');
  assert.equal(mdToHtml('```js\nlet a = 1 < 2;\n```'), '<pre><code class="language-js">let a = 1 &lt; 2;</code></pre>');
  assert.equal(mdToHtml('```\nplain\n```'), '<pre>plain</pre>');
});

test('md → Telegram: спойлер, заголовок, списки, линия, курсив/жирный', () => {
  assert.equal(mdToHtml('пароль: ||s3cr<et||'), 'пароль: <tg-spoiler>s3cr&lt;et</tg-spoiler>');
  assert.equal(mdToHtml('## Итог'), '<b>Итог</b>');
  assert.equal(mdToHtml('- a\n* b\n  + c'), '• a\n• b\n  • c');
  assert.equal(mdToHtml('- [ ] todo\n- [x] done'), '☐ todo\n☑ done');
  assert.equal(mdToHtml('a\n---\nb'), 'a\n──────────\nb');
  assert.equal(mdToHtml('***x*** **b** *i* _j_ ~~s~~'), '<b><i>x</i></b> <b>b</b> <i>i</i> <i>j</i> <s>s</s>');
  assert.equal(mdToHtml('\\*не курсив\\*'), '*не курсив*');
});

test('md → Telegram: обычный текст не портится', () => {
  assert.equal(mdToHtml('5 * 3 * 2 = 30'), '5 * 3 * 2 = 30');
  assert.equal(mdToHtml('a || b || c'), 'a || b || c');
  assert.equal(mdToHtml('file_name_v2.txt и snake_case'), 'file_name_v2.txt и snake_case');
  assert.equal(mdToHtml('`a || b` и `**x**`'), '<code>a || b</code> и <code>**x**</code>');
  assert.equal(mdToHtml('#hashtag'), '#hashtag');
});

test('md → Telegram: таблица и длинная цитата', () => {
  assert.equal(mdToHtml('| Имя | Размер |\n|---|---:|\n| **a.mp4** | 12 МБ |\n| bb | 3 |'),
    '<pre>Имя    Размер\n─────  ──────\na.mp4  12 МБ\nbb     3</pre>');
  const long = Array.from({ length: 8 }, (_, i) => `> l${i}`).join('\n');
  assert.ok(mdToHtml(long).startsWith('<blockquote expandable>l0\n'));
  assert.ok(mdToHtml('> one').startsWith('<blockquote>one'));
});

test('нарезка по строкам и жёсткая нарезка длинной строки', () => {
  assert.deepEqual(chunkText('abc', 10), ['abc']);
  assert.deepEqual(chunkText('aaaa\nbbbb\ncccc', 10), ['aaaa\nbbbb\n', 'cccc']);
  assert.deepEqual(chunkText('x'.repeat(25), 10), ['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)]);
});

test('снятие разметки при отказе Telegram', () => {
  assert.equal(stripHtml('<b>a</b> &lt;b&gt; &amp;'), 'a <b> &');
});
