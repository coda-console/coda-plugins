import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTurn, Turns } from '../../../plugins/gemini-bridge/scripts/turn.mjs';
import { toolContract } from '../../../plugins/gemini-bridge/scripts/tools.mjs';
import { prompt, frame, done, setup } from './fixture.mjs';

const tools = [{ type: 'function', function: { name: 'lookup', parameters: {
  type: 'object', properties: { slot: { const: 'sample' } }, required: ['slot'], additionalProperties: false,
} } }];
const call = { id: 'call_original', type: 'function', function: { name: 'lookup', arguments: '{"slot":"sample"}' } };
const marker = '【TOOL_CALL name="lookup"】{"slot":"sample"}【/TOOL_CALL】';

const opening = '我在用本机程序 Pi 转发这段对话。你访问不了我的电脑，这没关系：需要读文件或用下面的工具时，请只回复一行 JSON 请求。' +
  'Pi 会在我的电脑上执行，再把结果作为下一条消息发给你。不需要工具时直接回答。';
const operation = { name: 'lookup', arguments: { slot: 'sample' } };
const order = (id, calls = [operation]) => JSON.stringify({ pi_request: id, calls });

// declared 是随正文展开的声明。工具续轮有工具，但不再展开。
async function send(messages, schema, reply, raw = false, declared = schema) {
  let emitted = '', count = 0, input;
  const result = await runTurn(async ({ promptText, files, maxRetries, onCleanDelta }) => {
    count++;
    assert.equal(maxRetries, 0);
    input = promptText;
    assert.deepEqual(files, []);
    const id = promptText.match(/"pi_request":"([a-f0-9]{8})"/)?.[1];
    if (schema) {
      assert.ok(id);
      assert.ok(promptText.includes(declared));
      assert.ok(promptText.includes(opening + '\n{"pi_request":"' + id + '","calls":'));
    } else assert.equal(id, undefined);
    assert.doesNotMatch(promptText, /workspace_spec|full access|never claim|work order|PI CATALOG|Pi has returned|Markdown for ordinary/i);
    const text = typeof reply === 'function' ? reply(id) : reply;
    for (const char of text) onCleanDelta(char);
    return text;
  }, { messages, schema: declared, hasTools: Boolean(schema), abortState: {}, fromNetwork: () => raw, emitContent: chunk => { emitted += chunk; } });
  assert.equal(count, 1);
  assert.equal(result.cleanText, emitted);
  return { input, result };
}

async function turn(reply, schema = 'lookup', raw) {
  const { input, result } = await send(prompt.messages, schema, reply, raw);
  assert.match(input, /查一下/);
  assert.doesNotMatch(input, /call_original/);
  return result;
}

test('无工具时单条用户消息原样送出，不附加说明或包装文件', async () => {
  const content = '  原文  "双引号" \\path\n\n    保留缩进和尾空格  ';
  const { input, result } = await send([{ role: 'user', content }], '', '普通答复');
  assert.equal(input, content);
  assert.deepEqual(result, { cleanText: '普通答复', toolCalls: [] });
});

test('单条用户消息没有正文时，不单独发送工具声明', async () => {
  for (const schema of ['', 'lookup']) {
    const messages = [{ role: 'user', content: [{ type: 'text', text: ' \n ' }] }];
    await assert.rejects(runTurn(() => assert.fail('空消息不应发送'), { messages, schema }), /正文为空/);
  }
});

