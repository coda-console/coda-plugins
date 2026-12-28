// 来源「作为空间模型服务提供」：spaceService 开关（默认关闭，只有三种标准协议能开）、经 coda.modelServices.provide 登记（incarnation 持久、删后重建换新）、
// ready 的成败如实写进 status、关闭删除与停用时 dispose；路由器的 /sources/<id> 薄别名（同一套转发、Key 注入、凭据丢弃，Responses 正文二次校验）；
// 按 status.service 删掉同 ID 的物理叶子；含旧好友成员的策略快照照样合法、能同步。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ModelRouter } from '../../../plugins/model-router/lib/plugin.mjs';
import { validateSnapshot } from '../../../plugins/model-router/lib/policy.mjs';
import { normalizeSource } from '../../../plugins/model-router/lib/protocols.mjs';
import { createHarness, json, leaf, leafId, settle, snapshot, upstream, waitFor } from './harness.mjs';

const SOURCE = 'model-router/source@1';
const KEY = 'sk-SPACE-0123456789';
const free = members => [{ name: '免费', members }];
const BASES = { 'openai-completions': '/v1', 'openai-responses': '/v1', 'anthropic-messages': '' };

// 一台机器：真实的 ModelRouter + mock coda，状态目录可沿用（模拟重启）。
async function machine(t, { state = mkdtempSync(join(tmpdir(), 'model-router-space-')), leaves = [], services } = {}) {
  const h = createHarness({ state, leaves });
  if (services) Object.assign(h.services.state, services);
  const logs = [], router = new ModelRouter(h.coda, { log: text => logs.push(text), refreshMs: 3_600_000 });
  await router.start();
  let stopped = false;
  const stop = async () => { if (stopped) return; stopped = true; await router.stop(); h.host.close(); };
  t.after(stop);
  await settle();
  const origin = new URL(h.services.state.handles[0].url).origin;
  const save = async (config, extra = {}) => {
    const { response, body } = await h.admin('/sources', { method: 'POST', body: { ...config, ...extra } });
    return { status: response.status, body };
  };
  const record = async id => (await h.recordsOf(SOURCE)).find(({ key }) => key === id) ?? null;
  const provided = () => h.services.state.provided;
  return { ...h, router, logs, state, origin, save, record, provided, stop };
}
const cleanup = (t, state) => t.after(() => rmSync(state, { recursive: true, force: true }));
const config = (over = {}) => ({ id: 'main', name: '主上游', protocol: 'openai-completions', baseUrl: 'https://api.example.com/v1', ...over });
const uuidOf = handle => handle.service.slice(handle.service.lastIndexOf('/') + 1);

test('开关默认关闭：不写就是 false，记录与 status 里如实是关，不调 provide', async t => {
  const h = await machine(t);
  cleanup(t, h.state);
  const { status, body } = await h.save(config());
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.spaceService, false);
  assert.equal(normalizeSource(config()).source.spaceService, false);
  const record = await h.record('main');
  assert.equal(record.spec.spaceService, false);
  assert.equal(record.status.service, undefined);
  assert.equal((await h.call('status', {})).sources[0].spaceService, false);
  await settle();
  assert.deepEqual(h.provided(), []);
});

test('Gemini、Decisions、System One 来源不能打开：写入时就拒，什么也没存', async t => {
  const h = await machine(t);
  cleanup(t, h.state);
  for (const protocol of ['google-gemini', 'decisions', 'system-one']) {
    assert.match(normalizeSource(config({ protocol, spaceService: true })).problem, /只有 OpenAI Chat \/ Responses、Anthropic Messages 来源能作为空间模型服务提供/, protocol);
    const { status, body } = await h.save(config({ id: protocol, protocol, spaceService: true }));
    assert.equal(status, 400, protocol);
    assert.match(body.error.message, /只有 OpenAI Chat \/ Responses、Anthropic Messages/, protocol);
  }
  assert.match(normalizeSource(config({ spaceService: 'yes' })).problem, /spaceService 须为布尔/);
  assert.deepEqual((await h.admin('/sources')).body.sources, []);
  assert.deepEqual(h.provided(), []);
});

