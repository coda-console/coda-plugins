// 6 协议上游执行层、model-router/source@1 的 direct 固定直连流与回执、source-admin 的连通测试。
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { activate, deactivate } from '../../../plugins/model-router/main.mjs';
import { invokeSource } from '../../../plugins/model-router/lib/upstream.mjs';
import { createHarness, json, settle, upstream, waitFor } from './harness.mjs';

const SOURCE = 'model-router/source@1';
const KEY = 'sk-SECRET-0123456789';
const tempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'model-router-direct-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function start(t, options = {}) {
  const state = tempDir(t), logs = [], h = createHarness({ state });
  await activate(h.coda, { log: text => logs.push(text), refreshMs: 3_600_000, ...options });
  t.after(async () => { await deactivate(); h.host.close(); });
  await settle();
  const servers = [];
  // 本地假上游（测试结束关）；保存一条指向它的 Source，返回 { recordId, up }。
  const open = async (handler, config = {}, { apiKey = KEY, path = '', raw } = {}) => {
    const up = await upstream(handler);
    servers.push(up);
    const { response, body } = await h.admin('/sources', { method: 'POST', body: {
      id: 'main', name: '主上游', protocol: 'openai-completions', baseUrl: `${up.url}${path}`, ...config,
      ...(apiKey ? { apiKeyAction: 'set', apiKey } : {}),
    } });
    assert.equal(response.status, 200, JSON.stringify(body));
    return { recordId: body.recordId, up, source: body };
  };
  t.after(async () => { for (const up of servers) await up.close(); });
  const text = async response => (await response.text());
  return { ...h, state, logs, open, text };
}
const receiptOf = async (h, recordId, requestId) => {
  await waitFor(async () => (await h.callSource(recordId, 'receipt', { requestId })).receipt, `回执 ${requestId}`);
  return (await h.callSource(recordId, 'receipt', { requestId })).receipt;
};

test('6 种协议的 URL、鉴权头与协议固定头', async t => {
  const h = await start(t);
  const cases = [
    ['openai-completions', '', '/chat/completions', 'POST', '/chat/completions', { authorization: `Bearer ${KEY}` }],
    ['openai-completions', '', '/models', 'GET', '/models', { authorization: `Bearer ${KEY}` }],
    ['openai-responses', '/v1', '/responses', 'POST', '/v1/responses', { authorization: `Bearer ${KEY}` }],
    ['openai-responses', '', '/models', 'GET', '/models', { authorization: `Bearer ${KEY}` }],
    ['anthropic-messages', '/v1', '/messages', 'POST', '/v1/messages', { 'x-api-key': KEY, 'anthropic-version': '2023-06-01' }],
    ['anthropic-messages', '/v1', '/messages/count_tokens', 'POST', '/v1/messages/count_tokens', { 'x-api-key': KEY }],
    ['anthropic-messages', '/v1', '/models', 'GET', '/v1/models', { 'x-api-key': KEY }],
    ['google-gemini', '/v1beta', '/models/gemini-2.5-pro:generateContent', 'POST', '/v1beta/models/gemini-2.5-pro:generateContent', { 'x-goog-api-key': KEY }],
    ['google-gemini', '/v1beta', '/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=EVIL', 'POST', '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse', { 'x-goog-api-key': KEY }],
    ['google-gemini', '/v1beta', '/models', 'GET', '/v1beta/models', { 'x-goog-api-key': KEY }],
    ['decisions', '', '/decisions', 'POST', '/decisions', { authorization: `Bearer ${KEY}` }],
    ['decisions', '', '/', 'POST', '/decisions', { authorization: `Bearer ${KEY}` }],
    ['decisions', '/decisions', '/decisions', 'POST', '/decisions', { authorization: `Bearer ${KEY}` }],
    ['decisions', '/decisions', '/', 'POST', '/decisions', { authorization: `Bearer ${KEY}` }],
    ['system-one', '', '/systemone', 'POST', '/systemone', { authorization: `Bearer ${KEY}` }],
    ['system-one', '/systemone', '/', 'POST', '/systemone', { authorization: `Bearer ${KEY}` }],
    ['system-one', '/systemone', '/systemone', 'POST', '/systemone', { authorization: `Bearer ${KEY}` }],
  ];
  for (const [protocol, base, path, method, expected, headers] of cases) {
    const { recordId, up } = await h.open(json(200, { ok: true }), { protocol, id: protocol, name: protocol }, { path: base });
    const response = await h.direct(recordId, path, { method, ...(method === 'POST' ? { body: { model: 'm' } } : {}) });
    assert.equal(response.status, 200, `${protocol} ${path}`);
    await response.text();
    assert.equal(up.requests.length, 1, `${protocol} ${path}`);
    const [request] = up.requests;
    assert.equal(request.method, method);
    assert.equal(request.url, expected, `${protocol} ${path}`);
    for (const [name, value] of Object.entries(headers)) assert.equal(request.headers[name], value, `${protocol} ${path} ${name}`);
  }
});

