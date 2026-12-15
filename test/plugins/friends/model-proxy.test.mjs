// 好友机 D 的模型分享本机代理（lib/model-proxy.mjs）：真实的回环 HTTP 服务，替身 Coda 的 coda/accord@1 `friend` 流扮演网关 B。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { MODEL_PROVIDER, createModelProxy, sourceTag } from '../../../plugins/friends/lib/model-proxy.mjs';
import { MODEL_SHARE } from '../../../plugins/friends/lib/model-share.mjs';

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
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const notice = (n, { from = R1, gateway = G1, sourceName = `S${n}` } = {}) => ({
  v: 1, issuerRoot: from, grantId: `grant-${n}`, holder: uuid(100 + n), source: uuid(200 + n), capability: 'model-use', sourceName, bridge: uuid(300 + n),
  from, gateway, channel: { node: 'n1', peerNode: null },
});
// 第 n 个来源（签发人 from）上型号 upstream 对外的 ID。
const idOf = (n, upstream, from = R1) => `${sourceTag({ from, source: uuid(200 + n) })}/${upstream}`;
const fail = (code, message = code) => Object.assign(new Error(message), { code, effects: 'none' });
const sse = ['event: message_start\ndata: {"type":"message_start"}\n\n', 'event: message_stop\ndata: {"type":"message_stop"}\n\n'];
const page = ids => ({ data: ids.map(id => ({ type: 'model', id, display_name: id.toUpperCase() })), has_more: false });

// `models`：桥记录 ID → 上游型号（一页读完），或 `call => Response`（可抛错、可永不答）；`answer(call)` 给 POST 的应答；`opened` 记下每次开流。
function fakeCoda() {
  const fake = { models: {}, answer: null, opened: [], handles: [] };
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
    error: fail,
    modelServices: {
      registerLocal(id, entry) {
        const handle = { id, ...entry, updates: [], disposed: false, update(next) { this.updates.push(next); Object.assign(this, next); }, dispose() { this.disposed = true; } };
        fake.handles.push(handle);
        return handle;
      },
    },
  });
  return fake;
}