test('打开后按协议调 provide（回环 /sources/<id> 基址，OpenAI 带 /v1、Anthropic 不带）；ready 兑现后 status.service 是服务 ID', async t => {
  const h = await machine(t);
  cleanup(t, h.state);
  for (const [protocol, suffix] of Object.entries(BASES)) {
    const id = protocol.replace('-', '_');
    assert.equal((await h.save(config({ id, name: `来源 ${protocol}`, protocol, spaceService: true }))).status, 200);
    const handle = h.provided().at(-1);
    assert.match(handle.id, /^source-[0-9a-f]{24}$/);
    assert.deepEqual({ ...handle.entry, incarnation: typeof handle.entry.incarnation, revision: typeof handle.entry.revision }, { api: protocol, title: `来源 ${protocol}`, url: `${h.origin}/sources/${id}${suffix}`, incarnation: 'string', revision: 'string', keySet: false });
    await waitFor(async () => (await h.record(id)).status.service === uuidOf(handle), `${protocol} 的 status.service`);
    assert.equal((await h.record(id)).spec.spaceService, true);
  }
  const listed = (await h.call('status', {})).sources;
  assert.deepEqual(listed.map(({ id, spaceService, service }) => [id, spaceService, service]).sort(), h.provided().map(handle => [handle.entry.url.split('/')[4], true, uuidOf(handle)]).sort());
});

test('ready 失败（节点拒收）或 provide 当场拒绝：status 只写失败原因，没有 service；再保存一次会重试', async t => {
  const h = await machine(t);
  cleanup(t, h.state);
  h.services.state.reject = Object.assign(new Error('节点拒收：超出 500 条预算'), { code: 'invalid_state' });
  await h.save(config({ spaceService: true }));
  await waitFor(async () => (await h.record('main')).status.serviceError, '写进失败原因');
  let record = await h.record('main');
  assert.equal(record.status.serviceError, '节点拒收：超出 500 条预算');
  assert.equal(record.status.service, undefined);
  assert.equal((await h.call('status', {})).sources[0].serviceError, '节点拒收：超出 500 条预算');

  h.services.state.reject = null;
  h.services.state.refuse = Object.assign(new Error('名字与已有的服务重名'), { code: 'conflict' });
  await h.save(config({ spaceService: true, name: '改名' }));
  record = await h.record('main');
  assert.deepEqual([record.status.service, record.status.serviceError], [undefined, '名字与已有的服务重名']);

  h.services.state.refuse = null;
  await h.save(config({ spaceService: true, name: '再改名' }));
  await waitFor(async () => (await h.record('main')).status.service, '重试成功');
  record = await h.record('main');
  assert.deepEqual([record.status.service, record.status.serviceError], [uuidOf(h.provided().at(-1)), undefined]);
});

test('provide 给回新址 coda://coda.model/source/<UUID>：status.service 仍是裸 UUID；别的接口、别的类型、带参数的不收，撤下登记并写明原因，再保存会重试', async t => {
  const h = await machine(t);
  cleanup(t, h.state);
  h.services.state.serviceOf = (api, uuid) => `coda://coda.model/source/${uuid}`;
  await h.save(config({ spaceService: true }));
  await waitFor(async () => (await h.record('main')).status.service, '登记好');
  assert.deepEqual([(await h.record('main')).status.service, (await h.record('main')).status.serviceError], [uuidOf(h.provided().at(-1)), undefined]);
  let n = 0;
  for (const serviceOf of [(api, uuid) => `coda://coda.model/receiver/${uuid}`, (api, uuid) => `coda://coda.model/source/${uuid}?model=x`, (api, uuid) => `coda://${api}/${uuid}?model=x`, (api, uuid) => `coda://openai-responses/${uuid}`,
    (api, uuid) => `coda://alice.model/source/${uuid}`, api => `coda://${api}/main`]) {
    h.services.state.serviceOf = serviceOf;
    await h.save(config({ spaceService: true, name: `改名 ${++n}` }));
    await waitFor(async () => (await h.record('main')).status.serviceError, '写进失败原因');
    const { status } = await h.record('main'), handle = h.provided().at(-1);
    assert.equal(status.service, undefined);
    assert.equal(status.serviceError, `登记给回的不是 openai-completions 的模型服务引用：${handle.service}`);
    assert.equal(handle.disposed, true);
    h.services.state.serviceOf = undefined;
    await h.save(config({ spaceService: true, name: `改名 ${++n}` }));
    await waitFor(async () => (await h.record('main')).status.service, '重试成功');
    assert.deepEqual([(await h.record('main')).status.service, (await h.record('main')).status.serviceError], [uuidOf(h.provided().at(-1)), undefined]);
  }
});

