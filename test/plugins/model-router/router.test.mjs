// 本地路由器：候选队列、转发、故障分类与流式透传，以本地假上游服务验证；冷却用可注入的时钟。
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { COOLDOWN, Cooldowns, LIMITS, RouterServer, candidates, classify, headerValue, isQuotaExhausted, retryAfterMs, stripHeaders } from '../../../plugins/model-router/lib/router.mjs';
import { FakeTimers, groups, json, leaf, leafId, resetting, snapshot, stalledTransport, upstream, waitFor } from './harness.mjs';

const T0 = 1_000_000;

async function ask(port, path, body, { method = 'POST', headers = {} } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { 'content-type': 'application/json', ...headers },
    body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, json: () => JSON.parse(text) };
}

// `spec` 是 harness.groups 的入参；叶子 1…n 各有一个假上游。
async function setup(t, { spec, leaves = [], limits, timers, transports } = {}) {
  const clock = { t: T0 }, state = { policy: spec && { version: { generation: 1, editor: 'a' }, groups: groups(spec) }, leaves };
  const cooldowns = new Cooldowns(() => clock.t);
  const server = new RouterServer({ getPolicy: () => state.policy, getLeaves: () => state.leaves, cooldowns, now: () => clock.t, limits, ...(timers && { timers }), ...(transports && { transports }) });
  const port = await server.listen();
  t.after(() => server.close());
  return { clock, state, cooldowns, server, port, ask: (...args) => ask(port, ...args) };
}
async function reset(t) {
  const server = await resetting();
  t.after(() => server.close());
  return server;
}
async function serve(t, handler) {
  const server = await upstream(handler);
  t.after(() => server.close());
  return server;
}
const body = { model: 'g', messages: [{ role: 'user', content: 'hi' }] };
const free = members => [{ name: '免费', members }];

test('候选队列：tier 顺序、paidFallback、preferLocal、去重，跳过停用、离线、冷却与接口不符的叶子', () => {
  const clock = { t: T0 }, cooldowns = new Cooldowns(() => clock.t);
  const leaves = [leaf(1, 'u'), leaf(2, 'u', { local: true }), leaf(3, 'u'), leaf(4, 'u', { offline: true }), leaf(5, 'u', { kind: 'openai-responses' }),
    leaf(6, 'u'), leaf(7, 'u'), leaf(9, 'u', { local: true })];
  const spec = (extra = {}, tierExtra = {}) => ({ version: { generation: 1, editor: 'a' }, groups: groups({ g: { paidFallback: false, ...extra, tiers: [
    { name: 'A', ...tierExtra, members: [[1, 'm'], [2, 'm'], [3, 'm', { enabled: false }], [4, 'm'], [5, 'm'], [8, 'm'], [1, 'm'], [1, 'n']] },
    { name: 'P', cost: 'paid', members: [[6, 'm'], [2, 'm']] },
  ] } }) });
  const ids = queue => queue.map(({ leaf: { id }, member: { model } }) => `${Number(id.slice(-12))}${model}`);
  assert.deepEqual(ids(candidates(spec(), 'g', 'openai-completions', leaves, cooldowns)), ['2m', '1m', '1n']);
  assert.deepEqual(ids(candidates(spec({ paidFallback: true }), 'g', 'openai-completions', leaves, cooldowns)), ['2m', '1m', '1n', '6m']);
  assert.deepEqual(ids(candidates(spec({}, { preferLocal: false }), 'g', 'openai-completions', leaves, cooldowns)), ['1m', '2m', '1n']);
  assert.deepEqual(ids(candidates(spec({}, { preferLocal: true }), 'g', 'openai-completions', leaves, cooldowns)), ['2m', '1m', '1n']);
  assert.deepEqual(candidates(spec(), 'g', 'openai-responses', leaves, cooldowns), []);
  assert.deepEqual(candidates(spec(), 'nope', 'openai-completions', leaves, cooldowns), []);
  assert.deepEqual(candidates(null, 'g', 'openai-completions', leaves, cooldowns), []);
  cooldowns.set(`leaf:${leafId(2)}`, 1000, 'x');
  cooldowns.set(`pool:${leafId(1)}:n`, 1000, 'x');
  assert.deepEqual(ids(candidates(spec(), 'g', 'openai-completions', leaves, cooldowns)), ['1m']);
  clock.t += 1000;
  assert.deepEqual(ids(candidates(spec(), 'g', 'openai-completions', leaves, cooldowns)), ['2m', '1m', '1n']);
});

test('逐跳头、Retry-After 与状态码分类的单元规则', () => {
  assert.deepEqual(stripHeaders({ connection: 'keep-alive, X-Foo', 'x-foo': '1', 'keep-alive': 't', te: 'trailers', trailer: 'x', 'transfer-encoding': 'chunked', upgrade: 'h2c',
    'proxy-authorization': 'p', 'proxy-connection': 'k', 'x-keep': '2', 'anthropic-beta': 'b', host: 'h' }, ['host']), { 'x-keep': '2', 'anthropic-beta': 'b' });
  assert.equal(retryAfterMs('7', T0), 7000);
  assert.equal(retryAfterMs('0', T0), COOLDOWN.retryMin);
  assert.equal(retryAfterMs('99999', T0), COOLDOWN.retryMax);
  assert.equal(retryAfterMs(undefined, T0), COOLDOWN.retryDefault);
  assert.equal(retryAfterMs('garbage', T0), COOLDOWN.retryDefault);
  assert.equal(retryAfterMs(new Date(T0 + 20_000).toUTCString(), T0), 20_000);
  assert.equal(retryAfterMs(new Date(T0 - 20_000).toUTCString(), T0), COOLDOWN.retryMin);
  for (const status of [200, 201, 204, 400, 402, 413, 422, 418, 408, 301]) assert.deepEqual(classify(status, {}, T0), { forward: true }, String(status));
  for (const status of [502, 503, 504]) assert.deepEqual(classify(status, {}, T0), { scope: 'leaf', ms: COOLDOWN.fail, kind: 'transient', reason: `HTTP ${status}` }, String(status));
  for (const status of [500, 501, 505, 529]) assert.deepEqual(classify(status, {}, T0), { scope: 'member', ms: COOLDOWN.fail, kind: 'transient', reason: `HTTP ${status}` }, String(status));
  for (const status of [401, 403]) {
    assert.deepEqual(classify(status, {}, T0), { scope: 'pool', ms: COOLDOWN.auth, kind: 'other', reason: `HTTP ${status}` }, String(status));
    assert.deepEqual(classify(status, {}, T0, 'source'), { scope: 'leaf', ms: COOLDOWN.auth, kind: 'other', reason: `HTTP ${status}` }, String(status));
  }
  assert.deepEqual(classify(404, {}, T0), { scope: 'member', ms: COOLDOWN.fail, kind: 'other', reason: 'HTTP 404' });
  assert.deepEqual(classify(429, { 'retry-after': '30' }, T0), { scope: 'pool', ms: 30_000, kind: 'transient', reason: 'HTTP 429' });
  assert.equal(LIMITS.body, 32 * 1024 * 1024);
});

