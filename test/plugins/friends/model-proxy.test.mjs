// 好友机 D 上给本机 model-router 的窄接口（lib/model-proxy.mjs）：目录操作 catalog 与调用流 call。替身 Coda 的 coda/accord@1 `friend` 流扮演网关 B。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createModelProxy, leafOf } from '../../../plugins/friends/lib/model-proxy.mjs';
import { MODEL_SHARE, MODEL_SOURCE } from '../../../plugins/friends/lib/model-share.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
const key = c => `ed25519:${c.repeat(64)}`;
// 签发人 R1（网关机器 G1）、R2（网关机器 G2）。D 连到 R1 有两条通道到 G1（n1 新、n0 旧）、一条到 R1 的另一台机器 X1；连到 R2 一条。
const R1 = key('1'), G1 = key('a'), X1 = key('b'), R2 = key('2'), G2 = key('c');
const FRIENDS = [
  { node: 'n0', scope: 's0', author: R1, machine: G1, bound: true, certified: true, updatedAt: 1 },
  { node: 'n1', scope: 's1', author: R1, machine: G1, bound: true, certified: true, updatedAt: 3 },
  { node: 'nx', scope: 'sx', author: R1, machine: X1, bound: true, certified: true, updatedAt: 9 },
  { node: 'n2', scope: 's2', author: R2, machine: G2, bound: true, certified: true, updatedAt: 1 },
];
const OWNER = '11111111-2222-4333-8444-555555555555';
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CHAT = 'openai-completions', RESPONSES = 'openai-responses', ANTHROPIC = 'anthropic-messages';
// 收到的第 n 条通知（已规范化成 v2 字段）；`kind` 给 model-router/source@1 就是旧版 v1 通知规范化来的。
const notice = (n, { from = R1, gateway = G1, displayName = `S${n}`, api = ANTHROPIC, kind = api } = {}) => ({
  v: kind === MODEL_SOURCE ? 1 : 2, issuerRoot: from, grantId: `grant-${n}`, api, target: { kind, id: uuid(200 + n), holder: uuid(100 + n) }, capability: 'model-use',
  displayName, bridge: uuid(300 + n), from, gateway, channel: { node: 'n1', peerNode: null },
});
const idOf = (one, upstream) => `${leafOf(one)}/${upstream}`;
const fail = (code, message = code) => Object.assign(new Error(message), { code, effects: 'none' });
const sse = ['event: message_start\ndata: {"type":"message_start"}\n\n', 'event: message_stop\ndata: {"type":"message_stop"}\n\n'];
const page = ids => ({ data: ids.map(id => ({ type: 'model', id, display_name: id.toUpperCase() })), has_more: false });
const ROUTER = { caller: { plugin: 'model-router', machine: OWNER } };

// `models`：桥记录 ID → 上游型号（一页读完），或 `call => Response`（可抛错、可永不答）；`answer(call)` 给 POST 的应答；`opened` 记下每次开流。
function fakeCoda() {
  const fake = { models: {}, answer: null, opened: [] };
  Object.assign(fake, {
    get: async ref => { assert.deepEqual(ref, { kind: 'coda/accord@1', id: 'local' }); return { status: { friends: structuredClone(FRIENDS) } }; },
    openStream: async (ref, name, options) => {
      assert.deepEqual([ref, name], [{ kind: 'coda/accord@1', id: 'local' }, 'friend']);
      const [, node, scope, kind, bridge, streams, use, ...rest] = options.suffix.split('/');
      const call = { node, scope, kind: decodeURIComponent(kind), bridge, stream: `${streams}/${use}`, path: `/${rest.join('/')}`, ...options,
        params: Object.fromEntries(new URLSearchParams(options.search)), text: options.body === undefined ? undefined : await new Response(options.body).text() };
      fake.opened.push(call);
      if (call.path === '/models') {
        const models = fake.models[bridge] ?? [];
        return typeof models === 'function' ? models(call) : Response.json(page(models));
      }
      return fake.answer(call);
    },
    error: (code, message) => fail(code, message),
  });
  return fake;
}

