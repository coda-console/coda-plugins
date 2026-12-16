// 日常路由（逻辑模型组）引用 model-router/source@1：本机 Source 直接执行，别的机器的 Source 经持有机的 direct 流（mode=route）转发；
// 候选、冷却、故障切换与物理服务同一套，且两种路径都不写评测回执。别的机器的持有机是第二个真实的 ModelRouter（自己的 Sources 与回执）。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ModelRouter } from '../../../plugins/model-router/lib/plugin.mjs';
import { TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { FakeTimers, createHarness, groups, json, leaf, leafId, settle, upstream, waitFor } from './harness.mjs';

const SOURCE = 'model-router/source@1';
const KEY = 'sk-SECRET-0123456789';
const free = (members, extra = {}) => [{ name: '免费', ...extra, members }];
const sse = (model = 'real') => (req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ model, n: 1 })}\n\n`);
  setTimeout(() => res.end('data: [DONE]\n\n'), 20);
};
const SSE_TEXT = model => `data: ${JSON.stringify({ model, n: 1 })}\n\ndata: [DONE]\n\n`;
// 每种标准协议：请求路径（含路由器的基址）、Source 的 baseUrl 后缀、上游收到的路径、上游收到的凭据头。
const APIS = {
  'openai-completions': { index: 0, path: '/chat/completions', base: '', upstream: '/chat/completions', auth: { authorization: `Bearer ${KEY}` } },
  'openai-responses': { index: 1, path: '/responses', base: '', upstream: '/responses', auth: { authorization: `Bearer ${KEY}` } },
  'anthropic-messages': { index: 2, path: '/v1/messages', base: '/v1', upstream: '/v1/messages', auth: { 'x-api-key': KEY } },
};

// 起一台机器：真实的 ModelRouter + 内存 mock coda；`open` 保存一条指向本地假上游的本机 Source。
async function machine(t, { machine: id, leaves = [], limits, timers } = {}) {
  const state = mkdtempSync(join(tmpdir(), 'model-router-routing-')), logs = [], servers = [];
  const h = createHarness({ state, leaves, ...(id ? { machine: id } : {}) });
  const router = new ModelRouter(h.coda, { log: text => logs.push(text), refreshMs: 3_600_000, limits, ...(timers ? { timers } : {}) });
  await router.start();
  t.after(async () => { await router.stop(); h.host.close(); for (const up of servers) await up.close(); rmSync(state, { recursive: true, force: true }); });
  await settle();
  const open = async (handler, config = {}, { apiKey = KEY } = {}) => {
    const up = await upstream(handler);
    servers.push(up);
    const protocol = config.protocol ?? 'openai-completions', base = APIS[protocol]?.base ?? '';
    const { response, body } = await h.admin('/sources', { method: 'POST', body: {
      id: protocol, name: `Source ${protocol}`, protocol, baseUrl: `${up.url}${base}`, ...config, ...(apiKey ? { apiKeyAction: 'set', apiKey } : {}),
    } });
    assert.equal(response.status, 200, JSON.stringify(body));
    return { recordId: body.recordId, up, source: body };
  };
  const [openai, responses, anthropic] = h.services.state.handles.map(({ url }) => url);
  const urls = { 'openai-completions': `${openai}/chat/completions`, 'openai-responses': `${responses}/responses`, 'anthropic-messages': `${anthropic}/v1/messages` };
  const save = spec => h.call('save', { groups: groups(spec) });
  const ask = async (api, body = {}, headers = {}) => {
    const response = await fetch(urls[api] ?? urls['openai-completions'], { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model: 'g', ...body }) });
    return { response, status: response.status, headers: response.headers, text: await response.text() };
  };
  const status = () => h.call('status', {});
  const receipts = async recordId => (await h.callSource(recordId, 'recent-receipts', {})).receipts;
  return { ...h, router, logs, state, open, save, ask, status, receipts };
}

// 把持有机上的一条 Source 记录登记成别的机器的记录：它的 direct 流真的回到持有机的 SourceService。
async function lend(holder, consumer, recordId, extra = {}) {
  const [record] = (await holder.recordsOf(SOURCE)).filter(one => one.id === recordId);
  consumer.peers.add({ id: recordId, spec: record.spec, status: record.status, stream: request => holder.host.stream({ kind: SOURCE, id: recordId }, 'direct', request), ...extra });
  await waitFor(async () => (await consumer.status()).sources.some(one => one.recordId === recordId), `看见记录 ${recordId}`);
}
// 只看推理请求（POST）：后台拉型号信息的 GET /models 不算。
const received = up => up.requests.filter(({ method }) => method === 'POST').map(({ url, headers, body }) => ({ url, headers, body: body ? JSON.parse(body) : null }));
const posted = h => h.peers.opened.filter(({ method }) => method === 'POST');

test('逻辑组引用本机 Source（三种标准协议）：改写 model、注入持有机 Key 与 extraBody、透传 SSE、带 X-Coda-Router 头，且不写评测回执', async t => {
  const h = await machine(t);
  for (const [protocol, { upstream: upPath, auth }] of Object.entries(APIS)) {
    const { recordId, up } = await h.open(sse('upstream-real'), { protocol, extraBody: { temperature: 0.2, stream: true } });
    await h.save({ g: { api: protocol, tiers: free([[recordId, 'real-model']]) } });
    await waitFor(async () => (await h.status()).groups[protocol].includes('g'), '策略生效');
    const { status, headers, text } = await h.ask(protocol, { model: 'g', messages: [], temperature: 0.9 }, { authorization: 'Bearer client-secret', 'x-api-key': 'client-secret' });
    assert.equal(status, 200, protocol);
    assert.equal(text, SSE_TEXT('upstream-real'), protocol);
    assert.match(headers.get('content-type'), /event-stream/);
    assert.equal(headers.get('x-coda-router-leaf'), recordId);
    assert.equal(headers.get('x-coda-router-model'), 'real-model');
    assert.equal(headers.get('x-coda-router-tier'), encodeURIComponent('免费'));
    const [request] = received(up);
    assert.equal(request.url, upPath, `${protocol} 上游路径（Anthropic 的 /v1 在 baseUrl 里）`);
    assert.deepEqual(request.body, { model: 'real-model', messages: [], temperature: 0.9, stream: true });
    for (const [name, value] of Object.entries(auth)) assert.equal(request.headers[name], value, `${protocol} ${name}`);
    assert.ok(!JSON.stringify(request.headers).includes('client-secret'));
    assert.deepEqual(await h.receipts(recordId), [], `${protocol} 日常路由不写评测回执`);
    const recorded = (await h.status()).recent.at(-1);
    assert.deepEqual([recorded.group, recorded.api, recorded.leafId, recorded.model, recorded.tier, recorded.status, recorded.switched], ['g', protocol, recordId, 'real-model', '免费', 200, false]);
  }
  assert.equal((await h.status()).sources.length, 3);
  assert.deepEqual(h.logs.filter(text => /出错|失败/.test(text)), []);
});

test('逻辑组引用别的机器的 Source：经 direct 流（?mode=route）跨机调用，持有机注入 Key、不写评测回执，mode 不转给上游', async t => {
  const holder = await machine(t, { machine: 'machine-holder' }), h = await machine(t);
  const { recordId, up } = await holder.open(sse('remote-real'), {}, { apiKey: KEY });
  await lend(holder, h, recordId);
  await h.save({ g: { tiers: free([[recordId, 'remote-model']]) } });
  const { status, headers, text } = await h.ask('openai-completions', { model: 'g', messages: [] }, { authorization: 'Bearer client-secret' });
  assert.equal(status, 200);
  assert.equal(text, SSE_TEXT('remote-real'));
  assert.equal(headers.get('x-coda-router-leaf'), recordId);
  assert.equal(headers.get('x-coda-router-model'), 'remote-model');
  const [opened] = posted(h);
  assert.equal(opened.id, recordId);
  assert.equal(opened.name, 'direct');
  assert.equal(opened.method, 'POST');
  assert.equal(opened.suffix, '/chat/completions');
  assert.equal(opened.search, '?mode=route');
  assert.deepEqual(JSON.parse(opened.body), { model: 'remote-model', messages: [] });
  assert.ok(!JSON.stringify(opened.headers).includes('client-secret'));
  const [request] = received(up);
  assert.equal(request.url, '/chat/completions', 'mode 不转给上游');
  assert.equal(request.headers.authorization, `Bearer ${KEY}`, 'Key 由持有机注入');
  assert.ok(!JSON.stringify(request.headers).includes('client-secret'));
  assert.deepEqual(await holder.receipts(recordId), [], '持有机不写评测回执');
  assert.equal((await h.status()).recent.at(-1).leafId, recordId);
  // 同一条 direct 流不带 mode=route 才是评测直连，写回执；客户端查询串里的其余参数照转。
  const direct = await holder.direct(recordId, '/chat/completions?requestId=eval-1&mode=route&x=1', { body: { model: 'm' } });
  await direct.text();
  assert.equal(received(up).at(-1).url, '/chat/completions?x=1');
  assert.deepEqual(await holder.receipts(recordId), []);
  // mode=route 不校验 requestId（空的、不合规的都不拦），也不写回执；评测直连的不合规 requestId 照旧 400。
  const routed = await holder.direct(recordId, '/chat/completions?requestId=&mode=route&x=2', { body: { model: 'm' } });
  assert.equal(routed.status, 200);
  await routed.text();
  assert.equal(received(up).at(-1).url, '/chat/completions?x=2');
  assert.equal((await holder.direct(recordId, '/chat/completions?requestId=bad%20id', { body: { model: 'm' } })).status, 400);
  assert.deepEqual(await holder.receipts(recordId), []);
  await (await holder.direct(recordId, '/chat/completions?requestId=eval-2', { body: { model: 'm' } })).text();
  await waitFor(async () => (await holder.receipts(recordId)).length === 1, '评测直连的回执');
  assert.equal((await holder.receipts(recordId))[0].requestId, 'eval-2');
});

test('Anthropic 与 Responses 的远端 Source：路径与 model 改写，Anthropic 的 /v1 由持有机的 baseUrl 给', async t => {
  const holder = await machine(t, { machine: 'machine-holder' }), h = await machine(t);
  const ids = {};
  for (const protocol of ['openai-responses', 'anthropic-messages']) {
    const { recordId, up } = await holder.open(sse(), { protocol });
    await lend(holder, h, recordId);
    ids[protocol] = { recordId, up };
    await h.save({ g: { api: protocol, tiers: free([[recordId, 'm-remote']]) } });
    await waitFor(async () => (await h.status()).groups[protocol].includes('g'), '策略生效');
    const { status } = await h.ask(protocol, { model: 'g' });
    assert.equal(status, 200, protocol);
    assert.equal(received(up)[0].url, APIS[protocol].upstream);
    assert.equal(received(up)[0].body.model, 'm-remote');
  }
  assert.equal(posted(h).find(({ id }) => id === ids['anthropic-messages'].recordId).suffix, '/messages');
});

test('远端持有机离线、返回 429 或 5xx：冷却并响应头前自动切到下一候选；本机优先、免费优先与 paidFallback 照旧', async t => {
  const up1 = await upstream(json(200, { model: 'physical', id: 'p' }));
  t.after(() => up1.close());
  const holder = await machine(t, { machine: 'machine-holder' });
  const h = await machine(t, { leaves: [leaf(1, `${up1.url}/v1`)] });
  const offline = 'aaaaaaaa-0000-4000-8000-000000000001', limited = 'aaaaaaaa-0000-4000-8000-000000000002', broken = 'aaaaaaaa-0000-4000-8000-000000000003';
  const spec = name => ({ id: name, name, protocol: 'openai-completions', baseUrlHost: 'x.test', authMode: 'configured', models: [], capabilities: ['text'], enabled: true, keySet: true, configRevision: 1 });
  h.peers.add({ id: offline, spec: spec('offline') });   // 没有 stream：持有机连不上
  h.peers.add({ id: limited, spec: spec('limited'), stream: () => new Response('{"error":"slow down"}', { status: 429, headers: { 'retry-after': '30', 'content-type': 'application/json' } }) });
  h.peers.add({ id: broken, spec: spec('broken'), stream: () => new Response('boom', { status: 500 }) });
  await waitFor(async () => (await h.status()).sources.length === 3, '三条远端记录');
  const noLocal = { preferLocal: false };
  await h.save({ g: { tiers: free([[offline, 'a'], [limited, 'b'], [broken, 'c'], [1, 'phys']], noLocal) } });
  const first = await h.ask('openai-completions');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-coda-router-leaf'), leafId(1));
  assert.equal(first.headers.get('x-coda-router-model'), 'phys');
  assert.deepEqual(posted(h).map(({ id }) => id), [offline, limited, broken]);
  const { cooldowns, recent } = await h.status();
  assert.deepEqual(cooldowns.map(({ scope, key }) => `${scope}:${key}`).sort(), [`leaf:${offline}`, `pool:${broken}:c`, `pool:${limited}:b`].sort());
  assert.equal(recent.at(-1).switched, true);
  assert.equal(recent.at(-1).leafId, leafId(1));
  // 冷却期间不再打扰这三个叶子。
  assert.equal((await h.ask('openai-completions')).status, 200);
  assert.equal(posted(h).length, 3);
  assert.equal(up1.requests.filter(({ method }) => method === 'POST').length, 2);

  // 本机优先：同一 tier 里本机 Source 排在别的机器的前面（显式顺序里它在后）。
  const local = await h.open(sse('local-real'), { id: 'local-src', name: '本机提供' });
  const remote = await machine(t, { machine: 'machine-remote' }), served = await remote.open(sse('remote-real'), { id: 'served', name: '远端提供' });
  await lend(remote, h, served.recordId);
  await h.save({ g: { tiers: free([[served.recordId, 'm'], [local.recordId, 'm']]) } });
  assert.equal((await h.ask('openai-completions')).headers.get('x-coda-router-leaf'), local.recordId);
  assert.equal(posted(h).filter(({ id }) => id === served.recordId).length, 0);
  await h.save({ g: { tiers: free([[served.recordId, 'm'], [local.recordId, 'm']], noLocal) } });
  assert.equal((await h.ask('openai-completions')).headers.get('x-coda-router-leaf'), served.recordId);

  // 免费优先 + paidFallback：免费 tier 的远端 5xx，付费 tier 的本机 Source 只在 paidFallback 时兜底。
  const unavailable = id => h.peers.add({ id, spec: spec(id), stream: () => new Response('boom', { status: 503 }) });
  const [one, two] = ['bbbbbbbb-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000002'];
  unavailable(one); unavailable(two);
  const tiersOf = id => [{ name: '免费', members: [[id, 'c']] }, { name: '付费', cost: 'paid', members: [[local.recordId, 'm']] }];
  await h.save({ g: { paidFallback: false, tiers: tiersOf(one) } });
  const refused = await h.ask('openai-completions');
  assert.equal(refused.status, 503, '没有付费兜底：留着的失败响应回给客户端');
  assert.equal(refused.headers.get('x-coda-router-leaf'), one);
  await h.save({ g: { paidFallback: true, tiers: tiersOf(two) } });
  const paid = await h.ask('openai-completions');
  assert.equal(paid.status, 200);
  assert.equal(paid.headers.get('x-coda-router-leaf'), local.recordId);
  assert.equal(paid.headers.get('x-coda-router-tier'), encodeURIComponent('付费'));
  assert.equal((await h.status()).recent.at(-1).switched, true);
});

test('本机 Source 的上游失败：401 冷却换下一个，客户端取消时上游被中止', async t => {
  const h = await machine(t);
  const bad = await h.open(json(401, { error: 'no' }), { id: 'bad', name: '坏的' }), good = await h.open(sse('ok'), { id: 'good', name: '好的' });
  await h.save({ g: { tiers: free([[bad.recordId, 'm'], [good.recordId, 'm']]) } });
  const { status, headers } = await h.ask('openai-completions');
  assert.equal(status, 200);
  assert.equal(headers.get('x-coda-router-leaf'), good.recordId);
  assert.deepEqual((await h.status()).cooldowns.map(({ scope, key }) => `${scope}:${key}`), [`pool:${bad.recordId}:m`]);
  // 流式中途客户端走掉：上游连接被中止。
  let closed = false;
  const slow = await h.open((req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); res.on('close', () => { closed = true; }); }, { id: 'slow', name: '慢的' });
  await h.save({ g: { tiers: free([[slow.recordId, 'm']]) } });
  const controller = new AbortController();
  const response = await fetch(`${h.services.state.handles[0].url}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'g' }), signal: controller.signal });
  await response.body.getReader().read();
  controller.abort();
  await waitFor(() => closed, '上游连接被中止');
});