test('调用方的凭据头与逐跳头被剥掉，Source 自己的头与自定义鉴权头照常注入', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, {}), { headers: { 'x-org': 'acme' }, authMode: 'header', authHeader: 'X-Token' });
  const response = await h.direct(recordId, '/chat/completions', {
    body: { model: 'm' },
    headers: { authorization: 'Bearer EVIL', 'x-api-key': 'EVIL', 'x-goog-api-key': 'EVIL', cookie: 'a=EVIL', 'x-token': 'EVIL', 'content-type': 'application/json', 'x-trace': 'keep', connection: 'x-trace2', 'x-trace2': 'hop' },
  });
  await response.text();
  const { headers } = up.requests[0];
  assert.equal(headers['x-token'], KEY);
  assert.equal(headers['x-org'], 'acme');
  assert.equal(headers['x-trace'], 'keep');
  for (const name of ['authorization', 'x-api-key', 'x-goog-api-key', 'cookie', 'x-trace2']) assert.equal(headers[name], undefined, name);
  assert.ok(!JSON.stringify(headers).includes('EVIL'));
});

test('extraBody 作顶层默认值，调用方已写的字段优先；非 JSON 与无须改写时原样转发字节', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, {}), { extraBody: { temperature: 0.2, top_p: 1, nested: { a: 1 } } });
  let response = await h.direct(recordId, '/chat/completions', { body: { model: 'm', temperature: 0.9, nested: { b: 2 } }, headers: { 'content-type': 'application/json' } });
  await response.text();
  assert.deepEqual(JSON.parse(up.requests[0].body), { temperature: 0.9, top_p: 1, nested: { b: 2 }, model: 'm' });
  response = await h.direct(recordId, '/chat/completions', { body: 'not json {', headers: { 'content-type': 'application/json' } });
  await response.text();
  assert.equal(up.requests[1].body, 'not json {');
  response = await h.direct(recordId, '/chat/completions', { body: '{"model":"m"}', headers: { 'content-type': 'text/plain' } });
  await response.text();
  assert.equal(up.requests[2].body, '{"model":"m"}');
  const plain = await h.open(json(200, {}), { id: 'plain', name: '无附加' });
  const raw = '{ "model" : "m",  "x":1 }';
  response = await h.direct(plain.recordId, '/chat/completions', { body: raw, headers: { 'content-type': 'application/json' } });
  await response.text();
  assert.equal(plain.up.requests[0].body, raw);
});

test('overrideModel 盖过请求体里的 model，其余字段不动', async () => {
  const source = { protocol: 'openai-completions', baseUrl: 'http://up.test/v1', authMode: 'none', headers: {}, extraBody: {} };
  const seen = [];
  const fetch = async (url, init) => { seen.push({ url, body: JSON.parse(init.body.toString()) }); return Response.json({ model: 'real' }); };
  const { response, requestedModel } = await invokeSource(source, null, {
    method: 'POST', path: '/chat/completions', headers: { 'content-type': 'application/json' }, body: Buffer.from('{"model":"group","stream":false}'),
  }, { fetch, overrideModel: 'real' });
  await response.text();
  assert.equal(requestedModel, 'real');
  assert.deepEqual(seen, [{ url: 'http://up.test/v1/chat/completions', body: { model: 'real', stream: false } }]);
});

test('非法路径与方法：400 / 405 JSON 错误，不发上游', async t => {
  const h = await start(t);
  const bad = [
    ['openai-completions', '/chat/completions/x', 'POST', 400],
    ['openai-completions', '/v1/chat/completions', 'POST', 400],
    ['openai-completions', '/chat/completions', 'GET', 405],
    ['openai-completions', '/models', 'POST', 405],
    ['openai-completions', '/responses', 'POST', 400],
    ['openai-responses', '/chat/completions', 'POST', 400],
    ['anthropic-messages', '/messages/count_tokens/x', 'POST', 400],
    ['anthropic-messages', '/messages', 'GET', 405],
    ['google-gemini', '/models/..:generateContent', 'POST', 400],
    ['google-gemini', '/models/a%2Fb:generateContent', 'POST', 400],
    ['google-gemini', '/models/a%2e%2e:generateContent', 'POST', 400],
    ['google-gemini', '/models/gemini:countTokens', 'POST', 400],
    ['google-gemini', '/models/gemini:generateContent', 'GET', 405],
    ['decisions', '/decisions/x', 'POST', 400],
    ['decisions', '/models', 'GET', 400],
    ['decisions', '/decisions', 'GET', 405],
    ['system-one', '/systemone/x', 'POST', 400],
    ['system-one', '/systemone', 'GET', 405],
  ];
  for (const [protocol, path, method, status] of bad) {
    const { recordId, up } = await h.open(json(200, {}), { protocol, id: protocol, name: protocol });
    const response = await h.direct(recordId, path, { method, ...(method === 'POST' ? { body: {} } : {}) });
    assert.equal(response.status, status, `${protocol} ${method} ${path}`);
    assert.match(response.headers.get('content-type'), /json/);
    assert.equal(typeof (await response.json()).error.message, 'string');
    assert.equal(up.requests.length, 0, `${protocol} ${method} ${path} 不该发上游`);
  }
});

test('需要鉴权却没有 Key：503，不发上游，错误里没有密钥', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, {}), {}, { apiKey: null });
  const response = await h.direct(recordId, '/chat/completions', { body: {}, headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(response.status, 503);
  assert.ok(!(await response.text()).includes(KEY));
  assert.equal(up.requests.length, 0);
  const open = await h.open(json(200, {}), { id: 'open', name: '免鉴权', authMode: 'none' }, { apiKey: null });
  assert.equal((await h.direct(open.recordId, '/models', { method: 'GET' })).status, 200);
});

