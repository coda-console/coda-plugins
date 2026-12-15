// 窗口上限：叶子 /models 的字段解析、路由器 /models 透出、revision 联动，以及后台缓存刷新的生命周期（用本地假上游与 FakeTimers）。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { activate, deactivate } from '../../../plugins/model-router/main.mjs';
import { fetchModelIds, fetchModels } from '../../../plugins/model-router/lib/models.mjs';
import { LeafMetadata } from '../../../plugins/model-router/lib/metadata.mjs';
import { revisionOf } from '../../../plugins/model-router/lib/revision.mjs';
import { Cooldowns, RouterServer } from '../../../plugins/model-router/lib/router.mjs';
import { FakeTimers, createHarness, groups, json, leaf, settle, snapshot, upstream, waitFor } from './harness.mjs';

const free = members => [{ name: '免费', members }];
const API = 'openai-completions';

test('fetchModels：窗口字段按别名优先级解析，非法值回退，不读 meta.n_ctx_train，同 id 取先出现的', async t => {
  const up = await upstream(json(200, { data: [
    { id: 'a', context_length: 100, context_window: 200, max_output_tokens: 10, max_tokens: 20 },
    { id: 'b', context_length: -1, context_window: 1.5, max_model_len: 300, max_input_tokens: 400, max_completion_tokens: '9', max_tokens: 30 },
    { id: 'c', meta: { n_ctx_train: 999 } },
    { id: 'd', context_length: 2 ** 60, context_window: 0, max_input_tokens: 8, max_output_tokens: null, max_output_length: 5 },
    { id: 'a', context_length: 1 },
    { id: 'e', max_completion_tokens: 7, max_tokens: 6 },
    { id: '' }, { notId: 1 },
  ] }));
  t.after(() => up.close());
  const { models, complete } = await fetchModels(leaf(1, `${up.url}/v1`));
  assert.ok(complete);
  assert.deepEqual([...models], [
    ['a', { context_length: 100, max_output_tokens: 10 }],
    ['b', { context_length: 300, max_output_tokens: 30 }],
    ['c', {}],
    ['d', { context_length: 8, max_output_tokens: 5 }],
    ['e', { max_output_tokens: 7 }],
  ]);
});

test('fetchModels 不截断个数；fetchModelIds 仍排序、去重并截到 2000 个', async t => {
  const data = Array.from({ length: 2500 }, (_, i) => ({ id: `m-${String(i).padStart(5, '0')}` })).concat({ id: 'zzz-last', context_length: 5 }, { id: 'm-00001' });
  const up = await upstream(json(200, { data }));
  t.after(() => up.close());
  const target = leaf(1, up.url);
  const { models } = await fetchModels(target);
  assert.equal(models.size, 2501);
  assert.deepEqual(models.get('zzz-last'), { context_length: 5 });
  const ids = await fetchModelIds(target);
  assert.equal(ids.length, 2000);
  assert.deepEqual([ids[0], ids.at(-1)], ['m-00000', 'm-01999']);
});

test('fetchModels：signal 取消在途请求', async t => {
  const up = await upstream(() => {});
  t.after(() => up.close());
  const controller = new AbortController();
  const pending = fetchModels(leaf(1, up.url), { signal: controller.signal });
  await waitFor(() => up.requests.length === 1, '请求到达');
  controller.abort();
  await assert.rejects(pending);
});

