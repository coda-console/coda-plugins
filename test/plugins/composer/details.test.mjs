import assert from 'node:assert/strict';
import test from 'node:test';
import { closeFence, detailsBlock, escapeDetails } from '../../../plugins/composer/scripts/details.mjs';

test('detailsBlock：0 缩进、含空行的标准折叠块；摘要压成单行并转义 <', () => {
  assert.equal(detailsBlock('未关闭的必须修（2 条）', '- a\n- b'), '<details>\n<summary>未关闭的必须修（2 条）</summary>\n\n- a\n- b\n\n</details>');
  assert.equal(detailsBlock('第一行\n  第二行 <b>x</b>', '正文'), '<details>\n<summary>第一行 第二行 &lt;b>x&lt;/b></summary>\n\n正文\n\n</details>');
});

test('detailsBlock：正文里围栏与行内代码之外的 <details / </details 转义，代码里原样保留', () => {
  const body = ['正文里有 </details> 与 <DETAILS open>', '行内 `</details>` 不动，``a ` </details> b`` 也不动', '```html', '</details>', '```', '~~~', '<details>', '~~~', '````', '```', '</details>', '````', '之后 </Details> 又要转义'].join('\n');
  const out = escapeDetails(body).split('\n');
  assert.deepEqual(out, ['正文里有 &lt;/details> 与 &lt;DETAILS open>', '行内 `</details>` 不动，``a ` </details> b`` 也不动', '```html', '</details>', '```', '~~~', '<details>', '~~~', '````', '```', '</details>', '````', '之后 &lt;/Details> 又要转义']);
  const block = detailsBlock('x', '前文 </details> 后文');
  assert.equal(block.match(/<\/details>/g).length, 1, '只剩外层那一个闭合标签');
  assert.ok(block.endsWith('\n\n</details>'));
});

test('escapeDetails：没有闭合的反引号不当成行内代码，其余标签不动', () => {
  assert.equal(escapeDetails('孤立的 ` 反引号 </details>'), '孤立的 ` 反引号 &lt;/details>');
  assert.equal(escapeDetails('<div> <summary>s</summary> a < b'), '<div> <summary>s</summary> a < b');
});

test('escapeDetails：行首三反引号带反引号的是行内代码不是围栏；信息字符串没有反引号的才是围栏', () => {
  assert.equal(escapeDetails('```示例``` 后面 </details>'), '```示例``` 后面 &lt;/details>', '行内代码 span，后面的正文照常转义');
  assert.equal(escapeDetails('```示例```\n</details>\n后文 </details>'), '```示例```\n&lt;/details>\n后文 &lt;/details>', '没有进入围栏');
  assert.equal(escapeDetails('```js\n</details>\n```\n</details>'), '```js\n</details>\n```\n&lt;/details>');
  assert.equal(escapeDetails('~~~ a`b\n</details>\n~~~'), '~~~ a`b\n</details>\n~~~', '波浪线围栏的信息字符串可以含反引号');
});

test('escapeDetails：代码 span 之外的反斜杠转义先吃掉，转义的反引号不是 span 起点', () => {
  assert.equal(escapeDetails('转义 \\` 之后 </details> 还要转义，再来 `x`'), '转义 \\` 之后 &lt;/details> 还要转义，再来 `x`');
  assert.equal(escapeDetails('\\\\`</details>` 与 `</details>`'), '\\\\`</details>` 与 `</details>`', '转义的反斜杠不吃后面的反引号：它照常开 span');
  assert.equal(escapeDetails('`\\` </details>'), '`\\` &lt;/details>', 'span 里的反斜杠不是转义');
});

test('未闭合的围栏：escapeDetails 末尾补上与开启行同样的闭合围栏；已闭合的不动；closeFence 只补围栏不转义', () => {
  assert.equal(escapeDetails('结论\n```js\n未闭合 </details>'), '结论\n```js\n未闭合 </details>\n```');
  assert.equal(escapeDetails('~~~~\n```\n仍在围栏里'), '~~~~\n```\n仍在围栏里\n~~~~');
  assert.equal(escapeDetails('```\n闭合了\n```'), '```\n闭合了\n```');
  assert.equal(closeFence('结论\n```\n未闭合 </details>'), '结论\n```\n未闭合 </details>\n```');
  assert.equal(closeFence('没有围栏 </details>'), '没有围栏 </details>');
  assert.equal(closeFence(undefined), '');
});

test('detailsBlock：正文未闭合的围栏在外层 </details> 之前收束，折叠块仍配平', () => {
  assert.equal(detailsBlock('x', '前文\n```\n未闭合'), '<details>\n<summary>x</summary>\n\n前文\n```\n未闭合\n```\n\n</details>');
});

test('escapeDetails：反斜杠转义一个反引号后，剩下的双反引号开 span 并在等长闭合串处结束，之后的正文照常转义', () => {
  assert.equal(escapeDetails('\\```示例``正文 </details>``'), '\\```示例``正文 &lt;/details>``');
  assert.equal(escapeDetails('``a ` </details> b`` </details>'), '``a ` </details> b`` &lt;/details>', '长度不等的反引号串不闭合');
  assert.equal(escapeDetails('`未闭合\n\n</details>`'), '`未闭合\n\n&lt;/details>`', 'span 不跨空行');
});
