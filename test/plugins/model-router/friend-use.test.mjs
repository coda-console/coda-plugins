// model-router/source@1 的好友调用流 friend-use：只认带 rootAuthor 的委托、只给 Anthropic 来源的三条路径、Key 由持有机注入、不写回执。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { activate, deactivate } from '../../../plugins/model-router/main.mjs';
import { createHarness, json, manifest, settle, upstream } from './harness.mjs';

const SOURCE = 'model-router/source@1';
const KEY = 'sk-SECRET-0123456789';
const peer = { rootAuthor: 'ed25519:' + 'a'.repeat(64), machine: 'ed25519:' + 'b'.repeat(64) };
const FRIEND = { plugin: 'friends', machine: 'gateway', role: 'backend', delegatedFriend: peer };

async function start(t) {
  const state = mkdtempSync(join(tmpdir(), 'model-router-friend-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const h = createHarness({ state });
  await activate(h.coda, { log: () => {}, refreshMs: 3_600_000 });
  t.after(async () => { await deactivate(); h.host.close(); });
  await settle();
  const servers = [];
  t.after(async () => { for (const up of servers) await up.close(); });
  // 本地假上游加一条指向它的 Anthropic 来源（baseUrl 不带 /v1，由持有机补齐）。
  const open = async (handler, config = {}) => {
    const up = await upstream(handler);
    servers.push(up);
    const { response, body } = await h.admin('/sources', { method: 'POST', body: {
      id: 'claude', name: 'Claude', protocol: 'anthropic-messages', baseUrl: up.url, apiKeyAction: 'set', apiKey: KEY, ...config,
    } });
    assert.equal(response.status, 200, JSON.stringify(body));
    return { recordId: body.recordId, up };
  };
  const use = (recordId, path, { method = 'POST', body, headers = {}, caller = FRIEND } = {}) => h.host.stream({ kind: SOURCE, id: recordId }, 'friend-use',
    new Request(`http://localhost${path}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    { caller });
  return { ...h, open, use };
}

test('协议定义：friend-use 只列在好友能力 model-use 里，不进任何权限组，也没有 conditions', () => {
  const definition = manifest.contributes.protocols.find(one => one.name === SOURCE);
  assert.equal(definition.streams['friend-use'].shape, 'http');
  assert.deepEqual(definition.friendCapabilities, { 'model-use': { title: '调用模型', streams: ['friend-use'] } });
  assert.deepEqual(Object.values(definition.permissions).flatMap(group => group.streams ?? []), ['direct']);
  assert.deepEqual(manifest.uses[SOURCE], ['read', 'invoke']);
});

test('非委托或委托里没有 rootAuthor：403，不发上游', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, {}));
  const callers = [
    { local: true },
    { plugin: 'friends', machine: 'gateway', role: 'backend' },
    { machine: peer.machine, friend: { rootAuthor: peer.rootAuthor, machine: peer.machine } },
    { ...FRIEND, delegatedFriend: { machine: peer.machine } },
    { ...FRIEND, delegatedFriend: { ...peer, rootAuthor: '' } },
  ];
  for (const caller of callers) {
    const response = await h.use(recordId, '/messages', { body: { model: 'm' }, caller });
    assert.equal(response.status, 403, JSON.stringify(caller));
    assert.equal(typeof (await response.json()).error.message, 'string');
  }
  assert.equal(up.requests.length, 0);
});

test('来源不存在 404、停用 503、不是 Anthropic 协议 403，都不发上游', async t => {
  const h = await start(t);
  const off = await h.open(json(200, {}), { id: 'off', enabled: false });
  const chat = await h.open(json(200, {}), { id: 'chat', protocol: 'openai-completions' });
  const cases = [['00000000-0000-4000-8000-000000000000', 404], [off.recordId, 503], [chat.recordId, 403]];
  for (const [recordId, status] of cases) assert.equal((await h.use(recordId, '/messages', { body: { model: 'm' } })).status, status, recordId);
  assert.equal((await h.use(chat.recordId, '/chat/completions', { body: { model: 'm' } })).status, 403, '非 Anthropic 来源连它自己的路径也不放');
  assert.equal(off.up.requests.length + chat.up.requests.length, 0);
});

test('只放行 POST /messages、POST /messages/count_tokens、GET /models（上游补 /v1），其余 400 / 405', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, { ok: true }));
  for (const [method, path] of [['POST', '/messages'], ['POST', '/messages/count_tokens'], ['GET', '/models']]) {
    const response = await h.use(recordId, path, { method, ...(method === 'POST' ? { body: { model: 'm' } } : {}) });
    assert.equal(response.status, 200, `${method} ${path}`);
    await response.text();
  }
  assert.deepEqual(up.requests.map(({ method, url }) => [method, url]), [['POST', '/v1/messages'], ['POST', '/v1/messages/count_tokens'], ['GET', '/v1/models']]);
  for (const [method, path, status] of [
    ['GET', '/messages', 405], ['POST', '/models', 405], ['GET', '/messages/count_tokens', 405],
    ['POST', '/v1/messages', 400], ['POST', '/messages/batches', 400], ['POST', '/complete', 400], ['GET', '/models/claude', 400],
  ]) {
    const response = await h.use(recordId, path, { method, ...(method === 'POST' ? { body: {} } : {}) });
    assert.equal(response.status, status, `${method} ${path}`);
  }
  assert.equal(up.requests.length, 3, '被拒的路径不发上游');
});

test('调用方的 Authorization、x-api-key 丢弃，Key 由持有机注入；anthropic-version 按持有机补、来源没配时 anthropic-beta 用好友的；mode、requestId 不转发，不写回执', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, { model: 'claude-x' }));
  const response = await h.use(recordId, '/messages?mode=route&requestId=r-1&beta=true', {
    body: { model: 'claude-x' },
    headers: { authorization: 'Bearer EVIL', 'x-api-key': 'EVIL', 'anthropic-version': '1999-01-01', 'anthropic-beta': 'prompt-caching-2024-07-31,tools-2024-04-04' },
  });
  assert.equal(response.status, 200);
  await response.text();
  const [request] = up.requests;
  assert.equal(request.url, '/v1/messages?beta=true');
  assert.equal(request.headers['x-api-key'], KEY);
  assert.equal(request.headers.authorization, undefined);
  assert.equal(request.headers['anthropic-version'], '2023-06-01');
  assert.equal(request.headers['anthropic-beta'], 'prompt-caching-2024-07-31,tools-2024-04-04');
  assert.ok(!JSON.stringify(request.headers).includes('EVIL'));
  await settle();
  assert.deepEqual((await h.callSource(recordId, 'recent-receipts', {})).receipts, []);
});

test('anthropic-beta：好友的值与来源配置值取并集（好友在前、去空白、去重）；direct 照旧以来源配置为准', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, {}), { headers: { 'anthropic-beta': 'tools-2024-04-04 , context-1m-2025-08-07' } });
  const headers = { 'anthropic-beta': ' prompt-caching-2024-07-31,tools-2024-04-04,, prompt-caching-2024-07-31' };
  await (await h.use(recordId, '/messages', { body: { model: 'm' }, headers })).text();
  assert.equal(up.requests[0].headers['anthropic-beta'], 'prompt-caching-2024-07-31,tools-2024-04-04,context-1m-2025-08-07');
  await (await h.use(recordId, '/messages', { body: { model: 'm' } })).text();
  assert.equal(up.requests[1].headers['anthropic-beta'], 'tools-2024-04-04,context-1m-2025-08-07', '好友不带就用来源配置的');
  await (await h.direct(recordId, '/messages', { body: { model: 'm' }, headers })).text();
  assert.equal(up.requests[2].headers['anthropic-beta'], 'tools-2024-04-04 , context-1m-2025-08-07');
});

test('SSE 逐块透传：第一块在上游收尾前就到，字节无损', async t => {
  const h = await start(t);
  const chunks = ['event: message_start\ndata: {"type":"message_start","message":{"model":"claude-x"}}\n\n', 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"你好"}}\n\n', 'event: message_stop\ndata: {"type":"message_stop"}\n\n'];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { recordId } = await h.open(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chunks[0]);
    await gate;
    res.write(chunks[1]); res.write(chunks[2]); res.end();
  });
  const response = await h.use(recordId, '/messages', { body: { model: 'claude-x', stream: true } });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body.getReader(), received = [];
  const first = await reader.read();
  assert.equal(Buffer.from(first.value).toString(), chunks[0]);
  received.push(first.value);
  release();
  for (let next = await reader.read(); !next.done; next = await reader.read()) received.push(next.value);
  assert.equal(Buffer.concat(received).toString(), chunks.join(''));
});

test('count_tokens：请求体原样转上游，答复原样回', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, { input_tokens: 42 }));
  const body = { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }] };
  const response = await h.use(recordId, '/messages/count_tokens', { body });
  assert.deepEqual(await response.json(), { input_tokens: 42 });
  assert.deepEqual(JSON.parse(up.requests[0].body), body);
});

test('/models 回整条来源在上游的全部型号，分页参数照转', async t => {
  const h = await start(t);
  const list = { data: [{ id: 'claude-a', type: 'model' }, { id: 'claude-b', type: 'model' }, { id: 'claude-c', type: 'model' }], has_more: false, first_id: 'claude-a', last_id: 'claude-c' };
  const { recordId, up } = await h.open(json(200, list), { models: ['claude-a'] });
  const response = await h.use(recordId, '/models?limit=100', { method: 'GET' });
  assert.deepEqual(await response.json(), list);
  assert.equal(up.requests[0].url, '/v1/models?limit=100');
});

test('上游 429：状态码、Retry-After 与正文原样回传，只发一次', async t => {
  const h = await start(t);
  const error = { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } };
  const { recordId, up } = await h.open(json(429, error, { 'retry-after': '17' }));
  const response = await h.use(recordId, '/messages', { body: { model: 'claude-x' } });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '17');
  assert.deepEqual(await response.json(), error);
  assert.equal(up.requests.length, 1);
});

// mock 宿主不做准入：真实宿主上记录撤下后在准入阶段就 forbidden，这里的 404 相当于记录还在、来源已查不到的竞态窗口。
test('删除后同 id 重建：记录 ID 不变，按记录 ID 认的授权随之恢复；来源查不到时插件回 404', async t => {
  const h = await start(t);
  const { recordId, up } = await h.open(json(200, {}));
  assert.equal((await h.admin('/sources/delete', { method: 'POST', body: { id: 'claude' } })).response.status, 200);
  assert.equal((await h.use(recordId, '/messages', { body: { model: 'm' } })).status, 404);
  const rebuilt = await h.open(json(200, { again: true }));
  assert.equal(rebuilt.recordId, recordId);
  const response = await h.use(recordId, '/messages', { body: { model: 'm' } });
  assert.deepEqual(await response.json(), { again: true });
  assert.equal(up.requests.length, 0);
});
