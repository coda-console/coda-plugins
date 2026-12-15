// Gemini 格式服务：请求翻成 OpenAI Chat、经 openai-completions 的组路由、回复翻回 Gemini；用本地假 OpenAI 上游验证。
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { Accumulator, schemaOf, shapeProblem, toChat, usageOf } from '../../../plugins/model-router/lib/gemini.mjs';
import { DEFAULT_GEMINI, geminiGroup, geminiNames, validateSnapshot } from '../../../plugins/model-router/lib/policy.mjs';
import { Cooldowns, RouterServer } from '../../../plugins/model-router/lib/router.mjs';
import { groups, json, leaf, leafId, upstream, waitFor } from './harness.mjs';

const DS = 'deepseek-v4.1-flash';
const free = members => [{ name: '免费', members }];

async function setup(t, { spec, leaves, gemini, getLimits }) {
  const state = { policy: { version: { generation: 1, editor: 'a' }, groups: groups(spec), ...(gemini ? { gemini } : {}) } };
  const server = new RouterServer({ getPolicy: () => state.policy, getLeaves: () => leaves, cooldowns: new Cooldowns(), ...(getLimits ? { getLimits } : {}) });
  const port = await server.listen();
  t.after(() => server.close());
  const ask = async (path, body, { method = 'POST', headers = {} } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/gemini${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: () => JSON.parse(text) };
  };
  return { state, server, port, ask };
}
async function serve(t, handler) {
  const server = await upstream(handler);
  t.after(() => server.close());
  return server;
}
// 假上游回 OpenAI 流：events 是 data 的对象（或字符串原样），按 split 字节切成多次写，验证拆包。
const sse = (events, { split = 7 } = {}) => (req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const text = events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length; at += split) res.write(bytes.subarray(at, at + split));
  res.end();
};
// 客户端 SSE 的 data 块。
const events = text => text.split('\r\n\r\n').filter(Boolean).map(block => { assert.match(block, /^data: /); return JSON.parse(block.slice(6)); });
const delta = (fields, extra = {}) => ({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: fields, finish_reason: null, ...extra }] });
const ask1 = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };

test('请求翻译：systemInstruction、多段文本、角色、thought 段忽略、generationConfig 与工具声明（大写类型、nullable）', () => {
  const { chat, thoughts } = toChat({
    systemInstruction: { parts: [{ text: '你是助手' }, { text: '简短回答' }] },
    contents: [
      { role: 'user', parts: [{ text: 'a' }, { text: 'b' }] },
      { role: 'model', parts: [{ text: '想', thought: true }, { thoughtSignature: 'sig' }, { text: 'x' }, { text: 'y' }] },
      { role: 'model', parts: [{ text: '只有思考', thought: true }] },
      { parts: [{ text: 'c' }] },
    ],
    generationConfig: { temperature: 0.2, topP: 0.9, topK: 40, maxOutputTokens: 100, stopSequences: ['END'], seed: 7, presencePenalty: 0.1, frequencyPenalty: 0.3, candidateCount: 1, responseMimeType: 'application/json', thinkingConfig: { includeThoughts: true } },
    tools: [{ functionDeclarations: [
      { name: 'read_file', description: '读文件', parameters: { type: 'OBJECT', properties: { Path: { type: 'STRING', description: '路径' }, Lines: { type: 'ARRAY', items: { type: 'INTEGER' }, nullable: true }, type: { type: 'STRING', enum: ['A', 'B'] } }, required: ['Path'], propertyOrdering: ['Path'] } },
      { name: 'raw', parametersJsonSchema: { type: 'object', properties: { q: { type: 'string' } } } },
      { name: 'noargs' },
    ] }, { googleSearch: {} }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['read_file'] } },   // 白名单只在 ANY 下生效
    safetySettings: [{ category: 'x', threshold: 'y' }],
  }, { stream: true });
  assert.equal(thoughts, true);
  assert.deepEqual(chat.messages, [
    { role: 'system', content: '你是助手\n简短回答' },
    { role: 'user', content: 'a\nb' },
    { role: 'assistant', content: 'xy' },
    { role: 'user', content: 'c' },
  ]);
  assert.deepEqual(chat.tools, [
    { type: 'function', function: { name: 'read_file', description: '读文件', parameters: { type: 'object', properties: { Path: { type: 'string', description: '路径' }, Lines: { type: ['array', 'null'], items: { type: 'integer' } }, type: { type: 'string', enum: ['A', 'B'] } }, required: ['Path'] } } },
    { type: 'function', function: { name: 'raw', parameters: { type: 'object', properties: { q: { type: 'string' } } } } },
    { type: 'function', function: { name: 'noargs', parameters: { type: 'object', properties: {} } } },
  ]);
  assert.equal(chat.tool_choice, 'auto');
  assert.equal(chat.temperature, 0.2); assert.equal(chat.top_p, 0.9); assert.equal(chat.max_tokens, 100); assert.deepEqual(chat.stop, ['END']);
  assert.equal(chat.seed, 7); assert.equal(chat.presence_penalty, 0.1); assert.equal(chat.frequency_penalty, 0.3);
  assert.deepEqual(chat.response_format, { type: 'json_object' });
  assert.equal(chat.top_k, undefined);
  assert.deepEqual([chat.stream, chat.stream_options], [true, { include_usage: true }]);
  assert.equal(toChat(ask1, { stream: false }).chat.stream, false);
  for (const [mode, choice] of [['AUTO', 'auto'], ['NONE', 'none'], ['ANY', 'required']]) {
    assert.deepEqual(toChat({ ...ask1, tools: [{ functionDeclarations: [{ name: 'f' }] }], toolConfig: { functionCallingConfig: { mode } } }, { stream: false }).chat.tool_choice, choice);
  }
  assert.throws(() => toChat({ ...ask1, tools: [{ functionDeclarations: [{ name: 'f' }] }], toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['g'] } } }, { stream: false }), error => error.status === 400 && /allowedFunctionNames/.test(error.message));
  assert.deepEqual(schemaOf({ type: 'NUMBER', anyOf: [{ type: 'STRING' }, { type: 'NULL' }] }), { type: 'number', anyOf: [{ type: 'string' }, { type: 'null' }] });
});