test('禁用、未就绪、离线的 Source 不被选中；google-gemini、decisions、system-one 不进对话路由，只出现在 status.sources', async t => {
  const holder = await machine(t, { machine: 'machine-holder' }), h = await machine(t);
  const live = await h.open(sse('live'), { id: 'live', name: '可用' });
  const off = await h.open(sse(), { id: 'off', name: '停用', enabled: false });
  const keyless = await h.open(sse(), { id: 'keyless', name: '没设 Key' }, { apiKey: null });
  const gemini = await h.open(json(200, {}), { id: 'gem', name: 'Gemini', protocol: 'google-gemini' });
  const decisions = await h.open(json(200, {}), { id: 'dec', name: 'Decisions', protocol: 'decisions' });
  const systemOne = await h.open(json(200, {}), { id: 'one', name: 'System One', protocol: 'system-one' });
  const far = await holder.open(sse('far'), { id: 'far', name: '远端' });
  await lend(holder, h, far.recordId, { offline: true });
  await waitFor(async () => (await h.status()).sources.length === 7, '全部 Source');
  const { sources } = await h.status();
  assert.deepEqual(sources.map(({ id }) => id).sort(), ['dec', 'far', 'gem', 'keyless', 'live', 'off', 'one']);
  const byId = Object.fromEntries(sources.map(source => [source.id, source]));
  assert.deepEqual(byId.live, {
    recordId: live.recordId, id: 'live', name: '可用', protocol: 'openai-completions', baseUrlHost: new URL(live.up.url).host, authMode: 'configured', models: [],
    capabilities: ['text', 'structured', 'vision'], enabled: true, spaceService: false, keySet: true, configRevision: live.source.configRevision, owner: TEST_OWNER, location: 'local',
    local: true, offline: false, ready: true,
  });
  assert.equal(byId.off.enabled, false); assert.equal(byId.off.ready, false);
  assert.equal(byId.keyless.ready, false); assert.equal(byId.keyless.keySet, false);
  assert.equal(byId.far.local, false); assert.equal(byId.far.offline, true); assert.equal(byId.far.owner, 'machine-bbbb');
  assert.equal(byId.gem.protocol, 'google-gemini'); assert.equal(byId.dec.protocol, 'decisions'); assert.equal(byId.one.protocol, 'system-one');
  // 路由叶子里只有 3 个标准协议的 Source（且停用、未就绪、离线的标了 offline）。
  const leaves = Object.fromEntries(h.router.leaves.filter(({ origin }) => origin === 'source').map(one => [one.sourceId, one]));
  assert.deepEqual(Object.keys(leaves).sort(), ['far', 'keyless', 'live', 'off']);
  assert.deepEqual(Object.fromEntries(Object.entries(leaves).map(([id, one]) => [id, one.offline])), { live: false, off: true, keyless: true, far: true });
  assert.deepEqual(leaves.live, { origin: 'source', id: live.recordId, kind: 'openai-completions', name: '可用', sourceId: 'live', local: true, owner: TEST_OWNER, location: 'local', offline: false, stamp: String(live.source.configRevision), inputModalities: ['text', 'image'] });
  await h.save({ g: { tiers: free([[off.recordId, 'm'], [keyless.recordId, 'm'], [far.recordId, 'm'], [gemini.recordId, 'm'], [decisions.recordId, 'm'], [systemOne.recordId, 'm'], [live.recordId, 'live-m']], { preferLocal: false }) } });
  const reply = await h.ask('openai-completions');
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('x-coda-router-leaf'), live.recordId);
  assert.equal(posted(h).length, 0);
  for (const { up } of [off, keyless, gemini, decisions, systemOne]) assert.equal(up.requests.length, 0);
  // 只剩不可用的叶子：没有可用叶子。
  await h.save({ g: { tiers: free([[off.recordId, 'm'], [far.recordId, 'm'], [gemini.recordId, 'm']]) } });
  assert.equal((await h.ask('openai-completions')).status, 503);
});