test('RouterServer /models：已知的上限随组透出，缺失的省略，组名照样完整', async t => {
  const state = { policy: snapshot(1, 'a', { a: { tiers: free([[1, 'm']]) }, b: { tiers: free([[1, 'm']]) }, c: { tiers: free([[1, 'm']]) } }) };
  const limits = { a: { context_length: 1000, max_output_tokens: 50 }, b: { context_length: 2000 } };
  const server = new RouterServer({ getPolicy: () => state.policy, getLeaves: () => [], getLimits: name => limits[name] ?? {}, cooldowns: new Cooldowns() });
  const port = await server.listen();
  t.after(() => server.close());
  const answer = await fetch(`http://127.0.0.1:${port}/openai/v1/models`);
  assert.equal(answer.status, 200);
  const { data } = await answer.json();
  assert.deepEqual(data.map(({ id, context_length: c, max_output_tokens: o }) => [id, c, o]), [['a', 1000, 50], ['b', 2000, undefined], ['c', undefined, undefined]]);
  assert.ok(!('max_output_tokens' in data[1]) && !('context_length' in data[2]));
  const plain = new RouterServer({ getPolicy: () => state.policy, getLeaves: () => [], cooldowns: new Cooldowns() });   // 不给 getLimits 也照常
  const other = await plain.listen();
  t.after(() => plain.close());
  assert.ok(!('context_length' in (await (await fetch(`http://127.0.0.1:${other}/openai/v1/models`)).json()).data[0]));
});

test('revisionOf：没有上限时与只哈希组名的旧值一致，上限出现、变化、消失时变化', () => {
  const snap = snapshot(1, 'a', { a: { tiers: free([[1, 'm']]) }, b: { tiers: free([[1, 'm']]) } });
  const legacy = createHash('sha256').update('a\nb').digest('hex').slice(0, 16);
  assert.equal(revisionOf(snap, API), legacy);
  assert.equal(revisionOf(snap, API, () => ({})), legacy);
  const state = {};
  const get = name => state[name] ?? {};
  const base = revisionOf(snap, API, get);
  state.a = { context_length: 100 };
  const withContext = revisionOf(snap, API, get);
  assert.notEqual(withContext, base);
  state.a = { context_length: 200 };
  assert.notEqual(revisionOf(snap, API, get), withContext);
  state.a = { max_output_tokens: 100 };
  assert.notEqual(revisionOf(snap, API, get), withContext);
  delete state.a;
  assert.equal(revisionOf(snap, API, get), legacy);
});

// ——— ModelRouter 端到端 ———

// 每个叶子一个假上游：`up.data` 是 /models 的 data，`up.mode` 为 ok、fail 或 hold；hold 把请求挂住，`up.release()` 才按当时的 `up.data` 放行（`up.closed` 数被掐断的）。
async function fleet(t, models) {
  const ups = {};
  for (const [n, data] of Object.entries(models)) {
    const up = await upstream((req, res, request) => {
      if (up.mode === 'hold') { up.held.push(res); res.on('close', () => up.closed++); return; }
      (up.mode === 'fail' ? json(500, {}) : json(200, { data: up.data }))(req, res, request);
    });
    Object.assign(up, { data, mode: 'ok', held: [], closed: 0, release() { for (const res of this.held.splice(0)) json(200, { data: this.data })(null, res); } });
    t.after(() => up.close());
    ups[n] = up;
  }
  return ups;
}
const model = (id, extra) => ({ id, ...extra });

// `leaves(n)` 由测试给；策略写进 policy.json 让它在启动时就生效。
// `listing(h)` 给 ModelRouter 的 listing 选项（可注入假 fetch），拿得到已建好的 harness。
async function launch(t, { leaves, spec, options = {}, listing }) {
  const state = mkdtempSync(join(tmpdir(), 'model-router-'));
  if (spec) writeFileSync(join(state, 'policy.json'), JSON.stringify(snapshot(1, 'a', spec)));
  const clock = { t: 1_000_000 }, timers = new FakeTimers();
  const h = createHarness({ state, leaves });
  await activate(h.coda, { log: () => {}, refreshMs: 3_600_000, now: () => clock.t, timers, metadataTtlMs: 60_000, metadataRetryMs: 5_000, ...(listing && { listing: listing(h) }), ...options });
  t.after(async () => { await deactivate(); h.host.close(); rmSync(state, { recursive: true, force: true }); });
  await settle();
  const [openai] = h.services.state.handles;
  const entry = async (id = 'g') => (await (await fetch(`${openai.url}/models`)).json()).data.find(item => item.id === id);
  return { ...h, clock, timers, openai, entry };
}
const limitsOf = async (h, id) => { const { context_length: c, max_output_tokens: o } = await h.entry(id); return [c, o]; };
const quiet = () => new Promise(resolve => setTimeout(resolve, 60));