test('转发：Anthropic 叶子地址已以 /v1 结尾（含末尾斜线）不重复拼 /v1，查询串原样保留；不含 /v1 与 OpenAI 照旧', async t => {
  const up = await serve(t, json(200, { ok: true }));
  const r = await setup(t, { spec: {
    a: { api: 'anthropic-messages', tiers: free([[1, 'm']]) }, b: { api: 'anthropic-messages', tiers: free([[2, 'm']]) },
    c: { api: 'anthropic-messages', tiers: free([[3, 'm']]) }, g: { tiers: free([[4, 'm']]) },
  }, leaves: [
    leaf(1, `${up.url}/v1`, { kind: 'anthropic-messages' }), leaf(2, `${up.url}/v1/`, { kind: 'anthropic-messages' }),
    leaf(3, `${up.url}/proxy`, { kind: 'anthropic-messages' }), leaf(4, `${up.url}/v1`),
  ] });
  for (const model of ['a', 'b', 'c']) assert.equal((await r.ask('/anthropic/v1/messages?beta=true', { model, max_tokens: 1 })).status, 200);
  assert.equal((await r.ask('/openai/v1/chat/completions?x=1', { model: 'g' })).status, 200);
  assert.deepEqual(up.requests.map(request => request.url), ['/v1/messages?beta=true', '/v1/messages?beta=true', '/proxy/v1/messages?beta=true', '/v1/chat/completions?x=1']);
});

test('转发：路径拼接、查询串、model 替换、占位认证与逐跳头（OpenAI Chat、Responses、Anthropic）', async t => {
  const up = await serve(t, json(200, { ok: true }));
  const r = await setup(t, { spec: {
    g: { tiers: free([[1, 'real-chat']]) },
    r: { api: 'openai-responses', tiers: free([[2, 'real-resp']]) },
    a: { api: 'anthropic-messages', tiers: free([[3, 'real-claude']]) },
  }, leaves: [
    leaf(1, `${up.url}/v1`), leaf(2, `${up.url}/v1`, { kind: 'openai-responses' }), leaf(3, up.url, { kind: 'anthropic-messages' }),
  ] });
  const send = (path, payload, headers) => new Promise((resolve, reject) => {
    const text = JSON.stringify(payload);
    const req = http.request({ port: r.port, host: '127.0.0.1', path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject); req.end(text);
  });
  const client = { authorization: 'Bearer secret', 'x-api-key': 'secret', connection: 'keep-alive, x-foo', 'x-foo': 'drop', te: 'trailers',
    'proxy-authorization': 'p', 'x-custom': 'keep', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'tools-1' };
  assert.equal(await send('/openai/v1/chat/completions?x=1&y=%20z', { model: 'g', stream: true, messages: [] }, client), 200);
  assert.equal(await send('/responses/v1/responses', { model: 'r', input: 'hi' }, client), 200);
  assert.equal(await send('/anthropic/v1/messages?beta=true', { model: 'a', max_tokens: 5 }, client), 200);
  const [chat, resp, claude] = up.requests;
  assert.equal(chat.url, '/v1/chat/completions?x=1&y=%20z');
  assert.deepEqual(JSON.parse(chat.body), { model: 'real-chat', stream: true, messages: [] });
  assert.equal(chat.headers.authorization, 'Bearer coda');
  assert.equal(chat.headers['x-api-key'], undefined);
  assert.equal(chat.headers['x-foo'], undefined);
  assert.equal(chat.headers.te, undefined);
  assert.equal(chat.headers['proxy-authorization'], undefined);
  assert.equal(chat.headers['x-custom'], 'keep');
  assert.equal(chat.headers['content-length'], String(Buffer.byteLength(chat.body)));
  assert.equal(chat.headers.host, `127.0.0.1:${up.port}`);
  assert.equal(resp.url, '/v1/responses');
  assert.deepEqual(JSON.parse(resp.body), { model: 'real-resp', input: 'hi' });
  assert.equal(resp.headers.authorization, 'Bearer coda');
  assert.equal(claude.url, '/v1/messages?beta=true');
  assert.deepEqual(JSON.parse(claude.body), { model: 'real-claude', max_tokens: 5 });
  assert.equal(claude.headers['x-api-key'], 'coda');
  assert.equal(claude.headers.authorization, undefined);
  assert.equal(claude.headers['anthropic-version'], '2023-06-01');
  assert.equal(claude.headers['anthropic-beta'], 'tools-1');
  assert.equal(claude.headers['x-foo'], undefined);
});

for (const status of [500, 502, 503, 504]) {
  test(`${status}：${status === 500 ? '只冷却这一叶子的这个型号' : '冷却整个叶子'} 15 秒并换下一个，冷却过后再试`, async t => {
    const bad = await serve(t, json(status, { error: 'down' })), good = await serve(t, json(200, { from: 'good' })), sibling = await serve(t, json(200, { from: 'sibling' }));
    const r = await setup(t, { spec: { g: { tiers: free([[1, 'm1'], [3, 'm3'], [2, 'm2']]) } },
      leaves: [leaf(1, `${bad.url}/v1`), leaf(2, `${good.url}/v1`), { ...leaf(3, `${sibling.url}/v1`), owner: 'owner-1' }] });
    const first = await r.ask('/openai/v1/chat/completions', body);
    assert.equal(first.status, 200);
    assert.deepEqual(first.json(), { from: 'sibling' });   // 同机的叶子 3 不受波及，紧接着被用上
    assert.deepEqual(r.cooldowns.entries().map(({ scope, key, until }) => [scope, key, until]), status === 500 ? [['pool', `${leafId(1)}:m1`, T0 + COOLDOWN.fail]] : [['leaf', leafId(1), T0 + COOLDOWN.fail]]);
    await r.ask('/openai/v1/chat/completions', body);
    assert.equal(bad.requests.length, 1);
    r.clock.t += COOLDOWN.fail;
    await r.ask('/openai/v1/chat/completions', body);
    assert.equal(bad.requests.length, 2);
  });
}

test('连接失败（连接被掐掉）：冷却叶子并换下一个', async t => {
  const good = await serve(t, json(200, { from: 'good' })), dead = await reset(t);
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, `${dead.url}/v1`), leaf(2, `${good.url}/v1`)] });
  assert.deepEqual((await r.ask('/openai/v1/chat/completions', body)).json(), { from: 'good' });
  assert.deepEqual(r.cooldowns.entries().map(({ key }) => key), [leafId(1)]);
  assert.equal(r.server.recent()[0].switched, true);
});

test('等响应头超时：从发出请求起独立计时，超时销毁请求并切下一个（健康的叶子不受期限约束）', async t => {
  const hung = await serve(t, () => {}), good = await serve(t, json(200, { from: 'good' }));
  const timers = new FakeTimers();
  const limits = { connectMs: 111, headersMs: 222, failureBodyMs: 333 };
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, `${hung.url}/v1`), leaf(2, `${good.url}/v1`)], limits, timers });
  const answer = r.ask('/openai/v1/chat/completions', body);
  await waitFor(() => hung.requests.length === 1, '请求到了挂住的上游');
  assert.equal(timers.live(222).length, 1);   // 请求体早已写完，期限不靠写完的回调才开始
  timers.fire(222);
  assert.deepEqual((await answer).json(), { from: 'good' });
  assert.deepEqual(r.cooldowns.entries().map(({ key }) => key), [leafId(1)]);
  assert.equal(timers.live(222).length, 0);   // 成功的叶子没有留下定时器
});