async function setup(t, received, options = {}) {
  const coda = fakeCoda(), logs = [], ticks = [];
  const state = { received, truncated: false, listed: 0 };
  const proxy = createModelProxy(coda, {
    list: async () => { state.listed++; return { received: structuredClone(state.received), truncated: state.truncated }; }, log: text => logs.push(text),
    timers: { setInterval: (fn, ms) => { ticks.push([fn, ms]); return null; }, clearInterval() {} }, ...options,
  });
  t.after(() => proxy.stop());
  await proxy.start();
  const [handle] = coda.handles;
  return { coda, proxy, logs, state, handle, url: handle.url, ticks };
}
const models = async url => (await (await fetch(`${url}/v1/models`)).json()).data.map(model => model.id);
const post = (url, path, model, { headers = {}, body = {} } = {}) => fetch(`${url}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model, max_tokens: 8, messages: [], ...body }),
});
const posts = coda => coda.opened.filter(call => call.path !== '/models');

test('清单：模型服务 friend 是 anthropic-messages、scope local、ownerOnly；API Level 78；代理不声明好友入站', () => {
  assert.deepEqual(manifest.contributes.modelProviders, [{ id: MODEL_PROVIDER, title: '好友分享的模型', api: 'anthropic-messages', scope: 'local', ownerOnly: true }]);
  assert.equal(manifest.engines.coda, 78);
  assert.deepEqual(manifest.contributes.friendStreams.map(one => one.kind),
    ['friends/session-share@1', MODEL_SHARE, 'coda/agent-runtime-gateway@1', 'coda/agent-runtime@1', 'friends/agent-bridge@1'], '好友入站只有原来这些（B 的桥是 use）');
});

test('登记：回环随机端口，启动时不读通知、先按空集合登记，每 15 秒对齐；型号集合进 revision', async t => {
  const t1 = await setup(t, [notice(1)]);
  assert.equal(t1.handle.id, MODEL_PROVIDER);
  assert.equal(t1.state.listed, 0);
  assert.deepEqual(t1.ticks.map(([, ms]) => ms), [15_000]);
  assert.match(t1.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const empty = t1.handle.revision;
  t1.coda.models[uuid(301)] = ['claude-a'];
  assert.deepEqual(await models(t1.url), [idOf(1, 'claude-a')]);
  assert.notEqual(t1.handle.revision, empty, '型号集合变了 revision 跟着变');
  const before = t1.handle.updates.length;
  await models(t1.url);
  assert.equal(t1.handle.updates.length, before, '没变就不刷新');
});

test('/models：每个型号都带来源标识（签发人根 + 来源记录派生，不随显示名变），同名型号各自成条；Anthropic 列表格式；只走签通知的网关', async t => {
  const t1 = await setup(t, [notice(1, { sourceName: 'Alpha' }), notice(2, { sourceName: 'Beta' }), notice(3, { from: R2, gateway: G2, sourceName: 'Beta' })]);
  Object.assign(t1.coda.models, { [uuid(301)]: ['claude-a', 'claude-shared'], [uuid(302)]: ['claude-b', 'claude-shared'], [uuid(303)]: ['claude-shared'] });
  const response = await fetch(`${t1.url}/models`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body.data.map(model => model.id).sort(), [idOf(1, 'claude-a'), idOf(1, 'claude-shared'), idOf(2, 'claude-b'), idOf(2, 'claude-shared'), idOf(3, 'claude-shared', R2)].sort());
  assert.equal(new Set([idOf(1, 'x'), idOf(2, 'x'), idOf(3, 'x', R2), idOf(1, 'x', R2)].map(id => id.split('/')[0])).size, 4, '签发人或来源不同，标识就不同');
  assert.deepEqual(body.data.find(model => model.id === idOf(1, 'claude-a')), { type: 'model', id: idOf(1, 'claude-a'), display_name: 'CLAUDE-A（Alpha）' });
  assert.equal(body.has_more, false);
  assert.deepEqual(t1.coda.opened.map(({ node, kind, bridge, stream, path, method, params }) => [node, kind, bridge, stream, path, method, params]).sort(), [
    ['n1', MODEL_SHARE, uuid(301), 'streams/use', '/models', 'GET', { holder: uuid(101), source: uuid(201), limit: '1000' }],
    ['n1', MODEL_SHARE, uuid(302), 'streams/use', '/models', 'GET', { holder: uuid(102), source: uuid(202), limit: '1000' }],
    ['n2', MODEL_SHARE, uuid(303), 'streams/use', '/models', 'GET', { holder: uuid(103), source: uuid(203), limit: '1000' }],
  ]);
  // 显示名改了 ID 不变。
  t1.state.received = [notice(1, { sourceName: '改名了' }), notice(2, { sourceName: 'Beta' }), notice(3, { from: R2, gateway: G2, sourceName: 'Beta' })];
  assert.ok((await models(t1.url)).includes(idOf(1, 'claude-a')));
  // 型号改回上游原 ID 发给它那个来源；不带来源标识的原 ID 不认。
  t1.coda.answer = () => Response.json({ type: 'message' });
  assert.equal((await post(t1.url, '/v1/messages', idOf(1, 'claude-shared'))).status, 200);
  const sent = t1.coda.opened.at(-1);
  assert.deepEqual([sent.bridge, sent.params.source, JSON.parse(sent.text).model], [uuid(301), uuid(201), 'claude-shared']);
  assert.equal((await post(t1.url, '/v1/messages', 'claude-a')).status, 404);
});

test('/messages：剥本地鉴权头、保留 anthropic-beta，请求体只换型号，查询参数照转；SSE 逐块透传，Retry-After 带回；不通的通道换下一条', async t => {
  const t1 = await setup(t, [notice(1)]);
  t1.coda.models[uuid(301)] = ['claude-a'];
  await models(t1.url);
  let release, push;
  t1.coda.answer = call => {
    if (call.node === 'n1') throw fail('peer_offline');
    const body = new ReadableStream({ start(controller) { push = controller; controller.enqueue(new TextEncoder().encode(sse[0])); } });
    new Promise(resolve => { release = resolve; }).then(() => { push.enqueue(new TextEncoder().encode(sse[1])); push.close(); });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  t1.coda.opened.length = 0;
  const headers = { authorization: 'Bearer LOCAL-TOKEN', 'x-api-key': 'LOCAL-KEY', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14', accept: 'text/event-stream' };
  const response = await post(t1.url, '/v1/messages?beta=true', idOf(1, 'claude-a'), { headers, body: { stream: true } });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), sse[0], '第一块在上游收尾前就到');
  release();
  let rest = '';
  for (let next = await reader.read(); !next.done; next = await reader.read()) rest += new TextDecoder().decode(next.value);
  assert.equal(rest, sse[1]);
  assert.deepEqual(t1.coda.opened.map(call => call.node), ['n1', 'n0'], '新的通道没打通，换旧的');
  const sent = t1.coda.opened.at(-1);
  assert.deepEqual([sent.method, sent.path, sent.bridge], ['POST', '/messages', uuid(301)]);
  assert.deepEqual(sent.params, { holder: uuid(101), source: uuid(201), beta: 'true' });
  assert.deepEqual(sent.headers, { 'content-type': 'application/json', accept: 'text/event-stream', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14' });
  assert.ok(!JSON.stringify(sent).includes('LOCAL-'), '本地鉴权头不出机');
  assert.equal(sent.text, JSON.stringify({ model: 'claude-a', max_tokens: 8, messages: [], stream: true }), '请求体只换了型号');

  t1.coda.answer = () => Response.json({ type: 'error', error: { type: 'rate_limit_error', message: 'slow' } }, { status: 429, headers: { 'retry-after': '17' } });
  const limited = await post(t1.url, '/v1/messages', idOf(1, 'claude-a'));
  assert.deepEqual([limited.status, limited.headers.get('retry-after'), (await limited.json()).error.type], [429, '17', 'rate_limit_error']);
});

test('count_tokens：转到 POST /messages/count_tokens，应答原样', async t => {
  const t1 = await setup(t, [notice(1)]);
  t1.coda.models[uuid(301)] = ['claude-a'];
  await models(t1.url);
  t1.coda.answer = () => Response.json({ input_tokens: 42 });
  const response = await post(t1.url, '/v1/messages/count_tokens', idOf(1, 'claude-a'));
  assert.deepEqual([response.status, await response.json()], [200, { input_tokens: 42 }]);
  assert.deepEqual([t1.coda.opened.at(-1).method, t1.coda.opened.at(-1).path], ['POST', '/messages/count_tokens']);
});

test('两个 POST 只改顶层 model 的值，其余原文逐字节照发：大整数、嵌套的同名 model、转义、空白、非 ASCII 都不动', async t => {
  const t1 = await setup(t, [notice(1)]);
  t1.coda.models[uuid(301)] = ['claude-a'];
  await models(t1.url);
  t1.coda.answer = () => Response.json({ ok: true });
  const id = idOf(1, 'claude-a');
  const raw = (model, value) => `{ "max_tokens" : 9007199254740993,"temperature":1.50,\n  "metadata":{"model":"keep-me","nested":{"model":["x",{"model":1e400}]}},\n`
    + `  "mo\\u0064el_hint":"model","messages":[{"role":"user","content":"引用 \\"model\\": \\"${model}\\" }"}],\t"model"  :  ${value} , "tail":[1,2.0,-0e0,true,null]}`;
  for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
    const sent = raw(id, JSON.stringify(id));
    const response = await fetch(`${t1.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: sent });
    assert.equal(response.status, 200, path);
    assert.equal(t1.coda.opened.at(-1).text, raw(id, '"claude-a"'), path);
  }
});