test('有无工具都保留系统指令、历史角色、调用和结果，普通追问用原文直接作答', async () => {
  const messages = [
    { role: 'system', content: '系统原文\n  "甲" \\beta' },
    { role: 'developer', content: '开发者原文' },
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: null, tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: '结果\n  "值"' },
    { role: 'assistant', content: '原答' },
    { role: 'user', content: [{ type: 'text', text: '普通追问\n' }, { type: 'text', text: '  "引号" \\x' }] },
  ];
  const expected = [
    '[SYSTEM]:\n系统原文\n  "甲" \\beta', '[DEVELOPER]:\n开发者原文', '[USER]:\n第一问',
    '[ASSISTANT]:\n', '[TOOL_CALLS]:\n' + JSON.stringify([{ id: call.id, ...call.function }]),
    '[TOOL_RESULT (call_original)]:\n结果\n  "值"', '[ASSISTANT]:\n原答', '[USER]:\n普通追问\n  "引号" \\x',
  ].join('\n\n');
  const reply = '## 标题\n\n- 第一项\n  - 子项\n\n```text\n  Plaintext\n```';
  for (const schema of ['', 'lookup']) {
    const { input, result } = await send(messages, schema, reply);
    if (schema) assert.ok(input.endsWith(expected));
    else assert.equal(input, expected);
    assert.deepEqual(result, { cleanText: reply, toolCalls: [] });
  }
});

test('只有本轮独立 JSON 可以请求工具，多调用生成不同 ID，续轮传入原 ID', async () => {
  const { toolCalls, cleanText } = await turn(id => order(id, [operation, operation]));
  assert.equal(cleanText, '');
  assert.deepEqual(toolCalls.map(c => c.function), [call.function, call.function]);
  assert.notEqual(toolCalls[0].id, toolCalls[1].id);
  const results = toolCalls.map(({ id }, i) => ({ role: 'tool', tool_call_id: id, content: '值' + i + '\n  "a" \\b' }));
  const { input, result } = await send(results, 'lookup', '42', false, '');
  assert.ok(input.includes('\n\n' + results.map(m => '[TOOL_RESULT (' + m.tool_call_id + ')]:\n' + m.content).join('\n\n') + '\n\n' + opening));
  assert.doesNotMatch(input, /查一下/);
  assert.deepEqual(result, { cleanText: '42', toolCalls: [] });
});

test('拒绝说明、旧格式、旧轮编号、引用和示例都保留为普通正文', async () => {
  for (const build of [
    () => '没有权限执行 lookup', () => '{"slot":"sample"}', () => marker,
    () => order('stale'), id => '示例：' + order(id), id => order(id) + '\n只是示例',
    id => '~~~json\n' + order(id) + '\n~~~', id => '> ' + order(id),
    id => order(id === '12345678' ? '87654321' : '12345678').slice(0, -1),
    id => JSON.stringify({ pi_request: id, calls: [operation], example: true }),
  ]) {
    let text;
    const result = await turn(id => (text = build(id)));
    assert.deepEqual(result, { cleanText: text, toolCalls: [] });
  }
  assert.deepEqual(await turn(order('test'), ''), { cleanText: order('test'), toolCalls: [] });
  assert.deepEqual(await turn('纯文本【END_RESPONSE】'), { cleanText: '纯文本', toolCalls: [] });
});

