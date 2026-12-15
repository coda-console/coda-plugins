// 收到的好友分享（本机 friends/model-share@1 的 catalog 与 call）投影成只读叶子：没装 friends 时缺席；目录变化随机器记录的周期重读增减；
// 按协议进逻辑组、经 call 流转发（SSE、状态码、Retry-After、取消原样）；403 按成员失败冷却并切换；策略同步到没有这片叶子的机器按缺席处理。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ModelRouter } from '../../../plugins/model-router/lib/plugin.mjs';
import { LIMITS, validateSnapshot } from '../../../plugins/model-router/lib/policy.mjs';
import { TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { FakeTimers, createHarness, groups, settle, snapshot, waitFor } from './harness.mjs';

const SHARE = 'friends/model-share@1', RECORD = 'friends-share-local';
const CHAT = 'aaaaaaaaaaaaaaa1', RESP = 'bbbbbbbbbbbbbbb2', ANT = 'ccccccccccccccc3', CHAT2 = 'ddddddddddddddd4';
const free = members => [{ name: '免费', members }];
const share = (id, api, displayName = `分享 ${id.slice(-1)}`) => ({ id, api, displayName, issuerRoot: 'root-friend-1', models: [{ id: `${id}/up`, upstream: 'up', displayName: 'Up' }] });
const encode = text => new TextEncoder().encode(text);
const SSE = 'data: {"n":1}\n\ndata: [DONE]\n\n';
const sse = () => new Response(new ReadableStream({
  start(controller) {
    controller.enqueue(encode('data: {"n":1}\n\n'));
    setTimeout(() => { controller.enqueue(encode('data: [DONE]\n\n')); controller.close(); }, 20);
  },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

// 本机 friends 的替身：`installed` 为假时列 friends/model-share@1 回 not_found（没装）；`error` 给了 catalog 就抛 service_unavailable；
// `leaves` 是 catalog 的叶子；`gate` 给了 catalog 就等它；`call(request)` 回答 call 流。`opened` 记下每次开流；`friends.counts` 数 catalog 与机器记录的读取。
function attachFriends(h, friends) {
  const opened = [], { list, query, openStream } = h.coda, counts = friends.counts = { catalog: 0, machines: 0 };
  h.coda.list = async (kind, filter) => {
    if (kind === 'coda/machine@1') counts.machines++;
    if (kind !== SHARE) return list(kind, filter);
    if (!friends.installed) throw Object.assign(new Error('没有这个协议'), { code: 'not_found', effects: 'none' });
    return [{ id: RECORD, owner: TEST_OWNER, location: 'local', plugin: 'friends', local: true, spec: {}, status: {}, version: '1' }];
  };
  h.coda.query = async (ref, operation, input) => {
    if (ref.kind !== SHARE) return query(ref, operation, input);
    assert.deepEqual([ref.id, operation, input], [RECORD, 'catalog', {}]);
    counts.catalog++;
    await friends.gate;
    if (friends.error) throw Object.assign(new Error(friends.error), { code: 'service_unavailable', effects: 'none' });
    return { revision: 'r', truncated: false, leaves: structuredClone(friends.leaves) };
  };
  h.coda.openStream = async (ref, name, options = {}) => {
    if (ref.kind !== SHARE) return openStream(ref, name, options);
    const { method, suffix, search, headers, body, signal } = options, request = new Request(`http://localhost${suffix}${search}`, { method, headers, body, signal });
    opened.push({ id: ref.id, name, method, suffix, search, headers, body, request });
    return friends.call(request);
  };
  return opened;
}

async function machine(t, friends) {
  const state = mkdtempSync(join(tmpdir(), 'model-router-friends-')), logs = [], timers = new FakeTimers();
  const h = createHarness({ state });
  const opened = attachFriends(h, friends);
  const router = new ModelRouter(h.coda, { log: text => logs.push(text), refreshMs: 3_600_000, timers });
  await router.start();
  t.after(async () => { await router.stop(); h.host.close(); rmSync(state, { recursive: true, force: true }); });
  await settle();
  const [openai, responses, anthropic, gemini] = h.services.state.handles.map(({ url }) => url);
  const urls = { 'openai-completions': `${openai}/chat/completions`, 'openai-responses': `${responses}/responses`, 'anthropic-messages': `${anthropic}/v1/messages` };
  const status = () => h.call('status', {});
  const save = spec => h.call('save', { groups: groups(spec) });
  const ask = async (api, body = {}, init = {}) => {
    const response = await fetch(urls[api], { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer client-secret' }, body: JSON.stringify({ model: 'g', ...body }), ...init });
    return { response, status: response.status, headers: response.headers, text: await response.text() };
  };
  // 机器记录的周期重读（30 秒）里一并重读好友目录；等它排好下一轮才算这一轮做完。
  const tick = async () => { timers.fire(30_000); await waitFor(() => timers.live(30_000).length === 1, '下一轮机器重读'); };
  const friendIds = async () => (await status()).friends.map(({ id }) => id);
  return { ...h, router, logs, opened, timers, gemini, status, save, ask, tick, friendIds };
}

test('没装 friends：照常启动与路由，好友叶子缺席、引用它的成员跳过，不记日志；目录暂时读不到也按缺席处理，只记一次，恢复后叶子回来', async t => {
  const friends = { installed: false, leaves: [share(CHAT, 'openai-completions')], call: () => sse() };
  const h = await machine(t, friends);
  assert.deepEqual((await h.status()).friends, []);
  await h.save({ g: { tiers: free([[CHAT, `${CHAT}/up`]]) } });
  assert.equal((await h.ask('openai-completions')).status, 503, '好友叶子缺席：组里没有可用的叶子');
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.logs.filter(text => text.includes('好友')), [], '没装 friends 不记日志');

  Object.assign(friends, { installed: true, error: 'friends 还没起来' });
  await h.tick();
  await h.tick();
  assert.deepEqual((await h.status()).friends, []);
  assert.equal(h.logs.filter(text => text.includes('好友叶子按缺席处理')).length, 1, '同一个原因只记一次');

  delete friends.error;
  await h.tick();
  assert.deepEqual(await h.friendIds(), [CHAT]);
  const { status, text } = await h.ask('openai-completions');
  assert.equal(status, 200);
  assert.equal(text, SSE);
});

test('目录变化：新增的分享成为叶子、撤回的随即缺席；叶子 ID 沿用 friends 给的，models 操作答目录里的型号', async t => {
  const friends = { installed: true, leaves: [share(CHAT, 'openai-completions'), share(ANT, 'anthropic-messages')], call: () => json(200, { ok: true }) };
  const h = await machine(t, friends);
  await waitFor(async () => (await h.friendIds()).length === 2, '首次读到目录');
  assert.deepEqual((await h.status()).friends, friends.leaves.map(({ id, api, displayName, issuerRoot, models }) => ({ id, api, displayName, issuerRoot, models })));
  await h.save({ g: { tiers: free([[CHAT, `${CHAT}/up`]]) } });
  assert.equal((await h.ask('openai-completions')).status, 200);

  friends.leaves = [share(ANT, 'anthropic-messages', '改了显示名'), share(RESP, 'openai-responses')];
  await h.tick();
  assert.deepEqual(await h.friendIds(), [ANT, RESP], '撤回的移除、新增的加入');
  assert.equal((await h.status()).friends[0].displayName, '改了显示名', '显示名变了叶子 ID 不变');
  const calls = h.opened.length;
  assert.equal((await h.ask('openai-completions')).status, 503, '撤回的叶子缺席');
  assert.equal(h.opened.length, calls, '不再转给已撤回的分享');
  assert.deepEqual(await h.call('models', { leafId: RESP }), { ids: [`${RESP}/up`] });
  await assert.rejects(h.call('models', { leafId: CHAT }), { code: 'not_found' });
});

test('三种协议的好友叶子在对应接口的组里被选中，经 call 流按协议路径转发，SSE 原样透传；协议不符的组选不到', async t => {
  const friends = { installed: true, leaves: [share(CHAT, 'openai-completions'), share(RESP, 'openai-responses'), share(ANT, 'anthropic-messages')], call: () => sse() };
  const h = await machine(t, friends);
  await waitFor(async () => (await h.friendIds()).length === 3, '读到目录');
  const cases = [['openai-completions', CHAT, '/chat/completions'], ['openai-responses', RESP, '/responses'], ['anthropic-messages', ANT, '/messages']];
  await h.save(Object.fromEntries(cases.map(([api, id]) => [`g-${api}`, { api, tiers: free([[id, `${id}/up`]]) }])));
  for (const [api, id, path] of cases) {
    const { status, headers, text } = await h.ask(api, { model: `g-${api}`, stream: true, messages: [] }, api === 'anthropic-messages' ? { headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' } } : {});
    assert.equal(status, 200, api);
    assert.equal(text, SSE, `${api} SSE 原样`);
    assert.match(headers.get('content-type'), /event-stream/);
    assert.equal(headers.get('x-coda-router-leaf'), id);
    const opened = h.opened.at(-1);
    assert.deepEqual([opened.id, opened.name, opened.method, opened.suffix, opened.search], [RECORD, 'call', 'POST', path, `?leaf=${id}`], api);
    assert.deepEqual(JSON.parse(opened.body), { model: `${id}/up`, stream: true, messages: [] });
    assert.ok(!JSON.stringify(opened.headers).includes('client-secret'), '客户端凭据不转发');
    assert.deepEqual((await h.status()).recent.at(-1).leafId, id);
  }
  // Chat 的分享放进组的 Anthropic 接口：接口不符，选不到。
  await h.save({ x: { api: 'anthropic-messages', tiers: free([[CHAT, `${CHAT}/up`]]) } });
  const calls = h.opened.length;
  assert.equal((await h.ask('anthropic-messages', { model: 'x' })).status, 503);
  assert.equal(h.opened.length, calls);
  assert.deepEqual(h.logs.filter(text => /出错|失败/.test(text)), []);
});

test('客户端中途走了：取消传到 friends 的 call 流', async t => {
  let request;
  const friends = { installed: true, leaves: [share(CHAT, 'openai-completions')], call: one => {
    request = one;
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(encode('data: {"n":1}\n\n')); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  } };
  const h = await machine(t, friends);
  await waitFor(async () => (await h.friendIds()).length === 1, '读到目录');
  await h.save({ g: { tiers: free([[CHAT, `${CHAT}/up`]]) } });
  const stop = new AbortController();
  const response = await fetch(h.services.state.handles[0].url + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'g' }), signal: stop.signal });
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: {"n":1}\n\n');
  stop.abort();
  await waitFor(() => request.signal.aborted, 'call 流收到取消');
});

test('持有机拒绝（403）：按成员失败冷却这个额度池、换下一个成员；之后的请求跳过它', async t => {
  const friends = { installed: true, leaves: [share(CHAT, 'openai-completions'), share(CHAT2, 'openai-completions')], call: request => new URL(request.url).searchParams.get('leaf') === CHAT
    ? json(403, { error: { type: 'permission_error', code: 'revoked', message: '这个模型的分享已撤销或你无权使用' } })
    : json(200, { id: 'ok' }) };
  const h = await machine(t, friends);
  await waitFor(async () => (await h.friendIds()).length === 2, '读到目录');
  await h.save({ g: { tiers: free([[CHAT, `${CHAT}/up`], [CHAT2, `${CHAT2}/up`]]) } });
  const { status, headers, text } = await h.ask('openai-completions');
  assert.equal(status, 200);
  assert.equal(text, '{"id":"ok"}');
  assert.equal(headers.get('x-coda-router-leaf'), CHAT2);
  const { recent, cooldowns } = await h.status();
  assert.equal(recent.at(-1).switched, true);
  assert.deepEqual(recent.at(-1).steps.map(({ action, leafId, status: code, cooldownScope, cooldownKind }) => [action, leafId, code, cooldownScope, cooldownKind]),
    [['failed', CHAT, 403, 'pool', 'other'], ['forwarded', CHAT2, 200, undefined, undefined]]);
  assert.deepEqual(cooldowns.map(({ scope, key }) => [scope, key]), [['pool', `${CHAT}:${CHAT}/up`]]);
  const before = h.opened.length;
  assert.equal((await h.ask('openai-completions')).status, 200);
  assert.deepEqual(h.opened.slice(before).map(({ search }) => search), [`?leaf=${CHAT2}`], '冷却中的成员直接跳过');
});

test('只有一个成员时失败响应原样回客户端：状态码与 Retry-After 透传，按普通限流冷却', async t => {
  const friends = { installed: true, leaves: [share(ANT, 'anthropic-messages')], call: () => json(429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, { 'retry-after': '7' }) };
  const h = await machine(t, friends);
  await waitFor(async () => (await h.friendIds()).length === 1, '读到目录');
  await h.save({ g: { api: 'anthropic-messages', tiers: free([[ANT, `${ANT}/up`]]) } });
  const { status, headers, text } = await h.ask('anthropic-messages');
  assert.equal(status, 429);
  assert.equal(headers.get('retry-after'), '7');
  assert.deepEqual(JSON.parse(text), { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } });
  assert.deepEqual((await h.status()).cooldowns.map(({ scope, key, reason }) => [scope, key, reason]), [['pool', `${ANT}:${ANT}/up`, 'HTTP 429']]);
});

test('跨机同步：别台的策略引用了本机没有的好友叶子，照常生效，成员按缺席跳过、不报错；leafId 只认 UUID 或 16 位十六进制', async t => {
  const h = await machine(t, { installed: false, leaves: [], call: () => sse() });
  h.emit(snapshot(5, 'machine-zzzz', { g: { tiers: free([[CHAT, `${CHAT}/up`]]) } }));
  await waitFor(async () => (await h.status()).version?.generation === 5, '同步来的策略生效');
  assert.deepEqual((await h.status()).groups['openai-completions'], ['g']);
  assert.equal((await h.ask('openai-completions')).status, 503);
  assert.deepEqual(h.logs.filter(text => /不合规则|出错/.test(text)), []);
  assert.equal(validateSnapshot(snapshot(1, 'e', { g: { tiers: free([[CHAT, 'm']]) } })), null);
  for (const bad of ['aaaaaaaaaaaaaaa', 'AAAAAAAAAAAAAAA1', 'aaaaaaaaaaaaaaa1x'])
    assert.match(validateSnapshot(snapshot(1, 'e', { g: { tiers: free([[bad, 'm']]) } })), /leafId 须为 UUID 或好友分享的叶子 ID/, bad);
});

test('混合组：好友叶子按自身协议进组；Gemini 入口在本机翻成 Chat 后也能用到好友的 Chat 叶子，持有机那边收到的仍是 Chat', async t => {
  const friends = { installed: true, leaves: [share(CHAT, 'openai-completions'), share(ANT, 'anthropic-messages')], call: request => new URL(request.url).pathname === '/chat/completions'
    ? json(200, { choices: [{ index: 0, message: { role: 'assistant', content: '来自好友' }, finish_reason: 'stop' }] })
    : json(200, { type: 'message', content: [] }) };
  const h = await machine(t, friends);
  await waitFor(async () => (await h.friendIds()).length === 2, '读到目录');
  const chat = groups({ g: { tiers: free([[CHAT, `${CHAT}/up`]]) } }).g, ant = groups({ g: { api: 'anthropic-messages', tiers: free([[ANT, `${ANT}/up`]]) } }).g;
  await h.call('save', { groups: { g: { ...chat, apis: { ...chat.apis, ...ant.apis } } }, gemini: { defaultGroup: 'g', models: {} } });
  const response = await fetch(`${h.gemini}/v1beta/models/gemini-x:generateContent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }) });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).candidates[0].content, { role: 'model', parts: [{ text: '来自好友' }] });
  const viaGemini = h.opened.at(-1);
  assert.deepEqual([viaGemini.suffix, viaGemini.search], ['/chat/completions', `?leaf=${CHAT}`], 'Gemini 入口走组的 Chat 接口，到好友的 Chat 叶子');
  const sent = JSON.parse(viaGemini.body);
  assert.equal(sent.model, `${CHAT}/up`);
  assert.deepEqual(sent.messages, [{ role: 'user', content: 'hi' }], '持有机收到的是 Chat 请求');
  assert.equal((await h.ask('anthropic-messages')).status, 200);
  assert.deepEqual([h.opened.at(-1).suffix, h.opened.at(-1).search], ['/messages', `?leaf=${ANT}`], '同一组的 Anthropic 接口到好友的 Anthropic 叶子');
});

test('好友型号的长度：为 17 个字符的稳定前缀另留长度；models 只答能存进成员的，去重、排序、至多 2000 个', async t => {
  const fits = 'x'.repeat(LIMITS.text), long = 'y'.repeat(LIMITS.text + 1);
  const model = upstream => ({ id: `${CHAT}/${upstream}`, upstream, displayName: upstream });
  const friends = { installed: true, leaves: [{ ...share(CHAT, 'openai-completions'), models: [model('b'), model(fits), model(long), model('a'), model('b')] }], call: () => json(200, {}) };
  const h = await machine(t, friends);
  await waitFor(async () => (await h.friendIds()).length === 1, '读到目录');
  assert.deepEqual(await h.call('models', { leafId: CHAT }), { ids: [`${CHAT}/a`, `${CHAT}/b`, `${CHAT}/${fits}`] });
  await h.save({ g: { tiers: free([[CHAT, `${CHAT}/${fits}`]]) } });
  await assert.rejects(h.save({ g: { tiers: free([[CHAT, `${CHAT}/${long}`]]) } }), { code: 'invalid_input' });
  assert.match(validateSnapshot(snapshot(1, 'e', { g: { tiers: free([[1, `${CHAT}/${fits}`]]) } })), /model 须为非空字符串/, '不是好友叶子的成员不多留长度');
  friends.leaves = [{ ...share(CHAT, 'openai-completions'), models: Array.from({ length: 2001 }, (_, i) => model(`m${String(i).padStart(4, '0')}`)) }];
  await h.tick();
  const { ids } = await h.call('models', { leafId: CHAT });
  assert.equal(ids.length, 2000);
  assert.deepEqual([ids[0], ids.at(-1)], [`${CHAT}/m0000`, `${CHAT}/m1999`]);
});

test('好友目录读得慢：机器记录照常按周期重读，在途的好友读取合并成一次，读完后叶子出现', async t => {
  let open;
  const friends = { installed: true, gate: new Promise(resolve => { open = resolve; }), leaves: [share(CHAT, 'openai-completions')], call: () => json(200, {}) };
  const h = await machine(t, friends);
  await waitFor(() => friends.counts.catalog === 1, '启动时开始读目录');
  const machines = friends.counts.machines;
  await h.tick();
  await h.tick();
  assert.equal(friends.counts.machines, machines + 2, '目录还没读完，机器记录照常重读了两轮');
  assert.equal(friends.counts.catalog, 1, '在途的好友读取合并，不再另发');
  assert.deepEqual(await h.friendIds(), []);
  open();
  await waitFor(async () => (await h.friendIds()).length === 1, '读完后叶子出现');
  await h.tick();
  await waitFor(() => friends.counts.catalog === 2, '下一轮再读');
});