test('POLICY.models 按 leafId 查本机与远端 Source 的型号列表', async t => {
  const h = await machine(t, { leaves: [leaf(1, 'http://127.0.0.1:1/v1')] });
  const statics = await h.open(json(200, {}), { id: 'static', name: '静态', models: ['b-model', 'a-model'] });
  const probed = await h.open(json(200, { data: [{ id: 'z-up' }, { id: 'y-up' }] }), { id: 'probed', name: '探测' });
  assert.deepEqual(await h.call('models', { leafId: statics.recordId }), { ids: ['b-model', 'a-model'] });
  assert.deepEqual(await h.call('models', { leafId: probed.recordId }), { ids: ['y-up', 'z-up'] });
  assert.equal(probed.up.requests[0].url, '/models');
  const far = '11111111-0000-4000-8000-000000000001';
  const spec = { id: 'far', name: '远端', protocol: 'openai-completions', baseUrlHost: 'x.test', authMode: 'configured', models: [], capabilities: ['text'], enabled: true, keySet: true, configRevision: 1 };
  h.peers.add({ id: far, spec, models: { ids: ['remote-a', 'remote-b'], origin: 'upstream' } });
  await waitFor(async () => (await h.status()).sources.some(({ recordId }) => recordId === far), '远端记录');
  assert.deepEqual(await h.call('models', { leafId: far }), { ids: ['remote-a', 'remote-b'] });
  const missing = '11111111-0000-4000-8000-000000000002';
  h.peers.add({ id: missing, spec: { ...spec, id: 'nomodels' } });
  await assert.rejects(h.call('models', { leafId: missing }), { code: 'upstream_failed' });
  await assert.rejects(h.call('models', { leafId: '11111111-0000-4000-8000-000000000009' }), { code: 'not_found' });
  // 物理叶子照旧。
  await assert.rejects(h.call('models', { leafId: leafId(1) }), { code: 'upstream_failed' });
  // listPhysical 失败不挡着 Source 的型号查询。
  h.services.state.fail = true;
  assert.deepEqual(await h.call('models', { leafId: statics.recordId }), { ids: ['b-model', 'a-model'] });
  assert.deepEqual(await h.call('models', { leafId: far }), { ids: ['remote-a', 'remote-b'] });
  await assert.rejects(h.call('models', { leafId: '11111111-0000-4000-8000-000000000009' }), { code: 'not_found' });
});