test('incarnation：重启、关掉再打开都不变（服务 ID 不变）；删掉后同 id 重建换新的；关闭、删除与停用都 dispose 并清掉 status.service', async t => {
  const state = mkdtempSync(join(tmpdir(), 'model-router-space-'));
  cleanup(t, state);
  const first = await machine(t, { state });
  await first.save(config({ spaceService: true }));
  const born = first.provided()[0];
  await waitFor(async () => (await first.record('main')).status.service, '首次登记');
  const service = (await first.record('main')).status.service;
  // 改别的配置不动登记
  await first.save(config({ spaceService: true, models: ['m1'] }));
  assert.equal(first.provided().length, 1);
  assert.equal(born.disposed, false);
  // 停用：撤下登记
  await first.stop();
  assert.equal(born.disposed, true);

  const second = await machine(t, { state });
  await waitFor(async () => (await second.record('main'))?.status.service === service, '重启后同一服务 ID');
  const again = second.provided()[0];
  assert.equal(again.entry.incarnation, born.entry.incarnation);
  // 关掉：dispose，status.service 清掉
  await second.save(config({ spaceService: false }));
  assert.equal(again.disposed, true);
  assert.equal((await second.record('main')).status.service, undefined);
  // 再打开：同一 incarnation、同一服务 ID
  await second.save(config({ spaceService: true }));
  const reopened = second.provided().at(-1);
  assert.equal(reopened.entry.incarnation, born.entry.incarnation);
  await waitFor(async () => (await second.record('main')).status.service === service, '再打开后同一服务 ID');
  // 删除：dispose；同 id 重建换新的 incarnation，服务 ID 随之不同
  assert.equal((await second.admin('/sources/delete', { method: 'POST', body: { id: 'main' } })).response.status, 200);
  assert.equal(reopened.disposed, true);
  await second.save(config({ spaceService: true }));
  const rebuilt = second.provided().at(-1);
  assert.notEqual(rebuilt.entry.incarnation, born.entry.incarnation);
  await waitFor(async () => (await second.record('main')).status.service, '重建后登记');
  assert.notEqual((await second.record('main')).status.service, service);
});