test('请求翻译：多轮 functionCall / functionResponse 对上 tool_calls / tool，有 id 就用，没有生成稳定 id 并按名字配对，结构化参数原样', () => {
  const body = { contents: [
    { role: 'user', parts: [{ text: '读两个文件' }] },
    { role: 'model', parts: [{ text: '好' }, { functionCall: { name: 'read_file', args: { Path: '/a', Opt: { n: [1, 2] } } } }, { functionCall: { name: 'read_file', args: { Path: '/b' } } }, { functionCall: { id: 'given-1', name: 'list', args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { output: 'A' } } }, { functionResponse: { name: 'read_file', response: { output: 'B', meta: { lines: 2 } } } }, { functionResponse: { id: 'given-1', name: 'list', response: { files: ['x'] } } }, { text: '继续' }] },
    { role: 'model', parts: [{ functionCall: { name: 'noargs' } }] },
  ] };
  // agy 的形状：functionCall 带 thoughtSignature，工具结果单独一轮且 role 为 model。
  const agy = toChat({ contents: [
    { role: 'user', parts: [{ text: '读' }] },
    { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { Path: '/s' } }, thoughtSignature: 'sig' }] },
    { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { output: 'token=1' } } }] },
  ] }, { stream: true }).chat.messages;
  assert.deepEqual(agy.slice(1), [
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1_0', type: 'function', function: { name: 'read_file', arguments: '{"Path":"/s"}' } }] },
    { role: 'tool', tool_call_id: 'call_1_0', content: '{"output":"token=1"}' },
  ]);
  const first = toChat(body, { stream: false }).chat.messages, again = toChat(structuredClone(body), { stream: false }).chat.messages;
  assert.deepEqual(first, again);   // 同一份历史生成的 id 一样
  assert.deepEqual(first.slice(1), [
    { role: 'assistant', content: '好', tool_calls: [
      { id: 'call_1_1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ Path: '/a', Opt: { n: [1, 2] } }) } },
      { id: 'call_1_2', type: 'function', function: { name: 'read_file', arguments: '{"Path":"/b"}' } },
      { id: 'given-1', type: 'function', function: { name: 'list', arguments: '{}' } },
    ] },
    { role: 'tool', tool_call_id: 'call_1_1', content: '{"output":"A"}' },
    { role: 'tool', tool_call_id: 'call_1_2', content: '{"output":"B","meta":{"lines":2}}' },
    { role: 'tool', tool_call_id: 'given-1', content: '{"files":["x"]}' },
    { role: 'user', content: '继续' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_3_0', type: 'function', function: { name: 'noargs', arguments: '{}' } }] },
  ]);
});

