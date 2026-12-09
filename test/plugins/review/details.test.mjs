// plugins/review/scripts/details.mjs: the top-level <details> blocks the approval card and the pull request summary are built from.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeFences, detailsBlock, escapeDetails } from '../../../plugins/review/scripts/details.mjs';

test('detailsBlock: 0-indent top-level block, single-line escaped summary, body trimmed', () => {
  assert.equal(detailsBlock('评审意见', '\n正文\n'), '<details>\n<summary>评审意见</summary>\n\n正文\n\n</details>');
  assert.equal(detailsBlock('第一行\n  第二行 <b>', '正文'), '<details>\n<summary>第一行 第二行 &lt;b></summary>\n\n正文\n\n</details>');
  assert.equal(detailsBlock('空', undefined), '<details>\n<summary>空</summary>\n\n\n\n</details>');
});

test('escapeDetails: literal tags outside code are escaped, code keeps them', () => {
  assert.equal(escapeDetails('a </details> b <details> c <DETAILS>'), 'a &lt;/details> b &lt;details> c &lt;DETAILS>');
  assert.equal(escapeDetails('```html\n</details>\n```\n</details>'), '```html\n</details>\n```\n&lt;/details>');
  assert.equal(escapeDetails('~~~\n<details>\n~~~'), '~~~\n<details>\n~~~');
  assert.equal(escapeDetails('行内 `</details>` 代码、``a ` </details>`` 与 </details>'), '行内 `</details>` 代码、``a ` </details>`` 与 &lt;/details>');
  assert.equal(escapeDetails('转义的 \\`</details>\\` 不是代码'), '转义的 \\`&lt;/details>\\` 不是代码');
  assert.equal(escapeDetails('孤立的 ` 后面 </details>'), '孤立的 ` 后面 &lt;/details>');
  assert.equal(escapeDetails('`未闭合\n\n</details> 段落之外`'), '`未闭合\n\n&lt;/details> 段落之外`', '行内 span 不跨段落');
  // 信息串含反引号的不是围栏：```示例``` 是行内代码。
  assert.equal(escapeDetails('```示例```\n</details>'), '```示例```\n&lt;/details>');
});

test('fences: an unclosed fence is closed so it cannot swallow what follows; a closed or longer one is left alone', () => {
  assert.equal(closeFences('结论\n```js\ncode'), '结论\n```js\ncode\n```');
  assert.equal(closeFences('~~~\ncode\n~~~~'), '~~~\ncode\n~~~~');
  assert.equal(closeFences('````\n```\ninner'), '````\n```\ninner\n````');
  assert.equal(closeFences('没有围栏\n1. 编号'), '没有围栏\n1. 编号');
  assert.equal(closeFences(undefined), '');
  assert.equal(detailsBlock('t', '```js\n</details>'), '<details>\n<summary>t</summary>\n\n```js\n</details>\n```\n\n</details>');
});

test('an ATX heading is a block of its own: its lone backtick does not pair with a backtick of the text below and hide a </details> line', () => {
  assert.equal(escapeDetails('# 标题 `孤立\n</details>\n正文 `代码`'), '# 标题 `孤立\n&lt;/details>\n正文 `代码`');
  assert.equal(escapeDetails('正文 `孤立\n## 标题\n</details> 与 `代码`'), '正文 `孤立\n## 标题\n&lt;/details> 与 `代码`');
  assert.equal(escapeDetails('###\n</details>'), '###\n&lt;/details>');
  // CRLF：标题行末的 \r 不影响判断，空标题 `##\r\n` 同样是块边界。
  assert.equal(escapeDetails('## 标题 `孤立\r\n</details>\r\n正文 `代码`'), '## 标题 `孤立\r\n&lt;/details>\r\n正文 `代码`');
  assert.equal(escapeDetails('正文 `孤立\r\n##\r\n</details>\r\n`x`'), '正文 `孤立\r\n##\r\n&lt;/details>\r\n`x`');
  // 标题自己的行内代码照常保护；不是标题（`#` 后无空白、缩进 4 格）的行仍是同一段落。
  assert.equal(escapeDetails('# 标题 `</details>`'), '# 标题 `</details>`');
  assert.equal(escapeDetails('#号 `孤立\n正文 </details> `x`'), '#号 `孤立\n正文 </details> `x`');
  assert.equal(escapeDetails('段落 `孤立\n    # 缩进代码 </details> `x`'), '段落 `孤立\n    # 缩进代码 </details> `x`');
});

test('a closing fence line may be followed only by spaces, tabs and a CR: a no-break space does not close it', () => {
  assert.equal(escapeDetails('```\ncode\n``` \n</details>'), '```\ncode\n``` \n</details>\n```');
  assert.equal(closeFences('```\ncode\n``` '), '```\ncode\n``` \n```');
  assert.equal(closeFences('```\ncode\n```　'), '```\ncode\n```　\n```');
  assert.equal(escapeDetails('```\r\ncode\r\n```\t \r\n</details>'), '```\r\ncode\r\n```\t \r\n&lt;/details>');
  assert.equal(closeFences('```\r\ncode\r\n```\r'), '```\r\ncode\r\n```\r');
});

test('many short inline code spans in one block: the trailing tag is still found', () => {
  const spans = 100_000;
  const escaped = escapeDetails(`${'`a` '.repeat(spans)}</details>\n\n\`\`b\`\` </details> \`\`c\`\``);
  assert.ok(escaped.startsWith('`a` `a` ') && escaped.endsWith('&lt;/details>\n\n``b`` &lt;/details> ``c``'), '长度不同的串互不配对，span 内原样');
  // 配对规则不变：等长配对、较长的串不被短的闭合、孤立的不配。
  assert.equal(escapeDetails('``a ` </details> `` </details> ` </details>'), '``a ` </details> `` &lt;/details> ` &lt;/details>');
});

test('a line starting with <details / </details is a block of its own: backticks of the lines around it cannot wrap it into a code span', () => {
  assert.equal(escapeDetails('复核时见到单个 `\n</details>\n后续风险与 `x`'), '复核时见到单个 `\n&lt;/details>\n后续风险与 `x`');
  assert.equal(escapeDetails('前文 `孤立\n   <details open>\n后文 `x`'), '前文 `孤立\n   &lt;details open>\n后文 `x`');
  assert.equal(escapeDetails('复核 `\r\n</DETAILS>\r\n后续 `x`'), '复核 `\r\n&lt;/DETAILS>\r\n后续 `x`');
  // 不是行首标签（缩进 4 格、标签名更长）仍在同一段落里，行内 span 照常保护。
  assert.equal(escapeDetails('段落 `孤立\n    </details> `x`'), '段落 `孤立\n    </details> `x`');
  assert.equal(escapeDetails('段落 `孤立\n<detailsx> `x`'), '段落 `孤立\n<detailsx> `x`');
  // 围栏里的标签行不动。
  assert.equal(escapeDetails('```\n</details>\n```'), '```\n</details>\n```');
});

test('detailsBlock summary: whitespace runs holding a line break become one space, other runs stay (a long run of spaces is kept)', () => {
  assert.equal(detailsBlock('a \t\r\n \t b  c', 'x'), '<details>\n<summary>a b  c</summary>\n\nx\n\n</details>');
  assert.equal(detailsBlock(`${' '.repeat(200_000)}a${' '.repeat(200_000)}b`, 'x'), `<details>\n<summary>a${' '.repeat(200_000)}b</summary>\n\nx\n\n</details>`);
});