function setup(received, options = {}) {
  const coda = fakeCoda(), logs = [];
  const state = { received, truncated: false, listed: 0 };
  const proxy = createModelProxy(coda, {
    list: async () => { state.listed++; return { received: structuredClone(state.received), truncated: state.truncated }; }, owner: OWNER, log: text => logs.push(text), ...options,
  });
  return { coda, proxy, logs, state };
}
const listed = async t1 => (await t1.proxy.catalog({}, ROUTER)).leaves.flatMap(leaf => leaf.models.map(model => model.id));
const post = (t1, path, model, { leaf = model.split('/')[0], search = '', headers = {}, body = {}, raw } = {}) => t1.proxy.call(new Request(`http://friends.local${path}?leaf=${leaf}${search}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: raw ?? JSON.stringify({ model, max_tokens: 8, messages: [], ...body }),
}), ROUTER);
const posts = coda => coda.opened.filter(call => call.path !== '/models');

test('清单：没有 modelProviders.friend；catalog（safe）与 call 挂在 friends/model-share@1，只给 local-router 权限组，不进 friendStreams；API Level 79（持有机核验原生模型服务授权的同批宿主）', () => {
  assert.equal(manifest.contributes.modelProviders, undefined);
  const protocol = manifest.contributes.protocols.find(one => one.name === MODEL_SHARE);
  assert.equal(protocol.operations.catalog.safe, true);
  assert.equal(protocol.streams.call.shape, 'http');
  assert.deepEqual(protocol.permissions, { 'local-router': { title: protocol.permissions['local-router'].title, read: true, operations: ['catalog'], streams: ['call'] } });
  assert.deepEqual(manifest.contributes.friendStreams.find(one => one.kind === MODEL_SHARE), { kind: MODEL_SHARE, streams: ['use'] }, '好友入站只有桥的 use');
  assert.equal(manifest.engines.coda, 79);
});

test('调用方：只认本机的 model-router 插件；页面、客户端、别的插件、别的机器上的 model-router、好友、委托好友一律 forbidden，什么也不读不转', async () => {
  const t1 = setup([notice(1)]);
  t1.coda.models[uuid(301)] = ['claude-a'];
  const id = idOf(notice(1), 'claude-a');
  const strangers = [undefined, {}, { local: true }, { role: 'client', machine: OWNER }, { plugin: 'claude', machine: OWNER }, { plugin: 'model-router' },
    { plugin: 'model-router', machine: uuid(999) }, { plugin: 'model-router', machine: OWNER, friend: { author: R1 } },
    { plugin: 'model-router', machine: OWNER, delegatedFriend: { rootAuthor: R1 } }, { plugin: 'model-router', machine: OWNER, role: 'client' }];
  for (const caller of strangers) {
    await assert.rejects(t1.proxy.catalog({}, { caller }), error => error.code === 'forbidden', JSON.stringify(caller));
    const request = new Request(`http://friends.local/messages?leaf=${id.split('/')[0]}`, { method: 'POST', body: JSON.stringify({ model: id }) });
    await assert.rejects(t1.proxy.call(request, { caller }), error => error.code === 'forbidden', JSON.stringify(caller));
  }
  const unowned = createModelProxy(t1.coda, { list: async () => ({ received: [], truncated: false }) });
  await assert.rejects(unowned.catalog({}, ROUTER), error => error.code === 'forbidden', '不知道本机 ID 时一律拒');
  assert.deepEqual([t1.state.listed, t1.coda.opened], [0, []]);
});