test('不跟随重定向：302 原样返回，目标主机收不到请求，也收不到密钥', async t => {
  const h = await start(t);
  const evil = await upstream(json(200, { leaked: true }));
  t.after(() => evil.close());
  const { recordId, up } = await h.open((req, res) => { res.writeHead(302, { location: `${evil.url}/steal`, 'content-type': 'text/plain' }); res.end('moved'); });
  const response = await h.direct(recordId, '/chat/completions', { body: { model: 'm' } });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `${evil.url}/steal`);
  assert.equal(await response.text(), 'moved');
  assert.equal(up.requests.length, 1);
  assert.equal(evil.requests.length, 0);
  assert.equal((await receiptOf(h, recordId, (await h.callSource(recordId, 'recent-receipts', {})).receipts[0].requestId)).status, 302);
});

test('direct 非流式：状态码、内容类型与字节原样透传，回执含 requestedModel / actualModel / 耗时', async t => {
  const h = await start(t);
  const reply = { id: 'x', model: 'gpt-actual', choices: [] };
  const { recordId, up, source } = await h.open((req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'yes' }); setTimeout(() => res.end(JSON.stringify(reply)), 30); });
  const response = await h.direct(recordId, '/chat/completions?requestId=eval-1&temperature=0', { body: { model: 'gpt-asked' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(response.headers.get('x-upstream'), 'yes');
  assert.deepEqual(await response.json(), reply);
  assert.equal(up.requests[0].url, '/chat/completions?temperature=0');
  const receipt = await receiptOf(h, recordId, 'eval-1');
  assert.deepEqual({ ...receipt, latencyMs: undefined, at: undefined }, {
    requestId: 'eval-1', sourceId: 'main', recordId, owner: 'machine-aaaa', protocol: 'openai-completions', configRevision: source.configRevision,
    requestedModel: 'gpt-asked', actualModel: 'gpt-actual', status: 200, latencyMs: undefined, error: null, at: undefined,
  });
  assert.ok(receipt.latencyMs >= 25, `latencyMs ${receipt.latencyMs}`);
  assert.ok(Math.abs(receipt.at - Date.now()) < 10_000);
});

test('direct 流式：SSE 逐块透传、字节无损，并嗅探 actualModel', async t => {
  const h = await start(t);
  const chunks = ['data: {"id":"1","model":"gpt-stream","choices":[{"delta":{"content":"你"}}]}\n\n', 'data: {"id":"1","choices":[{"delta":{"content":"好"}}]}\n\n', 'data: [DONE]\n\n'];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { recordId } = await h.open(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chunks[0]);
    await gate;
    res.write(chunks[1]); res.write(chunks[2]); res.end();
  });
  const response = await h.direct(recordId, '/chat/completions?requestId=sse-1', { body: { model: 'asked', stream: true } });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body.getReader(), received = [];
  const first = await reader.read();
  assert.equal(Buffer.from(first.value).toString(), chunks[0], '第一块在上游收尾之前就到了');
  received.push(first.value);
  release();
  for (let next = await reader.read(); !next.done; next = await reader.read()) received.push(next.value);
  assert.equal(Buffer.concat(received).toString(), chunks.join(''));
  const receipt = await receiptOf(h, recordId, 'sse-1');
  assert.equal(receipt.actualModel, 'gpt-stream');
  assert.equal(receipt.requestedModel, 'asked');
  assert.equal(receipt.status, 200);
  assert.equal(receipt.error, null);
});

test('actualModel：Gemini 的 modelVersion、Anthropic 的 SSE message_start；嗅探失败静默为 null', async t => {
  const h = await start(t);
  const gemini = await h.open(json(200, { candidates: [], modelVersion: 'gemini-2.5-pro-001' }), { protocol: 'google-gemini', id: 'g', name: 'g' });
  await (await h.direct(gemini.recordId, '/models/gemini-2.5-pro:generateContent?requestId=g-1', { body: {} })).text();
  const geminiReceipt = await receiptOf(h, gemini.recordId, 'g-1');
  assert.equal(geminiReceipt.requestedModel, 'gemini-2.5-pro');
  assert.equal(geminiReceipt.actualModel, 'gemini-2.5-pro-001');
  const anthropic = await h.open((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-actual"}}\n\n');
  }, { protocol: 'anthropic-messages', id: 'a', name: 'a' });
  await (await h.direct(anthropic.recordId, '/messages?requestId=a-1', { body: { model: 'claude' } })).text();
  assert.equal((await receiptOf(h, anthropic.recordId, 'a-1')).actualModel, 'claude-actual');
  const junk = await h.open((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('<<not json'); }, { id: 'j', name: 'j' });
  assert.equal(await (await h.direct(junk.recordId, '/chat/completions?requestId=j-1', { body: {} })).text(), '<<not json');
  assert.equal((await receiptOf(h, junk.recordId, 'j-1')).actualModel, null);
});