test('连接期限覆盖 TLS 握手：TCP 连上了、握手没完成也算超时；握手完成才换成等响应头的期限', async t => {
  const good = await serve(t, json(200, { from: 'good' }));
  const timers = new FakeTimers(), stalled = stalledTransport();
  const limits = { connectMs: 111, headersMs: 222 };
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, 'https://stalled.invalid/v1'), leaf(2, `${good.url}/v1`)],
    limits, timers, transports: { 'http:': http, 'https:': stalled } });
  const answer = r.ask('/openai/v1/chat/completions', body);
  await waitFor(() => stalled.made.length === 1 && timers.live(111).length === 1, '连接定时器');
  stalled.made[0].socket.emit('connect');   // TCP 已连上，握手还没完成
  assert.equal(timers.live(111).length, 1);
  timers.fire(111);
  assert.deepEqual((await answer).json(), { from: 'good' });
  assert.deepEqual(r.cooldowns.entries().map(({ key }) => key), [leafId(1)]);
  assert.equal(stalled.made[0].request.destroyed, true);
  // 握手完成：连接定时器撤掉，只剩等响应头的期限，它到点同样切走
  r.cooldowns.map.clear();
  const again = r.ask('/openai/v1/chat/completions', body);
  await waitFor(() => stalled.made.length === 2 && timers.live(111).length === 1, '第二次的连接定时器');
  stalled.made[1].socket.emit('secureConnect');
  assert.equal(timers.live(111).length, 0);
  assert.equal(timers.live(222).length, 1);
  timers.fire(222);
  assert.deepEqual((await again).json(), { from: 'good' });
});

test('诊断头编码：孤立的代理码元不会抛出', () => {
  assert.equal(headerValue('real/model'), 'real/model');
  assert.equal(headerValue('免费'), '%E5%85%8D%E8%B4%B9');
  assert.doesNotThrow(() => headerValue('bad\ud800name'));
  assert.equal(headerValue('bad\ud800name'), 'bad%EF%BF%BDname');
});

for (const [header, expected] of [['7', 7000], ['1', 5000], ['9999', 300_000], [undefined, 60_000], ['date', 20_000]]) {
  test(`429：Retry-After ${header} 冷却额度池 ${expected} 毫秒，不冷却叶子`, async t => {
    const limited = await serve(t, (req, res) => {
      const value = header === 'date' ? new Date(T0 + 20_000).toUTCString() : header;
      json(429, { error: 'slow down' }, value ? { 'retry-after': value } : {})(req, res);
    });
    const good = await serve(t, json(200, { from: 'good' }));
    const r = await setup(t, { spec: { g: { tiers: free([[1, 'm1'], [2, 'm2']]) } }, leaves: [leaf(1, `${limited.url}/v1`), leaf(2, `${good.url}/v1`)] });
    assert.equal((await r.ask('/openai/v1/chat/completions', body)).status, 200);
    assert.deepEqual(r.cooldowns.entries().map(({ scope, key, until }) => [scope, key, until]), [['pool', `${leafId(1)}:m1`, T0 + expected]]);
  });
}

test('429 冷却的是额度池：同池的别的成员也跳过，不同池的叶子照用', async t => {
  const limited = await serve(t, json(429, {}, { 'retry-after': '30' })), samePool = await serve(t, json(200, { from: 'same-pool' })), other = await serve(t, json(200, { from: 'other' }));
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm1', { pool: 'P' }], [2, 'm2', { pool: 'P' }], [3, 'm3']]) } },
    leaves: [leaf(1, `${limited.url}/v1`), leaf(2, `${samePool.url}/v1`), leaf(3, `${other.url}/v1`)] });
  assert.deepEqual((await r.ask('/openai/v1/chat/completions', body)).json(), { from: 'other' });
  assert.equal(samePool.requests.length, 0);
  assert.deepEqual(r.cooldowns.entries().map(({ key }) => key), ['P']);
  await r.ask('/openai/v1/chat/completions', body);
  assert.equal(limited.requests.length, 1);
});

for (const status of [401, 403]) {
  test(`${status}：物理叶子只冷却这个型号的池 5 分钟并换下一个`, async t => {
    const denied = await serve(t, json(status, { error: 'no' })), good = await serve(t, json(200, { from: 'good' }));
    const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, `${denied.url}/v1`), leaf(2, `${good.url}/v1`)] });
    assert.equal((await r.ask('/openai/v1/chat/completions', body)).status, 200);
    assert.deepEqual(r.cooldowns.entries().map(({ scope, key, until }) => [scope, key, until]), [['pool', `${leafId(1)}:m`, T0 + COOLDOWN.auth]]);
  });
}

const notFound = (message, extra = {}) => json(404, { error: { code: 'not_found', message }, ...extra });
const chat = '/openai/v1/chat/completions';

for (const message of ['找不到资源 openai-completions/00000000-0000-4000-8000-000000000001', '这台没有资源']) {
  test(`叶子经资源入口返回 404（${message.slice(0, 6)}）：换下一个可用叶子，备选收到自己的物理型号`, async t => {
    const gone = await serve(t, notFound(message)), good = await serve(t, json(200, { from: 'good' }));
    const r = await setup(t, { spec: { g: { tiers: free([[1, 'm1'], [2, 'm2']]) } },
      leaves: [leaf(1, `${gone.url}/resources/openai-completions/${leafId(1)}/v1`), leaf(2, `${good.url}/v1`)] });
    const answer = await r.ask(chat, body);
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json(), { from: 'good' });
    assert.equal(answer.headers.get('x-coda-router-leaf'), leafId(2));
    assert.equal(answer.headers.get('x-coda-router-model'), 'm2');
    assert.equal(JSON.parse(gone.requests[0].body).model, 'm1');
    assert.equal(JSON.parse(good.requests[0].body).model, 'm2');
    assert.equal(r.server.recent()[0].switched, true);
  });
}

test('404：按叶子+型号冷却 15 秒，期内跳过故障型号，到期重新命中，同机不同 ID 的备选不受影响', async t => {
  const gone = await serve(t, notFound('这台没有资源')), good = await serve(t, json(200, { from: 'good' })), sibling = await serve(t, json(200, { from: 'sibling' }));
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm1'], [3, 'm3'], [2, 'm2']]) } },
    leaves: [leaf(1, `${gone.url}/v1`), leaf(2, `${good.url}/v1`), { ...leaf(3, `${sibling.url}/v1`), owner: 'owner-1' }] });
  assert.deepEqual((await r.ask(chat, body)).json(), { from: 'sibling' });
  assert.deepEqual(r.cooldowns.entries().map(({ scope, key, reason, until }) => ({ scope, key, reason, until })), [{ scope: 'pool', key: `${leafId(1)}:m1`, reason: 'HTTP 404', until: T0 + 15_000 }]);
  await r.ask(chat, body);
  assert.equal(gone.requests.length, 1);
  r.clock.t += 15_000;
  await r.ask(chat, body);
  assert.equal(gone.requests.length, 2);
});