test('目录：每项一个叶子（签发根 + 完整 target + api 派生，不随显示名变），带 api、显示名、型号；同名型号各自成条；只走签通知的网关；按目标协议给定位参数', async () => {
  const chat = notice(1, { api: CHAT, displayName: 'Alpha' }), resp = notice(2, { api: RESPONSES }), legacy = notice(3, { from: R2, gateway: G2, kind: MODEL_SOURCE, displayName: 'Beta' });
  const t1 = setup([chat, resp, legacy]);
  t1.coda.models[uuid(301)] = () => Response.json({ object: 'list', data: [{ id: 'gpt-x', object: 'model' }, { id: 'shared', object: 'model' }] });
  Object.assign(t1.coda.models, { [uuid(302)]: ['gpt-r'], [uuid(303)]: ['claude-b', 'shared'] });
  const first = await t1.proxy.catalog({}, ROUTER);
  assert.equal(first.truncated, false);
  assert.match(first.revision, /^[0-9a-f]{16}$/);
  assert.deepEqual(first.leaves.sort((a, b) => a.api < b.api ? -1 : 1), [
    { id: leafOf(legacy), api: ANTHROPIC, displayName: 'Beta', issuerRoot: R2, models: [
      { id: idOf(legacy, 'claude-b'), upstream: 'claude-b', displayName: 'CLAUDE-B' }, { id: idOf(legacy, 'shared'), upstream: 'shared', displayName: 'SHARED' }] },
    { id: leafOf(chat), api: CHAT, displayName: 'Alpha', issuerRoot: R1, models: [
      { id: idOf(chat, 'gpt-x'), upstream: 'gpt-x', displayName: 'gpt-x' }, { id: idOf(chat, 'shared'), upstream: 'shared', displayName: 'shared' }] },
    { id: leafOf(resp), api: RESPONSES, displayName: 'S2', issuerRoot: R1, models: [{ id: idOf(resp, 'gpt-r'), upstream: 'gpt-r', displayName: 'GPT-R' }] },
  ]);
  assert.ok(first.leaves.every(leaf => /^[0-9a-f]{16}$/.test(leaf.id)));
  const variants = [{ issuerRoot: R2 }, { api: RESPONSES, target: { ...chat.target, kind: RESPONSES } }, { target: { ...chat.target, id: uuid(9) } }, { target: { ...chat.target, holder: uuid(9) } }];
  assert.equal(new Set([chat, ...variants.map(more => ({ ...chat, ...more }))].map(leafOf)).size, 5, '签发根、target 的哪一项或 api 不同，叶子就不同');
  assert.equal(leafOf({ ...chat, displayName: '改名了', grantId: 'other' }), leafOf(chat), '显示名、授权号不进叶子');
  assert.deepEqual(t1.coda.opened.map(({ node, kind, bridge, stream, path, method, params }) => [node, kind, bridge, stream, path, method, params]).sort(), [
    ['n1', MODEL_SHARE, uuid(301), 'streams/use', '/models', 'GET', { holder: uuid(101), kind: CHAT, id: uuid(201) }],
    ['n1', MODEL_SHARE, uuid(302), 'streams/use', '/models', 'GET', { holder: uuid(102), kind: RESPONSES, id: uuid(202) }],
    ['n2', MODEL_SHARE, uuid(303), 'streams/use', '/models', 'GET', { holder: uuid(103), source: uuid(203), limit: '1000' }],
  ], 'OpenAI 读一页不带翻页参数；来源记录目标沿用 holder + source');
  // 显示名改了叶子与型号 ID 不变，revision 也不变；型号集合变了 revision 才变。
  t1.state.received = [{ ...chat, displayName: '改名了' }, resp, legacy];
  const again = await t1.proxy.catalog({}, ROUTER);
  assert.equal(again.revision, first.revision);
  assert.equal(again.leaves.find(leaf => leaf.id === leafOf(chat)).displayName, '改名了');
  t1.coda.models[uuid(302)] = ['gpt-r', 'gpt-r2'];
  assert.notEqual((await t1.proxy.catalog({}, ROUTER)).revision, first.revision);
});

test('调用：三种协议各转到自己的路径；请求体只换顶层 model、查询参数照转、定位参数由通知填入；剥本地鉴权头', async () => {
  const chat = notice(1, { api: CHAT }), resp = notice(2, { api: RESPONSES }), legacy = notice(3, { kind: MODEL_SOURCE });
  const t1 = setup([chat, resp, legacy]);
  Object.assign(t1.coda.models, { [uuid(301)]: ['gpt-x'], [uuid(302)]: ['gpt-r'], [uuid(303)]: ['claude-a'] });
  await listed(t1);
  t1.coda.answer = call => Response.json({ path: call.path });
  const headers = { authorization: 'Bearer LOCAL-TOKEN', 'x-api-key': 'LOCAL-KEY', cookie: 'a=LOCAL', accept: 'application/json', 'anthropic-version': '2023-06-01' };
  for (const [one, path, upstream] of [[chat, '/chat/completions', 'gpt-x'], [resp, '/responses', 'gpt-r'], [legacy, '/messages', 'claude-a']]) {
    const response = await post(t1, path, idOf(one, upstream), { headers, search: '&beta=true&holder=EVIL&kind=EVIL&id=EVIL&source=EVIL&stream=x' });
    assert.deepEqual([response.status, await response.json()], [200, { path }], path);
  }
  assert.deepEqual(posts(t1.coda).map(({ node, bridge, path, method, params, text }) => [node, bridge, path, method, params, JSON.parse(text).model]), [
    ['n1', uuid(301), '/chat/completions', 'POST', { holder: uuid(101), kind: CHAT, id: uuid(201), beta: 'true' }, 'gpt-x'],
    ['n1', uuid(302), '/responses', 'POST', { holder: uuid(102), kind: RESPONSES, id: uuid(202), beta: 'true' }, 'gpt-r'],
    ['n1', uuid(303), '/messages', 'POST', { holder: uuid(103), source: uuid(203), beta: 'true' }, 'claude-a'],
  ]);
  for (const call of posts(t1.coda)) {
    assert.deepEqual(call.headers, { 'content-type': 'application/json', accept: 'application/json', 'anthropic-version': '2023-06-01' });
    assert.ok(!JSON.stringify(call).includes('LOCAL-') && !JSON.stringify(call.params).includes('EVIL'));
  }
});

