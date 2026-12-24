// 模块整体：策略同步（watch、落盘、原样复制 version、save）、revision、状态查询与优雅退出，用内存 mock coda 与假 modelServices。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pointProblem } from '@coda-console/protocol/validate';
import { activate, deactivate } from '../../../plugins/model-router/main.mjs';
import { revisionOf } from '../../../plugins/model-router/lib/revision.mjs';
import { PolicySync } from '../../../plugins/model-router/lib/sync.mjs';
import { FakeTimers, MACHINE_ID, createHarness, manifest, groups, json, leaf, leafId, resetting, settle, snapshot, upstream, waitFor } from './harness.mjs';

const POLICY = 'model-router/policy@1';
const free = members => [{ name: '免费', members }];
const one = { g: { tiers: free([[1, 'm']]) } };

// 起插件；`options` 同 activate 的第二个参数。每个测试自己的状态目录。
async function start(t, { state = mkdtempSync(join(tmpdir(), 'model-router-')), options = {}, cleanup = true, ...harness } = {}) {
  const h = createHarness({ state, ...harness });
  await activate(h.coda, { log: () => {}, refreshMs: 3_600_000, ...options });
  t.after(async () => { await deactivate(); h.host.close(); if (cleanup) rmSync(state, { recursive: true, force: true }); });
  await settle();
  return { ...h, state, policyFile: () => JSON.parse(readFileSync(join(state, 'policy.json'), 'utf8')) };
}

test('启动：向 Coda 登记四个本机逻辑模型服务，地址按各自的基址', async t => {
  const h = await start(t);
  assert.deepEqual(h.services.state.handles.map(({ id, api }) => [id, api]), [['openai', 'openai-completions'], ['responses', 'openai-responses'], ['anthropic', 'anthropic-messages'], ['gemini', 'gemini-generate']]);
  assert.deepEqual([...h.views.keys()], ['manage']);
  const [openai, responses, anthropic, gemini] = h.services.state.handles.map(({ url }) => new URL(url));
  assert.equal(gemini.pathname, '/gemini');
  assert.equal(openai.hostname, '127.0.0.1');
  assert.equal(openai.pathname, '/openai/v1');
  assert.equal(responses.pathname, '/responses/v1');
  assert.equal(anthropic.pathname, '/anthropic');
  assert.equal(openai.port, responses.port);
  assert.deepEqual((await h.own()).spec, { version: null, groups: {} });   // 还没有策略：发布空策略记录，让管理页找得到这台节点
  assert.equal((await h.own()).status.version, null);
  assert.deepEqual(await h.host.self('policy-record'), { id: (await h.own()).id });
});

test('旧宿主没有 modelServices：给出清楚的错误', async t => {
  const h = createHarness({ withServices: false });
  t.after(() => h.host.close());
  await assert.rejects(activate(h.coda, { log: () => {} }), /coda\.modelServices/);
  await deactivate();
});

test('同步：看到更高的合法版本就生效、落盘，并把同一个 version 原样抄进本机记录', async t => {
  const h = await start(t);
  const peer = snapshot(5, 'zzz', one);
  h.emit(peer);
  await settle(); await settle();
  assert.deepEqual(h.policyFile(), peer);
  const own = await h.own();
  assert.deepEqual(own.spec, peer);   // 不升 generation，不改 editor
  assert.equal(own.status.machine, 'Mac A');
  assert.deepEqual(own.status.version, peer.version);
  assert.equal(h.counts.puts, 2);
  const status = await h.call('status', {});
  assert.deepEqual(status.version, peer.version);
  assert.deepEqual(status.groups['openai-completions'], ['g']);
});

test('同步：同版本、更低版本与不合法的快照一律忽略，不写记录（不合法的记日志）', async t => {
  const logs = [];
  const h = await start(t, { options: { log: text => logs.push(text) } });
  h.emit(snapshot(5, 'm', one));
  await settle(); await settle();
  const puts = h.counts.puts;
  h.emit(snapshot(5, 'm', { other: { tiers: free([[2, 'x']]) } }));      // 同版本
  h.emit(snapshot(5, 'a', { other: { tiers: free([[2, 'x']]) } }));      // 同代、editor 更小
  h.emit(snapshot(4, 'zzz', { other: { tiers: free([[2, 'x']]) } }));    // 更低
  h.emit({ version: { generation: 9, editor: 'x' }, groups: { '__proto__x': {}, g: 'nope' } });   // 更高但结构非法
  h.emit({ version: { generation: 0, editor: 'x' }, groups: {} });
  h.emit({ groups: {} });
  await settle(); await settle();
  assert.equal(h.counts.puts, puts);
  assert.deepEqual(h.policyFile().groups, groups(one));
  assert.deepEqual((await h.call('status', {})).groups['openai-completions'], ['g']);
  assert.equal(logs.filter(text => /不合规则/.test(text)).length, 3);
});

test('同代时 editor 字典序大者胜', async t => {
  const h = await start(t);
  h.emit(snapshot(5, 'b', one));
  h.emit(snapshot(5, 'c', { c: { tiers: free([[2, 'x']]) } }));
  await settle(); await settle();
  assert.deepEqual((await h.call('status', {})).version, { generation: 5, editor: 'c' });
});