test('/sources/<id>：只有打开了开关的本机来源可达；同一套转发：路径白名单、丢弃调用方凭据、注入持有机的 Key', async t => {
  const up = await upstream(json(200, { id: 'x', model: 'real' }));
  t.after(() => up.close());
  const h = await machine(t);
  cleanup(t, h.state);
  await h.save(config({ baseUrl: `${up.url}/v1`, spaceService: true }), { apiKeyAction: 'set', apiKey: KEY });
  await h.save(config({ id: 'claude', protocol: 'anthropic-messages', baseUrl: up.url, spaceService: true }), { apiKeyAction: 'set', apiKey: KEY });
  await h.save(config({ id: 'closed', baseUrl: `${up.url}/v1` }), { apiKeyAction: 'set', apiKey: KEY });
  const post = (path, body = { model: 'm' }, headers = {}) => fetch(`${h.origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer client-secret', 'x-api-key': 'client-key', ...headers }, body: JSON.stringify(body) });

  const chat = await post('/sources/main/v1/chat/completions?key=leak');
  assert.equal(chat.status, 200);
  assert.deepEqual(await chat.json(), { id: 'x', model: 'real' });
  const sent = up.requests.at(-1);
  assert.deepEqual([sent.method, sent.url, sent.headers.authorization, sent.headers['x-api-key']], ['POST', '/v1/chat/completions', `Bearer ${KEY}`, undefined]);

  assert.equal((await post('/sources/claude/v1/messages')).status, 200);
  const claude = up.requests.at(-1);
  assert.deepEqual([claude.url, claude.headers['x-api-key'], claude.headers.authorization], ['/v1/messages', KEY, undefined]);

  const count = up.requests.length;
  for (const path of ['/sources/closed/v1/chat/completions', '/sources/nobody/v1/chat/completions']) assert.equal((await post(path)).status, 404, path);
  assert.equal((await post('/sources/main/v1/embeddings')).status, 400, '白名单外的路径');
  assert.equal((await fetch(`${h.origin}/sources/main/v1/chat/completions`)).status, 405, '方法不对');
  assert.equal(up.requests.length, count, '都没有发上游');
});

test('/sources/<id> 的 Responses 正文二次校验（extraBody 合并之后）：previous_response_id、conversation、background: true、store: true 都 400 不转发；store 没写补 false', async t => {
  const up = await upstream(json(200, { id: 'resp' }));
  t.after(() => up.close());
  const h = await machine(t);
  cleanup(t, h.state);
  await h.save(config({ id: 'resp', protocol: 'openai-responses', baseUrl: `${up.url}/v1`, spaceService: true }), { apiKeyAction: 'set', apiKey: KEY });
  await h.save(config({ id: 'sticky', protocol: 'openai-responses', baseUrl: `${up.url}/v1`, spaceService: true, extraBody: { store: true } }), { apiKeyAction: 'set', apiKey: KEY });
  const post = (id, body, type = 'application/json') => fetch(`${h.origin}/sources/${id}/v1/responses`, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) });
  const refused = [
    [{ model: 'm', previous_response_id: 'resp_1' }, /previous_response_id/],
    [{ model: 'm', conversation: 'conv_1' }, /conversation/],
    [{ model: 'm', background: true }, /background/],
    [{ model: 'm', store: true }, /store/],
  ];
  for (const [body, pattern] of refused) {
    const response = await post('resp', body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.match((await response.json()).error.message, pattern);
  }
  const merged = await post('sticky', { model: 'm' });
  assert.equal(merged.status, 400, 'extraBody 里的 store: true 合并后同样拒');
  assert.equal((await post('resp', { model: 'm', store: true }, 'text/plain')).status, 400, '不看内容类型，一律按 JSON 查');
  assert.equal(up.requests.length, 0, '都没有转发');

  assert.equal((await post('resp', { model: 'm', input: 'hi' })).status, 200);
  assert.deepEqual(JSON.parse(up.requests.at(-1).body), { model: 'm', input: 'hi', store: false });
  assert.equal((await post('resp', { model: 'm', store: false, background: false })).status, 200);
  assert.deepEqual(JSON.parse(up.requests.at(-1).body), { model: 'm', store: false, background: false });
});

test('叶子去重：带 status.service 的来源，删掉 ID 等于它的物理叶子，保留来源叶子', async t => {
  const twin = leafId(7), other = leafId(8);
  const h = await machine(t, { leaves: [leaf(7, 'http://127.0.0.1:1/v1'), leaf(8, 'http://127.0.0.1:2/v1')] });
  cleanup(t, h.state);
  h.peers.add({ id: 'src-b', spec: { id: 'remote', name: '远端', protocol: 'openai-completions', baseUrlHost: 'b.example.com', authMode: 'configured', models: [], capabilities: ['text'], enabled: true, spaceService: true, keySet: true, configRevision: 1 },
    status: { machine: 'Mac B', ready: true, refreshedAt: 1, service: twin } });
  await waitFor(() => h.router.leaves.some(({ id }) => id === 'src-b'), '来源叶子出现');
  assert.deepEqual(h.router.leaves.map(({ id, origin }) => [id, origin]), [[other, 'service'], ['src-b', 'source']]);
  assert.deepEqual((await h.call('status', {})).leaves.map(({ id }) => id), [other]);
  // 没带 status.service 的来源不影响物理表（不按 ref 前缀猜）
  h.peers.change('src-b', { status: { machine: 'Mac B', ready: true, refreshedAt: 2 } });
  await waitFor(() => h.router.leaves.some(({ id }) => id === twin), '物理叶子回来');
});

test('含旧好友分享成员的策略快照（型号到旧版上限 217 个字符）照样合法、能同步、重启后照样载入；这些成员按叶子缺席跳过，同组与别的组照常路由', async t => {
  const up = await upstream(json(200, { id: 'ok', model: 'm' }));
  t.after(() => up.close());
  const state = mkdtempSync(join(tmpdir(), 'model-router-space-'));
  cleanup(t, state);
  const leaves = [leaf(1, `${up.url}/v1`)];
  const h = await machine(t, { state, leaves });
  const old = '0123456789abcdef', longest = `${old}/${'u'.repeat(200)}`;
  assert.equal(longest.length, 217);
  const spec = { mixed: { tiers: free([[old, longest], [1, 'm']]) }, gone: { tiers: free([[old, longest]]) }, plain: { tiers: free([[1, 'm']]) } };
  assert.equal(validateSnapshot(snapshot(5, 'machine-zzzz', spec)), null);
  assert.match(validateSnapshot(snapshot(5, 'machine-zzzz', { g: { tiers: free([[old, `${longest}u`]]) } })), /model 须为非空字符串/, '超过旧版上限仍拒');
  assert.match(validateSnapshot(snapshot(5, 'machine-zzzz', { g: { tiers: free([[1, 'u'.repeat(201)]]) } })), /model 须为非空字符串/, 'UUID 叶子仍是 200');

  h.emit(snapshot(5, 'machine-zzzz', spec));
  await waitFor(async () => (await h.call('status', {})).version?.generation === 5, '同步来的策略生效');
  assert.equal((await h.own()).spec.version.generation, 5, '原样抄进本机记录');
  const ask = async (target, model) => {
    const port = new URL(target.services.state.handles[0].url).port;
    return fetch(`http://127.0.0.1:${port}/openai/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }) });
  };
  for (const group of ['mixed', 'plain']) {
    const response = await ask(h, group);
    assert.deepEqual([response.status, response.headers.get('x-coda-router-leaf')], [200, leafId(1)], group);
  }
  assert.equal((await ask(h, 'gone')).status, 503, '只有好友成员的组：成员叶子缺席');
  assert.ok(up.requests.filter(({ method }) => method === 'POST').every(({ body }) => JSON.parse(body).model === 'm'), '好友成员一次也没发出');

  await h.stop();
  const again = await machine(t, { state, leaves });
  assert.equal((await again.call('status', {})).version?.generation, 5, '重启后从 policy.json 载入，不丢');
  assert.equal((await ask(again, 'mixed')).status, 200);
  assert.deepEqual([...h.logs, ...again.logs].filter(text => /不合规则|出错|忽略/.test(text)), []);
});