test('404：全部候选都 404 时回最后一个可保留的 404（状态、体、头与诊断叶子），随后全在冷却回 503', async t => {
  const reply = (body, header) => (req, res) => { res.writeHead(404, { 'content-type': 'application/json', 'x-from': header, connection: 'close' }); res.end(body); };
  const one = await serve(t, reply('{"who":"one"}', 'one')), two = await serve(t, reply('{"who":"two"}', 'two'));
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, `${one.url}/v1`), leaf(2, `${two.url}/v1`)] });
  const last = await r.ask(chat, body);
  assert.equal(last.status, 404);
  assert.equal(last.text, '{"who":"two"}');
  assert.equal(last.headers.get('x-from'), 'two');
  assert.equal(last.headers.get('x-coda-router-leaf'), leafId(2));
  assert.deepEqual([one.requests.length, two.requests.length], [1, 1]);
  const none = await r.ask(chat, body);
  assert.equal(none.status, 503);
  assert.match(none.json().error.message, /没有可用的叶子/);
  assert.deepEqual([one.requests.length, two.requests.length], [1, 1]);
});

test('404：上游供应商的 model_not_found 同样冷却叶子+型号并切备选；付费备选仍受 paidFallback 约束', async t => {
  const missing = await serve(t, json(404, { error: { code: 'model_not_found', message: 'no such model' } })), paid = await serve(t, json(200, { from: 'paid' }));
  const spec = paidFallback => ({ g: { paidFallback, tiers: [{ name: '免费', members: [[1, 'm']] }, { name: '付费', cost: 'paid', members: [[2, 'p']] }] } });
  const leaves = [leaf(1, `${missing.url}/v1`), leaf(2, `${paid.url}/v1`)];
  const off = await setup(t, { spec: spec(false), leaves });
  assert.equal((await off.ask(chat, body)).status, 404);
  assert.equal(paid.requests.length, 0);
  assert.deepEqual(off.cooldowns.entries().map(({ key, reason }) => [key, reason]), [[`${leafId(1)}:m`, 'HTTP 404']]);
  const on = await setup(t, { spec: spec(true), leaves });
  assert.deepEqual((await on.ask(chat, body)).json(), { from: 'paid' });
});

for (const status of [400, 413, 422, 418]) {
  test(`${status}：不重试、不进付费兜底，原样返回上游的状态、头与体`, async t => {
    const refusing = await serve(t, (req, res) => { res.writeHead(status, { 'content-type': 'application/json', 'x-upstream': 'yes', connection: 'close' }); res.end(`{"error":"bad ${status}"}`); });
    const next = await serve(t, json(200, {})), paid = await serve(t, json(200, {}));
    const r = await setup(t, { spec: { g: { paidFallback: true, tiers: [
      { name: '免费', members: [[1, 'm'], [2, 'm']] }, { name: '付费', cost: 'paid', members: [[3, 'm']] }] } },
    leaves: [leaf(1, `${refusing.url}/v1`), leaf(2, `${next.url}/v1`), leaf(3, `${paid.url}/v1`)] });
    const answer = await r.ask('/openai/v1/chat/completions', body);
    assert.equal(answer.status, status);
    assert.equal(answer.text, `{"error":"bad ${status}"}`);
    assert.equal(answer.headers.get('x-upstream'), 'yes');
    assert.equal(answer.headers.get('x-coda-router-leaf'), leafId(1));
    assert.equal(next.requests.length + paid.requests.length, 0);
    assert.equal(r.cooldowns.size, 0);
  });
}

test('付费 tier 只在 paidFallback 时用：免费的都失败后才进', async t => {
  const failing = await serve(t, json(500, {})), paid = await serve(t, json(200, { from: 'paid' }));
  const spec = paidFallback => ({ g: { paidFallback, tiers: [{ name: '免费', members: [[1, 'm']] }, { name: '付费', cost: 'paid', members: [[2, 'p']] }] } });
  const leaves = [leaf(1, `${failing.url}/v1`), leaf(2, `${paid.url}/v1`)];
  const off = await setup(t, { spec: spec(false), leaves });
  assert.equal((await off.ask('/openai/v1/chat/completions', body)).status, 500);
  assert.equal(paid.requests.length, 0);
  const on = await setup(t, { spec: spec(true), leaves });
  const answer = await on.ask('/openai/v1/chat/completions', body);
  assert.deepEqual(answer.json(), { from: 'paid' });
  assert.equal(answer.headers.get('x-coda-router-tier'), encodeURIComponent('付费'));
  assert.deepEqual(on.server.recent()[0], { at: T0, group: 'g', api: 'openai-completions', leafId: leafId(2), model: 'p', tier: '付费', cost: 'paid', status: 200, ms: 0, switched: true });
});

test('全部失败：回最后一个留下的上游失败响应，没有就是 503（按各 api 的错误格式）', async t => {
  const one = await serve(t, json(500, { who: 'one' })), two = await serve(t, json(502, { who: 'two' })), dead = await reset(t);
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) }, h: { tiers: free([[1, 'm'], [3, 'm']]) },
    a: { api: 'anthropic-messages', tiers: free([[4, 'm']]) } },
  leaves: [leaf(1, `${one.url}/v1`), leaf(2, `${two.url}/v1`), leaf(3, `${dead.url}/v1`), leaf(4, dead.url, { kind: 'anthropic-messages' })] });
  const last = await r.ask('/openai/v1/chat/completions', body);
  assert.equal(last.status, 502);
  assert.deepEqual(last.json(), { who: 'two' });
  assert.equal(last.headers.get('x-coda-router-leaf'), leafId(2));
  r.cooldowns.map.clear();
  const kept = await r.ask('/openai/v1/chat/completions', { ...body, model: 'h' });   // 最后一次是连接失败：回更早留下的 500
  assert.equal(kept.status, 500);
  assert.deepEqual(kept.json(), { who: 'one' });
  const none = await r.ask('/openai/v1/chat/completions', { ...body, model: 'h' });   // 叶子 1 与 3 都在冷却中
  assert.equal(none.status, 503);
  assert.match(none.json().error.message, /没有可用的叶子/);
  const claude = await r.ask('/anthropic/v1/messages', { model: 'a', max_tokens: 1 });
  assert.equal(claude.status, 503);
  assert.equal(claude.json().type, 'error');
  assert.match(claude.json().error.message, /没有可用的叶子/);
  assert.equal(r.server.recent().at(-1).leafId, null);
});