test('请求翻译：图片、文件、代码执行、cachedContent、多候选与坏形状报 400', () => {
  const bad = [
    { contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AA' } }] }] },
    { contents: [{ role: 'user', parts: [{ fileData: { fileUri: 'x' } }] }] },
    { contents: [{ role: 'model', parts: [{ executableCode: { code: 'x' } }] }] },
    { ...ask1, cachedContent: 'cachedContents/1' },
    { ...ask1, generationConfig: { candidateCount: 2 } },
    { contents: [] },
    { contents: [{ role: 'system', parts: [{ text: 'x' }] }] },
    { contents: [{ role: 'user', parts: [{ weird: 1 }] }] },
    { contents: [{ role: 'model', parts: [{ functionCall: { args: {} } }] }] },
    { contents: [{ role: 'user', parts: [{ functionCall: { name: 'f' } }] }] },
    { systemInstruction: { parts: [{ functionCall: { name: 'f' } }] }, ...ask1 },
  ];
  for (const body of bad) assert.throws(() => toChat(body, { stream: false }), error => error.status === 400, JSON.stringify(body));
});

test('回复累积：tool_calls 参数分片按 index 拼齐，坏参数标 MALFORMED_FUNCTION_CALL；结束原因与用量映射', () => {
  const acc = new Accumulator({ thoughts: false, id: 'r1' });
  acc.add(delta({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"Pa' } }] }));
  acc.add(delta({ tool_calls: [{ index: 1, function: { name: 'b', arguments: '' } }] }));
  acc.add(delta({ tool_calls: [{ index: 0, function: { arguments: 'th":"/x"}' } }, { index: 1, function: { arguments: '{}' } }] }, { finish_reason: 'tool_calls' }));
  assert.deepEqual(acc.end(), { calls: [{ functionCall: { id: 'call_a', name: 'read_file', args: { Path: '/x' } } }, { functionCall: { id: 'call_r1_1', name: 'b', args: {} } }], finishReason: 'STOP', usage: null });
  const broken = new Accumulator({ thoughts: false, id: 'r2' });
  broken.add(delta({ tool_calls: [{ index: 0, id: 'c', function: { name: 'f', arguments: '{"a":' } }] }, { finish_reason: 'tool_calls' }));
  assert.deepEqual(broken.end(), { calls: [], finishReason: 'MALFORMED_FUNCTION_CALL', usage: null });
  for (const [reason, mapped] of [['stop', 'STOP'], ['length', 'MAX_TOKENS'], ['content_filter', 'SAFETY'], ['weird', 'OTHER']]) {
    const one = new Accumulator({ thoughts: false, id: 'x' });
    one.add(delta({}, { finish_reason: reason }));
    assert.equal(one.end().finishReason, mapped);
  }
  assert.deepEqual(usageOf({ prompt_tokens: 10, completion_tokens: 7, total_tokens: 17, completion_tokens_details: { reasoning_tokens: 3 }, prompt_tokens_details: { cached_tokens: 4 } }),
    { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 17, thoughtsTokenCount: 3, cachedContentTokenCount: 4 });
  assert.deepEqual(usageOf({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }), { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 });
});

test('映射表：默认全到 DeepSeek 组，可按名字单独配、defaultGroup 为 null 时其余不映射；组须配了 openai-completions；形状校验', () => {
  const snap = (spec, gemini) => ({ version: { generation: 1, editor: 'a' }, groups: groups(spec), ...(gemini ? { gemini } : {}) });
  const both = { [DS]: { tiers: free([[1, 'm']]) }, other: { tiers: free([[2, 'k']]) }, claude: { api: 'anthropic-messages', tiers: free([[3, 'c']]) } };
  assert.equal(geminiGroup(snap(both), 'gemini-anything'), DS);
  assert.deepEqual(geminiNames(snap(both)), Object.keys(DEFAULT_GEMINI.models).sort().map(name => [name, DS]));
  assert.equal(geminiGroup(snap({ other: both.other }), 'gemini-3.1-pro-preview'), null);   // 默认组不在
  const custom = snap(both, { defaultGroup: null, models: { 'gemini-3.1-pro-preview': 'other', 'gemini-claude': 'claude', 'gemini-gone': 'nope' } });
  assert.equal(validateSnapshot(custom), null);
  assert.equal(geminiGroup(custom, 'gemini-3.1-pro-preview'), 'other');
  assert.equal(geminiGroup(custom, 'gemini-claude'), null);
  assert.equal(geminiGroup(custom, 'gemini-3.1-flash-lite-preview'), null);
  assert.deepEqual(geminiNames(custom), [['gemini-3.1-pro-preview', 'other']]);
  for (const gemini of [[], { models: {} }, { defaultGroup: null }, { defaultGroup: 'a b', models: {} }, { defaultGroup: null, models: { 'a b': 'x' } }, { defaultGroup: null, models: { a: 1 } }, { defaultGroup: null, models: {}, extra: 1 }]) {
    assert.match(validateSnapshot(snap(both, gemini)), /gemini/, JSON.stringify(gemini));
  }
});

test('非流式：generateContent 翻成 OpenAI Chat 交给组路由，Key 不转发，回 Gemini JSON（文本、结束原因、用量），轨迹记请求型号、组与叶子', async t => {
  const up = await serve(t, json(200, { id: 'x', object: 'chat.completion', model: 'deepseek', choices: [{ index: 0, message: { role: 'assistant', content: 'OK', reasoning_content: '想一下' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
  const r = await setup(t, { spec: { [DS]: { tiers: free([[1, 'deepseek-real']]) } }, leaves: [leaf(1, `${up.url}/v1`)] });
  const got = await r.ask('/v1beta/models/gemini-3.1-pro-preview:generateContent?key=SECRET', { ...ask1, systemInstruction: { parts: [{ text: 'sys' }] }, generationConfig: { maxOutputTokens: 9 } }, { headers: { 'x-goog-api-key': 'SECRET', 'x-goog-api-client': 'agy' } });
  assert.equal(got.status, 200);
  assert.match(got.headers.get('content-type'), /application\/json/);
  const requestId = got.headers.get('x-coda-router-request');
  assert.match(requestId, /^[0-9a-f]{12}$/);
  assert.equal(got.headers.get('x-coda-router-leaf'), leafId(1));
  assert.deepEqual(got.json(), {
    candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, index: 0, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 }, modelVersion: 'gemini-3.1-pro-preview', responseId: requestId,
  });
  const [sent] = up.requests;
  assert.equal(sent.url, '/v1/chat/completions');
  assert.equal(sent.headers.authorization, 'Bearer coda');
  assert.equal(sent.headers['x-goog-api-key'], undefined);
  assert.equal(sent.headers['x-goog-api-client'], undefined);
  assert.equal(sent.headers['accept-encoding'], 'identity');
  assert.doesNotMatch(sent.body, /SECRET/);
  assert.deepEqual(JSON.parse(sent.body), { messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }], max_tokens: 9, stream: false, model: 'deepseek-real' });
  const [record] = r.server.recent();
  assert.deepEqual({ group: record.group, api: record.api, requestedModel: record.requestedModel, leafId: record.leafId, model: record.model, status: record.status, requestId: record.requestId },
    { group: DS, api: 'gemini-generate', requestedModel: 'gemini-3.1-pro-preview', leafId: leafId(1), model: 'deepseek-real', status: 200, requestId });
  assert.doesNotMatch(JSON.stringify(r.server.recent()), /hi|OK|sys|SECRET/);
});

test('流式：OpenAI SSE 增量翻成 Gemini SSE data 块，思考段按 includeThoughts 给出，结束块带 finishReason 与 usageMetadata', async t => {
  const up = await serve(t, sse([
    delta({ role: 'assistant', content: '' }), delta({ reasoning_content: '嗯' }), delta({ content: '你' }), delta({ content: '好' }),
    delta({}, { finish_reason: 'stop' }), { id: 'c1', choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7, completion_tokens_details: { reasoning_tokens: 1 } } }, '[DONE]',
  ]));
  const r = await setup(t, { spec: { [DS]: { tiers: free([[1, 'm']]) } }, leaves: [leaf(1, up.url)] });
  const got = await r.ask('/v1beta/models/gemini-3.1-flash-lite-preview:streamGenerateContent?alt=sse', ask1);
  assert.equal(got.status, 200);
  assert.match(got.headers.get('content-type'), /text\/event-stream/);
  const chunks = events(got.text);
  assert.deepEqual(chunks.map(chunk => chunk.candidates[0].content.parts), [[{ text: '你' }], [{ text: '好' }], [{ text: '' }]]);
  assert.equal(chunks.at(-1).candidates[0].finishReason, 'STOP');
  assert.deepEqual(chunks.at(-1).usageMetadata, { promptTokenCount: 3, candidatesTokenCount: 3, totalTokenCount: 7, thoughtsTokenCount: 1 });
  assert.ok(chunks.every(chunk => chunk.modelVersion === 'gemini-3.1-flash-lite-preview' && chunk.candidates[0].content.role === 'model'));
  assert.deepEqual(JSON.parse(up.requests[0].body).stream_options, { include_usage: true });
  const thinking = await r.ask('/v1beta/models/g:streamGenerateContent?alt=sse', { ...ask1, generationConfig: { thinkingConfig: { includeThoughts: true } } });
  assert.deepEqual(events(thinking.text)[0].candidates[0].content.parts, [{ text: '嗯', thought: true }]);
});

test('流式：tool_calls 分片拼完整后才发 functionCall（保留上游 id），之后用 functionResponse 往返一轮', async t => {
  let turn = 0;
  const up = await serve(t, (req, res, request) => {
    turn++;
    if (turn === 1) return sse([
      delta({ role: 'assistant', content: '我来读' }),
      delta({ tool_calls: [{ index: 0, id: 'call_up_1', type: 'function', function: { name: 'read_file', arguments: '' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '{"Path":' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '"/tmp/s.txt","Range":{"from":1}}' } }] }),
      delta({}, { finish_reason: 'tool_calls' }), '[DONE]',
    ], { split: 3 })(req, res, request);
    return sse([delta({ content: 'XYZ' }), delta({}, { finish_reason: 'stop' }), '[DONE]'])(req, res, request);
  });
  const r = await setup(t, { spec: { [DS]: { tiers: free([[1, 'm']]) } }, leaves: [leaf(1, up.url)] });
  const tools = [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: { Path: { type: 'STRING' } } } }] }];
  const first = events((await r.ask('/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse', { ...ask1, tools })).text);
  assert.deepEqual(first.map(chunk => chunk.candidates[0].content.parts), [[{ text: '我来读' }], [{ functionCall: { id: 'call_up_1', name: 'read_file', args: { Path: '/tmp/s.txt', Range: { from: 1 } } } }]]);
  assert.equal(first.at(-1).candidates[0].finishReason, 'STOP');
  const call = first.at(-1).candidates[0].content.parts[0].functionCall;
  const second = await r.ask('/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse', { tools, contents: [
    ask1.contents[0], { role: 'model', parts: [{ text: '我来读' }, { functionCall: call }] },
    { role: 'user', parts: [{ functionResponse: { id: call.id, name: 'read_file', response: { output: 'XYZ' } } }] },
  ] });
  assert.deepEqual(events(second.text).map(chunk => chunk.candidates[0].content.parts), [[{ text: 'XYZ' }], [{ text: '' }]]);
  const sent = JSON.parse(up.requests[1].body);
  assert.deepEqual(sent.messages.slice(1), [
    { role: 'assistant', content: '我来读', tool_calls: [{ id: 'call_up_1', type: 'function', function: { name: 'read_file', arguments: '{"Path":"/tmp/s.txt","Range":{"from":1}}' } }] },
    { role: 'tool', tool_call_id: 'call_up_1', content: '{"output":"XYZ"}' },
  ]);
  assert.deepEqual(sent.tools[0].function.parameters, { type: 'object', properties: { Path: { type: 'string' } } });
});

test('非流式也认上游回 SSE，流式也认上游回 JSON；tool_calls 一并翻出', async t => {
  const up = await serve(t, (req, res, request) => JSON.parse(request.body).stream
    ? json(200, { choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] }, finish_reason: 'tool_calls' }] })(req, res, request)
    : sse([delta({ content: 'A' }), delta({ content: 'B' }), delta({}, { finish_reason: 'length' }), '[DONE]'])(req, res, request));
  const r = await setup(t, { spec: { [DS]: { tiers: free([[1, 'm']]) } }, leaves: [leaf(1, up.url)] });
  const plain = (await r.ask('/v1beta/models/g:generateContent', ask1)).json();
  assert.deepEqual(plain.candidates[0], { content: { role: 'model', parts: [{ text: 'AB' }] }, index: 0, finishReason: 'MAX_TOKENS' });
  const streamed = events((await r.ask('/v1beta/models/g:streamGenerateContent?alt=sse', ask1)).text);
  assert.deepEqual(streamed.map(chunk => chunk.candidates[0].content.parts), [[{ functionCall: { id: 't1', name: 'f', args: { a: 1 } } }]]);
});