test('SSE 逐块透传，第一块在上游收尾前就到；Retry-After 带回；不通的通道换下一条', async () => {
  const one = notice(1);
  const t1 = setup([one]);
  t1.coda.models[uuid(301)] = ['claude-a'];
  await listed(t1);
  let release, push;
  t1.coda.answer = call => {
    if (call.node === 'n1') throw fail('peer_offline');
    const body = new ReadableStream({ start(controller) { push = controller; controller.enqueue(new TextEncoder().encode(sse[0])); } });
    new Promise(resolve => { release = resolve; }).then(() => { push.enqueue(new TextEncoder().encode(sse[1])); push.close(); });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  t1.coda.opened.length = 0;
  const response = await post(t1, '/messages', idOf(one, 'claude-a'), { headers: { accept: 'text/event-stream', 'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14' }, body: { stream: true } });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), sse[0]);
  release();
  let rest = '';
  for (let next = await reader.read(); !next.done; next = await reader.read()) rest += new TextDecoder().decode(next.value);
  assert.equal(rest, sse[1]);
  assert.deepEqual(t1.coda.opened.map(call => call.node), ['n1', 'n0'], '新的通道没打通，换旧的；不走签发人别的机器');
  assert.equal(t1.coda.opened.at(-1).headers['anthropic-beta'], 'fine-grained-tool-streaming-2025-05-14');
  t1.coda.answer = () => Response.json({ type: 'error', error: { type: 'rate_limit_error', message: 'slow' } }, { status: 429, headers: { 'retry-after': '17' } });
  const limited = await post(t1, '/messages', idOf(one, 'claude-a'));
  assert.deepEqual([limited.status, limited.headers.get('retry-after'), (await limited.json()).error.type], [429, '17', 'rate_limit_error']);
});

test('count_tokens：转到 POST /messages/count_tokens，应答原样', async () => {
  const one = notice(1);
  const t1 = setup([one]);
  t1.coda.models[uuid(301)] = ['claude-a'];
  t1.coda.answer = () => Response.json({ input_tokens: 42 });
  const response = await post(t1, '/messages/count_tokens', idOf(one, 'claude-a'));
  assert.deepEqual([response.status, await response.json()], [200, { input_tokens: 42 }]);
  assert.deepEqual([t1.coda.opened.at(-1).method, t1.coda.opened.at(-1).path], ['POST', '/messages/count_tokens']);
});

test('只改顶层 model 的值，其余原文逐字节照发：大整数、嵌套的同名 model、转义、空白、非 ASCII 都不动', async () => {
  const anthropic = notice(1), chat = notice(2, { api: CHAT });
  const t1 = setup([anthropic, chat]);
  Object.assign(t1.coda.models, { [uuid(301)]: ['claude-a'], [uuid(302)]: ['claude-a'] });
  t1.coda.answer = () => Response.json({ ok: true });
  const raw = (model, value) => `{ "max_tokens" : 9007199254740993,"temperature":1.50,\n  "metadata":{"model":"keep-me","nested":{"model":["x",{"model":1e400}]}},\n`
    + `  "mo\\u0064el_hint":"model","messages":[{"role":"user","content":"引用 \\"model\\": \\"${model}\\" }"}],\t"model"  :  ${value} , "tail":[1,2.0,-0e0,true,null]}`;
  for (const [one, path] of [[anthropic, '/messages'], [anthropic, '/messages/count_tokens'], [chat, '/chat/completions']]) {
    const id = idOf(one, 'claude-a');
    const response = await post(t1, path, id, { raw: raw(id, JSON.stringify(id)) });
    assert.equal(response.status, 200, path);
    assert.equal(t1.coda.opened.at(-1).text, raw(id, '"claude-a"'), path);
  }
});