test('单请求最多尝试次数与总时限：超过就不再发起新尝试', async t => {
  const ups = await Promise.all([1, 2, 3].map(() => serve(t, json(500, {}))));
  const leaves = ups.map((up, i) => leaf(i + 1, `${up.url}/v1`));
  const capped = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm'], [3, 'm']]) } }, leaves, limits: { attempts: 2 } });
  assert.equal((await capped.ask('/openai/v1/chat/completions', body)).status, 500);
  assert.deepEqual(ups.map(up => up.requests.length), [1, 1, 0]);
  const slow = await serve(t, (req, res) => { slow.clock.t += 1000; json(500, {})(req, res); });
  const timed = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, `${slow.url}/v1`), leaf(2, `${ups[1].url}/v1`)], limits: { totalMs: 500 } });
  slow.clock = timed.clock;
  ups[1].requests.length = 0;
  assert.equal((await timed.ask('/openai/v1/chat/completions', body)).status, 500);
  assert.equal(ups[1].requests.length, 0);
});

test('2xx 流式透传：边到边转，带诊断头（中文 tier 名编码）', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const up = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: 1\n\n');
    gate.then(() => res.end('data: 2\n\n'));
  });
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'real/model']]) } }, leaves: [leaf(1, `${up.url}/v1`)] });
  const response = await fetch(`http://127.0.0.1:${r.port}/openai/v1/chat/completions`, { method: 'POST', body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(response.headers.get('x-coda-router-leaf'), leafId(1));
  assert.equal(response.headers.get('x-coda-router-model'), 'real/model');
  assert.equal(response.headers.get('x-coda-router-tier'), '%E5%85%8D%E8%B4%B9');
  const reader = response.body.getReader(), decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), 'data: 1\n\n');   // 上游还没结束，第一块已经到了
  release();
  let rest = '';
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += decoder.decode(chunk.value);
  assert.equal(rest, 'data: 2\n\n');
});

test('客户端中途断开：立即销毁上游请求', async t => {
  let closed = false;
  const up = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: 1\n\n');
    res.on('close', () => { closed = true; });
  });
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm']]) } }, leaves: [leaf(1, `${up.url}/v1`)] });
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${r.port}/openai/v1/chat/completions`, { method: 'POST', body: JSON.stringify(body), signal: controller.signal });
  await response.body.getReader().read();
  controller.abort();
  await waitFor(() => closed, '上游连接被销毁');
});

test('流中途出错：断开客户端，不重试也不拼接别的叶子的输出', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const broken = await serve(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); gate.then(() => req.socket.destroy()); });
  const next = await serve(t, json(200, { from: 'next' }));
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, `${broken.url}/v1`), leaf(2, `${next.url}/v1`)] });
  const response = await fetch(`http://127.0.0.1:${r.port}/openai/v1/chat/completions`, { method: 'POST', body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: 1\n\n');   // 客户端确认收到首块后才让上游断
  release();
  await assert.rejects(async () => { for (;;) if ((await reader.read()).done) return; });
  assert.equal(next.requests.length, 0);
});

test('请求体检查：previous_response_id、未知组、坏 JSON、32 MiB 上限', async t => {
  const up = await serve(t, json(200, {}));
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm']]) }, r: { api: 'openai-responses', tiers: free([[2, 'm']]) }, a: { api: 'anthropic-messages', tiers: free([[3, 'm']]) } },
    leaves: [leaf(1, `${up.url}/v1`), leaf(2, `${up.url}/v1`, { kind: 'openai-responses' }), leaf(3, up.url, { kind: 'anthropic-messages' })], limits: { body: 1024 } });
  const previous = await r.ask('/responses/v1/responses', { model: 'r', input: 'x', previous_response_id: 'resp_1' });
  assert.equal(previous.status, 400);
  assert.match(previous.json().error.message, /previous_response_id/);
  assert.equal((await r.ask('/responses/v1/responses', { model: 'r', input: 'x', previous_response_id: null })).status, 200);
  const unknown = await r.ask('/openai/v1/chat/completions', { ...body, model: 'nope' });
  assert.equal(unknown.status, 404);
  assert.equal(typeof unknown.json().error.message, 'string');
  for (const name of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__', 'prototype']) assert.equal((await r.ask('/openai/v1/chat/completions', { ...body, model: name })).status, 404, name);
  assert.equal((await r.ask('/openai/v1/chat/completions', { ...body, model: 'r' })).status, 404);   // 组没配这个接口
  assert.equal((await r.ask('/openai/v1/chat/completions', { messages: [] })).status, 404);
  const claude = await r.ask('/anthropic/v1/messages', { model: 'nope' });
  assert.equal(claude.status, 404);
  assert.equal(claude.json().error.type, 'not_found_error');
  assert.equal((await r.ask('/openai/v1/chat/completions', '{nope')).status, 400);
  assert.equal((await r.ask('/openai/v1/chat/completions', '[1]')).status, 400);
  const before = up.requests.length;
  const declared = await r.ask('/openai/v1/chat/completions', JSON.stringify({ ...body, pad: 'x'.repeat(2000) }));
  assert.equal(declared.status, 413);
  const chunked = await new Promise((resolve, reject) => {
    const req = http.request({ port: r.port, host: '127.0.0.1', path: '/openai/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.write('{"model":"g","pad":"'); req.write('x'.repeat(600)); req.end('x'.repeat(600) + '"}');
  });
  assert.equal(chunked, 413);
  assert.equal(up.requests.length, before);
});

test('/models：该接口下全部组名（叶子离线也留着），同时合 OpenAI 与 Anthropic 的列表口径', async t => {
  const r = await setup(t, { spec: {
    beta: { tiers: free([[1, 'm']]) }, alpha: { tiers: free([[2, 'm']]) },
    claude: { api: 'anthropic-messages', tiers: free([[3, 'm']]) },
  }, leaves: [leaf(2, 'http://127.0.0.1:1/v1', { offline: true })] });
  for (const path of ['/openai/v1/models', '/openai/v1/models?limit=1000']) {
    const answer = await r.ask(path, undefined, { method: 'GET' });
    assert.equal(answer.status, 200);
    const list = answer.json();
    assert.deepEqual(list.data.map(({ id }) => id), ['alpha', 'beta']);
    assert.deepEqual(list.data[0], { id: 'alpha', object: 'model', type: 'model', display_name: 'alpha', created: T0 / 1000, created_at: new Date(T0).toISOString(), owned_by: 'model-router' });
    assert.equal(list.object, 'list');
    assert.equal(list.has_more, false);
    assert.equal(list.first_id, 'alpha');
    assert.equal(list.last_id, 'beta');
  }
  for (const path of ['/anthropic/v1/models', '/anthropic/models?limit=1000']) assert.deepEqual((await r.ask(path, undefined, { method: 'GET' })).json().data.map(({ id }) => id), ['claude']);
  const none = (await r.ask('/responses/v1/models', undefined, { method: 'GET' })).json();
  assert.deepEqual(none, { object: 'list', data: [], has_more: false, first_id: null, last_id: null });
  assert.equal((await r.ask('/openai/v1/models', {})).status, 405);
  assert.equal((await r.ask('/openai/v1/chat/completions', undefined, { method: 'GET' })).status, 405);
  for (const path of ['/openai/v1/embeddings', '/openai/v1/models/alpha', '/anthropic/v1/chat/completions', '/other', '/openai']) {
    const answer = await r.ask(path, {});
    assert.equal(answer.status, 404, path);
    assert.ok(answer.json().error ?? answer.json().type);
  }
  r.state.policy = null;
  assert.deepEqual((await r.ask('/openai/v1/models', undefined, { method: 'GET' })).json().data, []);
  assert.equal((await r.ask('/openai/v1/chat/completions', body)).status, 404);
});

test('请求冻结当时的策略快照：尝试途中策略换了，这一次仍按原队列', async t => {
  const first = await serve(t, (req, res) => { r.state.policy = snapshot(2, 'a', { g: { tiers: free([[3, 'm']]) } }); json(500, {})(req, res); });
  const second = await serve(t, json(200, { from: 'second' })), third = await serve(t, json(200, { from: 'third' }));
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, `${first.url}/v1`), leaf(2, `${second.url}/v1`), leaf(3, `${third.url}/v1`)] });
  assert.deepEqual((await r.ask('/openai/v1/chat/completions', body)).json(), { from: 'second' });
  assert.deepEqual((await r.ask('/openai/v1/chat/completions', body)).json(), { from: 'third' });
});