test('故障切换与错误：换叶子照旧；上游 4xx、全部 5xx、429 与本地拒绝都翻成 Gemini 错误，状态码不变', async t => {
  const bad = await serve(t, json(500, { error: { message: 'boom' } }));
  const ok = await serve(t, json(200, { choices: [{ index: 0, message: { content: 'fine' }, finish_reason: 'stop' }] }));
  const invalid = await serve(t, json(400, { error: { message: 'messages 不对', type: 'invalid_request_error' } }));
  const busy = await serve(t, json(429, { error: { message: 'slow down', code: 'rate_limit_exceeded' } }, { 'retry-after': '9' }));
  const down = await serve(t, json(503, { error: { message: 'down' } }));
  const r = await setup(t, {
    spec: { [DS]: { tiers: free([[1, 'm'], [2, 'm']]) }, inv: { tiers: free([[3, 'm']]) }, busy: { tiers: free([[4, 'm']]) }, down: { tiers: free([[5, 'm']]) } },
    leaves: [leaf(1, bad.url), leaf(2, ok.url), leaf(3, invalid.url), leaf(4, busy.url), leaf(5, down.url)],
    gemini: { defaultGroup: DS, models: { 'g-inv': 'inv', 'g-busy': 'busy', 'g-down': 'down' } },
  });
  const switched = await r.ask('/v1beta/models/g:generateContent', ask1);
  assert.equal(switched.json().candidates[0].content.parts[0].text, 'fine');
  assert.equal(switched.headers.get('x-coda-router-leaf'), leafId(2));
  assert.equal(r.server.recent().at(-1).switched, true);
  const check = async (path, body, status, code, text) => {
    const got = await r.ask(path, body);
    assert.equal(got.status, status, path);
    assert.equal(got.json().error.code, status);
    assert.equal(got.json().error.status, code, path);
    if (text) assert.match(got.json().error.message, text);
    return got;
  };
  await check('/v1beta/models/g-inv:generateContent', ask1, 400, 'INVALID_ARGUMENT', /messages 不对/);
  const limited = await check('/v1beta/models/g-busy:streamGenerateContent?alt=sse', ask1, 429, 'RESOURCE_EXHAUSTED', /slow down/);
  assert.equal(limited.headers.get('retry-after'), '9');
  assert.match(limited.headers.get('x-coda-router-request'), /^[0-9a-f]{12}$/);
  await check('/v1beta/models/g-down:generateContent', ask1, 503, 'UNAVAILABLE', /down/);
  await check('/v1beta/models/g-down:generateContent', ask1, 503, 'UNAVAILABLE', /没有可用的叶子/);   // 冷却中
  await check('/v1beta/models/g:generateContent', '{ nope', 400, 'INVALID_ARGUMENT', /JSON/);
  await check('/v1beta/models/g:generateContent', { contents: [{ parts: [{ inlineData: { data: 'x' } }] }] }, 400, 'INVALID_ARGUMENT', /inlineData/);
  await check('/v1beta/models/g:streamGenerateContent', ask1, 400, 'INVALID_ARGUMENT', /alt=sse/);
  await check('/v1beta/models/g:countTokens', ask1, 404, 'NOT_FOUND');
  await check('/v1beta/other', ask1, 404, 'NOT_FOUND');
  await check('/v1beta/models/bad%20name:generateContent', ask1, 404, 'NOT_FOUND');
  const wrong = await r.ask('/v1beta/models/g:generateContent', undefined, { method: 'GET' });
  assert.equal(wrong.status, 405);
  assert.equal(wrong.json().error.code, 405);
  const refused = r.server.recent().filter(record => record.status === 400 && record.attempts === 0);
  assert.ok(refused.every(record => record.api === 'gemini-generate' && record.requestedModel === 'g'));
});