test('错误：按目标协议的形状；未知型号或叶子 404、叶子与路径的协议不配 400、坏叶子与坏请求体 400、未知路径 404、GET 405；持有机拒绝 403（revoked 当场移除）、连不上 503、别的 502', async () => {
  const a = notice(1), c = notice(2, { from: R2, gateway: G2, api: CHAT });
  const t1 = setup([a, c]);
  Object.assign(t1.coda.models, { [uuid(301)]: ['claude-a'], [uuid(302)]: ['gpt-c'] });
  await listed(t1);
  const A = idOf(a, 'claude-a'), C = idOf(c, 'gpt-c');
  const anthropic = async (response, status, type) => {
    const body = await response.json();
    assert.deepEqual([response.status, body.type, body.error.type], [status, 'error', type]);
    return body;
  };
  const openai = async (response, status, type, code) => {
    const body = await response.json();
    assert.deepEqual([response.status, body.error.type, body.error.code], [status, type, code]);
    return body;
  };
  await anthropic(await post(t1, '/messages', `${leafOf(a)}/claude-zzz`), 404, 'not_found_error');
  await openai(await post(t1, '/chat/completions', 'gpt-c', { leaf: leafOf(c) }), 404, 'not_found_error', 'model_not_found');
  await openai(await post(t1, '/chat/completions', C, { leaf: leafOf(a) }), 404, 'not_found_error', 'model_not_found');
  await openai(await post(t1, '/responses', C), 400, 'invalid_request_error', 'wrong_api');
  await anthropic(await post(t1, '/messages', C), 400, 'invalid_request_error');
  await openai(await post(t1, '/chat/completions', C, { leaf: 'not-a-leaf' }), 400, 'invalid_request_error', 'invalid_leaf');
  await openai(await post(t1, '/chat/completions', C, { raw: '{"model":' }), 400, 'invalid_request_error', 'invalid_body');
  await anthropic(await post(t1, '/messages', A, { raw: '{"max_tokens":1}' }), 400, 'invalid_request_error');
  await anthropic(await post(t1, '/models', A), 404, 'not_found_error');
  await anthropic(await post(t1, '/v1/messages', A), 404, 'not_found_error');
  await openai(await t1.proxy.call(new Request(`http://friends.local/chat/completions?leaf=${leafOf(c)}`), ROUTER), 405, 'invalid_request_error', null);
  assert.deepEqual(posts(t1.coda), [], '上面这些都没转出去');

  t1.coda.answer = () => { throw fail('forbidden'); };
  const denied = await openai(await post(t1, '/chat/completions', C), 403, 'permission_error', 'forbidden');
  assert.equal(denied.error.message, '这个模型的分享已撤销或你无权使用');
  assert.deepEqual((await listed(t1)).sort(), [A, C].sort(), 'forbidden 不移除');
  t1.coda.answer = () => { throw fail('service_unavailable'); };
  await anthropic(await post(t1, '/messages', A), 503, 'api_error');
  t1.coda.answer = () => { throw fail('holder_offline'); };
  await openai(await post(t1, '/chat/completions', C), 503, 'api_error', 'holder_offline');
  t1.coda.answer = () => { throw fail('boom'); };
  await openai(await post(t1, '/chat/completions', C), 502, 'api_error', 'boom');
  const { revision } = await t1.proxy.catalog({}, ROUTER);
  t1.coda.answer = () => { throw fail('revoked'); };
  await anthropic(await post(t1, '/messages', A), 403, 'permission_error');
  t1.coda.opened.length = 0;
  const after = await t1.proxy.catalog({}, ROUTER);
  assert.notEqual(after.revision, revision);
  assert.deepEqual(after.leaves.map(leaf => leaf.id), [leafOf(c)], '持有机答已撤销的不再列，也不再去问它');
  assert.ok(!t1.coda.opened.some(call => call.bridge === uuid(301)));
  await anthropic(await post(t1, '/messages', A), 404, 'not_found_error');
});