test('重启：从 policy.json 恢复并写回本机记录；损坏的 policy.json 忽略', async t => {
  const state = mkdtempSync(join(tmpdir(), 'model-router-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const saved = snapshot(7, 'm', one);
  writeFileSync(join(state, 'policy.json'), JSON.stringify(saved));
  const h = await start(t, { state, cleanup: false });
  assert.deepEqual((await h.call('status', {})).version, saved.version);
  assert.deepEqual((await h.own()).spec, saved);
  assert.equal(h.services.state.handles[0].revision, revisionOf(saved, 'openai-completions'));
  await deactivate();
  writeFileSync(join(state, 'policy.json'), '{ not json');
  const logs = [];
  const broken = createHarness({ state });
  t.after(() => broken.host.close());
  await activate(broken.coda, { log: text => logs.push(text), refreshMs: 3_600_000 });
  await settle();
  assert.equal((await broken.call('status', {})).version, null);
  assert.ok(logs.some(text => /policy\.json 损坏/.test(text)));
  await deactivate();
  writeFileSync(join(state, 'policy.json'), JSON.stringify({ version: { generation: 1, editor: 'a' }, groups: { g: 1 } }));
  const invalid = createHarness({ state });
  t.after(() => invalid.host.close());
  await activate(invalid.coda, { log: () => {}, refreshMs: 3_600_000 });
  assert.equal((await invalid.call('status', {})).version, null);
});

test('save：generation 取见过的最大值加一，editor 是本机机器 ID，写本机记录并落盘', async t => {
  const h = await start(t);
  h.emit(snapshot(5, 'other', one));
  h.emit({ version: { generation: 8, editor: 'x' }, groups: { bad: 1 } });   // 非法、不生效，但见过它的 generation
  await settle(); await settle();
  const { version } = await h.call('save', { groups: groups({ n: { tiers: free([[3, 'k']]) } }), base: { generation: 5, editor: 'other' } });
  assert.deepEqual(version, { generation: 9, editor: MACHINE_ID });
  assert.deepEqual(h.policyFile().version, version);
  const own = await h.own();
  assert.deepEqual(own.spec.version, version);
  assert.deepEqual(Object.keys(own.spec.groups), ['n']);
  assert.deepEqual((await h.call('status', {})).groups['openai-completions'], ['n']);
});

test('save 与同步：gemini 映射不给就保留、null 清掉、形状不对拒绝；随快照落盘、写记录、从别的节点同步；Gemini 服务的 revision 随映射变', async t => {
  const h = await start(t);
  const deepseek = { 'deepseek-v4.1-flash': { tiers: free([[1, 'm']]) }, other: { tiers: free([[2, 'k']]) } };
  const gemini = h.services.state.handles.find(({ id }) => id === 'gemini');
  const mapping = { defaultGroup: null, models: { 'gemini-x': 'other' } };
  const first = await h.call('save', { groups: groups(deepseek), gemini: mapping });
  assert.deepEqual(h.policyFile().gemini, mapping);
  assert.deepEqual((await h.own()).spec.gemini, mapping);
  assert.equal(gemini.revision, revisionOf(h.policyFile(), 'gemini-generate'));
  const kept = await h.call('save', { groups: groups(deepseek), base: first.version });   // 管理页只发 groups：映射保留
  assert.deepEqual(h.policyFile().gemini, mapping);
  await h.call('save', { groups: groups(deepseek), base: kept.version, gemini: null });
  assert.equal(h.policyFile().gemini, undefined);
  assert.equal((await h.own()).spec.gemini, undefined);
  assert.equal(gemini.revision, revisionOf(h.policyFile(), 'gemini-generate'));
  await assert.rejects(h.call('save', { groups: groups(deepseek), gemini: { defaultGroup: 'x', models: { 'bad name': 'x' } } }), /型号名/);
  h.emit({ ...snapshot(50, 'peer', deepseek), gemini: mapping });
  await settle(); await settle();
  assert.deepEqual(h.policyFile().gemini, mapping);
  assert.deepEqual((await h.own()).spec.gemini, mapping);
});

test('save：base 与本机已应用的版本不符返回 conflict；没有策略时 base 为 null 才对；groups 为空合法', async t => {
  const h = await start(t);
  await assert.rejects(h.call('save', { groups: {}, base: { generation: 1, editor: 'x' } }), { code: 'conflict' });
  assert.deepEqual((await h.call('save', { groups: groups(one), base: null })).version, { generation: 1, editor: MACHINE_ID });
  await assert.rejects(h.call('save', { groups: {}, base: null }), { code: 'conflict' });
  await assert.rejects(h.call('save', { groups: {}, base: { generation: 1, editor: 'x' } }), { code: 'conflict' });
  assert.deepEqual((await h.call('save', { groups: {}, base: { generation: 1, editor: MACHINE_ID } })).version, { generation: 2, editor: MACHINE_ID });
  assert.deepEqual((await h.own()).spec.groups, {});
  assert.deepEqual((await h.call('save', { groups: groups(one) })).version, { generation: 3, editor: MACHINE_ID });   // 不给 base 不检查
  await assert.rejects(h.call('save', { groups: { __proto__x: 1 } }), { code: 'invalid_input' });
  await assert.rejects(h.call('save', { groups: { 'bad name': { paidFallback: false, apis: {} } } }), { code: 'invalid_input' });
  assert.equal((await h.call('status', {})).version.generation, 3);
});

test('save 等到落盘与本机记录都完成：落盘失败以错误返回，并说明已生效但退回旧策略的风险', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'model-router-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state-is-a-file');
  writeFileSync(file, '');   // 状态目录的位置是个文件：policy.json 写不下
  const h = await start(t, { state: file, cleanup: false });
  await assert.rejects(h.call('save', { groups: groups(one) }), error => {
    assert.equal(error.code, 'write_failed');
    assert.equal(error.effects, 'some');
    assert.match(error.message, /已在本机内存生效/);
    assert.match(error.message, /policy\.json 没写下/);
    assert.doesNotMatch(error.message, /没写进本机记录/);
    return true;
  });
  assert.deepEqual((await h.call('status', {})).version, { generation: 1, editor: MACHINE_ID });
  assert.deepEqual((await h.own()).spec.version, { generation: 1, editor: MACHINE_ID });   // 记录已写
});