test('型号映射：按名字单独配到别的组，defaultGroup 为 null 时其余 404 并留记录；/v1beta/models 列出可映射的型号与窗口上限', async t => {
  const up = await serve(t, json(200, { choices: [{ index: 0, message: { content: 'x' }, finish_reason: 'stop' }] }));
  const r = await setup(t, {
    spec: { [DS]: { tiers: free([[1, 'ds']]) }, other: { tiers: free([[1, 'other-real']]) } }, leaves: [leaf(1, up.url)],
    gemini: { defaultGroup: null, models: { 'gemini-3.1-pro-preview': 'other', 'gemini-ds': DS, 'gemini-lost': 'missing' } },
    getLimits: (name, api) => name === 'other' && api === 'openai-completions' ? { context_length: 128000, max_output_tokens: 8000 } : {},
  });
  await r.ask('/v1/models/gemini-3.1-pro-preview:generateContent', ask1);
  assert.equal(JSON.parse(up.requests[0].body).model, 'other-real');
  assert.deepEqual(r.server.recent().at(-1).group, 'other');
  const unmapped = await r.ask('/v1beta/models/gemini-3.1-flash-lite-preview:generateContent', ask1);
  assert.equal(unmapped.status, 404);
  assert.match(unmapped.json().error.message, /没有映射/);
  assert.deepEqual((({ group, requestedModel, status, attempts }) => ({ group, requestedModel, status, attempts }))(r.server.recent().at(-1)), { group: '', requestedModel: 'gemini-3.1-flash-lite-preview', status: 404, attempts: 0 });
  const list = await r.ask('/v1beta/models', undefined, { method: 'GET' });
  assert.deepEqual(list.json().models.map(model => [model.name, model.version]), [['models/gemini-3.1-pro-preview', 'other'], ['models/gemini-ds', DS]]);
  assert.deepEqual([list.json().models[0].inputTokenLimit, list.json().models[0].outputTokenLimit], [128000, 8000]);
  assert.deepEqual(list.json().models[0].supportedGenerationMethods, ['generateContent', 'streamGenerateContent']);
  const one = await r.ask('/v1beta/models/gemini-ds', undefined, { method: 'GET' });
  assert.equal(one.json().name, 'models/gemini-ds');
  assert.equal((await r.ask('/v1beta/models/gemini-lost', undefined, { method: 'GET' })).status, 404);
});