test('Source 叶子的窗口上限：本机与远端各自拉 /models（远端经 direct?mode=route），`/models` 透出，且不写回执', async t => {
  const holder = await machine(t, { machine: 'machine-holder' }), h = await machine(t);
  const models = data => json(200, { data });
  const local = await h.open(models([{ id: 'm1', context_length: 200000, max_output_tokens: 8000 }]), { id: 'loc', name: '本机' });
  const remote = await holder.open(models([{ id: 'm2', context_length: 100000, max_output_tokens: 4000 }]), { id: 'rem', name: '远端' });
  await lend(holder, h, remote.recordId);
  await h.save({ a: { tiers: free([[local.recordId, 'm1']]) }, b: { tiers: free([[remote.recordId, 'm2']]) } });
  const port = new URL(h.services.state.handles[0].url).port;
  const listed = async () => (await (await fetch(`http://127.0.0.1:${port}/openai/v1/models`)).json()).data;
  await waitFor(async () => { const data = await listed(); return data.find(({ id }) => id === 'a')?.context_length === 200000 && data.find(({ id }) => id === 'b')?.context_length === 100000; }, '窗口上限');
  assert.equal((await listed()).find(({ id }) => id === 'b').max_output_tokens, 4000);
  const get = h.peers.opened.find(({ method }) => method === 'GET');
  assert.deepEqual([get.id, get.name, get.suffix, get.search], [remote.recordId, 'direct', '/models', '?mode=route']);
  assert.deepEqual(await holder.receipts(remote.recordId), []);
  assert.deepEqual(await h.receipts(local.recordId), []);
});