test('路由记录是内存环形缓冲：只留最近若干条，不含正文与认证头', async t => {
  const up = await serve(t, json(200, { secret: 'reply-body' }));
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm']]) } }, leaves: [leaf(1, `${up.url}/v1`)], limits: { recent: 3 } });
  for (let i = 0; i < 5; i++) await r.ask('/openai/v1/chat/completions', { ...body, messages: [{ role: 'user', content: 'private prompt' }] }, { headers: { authorization: 'Bearer top-secret' } });
  const recent = r.server.recent();
  assert.equal(recent.length, 3);
  assert.deepEqual(Object.keys(recent[0]).sort(), ['api', 'at', 'cost', 'group', 'leafId', 'model', 'ms', 'status', 'switched', 'tier']);
  assert.doesNotMatch(JSON.stringify(recent), /private prompt|top-secret|reply-body/);
});

const quotaBody = { error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } };

test('配额耗尽判定：JSON 的 error.code / code / error.type（大小写不敏感）与各家文案，普通限流不算', () => {
  for (const code of ['insufficient_quota', 'QUOTA_EXCEEDED', 'billing_hard_limit_reached', 'Account_Deactivated']) {
    assert.equal(isQuotaExhausted(JSON.stringify({ error: { code } })), true, code);
    assert.equal(isQuotaExhausted(Buffer.from(JSON.stringify({ code }))), true, code);
    assert.equal(isQuotaExhausted(JSON.stringify({ error: { type: code } })), true, code);
  }
  for (const text of ['This key is out of its allowance', 'Usage limit reached for plan', 'Credits Exhausted', 'quota exceeded', '{"msg":"insufficient_quota"}', '额度已用尽', '您的余额不足'])
    assert.equal(isQuotaExhausted(Buffer.from(text)), true, text);
  for (const body of [null, undefined, '', '{}', '{"error":{"code":"rate_limit_exceeded","message":"slow down"}}', 'Too Many Requests', '{"error":{"code":429}}', '[1,2]'])
    assert.equal(isQuotaExhausted(body), false, String(body));
});

test('429 分类：普通限流 5–300 秒（缺省 60 秒），配额耗尽 5 分钟–6 小时（缺省 15 分钟），按 Retry-After 钳制', () => {
  const ordinary = classify(429, {}, T0, 'service', Buffer.from('{}'));
  assert.deepEqual(ordinary, { scope: 'pool', ms: COOLDOWN.retryDefault, kind: 'transient', reason: 'HTTP 429' });
  const quota = (headers, origin = 'service') => classify(429, headers, T0, origin, Buffer.from(JSON.stringify(quotaBody)));
  assert.deepEqual(quota({}), { scope: 'pool', ms: COOLDOWN.quotaDefault, kind: 'quota', reason: 'HTTP 429 (quota)' });
  assert.equal(COOLDOWN.quotaDefault, 15 * 60_000);
  assert.equal(quota({ 'retry-after': '3600' }).ms, 3_600_000);
  assert.equal(quota({ 'retry-after': '10' }).ms, COOLDOWN.quotaMin);
  assert.equal(quota({ 'retry-after': '99999999' }).ms, COOLDOWN.quotaMax);
  assert.equal(quota({ 'retry-after': 'garbage' }).ms, COOLDOWN.quotaDefault);
  assert.equal(quota({ 'retry-after': new Date(T0 + 30 * 60_000).toUTCString() }).ms, 30 * 60_000);
  assert.equal(quota({}, 'source').scope, 'pool');
  assert.equal(classify(429, { 'retry-after': '30' }, T0, 'service', Buffer.from(JSON.stringify(quotaBody))).ms, COOLDOWN.quotaMin);
});

test('429：普通限流冷却 Retry-After，配额耗尽冷却更久并标注 (quota)', async t => {
  const ordinary = await serve(t, json(429, { error: { code: 'rate_limit_exceeded' } }, { 'retry-after': '30' })), quota = await serve(t, json(429, quotaBody)), good = await serve(t, json(200, { from: 'good' }));
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm'], [3, 'm']]) } }, leaves: [leaf(1, `${ordinary.url}/v1`), leaf(2, `${quota.url}/v1`), leaf(3, `${good.url}/v1`)] });
  assert.deepEqual((await r.ask(chat, body)).json(), { from: 'good' });
  assert.deepEqual(r.cooldowns.entries().map(({ scope, key, until, reason }) => [scope, key, until, reason]), [
    ['pool', `${leafId(1)}:m`, T0 + 30_000, 'HTTP 429'], ['pool', `${leafId(2)}:m`, T0 + COOLDOWN.quotaDefault, 'HTTP 429 (quota)']]);
});

// 一台聚合叶子（如 Magpie）上有 m1、m2 两个型号：按请求里的型号返回 status，其余 200。
const aggregate = (status, bad = 'm1') => (req, res, { body: raw }) => {
  const model = JSON.parse(raw).model;
  json(model === bad ? status : 200, model === bad ? { error: 'x' } : { model })(req, res);
};

for (const status of [401, 403, 404, 500]) {
  test(`${status}：聚合叶子只冷却出事的这个型号，同一叶子上的别的型号继续可用`, async t => {
    const up = await serve(t, aggregate(status));
    const r = await setup(t, { spec: { g: { tiers: free([[1, 'm1'], [1, 'm2']]) } }, leaves: [leaf(1, `${up.url}/v1`)] });
    assert.deepEqual((await r.ask(chat, body)).json(), { model: 'm2' });
    assert.deepEqual(r.cooldowns.entries().map(({ scope, key }) => [scope, key]), [['pool', `${leafId(1)}:m1`]]);
    assert.deepEqual((await r.ask(chat, body)).json(), { model: 'm2' });
    assert.deepEqual(up.requests.map(({ body: raw }) => JSON.parse(raw).model), ['m1', 'm2', 'm2']);
  });
}

