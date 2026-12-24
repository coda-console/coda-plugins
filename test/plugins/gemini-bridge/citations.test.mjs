import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blackbox } from '../../../plugins/gemini-bridge/scripts/blackbox.mjs';
import { rework, round } from './graphql-fixture.mjs';
import { candidate, extract, frame, payload, prefix } from './stream-fixture.mjs';

const citations = extract('citations', {});
const createCapture = extract('createCapture', { Date, maxStream: 1e7, maxText: 512 * 1024, citations,
  graphqlParser: extract('graphqlParser', {}), streamParser: extract('streamParser', { TextDecoder }) });
const plain = value => JSON.parse(JSON.stringify(value));

// 同一组累计全文快照，按两种传输各合成一份响应。最后一份是最终正文。
const sample = round(1);
const transports = {
  旧传输: texts => [{ type: 'request', via: 'fetch', known: true }, { type: 'response', http: 200 },
    { type: 'chunk', data: prefix + texts.map((text, i) => frame(payload([candidate('rc', text, { done: i === texts.length - 1 })]))).join('') },
    { type: 'end', end: 'eof' }],
  新传输: texts => [{ type: 'request', via: 'xhr', known: true, claim: { subscription: sample.start.subscriptionId, turn: sample.start.clientTurnId } },
    { type: 'response', http: 200 }, { type: 'chunk', data: rework(sample.response, ({ data }, i) => {
      // 采样里最后两个事件带完成标记，之前的都算中间帧。
      for (const item of data.generate.turn.response?.modelResponses ?? []) item.textResponse.text = i < 5 ? texts[0] : texts.at(-1);
    }) }],
};
function capture(steps) {
  const item = createCapture('k');
  for (const step of steps) item.receive({ key: 'k', ...step });
  return item;
}
const counts = { citeStart: 0, cite: 0, other: 0, placeholder: 0 };
const fence = '```js\nconst a = "[cite_start] [cite: 1]";\n```';