test('source-admin 改、禁、删本机 Source 与远端记录增删：叶子表、状态与路由实时生效，无需重启', async t => {
  const h = await machine(t);
  const first = await h.open(sse('first'), { id: 'main', name: '主' }), second = await upstream(sse('second'));
  t.after(() => second.close());
  await h.save({ g: { tiers: free([[first.recordId, 'm']]) } });
  assert.equal((await h.ask('openai-completions')).text, SSE_TEXT('first'));
  const leafOf = () => h.router.leaves.find(({ id }) => id === first.recordId);
  const stamp = leafOf().stamp;
  // 改：换成第二个上游，配置序号变，路由马上走新地址。
  const edited = await h.admin('/sources', { method: 'POST', body: { id: 'main', name: '主（新）', protocol: 'openai-completions', baseUrl: second.url, apiKeyAction: 'keep' } });
  assert.equal(edited.response.status, 200);
  await waitFor(() => leafOf()?.name === '主（新）', '叶子改名');
  assert.notEqual(leafOf().stamp, stamp);
  assert.equal((await h.ask('openai-completions')).text, SSE_TEXT('second'));
  assert.equal(received(second).length, 1);
  // 禁：叶子离线，没有可用叶子。
  await h.admin('/sources', { method: 'POST', body: { id: 'main', name: '主（新）', protocol: 'openai-completions', baseUrl: second.url, enabled: false, apiKeyAction: 'keep' } });
  await waitFor(() => leafOf()?.offline === true, '叶子离线');
  assert.equal((await h.ask('openai-completions')).status, 503);
  assert.equal((await h.status()).sources[0].enabled, false);
  // 启用后恢复；删除后叶子与状态都消失。
  await h.admin('/sources', { method: 'POST', body: { id: 'main', name: '主（新）', protocol: 'openai-completions', baseUrl: second.url, apiKeyAction: 'keep' } });
  await waitFor(() => leafOf()?.offline === false, '叶子恢复');
  assert.equal((await h.ask('openai-completions')).status, 200);
  await h.admin('/sources/delete', { method: 'POST', body: { id: 'main' } });
  await waitFor(() => !leafOf(), '叶子消失');
  assert.deepEqual((await h.status()).sources, []);
  assert.equal((await h.ask('openai-completions')).status, 503);
  // 别的机器的记录增删同样实时。
  const far = '22222222-0000-4000-8000-000000000001';
  h.peers.add({ id: far, spec: { id: 'far', name: '远端', protocol: 'openai-completions', baseUrlHost: 'x.test', authMode: 'configured', models: [], capabilities: ['text'], enabled: true, keySet: true, configRevision: 1 } });
  await waitFor(() => h.router.leaves.some(({ id }) => id === far), '远端叶子出现');
  h.peers.remove(far);
  await waitFor(() => !h.router.leaves.some(({ id }) => id === far), '远端叶子消失');
  assert.equal((await h.status()).sources.length, 0);
  // 停止后释放订阅。
  assert.equal(h.sourceWatchers.size, 1);
  await h.router.stop();
  assert.equal(h.sourceWatchers.size, 0);
});