for (const status of [502, 503, 504]) {
  test(`${status}：冷却整个叶子，同叶子的别的型号也跳过`, async t => {
    const up = await serve(t, aggregate(status)), good = await serve(t, json(200, { from: 'good' }));
    const r = await setup(t, { spec: { g: { tiers: free([[1, 'm1'], [1, 'm2'], [2, 'm']]) } }, leaves: [leaf(1, `${up.url}/v1`), leaf(2, `${good.url}/v1`)] });
    assert.deepEqual((await r.ask(chat, body)).json(), { from: 'good' });
    assert.deepEqual(r.cooldowns.entries().map(({ scope, key }) => [scope, key]), [['leaf', leafId(1)]]);
    assert.equal(up.requests.length, 1);
  });
}

test('429：配额耗尽冷却整个额度池，同池别的型号跳过，不同池照用', async t => {
  const up = await serve(t, (req, res, { body: raw }) => (JSON.parse(raw).model === 'm1' ? json(429, quotaBody) : json(200, { model: JSON.parse(raw).model }))(req, res));
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm1', { pool: 'P' }], [1, 'm2', { pool: 'P' }], [1, 'm3']]) } }, leaves: [leaf(1, `${up.url}/v1`)] });
  assert.deepEqual((await r.ask(chat, body)).json(), { model: 'm3' });
  assert.deepEqual(up.requests.map(({ body: raw }) => JSON.parse(raw).model), ['m1', 'm3']);
  assert.deepEqual(r.cooldowns.entries().map(({ scope, key, reason }) => [scope, key, reason]), [['pool', 'P', 'HTTP 429 (quota)']]);
});

test('候选队列：叶子、额度池与「叶子+型号」三种冷却都跳过，非配额冷却的跳过会记到 skipped', () => {
  const clock = { t: T0 }, cooldowns = new Cooldowns(() => clock.t), leaves = [leaf(1, 'u'), leaf(2, 'u')];
  const spec = { version: { generation: 1, editor: 'a' }, groups: groups({ g: { tiers: free([[1, 'a', { pool: 'P' }], [1, 'b', { pool: 'P' }], [2, 'c']]) } }) };
  const ids = skipped => candidates(spec, 'g', 'openai-completions', leaves, cooldowns, skipped).map(({ member: { model } }) => model);
  cooldowns.set(`pool:${leafId(1)}:a`, 1000, 'x', 'transient');
  const skipped = {};
  assert.deepEqual(ids(skipped), ['b', 'c']);
  assert.equal(skipped.transient, true);
  cooldowns.clear();
  cooldowns.set('pool:P', 1000, 'x', 'quota');
  const quotaOnly = {};
  assert.deepEqual(ids(quotaOnly), ['c']);
  assert.equal(quotaOnly.transient, undefined);
});

test('已提交流的上游中途断开：记一次 15 秒短冷却，下次请求避开它；客户端主动断开不冷却', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const broken = await serve(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); gate.then(() => req.socket.destroy()); });
  const next = await serve(t, json(200, { from: 'next' }));
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, `${broken.url}/v1`), leaf(2, `${next.url}/v1`)] });
  const response = await fetch(`http://127.0.0.1:${r.port}${chat}`, { method: 'POST', body: JSON.stringify(body) });
  const reader = response.body.getReader();
  await reader.read();
  release();
  await assert.rejects(async () => { for (;;) if ((await reader.read()).done) return; });
  await waitFor(() => r.cooldowns.size === 1, '断流冷却');
  assert.deepEqual(r.cooldowns.entries().map(({ scope, key, until, reason }) => [scope, key, until, reason]), [['leaf', leafId(1), T0 + COOLDOWN.fail, '上游流中断']]);
  assert.deepEqual((await r.ask(chat, body)).json(), { from: 'next' });
  assert.equal(broken.requests.length, 1);

  // 客户端主动取消：上游没有错，不冷却。
  let closed = false;
  const alive = await serve(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); res.on('close', () => { closed = true; }); });
  const c = await setup(t, { spec: { g: { tiers: free([[1, 'm']]) } }, leaves: [leaf(1, `${alive.url}/v1`)] });
  const controller = new AbortController();
  const stream = await fetch(`http://127.0.0.1:${c.port}${chat}`, { method: 'POST', body: JSON.stringify(body), signal: controller.signal });
  await stream.body.getReader().read();
  controller.abort();
  await waitFor(() => closed, '上游连接被销毁');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(c.cooldowns.size, 0);
});

const failing = async (t, status, payload) => serve(t, json(status, payload));

test('全部失败：尾部的配额耗尽不掩盖前面的 5xx 或普通限流，回其中最后一条', async t => {
  const five = await failing(t, 500, { who: 'five' }), limited = await failing(t, 429, { who: 'limited' }), quota = await failing(t, 429, quotaBody);
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm'], [3, 'm']]) } },
    leaves: [leaf(1, `${five.url}/v1`), leaf(2, `${limited.url}/v1`), leaf(3, `${quota.url}/v1`)] });
  const answer = await r.ask(chat, body);
  assert.equal(answer.status, 429);
  assert.deepEqual(answer.json(), { who: 'limited' });
  assert.equal(answer.headers.get('x-coda-router-leaf'), leafId(2));
});

test('全部失败：传输错误、非配额冷却跳过或预算截断时回 503，不把尾部的 insufficient_quota 回给客户端', async t => {
  const quota = await failing(t, 429, quotaBody), dead = await reset(t), good = await serve(t, json(200, {}));
  const quotaLeaf = leaf(1, `${quota.url}/v1`);
  // 传输失败在前、配额耗尽在后。
  const transport = await setup(t, { spec: { g: { tiers: free([[2, 'm'], [1, 'm']]) } }, leaves: [quotaLeaf, leaf(2, `${dead.url}/v1`)] });
  const first = await transport.ask(chat, body);
  assert.equal(first.status, 503);
  assert.match(first.json().error.message, /暂时没有可用的叶子/);
  // 另一叶子在非配额冷却中被跳过。
  const skipped = await setup(t, { spec: { g: { tiers: free([[2, 'm'], [1, 'm']]) } }, leaves: [quotaLeaf, leaf(2, `${good.url}/v1`)] });
  skipped.cooldowns.set(`leaf:${leafId(2)}`, 60_000, 'HTTP 502', 'transient');
  const second = await skipped.ask(chat, body);
  assert.equal(second.status, 503);
  assert.match(second.json().error.message, /暂时没有可用的叶子/);
  // 预算（attempts）截断：后面还有候选没试。
  const truncated = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [quotaLeaf, leaf(2, `${good.url}/v1`)], limits: { attempts: 1 } });
  const third = await truncated.ask(chat, body);
  assert.equal(third.status, 503);
  assert.match(third.json().error.message, /暂时没有可用的叶子/);
  assert.equal(good.requests.length, 0);
});