test('通知撤回：完整列表里缺席，对齐后从目录消失，再调 404', async () => {
  const one = notice(1), two = notice(2, { from: R2, gateway: G2 });
  const t1 = setup([one, two]);
  Object.assign(t1.coda.models, { [uuid(301)]: ['claude-a'], [uuid(302)]: ['claude-b'] });
  await listed(t1);
  t1.state.received = [one];
  assert.deepEqual(await listed(t1), [idOf(one, 'claude-a')]);
  t1.coda.answer = () => Response.json({ type: 'message' });
  assert.equal((await post(t1, '/messages', idOf(two, 'claude-b'))).status, 404);
});

test('不在目录里的型号当场对齐一次：新通知到了不必先查目录就能调', async () => {
  const one = notice(1);
  const t1 = setup([one]);
  t1.coda.models[uuid(301)] = ['claude-a'];
  t1.coda.answer = () => Response.json({ type: 'message' });
  assert.equal((await post(t1, '/messages', idOf(one, 'claude-a'))).status, 200);
  assert.equal(t1.state.listed, 1);
});

test('ID 不改绑：目标撤回后另一好友的目标出现同名型号，旧 ID 仍答 404，请求不发往新目标', async () => {
  const one = notice(1), two = notice(2, { from: R2, gateway: G2 });
  const t1 = setup([one]);
  t1.coda.models[uuid(301)] = ['claude-x'];
  const old = idOf(one, 'claude-x');
  assert.deepEqual(await listed(t1), [old]);
  t1.coda.answer = () => Response.json({ type: 'message' });
  assert.equal((await post(t1, '/messages', old)).status, 200);
  t1.state.received = [two];
  t1.coda.models[uuid(302)] = ['claude-x'];
  assert.deepEqual(await listed(t1), [idOf(two, 'claude-x')]);
  const sent = posts(t1.coda).length;
  const response = await post(t1, '/messages', old);
  assert.deepEqual([response.status, (await response.json()).error.type], [404, 'not_found_error']);
  assert.equal(posts(t1.coda).length, sent, '没有请求发往任何目标');
});

test('读取失败与有效空列表分开：非 2xx、形状不对、超时、通道不通都沿用上次的快照，没有快照就不列；只有有效的空列表才清空', async () => {
  const one = notice(1), two = notice(2, { from: R2, gateway: G2 });
  const t1 = setup([one], { modelsTimeoutMs: 50 });
  const A = idOf(one, 'claude-a');
  t1.coda.models[uuid(301)] = ['claude-a'];
  assert.deepEqual(await listed(t1), [A]);
  const failures = [
    () => Response.json({ type: 'error', error: { type: 'api_error' } }, { status: 500 }),
    () => Response.json({ data: 'nope' }),
    () => Response.json({ data: [{ type: 'model' }], has_more: false }),
    () => new Promise(() => {}),
    () => { throw fail('peer_offline'); },
  ];
  for (const bad of failures) {
    t1.coda.models[uuid(301)] = bad;
    assert.deepEqual(await listed(t1), [A], String(bad));
  }
  assert.ok(t1.logs.some(line => line.includes('沿用上次的')));
  // 新来的目标第一次就读失败：暂不可用，不当空列表；之后读成才列出。
  t1.state.received = [one, two];
  t1.coda.models[uuid(302)] = () => Response.json({}, { status: 502 });
  t1.coda.models[uuid(301)] = ['claude-a'];
  assert.deepEqual(await listed(t1), [A]);
  assert.ok(t1.logs.some(line => line.includes('暂不可用')));
  t1.coda.answer = () => Response.json({ type: 'message' });
  assert.equal((await post(t1, '/messages', idOf(two, 'claude-b'))).status, 404);
  t1.coda.models[uuid(302)] = ['claude-b'];
  assert.deepEqual((await listed(t1)).sort(), [A, idOf(two, 'claude-b')].sort());
  // 有效的空列表：这个目标此刻确实没有型号。
  t1.coda.models[uuid(301)] = [];
  assert.deepEqual(await listed(t1), [idOf(two, 'claude-b')]);
});