test('启动时拉取 Source 列表期间 watch 说过删除或改动的记录以 watch 为准，旧快照不复活已删的 Source', async t => {
  const state = mkdtempSync(join(tmpdir(), 'model-router-routing-')), h = createHarness({ state });
  const spec = (id, name) => ({ id, name, protocol: 'openai-completions', baseUrlHost: 'x.test', authMode: 'configured', models: [], capabilities: ['text'], enabled: true, keySet: true, configRevision: 1 });
  const [gone, changed, kept] = [1, 2, 3].map(n => `33333333-0000-4000-8000-00000000000${n}`);
  for (const [id, name] of [[gone, '将删'], [changed, '旧名'], [kept, '不变']]) h.peers.add({ id, spec: spec(id, name) });
  const inner = h.coda.list;
  let reached, release;
  const listed = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { release = resolve; });
  h.coda.list = async (kind, filter) => {
    const snapshot = await inner(kind, filter);   // 拉取开始时的表，之后的变化不进它
    if (kind !== SOURCE) return snapshot;
    reached();
    await gate;
    return snapshot;
  };
  const router = new ModelRouter(h.coda, { log: () => {}, refreshMs: 3_600_000 });
  t.after(async () => { await router.stop(); h.host.close(); rmSync(state, { recursive: true, force: true }); });
  const started = router.start();
  await listed;
  h.peers.remove(gone);
  h.peers.change(changed, { spec: spec(changed, '新名') });
  release();
  await started;
  await settle();
  const names = Object.fromEntries((await h.call('status', {})).sources.map(({ recordId, name }) => [recordId, name]));
  assert.deepEqual(names, { [changed]: '新名', [kept]: '不变' });
});

test('远端 Source 的离线状态来自持有机的 coda/machine@1 记录（status.offline）：status.sources 与路由叶子一致，下线后不进候选，上线后恢复', async t => {
  const holder = await machine(t, { machine: 'machine-holder' }), h = await machine(t);
  const { recordId } = await holder.open(sse('far'), { id: 'far', name: '远端' });
  await lend(holder, h, recordId);   // 记录上不带顶层 offline
  const far = async () => (await h.status()).sources.find(one => one.recordId === recordId);
  const leaf = () => h.router.leaves.find(({ id }) => id === recordId);
  assert.equal((await far()).offline, false);
  assert.equal(leaf().offline, false);
  await h.save({ g: { tiers: free([[recordId, 'm']]) } });
  assert.equal((await h.ask('openai-completions')).status, 200);
  h.peers.machine('machine-bbbb', { offline: true });
  await waitFor(async () => (await far()).offline === true && leaf().offline === true, '机器下线');
  assert.equal((await h.ask('openai-completions')).status, 503);
  assert.equal(posted(h).length, 1, '下线后不再发往持有机');
  h.peers.machine('machine-bbbb');
  await waitFor(async () => (await far()).offline === false && leaf().offline === false, '机器上线');
  assert.equal((await h.ask('openai-completions')).status, 200);
  assert.equal(posted(h).length, 2);
  assert.equal((await h.status()).sources.find(one => one.recordId === recordId).local, false);
});

test('启动时拉取机器列表期间 watch 说过的机器记录以 watch 为准，stop 时清理监听', async t => {
  const state = mkdtempSync(join(tmpdir(), 'model-router-routing-')), h = createHarness({ state });
  const spec = { id: 'far', name: '远端', protocol: 'openai-completions', baseUrlHost: 'x.test', authMode: 'configured', models: [], capabilities: ['text'], enabled: true, keySet: true, configRevision: 1 };
  const recordId = '44444444-0000-4000-8000-000000000001';
  h.peers.add({ id: recordId, spec });
  h.peers.machine('machine-bbbb', { offline: true });
  const inner = h.coda.list;
  let reached, release;
  const listed = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { release = resolve; });
  h.coda.list = async (kind, filter) => {
    const snapshot = await inner(kind, filter);   // 只拦路由器拉全空间机器（不带 scope）的那一次
    if (kind !== 'coda/machine@1' || filter !== undefined) return snapshot;
    reached();
    await gate;
    return snapshot;
  };
  const router = new ModelRouter(h.coda, { log: () => {}, refreshMs: 3_600_000 });
  t.after(async () => { await router.stop(); h.host.close(); rmSync(state, { recursive: true, force: true }); });
  const started = router.start();
  await listed;
  h.peers.machine('machine-bbbb');   // 拉取的快照说离线，拉取期间 watch 说已上线
  release();
  await started;
  await settle();
  assert.equal((await h.call('status', {})).sources[0].offline, false);
  assert.equal(h.machineWatchers.size, 1);
  await router.stop();
  assert.equal(h.machineWatchers.size, 0, 'stop 清理机器记录的监听');
});

test('Anthropic 根地址（无 /v1）的本机与远端 Source：日常路由与型号探测都走 /v1/messages 与 /v1/models', async t => {
  const holder = await machine(t, { machine: 'machine-holder' }), h = await machine(t);
  const root = async (m, id) => {
    const { recordId, up } = await m.open(sse(), { protocol: 'anthropic-messages', id });
    const saved = await m.admin('/sources', { method: 'POST', body: { id, name: id, protocol: 'anthropic-messages', baseUrl: up.url, apiKeyAction: 'keep' } });
    assert.equal(saved.response.status, 200, saved.text);
    return { recordId, up };
  };
  const local = await root(h, 'local-root'), remote = await root(holder, 'remote-root');
  await lend(holder, h, remote.recordId);
  for (const { recordId, up } of [local, remote]) {
    await h.save({ g: { api: 'anthropic-messages', tiers: free([[recordId, 'm']]) } });
    await waitFor(async () => (await h.status()).groups['anthropic-messages'].includes('g'), '策略生效');
    assert.equal((await h.ask('anthropic-messages')).status, 200);
    await waitFor(() => up.requests.some(({ method }) => method === 'GET'), '拉型号信息');
    assert.deepEqual(up.requests.map(({ method, url }) => `${method} ${url.split('?')[0]}`).sort(), ['GET /v1/models', 'POST /v1/messages']);
  }
});