test('固定单次：429 与 500 原样返回，上游只收到 1 次，日常路由的冷却表不被读写', async t => {
  const h = await start(t);
  for (const [status, body] of [[429, { error: { message: 'slow down' } }], [500, { error: { message: 'boom' } }]]) {
    const { recordId, up } = await h.open(json(status, body, { 'retry-after': '7' }), { id: `s${status}`, name: `s${status}` });
    const response = await h.direct(recordId, `/chat/completions?requestId=r-${status}`, { body: { model: 'm' } });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('retry-after'), '7');
    assert.deepEqual(await response.json(), body);
    assert.equal(up.requests.length, 1);
    const receipt = await receiptOf(h, recordId, `r-${status}`);
    assert.equal(receipt.status, status);
    assert.equal(receipt.error, null);
  }
  const status = await h.call('status', {});
  assert.deepEqual(status.cooldowns, []);
  assert.deepEqual(status.recent, []);
});

test('上游连不上：502，错误与回执都没有密钥', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, {}));
  await up.close();
  const response = await h.direct(recordId, '/chat/completions?requestId=down-1', { body: { model: 'm' } });
  assert.equal(response.status, 502);
  const text = await response.text();
  assert.ok(!text.includes(KEY));
  const receipt = await receiptOf(h, recordId, 'down-1');
  assert.equal(receipt.status, 502);
  assert.match(receipt.error, /上游没有回应/);
  assert.ok(!JSON.stringify(receipt).includes(KEY));
});

test('禁用的 Source 回 503、已删除的回 404：都记回执，不发上游', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, {}));
  const saved = await h.admin('/sources', { method: 'POST', body: { id: 'main', name: '主上游', protocol: 'openai-completions', baseUrl: up.url, enabled: false } });
  assert.equal(saved.response.status, 200);
  let response = await h.direct(recordId, '/chat/completions?requestId=off-1', { body: {} });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.message.includes('停用'), true);
  assert.equal((await receiptOf(h, recordId, 'off-1')).status, 503);
  await h.admin('/sources/delete', { method: 'POST', body: { id: 'main' } });
  response = await h.direct(recordId, '/chat/completions?requestId=gone-1', { body: {} });
  assert.equal(response.status, 404);
  assert.match(response.headers.get('content-type'), /json/);
  const gone = await receiptOf(h, recordId, 'gone-1');
  assert.equal(gone.status, 404);
  assert.equal(gone.sourceId, null);
  assert.equal(up.requests.length, 0);
});

test('取消（AbortSignal）：中止上游并记回执', async t => {
  const h = await start(t);
  let closed;
  const hung = new Promise(resolve => { closed = resolve; });
  const { recordId } = await h.open((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"model":"m-1"}\n\n');
    res.on('close', closed);
  });
  const controller = new AbortController();
  const response = await h.direct(recordId, '/chat/completions?requestId=abort-1', { body: { model: 'm' }, signal: controller.signal });
  const reader = response.body.getReader();
  assert.ok((await reader.read()).value);
  controller.abort();
  await assert.rejects(reader.read(), '取消要让读的一端出错，不能伪装成正常结束');
  await hung;
  const receipt = await receiptOf(h, recordId, 'abort-1');
  assert.equal(receipt.error, '已取消');
  assert.equal(receipt.status, 200);
  assert.equal(receipt.actualModel, 'm-1');
});

test('requestId：非法回 400；缺省自动生成；receipt 未命中为 null、跨 Source 不串；recent-receipts 倒序并受 limit 限制', async t => {
  const h = await start(t);
  const a = await h.open(json(200, { model: 'm' }), { id: 'a', name: 'A' });
  const b = await h.open(json(200, { model: 'm' }), { id: 'b', name: 'B' });
  for (const bad of ['', 'a b', 'x'.repeat(129), 'a/b', 'é']) {
    const response = await h.direct(a.recordId, `/chat/completions?requestId=${encodeURIComponent(bad)}`, { body: {} });
    assert.equal(response.status, 400, JSON.stringify(bad));
    await response.text();
  }
  assert.equal(a.up.requests.length, 0);
  for (const id of ['one', 'two', 'three']) await (await h.direct(a.recordId, `/chat/completions?requestId=${id}`, { body: {} })).text();
  await (await h.direct(a.recordId, '/chat/completions', { body: {} })).text();
  await (await h.direct(b.recordId, '/chat/completions?requestId=other', { body: {} })).text();
  await waitFor(async () => (await h.callSource(a.recordId, 'recent-receipts', {})).receipts.length === 4 && (await h.callSource(b.recordId, 'recent-receipts', {})).receipts.length === 1, '回执');
  const { receipts } = await h.callSource(a.recordId, 'recent-receipts', {});
  assert.deepEqual(receipts.slice(1).map(({ requestId }) => requestId), ['three', 'two', 'one']);
  assert.match(receipts[0].requestId, /^[0-9a-f-]{36}$/);
  assert.ok(receipts.every(receipt => receipt.recordId === a.recordId && receipt.sourceId === 'a'));
  assert.deepEqual((await h.callSource(a.recordId, 'recent-receipts', { limit: 2 })).receipts.map(({ requestId }) => requestId), [receipts[0].requestId, 'three']);
  assert.deepEqual((await h.callSource(b.recordId, 'recent-receipts', {})).receipts.map(({ requestId }) => requestId), ['other']);
  assert.equal((await h.callSource(a.recordId, 'receipt', { requestId: 'nope' })).receipt, null);
  assert.equal((await h.callSource(a.recordId, 'receipt', { requestId: 'other' })).receipt, null, '别的 Source 的回执不串查');
  assert.equal((await h.callSource(b.recordId, 'receipt', { requestId: 'other' })).receipt.sourceId, 'b');
  await assert.rejects(h.callSource(a.recordId, 'recent-receipts', { limit: 101 }), /invalid_input|limit|maximum|最大/);
});