test('错误：未知型号 404；持有机 forbidden 403 型号留着，revoked 403 并从 /models 移除；网关都不通、持有机连不上 503；全是 Anthropic 错误体', async t => {
  const t1 = await setup(t, [notice(1), notice(2, { from: R2, gateway: G2 })]);
  Object.assign(t1.coda.models, { [uuid(301)]: ['claude-a'], [uuid(302)]: ['claude-b'] });
  await models(t1.url);
  const A = idOf(1, 'claude-a'), B = idOf(2, 'claude-b', R2);
  const check = async (model, status, type, text) => {
    const response = await post(t1.url, '/v1/messages', model);
    const body = await response.json();
    assert.deepEqual([response.status, body.type, body.error.type], [status, 'error', type], model);
    if (text) assert.equal(body.error.message, text);
  };
  await check('claude-zzz', 404, 'not_found_error');
  t1.coda.answer = () => { throw fail('forbidden'); };
  await check(A, 403, 'permission_error', '这个模型的分享已撤销或你无权使用');
  assert.deepEqual((await models(t1.url)).sort(), [A, B].sort());
  t1.coda.answer = () => { throw fail('service_unavailable'); };
  await check(A, 503, 'api_error');
  t1.coda.answer = () => { throw fail('holder_offline'); };
  await check(B, 503, 'api_error');
  const before = t1.handle.revision;
  t1.coda.answer = () => { throw fail('revoked'); };
  await check(A, 403, 'permission_error', '这个模型的分享已撤销或你无权使用');
  assert.notEqual(t1.handle.revision, before, '撤销后 revision 变');
  t1.coda.opened.length = 0;
  assert.deepEqual(await models(t1.url), [B], '持有机答已撤销的不再列，也不再去问它');
  assert.ok(!t1.coda.opened.some(call => call.bridge === uuid(301)));
  await check(A, 404, 'not_found_error');
});