test('端到端：在线成员全部有值才公布最小值（先到的大窗口不提前公布）；排除停用成员与 paidFallback 关闭的付费层，且不去拉它们；开 paidFallback 后计入并联动 revision', async t => {
  const ups = await fleet(t, {
    1: [model('m', { context_length: 100, max_output_tokens: 100 })], 2: [model('m', { context_window: 500, max_output_tokens: 700 })],
    3: [model('m', { context_length: 10 })], 4: [model('m', { context_length: 5 })],
  });
  ups[1].mode = 'hold'; ups[2].mode = 'hold';
  const spec = { g: { tiers: [{ name: 'a', members: [[1, 'm'], [2, 'm'], [3, 'm', { enabled: false }], [1, 'm']] }, { name: 'p', cost: 'paid', members: [[4, 'm']] }] } };
  const h = await launch(t, { leaves: [1, 2, 3, 4].map(n => leaf(n, ups[n].url)), spec });
  const [openai, responses, anthropic] = h.services.state.handles;
  const initial = openai.revision;   // 上游都挂着：无上限的基准
  await waitFor(() => ups[1].held.length === 1 && ups[2].held.length === 1, '两个叶子的请求都到了');
  ups[2].release();
  await quiet();   // 叶子 2 已回答，叶子 1 仍挂着
  assert.deepEqual(await limitsOf(h), [undefined, undefined]);   // 叶子 1（小窗口）还没返回：不提前公布叶子 2 的大窗口
  assert.equal(openai.revision, initial);
  ups[1].release();
  await waitFor(async () => (await limitsOf(h)).every(Boolean), '叶子 1 也到');
  assert.deepEqual(await limitsOf(h), [100, 100]);
  assert.notEqual(openai.revision, initial);
  assert.equal(responses.updates.length + anthropic.updates.length, 0);
  assert.equal(ups[3].requests.length + ups[4].requests.length, 0);
  await h.call('save', { groups: groups({ g: { ...spec.g, paidFallback: true } }) });
  await waitFor(async () => (await limitsOf(h))[0] === 5, '付费层计入');
  assert.deepEqual(await limitsOf(h), [5, undefined]);   // 叶子 4 不报输出上限，该字段随之省略
  assert.equal(ups[4].requests.length, 1);
  assert.equal(ups[3].requests.length, 0);
});

test('端到端：两个字段逐一独立公布：在线叶子缺某字段就只省略该字段', async t => {
  const ups = await fleet(t, {
    1: [model('m', { context_length: 1000 })], 2: [model('m', { context_length: 500, max_output_tokens: 50 })],
  });
  const h = await launch(t, { leaves: [leaf(1, ups[1].url), leaf(2, ups[2].url)], spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } } });
  await waitFor(async () => (await limitsOf(h))[0] === 500, '窗口公布');
  await quiet();
  assert.deepEqual(await limitsOf(h), [500, undefined]);
});

test('端到端：叶子暂时离线保留同身份缓存（不向上跳变，期间不发请求），恢复在线后重拉', async t => {
  const ups = await fleet(t, { 1: [model('m', { context_length: 1000 })], 2: [model('m', { context_length: 500 })] });
  const spec = { g: { tiers: free([[1, 'm'], [2, 'm']]) } };
  const leaves = off => [leaf(1, ups[1].url), leaf(2, ups[2].url, { offline: off })];
  const h = await launch(t, { leaves: leaves(false), spec });
  await waitFor(async () => (await limitsOf(h))[0] === 500, '取到上限');
  h.services.change(leaves(true));
  await settle(); await quiet();
  assert.equal((await limitsOf(h))[0], 500);
  assert.equal(ups[2].requests.length, 1);
  ups[2].data = [model('m', { context_length: 300 })];
  h.services.change(leaves(false));
  await waitFor(async () => (await limitsOf(h))[0] === 300, '恢复在线后重拉');
  assert.equal(ups[2].requests.length, 2);
});