test('叶子按已确认的分享快照建：持有机答了有效的空列表，叶子照常出现、models 为空；首次就读失败的仍暂不可用、不出叶子', async () => {
  const empty = notice(1, { api: CHAT, displayName: '空的' }), broken = notice(2, { from: R2, gateway: G2 });
  const t1 = setup([empty, broken]);
  t1.coda.models[uuid(301)] = [];
  t1.coda.models[uuid(302)] = () => Response.json({}, { status: 502 });
  const first = await t1.proxy.catalog({}, ROUTER);
  assert.deepEqual(first.leaves, [{ id: leafOf(empty), api: CHAT, displayName: '空的', issuerRoot: R1, models: [] }]);
  assert.ok(t1.logs.some(line => line.includes('暂不可用')));
  // 读成以后才出叶子；型号集合与叶子集合变了 revision 都变。
  t1.coda.models[uuid(302)] = ['claude-b'];
  const second = await t1.proxy.catalog({}, ROUTER);
  assert.deepEqual(second.leaves.map(leaf => [leaf.id, leaf.models.map(model => model.id)]).sort(),
    [[leafOf(empty), []], [leafOf(broken), [idOf(broken, 'claude-b')]]].sort());
  assert.notEqual(second.revision, first.revision);
  // 之后读失败沿用上次的空快照：叶子还在。
  t1.coda.models[uuid(301)] = () => { throw fail('peer_offline'); };
  assert.ok((await t1.proxy.catalog({}, ROUTER)).leaves.some(leaf => leaf.id === leafOf(empty) && leaf.models.length === 0));
});

test('显示名在读取边界规整：不是字符串就用型号 ID；一个目标给了坏显示名，别的叶子照常列出', async () => {
  const bad = notice(1), good = notice(2, { from: R2, gateway: G2, api: RESPONSES });
  const t1 = setup([bad, good]);
  t1.coda.models[uuid(301)] = () => Response.json({ data: [{ id: 'claude-obj', display_name: { text: 'x' } }, { id: 'claude-num', display_name: 7 }, { id: 'claude-null', display_name: null }], has_more: false });
  t1.coda.models[uuid(302)] = ['gpt-r'];
  const { leaves } = await t1.proxy.catalog({}, ROUTER);
  assert.deepEqual(leaves.map(leaf => [leaf.id, leaf.models.map(model => [model.id, model.displayName])]).sort(), [
    [leafOf(bad), [[idOf(bad, 'claude-obj'), 'claude-obj'], [idOf(bad, 'claude-num'), 'claude-num'], [idOf(bad, 'claude-null'), 'claude-null']]],
    [leafOf(good), [[idOf(good, 'gpt-r'), 'GPT-R']]],
  ].sort());
  assert.ok(leaves.every(leaf => leaf.models.every(model => typeof model.displayName === 'string')));
});

test('调用时按需刷新失败：按路径所属协议答约定的错误体（连不上 503、别的 502），不抛给开流方；调用方不对仍在开流前拒', async () => {
  const one = notice(1);
  const t1 = setup([one]);
  t1.coda.models[uuid(301)] = ['claude-a'];
  const reads = [fail('service_unavailable', 'Accord 读不到'), new Error('坏了')];
  const proxy = createModelProxy(t1.coda, { list: async () => { throw reads.shift(); }, owner: OWNER, log: () => {} });
  const ask = (path, model) => proxy.call(new Request(`http://friends.local${path}?leaf=${leafOf(one)}`, { method: 'POST', body: JSON.stringify({ model }) }), ROUTER);
  const unreachable = await ask('/chat/completions', idOf(one, 'claude-a'));
  assert.equal(unreachable.status, 503);
  assert.deepEqual((await unreachable.json()).error.code, 'service_unavailable');
  const broken = await ask('/messages', idOf(one, 'claude-a'));
  const body = await broken.json();
  assert.deepEqual([broken.status, body.type, body.error.type], [502, 'error', 'api_error']);
  assert.match(body.error.message, /没能刷新：坏了/);
  await assert.rejects(proxy.call(new Request(`http://friends.local/messages?leaf=${leafOf(one)}`, { method: 'POST', body: '{"model":"x"}' }), { caller: { plugin: 'claude', machine: OWNER } }),
    error => error.code === 'forbidden');
  assert.deepEqual(t1.coda.opened, []);
});