test('save 等到落盘与本机记录都完成：写记录被拒以错误返回，后台重试补上', async t => {
  const h = createHarness({ state: mkdtempSync(join(tmpdir(), 'model-router-')) });
  const sync = new PolicySync(h.coda, { log: () => {}, refreshMs: 3_600_000 });
  await sync.start();
  t.after(async () => { await sync.stop(); h.host.close(); rmSync(h.host.coda.plugin.state, { recursive: true, force: true }); });
  h.fail.put = true;
  await assert.rejects(sync.save({ groups: groups(one) }), error => {
    assert.equal(error.code, 'write_failed');
    assert.equal(error.effects, 'some');
    assert.match(error.message, /没写进本机记录/);
    assert.doesNotMatch(error.message, /policy\.json 没写下/);
    return true;
  });
  assert.equal(sync.applied.version.generation, 1);   // 内存已生效、policy.json 已落盘
  assert.deepEqual(JSON.parse(readFileSync(join(h.host.coda.plugin.state, 'policy.json'), 'utf8')).version, sync.applied.version);
  assert.equal((await h.own()).spec.version, null);   // 记录还是启动时写的空策略
  h.fail.put = false;
  await sync.refresh();   // 定时刷新重试写记录
  assert.deepEqual((await h.own()).spec.version, { generation: 1, editor: MACHINE_ID });
  await sync.refresh();
  assert.equal(h.counts.puts, 3);
});

test('save 读不到机器 ID 时拒绝，不用别的东西冒充 editor', async t => {
  const h = await start(t, { machine: null });
  await assert.rejects(h.call('save', { groups: {} }), { code: 'unavailable' });
});

test('同步写入有节流：策略变了立即写，摘要不变不写，冷却数变了只在定时刷新时写一次', async t => {
  const h = createHarness({ state: mkdtempSync(join(tmpdir(), 'model-router-')) });
  let cooldowns = 0;
  const clock = { t: 5_000_000 };
  const sync = new PolicySync(h.coda, { now: () => clock.t, log: () => {}, refreshMs: 3_600_000, summary: () => ({ cooldowns }) });
  await sync.start();
  t.after(async () => { await sync.stop(); h.host.close(); rmSync(h.host.coda.plugin.state, { recursive: true, force: true }); });
  await settle();
  assert.equal(h.counts.puts, 1);   // 还没有策略：写一次空策略记录
  await sync.refresh();
  assert.equal(h.counts.puts, 1);
  h.emit(snapshot(5, 'p', one));
  await sync.writing;
  assert.equal(h.counts.puts, 2);   // 策略变了：立即写（自己的回声同版本，被忽略）
  await settle();
  assert.equal(h.counts.puts, 2);
  clock.t += 120_000;
  await sync.refresh();
  assert.equal(h.counts.puts, 2);   // 摘要没变：不写，时间再久也不写
  cooldowns = 3;
  assert.equal(h.counts.puts, 2);   // 冷却变化本身不触发写
  await sync.refresh();
  assert.equal(h.counts.puts, 3);
  const own = await h.own();
  assert.equal(own.status.cooldowns, 3);
  assert.equal(own.status.refreshedAt, clock.t);
  assert.deepEqual(own.spec.version, { generation: 5, editor: 'p' });
  await sync.refresh();
  assert.equal(h.counts.puts, 3);
});

test('全新空间：节点发布 version 为 null 的空策略记录，别的节点一律忽略它（不当作更高的版本、不记日志、不写）；页面存的第一份（base: null）经 watch 被另一个节点应用并原样抄进它的记录', async t => {
  const logs = [];
  const a = await start(t, { options: { log: text => logs.push(text) } });
  const empty = (await a.own()).spec;
  assert.deepEqual(empty, { version: null, groups: {} });
  const puts = a.counts.puts;
  a.emit(empty);
  a.emit({ version: null, groups: { g: 1 } });
  await settle(); await settle();
  assert.equal(a.counts.puts, puts);
  assert.deepEqual(logs.filter(text => /不合规则|忽略/.test(text)), []);
  assert.equal((await a.call('status', {})).version, null);
  await assert.rejects(a.call('save', { groups: groups(one), base: { generation: 1, editor: 'x' } }), { code: 'conflict' });
  const { version } = await a.call('save', { groups: groups(one), base: null });
  assert.deepEqual(version, { generation: 1, editor: MACHINE_ID });
  const saved = (await a.own()).spec;
  assert.deepEqual(saved, { version, groups: groups(one) });
  // 另一台节点（同样刚装好、没有策略）经 watch 看到 a 的记录。
  const state = mkdtempSync(join(tmpdir(), 'model-router-'));
  const b = createHarness({ state, machine: 'machine-bbbb' });
  const sync = new PolicySync(b.coda, { log: () => {}, refreshMs: 3_600_000 });
  await sync.start();
  t.after(async () => { await sync.stop(); b.host.close(); rmSync(state, { recursive: true, force: true }); });
  await settle();
  assert.deepEqual((await b.own()).spec, { version: null, groups: {} });
  b.emit(saved);
  await sync.writing;
  assert.deepEqual((await b.own()).spec, saved, '不升 generation、不改 editor');
  assert.deepEqual(JSON.parse(readFileSync(join(state, 'policy.json'), 'utf8')), saved);
});