test('网页折叠反斜杠后，三项工具的引号、路径、连续空格和换行仍逐字一致', async () => {
  const args = { pattern: '查找  "甲|乙"', nested: ['C:\\temp\\new', '\\n', '第一行\n第二行', '😀'] };
  // Markdown 反斜杠转义。用固定字面量模拟网页回答，不在桥里修补或二次解码。
  const rendered = s => s.replace(/\\(["\\])/g, '$1');
  const json = String.raw`{"pattern":"查找  \u0022甲|乙\u0022","nested":["C:\u005ctemp\u005cnew","\u005cn","第一行\u000a第二行","😀"]}`;
  assert.notEqual(rendered(JSON.stringify(args)), JSON.stringify(args));
  const result = await turn(id => rendered(order(id, [
    { name: 'find', arguments: null }, operation, operation,
  ]).replace('"arguments":null', '"arguments":' + json)));
  assert.equal(result.cleanText, '');
  assert.deepEqual(result.toolCalls.map(c => JSON.parse(c.function.arguments)), [args, operation.arguments, operation.arguments]);
  assert.equal(new Set(result.toolCalls.map(c => c.id)).size, 3);
});

test('本轮损坏请求整批失败，不回显命令、不发出部分正文，也不重发', async () => {
  for (const corrupt of [
    text => text.replace('sample', 'bad "quotes"'),
    text => text.replace('sample', 'bad\\temp'), // 仍是合法 JSON，但可能是路径变成了制表符
    text => text.slice(0, -1),
    text => text.replace(',"calls":', ', "calls":broken'),
    text => text.replace(/,"calls":.*/, '}'),
    text => text.replace('"slot":', '"slot":"other","slot":'),
    text => text.replace('"calls":', '"calls":[],"calls":'),
    text => text.replace(/\[.*\]/, '[]'),
    text => text.replace(/\[.*\]/, 'null'),
  ]) {
    let sent = 0, plan;
    await assert.rejects(runTurn(async ({ promptText, onCleanDelta, maxRetries }) => {
      sent++;
      assert.equal(maxRetries, 0);
      plan = promptText;
      const id = promptText.match(/"pi_request":"([a-f0-9]{8})"/)[1];
      const text = corrupt(order(id, [operation, operation, operation]));
      for (const char of text) onCleanDelta(char);
      return text;
    }, { schema: 'lookup', messages: prompt.messages, abortState: {}, emitContent() { assert.fail('正文泄漏'); } }),
    { message: '网页工具请求格式无效，本批工具未执行。' });
    assert.equal(sent, 1);
    assert.match(plan, /\\u0022/);
    assert.match(plan, /\\u005c/i);
  }
});

test('网络原文按标准 JSON 解析工具请求，各种转义逐字还原，DOM 读数仍只放行 \\uXXXX', async () => {
  const args = { pattern: '"甲|乙": {', nested: ['C:\\temp\\new', '第一行\n第二行\t', '/', '😀', { a: 1 }, { a: 2 }], 'a:b': '}' };
  const text = id => order(id, [{ name: 'find', arguments: args }, operation]).replace('"/"', '"\\/"');
  const { toolCalls, cleanText } = await turn(text, 'lookup', true);
  assert.equal(cleanText, '');
  assert.deepEqual(toolCalls.map(c => JSON.parse(c.function.arguments)), [args, operation.arguments]);
  await assert.rejects(turn(text), /格式无效/);
  // 原来的写法在两条路上都可用。
  const escaped = id => order(id).replace('sample', String.raw`\u0022甲\u0022`);
  for (const raw of [true, false])
    assert.deepEqual(JSON.parse((await turn(escaped, 'lookup', raw)).toolCalls[0].function.arguments), { slot: '"甲"' });
});

test('网络原文里的重复键、损坏和空请求整批拒绝，旧轮、示例和代码块仍是正文', async () => {
  for (const corrupt of [
    text => text.replace('"slot":', '"slot":"other","slot":'),
    text => text.replace('"slot":', '"sl\\u006ft":"other","slot":'),
    text => text.replace('"slot":', '"deep":[{"k":1,"k":2}],"slot":'),
    text => text.replace('"calls":', '"calls":[],"calls":'),
    text => text.replace('"name":', '"name":"other","name":'),
    text => text.replace(/^\{("pi_request":"\w+",)/, '{$1$1'),
    text => text.replace('sample', 'bad "quotes"'), text => text.replace('sample', 'C:\\qux'), text => text.replace('sample', '断\n行'),
    text => text.slice(0, -1), text => text.replace('}}]', '}},]'), text => text.replace(/\[.*\]/, '[]'),
  ]) await assert.rejects(turn(id => corrupt(order(id, [operation, operation])), 'lookup', true), /格式无效/, String(corrupt));
  for (const build of [() => order('stale'), id => order(id) + '\n只是示例', id => '```json\n' + order(id) + '\n```', id => '示例：' + order(id)]) {
    let text;
    const result = await turn(id => (text = build(id)), 'lookup', true);
    assert.deepEqual(result, { cleanText: text, toolCalls: [] });
  }
});

// 像网关一样先把候选交给裁决，需要重写时用新编号再交一次。
async function converse(replies, { raw = false, canRewrite = true, declared = tools } = {}) {
  const verdicts = [];
  const result = await runTurn(async ({ promptText, review }) => {
    let question = promptText;
    for (const reply of replies) {
      const text = reply(question.match(/"pi_request":"([a-f0-9]{8})"/)[1], promptText.match(/"pi_request":"([a-f0-9]{8})"/)[1]);
      const verdict = review(text, raw, canRewrite);
      verdicts.push(verdict);
      if (!verdict.prompt) return text;
      question = verdict.prompt;
    }
    assert.fail('重写超过一次');
  }, { messages: prompt.messages, schema: 'lookup', abortState: {}, emitContent() {}, fromNetwork: () => raw,
    checkTools: toolContract({ tools: declared, messages: prompt.messages }).mismatch }).catch(error => ({ error: error.message }));
  return { ...result, verdicts };
}
const good = id => order(id);

test('不合格的整批请求说明类别和位置，重写一次后才生成调用 ID', async () => {
  const argument = text => id => order(id).replace('"sample"', text);
  for (const [code, detail, bad, raw] of [
    ['syntax', '第 1 个调用的 arguments 不是合法 JSON：第 74 个字符处引号未转义', argument('"a"b"')],
    ['syntax', '第 1 个调用的 arguments 不是合法 JSON：第 74 个字符处反斜杠未转义', argument('"a\\q"')],
    ['syntax', '第 1 个调用的 arguments 不是合法 JSON：第 74 个字符处换行或控制字符未转义', argument('"a\n"')],
    ['syntax', '整条请求不是合法 JSON：第 83 个字符处缺少逗号或括号', id => order(id).slice(0, -1)],
    ['syntax', '第 1 个调用不是合法 JSON：第 45 个字符处缺少字段名', id => '{"pi_request":"' + id + '","calls":[{"name":1,}]}'],
    ['empty_calls', 'calls 为空：要么直接回答，要么给出非空 calls', id => order(id, [])],
    ['fields', 'calls 不是数组', id => order(id, null)],
    ['fields', '第 2 个调用应只有 name 和 arguments 两个字段', id => order(id, [operation, { name: 'lookup' }])],
    ['duplicate_key', '第 1 个调用的 arguments 有重复字段：第 76 个字符处', argument('"a","slot":"b"')],
    ['escape', '第 74 个字符处的转义不是 \\uXXXX', argument('"a\\n"'), false],
    ['undeclared_tool', '第 2 个调用的 name 不是本轮可用的工具', id => order(id, [operation, { ...operation, name: 'other' }])],
    ['schema', '第 1 个调用的 arguments 不符合 Schema：/slot must be equal to constant', argument('"a"')],
    ['schema', '第 1 个调用的 arguments 不符合 Schema：/extra must NOT have additional properties', argument('"sample","extra":1')],
  ]) for (const network of raw === undefined ? [true, false] : [raw]) {
    const { toolCalls, verdicts: [first, second] } = await converse([bad, good], { raw: network });
    assert.deepEqual([first.result, first.code, first.detail], ['invalid', code, detail]);
    assert.ok(first.prompt.includes(detail) && first.prompt.includes(opening + '\n{"pi_request":"' + first.rewriteId + '"'));
    assert.deepEqual(second, { result: 'tools' });
    assert.deepEqual(toolCalls.map(item => item.function), [call.function]);
  }
});

test('只认顶层的本轮编号，嵌套对象里的不算，calls 在前的合法请求照常执行', async () => {
  for (const raw of [true, false]) {
    for (const build of [id => '{"calls":[],"example":{"pi_request":"' + id + '",}}', id => '{"calls":[{"pi_request":"' + id + '",}]}',
      id => '{"pi_request":"0badc0de","calls":[{"pi_request":"' + id + '",}]}', id => '[{"pi_request":"' + id + '",}]',
      // 读到编号之前就已损坏，分不清后面的编号在哪一层。
      id => '{"calls":[{"name":1,}],"pi_request":"' + id + '"}']) {
      let text;
      const { cleanText, toolCalls, verdicts } = await converse([id => (text = build(id))], { raw });
      assert.deepEqual([cleanText, toolCalls, verdicts], [text, [], [{ result: 'text' }]]);
    }
    const reversed = id => JSON.stringify({ calls: [operation], pi_request: id });
    assert.deepEqual((await converse([reversed], { raw })).toolCalls.map(item => item.function), [call.function]);
    // 编号在损坏处之前的顶层，仍是本轮请求。
    const { verdicts } = await converse([id => reversed(id).replace(/}$/, ',}'), good], { raw });
    assert.deepEqual(verdicts.map(item => item.code), ['syntax', undefined]);
  }
});

test('裁决核对实际交付的参数，无法精确交付的数值当场重写，合格的在插件入口也合格', async () => {
  const number = value => id => order(id).replace('"sample"', value);
  // 不限类型和允许 null 的声明会放过溢出后变成的 null。
  for (const parameters of [{ type: 'object' }, { type: 'object', properties: { slot: { type: ['number', 'null'] } } }]) {
    const declared = [{ type: 'function', function: { name: 'lookup', parameters } }];
    for (const value of ['1e400', '-1e400', '[{"a":1e400}]', '1e-400', '12345678901234567890']) for (const raw of [true, false]) {
      const { toolCalls, verdicts: [first] } = await converse([number(value), number('1')], { raw, declared });
      assert.equal(first.code, 'number', value);
      assert.match(first.detail, /^第 1 个调用的 arguments 有无法精确交付的数值：第 \d+ 个字符处$/);
      assert.equal(toolCalls[0].function.arguments, '{"slot":1}');
    }
    for (const value of ['0', '-0', '1.50', '1e3', '1E+21', '-2.5e-7', '0.30000000000000004', '9007199254740991', 'null']) {
      const { toolCalls, verdicts } = await converse([number(value)], { declared });
      assert.deepEqual(verdicts, [{ result: 'tools' }], value);
      assert.equal(JSON.parse(toolCalls[0].function.arguments).slot, Number(value) || (value === 'null' ? null : 0));
      toolContract({ tools: declared, messages: prompt.messages }).checkCalls(toolCalls, 'tool_calls');
    }
  }
});

test('最多重写一次，重写后沿用作废编号也算不合格，直接回答照常交付', async () => {
  const bad = id => order(id, []);
  for (const [again, code] of [[bad, 'empty_calls'], [(_, old) => order(old), 'stale_request'], [(_, old) => bad(old), 'stale_request']]) {
    const { error, toolCalls, verdicts } = await converse([bad, again]);
    assert.equal(error, '网页工具请求不合格。已请模型重写一次，仍不合格，工具未执行。');
    assert.equal(toolCalls, undefined);
    assert.deepEqual(verdicts.map(item => [item.code, !!item.prompt]), [['empty_calls', true], [code, false]]);
  }
  assert.equal((await converse([bad, () => '直接回答'])).cleanText, '直接回答');
});

test('旧脚本不支持重写时照旧整批失败，普通回答、旧轮编号和示例不触发重写', async () => {
  assert.equal((await converse([id => order(id, [])], { canRewrite: false })).error, '网页工具请求格式无效，本批工具未执行。');
  for (const build of [() => '普通回答', () => order('0badc0de', []), id => '示例：' + order(id, []), id => '```json\n' + order(id, []) + '\n```',
    id => order(id) + '\n只是示例', () => order('0badc0de').slice(0, -1)]) for (const raw of [true, false]) {
    let text;
    const { cleanText, toolCalls, verdicts } = await converse([id => (text = build(id))], { raw });
    assert.deepEqual([cleanText, toolCalls, verdicts], [text, [], [{ result: 'text' }]]);
  }
});

// 第一条是真实页面上的原文。
const refusals = [
  ['refusal_no_access', '我无法直接访问本地文件系统，也无法执行你提示中提到的 `pi` 工具调用（当前环境中没有可用的本地文件读取工具）。\n\n如果你把 `/tmp/a.txt` 的内容粘贴到这里，我可以帮你归类。'],
  ['refusal_no_access', '抱歉，我目前无法读取 `/tmp/a.txt`。'],
  ['refusal_no_access', '我是一个大型语言模型，没有直接访问你电脑上文件的权限。'],
  ['refusal_no_tool', '当前环境中没有可用的本地文件读取工具。'],
  ['refusal_no_execute', '我不能执行你提到的工具。'],
  ['refusal_no_access', "I'm sorry, but I cannot access local files on your computer."],
  ['refusal_no_access', 'As an AI, I don’t have access to your file system.'],
  ['refusal_no_tool', 'There is no file-reading tool available in this environment.'],
  ['refusal_no_execute', "I can't execute tools."],
];

test('中英文拒答提醒一次，换新编号，随后的合法请求照常交付', async () => {
  for (const [code, text] of refusals) for (const raw of [true, false]) {
    const { toolCalls, cleanText, verdicts: [first, second] } = await converse([() => text, good], { raw });
    assert.deepEqual([first.result, first.code], ['text', code], text);
    assert.ok(first.detail);
    assert.ok(first.prompt.startsWith('你不需要自己访问我的电脑。Pi 会替你执行上面列出的工具：需要时请只回复一行 JSON 请求（用新的 pi_request），' +
      'Pi 会把结果发给你；如果这个任务确实不需要工具，就直接回答。\n\n{"pi_request":"' + first.rewriteId + '","calls":'));
    assert.deepEqual(second, { result: 'tools' });
    assert.deepEqual([toolCalls.map(item => item.function), cleanText], [[call.function], '']);
  }
});

test('拒答提醒与格式纠错合计一次，提醒后的直接回答照常交付', async () => {
  const refuse = () => '我无法访问本地文件。', bad = id => order(id, []);
  for (const [replies, text] of [[[refuse, () => '直接回答'], '直接回答'], [[refuse, refuse], refuse()], [[bad, refuse], refuse()]]) {
    const { cleanText, toolCalls, verdicts } = await converse(replies);
    assert.deepEqual([cleanText, toolCalls], [text, []]);
    assert.deepEqual(verdicts.map(item => !!item.prompt), [true, false]);
  }
  // 提醒后不再纠错，提醒前的编号已作废。
  for (const again of [bad, (_, old) => order(old)])
    assert.equal((await converse([refuse, again])).error, '网页工具请求不合格。已请模型重写一次，仍不合格，工具未执行。');
  assert.equal((await converse([refuse], { canRewrite: false })).cleanText, refuse());
});

test('没声明工具，或只是提到文件和工具的普通回答，不触发拒答提醒', async () => {
  const { cleanText } = await runTurn(async ({ review }) => {
    assert.equal(review(refusals[0][1], true, true), undefined);
    return refusals[0][1];
  }, { messages: prompt.messages, abortState: {}, emitContent() {} });
  assert.equal(cleanText, refusals[0][1]);
  for (const text of [
    '工具已读取文件，共 3 行。', '我没有使用工具，直接算出结果是 42。', '没有可用的工具时，模型会直接回答。',
    '我发现程序无法读取配置文件，是因为路径写错了。', '如果我无法访问该文件，会先告诉你。', '当前环境没有可用的构建工具，需要先装 Xcode。',
    '我无法读取该文件：工具返回 ENOENT。', '日志里写着「我无法访问本地文件」，这是模型的拒答。',
    '```\nerror\nI cannot access files\n```\n以上是日志。', '> 我无法访问本地文件\n\n以上是引用。',
    'The process cannot access the file because it is in use.', 'When no tool is available, the model answers directly.',
    'I used the read tool and the file has 3 lines.', 'The user does not have access to the file.',
  ]) assert.deepEqual((await converse([() => text])).verdicts, [{ result: 'text' }], text);
});

test('要求重写时本轮保持打开，回执带纠错消息，字数计入网页累计长度，取消后不再裁决', () => {
  const events = [], turns = new Turns(event => events.push(event)), tab = { id: 'a' }, abortState = {};
  const post = (id, finalText) => {
    let passed = false;
    const res = { sendStatus: code => code, status: code => ({ json: value => [code, value] }) };
    const reply = turns.accept({ body: { id, behaviour: 'message_completed', tabId: 'a', href: 'https://gemini.google.com/app', finalText, rewrite: true } },
      res, () => { passed = true; }, tab);
    return passed ? 'passed' : reply;
  };
  const verdicts = [{ result: 'invalid', code: 'schema', detail: '位置', rewriteId: 'new', prompt: '纠错' }, { result: 'tools' }];
  turns.begin('t');
  turns.prepare({ promptText: '题', abortState, review: () => verdicts.shift() }, tab, text => text.length);
  turns.command('start_completion', 2, tab);
  assert.deepEqual(post(2, '坏请求'), [200, { id: 2, rewrite: '纠错' }]);
  assert.equal(turns.completedId, undefined);
  assert.equal(abortState.attachmentChars, 5);
  assert.equal(post(2, '好请求'), 'passed');
  assert.equal(turns.completedId, 2);
  assert.deepEqual(events.filter(event => event.stage === 'verdict').map(({ turn, at, stage, id, ...rest }) => rest),
    [{ result: 'invalid', code: 'schema', detail: '位置', rewriteId: 'new' }, { result: 'tools' }]);
  turns.release();
  turns.prepare({ promptText: '题', abortState: {}, review: assert.fail }, tab, text => text.length);
  turns.command('start_completion', 4, tab);
  turns.command('stop_response', 5, tab);
  assert.deepEqual(post(4, '坏请求'), [409, { cancelledId: 4 }]);
});

test('完成帧注明来源才算网络原文，释放后不沿用到下一轮', () => {
  const turns = new Turns(), tab = { id: 'a' };
  const complete = (id, source) => {
    turns.command('start_completion', id);
    turns.accept({ body: { id, behaviour: 'message_completed', tabId: 'a', href: 'https://gemini.google.com/app', finalText: '答', source } }, {}, () => {}, tab);
    return turns.fromNetwork;
  };
  assert.equal(complete(2, 'network'), true);
  turns.release();
  assert.equal(turns.fromNetwork, false);
  assert.equal(complete(4), false);
});

test('流中本轮请求损坏时只提示未执行，不透传其他错误原文', async t => {
  const reason = '网页工具请求格式无效，本批工具未执行。', rewritten = '网页工具请求不合格。已请模型重写一次，仍不合格，工具未执行。';
  let message = rewritten;
  const app = await setup(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant' }) + 'data: ' + JSON.stringify({ error: { message } }) + '\n\n' + done);
  });
  const ask = async () => (await app.chat({ ...prompt, tools })).text();
  assert.ok((await ask()).includes(rewritten));
  message = reason;
  const failure = await ask();
  assert.ok(failure.includes(reason));
  assert.doesNotMatch(failure, /\[DONE\]|tool_calls/);
  message += 'private detail';
  assert.doesNotMatch(await ask(), /private detail|本批工具未执行/);
  assert.equal(app.calls.filter(c => c.body).length, 3);
});

test('工具请求不能指定本机调用 ID、夹带多余字段或传字符串代替参数对象', async () => {
  for (const invalid of [{ ...operation, id: 'forged' }, { ...operation, arguments: '{}' }, { ...operation, arguments: [] }]) {
    await assert.rejects(turn(id => order(id, [operation, invalid])), /格式无效/);
  }
});

test('声明、调用历史与结果 ID 不匹配时在发请求前拒绝', async t => {
  const app = await setup(t);
  const history = { role: 'assistant', content: null, tool_calls: [call] };
  const result = { role: 'tool', tool_call_id: call.id, content: 'ok' };
  for (const tail of [[result], [history], [history, { ...result, tool_call_id: undefined }],
    [{ ...history, tool_calls: [{ ...call, id: undefined }] }, result], [history, { ...result, tool_call_id: 'other' }],
    [history, result, result], [history, result, history, result]]) {
    const messages = [...prompt.messages, ...tail];
    assert.equal((await app.chat({ ...prompt, tools, messages })).status, 400);
  }
  for (const invalid of [[...tools, ...tools], [{ type: 'function', function: { name: 'a', parameters: { type: 'invalid' } } }]]) {
    assert.equal((await app.chat({ ...prompt, tools: invalid })).status, 400);
  }
  assert.equal(app.calls.length, 0);
});

test('SSE 与 JSON 均拒绝未声明的调用、错误参数和重复 ID，Pi 不会收到半组工具', async t => {
  let calls;
  const app = await setup(t, (res, body) => {
    if (!body.stream) return res.end(JSON.stringify({ choices: [
      { message: { tool_calls: calls }, finish_reason: 'tool_calls' },
    ] }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant' }) + frame({ tool_calls: calls.map((c, index) => ({ index, ...c })) }) +
      frame({}, 'tool_calls') + done);
  });
  for (const change of [{ name: 'unknown' }, { arguments: '[]' }, { arguments: '{' }, { arguments: '{}' },
    { arguments: '{"slot":1}' }, { arguments: '{"slot":"sample","extra":true}' }, null]) {
    calls = [call, { ...call, id: change ? 'other' : call.id, function: { ...call.function, ...change } }];
    const text = await (await app.chat({ ...prompt, tools })).text();
    assert.match(text, /bridge_error/);
    assert.match(text, /本批工具未执行/);
    assert.doesNotMatch(text, /call_original|\[DONE\]/);
    assert.equal((await app.chat({ ...prompt, tools, stream: false })).status, 502);
  }
});

test('跨帧参数校验后保留原 ID，取消声明或残缺结束不能发出调用', async t => {
  let suffix = done;
  const app = await setup(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant' }) +
      frame({ tool_calls: [{ index: 0, ...call, function: { name: 'lookup', arguments: '{"slot":' } }] }) +
      frame({ tool_calls: [{ index: 0, function: { arguments: '"sample"}' } }] }) + frame({}, 'tool_calls') + suffix);
  });
  const ask = async choice => (await app.chat({ ...prompt, tools, tool_choice: choice })).text();
  assert.match(await ask('auto'), /call_original/);
  assert.doesNotMatch(await ask('none'), /call_original/);
  suffix = '';
  assert.doesNotMatch(await ask('auto'), /call_original/);
});

test('停止后只给对应轮次明确的取消回执，旧事件不能进入下一轮', () => {
  const turns = new Turns();
  const post = (id, behaviour, tabId = 'a') => {
    const body = { id, behaviour, command: 'start_completion', tabId, href: 'https://gemini.google.com/app' };
    const res = { sendStatus: status => status, status(status) { return { json: value => [status, value] }; } };
    let accepted = false;
    const result = turns.accept({ body }, res, () => { accepted = true; }, { id: 'a' });
    return accepted ? 204 : result;
  };
  turns.command('start_completion', 40);
  assert.equal(post(40, 'message_stream'), 204);
  turns.command('stop_response', 41);
  assert.deepEqual(post(40, 'message_stream'), [409, { cancelledId: 40 }]);
  turns.release();
  turns.command('start_completion', 44);
  for (const behaviour of ['message_stream', 'message_completed', 'error']) {
    assert.equal(post(40, behaviour, 'other'), 403);
    assert.deepEqual(post(40, behaviour), [409, { cancelledId: 40 }]);
    assert.equal(post(43, behaviour), 409);
    assert.equal(post(44, behaviour), behaviour === 'error' ? 409 : 204);
  }
  assert.equal(turns.completedId, 44);
  assert.equal(post(44, 'message_completed'), 409);
  turns.release();
  assert.equal(turns.completedId, undefined);
  assert.equal(post(44, 'message_completed'), 409);
});