test('回执环形缓冲：超过上限淘汰最旧的', async () => {
  const { Receipts } = await import('../../../plugins/model-router/lib/receipts.mjs');
  const receipts = new Receipts(3);
  for (const id of ['1', '2', '3', '4']) receipts.add({ requestId: id, recordId: 'r' });
  assert.equal(receipts.get('r', '1'), null);
  assert.deepEqual(receipts.recent('r', 10).map(({ requestId }) => requestId), ['4', '3', '2']);
});

test('明文 API Key 不出现在回执、错误响应、日志与状态目录之外的任何输出里', async t => {
  const h = await start(t);
  const { recordId } = await h.open((req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":{"message":"bad key"}}'); });
  const outputs = [];
  for (const path of ['/chat/completions?requestId=k-1', '/nope?requestId=k-2']) outputs.push(await (await h.direct(recordId, path, { body: {} })).text());
  await receiptOf(h, recordId, 'k-1'); await receiptOf(h, recordId, 'k-2');
  outputs.push(JSON.stringify((await h.callSource(recordId, 'recent-receipts', {})).receipts), JSON.stringify(await h.recordsOf(SOURCE)), h.logs.join('\n'));
  for (const text of outputs) assert.ok(!text.includes(KEY));
});

test('source-admin /sources/test：已保存的 Source 用本机 Key 测 GET /models，响应 no-store', async t => {
  const h = await start(t);
  const { up } = await h.open(json(200, { data: [{ id: 'b' }, { id: 'a' }, { id: 'a' }] }));
  const { response, body } = await h.admin('/sources/test', { method: 'POST', body: { id: 'main' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(body.ok, true);
  assert.equal(body.status, 200);
  assert.deepEqual(body.models, ['a', 'b']);
  assert.equal(typeof body.latencyMs, 'number');
  assert.equal(up.requests[0].url, '/models');
  assert.equal(up.requests[0].headers.authorization, `Bearer ${KEY}`);
  const missing = await h.admin('/sources/test', { method: 'POST', body: { id: 'nope' } });
  assert.equal(missing.response.status, 404);
  assert.equal((await h.admin('/sources/test')).response.status, 405);
});

test('source-admin /sources/test：临时配置不落盘 Key；上游 401、重定向、不通都是 ok:false', async t => {
  const h = await start(t);
  const good = await upstream(json(200, { data: [{ id: 'm' }] })), denied = await upstream(json(401, { error: 'no' })), evil = await upstream(json(200, {}));
  const redirect = await upstream((req, res) => { res.writeHead(302, { location: `${evil.url}/x` }); res.end(); });
  t.after(async () => { for (const up of [good, denied, evil, redirect]) await up.close(); });
  const temp = (up, extra = {}) => ({ id: 'tmp', name: '临时', protocol: 'openai-completions', baseUrl: up.url, ...extra });
  let { response, body } = await h.admin('/sources/test', { method: 'POST', body: { source: temp(good), apiKey: KEY } });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual([body.ok, body.models], [true, ['m']]);
  assert.equal(good.requests[0].headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(await h.recordsOf(SOURCE), []);
  const files = dir => readdirSync(dir, { recursive: true }).filter(name => statSync(join(dir, name)).isFile());
  for (const name of files(h.state)) assert.ok(!readFileSync(join(h.state, name), 'utf8').includes(KEY), name);
  assert.ok(!JSON.stringify(body).includes(KEY));
  ({ body } = await h.admin('/sources/test', { method: 'POST', body: { source: temp(denied), apiKey: KEY } }));
  assert.deepEqual([body.ok, body.status, body.error], [false, 401, 'HTTP 401']);
  ({ body } = await h.admin('/sources/test', { method: 'POST', body: { source: temp(redirect), apiKey: KEY } }));
  assert.deepEqual([body.ok, body.status, body.error], [false, 302, 'HTTP 302']);
  assert.equal(evil.requests.length, 0);
  ({ body } = await h.admin('/sources/test', { method: 'POST', body: { source: temp(good) } }));
  assert.deepEqual([body.ok, body.status], [false, null]);
  assert.match(body.error, /API Key/);
  await good.close();
  ({ body } = await h.admin('/sources/test', { method: 'POST', body: { source: temp(good), apiKey: KEY } }));
  assert.equal(body.ok, false);
  assert.ok(!JSON.stringify(body).includes(KEY));
  ({ response, body } = await h.admin('/sources/test', { method: 'POST', body: { source: { id: 'x' } } }));
  assert.equal(response.status, 400);
});

test('source-admin /sources/test：Gemini 用 x-goog-api-key 取 GET /models；decisions、system-one 只校验配置，绝不发请求', async t => {
  const h = await start(t);
  const gemini = await upstream(json(200, { models: [{ name: 'models/gemini-pro' }, { name: 'models/gemini-flash' }] }));
  const idle = await upstream(json(200, {}));
  t.after(async () => { await gemini.close(); await idle.close(); });
  let { body } = await h.admin('/sources/test', { method: 'POST', body: { source: { id: 'g', name: 'g', protocol: 'google-gemini', baseUrl: `${gemini.url}/v1beta` }, apiKey: KEY } });
  assert.deepEqual([body.ok, body.models], [true, ['gemini-flash', 'gemini-pro']]);
  assert.equal(gemini.requests[0].url, '/v1beta/models');
  assert.equal(gemini.requests[0].headers['x-goog-api-key'], KEY);
  for (const protocol of ['decisions', 'system-one']) {
    ({ body } = await h.admin('/sources/test', { method: 'POST', body: { source: { id: 'd', name: 'd', protocol, baseUrl: idle.url, models: ['router-1'] }, apiKey: KEY } }));
    assert.deepEqual([body.ok, body.checked, body.models], [true, 'config', ['router-1']]);
    assert.equal(typeof body.latencyMs, 'number');
    ({ body } = await h.admin('/sources/test', { method: 'POST', body: { source: { id: 'd', name: 'd', protocol, baseUrl: idle.url } } }));
    assert.equal(body.ok, false);
    assert.match(body.error, /API Key/);
  }
  assert.equal(idle.requests.length, 0);
});

// 以流作请求体的 direct 请求：`body` 是 ReadableStream，由测试控制何时给、何时断。
const streamed = (h, recordId, body, signal) => h.host.stream({ kind: SOURCE, id: recordId }, 'direct',
  new Request('http://localhost/chat/completions?requestId=up-1', { method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/json' }, ...(signal ? { signal } : {}) }));

test('等请求体上传期间 Source 配置改了：仍用读配置时的那一对地址与 Key，新 Key 不会发给旧地址', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, { model: 'm' }));
  const fresh = await upstream(json(200, {}));
  t.after(() => fresh.close());
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const body = new ReadableStream({ async start(controller) { controller.enqueue(Buffer.from('{"model":')); await gate; controller.enqueue(Buffer.from('"m"}')); controller.close(); } });
  const pending = streamed(h, recordId, body);
  await settle();
  const saved = await h.admin('/sources', { method: 'POST', body: { id: 'main', name: '主上游', protocol: 'openai-completions', baseUrl: fresh.url, apiKeyAction: 'set', apiKey: 'sk-NEW-KEY-987654321' } });
  assert.equal(saved.response.status, 200);
  release();
  const response = await pending;
  await response.text();
  assert.equal(up.requests.length, 1);
  assert.equal(up.requests[0].headers.authorization, `Bearer ${KEY}`);
  assert.equal(up.requests[0].body, '{"model":"m"}');
  assert.equal(fresh.requests.length, 0);
  assert.equal((await receiptOf(h, recordId, 'up-1')).configRevision, 1);
});

test('请求体上传中断：不发上游，记错误回执并回错误响应', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, {}));
  const broken = () => new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('{"mod')); controller.error(new Error('upload broke')); } });
  let response = await streamed(h, recordId, broken());
  assert.equal(response.status, 400);
  assert.match((await response.json()).error.message, /读取请求体失败/);
  let receipt = await receiptOf(h, recordId, 'up-1');
  assert.deepEqual([receipt.status, receipt.actualModel], [400, null]);
  assert.match(receipt.error, /读取请求体失败/);
  const controller = new AbortController();
  const dropped = new ReadableStream({ pull(stream) { controller.abort(); stream.error(new Error('gone')); } }, { highWaterMark: 0 });
  response = await streamed(h, recordId, dropped, controller.signal);
  assert.equal(response.status, 499);
  receipt = await receiptOf(h, recordId, 'up-1');
  assert.deepEqual([receipt.status, receipt.error], [499, '已取消']);
  assert.equal(up.requests.length, 0);
});