test('revision：只在一个接口下的组名集合变化时更新，成员、tier 变化不触发', async t => {
  const h = await start(t);
  const [openai, responses, anthropic] = h.services.state.handles;
  const initial = [openai.revision, responses.revision, anthropic.revision];
  assert.equal(new Set(initial).size, 1);   // 都是空集合
  await h.call('save', { groups: groups({ g: { tiers: free([[1, 'm']]) } }) });
  assert.equal(openai.updates.length, 1);
  assert.notEqual(openai.revision, initial[0]);
  assert.equal(responses.updates.length + anthropic.updates.length, 0);
  // 只改成员与 tier：不触发
  await h.call('save', { groups: groups({ g: { paidFallback: true, tiers: [{ name: 'x', members: [[2, 'other'], [3, 'y']] }, { name: 'p', cost: 'paid', members: [[4, 'z']] }] } }) });
  assert.equal(openai.updates.length, 1);
  // 别台来的新策略多了一个 anthropic 组：只有 anthropic 的更新
  h.emit(snapshot(50, 'z', { g: { tiers: free([[1, 'm']]) }, c: { api: 'anthropic-messages', tiers: free([[5, 'k']]) } }));
  await settle();
  assert.equal(anthropic.updates.length, 1);
  assert.equal(openai.updates.length, 1);
  assert.equal(responses.updates.length, 0);
  // 删光：openai 与 anthropic 的集合变回空
  await h.call('save', { groups: {} });
  assert.equal(openai.updates.length, 2);
  assert.equal(anthropic.updates.length, 2);
  assert.equal(openai.revision, initial[0]);
});

test('物理叶子表：启动拉一次，onPhysicalChanged 重新拉，并发变化合并', async t => {
  const first = [leaf(1, 'http://127.0.0.1:1/v1')];
  const h = await start(t, { leaves: first });
  assert.equal(h.services.state.listCalls, 1);
  assert.deepEqual((await h.call('status', {})).leaves.map(({ id }) => id), [leafId(1)]);
  let release;
  h.services.state.gate = new Promise(resolve => { release = resolve; });
  h.services.state.leaves = [leaf(2, 'http://127.0.0.1:1/v1'), leaf(3, 'http://127.0.0.1:1/v1')];
  for (let i = 0; i < 5; i++) h.services.change();
  release();
  await waitFor(async () => (await h.call('status', {})).leaves.length === 2, '叶子表更新');
  assert.ok(h.services.state.listCalls <= 3);
  const { leaves } = await h.call('status', {});
  assert.equal('url' in leaves[0], false);   // 状态查询不含叶子的地址
});

test('先订阅 onPhysicalChanged 再首次拉取：拉取途中的变化不丢', async t => {
  const h = createHarness({ state: mkdtempSync(join(tmpdir(), 'model-router-')), leaves: [leaf(1, 'http://127.0.0.1:1/v1')] });
  t.after(async () => { await deactivate(); h.host.close(); rmSync(h.host.coda.plugin.state, { recursive: true, force: true }); });
  let release;
  h.services.state.gate = new Promise(resolve => { release = resolve; });
  const started = activate(h.coda, { log: () => {}, refreshMs: 3_600_000 });
  await waitFor(() => h.services.state.listCalls === 1, '首次拉取开始');
  assert.equal(h.services.state.listeners.size, 1);   // 拉取还没完成，订阅已经在了
  h.services.change([leaf(2, 'http://127.0.0.1:1/v1')]);   // 拉取途中变了：首次拉到的是过时的叶子表
  release();
  await started;
  await waitFor(async () => (await h.call('status', {})).leaves.map(({ id }) => id).join() === leafId(2), '叶子表追上变化');
});

test('物理叶子表：首次拉取失败按退避自动重读，成功后整表替换并重置退避', async t => {
  const timers = new FakeTimers(), first = [leaf(1, 'http://127.0.0.1:1/v1')];
  const h = createHarness({ state: mkdtempSync(join(tmpdir(), 'model-router-')), leaves: first });
  t.after(async () => { await deactivate(); h.host.close(); rmSync(h.host.coda.plugin.state, { recursive: true, force: true }); });
  h.services.state.fail = true;
  await activate(h.coda, { log: () => {}, refreshMs: 3_600_000, timers });
  assert.deepEqual((await h.call('status', {})).leaves, []);   // 首次失败：空表，路由照常运行
  assert.equal(timers.live(1000).length, 1);
  h.services.state.fail = false;
  timers.fire(1000);
  await waitFor(async () => (await h.call('status', {})).leaves.length === 1, '重读成功后换上新表');
  assert.equal(timers.list.filter(timer => timer.live && timer.ms !== 30_000).length, 0);   // 成功后不再排重读（30 秒的是机器记录的周期重读）
  h.services.state.fail = true;
  h.services.change([leaf(2, 'http://127.0.0.1:1/v1')]);
  await settle();
  assert.equal(timers.live(1000).length, 1);   // 成功后退避已重置，从 1s 重新起算
});