test('端到端：启动时已有离线叶子不影响其他在线叶子提供上限，也不向它发请求', async t => {
  const ups = await fleet(t, { 1: [model('m', { context_length: 1000 })], 2: [model('m', { context_length: 500 })] });
  const h = await launch(t, { leaves: [leaf(1, ups[1].url), leaf(2, ups[2].url, { offline: true })], spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } } });
  await waitFor(async () => (await limitsOf(h))[0] === 1000, '在线叶子给出上限');
  await quiet();
  assert.equal(ups[2].requests.length, 0);
});

test('端到端：Anthropic 列表分页没翻完（页数上限仍 has_more，或 last_id 缺失、为空串、与上一页相同）时，刷新不丢已有但移出前几页的型号', async t => {
  for (const mode of ['cap', 'missing', 'empty', 'repeat']) {
    const state = { calls: 0, full: true };
    const A = 'anthropic-messages';
    const fetch = url => {
      const items = [{ id: state.full ? 'first' : `r${state.calls++}`, context_length: 100 }];   // 每次调用的型号都不同，便于等到本轮写回
      const more = { cap: { last_id: `x${state.calls}` }, missing: {}, empty: { last_id: '' }, repeat: { last_id: 'same' } }[mode];
      const body = state.full ? { data: [{ id: 'old', context_length: 300 }, ...items], has_more: false } : { data: items, has_more: true, ...more };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
    };
    const timers = new FakeTimers(), clock = { t: 1_000 };
    const current = leaf(1, 'http://127.0.0.1:1', { kind: A });
    const policy = snapshot(1, 'a', { g: { api: A, tiers: free([[1, 'old']]) } });
    const meta = new LeafMetadata({ getPolicy: () => policy, getLeaves: () => [current], onChange: () => {}, now: () => clock.t, timers, ttlMs: 60_000, retryMs: 5_000, listing: { fetch } });
    meta.begin();
    await waitFor(() => meta.limits('g', A).context_length === 300, `首次完整拉取（${mode}）`);
    await waitFor(() => timers.live(60_000).length === 1, '排上 TTL 刷新');
    state.full = false;
    clock.t += 60_000;
    timers.fire(60_000);
    await waitFor(() => meta.cache.get(current.id).models.has('r0'), `截断的列表已合并（${mode}）`);
    assert.deepEqual(meta.limits('g', A), { context_length: 300 }, mode);   // old 不在本次返回里，仍保留
    assert.equal(state.calls, mode === 'cap' ? 3 : mode === 'repeat' ? 2 : 1, `${mode} 的页数`);
    meta.stop();
    state.full = true;
  }
});

test('fetchModels：complete 仅在 Anthropic 分页翻完时为 true', async t => {
  const pages = [{ data: [{ id: 'a' }], has_more: true, last_id: 'a' }, { data: [{ id: 'b' }], has_more: true, last_id: 'b' }, { data: [{ id: 'c' }], has_more: true, last_id: 'c' }];
  const make = bodies => { let n = 0; return () => Promise.resolve(new Response(JSON.stringify(bodies[Math.min(n++, bodies.length - 1)]), { status: 200 })); };
  const target = kind => leaf(1, 'http://127.0.0.1:1', { kind });
  const capped = await fetchModels(target('anthropic-messages'), { fetch: make(pages) });
  assert.equal(capped.complete, false);
  assert.deepEqual([...capped.models.keys()], ['a', 'b', 'c']);
  assert.equal((await fetchModels(target('anthropic-messages'), { fetch: make([{ data: [{ id: 'a' }], has_more: true }]) })).complete, false);
  const empty = make([{ data: [{ id: 'a' }], has_more: true, last_id: '' }]);
  assert.equal((await fetchModels(target('anthropic-messages'), { fetch: empty })).complete, false);
  assert.equal((await fetchModels(target('anthropic-messages'), { fetch: make([pages[0], { data: [{ id: 'b' }], has_more: false }]) })).complete, true);
  assert.equal((await fetchModels(target('openai-completions'), { fetch: make([pages[0]]) })).complete, true);
});