test('只触发 signal、请求体保持打开（不报错也不收尾）：立即停止读取，记一次取消回执，不发上游', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, {}));
  const controller = new AbortController();
  const open = new ReadableStream({ start(stream) { stream.enqueue(Buffer.from('{"mo')); } });
  const pending = streamed(h, recordId, open, controller.signal);
  await settle();
  controller.abort();
  const response = await pending;
  assert.equal(response.status, 499);
  await response.text();
  const receipt = await receiptOf(h, recordId, 'up-1');
  assert.deepEqual([receipt.status, receipt.error, receipt.actualModel], [499, '已取消', null]);
  assert.equal((await h.callSource(recordId, 'recent-receipts', {})).receipts.length, 1);
  assert.equal(up.requests.length, 0);
});

test('不同 Source 用相同 requestId（同一用例对比）：回执互不覆盖，各自可查', async t => {
  const h = await start(t);
  const a = await h.open(json(200, { model: 'model-a' }), { id: 'a', name: 'A' });
  const b = await h.open(json(200, { model: 'model-b' }), { id: 'b', name: 'B' });
  await (await h.direct(a.recordId, '/chat/completions?requestId=case-1', { body: {} })).text();
  await (await h.direct(b.recordId, '/chat/completions?requestId=case-1', { body: {} })).text();
  await waitFor(async () => (await h.callSource(b.recordId, 'recent-receipts', {})).receipts.length === 1 && (await h.callSource(a.recordId, 'recent-receipts', {})).receipts.length === 1, '回执');
  assert.equal((await h.callSource(a.recordId, 'receipt', { requestId: 'case-1' })).receipt.actualModel, 'model-a');
  assert.equal((await h.callSource(b.recordId, 'receipt', { requestId: 'case-1' })).receipt.actualModel, 'model-b');
});