test('翻页：Anthropic 按 has_more / last_id 带 after_id 读完两页；到页数上限或游标异常算未读全，保留读到的与上次的；OpenAI 说还有也算未读全', async () => {
  const one = notice(1), chat = notice(2, { api: CHAT });
  const t1 = setup([one]);
  t1.coda.models[uuid(301)] = call => call.params.after_id === 'claude-b'
    ? Response.json(page(['claude-c']))
    : Response.json({ ...page(['claude-a', 'claude-b']), has_more: true, first_id: 'claude-a', last_id: 'claude-b' });
  t1.coda.opened.length = 0;
  assert.deepEqual(await listed(t1), ['claude-a', 'claude-b', 'claude-c'].map(id => idOf(one, id)));
  assert.deepEqual(t1.coda.opened.map(call => call.params), [
    { holder: uuid(101), kind: ANTHROPIC, id: uuid(201), limit: '1000' },
    { holder: uuid(101), kind: ANTHROPIC, id: uuid(201), limit: '1000', after_id: 'claude-b' },
  ]);
  // 游标异常：has_more 却没有 last_id。读到的 claude-a 留着，上次的 claude-b、claude-c 也留着。
  t1.coda.models[uuid(301)] = () => Response.json({ ...page(['claude-a']), has_more: true });
  assert.deepEqual(await listed(t1), ['claude-a', 'claude-b', 'claude-c'].map(id => idOf(one, id)));
  assert.ok(t1.logs.some(line => line.includes('没读全')));
  // 页数上限：每页都说还有，读满 10 页就停。
  let n = 0;
  t1.coda.models[uuid(301)] = () => { n++; return Response.json({ ...page([`m${n}`]), has_more: true, last_id: `m${n}` }); };
  const ids = await listed(t1);
  assert.equal(n, 10);
  assert.deepEqual(ids, [...Array.from({ length: 10 }, (_, i) => `m${i + 1}`), 'claude-a', 'claude-b', 'claude-c'].map(id => idOf(one, id)));
  // OpenAI：只读一页；说还有就并上次的快照。
  t1.state.received = [chat];
  t1.coda.models[uuid(302)] = ['gpt-a', 'gpt-b'];
  assert.deepEqual(await listed(t1), ['gpt-a', 'gpt-b'].map(id => idOf(chat, id)));
  t1.coda.models[uuid(302)] = () => Response.json({ object: 'list', data: [{ id: 'gpt-a' }], has_more: true, last_id: 'gpt-a' });
  t1.coda.opened.length = 0;
  assert.deepEqual(await listed(t1), ['gpt-a', 'gpt-b'].map(id => idOf(chat, id)));
  assert.equal(t1.coda.opened.length, 1);
});

test('截止时间：一个来源挂住（不理会取消）不拖住别的来源与下一轮；取消信号传给了它的流', async () => {
  const one = notice(1), two = notice(2, { from: R2, gateway: G2 });
  const t1 = setup([one, two], { modelsTimeoutMs: 50 });
  let hung = null;
  t1.coda.models[uuid(301)] = call => { hung = call.signal; return new Promise(() => {}); };
  t1.coda.models[uuid(302)] = ['claude-b'];
  const started = performance.now();
  assert.deepEqual(await listed(t1), [idOf(two, 'claude-b')]);
  assert.ok(performance.now() - started < 2000);
  assert.equal(hung.aborted, true, '截止后取消传下去');
  t1.coda.models[uuid(301)] = ['claude-a'];
  assert.deepEqual((await listed(t1)).sort(), [idOf(one, 'claude-a'), idOf(two, 'claude-b')].sort(), '下一轮照常');
});

test('截断的通知列表不按缺席删除：先读全、后读到截断快照，型号都还在并报 truncated；再读全时缺席的才移除', async () => {
  const one = notice(1), two = notice(2, { from: R2, gateway: G2 });
  const t1 = setup([one, two]);
  Object.assign(t1.coda.models, { [uuid(301)]: ['claude-a'], [uuid(302)]: ['claude-b'] });
  const both = [idOf(one, 'claude-a'), idOf(two, 'claude-b')].sort();
  assert.deepEqual((await listed(t1)).sort(), both);
  Object.assign(t1.state, { received: [one], truncated: true });
  const cut = await t1.proxy.catalog({}, ROUTER);
  assert.equal(cut.truncated, true);
  assert.deepEqual(cut.leaves.flatMap(leaf => leaf.models.map(model => model.id)).sort(), both);
  t1.coda.answer = () => Response.json({ type: 'message' });
  assert.equal((await post(t1, '/messages', idOf(two, 'claude-b'))).status, 200);
  t1.state.truncated = false;
  assert.deepEqual(await listed(t1), [idOf(one, 'claude-a')]);
});