test('端到端：叶子的 stamp 或 url 变化、叶子被移除都清掉旧缓存', async t => {
  const ups = await fleet(t, { 1: [model('m', { context_length: 1000 })], 2: [model('m', { context_length: 500 })] });
  const spec = { g: { tiers: free([[1, 'm'], [2, 'm']]) } };
  const h = await launch(t, { leaves: [leaf(1, ups[1].url), leaf(2, ups[2].url)], spec });
  await waitFor(async () => (await limitsOf(h))[0] === 500, '取到上限');
  ups[2].mode = 'fail';
  h.services.change([leaf(1, ups[1].url), { ...leaf(2, ups[2].url), stamp: 'v2' }]);
  await waitFor(async () => (await limitsOf(h))[0] === undefined, 'stamp 变了，旧值不再沿用，新身份拉取失败期间不公布');
  ups[2].mode = 'ok';
  h.services.change([leaf(1, ups[1].url), leaf(2, ups[2].url)]);   // 回到旧 stamp 也是新身份，重新拉
  await waitFor(async () => (await limitsOf(h))[0] === 500, '重新拉到');
  h.services.change([leaf(1, ups[1].url), leaf(2, `${ups[2].url}/other`)]);   // url 变了：缓存作废并重拉（/other/models 同样回 ok）
  await waitFor(() => ups[2].requests.some(request => request.url === '/other/models'), 'url 变了重拉');
  h.services.change([leaf(1, ups[1].url)]);
  await waitFor(async () => (await limitsOf(h))[0] === 1000, '叶子移除后不再计入');
});

test('端到端：暂时失败保留旧值并按指数退避重试，成功后换成新值', async t => {
  const ups = await fleet(t, { 1: [model('m', { context_length: 1000 })], 2: [model('m', { context_length: 500 })] });
  const h = await launch(t, { leaves: [leaf(1, ups[1].url), leaf(2, ups[2].url)], spec: { g: { tiers: free([[1, 'm'], [2, 'm']]) } } });
  await waitFor(async () => (await limitsOf(h))[0] === 500, '取到上限');
  await waitFor(() => h.timers.live(60_000).length === 1, '排上 TTL 刷新');
  ups[2].mode = 'fail';
  h.clock.t += 60_000;
  h.timers.fire(60_000);
  await waitFor(() => h.timers.live(5_000).length === 1, '失败后退避 5s');
  assert.equal((await limitsOf(h))[0], 500);
  h.clock.t += 5_000;
  h.timers.fire(5_000);
  await waitFor(() => h.timers.live(10_000).length === 1, '再失败退避 10s');
  assert.equal((await limitsOf(h))[0], 500);
  assert.equal(ups[2].requests.length, 3);
  ups[2].mode = 'ok'; ups[2].data = [model('m', { context_length: 400 })];
  h.clock.t += 10_000;
  h.timers.fire(10_000);
  await waitFor(async () => (await limitsOf(h))[0] === 400, '成功后换成新值');
});

test('端到端：成功刷新后上限变化或消失，revision 随之联动', async t => {
  const ups = await fleet(t, { 1: [model('m', { context_length: 1000, max_output_tokens: 10 })] });
  ups[1].mode = 'hold';
  const h = await launch(t, { leaves: [leaf(1, ups[1].url)], spec: { g: { tiers: free([[1, 'm']]) } } });
  const none = h.openai.revision;   // 上游挂着：无上限的基准
  await waitFor(() => ups[1].held.length === 1, '请求到了');
  ups[1].mode = 'ok';
  ups[1].release();
  await waitFor(async () => (await limitsOf(h))[0] === 1000, '取到上限');
  const first = h.openai.revision;
  assert.notEqual(first, none);
  await waitFor(() => h.timers.live(60_000).length === 1, '排上 TTL 刷新');
  ups[1].data = [model('m', { context_length: 2000 })];
  h.clock.t += 60_000;
  h.timers.fire(60_000);
  await waitFor(async () => (await limitsOf(h))[0] === 2000, '上限变大');
  assert.deepEqual(await limitsOf(h), [2000, undefined]);
  assert.notEqual(h.openai.revision, first);
  await waitFor(() => h.timers.live(60_000).length === 1, '再次排上 TTL 刷新');
  ups[1].data = [model('other')];
  h.clock.t += 60_000;
  h.timers.fire(60_000);
  await waitFor(() => h.openai.revision === none, '上限消失，revision 回到无上限的值');
  assert.deepEqual(await limitsOf(h), [undefined, undefined]);
});