for (const [transport, respond] of Object.entries(transports)) {
  test(transport + ' · 完全合乎语法的引用标记去掉后走网络，次数和前后长度记对', () => {
    for (const [text, clean, marks] of [
      ['[cite_start]据报道 **甲**[cite: 1, 2] [cite:3]。\n[cite: 4]\n\n- 乙\t[CITE: 5]', '据报道 **甲**。\n\n\n- 乙', { citeStart: 1, cite: 4 }],
      // 不要求配对。
      ['甲 [cite: 1]乙', '甲乙', { cite: 1 }], ['[cite_start]甲', '甲', { citeStart: 1 }],
      // 代码里的字面标记保留，代码外的照常去掉。
      ['跨行 `甲\n[cite: 1] 乙` 完 [cite: 2]', '跨行 `甲\n[cite: 1] 乙` 完', { cite: 1 }],
      ['反斜杠 `a\\` 乙 [cite: 1] `b`', '反斜杠 `a\\` 乙 `b`', { cite: 1 }],
      // 结束行须同字符、不短于开头、最多缩进 3 格、后面只有空格，其余都还在围栏里。
      ...['```~', '~~~', '``', '``` 甲', '    ```'].map(line => ['```\n' + line + '\n[cite: 1]\n   ````  \n乙 [cite: 2]', '```\n' + line + '\n[cite: 1]\n   ````  \n乙', { cite: 1 }]),
      ['~~~ `a`\n[cite: 1]\n~~~\n乙[cite: 2]', '~~~ `a`\n[cite: 1]\n~~~\n乙', { cite: 1 }],
      ['~~~ [cite: 1] |\n甲\n~~~\n| 乙 [cite: 2] |\n| - |', '~~~ [cite: 1] |\n甲\n~~~\n| 乙 |\n| - |', { cite: 1 }],
      // 紧凑的嵌套列表和表格。
      ['*   甲 `a` [cite: 1]\n    *   乙 [cite: 2]\n\n| `a` | b [cite: 3] |\n| --- | --- |\n| c [cite: 4] | `d` |', '*   甲 `a`\n    *   乙\n\n| `a` | b |\n| --- | --- |\n| c | `d` |', { cite: 4 }],
      ['用 `[cite: 1]` 和 ``a ` [cite]`` 标注 [cite: 2]\n\n' + fence + '\n\n完 [cite: 3]', '用 `[cite: 1]` 和 ``a ` [cite]`` 标注\n\n' + fence + '\n\n完', { cite: 2 }],
    ]) {
      const item = capture(respond([text]));
      assert.deepEqual(plain(item.choose()), { source: 'network', text: clean,
        marks: { ...counts, ...marks, before: text.length, after: clean.length } });
      const { status, completed, text: recorded } = item.summary();
      assert.deepEqual([status, completed, recorded], ['captured', true, clean]);
    }
  });

  test(transport + ' · 只有代码里的字面标记，或标记只出现在中间帧时，原样走网络', () => {
    for (const texts of [['行内 `[cite_start]`、`[cite]`\n\n' + fence], ['跨行 `[cite:\n1]`'], ['```\n[cite: 1]\n```~\n[cite: 2]\n```'],
      // 判不准的代码区里外都没有引用字样时不受影响。
      ['> ```\n> 甲\n\n落单 ` 号'],
      ['甲 [cite: 1] [cite] http://googleusercontent.com/image_generation_content/0', '甲']])
      assert.deepEqual(plain(capture(respond(texts)).choose()), { source: 'network', text: texts.at(-1) });
  });

  test(transport + ' · 占位和认不出的引用写法走 DOM，原因码不变', () => {
    for (const [text, marks] of [
      ['见图 http://googleusercontent.com/image_generation_content/0', { placeholder: 1 }],
      ['甲 [cite: 1] https://googleusercontent.com/card_content/0', { cite: 1, placeholder: 1, after: 46 }],
      ['据 [cite]', { other: 1 }], ['据 [cite: 甲]', { other: 1 }], ['据 [cite: 1', { other: 1 }], ['据 [cite_end]', { other: 1 }],
      // 转义的反引号不构成行内代码。
      ['\\`[cite]\\`', { other: 1 }],
      // 在原文上一次扫完，删掉里面的标记后不再拼成新的。转义过的方括号也不动。
      ['甲 [cite:[cite_start]1] 乙', { citeStart: 1, other: 1, after: 12 }], ['甲 \\[cite: 1]', { other: 1 }],
    ]) assert.deepEqual(plain(capture(respond([text])).choose()), { source: 'dom', reason: 'rich_content', detail: 'text',
      marks: { ...counts, before: text.length, after: text.length, ...marks } });
    assert.deepEqual(plain(capture(respond([' [cite: 1]\n'])).choose()),
      { source: 'dom', reason: 'incomplete', detail: 'empty_text', marks: { ...counts, cite: 1, before: 11, after: 1 } });
  });

  test(transport + ' · 代码区边界判不准时，只要有引用字样就一处不删，整轮走 DOM 并写明原因', () => {
    for (const [reason, ...list] of [
      ['fence_in_container', '> ```\n> [cite: 1]\n\n乙 [cite: 2]', '> ```\n> [cite: 1]\n> ```', '- 甲\n  ```\n  [cite: 1]\n  ```', '1. ~~~\n   甲\n   ~~~\n\n乙 [cite: 1]', '    ```\n[cite: 1]'],
      ['unclosed_fence', '```\n[cite: 1]', '```\n甲\n```~\n[cite: 1]', '甲 [cite: 1]\n\n~~~~\n乙\n~~~', '```\n甲\n```[cite: 1]'],
      // 空行、列表项、标题和单元格都隔断行内代码。
      ['unpaired_backticks', 'a ``` b [cite: 1]', '甲 ` 乙\n\n丙 `[cite: 1]`', '``[cite: 1]`', '- 甲 `\n- `[cite: 1]`', '# 甲 `\n`[cite: 1]`', '| 甲 | 乙 |\n| - | - |\n| ` | `[cite: 1]` |', '甲 | 乙\n- | -\n`\n`[cite: 1]`'],
      ['indented_code', '甲\n\n    [cite: 1]', '# 甲\n\t乙\n\t[cite: 1]', '-     [cite: 1]', '| 甲 |\n| - |\n乙\n    [cite: 1]', '-\n    `甲\n` `[cite: 1]`'],
      ['joined_backticks', '`a`[cite_start][cite: 1]`b`'],
    ]) for (const text of list) {
      const item = capture(respond([text]));
      assert.deepEqual(plain(item.choose()), { source: 'dom', reason: 'rich_content', detail: 'text:' + reason,
        marks: { ...counts, other: text.split('[cite').length - 1, before: text.length, after: text.length } }, text);
      assert.equal(item.summary().text, text);
    }
  });

  test(transport + ' · 黑匣子记下标记，拿去掉标记后的正文与 DOM 对比，不一致也不改走 DOM', t => {
    const root = mkdtempSync(join(tmpdir(), 'citations-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const box = blackbox(root), item = capture(respond(['* 甲 [cite: 1]\n* 乙']));
    for (const [answer, expected] of [['* 甲\n* 乙', { same: true }], ['- 甲\n- 乙', { same: false, at: 0 }]]) {
      const id = box.open({});
      box.add(id, { stage: 'complete', answer, network: plain(item.summary()), delivery: plain(item.choose()) });
      const record = readdirSync(join(root, 'blackbox')).map(name => JSON.parse(readFileSync(join(root, 'blackbox', name, 'record.json'), 'utf8')))
        .find(record => record.turn === id);
      const { same, at, lengths } = record.networkComparison;
      assert.deepEqual({ same, ...(at !== undefined && { at }) }, expected);
      assert.deepEqual(lengths, { network: 7, dom: 7 });
      assert.deepEqual(record.delivery, { source: 'network', marks: { ...counts, cite: 1, before: 17, after: 7 } });
    }
  });
}

test('非纯文本字段和正文里的占位同时出现时，两处都写进 detail', () => {
  const card = candidate('rc', '见 http://googleusercontent.com/card_content/0', { done: true, card: '卡片' });
  const steps = transports.旧传输(['']);
  steps[2].data = prefix + frame(payload([Object.assign(card, { 1: ['见图 http://googleusercontent.com/a'] })]));
  assert.equal(capture(steps).choose().detail, 'text; 22 array(1){0:string(2)}');
});

test('很长的正文和围栏也能处理', () => {
  const long = '```\n' + '[cite: 1] 代码\n'.repeat(40_000) + '```\n' + '正文 [cite: 1]\n'.repeat(40_000);
  const { text, marks } = citations(long);
  assert.equal(marks.cite, 40_000);
  assert.ok(text.endsWith('正文\n') && text.startsWith('```\n[cite: 1]'));
});
