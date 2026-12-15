// 好友模型分享（lib/model-share.mjs）：网关 B 的模型桥（friends/model-share@1 的 use 流）与发现通知 friends/model-use-notice（v2，兼容 v1）。
// 替身 Coda 记下每一次调用：桥只许 openStream（不读写任何授权或用量）；通知经真实网关的机器钥匙直签入口发布。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGateway } from '../../../plugins/friends/lib/gateway.mjs';
import { KIND_MODEL_USE_NOTICE, MODEL_SHARE, MODEL_SOURCE, ROUTER_MISSING, createModelShare, normalizeNotice, noticeOk } from '../../../plugins/friends/lib/model-share.mjs';
import { checkKind } from '../../../plugins/friends/lib/outbox.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
const ACCORD = 'coda/accord@1';
const key = c => `ed25519:${c.repeat(64)}`;
// 本机（网关 B）：作者 ROOT（签发人根身份），机器钥匙 BM。F1 是带个人证书的已互认好友（机器 F1M），F2 是裸机器绑定，F4 冲突。
const ROOT = key('c'), BM = key('f'), F1 = key('1'), F1M = key('a'), F2 = key('2'), F2M = key('b'), F4 = key('4'), F4M = key('e'), F5 = key('5'), F5M = key('6');
const FRIENDS = [
  { node: 'n1', author: F1, bound: true, machine: F1M, certified: true, updatedAt: 1, peerNode: 'p1' },
  { node: 'n2', author: F2, bound: true, machine: F2M, certified: false, updatedAt: 1 },
  { node: 'n4', author: F4, bound: true, machine: F4M, certified: true, conflict: { reason: 'x' }, updatedAt: 1 },
  { node: 'n5', author: F5, bound: true, machine: F5M, certified: true, updatedAt: 1 },
];
const HOLDER = '9f0c0a9e-6d0b-4a4c-9a36-0c4b8ae7e0d1', SOURCE = '3b8e1c52-1f0a-4f6e-9d7c-2a5b8c9d0e1f', BRIDGE = '7d2a4c1e-0b3f-4a5d-8e6c-1f2a3b4c5d6e';
const GRANT = 'grant-model-1', TARGET = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f';
const CHAT = 'openai-completions', RESPONSES = 'openai-responses', ANTHROPIC = 'anthropic-messages';
const fail = (code, message) => Object.assign(new Error(message), { code, effects: 'none' });