test('通知撤回：完整列表里缺席，定时对齐后型号从 /models 消失、revision 变，再调 404', async t => {
  const t1 = await setup(t, [notice(1), notice(2, { from: R2, gateway: G2 })]);
  Object.assign(t1.coda.models, { [uuid(301)]: ['claude-a'], [uuid(302)]: ['claude-b'] });
  await models(t1.url);
  const before = t1.handle.revision;
  t1.state.received = [notice(1)];
  t1.ticks[0][0]();
  await t1.proxy.sync();
  assert.notEqual(t1.handle.revision, before);
  assert.deepEqual(await models(t1.url), [idOf(1, 'claude-a')]);
  t1.coda.answer = () => Response.json({ type: 'message' });
  assert.equal((await post(t1.url, '/v1/messages', idOf(2, 'claude-b', R2))).status, 404);
});

test('ID 不改绑：来源撤回后另一好友的来源出现同名型号，旧 ID 仍答 404，请求不发往新来源', async t => {
  const t1 = await setup(t, [notice(1)]);
  t1.coda.models[uuid(301)] = ['claude-x'];
  const old = idOf(1, 'claude-x');
  assert.deepEqual(await models(t1.url), [old]);
  t1.coda.answer = () => Response.json({ type: 'message' });
  assert.equal((await post(t1.url, '/v1/messages', old)).status, 200);
  t1.state.received = [notice(2, { from: R2, gateway: G2 })];
  t1.coda.models[uuid(302)] = ['claude-x'];
  assert.deepEqual(await models(t1.url), [idOf(2, 'claude-x', R2)]);
  const sent = posts(t1.coda).length;
  const response = await post(t1.url, '/v1/messages', old);
  assert.deepEqual([response.status, (await response.json()).error.type], [404, 'not_found_error']);
  assert.equal(posts(t1.coda).length, sent, '没有请求发往任何来源');
});

test('读取失败与有效空列表分开：非 2xx、形状不对、超时、通道不通都沿用上次的快照，没有快照就不列；只有有效的空列表才清空', async t => {
  const t1 = await setup(t, [notice(1)], { modelsTimeoutMs: 50 });
  const A = idOf(1, 'claude-a');
  t1.coda.models[uuid(301)] = ['claude-a'];
  assert.deepEqual(await models(t1.url), [A]);
  const failures = [
    () => Response.json({ type: 'error', error: { type: 'api_error' } }, { status: 500 }),
    () => Response.json({ data: 'nope' }),
    () => Response.json({ data: [{ type: 'model' }], has_more: false }),
    () => new Promise(() => {}),
    () => { throw fail('peer_offline'); },
  ];
  for (const one of failures) {
    t1.coda.models[uuid(301)] = one;
    assert.deepEqual(await models(t1.url), [A], String(one));
  }
  assert.ok(t1.logs.some(line => line.includes('沿用上次的')));
  // 新来的来源第一次就读失败：暂不可用，不当空列表；之后读成才列出。
  t1.state.received = [notice(1), notice(2, { from: R2, gateway: G2 })];
  t1.coda.models[uuid(302)] = () => Response.json({}, { status: 502 });
  t1.coda.models[uuid(301)] = ['claude-a'];
  assert.deepEqual(await models(t1.url), [A]);
  assert.ok(t1.logs.some(line => line.includes('暂不可用')));
  t1.coda.answer = () => Response.json({ type: 'message' });
  assert.equal((await post(t1.url, '/v1/messages', idOf(2, 'claude-b', R2))).status, 404);
  t1.coda.models[uuid(302)] = ['claude-b'];
  assert.deepEqual((await models(t1.url)).sort(), [A, idOf(2, 'claude-b', R2)].sort());
  // 有效的空列表：这个来源此刻确实没有型号。
  t1.coda.models[uuid(301)] = [];
  assert.deepEqual(await models(t1.url), [idOf(2, 'claude-b', R2)]);
});