test('机器静默断电不推送 watch：周期重读 coda/machine@1 看到 status.offline 后，Source 状态更新并移出候选；集合没变不触发刷新，stop 清掉定时器', async t => {
  const timers = new FakeTimers();
  const holder = await machine(t, { machine: 'machine-holder' }), h = await machine(t, { timers });
  const { recordId } = await holder.open(sse('far'), { id: 'far', name: '远端' });
  await lend(holder, h, recordId);
  const far = async () => (await h.status()).sources.find(one => one.recordId === recordId);
  const leaf = () => h.router.leaves.find(({ id }) => id === recordId);
  await h.save({ g: { tiers: free([[recordId, 'm']]) } });
  assert.equal((await h.ask('openai-completions')).status, 200);
  let merges = 0;
  const merge = h.router.merge.bind(h.router);
  h.router.merge = () => { merges++; merge(); };
  timers.fire(30_000);   // 没有变化：只重读，不刷新
  await settle();
  assert.equal(merges, 0);
  assert.equal(timers.live(30_000).length, 1, '重读后又排下一轮');
  h.peers.machine('machine-bbbb', { offline: true, silent: true });   // 没有任何 watch 事件
  assert.equal((await far()).offline, false);
  timers.fire(30_000);
  await waitFor(async () => (await far()).offline === true && leaf().offline === true, '重读后离线');
  assert.equal((await h.ask('openai-completions')).status, 503);
  assert.equal(posted(h).length, 1);
  h.peers.machine('machine-bbbb', { silent: true });
  timers.fire(30_000);
  await waitFor(async () => (await far()).offline === false && leaf().offline === false, '重读后恢复');
  assert.equal((await h.ask('openai-completions')).status, 200);
  await h.router.stop();
  assert.equal(timers.live(30_000).length, 0);
});

const quotaBody = { error: { code: 'insufficient_quota', message: 'out of credits' } };
const cooldownsOf = async h => (await h.status()).cooldowns.map(({ scope, key, reason }) => `${scope}:${key}:${reason}`);

test('Source 的冷却粒度：连接类与 502 冷却整条 Source，401、403、429 冷却额度池（配额耗尽更久并标注），404 与 500 只冷却这一型号 冷却额度池（配额耗尽更久并标注），404 与 500 只冷却这一型号', async t => {
  const h = await machine(t);
  const good = await h.open(sse('ok'), { id: 'good', name: '好的' });
  const cases = [[401, 'pool'], [403, 'pool'], [502, 'leaf'], [404, 'pool'], [500, 'pool']];
  for (const [status, scope] of cases) {
    const bad = await h.open(json(status, { error: 'x' }), { id: `bad${status}`, name: `坏 ${status}` });
    await h.save({ g: { tiers: free([[bad.recordId, 'm'], [good.recordId, 'm']]) } });
    assert.equal((await h.ask('openai-completions')).headers.get('x-coda-router-leaf'), good.recordId, String(status));
    const key = scope === 'leaf' ? bad.recordId : `${bad.recordId}:m`;
    assert.deepEqual((await cooldownsOf(h)).filter(line => line.includes(bad.recordId)), [`${scope}:${key}:HTTP ${status}`], String(status));
  }
  const quota = await h.open(json(429, quotaBody, { 'retry-after': '3600' }), { id: 'quota', name: '没额度' });
  await h.save({ g: { tiers: free([[quota.recordId, 'm'], [good.recordId, 'm']]) } });
  await h.ask('openai-completions');
  const entry = (await h.status()).cooldowns.find(({ key }) => key === `${quota.recordId}:m`);
  assert.equal(entry.scope, 'pool');
  assert.equal(entry.reason, 'HTTP 429 (quota)');
  assert.ok(entry.until - Date.now() > 3_500_000);
});

test('Source：403 只冷却出事型号的池，同一 Source 上分池或无池的别的型号不连坐，继续转发 200', async t => {
  const h = await machine(t);
  const agg = await h.open((req, res, { body: raw }) => { const { model } = req.method === 'POST' ? JSON.parse(raw) : {}; json(model === 'a' ? 403 : 200, model === 'a' ? { error: 'x' } : { model })(req, res); }, { id: 'agg', name: '聚合' });
  await h.save({ g: { tiers: free([[agg.recordId, 'a'], [agg.recordId, 'b', { pool: 'P' }], [agg.recordId, 'c']]) } });
  for (let i = 0; i < 2; i++) assert.equal((await h.ask('openai-completions')).status, 200);
  assert.deepEqual(agg.up.requests.filter(({ method }) => method === 'POST').map(({ body: raw }) => JSON.parse(raw).model), ['a', 'b', 'b']);
  assert.deepEqual(await cooldownsOf(h), [`pool:${agg.recordId}:a:HTTP 403`]);
});

test('Source 全部失败：尾部的 insufficient_quota 不掩盖前面的 500，全员配额耗尽才透传', async t => {
  const h = await machine(t);
  const five = await h.open(json(500, { who: 'five' }), { id: 'five', name: '坏的' }), quota = await h.open(json(429, quotaBody), { id: 'quota', name: '没额度' });
  await h.save({ g: { tiers: free([[five.recordId, 'm'], [quota.recordId, 'm']]) } });
  const mixed = await h.ask('openai-completions');
  assert.equal(mixed.status, 500);
  assert.deepEqual(JSON.parse(mixed.text), { who: 'five' });
  const only = await h.open(json(429, { error: { code: 'insufficient_quota', who: 'only' } }), { id: 'only', name: '仅此一个' });
  await h.save({ g: { tiers: free([[only.recordId, 'm']]) } });
  const answer = await h.ask('openai-completions');
  assert.equal(answer.status, 429);
  assert.equal(JSON.parse(answer.text).error.who, 'only');
});