// `plugins` 是本机 coda/plugin@1 的记录：默认装着带 friend-use 流的 model-router 0.6.0。
function fakeCoda({ certificate = { root: ROOT, active: true }, machine = BM, plugins = [{ id: 'model-router', spec: { name: '模型管理与路由', version: '0.6.0' } }] } = {}) {
  const fake = { certificate, machine, plugins, records: [], calls: [], opened: [], answers: [], published: [] };
  const accord = () => ({ kind: ACCORD, id: 'local', local: true, spec: { author: ROOT }, status: { friends: structuredClone(FRIENDS), certificate: fake.certificate && { ...fake.certificate, key: fake.machine } } });
  Object.assign(fake, {
    get: async ref => { fake.calls.push(['get', ref.kind]); if (ref.kind === ACCORD) return accord(); throw fail('not_found', '没有'); },
    list: async (kind, filter) => { fake.calls.push(['list', kind]); assert.deepEqual([kind, filter], ['coda/plugin@1', { scope: 'local' }]); return structuredClone(fake.plugins); },
    query: async (ref, operation, input) => {
      fake.calls.push(['query', ref.kind, operation]);
      assert.deepEqual([ref.kind, operation], [ACCORD, 'records']);
      const rows = fake.records.filter(r => r.kind === input.kind && (input.author === undefined || r.author === input.author) && (input.id === undefined || r.id === input.id));
      return { records: structuredClone(rows), truncated: false };
    },
    call: async (ref, operation, input) => {
      fake.calls.push(['call', ref.kind, operation]);
      assert.deepEqual([ref.kind, operation], [ACCORD, 'publish']);
      assert.equal(input.signer, 'machine');
      assert.equal(input.expectAuthor, fake.machine);
      fake.published.push(structuredClone(input));
      fake.records = fake.records.filter(r => !(r.author === fake.machine && r.kind === input.kind && r.id === input.id));
      fake.records.push({ author: fake.machine, kind: input.kind, id: input.id, version: 1, body: structuredClone(input.body), audience: [...input.audience], local: true });
      return { author: fake.machine, version: 1 };
    },
    put: async (ref, value) => { fake.calls.push(['put', ref.kind, ref.key]); return { kind: ref.kind, id: BRIDGE, spec: value.spec }; },
    watch: async () => ({ dispose() {} }),
    handle: () => ({ dispose() {} }),
    openStream: async (ref, name, options) => {
      fake.opened.push({ ref, name, options });
      const answer = fake.answers.shift();
      return typeof answer === 'function' ? answer() : answer ?? new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
    error: (code, message) => fail(code, message),
  });
  return fake;
}

async function setup(options) {
  const dir = await mkdtemp(join(tmpdir(), 'model-share-'));
  const coda = fakeCoda(options);
  const gateway = createGateway(coda, dir);
  const models = createModelShare(coda, { signNotice: gateway.signSessionRead, retractNotice: gateway.retractSessionRead, pages: gateway.pages });
  await models.start();
  coda.calls.length = 0;
  return { coda, models, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

// 普通好友入站：caller.friend 不带 rootAuthor（宿主委托时自己从已验证的入站上下文取）。
const FRIEND = { caller: { friend: { author: F1, channel: 'node:p1', scope: 'tailnet/x', machine: F1M, bindingAuthor: F1 } }, signal: AbortSignal.timeout(5000) };
const locate = (more = '') => `holder=${HOLDER}&source=${SOURCE}${more}`;
const request = (path, { method = 'POST', headers = {}, body } = {}) => new Request(`http://friends.local${path}`, {
  method, headers, ...(method === 'POST' ? { body: body ?? JSON.stringify({ model: 'claude-x' }) } : {}),
});

test('清单：friends/model-share@1 的 use 流对好友开放，通知种类保留，model-router/source@1 只是可选的读', () => {
  const protocol = manifest.contributes.protocols.find(one => one.name === MODEL_SHARE);
  assert.equal(protocol.streams.use.shape, 'http');
  assert.ok(manifest.contributes.protocolImplementations.includes(MODEL_SHARE));
  assert.deepEqual(manifest.contributes.friendStreams.find(one => one.kind === MODEL_SHARE), { kind: MODEL_SHARE, streams: ['use'] });
  assert.ok(manifest.contributes.reservedAccordKinds.includes(KIND_MODEL_USE_NOTICE));
  assert.deepEqual(manifest.optionalUses[MODEL_SOURCE], ['read']);
  assert.equal(manifest.uses[MODEL_SOURCE], undefined);
});

test('桥：B 上一条稳定记录（key local）', async () => {
  const coda = fakeCoda();
  assert.equal((await createModelShare(coda, {}).start()).id, BRIDGE);
  assert.deepEqual(coda.calls, [['put', MODEL_SHARE, 'local']]);
});

test('桥：拒绝非好友、认不出的目标、非 friend-use、缺或畸形的定位参数、目标协议不放行的路径与错方法，都不开流', async () => {
  const t = await setup();
  try {
    await assert.rejects(t.models.use(request(`/messages?${locate()}`), { caller: { local: true }, signal: AbortSignal.timeout(5000) }), error => error.code === 'forbidden');
    await assert.rejects(t.models.use(request(`/messages?${locate()}`), { caller: { plugin: 'x', delegatedFriend: { rootAuthor: F1 } }, signal: AbortSignal.timeout(5000) }), error => error.code === 'forbidden');
    const native = (kind, more = '') => `holder=${HOLDER}&kind=${kind}&id=${TARGET}${more}`;
    const cases = [
      [`/messages?${locate('&stream=direct')}`, 'POST', 400],
      [`/messages?${locate('&kind=coda/agent@1')}`, 'POST', 400],
      [`/messages?${locate(`&kind=${ANTHROPIC}`)}`, 'POST', 400],
      [`/messages?${locate(`&id=${TARGET}`)}`, 'POST', 400],
      [`/messages?${native('coda/agent@1')}`, 'POST', 400],
      [`/messages?holder=${HOLDER}&id=${TARGET}`, 'POST', 400],
      [`/messages?${native(ANTHROPIC, '&stream=direct')}`, 'POST', 400],
      [`/messages?holder=${HOLDER}&kind=${ANTHROPIC}&id=not-a-uuid`, 'POST', 400],
      [`/messages?kind=${ANTHROPIC}&id=${TARGET}`, 'POST', 400],
      [`/messages?source=${SOURCE}`, 'POST', 400],
      [`/messages?holder=${HOLDER}`, 'POST', 400],
      [`/messages?holder=not-a-machine&source=${SOURCE}`, 'POST', 400],
      [`/messages?holder=${HOLDER}&source=../x`, 'POST', 400],
      [`/messages/batches?${locate()}`, 'POST', 400],
      [`/complete?${locate()}`, 'POST', 400],
      [`/v1/messages?${locate()}`, 'POST', 400],
      [`/models/claude?${locate()}`, 'GET', 400],
      [`/messages?${locate()}`, 'GET', 405],
      [`/models?${locate()}`, 'POST', 405],
      [`/messages/count_tokens?${locate()}`, 'GET', 405],
      [`/chat/completions?${locate()}`, 'POST', 400],
      [`/messages?${native(CHAT)}`, 'POST', 400],
      [`/responses?${native(CHAT)}`, 'POST', 400],
      [`/chat/completions?${native(CHAT)}`, 'GET', 405],
      [`/chat/completions?${native(RESPONSES)}`, 'POST', 400],
      [`/messages?${native(RESPONSES)}`, 'POST', 400],
      [`/responses?${native(RESPONSES)}`, 'GET', 405],
      [`/chat/completions?${native(ANTHROPIC)}`, 'POST', 400],
      [`/v1/messages?${native(ANTHROPIC)}`, 'POST', 400],
    ];
    for (const [path, method, status] of cases) {
      const response = await t.models.use(request(path, { method }), FRIEND);
      assert.equal(response.status, status, `${method} ${path}`);
      const body = await response.json();
      assert.ok(body.type === 'error' || typeof body.error?.message === 'string', `${method} ${path}`);
      assert.equal(body.type === 'error', !/kind=openai-/.test(path), `错误体按目标协议的形状：${path}`);
    }
    assert.deepEqual(t.coda.opened, []);
  } finally { await t.cleanup(); }
});

test('桥：三种原生接口与旧来源记录各按协议放行，以 delegateFriend 交给持有机的 friend-use；定位参数剥离、其余查询参数照转；不带调用方鉴权头；不读写任何授权或用量状态', async () => {
  const t = await setup();
  try {
    const headers = { authorization: 'Bearer EVIL', 'x-api-key': 'EVIL', cookie: 'a=EVIL', 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'tools-2024-04-04', accept: 'text/event-stream' };
    const native = kind => `holder=${HOLDER}&kind=${kind}&id=${TARGET}`;
    const allowed = [
      [CHAT, '/models', 'GET', native(CHAT)], [CHAT, '/chat/completions', 'POST', native(CHAT)],
      [RESPONSES, '/models', 'GET', native(RESPONSES)], [RESPONSES, '/responses', 'POST', native(RESPONSES)],
      [ANTHROPIC, '/messages', 'POST', native(ANTHROPIC)], [ANTHROPIC, '/messages/count_tokens', 'POST', native(ANTHROPIC)], [ANTHROPIC, '/models', 'GET', native(ANTHROPIC)],
      [MODEL_SOURCE, '/messages', 'POST', locate()], [MODEL_SOURCE, '/messages/count_tokens', 'POST', locate(`&kind=${MODEL_SOURCE}&stream=friend-use`)], [MODEL_SOURCE, '/models', 'GET', locate()],
      [MODEL_SOURCE, '/messages', 'POST', `holder=${HOLDER}&kind=${MODEL_SOURCE}&id=${SOURCE}`],
    ];
    for (const [, path, method, query] of allowed)
      assert.equal((await t.models.use(request(`${path}?${query}${method === 'GET' ? '&limit=100' : ''}`, { method, headers }), FRIEND)).status, 200, `${method} ${path}?${query}`);
    assert.deepEqual(t.coda.opened.map(({ ref, name, options: { method, suffix, search, delegateFriend } }) => [ref, name, method, suffix, search, delegateFriend]),
      allowed.map(([kind, path, method]) => [{ kind, id: kind === MODEL_SOURCE ? SOURCE : TARGET }, 'friend-use', method, path, method === 'GET' ? '?limit=100' : '', HOLDER]));
    for (const { options } of t.coda.opened) {
      assert.deepEqual(options.headers, { 'content-type': 'application/json', accept: 'text/event-stream', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'tools-2024-04-04' });
      assert.ok(!JSON.stringify(options.headers).includes('EVIL'));
      assert.equal(options.method === 'GET', options.body === undefined, 'GET 不带请求体');
    }
    assert.equal(await new Response(t.coda.opened[1].options.body).text(), JSON.stringify({ model: 'claude-x' }), '请求体原样');
    assert.deepEqual(t.coda.calls, [], '桥不读 Accord、不查授权、不写任何记录');
  } finally { await t.cleanup(); }
});

test('桥：SSE 逐块透传，第一块在上游收尾前就到；状态码与 Retry-After 原样带回', async () => {
  const t = await setup();
  try {
    const chunks = ['event: message_start\ndata: {"type":"message_start"}\n\n', 'event: message_stop\ndata: {"type":"message_stop"}\n\n'];
    let release, push;
    const gate = new Promise(resolve => { release = resolve; });
    const body = new ReadableStream({ start(controller) { push = controller; controller.enqueue(new TextEncoder().encode(chunks[0])); } });
    gate.then(() => { push.enqueue(new TextEncoder().encode(chunks[1])); push.close(); });
    t.coda.answers.push(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const response = await t.models.use(request(`/messages?${locate()}`, { body: JSON.stringify({ model: 'claude-x', stream: true }) }), FRIEND);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    const reader = response.body.getReader(), first = await reader.read();
    assert.equal(new TextDecoder().decode(first.value), chunks[0]);
    release();
    let rest = '';
    for (let next = await reader.read(); !next.done; next = await reader.read()) rest += new TextDecoder().decode(next.value);
    assert.equal(rest, chunks[1]);
    t.coda.answers.push(Response.json({ type: 'error', error: { type: 'rate_limit_error' } }, { status: 429, headers: { 'retry-after': '17' } }));
    const limited = await t.models.use(request(`/messages?${locate()}`), FRIEND);
    assert.deepEqual([limited.status, limited.headers.get('retry-after')], [429, '17']);
  } finally { await t.cleanup(); }
});

test('桥：持有机连不上答 holder_offline；持有机的准入拒绝（forbidden、revoked）原样抛回', async () => {
  const t = await setup();
  try {
    t.coda.answers.push(() => { throw fail('peer_offline', 'A 离线'); }, () => { throw fail('forbidden', '没有授权'); }, () => { throw fail('revoked', '已撤销'); });
    await assert.rejects(t.models.use(request(`/messages?${locate()}`), FRIEND), error => error.code === 'holder_offline');
    await assert.rejects(t.models.use(request(`/messages?${locate()}`), FRIEND), error => error.code === 'forbidden');
    await assert.rejects(t.models.use(request(`/messages?${locate()}`), FRIEND), error => error.code === 'revoked');
  } finally { await t.cleanup(); }
});

const LEGACY = { kind: MODEL_SOURCE, id: SOURCE, holder: HOLDER };
const announce = (models, more = {}) => models.announce({ grantId: GRANT, api: ANTHROPIC, target: LEGACY, displayName: 'Claude 主力', friend: F1, ...more });
const BODY = { v: 2, issuerRoot: ROOT, grantId: GRANT, api: ANTHROPIC, target: LEGACY, capability: 'model-use', displayName: 'Claude 主力', bridge: BRIDGE };
const V1 = { v: 1, issuerRoot: ROOT, grantId: GRANT, holder: HOLDER, source: SOURCE, capability: 'model-use', sourceName: 'Claude 主力', bridge: BRIDGE };

test('通知：v2 载荷经机器钥匙直签，ID 即授权号，受众恰是好友根身份，带签发根、授权号、api、target、能力、显示名与桥记录；撤回保留原内容、受众为空', async () => {
  const t = await setup();
  try {
    assert.deepEqual(await announce(t.models), { grantId: GRANT, state: 'announced', bridge: BRIDGE });
    assert.deepEqual(t.coda.published, [{ kind: KIND_MODEL_USE_NOTICE, id: GRANT, body: BODY, audience: [F1], signer: 'machine', expectAuthor: BM }]);
    assert.deepEqual((await t.models.list()).announced, [{ ...BODY, to: F1 }]);
    await announce(t.models);
    assert.equal(t.coda.records.filter(r => r.id === GRANT).length, 1, '补发是同一条');
    assert.deepEqual(await t.models.unannounce({ grantId: GRANT }), { grantId: GRANT, state: 'retracted' });
    assert.deepEqual(t.coda.published.at(-1), { kind: KIND_MODEL_USE_NOTICE, id: GRANT, body: BODY, audience: [], signer: 'machine', expectAuthor: BM });
    assert.deepEqual((await t.models.list()).announced, []);
    assert.deepEqual(await t.models.unannounce({ grantId: GRANT }), { grantId: GRANT, state: 'absent' });
    assert.equal(t.coda.published.length, 3);
  } finally { await t.cleanup(); }
});

test('通知：原生接口目标不看本机 model-router；三种接口名都发，target 只取 kind、id、holder', async () => {
  const t = await setup({ plugins: [] });
  try {
    for (const api of [CHAT, RESPONSES, ANTHROPIC]) {
      await announce(t.models, { grantId: api, api, target: { kind: api, id: TARGET, holder: HOLDER, extra: 'x' } });
      assert.deepEqual(t.coda.published.at(-1).body, { ...BODY, grantId: api, api, target: { kind: api, id: TARGET, holder: HOLDER } });
    }
    assert.ok(!t.coda.calls.some(([op, kind]) => op === 'list' && kind === 'coda/plugin@1'));
  } finally { await t.cleanup(); }
});

test('通知：本机早先发的 v1 照列（规范化）、照撤（保留 v1 原内容）', async () => {
  const t = await setup();
  try {
    t.coda.records.push({ author: BM, kind: KIND_MODEL_USE_NOTICE, id: GRANT, version: 1, body: V1, audience: [F1], local: true });
    assert.deepEqual((await t.models.list()).announced, [{ ...BODY, v: 1, to: F1 }]);
    assert.deepEqual(await t.models.unannounce({ grantId: GRANT }), { grantId: GRANT, state: 'retracted' });
    assert.deepEqual(t.coda.published.at(-1).body, V1);
  } finally { await t.cleanup(); }
});

test('通知：没有个人证书、读不出机器钥匙、好友是裸机器绑定 / 冲突 / 陌生人、参数畸形都不发', async () => {
  const bare = await setup({ certificate: null });
  try { await assert.rejects(announce(bare.models), error => error.code === 'invalid_state'); } finally { await bare.cleanup(); }
  const t = await setup();
  try {
    for (const friend of [F2, F4, key('9')]) await assert.rejects(announce(t.models, { friend }), error => error.code === 'invalid_input');
    for (const more of [{ target: { ...LEGACY, holder: 'x' } }, { target: { ...LEGACY, id: '' } }, { target: null }, { displayName: '' }, { grantId: '' }, { friend: 'nobody' },
      { api: CHAT }, { api: 'gemini-generate', target: { kind: 'gemini-generate', id: TARGET, holder: HOLDER } }, { api: CHAT, target: { kind: RESPONSES, id: TARGET, holder: HOLDER } },
      { target: { kind: 'coda/agent@1', id: TARGET, holder: HOLDER } }, { holder: HOLDER, source: SOURCE, sourceName: 'x', target: undefined }])
      await assert.rejects(announce(t.models, more), error => error.code === 'invalid_input', JSON.stringify(more));
    await announce(t.models);
    t.coda.machine = null;
    await assert.rejects(t.models.unannounce({ grantId: GRANT }), error => error.code === 'invalid_state');
    assert.equal(t.coda.published.length, 1);
  } finally { await t.cleanup(); }
});

test('通用网关不能代发、代撤通知种类', () => {
  assert.throws(() => checkKind(KIND_MODEL_USE_NOTICE), error => error.code === 'invalid_input');
});

const theirs = (author, id, issuerRoot, more = {}) => ({ author, kind: KIND_MODEL_USE_NOTICE, id, version: 1, local: false, audience: [ROOT],
  body: { ...BODY, grantId: id, issuerRoot }, ...more });
const theirsV1 = (author, id, issuerRoot) => theirs(author, id, issuerRoot, { body: { ...V1, grantId: id, issuerRoot } });

test('接收：签名机器须是本机连到 issuerRoot 的个人证书通道那一头；冒名、裸机器、冲突、陌生、坏载荷、已撤、不是给我的都不列，同一（根身份, 授权号）只列一次', async () => {
  const t = await setup();
  try {
    t.coda.records.push(theirs(F5M, GRANT, F1), theirs(F1M, GRANT, F1), theirs(F1M, GRANT, F1, { version: 2 }),
      theirs(F2M, 'bare', F2), theirs(F4M, 'conflict', F4), theirs(key('8'), 'stranger', key('8')),
      theirs(F1M, 'bad-id', F1, { body: { ...BODY, grantId: 'other', issuerRoot: F1 } }),
      theirs(F1M, 'bad-cap', F1, { body: { ...BODY, grantId: 'bad-cap', issuerRoot: F1, capability: 'session-read' } }),
      theirs(F1M, 'bad-api', F1, { body: { ...BODY, grantId: 'bad-api', issuerRoot: F1, api: CHAT } }),
      theirs(F1M, 'bad-v', F1, { body: { ...BODY, grantId: 'bad-v', issuerRoot: F1, v: 3 } }),
      theirs(F1M, 'gone', F1, { audience: [] }), theirs(F1M, 'not-me', F1, { audience: [F5] }));
    const { received } = await t.models.list();
    assert.deepEqual(received, [{ ...BODY, issuerRoot: F1, from: F1, gateway: F1M, channel: { node: 'n1', peerNode: 'p1' } }]);
    assert.equal(noticeOk(theirs(F1M, GRANT, F1)), true);
    assert.equal(noticeOk({ id: GRANT, body: { ...BODY, bridge: 'x' } }), false);
  } finally { await t.cleanup(); }
});

test('接收：v1 与 v2 并存时都列，v1 规范化成 anthropic-messages + model-router/source@1 目标；原生目标照原样', async () => {
  const t = await setup();
  try {
    const native = { kind: CHAT, id: TARGET, holder: HOLDER };
    t.coda.records.push(theirsV1(F1M, 'old', F1), theirs(F1M, 'new', F1, { body: { ...BODY, grantId: 'new', issuerRoot: F1, api: CHAT, target: native } }));
    const channel = { from: F1, gateway: F1M, channel: { node: 'n1', peerNode: 'p1' } };
    assert.deepEqual((await t.models.list()).received, [
      { ...BODY, v: 1, grantId: 'old', issuerRoot: F1, ...channel },
      { ...BODY, grantId: 'new', issuerRoot: F1, api: CHAT, target: native, ...channel },
    ]);
    assert.deepEqual(normalizeNotice({ ...V1 }), { ...BODY, v: 1 });
  } finally { await t.cleanup(); }
});

test('兼容：只认 v1 的旧接收端（body.v 须为 1、顶层有 holder / source / sourceName）认不出 v2，自然忽略', async () => {
  const t = await setup();
  try {
    await announce(t.models);
    const { body } = t.coda.published[0];
    assert.notEqual(body.v, 1);
    assert.deepEqual([body.holder, body.source, body.sourceName], [undefined, undefined, undefined]);
  } finally { await t.cleanup(); }
});

test('通知：目标是 model-router/source@1 而本机没装 model-router、或装的版本还没有 friend-use 流（低于 0.6.0）就拒发 model_router_missing（effects none），什么也不发；新版照常发', async () => {
  for (const plugins of [[], [{ id: 'friends', spec: { version: '9.0.0' } }], [{ id: 'model-router', spec: { version: '0.5.9' } }], [{ id: 'model-router', spec: {} }]]) {
    const t = await setup({ plugins });
    try {
      await assert.rejects(announce(t.models), error => error.code === ROUTER_MISSING && error.effects === 'none', JSON.stringify(plugins));
      assert.deepEqual(t.coda.published, []);
    } finally { await t.cleanup(); }
  }
  const t = await setup({ plugins: [{ id: 'model-router', spec: { version: '0.10.2' } }] });
  try { assert.equal((await announce(t.models)).state, 'announced'); } finally { await t.cleanup(); }
});

test('可分享的原生模型服务（targets）：只留 Chat、Responses、Anthropic 三种接口，持有机记为 holder，不带地址与 Key', async () => {
  const t = await setup();
  try {
    const leaf = (kind, id, owner, more = {}) => ({ kind, id, name: `models/s-${id.slice(0, 4)}`, owner, location: 'Mac Studio', ref: 'magpie/x', title: `服务 ${kind}`,
      url: 'http://127.0.0.1:9/v1', path: '/v1', stamp: 's', local: false, offline: false, heardAt: 1, ...more });
    t.coda.modelServices = { listPhysical: async () => [leaf(CHAT, TARGET, HOLDER), leaf(RESPONSES, SOURCE, HOLDER, { offline: true }), leaf(ANTHROPIC, BRIDGE, HOLDER, { local: true }),
      leaf('gemini-generate', GRANT, HOLDER)] };
    const listed = await t.models.targets();
    assert.deepEqual(listed.map(one => [one.kind, one.id, one.holder, one.offline, one.local]),
      [[CHAT, TARGET, HOLDER, false, false], [RESPONSES, SOURCE, HOLDER, true, false], [ANTHROPIC, BRIDGE, HOLDER, false, true]]);
    assert.deepEqual(Object.keys(listed[0]).sort(), ['holder', 'id', 'kind', 'local', 'location', 'name', 'offline', 'ref', 'title']);
    assert.ok(!JSON.stringify(listed).includes('127.0.0.1'), '不带地址');
  } finally { await t.cleanup(); }
});