test('revision：首次登记就带，来源从含 vision 改成纯文本后 update 带新的 revision，服务 ID 不变、不重新登记', async t => {
  const h = await machine(t);
  cleanup(t, h.state);
  await h.save(config({ spaceService: true, capabilities: ['text', 'vision'] }));
  const handle = h.provided().at(-1);
  assert.match(handle.entry.revision, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(handle.entry).includes(KEY));
  await waitFor(async () => (await h.record('main')).status.service, '首次登记');
  const service = (await h.record('main')).status.service;
  await h.save(config({ spaceService: true, capabilities: ['text', 'vision', 'structured'] }));
  assert.deepEqual(handle.updates, []);   // 模态不变：revision 不变，不更新
  await h.save(config({ spaceService: true, capabilities: ['text'] }));
  assert.equal(handle.updates.length, 1);
  assert.match(handle.updates[0].revision, /^[0-9a-f]{16}$/);
  assert.notEqual(handle.updates[0].revision, handle.entry.revision);
  assert.equal(h.provided().length, 1);
  assert.equal(handle.disposed, false);
  assert.equal((await h.record('main')).status.service, service);
  // 重启后（沿用状态目录）首次登记带的就是新模态的 revision。
  await h.stop();
  const again = await machine(t, { state: h.state });
  await waitFor(async () => (await again.record('main'))?.status.service === service, '重启后同一服务 ID');
  assert.equal(again.provided()[0].entry.revision, handle.updates[0].revision);
});