test('翻页：按 has_more / last_id 带 after_id 读完两页；到页数上限或游标异常算未读全，保留读到的与上次的', async t => {
  const t1 = await setup(t, [notice(1)]);
  t1.coda.models[uuid(301)] = call => call.params.after_id === 'claude-b'
    ? Response.json(page(['claude-c']))
    : Response.json({ ...page(['claude-a', 'claude-b']), has_more: true, first_id: 'claude-a', last_id: 'claude-b' });
  t1.coda.opened.length = 0;
  assert.deepEqual(await models(t1.url), ['claude-a', 'claude-b', 'claude-c'].map(id => idOf(1, id)));
  assert.deepEqual(t1.coda.opened.map(call => call.params), [
    { holder: uuid(101), source: uuid(201), limit: '1000' },
    { holder: uuid(101), source: uuid(201), limit: '1000', after_id: 'claude-b' },
  ]);
  // 游标异常：has_more 却没有 last_id。读到的 claude-a 留着，上次的 claude-b、claude-c 也留着。
  t1.coda.models[uuid(301)] = () => Response.json({ ...page(['claude-a']), has_more: true });
  assert.deepEqual(await models(t1.url), ['claude-a', 'claude-b', 'claude-c'].map(id => idOf(1, id)));
  assert.ok(t1.logs.some(line => line.includes('没读全')));
  // 页数上限：每页都说还有，读满 10 页就停。
  let n = 0;
  t1.coda.models[uuid(301)] = () => { n++; return Response.json({ ...page([`m${n}`]), has_more: true, last_id: `m${n}` }); };
  const listed = await models(t1.url);
  assert.equal(n, 10);
  assert.deepEqual(listed, [...Array.from({ length: 10 }, (_, i) => `m${i + 1}`), 'claude-a', 'claude-b', 'claude-c'].map(id => idOf(1, id)));
});

test('截止时间：一个来源挂住（不理会取消）不拖住别的来源与下一轮；取消信号传给了它的流', async t => {
  const t1 = await setup(t, [notice(1), notice(2, { from: R2, gateway: G2 })], { modelsTimeoutMs: 50 });
  let hung = null;
  t1.coda.models[uuid(301)] = call => { hung = call.signal; return new Promise(() => {}); };
  t1.coda.models[uuid(302)] = ['claude-b'];
  const started = performance.now();
  assert.deepEqual(await models(t1.url), [idOf(2, 'claude-b', R2)]);
  assert.ok(performance.now() - started < 2000);
  assert.equal(hung.aborted, true, '截止后取消传下去');
  t1.coda.models[uuid(301)] = ['claude-a'];
  assert.deepEqual((await models(t1.url)).sort(), [idOf(1, 'claude-a'), idOf(2, 'claude-b', R2)].sort(), '下一轮照常');
});

test('截断的通知列表不按缺席删除：先读全、后读到截断快照，型号都还在；再读全时缺席的才移除', async t => {
  const t1 = await setup(t, [notice(1), notice(2, { from: R2, gateway: G2 })]);
  Object.assign(t1.coda.models, { [uuid(301)]: ['claude-a'], [uuid(302)]: ['claude-b'] });
  const both = [idOf(1, 'claude-a'), idOf(2, 'claude-b', R2)].sort();
  assert.deepEqual((await models(t1.url)).sort(), both);
  Object.assign(t1.state, { received: [notice(1)], truncated: true });
  await t1.proxy.sync();
  assert.deepEqual((await models(t1.url)).sort(), both);
  t1.coda.answer = () => Response.json({ type: 'message' });
  assert.equal((await post(t1.url, '/v1/messages', idOf(2, 'claude-b', R2))).status, 200);
  t1.state.truncated = false;
  await t1.proxy.sync();
  assert.deepEqual(await models(t1.url), [idOf(1, 'claude-a')]);
});

test('stop：撤下登记、关掉端口；端口还没开好就停的，开好后补关、不登记', async t => {
  const t1 = await setup(t, []);
  t1.proxy.stop();
  assert.equal(t1.handle.disposed, true);
  await assert.rejects(fetch(`${t1.url}/v1/models`));
  const coda = fakeCoda(), early = createModelProxy(coda, { list: async () => ({ received: [], truncated: false }), timers: { setInterval: () => null, clearInterval() {} } });
  const starting = early.start();
  early.stop();
  await starting;
  assert.deepEqual(coda.handles, []);
});