test('流中途断了：已开始回客户端后上游中断，客户端连接被断开、记录 streamBroken', async t => {
  const up = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(delta({ content: 'part' }))}\n\n`);
    setTimeout(() => res.socket.destroy(), 30);
  });
  const r = await setup(t, { spec: { [DS]: { tiers: free([[1, 'm']]) } }, leaves: [leaf(1, up.url)] });
  const result = await new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: r.port, path: '/gemini/v1beta/models/g:streamGenerateContent?alt=sse', method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('error', () => resolve({ text, aborted: true }));
      res.on('close', () => resolve({ text, aborted: !res.complete }));
    });
    req.end(JSON.stringify(ask1));
  });
  assert.equal(result.aborted, true);
  assert.deepEqual(events(result.text)[0].candidates[0].content.parts, [{ text: 'part' }]);
  await waitFor(() => r.server.recent().at(-1)?.streamBroken === true, '记下流中断');
});

// 原样发 http 请求，连接被断开也拿得到已收到的内容。
const raw = (port, path, body) => new Promise(resolve => {
  const req = http.request({ host: '127.0.0.1', port, path: `/gemini${path}`, method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
    let text = '';
    res.on('data', chunk => { text += chunk; });
    res.on('error', () => {});
    res.on('close', () => resolve({ status: res.statusCode, text, aborted: !res.complete }));
  });
  req.on('error', () => resolve({ status: 0, text: '', aborted: true }));
  req.end(JSON.stringify(body));
});
// 一个可换回答的假上游：`reply.next` 是下一次的处理函数。
async function switchable(t) {
  const reply = { next: null };
  const up = await serve(t, (req, res, request) => reply.next(req, res, request));
  const r = await setup(t, { spec: { [DS]: { tiers: free([[1, 'm']]) } }, leaves: [leaf(1, up.url)] });
  return { up, r, reply };
}
// 收集这段时间里的未捕获异常（路由进程没崩就是空的）。
function watchCrash(t) {
  const seen = [];
  const listener = error => seen.push(error);
  process.on('uncaughtException', listener);
  t.after(() => process.off('uncaughtException', listener));
  return seen;
}
const good = json(200, { choices: [{ index: 0, message: { content: 'fine' }, finish_reason: 'stop' }] });

test('上游形状：shapeProblem 认得出 null / 非对象候选、类型不对的 message / delta、tool_calls 里的 null 与类型不对；缺 message / delta 不算错', () => {
  for (const value of [null, [], {}, { choices: null }, { choices: [null] }, { choices: [[]] }, { choices: [1] }, { choices: [{ message: 'x' }] }, { choices: [{ message: [] }] }, { choices: [{ message: { content: 1 } }] },
    { choices: [{ message: { tool_calls: [null] } }] }, { choices: [{ message: { tool_calls: {} } }] }, { choices: [{ message: { tool_calls: [{ function: 'x' }] } }] },
    { choices: [{ message: { tool_calls: [{ function: { arguments: {} } }] } }] }, { choices: [{ message: {}, finish_reason: 1 }] }, { choices: [] }, { choices: [{ index: 1, message: {} }] }]) {
    assert.ok(shapeProblem(value, 'message'), JSON.stringify(value));
  }
  assert.ok(shapeProblem({ choices: [{ index: 0, delta: 'x' }] }, 'delta'));
  assert.equal(shapeProblem({ choices: [{ index: 0, finish_reason: 'stop' }] }, 'delta'), null);   // 只带 finish_reason 的终止帧
  assert.equal(shapeProblem({ choices: [{ index: 0, delta: null, content_filter_results: { hate: { filtered: false } } }] }, 'delta'), null);
  assert.equal(shapeProblem({ choices: [{ index: 0, finish_reason: 'content_filter' }] }, 'message'), null);
  assert.equal(shapeProblem({ choices: [] }, 'delta'), null);   // 只带用量的流式块
  assert.equal(shapeProblem({ choices: [{ index: 0, message: { content: null, tool_calls: [{ id: 'a', function: { name: 'f', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }, 'message'), null);
});

test('上游 JSON 形状不对或不是有效回复：回 Gemini 502 而不是空文本的 200，轨迹记 502，进程不崩，下一个请求照常', async t => {
  const crashes = watchCrash(t);
  const { r, reply } = await switchable(t);
  const bodies = [{}, { choices: [null] }, { choices: [{ index: 0, message: 'text' }] }, { choices: [{ index: 0, message: { tool_calls: [null] } }] }, { choices: [{ index: 0, message: { content: { a: 1 } } }] }, [], 'null'];
  for (const [index, body] of bodies.entries()) {
    reply.next = typeof body === 'string' ? (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); } : json(200, body);
    for (const path of ['/v1beta/models/g:generateContent', '/v1beta/models/g:streamGenerateContent?alt=sse']) {
      const got = await r.ask(path, ask1);
      assert.equal(got.status, 502, `${index} ${path}`);
      assert.match(got.headers.get('content-type'), /application\/json/);
      assert.deepEqual([got.json().error.code, got.json().error.status], [502, 'UNAVAILABLE']);
      assert.match(got.json().error.message, /形状不对/);
      await waitFor(() => r.server.recent().at(-1)?.status === 502, '轨迹记 502');
    }
  }
  reply.next = (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{ nope'); };
  assert.equal((await r.ask('/v1beta/models/g:generateContent', ask1)).status, 502);
  reply.next = good;
  assert.equal((await r.ask('/v1beta/models/g:generateContent', ask1)).json().candidates[0].content.parts[0].text, 'fine');
  assert.deepEqual(crashes, []);
});

test('上游 SSE 形状不对：还没开始写回 502；已经开始写就发 error 块并断开连接，轨迹记 502 与 streamBroken，进程不崩', async t => {
  const crashes = watchCrash(t);
  const { r, reply } = await switchable(t);
  const path = '/v1beta/models/g:streamGenerateContent?alt=sse';
  for (const first of [{ choices: [null] }, { choices: [{ index: 0, delta: [] }] }, { choices: [{ index: 0, delta: { tool_calls: [null] } }] }, {}, 'not json']) {
    reply.next = sse([first, delta({ content: 'never' }), delta({}, { finish_reason: 'stop' }), '[DONE]']);
    const got = await raw(r.port, path, ask1);
    assert.equal(got.status, 502, JSON.stringify(first));
    assert.equal(JSON.parse(got.text).error.code, 502);
    assert.doesNotMatch(got.text, /never/);
    await waitFor(() => r.server.recent().at(-1)?.status === 502, '轨迹记 502');
  }
  for (const bad of [{ choices: [{ index: 0, delta: { tool_calls: [null] } }] }, { choices: [{ index: 0, delta: 'x' }] }, { choices: [null] }]) {
    reply.next = sse([delta({ content: '前半' }), bad, delta({ content: 'never' }), delta({}, { finish_reason: 'stop' }), '[DONE]']);
    const got = await raw(r.port, path, ask1);
    assert.equal(got.status, 200);
    assert.equal(got.aborted, true, '连接被断开，不是正常结束');
    const chunks = events(got.text);
    assert.deepEqual(chunks[0].candidates[0].content.parts, [{ text: '前半' }]);
    assert.deepEqual([chunks.at(-1).error.code, chunks.at(-1).error.status], [502, 'UNAVAILABLE']);
    assert.ok(chunks.every(chunk => !chunk.candidates?.[0]?.finishReason));
    assert.doesNotMatch(got.text, /never/);
    await waitFor(() => r.server.recent().at(-1)?.status === 502, '轨迹记 502');
    assert.equal(r.server.recent().at(-1).streamBroken, true);
  }
  reply.next = good;
  assert.equal((await r.ask('/v1beta/models/g:generateContent', ask1)).status, 200);
  assert.deepEqual(crashes, []);
});

test('SSE 没有完成信号就结束、流里有上游错误事件：以错误结束这条流，不补 finishReason，轨迹记失败', async t => {
  const { r, reply } = await switchable(t);
  const path = '/v1beta/models/g:streamGenerateContent?alt=sse';
  const settled = async () => { await waitFor(() => r.server.recent().at(-1)?.status === 502, '轨迹记 502'); return r.server.recent().at(-1); };
  // 有输出之后没有 finish_reason 也没有 [DONE]：error 块 + 断开。
  reply.next = sse([delta({ content: '半句' })]);
  let got = await raw(r.port, path, ask1);
  assert.equal(got.aborted, true);
  assert.match(events(got.text).at(-1).error.message, /完成信号/);
  assert.ok(events(got.text).every(chunk => !chunk.candidates?.[0]?.finishReason));
  assert.equal((await settled()).streamBroken, true);
  // 什么都没输出就结束：502。
  reply.next = sse([delta({ role: 'assistant', content: '' })]);
  got = await raw(r.port, path, ask1);
  assert.equal(got.status, 502);
  assert.match(JSON.parse(got.text).error.message, /完成信号/);
  assert.equal((await settled()).streamBroken, false);
  // 非流式请求遇到同样的上游流：502。
  assert.equal((await r.ask('/v1beta/models/g:generateContent', ask1)).status, 502);
  // 上游错误事件：已开始写的流发 error 块并断开，轨迹不是 200。
  reply.next = sse([delta({ content: '先' }), { error: { message: 'upstream exploded', type: 'server_error' } }, delta({}, { finish_reason: 'stop' }), '[DONE]']);
  got = await raw(r.port, path, ask1);
  assert.equal(got.aborted, true);
  assert.match(events(got.text).at(-1).error.message, /upstream exploded/);
  assert.deepEqual((({ status, streamBroken }) => ({ status, streamBroken }))(await settled()), { status: 502, streamBroken: true });
  // 只有 [DONE] 没有 finish_reason 仍算完成。
  reply.next = sse([delta({ content: 'ok' }), '[DONE]']);
  got = await raw(r.port, path, ask1);
  assert.equal(got.aborted, false);
  assert.equal(events(got.text).at(-1).candidates[0].finishReason, 'OTHER');
  // 注释与只有 event: 的事件没有 data，按 SSE 规范跳过，不算错。
  reply.next = (req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(`: keepalive\n\nevent: ping\n\ndata: ${JSON.stringify(delta({ content: 'x' }, { finish_reason: 'stop' }))}\n\n`); };
  got = await raw(r.port, path, ask1);
  assert.deepEqual(events(got.text)[0].candidates[0].content.parts, [{ text: 'x' }]);
});

test('toolConfig：ANY 带白名单只把白名单里的声明交给上游，一个都对不上回 400 且不发上游；NONE 带工具并设 tool_choice: none', async t => {
  const { up, r, reply } = await switchable(t);
  reply.next = good;
  const tools = [{ functionDeclarations: [{ name: 'read_file' }, { name: 'write_file' }, { name: 'run_command' }] }];
  const sent = () => JSON.parse(up.requests.at(-1).body);
  await r.ask('/v1beta/models/g:generateContent', { ...ask1, tools, toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['run_command', 'read_file', 'missing'] } } });
  assert.deepEqual(sent().tools.map(tool => tool.function.name), ['read_file', 'run_command']);
  assert.equal(sent().tool_choice, 'required');
  await r.ask('/v1beta/models/g:generateContent', { ...ask1, tools, toolConfig: { functionCallingConfig: { mode: 'ANY' } } });
  assert.deepEqual(sent().tools.map(tool => tool.function.name), ['read_file', 'write_file', 'run_command']);
  const count = up.requests.length;
  const refused = await r.ask('/v1beta/models/g:generateContent', { ...ask1, tools, toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['missing'] } } });
  assert.equal(refused.status, 400);
  assert.equal(refused.json().error.status, 'INVALID_ARGUMENT');
  assert.equal(up.requests.length, count);
  await r.ask('/v1beta/models/g:generateContent', { ...ask1, tools, toolConfig: { functionCallingConfig: { mode: 'NONE', allowedFunctionNames: ['missing'] } } });
  assert.deepEqual(sent().tools.map(tool => tool.function.name), ['read_file', 'write_file', 'run_command']);
  assert.equal(sent().tool_choice, 'none');
});

test('合法变体照常收尾：内容过滤注释帧夹在正文增量中间、只带 finish_reason 的终止帧、choices 为空只带 usage 的帧；content_filter 终止映射成 SAFETY', async t => {
  const crashes = watchCrash(t);
  const { r, reply } = await switchable(t);
  const path = '/v1beta/models/g:streamGenerateContent?alt=sse';
  const annotation = { id: 'c1', choices: [{ index: 0, finish_reason: null, content_filter_results: { hate: { filtered: false, severity: 'safe' } }, content_filter_offsets: { check_offset: 0, start_offset: 0, end_offset: 3 } }] };
  reply.next = sse([
    { id: '', choices: [], prompt_filter_results: [{ prompt_index: 0, content_filter_results: {} }] },
    delta({ role: 'assistant', content: '你' }), annotation, delta({ content: '好' }), annotation,
    { id: 'c1', choices: [{ index: 0, finish_reason: 'stop' }] },
    { id: 'c1', choices: [], usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } }, '[DONE]',
  ]);
  let got = await raw(r.port, path, ask1);
  assert.deepEqual([got.status, got.aborted], [200, false]);
  let chunks = events(got.text);
  assert.deepEqual(chunks.map(chunk => chunk.candidates[0].content.parts), [[{ text: '你' }], [{ text: '好' }], [{ text: '' }]]);
  assert.equal(chunks.at(-1).candidates[0].finishReason, 'STOP');
  assert.deepEqual(chunks.at(-1).usageMetadata, { promptTokenCount: 2, candidatesTokenCount: 2, totalTokenCount: 4 });
  await waitFor(() => r.server.recent().at(-1)?.status === 200, '轨迹记 200');
  assert.equal(r.server.recent().at(-1).streamBroken, false);
  // 过滤导致的终止：只带 finish_reason: content_filter 的终止帧 → SAFETY，正常收尾。
  reply.next = sse([delta({ content: '前' }), annotation, { id: 'c1', choices: [{ index: 0, finish_reason: 'content_filter', content_filter_results: { hate: { filtered: true, severity: 'high' } } }] }, '[DONE]']);
  got = await raw(r.port, path, ask1);
  assert.deepEqual([got.status, got.aborted], [200, false]);
  chunks = events(got.text);
  assert.deepEqual(chunks[0].candidates[0].content.parts, [{ text: '前' }]);
  assert.equal(chunks.at(-1).candidates[0].finishReason, 'SAFETY');
  // 非流式：整条回复的候选没有 message、只有 content_filter 结束原因 → 200，SAFETY。
  reply.next = json(200, { choices: [{ index: 0, finish_reason: 'content_filter', content_filter_results: {} }] });
  const plain = await r.ask('/v1beta/models/g:generateContent', ask1);
  assert.equal(plain.status, 200);
  assert.deepEqual(plain.json().candidates[0], { content: { role: 'model', parts: [{ text: '' }] }, index: 0, finishReason: 'SAFETY' });
  assert.deepEqual(crashes, []);
});