// 注入的 fetch：回一个 200 响应，响应体由测试控制（先给 `chunks`，再按 `end` 收尾：'error' 出错、'open' 一直不收尾）；不碰真实的 HTTP 与定时竞态。
const fakeFetch = (chunks, end) => async () => new Response(new ReadableStream({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(Buffer.from(chunk));
    if (end === 'error') controller.error(new Error('connection reset'));
  },
}), { status: 200, headers: { 'content-type': 'application/json' } });

test('连通测试：响应流中途断开或超时，即使状态是 200 也是 ok:false（含已给出完整 JSON 但流不收尾）', async t => {
  const trial = { source: { id: 't', name: 't', protocol: 'openai-completions', baseUrl: 'http://up.test/v1' }, apiKey: KEY };
  const cases = [
    ['中途断开', ['{"data":[{"id":"a"'], 'error', /读取响应失败|connection reset/],
    ['半截 JSON 后一直不收尾', ['{"data":[{"id":"a"'], 'open', /50 毫秒/],
    ['完整 JSON 后流保持打开', ['{"data":[{"id":"a"}]}'], 'open', /50 毫秒/],
  ];
  for (const [name, chunks, end, error] of cases) {
    const h = await start(t, { listing: { limits: { ms: 50 }, fetch: fakeFetch(chunks, end) } });
    const { body } = await h.admin('/sources/test', { method: 'POST', body: trial });
    assert.equal(body.ok, false, name);
    assert.equal(body.status, 200, name);
    assert.match(body.error, error, name);
    assert.equal(body.models, undefined, name);
    await deactivate(); h.host.close();
  }
});

test('连通测试：Anthropic 根地址补 /v1/models；型号项不是字符串或响应格式异常时是结构化失败，不是 400', async t => {
  const h = await start(t);
  const anthropic = await upstream(json(200, { data: [{ id: 'claude-x' }] }));
  const odd = await upstream(json(200, { data: [{ id: 5 }, { name: 7 }, null, { id: 'ok' }, { name: 'models/gem' }] }));
  const nothing = await upstream(json(200, null));
  const wrong = await upstream(json(200, { models: 'nope' }));
  const geminiShape = await upstream(json(200, { models: [{ name: 'models/gem' }] }));
  t.after(async () => { for (const up of [anthropic, odd, nothing, wrong, geminiShape]) await up.close(); });
  const run = (up, protocol) => h.admin('/sources/test', { method: 'POST', body: { source: { id: 't', name: 't', protocol, baseUrl: up.url }, apiKey: KEY } });
  let { response, body } = await run(anthropic, 'anthropic-messages');
  assert.deepEqual([body.ok, body.models], [true, ['claude-x']]);
  assert.equal(anthropic.requests.length, 1);
  assert.equal(anthropic.requests[0].url, '/v1/models');
  assert.equal(anthropic.requests[0].headers['x-api-key'], KEY);
  ({ response, body } = await run(odd, 'openai-completions'));
  assert.equal(response.status, 200);
  assert.deepEqual([body.ok, body.models], [true, ['ok']]);
  for (const [up, protocol] of [[nothing, 'openai-completions'], [wrong, 'openai-completions'], [geminiShape, 'openai-completions'], [geminiShape, 'openai-responses'], [geminiShape, 'anthropic-messages']]) {
    ({ response, body } = await run(up, protocol));
    assert.equal(response.status, 200);
    assert.deepEqual([body.ok, body.status, body.error], [false, 200, '响应里没有型号列表'], `${protocol} 只认 { data: [{ id }] }`);
  }
  ({ body } = await run(geminiShape, 'google-gemini'));
  assert.deepEqual([body.ok, body.models], [true, ['gem']]);
});

test('启动时 direct 流注册失败：已登记的操作也被撤下，启动失败不留残余', async t => {
  const state = tempDir(t), h = createHarness({ state });
  const stream = h.coda.stream;
  h.coda.stream = async (kind, name, fn) => { if (name === 'direct') throw new Error('stream 注册失败'); return stream(kind, name, fn); };
  await assert.rejects(activate(h.coda, { log() {}, refreshMs: 3_600_000 }), /stream 注册失败/);
  t.after(async () => { await deactivate(); h.host.close(); });
  await assert.rejects(h.callSource('x', 'models', {}), /没有登记/);
  await assert.rejects(h.call('status', {}), /没有登记/);
});