test('物理叶子表：变化通知触发的刷新失败后保留旧表并重试，成功后换上新表', async t => {
  const timers = new FakeTimers();
  const h = await start(t, { leaves: [leaf(1, 'http://127.0.0.1:1/v1')], options: { timers } });
  h.services.state.fail = true;
  h.services.change([leaf(2, 'http://127.0.0.1:1/v1')]);
  await waitFor(() => timers.live(1000).length === 1, '排上重读');
  assert.deepEqual((await h.call('status', {})).leaves.map(({ id }) => id), [leafId(1)]);   // 失败期间保留旧表
  h.services.state.fail = false;
  timers.fire(1000);
  await waitFor(async () => (await h.call('status', {})).leaves.map(({ id }) => id).join() === leafId(2), '重读成功');
});

test('物理叶子表：重读失败的退避 1s、2s、4s…封顶 60s；失败期间的变化通知立即重读且不并发重复拉取', async t => {
  const timers = new FakeTimers();
  const h = await start(t, { leaves: [leaf(1, 'http://127.0.0.1:1/v1')], options: { timers } });
  h.services.state.fail = true;
  h.services.change();
  for (const ms of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    await waitFor(() => timers.live(ms).length === 1, `排上 ${ms} 毫秒后的重读`);
    timers.fire(ms);
  }
  await waitFor(() => timers.live(60000).length === 1, '封顶后仍是 60 秒');
  const calls = h.services.state.listCalls;
  h.services.change();   // 等待重读时来了变化通知：清掉待执行的定时器，立即重读一次
  await settle();
  assert.equal(h.services.state.listCalls, calls + 1);
  assert.equal(timers.live(60000).length, 1);   // 又失败：重新排一个，没有叠出第二个
});

test('物理叶子表：deactivate 取消待执行的重读，不留悬挂定时器', async t => {
  const timers = new FakeTimers();
  const h = await start(t, { leaves: [leaf(1, 'http://127.0.0.1:1/v1')], options: { timers } });
  h.services.state.fail = true;
  h.services.change();
  await waitFor(() => timers.live(1000).length === 1, '排上重读');
  await deactivate();
  assert.equal(timers.list.filter(timer => timer.live).length, 0);
});