test('端到端：后台拉取不阻塞启动与 /models，并发至多 4；deactivate 取消在途请求并清掉全部定时器', async t => {
  const ups = await fleet(t, { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] });
  for (const up of Object.values(ups)) up.mode = 'hold';
  const spec = { g: { tiers: free([1, 2, 3, 4, 5, 6].map(n => [n, 'm'])) } };
  const h = await launch(t, { leaves: [1, 2, 3, 4, 5, 6].map(n => leaf(n, ups[n].url)), spec });
  assert.equal((await h.entry()).id, 'g');   // launch 已返回、/models 立即可答，而上游都挂着
  const total = () => Object.values(ups).reduce((sum, up) => sum + up.requests.length, 0);
  await waitFor(() => total() === 4, '四个并发请求');
  await quiet();
  assert.equal(total(), 4);
  await deactivate();
  await waitFor(() => Object.values(ups).reduce((sum, up) => sum + up.closed, 0) === 4, '在途请求被取消');
  assert.equal(h.timers.list.filter(timer => timer.live).length, 0);
  assert.equal(total(), 4);
});

// 可控的假 fetch：每次调用挂起，忽略 signal，由测试决定何时、以什么回答结束（模拟「被作废后仍然 settle」的旧请求）。
function controlledFetch() {
  const calls = [];
  const fetch = url => new Promise(resolve => {
    calls.push({ url, answer: data => resolve(new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } })) });
  });
  return { calls, fetch };
}

test('端到端：叶子离线时作废在途请求，旧请求之后才结束也不写回、不阻塞恢复在线后的刷新', async t => {
  const control = controlledFetch();
  const leaves = off => [leaf(1, 'http://127.0.0.1:1', { offline: off })];
  const h = await launch(t, { leaves: leaves(false), spec: { g: { tiers: free([[1, 'm']]) } }, listing: () => ({ fetch: control.fetch }) });
  await waitFor(() => control.calls.length === 1, '第一次请求发出');
  h.services.change(leaves(true));
  await settle();
  h.services.change(leaves(false));
  await waitFor(() => control.calls.length === 2, '恢复在线后立即重新发请求，没被旧请求挡住');
  control.calls[0].answer([model('m', { context_length: 111 })]);   // 旧请求现在才结束
  await quiet();
  assert.deepEqual(await limitsOf(h), [undefined, undefined]);
  assert.equal(control.calls.length, 2);
  control.calls[1].answer([model('m', { context_length: 222 })]);
  await waitFor(async () => (await limitsOf(h))[0] === 222, '新请求的结果写入');
  assert.equal(h.timers.live(5_000).length, 0);   // 旧请求没有造成失败退避
});

test('端到端：启动时本机服务登记完成之后才发起元数据请求', async t => {
  const seen = [];
  const control = controlledFetch();
  const h = await launch(t, {
    leaves: [leaf(1, 'http://127.0.0.1:1')], spec: { g: { tiers: free([[1, 'm']]) } },
    listing: harness => ({ fetch: (...args) => { seen.push(harness.services.state.handles.length); return control.fetch(...args); } }),
  });
  await waitFor(() => seen.length === 1, '请求发出');
  assert.deepEqual(seen, [4]);
  assert.equal(h.services.state.handles.length, 4);
});