test('Anthropic 根地址（无 /v1、带子路径）与已带 /v1：连通测试、直连 GET /models 与 POST /messages 都请求同一套 /v1 路径', async t => {
  const h = await start(t);
  const cases = [['', '/v1'], ['/v1', '/v1'], ['/anthropic', '/anthropic/v1'], ['/anthropic/v1', '/anthropic/v1']];
  for (const [path, prefix] of cases) {
    const { recordId, up } = await h.open(json(200, { data: [{ id: 'claude-x' }] }), { protocol: 'anthropic-messages' }, { path });
    const tested = await h.admin('/sources/test', { method: 'POST', body: { id: 'main' } });
    assert.deepEqual([tested.body.ok, tested.body.models], [true, ['claude-x']], path);
    for (const response of [await h.direct(recordId, '/models', { method: 'GET' }), await h.direct(recordId, '/messages', { body: { model: 'm' } }), await h.direct(recordId, '/messages/count_tokens', { body: { model: 'm' } })]) {
      assert.equal(response.status, 200, path);
      await response.text();
    }
    assert.deepEqual(up.requests.map(({ method, url }) => `${method} ${url}`), [`GET ${prefix}/models`, `GET ${prefix}/models`, `POST ${prefix}/messages`, `POST ${prefix}/messages/count_tokens`], path);
  }
});

test('key 查询参数在全部 6 种协议都被剥离，别的查询参数照转', async t => {
  const h = await start(t);
  const cases = [
    ['openai-completions', '/chat/completions', 'POST', '/chat/completions'],
    ['openai-responses', '/responses', 'POST', '/responses'],
    ['anthropic-messages', '/messages', 'POST', '/v1/messages'],
    ['google-gemini', '/models/gemini-2.5-pro:streamGenerateContent', 'POST', '/models/gemini-2.5-pro:streamGenerateContent'],
    ['decisions', '/decisions', 'POST', '/decisions'],
    ['system-one', '/systemone', 'POST', '/systemone'],
  ];
  for (const [protocol, path, method, expected] of cases) {
    const { recordId, up } = await h.open(json(200, {}), { protocol, id: protocol, name: protocol });
    const response = await h.direct(recordId, `${path}?key=leak&alt=sse`, { method, body: { model: 'm' } });
    assert.equal(response.status, 200, protocol);
    await response.text();
    assert.equal(up.requests[0].url, `${expected}?alt=sse`, protocol);
    const only = await h.direct(recordId, `${path}?key=leak`, { method, body: { model: 'm' } });
    await only.text();
    assert.equal(up.requests[1].url, expected, `${protocol} 只有 key 时不留空查询串`);
  }
});

test('direct 先验路径与方法：非法的在读请求体之前回 400 / 405 并记回执', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, {}));
  let pulls = 0;
  const untouched = () => new ReadableStream({ pull(controller) { pulls++; controller.enqueue(Buffer.from('x')); } }, { highWaterMark: 0 });
  const ask = (path, method = 'POST') => h.host.stream({ kind: SOURCE, id: recordId }, 'direct',
    new Request(`http://localhost${path}?requestId=early-1`, { method, body: untouched(), duplex: 'half', headers: { 'content-type': 'application/json' } }));
  let response = await ask('/nope/x');
  assert.equal(response.status, 400);
  assert.equal((await receiptOf(h, recordId, 'early-1')).status, 400);
  response = await ask('/models');
  assert.equal(response.status, 405);
  assert.equal(pulls, 0, '没有读过请求体');
  assert.equal(up.requests.length, 0);
});

test('direct 请求体超过上限：读到超限立即 413，记失败回执，不发上游；上限内照常转发', async t => {
  const h = await start(t, { maxBodyBytes: 16 });
  const { recordId, up } = await h.open(json(200, { model: 'm' }));
  let sent = 0, cancelled = false;
  const big = new ReadableStream({
    pull(controller) { sent++; controller.enqueue(Buffer.alloc(10, 'x')); if (sent > 50) controller.close(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const response = await streamed(h, recordId, big);
  assert.equal(response.status, 413);
  assert.match((await response.json()).error.message, /请求体超过 16 字节/);
  const receipt = await receiptOf(h, recordId, 'up-1');
  assert.deepEqual([receipt.status, receipt.actualModel], [413, null]);
  assert.match(receipt.error, /超过 16 字节/);
  assert.ok(cancelled && sent < 10, '超限后立即放下读取');
  assert.equal(up.requests.length, 0);
  const ok = await h.direct(recordId, '/chat/completions', { body: { model: 'm' } });
  assert.equal(ok.status, 200);
  assert.equal(up.requests.length, 1);
});

test('Anthropic baseUrl 带 /v1/. 这类规范化后已是 /v1 的写法：探测、连通测试与消息调用都走 /v1/...，不拼出 /v1/v1', async t => {
  const urls = [];
  const fake = async url => { urls.push(String(url)); return new Response(JSON.stringify({ data: [{ id: 'claude-x' }] }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  const h = await start(t, { listing: { fetch: fake } });
  const saved = await h.admin('/sources', { method: 'POST', body: { id: 'dot', name: 'dot', protocol: 'anthropic-messages', baseUrl: 'https://example.test/v1/.', apiKeyAction: 'set', apiKey: KEY } });
  assert.equal(saved.response.status, 200, saved.text);
  assert.deepEqual((await h.admin('/sources/models', { method: 'POST', body: { id: 'dot' } })).body.ids, ['claude-x']);
  assert.equal((await h.admin('/sources/test', { method: 'POST', body: { id: 'dot' } })).body.ok, true);
  await (await h.direct(saved.body.recordId, '/messages', { body: { model: 'm' } })).text();
  assert.deepEqual(urls, ['https://example.test/v1/models?limit=1000', 'https://example.test/v1/models', 'https://example.test/v1/messages']);
});