test('状态查询：版本、组名、冷却与最近的路由记录，不含请求内容', async t => {
  const failing = await upstream(json(500, { private: 'upstream-body' })), good = await upstream(json(200, { ok: true }));
  t.after(() => Promise.all([failing.close(), good.close()]));
  const h = await start(t, { leaves: [leaf(1, `${failing.url}/v1`), leaf(2, `${good.url}/v1`)] });
  await h.call('save', { groups: groups({ g: { tiers: free([[1, 'm1'], [2, 'm2']]) } }) });
  const port = new URL(h.services.state.handles[0].url).port;
  const response = await fetch(`http://127.0.0.1:${port}/openai/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'g', messages: [{ role: 'user', content: 'private prompt' }] }) });
  assert.equal(response.status, 200);
  const status = await h.call('status', {});
  assert.equal(status.recent.length, 1);
  assert.deepEqual([status.recent[0].group, status.recent[0].leafId, status.recent[0].model, status.recent[0].tier, status.recent[0].cost, status.recent[0].status, status.recent[0].switched],
    ['g', leafId(2), 'm2', '免费', 'free', 200, true]);
  assert.deepEqual(status.cooldowns.map(({ scope, key }) => [scope, key]), [['pool', `${leafId(1)}:m1`]]);
  assert.doesNotMatch(JSON.stringify(status), /private prompt|upstream-body/);
});

test('路由轨迹：status.recent 严格符合清单 schema（新字段可选、旧形状仍合法、不认识的键被拒），并落盘到状态目录、stop 时排空', async t => {
  const failing = await upstream(json(500, { private: 'upstream-body' })), good = await upstream(json(200, { ok: true }));
  t.after(() => Promise.all([failing.close(), good.close()]));
  const h = await start(t, { leaves: [leaf(1, `${failing.url}/v1`), leaf(2, `${good.url}/v1`), leaf(3, 'u', { offline: true })] });
  await h.call('save', { groups: groups({ g: { tiers: free([[3, 'm0'], [1, 'm1'], [2, 'm2']]) }, only: { tiers: free([[1, 'm9']]) } }) });
  const url = `http://127.0.0.1:${new URL(h.services.state.handles[0].url).port}/openai/v1/chat/completions`;
  const ask = async model => (await fetch(url, { method: 'POST', body: JSON.stringify({ model, messages: [{ role: 'user', content: 'private prompt' }] }) }));
  const switched = await ask('g'), failed = await ask('only');
  assert.deepEqual([switched.status, failed.status], [200, 500]);
  await switched.text(); await failed.text();
  const status = await h.call('status', {}), { recent } = status;   // 经 mock 的结果校验
  assert.deepEqual(recent.map(({ requestId }) => requestId), [switched.headers.get('x-coda-router-request'), failed.headers.get('x-coda-router-request')]);
  assert.deepEqual(recent[0].steps.map(({ action, reason, outcome }) => [action, reason ?? outcome]), [['skipped', 'offline'], ['failed', 'http_error'], ['forwarded', undefined]]);

  const schema = manifest.contributes.protocols.find(({ name }) => name === POLICY).operations.status.result;
  const withRecent = item => ({ ...status, recent: [item] });
  const old = { at: 1, group: 'g', api: 'openai-completions', leafId: null, model: null, tier: null, cost: null, status: 503, ms: 0, switched: false };
  assert.equal(pointProblem(schema, withRecent(old), '结果'), null, '旧节点的记录没有新字段');
  assert.equal(pointProblem(schema, withRecent(recent[0]), '结果'), null);
  assert.notEqual(pointProblem(schema, withRecent({ ...old, body: 'x' }), '结果'), null);
  assert.notEqual(pointProblem(schema, withRecent({ ...recent[0], steps: [{ ...recent[0].steps[0], url: 'http://x' }] }), '结果'), null);
  assert.notEqual(pointProblem(schema, withRecent({ ...recent[0], steps: [{ ...recent[0].steps[0], outcome: '上游原文' }] }), '结果'), null);
  assert.deepEqual(schema.properties.recent.items.required, ['at', 'group', 'api', 'leafId', 'model', 'tier', 'cost', 'status', 'ms', 'switched']);

  await deactivate();   // 停止时等落盘队列排空
  const written = readFileSync(join(h.state, 'route-trace.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.deepEqual(written, recent);
  assert.doesNotMatch(JSON.stringify(written), /private prompt|upstream-body/);
});

test('策略更新（别处同步来或本机保存）清掉生效中的冷却；同版本重放与首次加载不清', async t => {
  const quota = await upstream(json(429, { error: { code: 'insufficient_quota' } })), good = await upstream(json(200, { ok: true }));
  t.after(() => Promise.all([quota.close(), good.close()]));
  const h = await start(t, { leaves: [leaf(1, `${quota.url}/v1`), leaf(2, `${good.url}/v1`)] });
  const spec = { g: { tiers: free([[1, 'm1'], [2, 'm2']]) } };
  await h.call('save', { groups: groups(spec) });
  const port = new URL(h.services.state.handles[0].url).port;
  const ask = () => fetch(`http://127.0.0.1:${port}/openai/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'g' }) });
  assert.equal((await ask()).status, 200);
  assert.deepEqual((await h.call('status', {})).cooldowns.map(({ scope, key, reason }) => [scope, key, reason]), [['pool', `${leafId(1)}:m1`, 'HTTP 429 (quota)']]);
  const same = (await h.own()).spec;
  h.emit(same);
  await settle(); await settle();
  assert.equal((await h.call('status', {})).cooldowns.length, 1);
  h.emit(snapshot(same.version.generation + 1, 'zzz', spec));   // 别处编辑后同步来的更高版本
  await settle(); await settle();
  assert.deepEqual((await h.call('status', {})).cooldowns, []);
  assert.equal((await ask()).status, 200);
  assert.equal(quota.requests.filter(({ method }) => method === 'POST').length, 2);   // 冷却清掉后叶子 1 又被试了一次
  assert.equal((await h.call('status', {})).cooldowns.length, 1);
  await h.call('save', { groups: groups(spec) });   // 本机保存新版本同样清冷却
  assert.deepEqual((await h.call('status', {})).cooldowns, []);
});

test('deactivate：释放全部资源（登记的服务、订阅、监听端口、进行中的上游请求），可重复调用', async t => {
  let upstreamClosed = false;
  const up = await upstream((req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); res.on('close', () => { upstreamClosed = true; }); });
  t.after(() => up.close());
  const h = await start(t, { leaves: [leaf(1, `${up.url}/v1`)] });
  await h.call('save', { groups: groups(one) });
  const port = new URL(h.services.state.handles[0].url).port;
  const response = await fetch(`http://127.0.0.1:${port}/openai/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'g' }) });
  await response.body.getReader().read();
  assert.equal(h.services.state.listeners.size, 1);
  assert.equal(h.watchers.size, 1);
  await deactivate();
  assert.deepEqual(h.services.state.handles.map(({ disposed }) => disposed), [true, true, true, true]);
  assert.equal(h.services.state.listeners.size, 0);
  assert.equal(h.watchers.size, 0);
  await waitFor(() => upstreamClosed, '进行中的上游请求被销毁');
  await assert.rejects(fetch(`http://127.0.0.1:${port}/openai/v1/models`));
  h.emit(snapshot(99, 'z', { late: { tiers: free([[1, 'm']]) } }));   // 退出后看到的记录不再生效
  await settle();
  assert.equal(h.counts.puts, 2);
  await deactivate();
  await deactivate();
});

test('deactivate：在途策略写入被拒绝时仍关掉 HTTP 端口、写完请求日志，并抛出这个失败', async t => {
  const up = await upstream(() => {});   // 一直不回响应头：停止时这个请求还在途
  t.after(() => up.close());
  const broken = new Error('在途写入被拒绝');
  // put 被拒由 flush 记日志接住；记日志也抛错，在途写入的 promise 才以失败收场。
  const h = await start(t, { leaves: [leaf(1, `${up.url}/v1`)], options: { log: text => { if (text.startsWith('写本机策略记录失败')) throw broken; } } });
  await h.call('save', { groups: groups(one) });
  const url = `http://127.0.0.1:${new URL(h.services.state.handles[0].url).port}/openai/v1`;
  const asked = assert.rejects(fetch(`${url}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'g' }) }));
  await waitFor(() => up.requests.some(({ method }) => method === 'POST'), '请求在途');
  const put = h.coda.put;
  let refuse;
  h.coda.put = (ref, ...args) => ref.kind === POLICY ? new Promise((_, reject) => { refuse = () => reject(new Error('put 被拒绝')); }) : put(ref, ...args);
  h.emit(snapshot(9, 'zzz', one));
  await waitFor(() => refuse, '写入在途');
  const stopping = assert.rejects(deactivate(), error => error === broken);
  await settle();
  assert.equal((await fetch(`${url}/models`)).status, 200, '在途写入没完，HTTP 还开着');
  refuse();
  await stopping;
  await assert.rejects(fetch(`${url}/models`));
  await asked;
  assert.equal(JSON.parse(readFileSync(join(h.state, 'route-trace.jsonl'), 'utf8')).status, 499);
});

test('启动失败、回收也失败：activate 抛出的仍是原来的错误', async t => {
  const h = createHarness({ state: mkdtempSync(join(tmpdir(), 'model-router-')) });
  t.after(() => { h.host.close(); rmSync(h.coda.plugin.state, { recursive: true, force: true }); });
  const logs = [], broken = new Error('写型号映射记录失败');
  const put = h.coda.put, registerLocal = h.services.api.registerLocal;
  h.coda.put = (ref, ...args) => ref.kind === 'model-router/models@1' ? Promise.reject(broken) : put(ref, ...args);
  h.services.api.registerLocal = (...args) => Object.assign(registerLocal(...args), { dispose() { throw new Error('撤下本机模型服务失败'); } });
  await assert.rejects(activate(h.coda, { log: text => logs.push(text), refreshMs: 3_600_000 }), error => error === broken);
  assert.ok(logs.includes('启动失败后的回收出错：撤下本机模型服务失败'));
  const port = new URL(h.services.state.handles[0].url).port;
  await assert.rejects(fetch(`http://127.0.0.1:${port}/openai/v1/models`));
});

test('重新 activate 先收掉上一次的资源', async t => {
  const h = await start(t);
  const again = createHarness({ state: h.state });
  t.after(() => again.host.close());
  await activate(again.coda, { log: () => {}, refreshMs: 3_600_000 });
  assert.deepEqual(h.services.state.handles.map(({ disposed }) => disposed), [true, true, true, true]);
  assert.equal(h.services.state.listeners.size, 0);
});

// ——— 协议 model-router/models@1：同型号映射（与 magpie/models@1 同形）———
const MODELS = 'model-router/models@1';
const names = h => h.host.call({ kind: MODELS, id: 'self' }, 'names', {});
const SERVICES = ['coda://openai-completions/openai', 'coda://openai-responses/responses', 'coda://anthropic-messages/anthropic'];

test('同型号映射：本机一条记录（spec { version: 1 }），没有策略时 names 为空，services 恰为三个本机透传逻辑服务', async t => {
  const h = await start(t);
  const entries = await h.coda.list(MODELS, { scope: 'local' });
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].spec, { version: 1 });
  assert.deepEqual(await names(h), { names: {}, services: SERVICES });
  assert.deepEqual(SERVICES, h.services.state.handles.slice(0, 3).map(({ service }) => service));   // 不含 Gemini 服务：它的型号名不是组名
});

test('同型号映射：只列声明了非空 canonicalModel 的组，不论配在哪个接口；策略更新后随之变化', async t => {
  const h = await start(t);
  h.emit(snapshot(1, 'm', {
    fast: { canonicalModel: 'deepseek-v4.1-flash', tiers: free([[1, 'm']]) },
    smart: { api: 'anthropic-messages', canonicalModel: 'claude-x', tiers: free([[1, 'm']]) },
    plain: { tiers: free([[1, 'm']]) },
  }));
  await settle(); await settle();
  const first = await names(h);
  assert.deepEqual(first.names, { fast: 'deepseek-v4.1-flash', smart: 'claude-x' });
  assert.equal(Object.getPrototypeOf(first.names), Object.prototype);
  assert.deepEqual(first.services, SERVICES);
  h.emit(snapshot(2, 'm', { fast: { canonicalModel: 'other-model', tiers: free([[1, 'm']]) } }));
  await settle(); await settle();
  assert.deepEqual((await names(h)).names, { fast: 'other-model' });
  await h.call('save', { groups: groups(one) });
  assert.deepEqual((await names(h)).names, {});
});

test('同型号映射：deactivate 撤销 handle', async t => {
  const h = await start(t);
  await deactivate();
  await assert.rejects(names(h), { code: 'not_found' });
});

// ——— 操作 models：替管理页向叶子要型号名 ———
const models = ids => json(200, { object: 'list', data: ids.map(id => ({ id, object: 'model' })) });

test('models：OpenAI 叶子 GET 叶子地址/models，带占位凭据，只回去重排序的型号名', async t => {
  const up = await upstream(json(200, { object: 'list', data: [{ id: 'b', owned_by: 'secret-owner' }, { id: 'a' }, { id: 'b' }, { id: '' }, { notId: 1 }], extra: 'upstream-body' }, { 'x-secret-header': 'h' }));
  t.after(() => up.close());
  const h = await start(t, { leaves: [leaf(1, `${up.url}/v1`), leaf(2, `${up.url}/r`, { kind: 'openai-responses' })] });
  const result = await h.call('models', { leafId: leafId(1) });
  assert.deepEqual(result, { ids: ['a', 'b'] });
  assert.deepEqual([up.requests[0].method, up.requests[0].url, up.requests[0].headers.authorization], ['GET', '/v1/models', 'Bearer coda']);
  await h.call('models', { leafId: leafId(2) });
  assert.deepEqual([up.requests[1].url, up.requests[1].headers.authorization], ['/r/models', 'Bearer coda']);
});

test('models：Anthropic 叶子 GET 叶子地址/v1/models，带占位 x-api-key，按 has_more / last_id 翻页', async t => {
  const up = await upstream((req, res) => {
    const first = !req.url.includes('after_id');
    json(200, first ? { data: [{ id: 'claude-b' }, { id: 'claude-a' }], has_more: true, last_id: 'claude-a' } : { data: [{ id: 'claude-c' }, { id: 'claude-a' }], has_more: false, last_id: 'claude-c' })(req, res);
  });
  t.after(() => up.close());
  const h = await start(t, { leaves: [leaf(1, up.url, { kind: 'anthropic-messages' })] });
  assert.deepEqual(await h.call('models', { leafId: leafId(1) }), { ids: ['claude-a', 'claude-b', 'claude-c'] });
  assert.deepEqual(up.requests.map(request => request.url), ['/v1/models?limit=1000', '/v1/models?limit=1000&after_id=claude-a']);
  assert.deepEqual([up.requests[0].headers['x-api-key'], up.requests[0].headers['anthropic-version'], up.requests[0].headers.authorization], ['coda', '2023-06-01', undefined]);
});

test('models：Anthropic 叶子地址已以 /v1 结尾（含末尾斜线）不重复拼 /v1；不含 /v1 照旧；OpenAI 不受影响', async t => {
  const up = await upstream(json(200, { data: [{ id: 'm' }], has_more: false }));
  t.after(() => up.close());
  const h = await start(t, { leaves: [
    leaf(1, `${up.url}/v1`, { kind: 'anthropic-messages' }), leaf(2, `${up.url}/v1/`, { kind: 'anthropic-messages' }),
    leaf(3, `${up.url}/proxy`, { kind: 'anthropic-messages' }), leaf(4, `${up.url}/v1`),
  ] });
  for (const n of [1, 2, 3, 4]) await h.call('models', { leafId: leafId(n) });
  assert.deepEqual(up.requests.map(request => request.url), ['/v1/models?limit=1000', '/v1/models?limit=1000', '/proxy/v1/models?limit=1000', '/v1/models']);
});

test('models：Anthropic 翻页至多 3 页；型号名至多 2000 个，过长的（不能填成员型号）丢掉', async t => {
  const up = await upstream((req, res) => {
    const page = up.requests.length - 1;
    json(200, { data: Array.from({ length: 1000 }, (_, i) => ({ id: `m-${String(page * 1000 + i).padStart(5, '0')}` })).concat({ id: 'x'.repeat(201) }), has_more: true, last_id: `p${page}` })(req, res);
  });
  t.after(() => up.close());
  const h = await start(t, { leaves: [leaf(1, up.url, { kind: 'anthropic-messages' })] });
  const { ids } = await h.call('models', { leafId: leafId(1) });
  assert.equal(up.requests.length, 3);
  assert.equal(ids.length, 2000);
  assert.deepEqual([ids[0], ids.at(-1)], ['m-00000', 'm-01999']);
});

test('models：叶子不在本机的叶子表里是 not_found，不发任何请求', async t => {
  const up = await upstream(models(['a']));
  t.after(() => up.close());
  const h = await start(t, { leaves: [leaf(1, `${up.url}/v1`)] });
  await assert.rejects(h.call('models', { leafId: leafId(9) }), { code: 'not_found' });
  assert.deepEqual(up.requests, []);
});

test('models：上游非 2xx、响应不是 JSON、没有 data 列表都回 upstream_failed，消息里没有上游的正文', async t => {
  const replies = [json(500, { error: 'upstream-secret' }), (req, res) => { res.writeHead(200); res.end('<html>upstream-secret</html>'); }, json(200, { models: ['upstream-secret'] }), json(302, {}, { location: '/elsewhere' })];
  const up = await upstream((req, res, request) => replies[up.requests.length - 1](req, res, request));
  t.after(() => up.close());
  const h = await start(t, { leaves: [leaf(1, `${up.url}/v1`)] });
  const failures = [];
  for (let i = 0; i < replies.length; i++) failures.push(await h.call('models', { leafId: leafId(1) }).then(() => null, error => error));
  assert.deepEqual(failures.map(error => error.code), Array(4).fill('upstream_failed'));
  assert.deepEqual(failures.map(error => error.message.replace('拉不到型号列表：', '')), ['HTTP 500', '响应不是 JSON', '响应里没有 data 列表', 'HTTP 302']);
  assert.ok(failures.every(error => !/upstream-secret/.test(error.message)));
  assert.equal(up.requests.length, 4, '不跟随重定向');
});

test('models：连不上的叶子回 upstream_failed', async t => {
  const dead = await resetting();
  t.after(() => dead.close());
  const h = await start(t, { leaves: [leaf(1, `${dead.url}/v1`)] });
  await assert.rejects(h.call('models', { leafId: leafId(1) }), { code: 'upstream_failed' });
});

test('models：响应体超过上限、等不到响应都放弃', async t => {
  const up = await upstream((req, res) => { if (req.url.startsWith('/slow')) return; json(200, { data: [{ id: 'a'.repeat(100) }] })(req, res); });
  t.after(() => up.close());
  const timers = new FakeTimers();
  const h = await start(t, { leaves: [leaf(1, `${up.url}/v1`), leaf(2, `${up.url}/slow`)], options: { listing: { timers, limits: { bytes: 50 } } } });
  await assert.rejects(h.call('models', { leafId: leafId(1) }), { code: 'upstream_failed', message: /超过 50 字节/ });
  const pending = h.call('models', { leafId: leafId(2) }).then(() => null, error => error);
  await waitFor(() => timers.live(10_000).length === 1, '等响应的超时定时器');
  timers.fire(10_000);
  const error = await pending;
  assert.equal(error.code, 'upstream_failed');
  assert.match(error.message, /超过 10000 毫秒没有回应/);
});