test('Source 已提交流的上游中途断开：记 15 秒短冷却；客户端主动断开不冷却', async t => {
  const h = await machine(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const broken = await h.open((req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); gate.then(() => req.socket.destroy()); }, { id: 'broken', name: '断流' });
  await h.save({ g: { tiers: free([[broken.recordId, 'm']]) } });
  const response = await fetch(`${h.services.state.handles[0].url}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'g' }) });
  const reader = response.body.getReader();
  await reader.read();
  release();
  await reader.read().catch(() => {});
  await waitFor(async () => (await cooldownsOf(h)).length === 1, '断流冷却');
  assert.deepEqual(await cooldownsOf(h), [`leaf:${broken.recordId}:上游流中断`]);

  let closed = false;
  const alive = await h.open((req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); res.on('close', () => { closed = true; }); }, { id: 'alive', name: '活着' });
  await h.save({ g: { tiers: free([[alive.recordId, 'm']]) } });
  const controller = new AbortController();
  const stream = await fetch(`${h.services.state.handles[0].url}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'g' }), signal: controller.signal });
  await stream.body.getReader().read();
  controller.abort();
  await waitFor(() => closed, '上游连接被中止');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await cooldownsOf(h)).filter(line => line.includes(alive.recordId)).length, 0);
});

test('Source 路径同样放宽尝试上限：9 个失败的 Source 之后第 10 个仍被用上', async t => {
  const h = await machine(t);
  const bad = [];
  for (let n = 1; n <= 9; n++) bad.push(await h.open(json(500, {}), { id: `bad${n}`, name: `坏 ${n}` }));
  const good = await h.open(sse('tenth'), { id: 'good', name: '好的' });
  await h.save({ g: { tiers: free([...bad.map(({ recordId }) => [recordId, 'm']), [good.recordId, 'm']]) } });
  const answer = await h.ask('openai-completions');
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('x-coda-router-leaf'), good.recordId);
});

const traceOf = h => readFileSync(join(h.state, 'route-trace.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

test('Source 路径的关联号与逐候选轨迹：与物理服务同口径（离线跳过、失败枚举、转发），recent 与落盘都不含 Key、请求与响应正文', async t => {
  const h = await machine(t);
  const off = await h.open(sse(), { id: 'off', name: '停用', enabled: false });
  const unauthorized = await h.open(json(401, { error: 'source-secret-body' }), { id: 'bad', name: '鉴权失败' });
  const good = await h.open(json(200, { secret: 'reply-body' }), { id: 'good', name: '好的' });
  await h.save({ g: { tiers: free([[off.recordId, 'a'], [unauthorized.recordId, 'b'], [good.recordId, 'c']]) } });
  const { status, headers } = await h.ask('openai-completions', { messages: [{ role: 'user', content: 'private prompt' }] }, { authorization: 'Bearer client-secret' });
  assert.equal(status, 200);
  const record = (await h.status()).recent.at(-1);
  assert.equal(headers.get('x-coda-router-request'), record.requestId);
  assert.match(record.requestId, /^[0-9a-f]{12}$/);
  assert.deepEqual([record.attempts, record.skipped, record.budgetExhausted, record.streamBroken, record.switched], [2, 1, false, false, true]);
  assert.deepEqual(record.steps.map(({ action, reason, outcome, status: code, cooldownScope, cooldownKind, leafId: id }) => [action, reason, outcome, code, cooldownScope, cooldownKind, id]), [
    ['skipped', 'offline', undefined, undefined, undefined, undefined, off.recordId],
    ['failed', undefined, 'http_error', 401, 'pool', 'other', unauthorized.recordId],
    ['forwarded', undefined, undefined, 200, undefined, undefined, good.recordId]]);
  await h.router.stop();
  const lines = traceOf(h);
  assert.deepEqual(lines.map(line => line.requestId), [record.requestId]);
  assert.deepEqual(lines[0].steps.map(step => step.action), ['skipped', 'failed', 'forwarded']);
  assert.doesNotMatch(JSON.stringify([record, lines]), new RegExp(`${KEY}|client-secret|private prompt|source-secret-body|reply-body`));
});

test('Source 已提交流的上游中途断开：记录标 streamBroken，落盘一条完整记录；客户端在尝试途中取消记 499', async t => {
  const h = await machine(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const broken = await h.open((req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); gate.then(() => req.socket.destroy()); }, { id: 'broken', name: '断流' });
  await h.save({ g: { tiers: free([[broken.recordId, 'm']]) } });
  const response = await fetch(`${h.services.state.handles[0].url}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'g' }) });
  const reader = response.body.getReader();
  await reader.read();
  assert.equal((await h.status()).recent.at(-1).streamBroken, false);
  release();
  await reader.read().catch(() => {});
  await waitFor(async () => (await h.status()).recent.at(-1).streamBroken === true, '标记流中断');
  const requestId = response.headers.get('x-coda-router-request');
  assert.equal((await h.status()).recent.at(-1).requestId, requestId);

  const hung = await h.open(() => {}, { id: 'hung', name: '挂住' });
  await h.save({ g: { tiers: free([[hung.recordId, 'm']]) } });
  const controller = new AbortController();
  const pending = fetch(`${h.services.state.handles[0].url}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'g' }), signal: controller.signal }).catch(() => {});
  await waitFor(() => received(hung.up).length === 1, '请求到了挂住的上游');
  controller.abort();
  await pending;
  await waitFor(async () => (await h.status()).recent.length === 2, '499 记录');
  const [first, second] = (await h.status()).recent;
  assert.deepEqual([second.status, second.leafId, second.attempts, second.steps.map(({ outcome }) => outcome)], [499, null, 1, ['aborted']]);
  await h.router.stop();
  assert.deepEqual(traceOf(h).map(({ requestId: id, status, streamBroken }) => [id, status, streamBroken]), [[requestId, 200, true], [second.requestId, 499, false]]);
  assert.equal(first.streamBroken, true);
});