test('全部失败：只有鉴权、404 等非配额失败时回其中最后一条，且排在配额耗尽之前', async t => {
  const denied = await failing(t, 401, { who: 'denied' }), quota = await failing(t, 429, quotaBody);
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, `${denied.url}/v1`), leaf(2, `${quota.url}/v1`)] });
  const answer = await r.ask(chat, body);
  assert.equal(answer.status, 401);
  assert.deepEqual(answer.json(), { who: 'denied' });
});

test('全部失败：全员确属配额耗尽时透传最后一条 insufficient_quota 的 429；之后全在冷却回 503', async t => {
  const one = await failing(t, 429, { error: { code: 'insufficient_quota', who: 'one' } }), two = await failing(t, 429, { error: { code: 'insufficient_quota', who: 'two' } });
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, `${one.url}/v1`), leaf(2, `${two.url}/v1`)] });
  const answer = await r.ask(chat, body);
  assert.equal(answer.status, 429);
  assert.equal(answer.json().error.who, 'two');
  assert.equal(answer.headers.get('x-coda-router-leaf'), leafId(2));
  const after = await r.ask(chat, body);
  assert.equal(after.status, 503);
  assert.match(after.json().error.message, /没有可用的叶子/);
});

test(`单次请求最多尝试 ${LIMITS.attempts} 个候选：超过 8 个仍能走到第 9 个、第 10 个`, async t => {
  assert.equal(LIMITS.attempts, 24);
  const bad = await failing(t, 500, {}), good = await serve(t, json(200, { from: 'tenth' }));
  const bads = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => leaf(n, `${bad.url}/v1`));
  const r = await setup(t, { spec: { g: { tiers: free([...bads.map((_, i) => [i + 1, 'm']), [10, 'm']]) } }, leaves: [...bads, leaf(10, `${good.url}/v1`)] });
  assert.deepEqual((await r.ask(chat, body)).json(), { from: 'tenth' });
  assert.equal(bad.requests.length, 9);
});

test('清冷却（策略更新）之后，此前开始的请求不把冷却写回来；新请求照常写', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const slow = await serve(t, (req, res) => { gate.then(() => json(500, { who: 'slow' })(req, res)); });
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm']]) } }, leaves: [leaf(1, `${slow.url}/v1`)] });
  const pending = r.ask(chat, body);
  await waitFor(() => slow.requests.length === 1, '上游收到请求');
  r.cooldowns.clear();
  release();
  const answer = await pending;
  assert.equal(answer.status, 500);   // 旧请求按自身快照照常结束
  assert.equal(r.cooldowns.size, 0);
  await r.ask(chat, body);
  assert.equal(r.cooldowns.size, 1);
  const cooldowns = new Cooldowns(() => T0), old = cooldowns.generation;
  cooldowns.clear();
  cooldowns.set('leaf:x', 1000, 'x', undefined, old);
  assert.equal(cooldowns.size, 0);
});

test('同刻到期的配额冷却升级先写的普通限流冷却（Retry-After 300 秒的配额 429）', async t => {
  const cooldowns = new Cooldowns(() => T0);
  cooldowns.set('pool:k', 300_000, 'HTTP 429', 'transient');
  cooldowns.set('pool:k', 300_000, 'HTTP 429 (quota)', 'quota');
  assert.equal(cooldowns.entries()[0].reason, 'HTTP 429 (quota)');
  assert.equal(cooldowns.map.get('pool:k').kind, 'quota');
  cooldowns.set('pool:k', 300_000, 'HTTP 502', 'transient');   // 反过来不降级
  assert.equal(cooldowns.map.get('pool:k').kind, 'quota');
  const up = await serve(t, json(429, quotaBody, { 'retry-after': '300' }));
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm']]) } }, leaves: [leaf(1, `${up.url}/v1`)] });
  await r.ask(chat, body);
  assert.deepEqual(r.cooldowns.entries().map(({ reason }) => reason), ['HTTP 429 (quota)']);
  assert.equal(r.cooldowns.map.get(`pool:${leafId(1)}:m`).kind, 'quota');
});

test('全部失败：401 的响应体没留下时，尾部的配额 429 也不顶替它，回 503', async t => {
  const denied = await failing(t, 401, { who: 'a body longer than the limit' }), quota = await failing(t, 429, '余额不足');
  const r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, `${denied.url}/v1`), leaf(2, `${quota.url}/v1`)], limits: { failureBody: 20 } });
  const answer = await r.ask(chat, body);
  assert.equal(answer.status, 503);
  assert.match(answer.json().error.message, /没有可用的叶子/);
});

test('配额判定：JSON 转义（\\uXXXX）与大小写不影响错误码与文案匹配', () => {
  assert.equal(isQuotaExhausted('{"error":{"code":"INSUFFICIENT\\u005fQUOTA"}}'), true);
  assert.equal(isQuotaExhausted('{"code":"Quota\\u005fExceeded"}'), true);
  assert.equal(isQuotaExhausted('{"error":{"type":"billing\\u005fhard\\u005flimit\\u005freached"}}'), true);
  assert.equal(isQuotaExhausted('{"error":{"message":"Quota\\u0020Exceeded"}}'), true);
  assert.equal(isQuotaExhausted('{"error":{"message":"\\u989d\\u5ea6\\u5df2\\u7528\\u5c3d"}}'), true);
  assert.equal(isQuotaExhausted('{"error":{"code":"rate\\u005flimit"}}'), false);
});

test('非法 Retry-After（如 -1）回落到各自的默认冷却，合法的 HTTP 日期格式照常解析', () => {
  const quota = Buffer.from(JSON.stringify(quotaBody));
  for (const bad of ['-1', 'garbage', 'Jan 1', 'Thu', '1e3']) {
    assert.equal(retryAfterMs(bad, T0), COOLDOWN.retryDefault, bad);
    assert.equal(classify(429, { 'retry-after': bad }, T0, 'service', quota).ms, COOLDOWN.quotaDefault, bad);
  }
  assert.equal(retryAfterMs('Thu, 01 Jan 1970 00:00:15 GMT', 0), 15_000);   // IMF-fixdate
  assert.equal(retryAfterMs('Thursday, 01-Jan-70 00:00:20 GMT', 0), 20_000);   // RFC 850
  assert.equal(retryAfterMs('Thu Jan  1 00:00:30 1970', 0), 30_000);   // asctime
});

test('全部失败：队尾候选已被配额冷却挡住时不算预算截断，仍透传配额耗尽的 429', async t => {
  let r;
  // 叶子 1 回配额耗尽的同时，叶子 2 的池也被（别的请求）标成配额耗尽：循环里遇到它时已冷却。
  const quota = await serve(t, (req, res) => { r.cooldowns.set(`leaf:${leafId(2)}`, 60_000, 'HTTP 429 (quota)', 'quota'); json(429, quotaBody)(req, res); });
  const other = await serve(t, json(200, {}));
  r = await setup(t, { spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } }, leaves: [leaf(1, `${quota.url}/v1`), leaf(2, `${other.url}/v1`)], limits: { attempts: 1 } });
  const answer = await r.ask(chat, body);
  assert.equal(answer.status, 429);
  assert.equal(other.requests.length, 0);
});
