import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { encodeLog, encodeTree } from '../../../plugins/memory/lib/optmem.mjs';
import { memoryRel } from '../../../plugins/memory/lib/queue.mjs';
import { activate, deactivate } from '../../../plugins/memory/main.mjs';
import manifest from '../../../plugins/memory/package.json' with { type: 'json' };
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { recordId } from '../records.mjs';
import { childEnv, snapshot, temporary } from './helpers.mjs';

import { interceptFs, trackWrites } from './fs-fixture.mjs';

const ENGINE = 'memory/engine@1', MACHINE = 'coda/machine@1', THREAD = 'coda/thread@1', PROJECT = 'coda/project@1', PLUGIN = 'coda/plugin@1';
const engine = { kind: ENGINE, id: recordId('memory', ENGINE, 'local') };
const caller = { machine: '本机', parent: { kind: THREAD, id: '会话' } };
const ready = (path, id = '项目') => ({ path, project: { id }, state: 'ready' });
const expectedRecord = (name, projects) => [{ key: 'local', spec: { name, status: '就绪', projects }, status: { ready: true } }];
const inputs = { wake: {}, note: { text: '一条记忆' }, nap: { block: '0-1', summary: '两条摘要' },
  recall: { pattern: '记忆' }, zoom: { block: '0-1' }, forget: { block: '0-1' }, where: {} };
// 记忆目录设置现在只指向旧版仓内记忆，项目第一次调用时导入：在目录里放一条旧记忆，清掉项目级记忆后再 wake，读到哪条就是哪个目录生效。
const seedLegacy = (h, dir, text) => {
  mkdirSync(join(h.repo, dir), { recursive: true });
  writeFileSync(join(h.repo, dir, 'LOG.txt'), encodeLog(0, '2026-11-29', text));
};
const wakeAfterReset = async h => {
  rmSync(join(h.state, 'projects'), { recursive: true, force: true });
  return (await h.call('wake')).text;
};
const gitEnv = () => childEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });

function captureErrors(t, expected) {
  const messages = [], error = console.error;
  t.mock.method(console, 'error', (message, ...args) => {
    if (typeof message === 'string' && expected.test(message)) messages.push(message);
    else error(message, ...args);
  });
  return messages;
}

const instructions = fileURLToPath(new URL('../../../plugins/memory/scripts/instructions.mjs', import.meta.url));

// 复用仓库的假宿主校验清单中的记录、输入与结果。只补本插件所用的调用方上下文及工作区查询。
// `projects`：这台已登记的目录（coda/project@1 的本机记录），后台按它们公布非空日志。
function fixture(t, settings = {}, { projects = [] } = {}) {
  let close;
  const root = temporary(t, async () => {
    try { await deactivate(); }
    finally { close?.(); }
  });
  trackWrites(t, root);
  const repo = join(root, '仓库'), state = join(root, 'state');
  mkdirSync(repo);
  const host = createMockCoda({
    plugin: { id: 'memory', state, protocols: manifest.contributes.protocols }, settings,
    records: [
      { kind: MACHINE, owner: TEST_OWNER, id: caller.machine, spec: { name: '测试机' } },
      { kind: MACHINE, owner: 'other', id: '异机', spec: { name: '另一台机器' } },
      // 本插件在本机的登记记录：插件观察 coda/plugin@1 了解自己的生效 Tag（status.tags，空数组即不带 Tag 限制）。
      { kind: PLUGIN, owner: TEST_OWNER, id: 'memory', spec: { name: '研究记忆' }, status: { tags: [] } },
      ...projects.map(id => ({ kind: PROJECT, owner: TEST_OWNER, id, spec: { name: '同一个显示名' } })),
    ],
  });
  const { coda } = host, contexts = new AsyncLocalStorage();
  const register = coda.handle;
  coda.handle = t.mock.fn((kind, op, fn) => register(kind, op, (input, ctx) => fn(input, { ...ctx, ...contexts.getStore() })));
  const workspaces = new Map([[caller.parent.id, ready(repo)]]);
  // 目录的仓库身份（coda/project@1 的 repository-identity）：没写的目录宿主给不出 origin，即 null，行为同 0.4 的单机记忆。
  const identities = new Map();
  coda.query = t.mock.fn(async (ref, op, input) => {
    if (ref.kind === PROJECT) {
      assert.equal(op, 'repository-identity');
      assert.deepEqual(input, {});
      const identity = identities.get(ref.id) ?? null;
      if (identity instanceof Error) throw identity;
      return { identity };
    }
    assert.equal(ref.kind, THREAD);
    assert.equal(op, 'workspace');
    if (!workspaces.has(ref.id)) throw coda.error('not_found', '会话已删除');
    return workspaces.get(ref.id);
  });
  coda.on = t.mock.fn();
  // 每次发布的记录另交给 published 里的监听（同仓用例拿它代替空间把记录镜像到别台）。
  const replace = coda.replace.bind(coda), published = new Set();
  t.mock.method(coda, 'replace', async (kind, items) => {
    const entries = await replace(kind, items);
    for (const tell of published) tell(entries[0]);
    return entries;
  });
  const watch = coda.watch.bind(coda), observers = new Map();
  t.mock.method(coda, 'watch', async (kind, listener, filter) => {
    const registration = await watch(kind, listener, filter);
    observers.set(kind, listener);
    return { dispose() {
      if (observers.get(kind) === listener) observers.delete(kind);
      registration.dispose();
    } };
  });
  t.mock.method(coda.settings, 'onChange');
  close = () => { host.close(); assert.equal(coda.on.mock.callCount(), 0); };
  return {
    coda, host, repo, root, state, workspaces, identities, published, observers, signal: t.signal,
    start: options => activate(coda, options),
    call: (op, input = {}, ctx = { caller }) => contexts.run(ctx, () => host.call(engine, op, input)),
    change: raw => coda.settings.onChange.mock.calls[0].arguments[0](raw),
    renameMachine: name => observers.get(MACHINE)({
      type: 'MODIFIED', entry: { id: caller.machine, local: true, spec: { name } },
    }),
  };
}

test('发布一条就绪的本机记录，登记清单中的全部处理函数', async t => {
  const h = fixture(t);
  await h.start();
  assert.deepEqual(h.coda.replace.mock.calls.map(call => call.arguments), [[ENGINE, expectedRecord('测试机', 0)]]);
  const [record] = await h.coda.list(ENGINE);
  assert.equal(record.id, engine.id);
  assert.equal(record.local, true);
  assert.deepEqual(h.coda.handle.mock.calls.map(call => call.arguments.slice(0, 2)), Object.keys(inputs).map(op => [ENGINE, op]));
  const [kind, , filter] = h.coda.watch.mock.calls[0].arguments;
  assert.equal(kind, MACHINE);
  assert.deepEqual(filter, { scope: 'local' });
  await h.call('wake');
  await h.call('wake');
  assert.deepEqual(h.coda.replace.mock.calls.map(call => call.arguments[1]), [expectedRecord('测试机', 0), expectedRecord('测试机', 1)]);
  assert.equal((await h.coda.list(ENGINE)).length, 1);
});

test('缺少 caller 或机器号的六种操作全部 forbidden，不查询工作区也不改文件；别台不带 project 的调用按发起会话的来源核对，没有仓库来源也 forbidden', async t => {
  const h = fixture(t);
  await h.start();
  writeFileSync(join(h.repo, '研究笔记'), '原有资料');
  const before = snapshot(h.root);
  const contexts = [{}, { caller: null }, { caller: { parent: caller.parent } },
    ...[undefined, null, ''].map(machine => ({ caller: { ...caller, machine } }))];
  for (const ctx of contexts) {
    for (const [op, input] of [...Object.entries(inputs), ['nap', {}]]) {
      await assert.rejects(h.call(op, input, ctx), { code: 'forbidden', effects: 'none' });
    }
  }
  assert.equal(h.coda.query.mock.callCount(), 0);
  // 别台转来的同仓调用：发起会话的目录（这里是「项目」）宿主给不出 origin，不据名称串仓。
  for (const [op, input] of [...Object.entries(inputs), ['nap', {}]]) {
    await assert.rejects(h.call(op, input, { caller: { ...caller, machine: '异机' } }), { code: 'forbidden', effects: 'none' });
  }
  assert.ok(h.coda.query.mock.calls.every(call => call.arguments[1] === 'workspace' || call.arguments[0].id === '项目'));
  assert.equal(h.coda.replace.mock.callCount(), 1);
  assert.deepEqual(snapshot(h.root), before);
});

test('机器监听还未给出 ID 时只查询本机记录，无法确认本机号就拒绝', async t => {
  const h = fixture(t);
  h.coda.watch.mock.mockImplementationOnce(async () => ({ dispose() {} }));
  const list = t.mock.method(h.coda, 'list');
  await h.start();
  assert.equal((await h.call('wake')).total, 0);
  assert.deepEqual(list.mock.calls[0].arguments, [MACHINE, { scope: 'local' }]);
  await assert.rejects(h.call('wake', {}, { caller: { ...caller, machine: '异机' } }), { code: 'forbidden' });
  const queried = h.coda.query.mock.callCount();
  list.mock.mockImplementationOnce(async () => []);
  await assert.rejects(h.call('wake'), { code: 'forbidden' });
  list.mock.mockImplementationOnce(async () => { throw new Error('宿主读取失败'); });
  await assert.rejects(h.call('wake'), { code: 'forbidden' });
  assert.equal(h.coda.query.mock.callCount(), queried);
});

test('缺失或已删除的会话报 no_session，查询失败与检出目录未就绪报 workspace_unavailable', async t => {
  const h = fixture(t);
  await h.start();
  const before = snapshot(h.root);
  for (const parent of [undefined, {}, { kind: THREAD, id: '' }, { kind: 'coda/workflow@1', id: '流程' }]) {
    await assert.rejects(h.call('note', inputs.note, { caller: { ...caller, parent } }), { code: 'no_session', effects: 'none' });
  }
  assert.equal(h.coda.query.mock.callCount(), 0);
  await assert.rejects(h.call('note', inputs.note, { caller: { ...caller, parent: { kind: THREAD, id: '已删除' } } }), { code: 'no_session' });
  for (const workspace of [null, {}, { ...ready(h.repo), state: 'preparing' }, ready(''), ready('相对路径'), ready(h.repo, ''), { state: 'ready', path: h.repo }]) {
    h.workspaces.set(caller.parent.id, workspace);
    await assert.rejects(h.call('note', inputs.note), { code: 'workspace_unavailable', effects: 'none' });
  }
  h.coda.query.mock.mockImplementationOnce(async () => { throw new Error('读取超时'); });
  await assert.rejects(h.call('wake'), { code: 'workspace_unavailable', message: /读取超时/ });
  assert.equal(h.coda.replace.mock.callCount(), 1);
  assert.deepEqual(snapshot(h.root), before);
});

test('真实 Git worktree 内走通六工具并校验严格结果，回到主检出后独立读写，项目只计一次', async t => {
  const h = fixture(t), worktree = join(h.root, '工作树');
  execFileSync('git', ['init', '-q', '-b', 'main', h.repo], { env: gitEnv() });
  execFileSync('git', ['-C', h.repo, 'worktree', 'add', '--orphan', '-q', '-b', 'research', worktree], { env: gitEnv() });
  h.workspaces.set(caller.parent.id, { ...ready(worktree), project: { id: '项目', path: h.repo } });
  await h.start();
  assert.equal((await h.call('wake')).total, 0);
  const first = await h.call('note', { text: '缓存选 LRU [docs/a.md]' });
  const second = await h.call('note', { text: '只读缓存 [docs/b.md]' });
  assert.equal(first.id, 0);
  assert.equal(second.id, 1);
  assert.deepEqual(await h.call('nap'), { done: false, nap: second.nap });
  assert.deepEqual(await h.call('nap', { block: second.nap.block, summary: '缓存采用 LRU' }),
    { status: 'saved', done: true, block: '0-1' });
  assert.equal((await h.call('zoom', { block: '0-1' })).text, second.nap.text);
  assert.deepEqual(await h.call('recall', { pattern: 'lru' }), { matches: 1, shown: 1, truncated: false, text: `#0 ${first.date} 缓存选 LRU [docs/a.md]` });
  assert.equal((await h.call('wake')).text, second.nap.text);
  const forgotten = await h.call('forget', { block: '0-1' });
  assert.deepEqual(forgotten, { forgotten: 1, from: '0-1', nap: second.nap });
  // 记忆在插件状态目录里：两个检出目录里都不产生 .memory/。
  assert.equal(existsSync(join(h.state, memoryRel('项目'), 'LOG.txt')), true);
  assert.equal(existsSync(join(worktree, '.memory')), false);
  assert.equal(existsSync(join(h.repo, '.memory')), false);

  for (const [op, input, code] of [
    ['recall', { pattern: '(' }, 'invalid_argument'], ['zoom', { block: '8-9' }, 'out_of_range'],
    ['nap', { block: '0-3', summary: '超前' }, 'wrong_block'], ['forget', { block: '0-1' }, 'not_found'],
  ]) await assert.rejects(h.call(op, input), { code });
  const config = join(h.state, memoryRel('项目'), 'config');
  writeFileSync(config, 'ENTRY_CHARS=561');
  await assert.rejects(h.call('wake'), { code: 'config_invalid', message: /config/ });
  rmSync(config);
  // 回到主检出：同一个项目 ID，读写的是同一份记忆。
  h.workspaces.set(caller.parent.id, ready(h.repo));
  assert.equal((await h.call('wake')).total, 2);
  assert.equal((await h.call('note', { text: '主检出接着写' })).id, 2);
  assert.equal(existsSync(join(h.repo, '.memory')), false);
  assert.equal(h.coda.replace.mock.callCount(), 2);
  assert.deepEqual(h.coda.replace.mock.calls.at(-1).arguments[1], expectedRecord('测试机', 1));
  assert.ok(h.coda.query.mock.calls.filter(call => call.arguments[0].kind === THREAD).every(call => call.arguments[0].id === caller.parent.id && call.arguments[1] === 'workspace'));
});

test('发布在途时合并机器名与项目数的变化，仅重发最终状态', async t => {
  const h = fixture(t);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  h.coda.replace.mock.mockImplementationOnce(async () => { entered.resolve(); await resume.promise; });
  const starting = h.start();
  await entered.promise;
  try {
    h.renameMachine('过渡名');
    await h.call('wake');
    h.renameMachine('最终名');
    assert.equal(h.coda.replace.mock.callCount(), 1);
  } finally { resume.resolve(); }
  await starting;
  const records = h.coda.replace.mock.calls.map(call => call.arguments[1]);
  assert.deepEqual(records, [expectedRecord('测试机', 0), expectedRecord('最终名', 1)]);
});

test('宿主按 wake 清单的必填字段传回完整 next 即可读到末页', async t => {
  const h = fixture(t);
  await h.start();
  await h.call('note', { text: '第一页' });
  await h.call('note', { text: '第二页' });
  writeFileSync(join(h.state, memoryRel('项目'), 'config'), 'PART_LINES=1');
  const first = await h.call('wake');
  assert.match(first.next.digest, /^[0-9a-f]{16}$/);
  const operation = manifest.contributes.protocols[0].operations.wake;
  const nextSchema = operation.result.properties.next;
  const continuation = Object.fromEntries(nextSchema.required.map(key => [key, first.next[key]]));
  const last = await h.call('wake', continuation);
  assert.deepEqual(continuation, first.next);
  assert.match(last.text, /^#1 .* 第二页$/);
  assert.equal(last.awake, true);
  assert.match(operation.description, /next 对象原样传回/);
  assert.match(operation.description, /digest/);
  assert.ok(!operation.input.required.includes('digest'));
  for (const schema of [operation.input, nextSchema]) {
    assert.equal(schema.properties.digest.type, 'string');
    assert.equal(schema.properties.digest.pattern, '^[0-9a-f]{16}$');
  }
});

test('登记失败按上限退避，恢复后重置间隔；deactivate 取消重试并释放所有登记', async t => {
  const h = fixture(t), timers = [], errors = captureErrors(t, /^研究记忆：登记记录失败：宿主忙$/);
  let nextRetry;
  const schedule = (fire, ms) => {
    const timer = { fire, ms };
    timers.push(timer);
    nextRetry?.resolve(timer);
    return timer;
  };
  const cancel = t.mock.fn();
  const busy = async () => { throw new Error('宿主忙'); };
  const replace = h.coda.replace.mock;
  for (let i = 0; i < 8; i++) replace.mockImplementationOnce(busy, i);
  await h.start({ schedule, cancel });
  h.renameMachine('更新名');
  await h.call('wake');
  for (const [i, ms] of [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000].entries()) {
    assert.equal(timers.length, i + 1);
    assert.equal(timers[i].ms, ms);
    await timers[i].fire();
  }
  assert.equal(errors.length, 8);
  assert.deepEqual(replace.calls.at(-1).arguments[1], expectedRecord('更新名', 1));
  assert.equal((await h.coda.list(ENGINE)).length, 1);

  nextRetry = Promise.withResolvers();
  replace.mockImplementationOnce(busy);
  h.renameMachine('停止前');
  const waiting = await nextRetry.promise;
  assert.equal(waiting.ms, 5000);
  const registrations = [await h.coda.watch.mock.calls[0].result, h.coda.settings.onChange.mock.calls[0].result,
    ...h.coda.handle.mock.calls.map(call => call.result)];
  const disposals = registrations.map(registration => t.mock.method(registration, 'dispose'));
  await deactivate();
  assert.deepEqual(cancel.mock.calls.map(call => call.arguments), [[waiting]]);
  assert.ok(disposals.every(dispose => dispose.mock.callCount() === 1));
  const before = h.coda.replace.mock.callCount();
  await waiting.fire();
  assert.equal(h.coda.replace.mock.callCount(), before);
  await assert.rejects(h.call('wake'), { code: 'not_found' });
});

test('机器设置原子换名后才生效，失败保留文件与工具旧值，恢复后可继续保存', async t => {
  const h = fixture(t, { 'memory.memoryDir': '旧目录', 'memory.enabled': true, 'memory.wakeLines': 8 });
  for (const dir of ['旧目录', '新目录', '失败目录', '过渡目录', '最后目录']) seedLegacy(h, dir, dir);
  await h.start();
  const file = join(h.state, 'machine-settings.json');
  const disk = () => JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(disk(), { memoryDir: '旧目录' });

  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let failSave = false;
  const restore = interceptFs(t, 'rename', (_from, to) => to === file, async (rename, from, to, ...args) => {
    if (failSave) throw Object.assign(new Error('无法替换设置文件'), { code: 'EACCES' });
    entered.resolve(from);
    await resume.promise;
    return rename(from, to, ...args);
  });
  try {
    const saved = h.change({ 'memory.memoryDir': '新目录', 'memory.enabled': false, 'memory.wakeLines': 128 });
    try {
      const temp = await entered.promise;
      assert.equal(dirname(temp), h.state);
      assert.notEqual(temp, file);
      assert.deepEqual(JSON.parse(readFileSync(temp, 'utf8')), { memoryDir: '新目录' });
      assert.deepEqual(disk(), { memoryDir: '旧目录' });
      assert.match(await wakeAfterReset(h), / 旧目录$/);
    } finally { resume.resolve(); }
    await saved;
    assert.deepEqual(disk(), { memoryDir: '新目录' });
    assert.match(await wakeAfterReset(h), / 新目录$/);

    const errors = captureErrors(t, /^研究记忆：保存机器层设置失败/);
    failSave = true;
    await h.change({ 'memory.memoryDir': '失败目录' });
    assert.deepEqual(readdirSync(h.state).filter(name => name !== 'projects'), ['machine-settings.json']); // 没有留下临时文件
    assert.deepEqual(disk(), { memoryDir: '新目录' });
    assert.match(errors[0], /保存机器层设置失败/);
    assert.match(await wakeAfterReset(h), / 新目录$/);
    failSave = false;
    await Promise.all([h.change({ 'memory.memoryDir': '过渡目录' }), h.change({ 'memory.memoryDir': '最后目录' })]);
    assert.deepEqual(disk(), { memoryDir: '最后目录' });
    assert.match(await wakeAfterReset(h), / 最后目录$/);
    assert.equal(h.coda.replace.mock.callCount(), 2);
  } finally {
    resume.resolve();
    try { await deactivate(); } finally { restore(); }
  }
});

test('启动保存失败沿用上次落盘的目录，设置通知早于初始快照时采用通知', async t => {
  const h = fixture(t, { 'memory.memoryDir': '未落盘' });
  for (const dir of ['上次生效', '通知值']) seedLegacy(h, dir, dir);
  mkdirSync(h.state);
  const file = join(h.state, 'machine-settings.json');
  writeFileSync(file, '{"memoryDir":"上次生效"}');
  captureErrors(t, /^研究记忆：保存机器层设置失败/);
  const restore = interceptFs(t, 'rename', (_from, to) => to === file, () => { throw new Error('替换失败'); });
  try { await h.start(); } finally { restore(); }
  assert.match(await wakeAfterReset(h), / 上次生效$/);
  assert.deepEqual(JSON.parse(readFileSync(file)), { memoryDir: '上次生效' });
  await deactivate();

  const snapshot = Promise.withResolvers();
  t.mock.method(h.coda.settings, 'get', () => snapshot.promise);
  const starting = h.start();
  const notified = h.coda.settings.onChange.mock.calls.at(-1).arguments[0];
  await notified({ 'memory.memoryDir': '通知值' });
  snapshot.resolve({ 'memory.memoryDir': '迟到的快照' });
  await starting;
  assert.deepEqual(JSON.parse(readFileSync(file)), { memoryDir: '通知值' });
  assert.match(await wakeAfterReset(h), / 通知值$/);
});

test('机器目录改写为 notes/memory/ 后，旧仓内记忆仍从该目录导入，仓库里不产生文件，开场指令不再提目录', async t => {
  const h = fixture(t, { 'memory.enabled': false, 'memory.memoryDir': 'notes/memory' });
  seedLegacy(h, 'notes/memory', '仓内出处 [a.md]');
  const seeded = snapshot(h.repo);
  await h.start();
  const original = await h.call('wake');
  assert.match(original.text, /^#0 .* 仓内出处 \[a\.md\]$/);
  assert.equal(existsSync(join(h.state, memoryRel('项目'), 'LOG.txt')), true);
  assert.deepEqual(snapshot(h.repo), seeded);
  await h.change({ 'memory.enabled': false, 'memory.memoryDir': 'notes/memory/' });
  assert.deepEqual(await h.call('wake'), original);
  const directory = { 'memory.enabled': true, 'memory.memoryDir': '目录覆盖' };
  const intro = execFileSync(process.execPath, [instructions], { cwd: h.repo, encoding: 'utf8',
    env: childEnv({ CODA_PLUGIN_STATE: h.state, CODA_PLUGIN_SETTINGS: JSON.stringify(directory) }) });
  assert.match(intro, /插件状态目录/);
  assert.doesNotMatch(intro, /目录覆盖|notes\/memory/);
  assert.equal(existsSync(join(h.repo, '目录覆盖')), false);
});

for (const first of ['保存', '发布']) {
  test(`deactivate 等待在途设置换名和记录发布完成（先完成${first}）`, async t => {
    const h = fixture(t, { 'memory.memoryDir': '原目录' });
    await h.start();
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    const publishing = Promise.withResolvers(), published = Promise.withResolvers();
    const events = [];
    h.coda.replace.mock.mockImplementationOnce(async () => {
      publishing.resolve();
      await published.promise;
      events.push('发布');
    });
    h.renameMachine('停用前的名字');
    const path = join(h.state, 'machine-settings.json');
    const restore = interceptFs(t, 'rename', (_from, to) => to === path, async (rename, ...args) => {
      entered.resolve();
      await resume.promise;
      await rename(...args);
      events.push('保存');
    });
    const saving = h.change({ 'memory.memoryDir': '停用前的目录' });
    // 发布先收尾的顺序中，直接用该次 replace 的返回值作为完成信号。
    const releasePublish = async () => {
      published.resolve();
      const call = h.coda.replace.mock.calls.find(({ arguments: [, items] }) => items[0].spec.name === '停用前的名字');
      await call.result;
    };
    const releaseSave = async () => { resume.resolve(); await saving; };
    try {
      await Promise.all([entered.promise, publishing.promise]);
      const stopping = deactivate().then(() => { events.push('停用'); });
      await (first === '保存' ? releaseSave() : releasePublish());
      // 另一项仍扣在门闩上，此时观察刚完成的一项留下的设置文件。
      assert.deepEqual(JSON.parse(await fsp.readFile(path, 'utf8')),
        { memoryDir: first === '保存' ? '停用前的目录' : '原目录' });
      await (first === '保存' ? releasePublish() : releaseSave());
      await stopping;
      assert.deepEqual(events, [first, first === '保存' ? '发布' : '保存', '停用']);
      assert.deepEqual(JSON.parse(readFileSync(join(h.state, 'machine-settings.json'))), { memoryDir: '停用前的目录' });
    } finally {
      resume.resolve();
      published.resolve();
      await saving;
      restore();
    }
  });
}

// 覆盖层次：下面是持有端（本插件入口 + 清单校验的输入输出，假宿主）的用例，mini2 一侧用 caller 上下文模拟；
// 由 mini2 经 Coda 宿主选 target 的跨机验收（资源发现、tools/call）在 Coda 仓的共享插件工具后端测试里，不在这里重复。
// ---- 对空间开放研究仓：持有机 mini1（fixture）与调用机 mini2（另一份隔离的 fixture，自己也有同名的研究仓） ----
const CK = '项目-ck', EG = '项目-eg', PEER_CK = '项目-peer-ck';
const remote = { caller: { machine: '异机', parent: { kind: THREAD, id: '远端会话' } } };
const sharedRows = (...rows) => ({ 'memory.shared': rows.map(([project, name]) => ({ project, name })) });
const sessionFor = (h, id, project, dir) => {
  mkdirSync(join(h.root, dir), { recursive: true });
  h.workspaces.set(id, ready(join(h.root, dir), project));
  return { caller: { ...caller, parent: { kind: THREAD, id } } };
};

// mini1 有两份研究记忆（company-knowledge、eggclaw-notes），mini2 有自己同名的 company-knowledge。
async function twoMachines(t, settings = {}) {
  const mini1 = fixture(t, settings), mini2 = fixture(t);
  await mini1.start();
  await mini2.start();
  const ck = sessionFor(mini1, '会话-ck', CK, 'ck'), eg = sessionFor(mini1, '会话-eg', EG, 'eg'), peer = sessionFor(mini2, '会话-peer', PEER_CK, 'peer');
  mini1.workspaces.set(remote.caller.parent.id, ready('/mini2/peer', PEER_CK)); // 别台发起会话的工作区：持有端按它核对来源
  await mini1.call('note', { text: 'mini1 的 company-knowledge 旧结论 [docs/ck.md]' }, ck);
  await mini1.call('note', { text: 'mini1 的 eggclaw-notes 旧结论 [docs/eg.md]' }, eg);
  await mini2.call('note', { text: 'mini2 的 company-knowledge 自己的结论 [docs/peer.md]' }, peer);
  return { mini1, mini2, ck, eg, peer };
}
const at = (op, input, project) => op === 'forget' ? input : { ...input, project };
const reposOf = (...rows) => JSON.stringify(rows.map(([name, project]) => ({ name, project })));
const shareOn = async (h, ...rows) => { await h.host.setSettings(sharedRows(...rows)); await h.host.settled(); };

test('初始私有：记录不带 repos，别的机器带上项目 ID 也被拒绝，不查工作区、不改文件', async t => {
  const { mini1 } = await twoMachines(t);
  assert.equal((await mini1.coda.list(ENGINE))[0].spec.repos, undefined);
  const before = snapshot(mini1.root), queried = mini1.coda.query.mock.callCount();
  for (const [op, input] of Object.entries(inputs).filter(([op]) => !['forget', 'where'].includes(op))) {
    await assert.rejects(mini1.call(op, at(op, input, CK), remote), { code: 'forbidden', effects: 'none' });
  }
  assert.equal(mini1.coda.query.mock.callCount(), queried);
  // 不带 project 的是同仓转发（forget 本来就不带）：发起会话的目录没有仓库来源，同样 forbidden。
  await assert.rejects(mini1.call('forget', inputs.forget, remote), { code: 'forbidden', effects: 'none' });
  await assert.rejects(mini1.call('wake', {}, remote), { code: 'forbidden' });
  assert.deepEqual(snapshot(mini1.root), before);
});

test('持有方开放后可发现：记录按持有机、仓名、项目 ID 列出，只有开放的那份放行，撤销后旧地址也被拒绝', async t => {
  const { mini1, ck, eg } = await twoMachines(t);
  await shareOn(mini1, [CK, 'company-knowledge']);
  const [record] = await mini1.coda.list(ENGINE);
  assert.equal(record.spec.name, '测试机');
  assert.equal(record.spec.repos, reposOf(['company-knowledge', CK]));
  assert.equal(record.id, engine.id);

  assert.match((await mini1.call('wake', { project: CK }, remote)).text, /mini1 的 company-knowledge 旧结论/);
  await assert.rejects(mini1.call('wake', { project: EG }, remote), { code: 'forbidden' });
  await assert.rejects(mini1.call('recall', { pattern: '.', project: '不存在的项目' }, remote), { code: 'forbidden' });
  // 持有方自己的会话照旧：省略 target 与 project，读写自己的工作区。
  const own = await mini1.call('wake', {}, eg);
  assert.match(own.text, /eggclaw-notes/);
  assert.equal(own.project, EG);

  // 同时开放两份，名字相同也靠项目 ID 区分。
  await shareOn(mini1, [CK, 'notes'], [EG, 'notes']);
  assert.equal((await mini1.coda.list(ENGINE))[0].spec.repos, reposOf(['notes', CK], ['notes', EG]));
  assert.match((await mini1.call('recall', { pattern: '旧结论', project: EG }, remote)).text, /eggclaw-notes/);
  assert.doesNotMatch((await mini1.call('recall', { pattern: '旧结论', project: EG }, remote)).text, /company-knowledge/);

  // 撤销 CK：调用方手上还是旧的项目 ID 与旧的记录，一样被拒绝；未撤销的 EG 不受影响，持有方本机照用。
  await shareOn(mini1, [EG, 'notes']);
  assert.equal((await mini1.coda.list(ENGINE))[0].spec.repos, reposOf(['notes', EG]));
  const before = snapshot(mini1.root);
  for (const [op, input] of Object.entries(inputs).filter(([op]) => op !== 'where')) {
    await assert.rejects(mini1.call(op, at(op, input, CK), remote), { code: 'forbidden' });
  }
  assert.deepEqual(snapshot(mini1.root), before);
  assert.match((await mini1.call('wake', { project: EG }, remote)).text, /eggclaw-notes/);
  assert.match((await mini1.call('wake', {}, ck)).text, /company-knowledge/);
  await shareOn(mini1);
  assert.equal((await mini1.coda.list(ENGINE))[0].spec.repos, undefined);
});

test('放行读的是调用当时的设置：设置换了而变更通知还没到，已撤销的仓也立刻被拒绝；公布的旧记录不算授权', async t => {
  const { mini1 } = await twoMachines(t);
  await shareOn(mini1, [CK, 'company-knowledge']);
  assert.equal((await mini1.coda.list(ENGINE))[0].spec.repos, reposOf(['company-knowledge', CK]));
  t.mock.method(mini1.coda.settings, 'get', async () => ({}));
  await assert.rejects(mini1.call('wake', { project: CK }, remote), { code: 'forbidden' });
  await assert.rejects(mini1.call('note', { text: '撤销后', project: CK }, remote), { code: 'forbidden' });
  // 记录里还留着旧的开放列表，但放行不看它。
  assert.equal((await mini1.coda.list(ENGINE))[0].spec.repos, reposOf(['company-knowledge', CK]));
});

test('远程检索与追加落在持有机正在使用的同一份日志，同名仓互不串', async t => {
  const { mini1, mini2, ck, peer } = await twoMachines(t);
  await shareOn(mini1, [CK, 'company-knowledge']);
  const found = await mini1.call('recall', { pattern: 'company-knowledge', project: CK }, remote);
  assert.equal(found.shown, 1);
  assert.match(found.text, /mini1 的 company-knowledge 旧结论/);
  const written = await mini1.call('note', { text: 'mini2 远程追加的结论 [docs/remote.md]', project: CK }, remote);
  assert.equal(written.id, 1);
  // 持有机本机会话回查得到，并接着往后写。
  assert.match((await mini1.call('recall', { pattern: '远程追加' }, ck)).text, /^#1 .* mini2 远程追加的结论/);
  assert.equal((await mini1.call('note', { text: '持有机接着写' }, ck)).id, 2);
  assert.match((await mini1.call('wake', { project: CK }, remote)).text, /#2 .* 持有机接着写$/);
  // mini2 自己的 company-knowledge 没被碰，也读不到 mini1 的；mini1 的另一份 eggclaw-notes 同样没有远程追加。
  const peerText = (await mini2.call('wake', {}, peer)).text;
  assert.match(peerText, /mini2 的 company-knowledge 自己的结论/);
  assert.doesNotMatch(peerText, /mini1|远程追加/);
  assert.equal((await mini1.call('recall', { pattern: '远程追加' }, await sessionFor(mini1, '会话-eg', EG, 'eg'))).matches, 0);
  const zoomed = await mini1.call('zoom', { block: '0-1', project: CK }, remote);
  assert.match(zoomed.text, /旧结论[\s\S]*远程追加/);
  // mini1 在这次运行里用过 ck、eg 两个项目；远程调用同一份不另计。
  assert.equal((await mini1.coda.list(ENGINE))[0].spec.projects, 2);
});

test('远程唤醒分页与 nap 压缩沿同一项目续调：结果里的 next、nap 带回 project，原样传回即可', async t => {
  const { mini1 } = await twoMachines(t);
  await shareOn(mini1, [CK, 'company-knowledge']);
  writeFileSync(join(mini1.state, memoryRel(CK), 'config'), 'PART_LINES=1');
  await mini1.call('note', { text: '第二条', project: CK }, remote);
  await mini1.call('note', { text: '第三条', project: CK }, remote);
  const first = await mini1.call('wake', { project: CK }, remote);
  assert.equal(first.project, CK);
  assert.equal(first.awake, false);
  assert.equal(first.next.project, CK);
  const second = await mini1.call('wake', first.next, remote);
  assert.equal(second.part, 2);
  const last = await mini1.call('wake', second.next, remote);
  assert.equal(last.awake, true);
  // nap 提示：把 nap.project 与 block、summary 一起交回，写在 CK 上。
  const prompt = await mini1.call('nap', { project: CK }, remote);
  assert.equal(prompt.nap.project, CK);
  assert.match(prompt.nap.instruction, new RegExp(`只传 target.*project=${CK}、block、summary 四项`));
  // 只交四项（target 由宿主路由，这里是 project、block、summary），不是整个提示。
  await assert.rejects(mini1.call('nap', prompt.nap, remote), { code: 'invalid_input' });
  const saved = await mini1.call('nap', { block: prompt.nap.block, summary: '远程压缩的摘要', project: prompt.nap.project }, remote);
  assert.equal(saved.status, 'saved');
  assert.match((await mini1.call('zoom', { block: '0-3', project: CK }, remote)).text, /尚未压缩|远程压缩的摘要/);
  // 本机调用结果的 next 与 nap 不带 project：原样传回本机调用即可。
  const local = await mini1.call('wake', {}, sessionFor(mini1, '会话-ck', CK, 'ck'));
  assert.equal(local.next?.project, undefined);
});

test('授权只看持有方此刻的设置：调用方的输入、旧记录都不扩大权限，本机会话不能带 project', async t => {
  const { mini1, ck } = await twoMachines(t);
  await shareOn(mini1, [CK, 'company-knowledge']);
  // 本机会话带 project（即使是已开放的）一律拒绝，省略才作用于当前项目。
  await assert.rejects(mini1.call('wake', { project: CK }, ck), { code: 'invalid_argument', effects: 'none' });
  // 没有会话来源的远程调用拒绝，且不写。
  const before = snapshot(mini1.root);
  for (const parent of [undefined, {}, { kind: 'coda/workflow@1', id: '流程' }, { kind: THREAD, id: '' }]) {
    await assert.rejects(mini1.call('note', { text: '无来源', project: CK }, { caller: { machine: '异机', parent } }), { code: 'no_session' });
  }
  assert.deepEqual(snapshot(mini1.root), before);
  // 设置里写坏的行不构成授权：空 ID、非文本、重复。
  await mini1.host.setSettings({ 'memory.shared': [{ project: '', name: 'x' }, { project: 7 }, null, { project: CK }, { project: CK, name: '重复' }, { project: ' 带空白 ', name: ' 仓 ' }] });
  await mini1.host.settled();
  assert.equal((await mini1.coda.list(ENGINE))[0].spec.repos, reposOf([CK, CK], ['仓', '带空白']));
  await assert.rejects(mini1.call('wake', { project: '' }, remote), { code: 'invalid_input' });
});

test('forget 不对空间开放：带 project 过不了清单，不带 project 被拒绝', async t => {
  const { mini1 } = await twoMachines(t);
  await shareOn(mini1, [CK, 'company-knowledge']);
  await assert.rejects(mini1.call('forget', { block: '0-1', project: CK }, remote), { code: 'invalid_input' });
  await assert.rejects(mini1.call('forget', { block: '0-1' }, remote), { code: 'forbidden' });
});

test('远程调用不读任何检出路径：持有机还没准备的仓（可能有旧记忆）一律 not_ready，本机第一次调用导入后才放行', async t => {
  const mini1 = fixture(t);
  await mini1.start();
  const ck = sessionFor(mini1, '会话-ck', CK, 'ck');
  seedLegacy({ repo: join(mini1.root, 'ck') }, '.memory', '持有机 0.2.x 的旧结论');
  // 调用者（mini2）的检出里也有一份旧记忆：不会被读到。
  mkdirSync(join(mini1.root, 'caller-repo/.memory'), { recursive: true });
  writeFileSync(join(mini1.root, 'caller-repo/.memory/LOG.txt'), encodeLog(0, '2026-11-29', '调用者检出里的旧记忆'));
  await shareOn(mini1, [CK, 'company-knowledge']);
  const legacy = snapshot(join(mini1.root, 'ck')), callerRepo = snapshot(join(mini1.root, 'caller-repo'));
  for (const [op, input] of [['wake', {}], ['recall', { pattern: '.' }], ['note', { text: '抢在导入之前' }], ['nap', {}]]) {
    await assert.rejects(mini1.call(op, { ...input, project: CK }, remote), { code: 'not_ready' });
  }
  assert.equal(existsSync(join(mini1.state, memoryRel(CK), 'LOG.txt')), false);
  assert.deepEqual(snapshot(join(mini1.root, 'ck')), legacy);
  assert.deepEqual(snapshot(join(mini1.root, 'caller-repo')), callerRepo);
  assert.equal(mini1.coda.query.mock.callCount(), 0);
  // 持有机本机第一次调用导入旧记忆；之后远程读到它，并接在后面写。
  assert.match((await mini1.call('wake', {}, ck)).text, /持有机 0\.2\.x 的旧结论/);
  assert.equal((await mini1.call('note', { text: '远程接着写', project: CK }, remote)).id, 1);
  assert.match((await mini1.call('wake', { project: CK }, remote)).text, /持有机 0\.2\.x 的旧结论\n#1 .* 远程接着写$/);
  assert.equal(readFileSync(join(mini1.root, 'caller-repo/.memory/LOG.txt')).length, 600);
});

test('按文档取得项目 ID 再开放一个没有旧日志的空仓：第一条笔记直接从别的机器写，会话结束、工作树清理、同路径换仓、插件重启后仍读写同一份', async t => {
  const mini1 = fixture(t);
  await mini1.start();
  const empty = sessionFor(mini1, '会话-empty', '项目-empty', 'empty');
  const woken = await mini1.call('wake', {}, empty); // 持有方取项目 ID；未开放的项目这一步什么都不建
  assert.equal(woken.total, 0);
  assert.equal(woken.project, '项目-empty');
  assert.equal(existsSync(join(mini1.state, 'projects')), false);
  await shareOn(mini1, ['项目-empty', 'empty-notes']); // 开放当下，持有端用这个会话确认身份并准备空仓
  assert.equal(readFileSync(join(mini1.state, memoryRel('项目-empty'), 'LOG.txt')).length, 0);
  // 原会话结束、工作树被回收。
  mini1.workspaces.delete('会话-empty');
  rmSync(join(mini1.root, 'empty'), { recursive: true });
  assert.equal((await mini1.call('note', { text: '远端的第一条 [docs/first.md]', project: '项目-empty' }, remote)).id, 0);
  // 同一个路径被另一个项目复用，里面有它自己的旧记忆：本机用它不影响共享仓，共享仓也不会读到它。
  const other = sessionFor(mini1, '会话-other', '项目-other', 'empty');
  seedLegacy({ repo: join(mini1.root, 'empty') }, '.memory', '别的仓的旧结论');
  assert.match((await mini1.call('wake', {}, other)).text, /别的仓的旧结论/);
  const shared = await mini1.call('wake', { project: '项目-empty' }, remote);
  assert.doesNotMatch(shared.text, /别的仓/);
  assert.match(shared.text, /^#0 .* 远端的第一条/);
  assert.equal((await mini1.call('recall', { pattern: '旧结论', project: '项目-empty' }, remote)).matches, 0);
  // 插件重启：状态在项目目录里，不靠内存。
  await deactivate();
  await mini1.start();
  assert.equal((await mini1.call('note', { text: '重启后的第二条', project: '项目-empty' }, remote)).id, 1);
  assert.match((await mini1.call('recall', { pattern: '第一条' }, sessionFor(mini1, '会话-back', '项目-empty', 'back'))).text, /^#0 /);
});

test('开放时持有端已没有确认身份的会话：不凭路径准备，远程 not_ready，本机下一次调用补准备后可写第一条；未共享的项目与本机行为不变', async t => {
  const mini1 = fixture(t);
  await mini1.start();
  const empty = sessionFor(mini1, '会话-empty', '项目-empty', 'empty');
  await mini1.call('wake', {}, empty);
  mini1.workspaces.delete('会话-empty'); // 开放之前会话就没了
  await shareOn(mini1, ['项目-empty', 'empty-notes']);
  assert.equal(existsSync(join(mini1.state, memoryRel('项目-empty'), 'LOG.txt')), false);
  await assert.rejects(mini1.call('note', { text: '没准备', project: '项目-empty' }, remote), { code: 'not_ready' });
  // 会话换了项目（路径被复用）：开放时对不上身份，同样不准备。
  const still = sessionFor(mini1, '会话-moved', '项目-moved', 'moved');
  await mini1.call('wake', {}, still);
  mini1.workspaces.set('会话-moved', ready(join(mini1.root, 'moved'), '项目-别的'));
  await shareOn(mini1, ['项目-empty', 'empty-notes'], ['项目-moved', 'moved']);
  assert.equal(existsSync(join(mini1.state, memoryRel('项目-moved'))), false);
  // 本机在共享项目上的下一次调用补准备。
  const again = sessionFor(mini1, '会话-again', '项目-empty', 'again');
  await mini1.call('wake', {}, again);
  assert.equal((await mini1.call('note', { text: '补准备后的第一条', project: '项目-empty' }, remote)).id, 0);
  // 未共享的项目：本机空库 wake 仍不创建任何文件。
  const plain = sessionFor(mini1, '会话-plain', '项目-plain', 'plain');
  assert.equal((await mini1.call('wake', {}, plain)).total, 0);
  assert.equal(existsSync(join(mini1.state, 'projects', '%E9%A1%B9%E7%9B%AE-plain')), false);
});

test('持有机本机先打开了有待导入旧记忆的仓：导入在本机调用里完成，之后远程读写接在旧记忆后，旧记忆不被遮住', async t => {
  const mini1 = fixture(t);
  await mini1.start();
  const ck = sessionFor(mini1, '会话-ck', CK, 'ck');
  seedLegacy({ repo: join(mini1.root, 'ck') }, '.memory', '持有机的旧结论');
  await shareOn(mini1, [CK, 'company-knowledge']);
  // 持有机的会话先在这次运行里打开了它（这个 zoom 超出范围而失败，但打开项目时已导入旧记忆）。
  await mini1.call('zoom', { block: '0-1' }, ck).catch(() => {});
  assert.match((await mini1.call('wake', { project: CK }, remote)).text, /持有机的旧结论/);
  assert.equal((await mini1.call('note', { text: '远端接在旧记忆后', project: CK }, remote)).id, 1);
});

test('同一份设置把旧记忆目录改到非默认目录并开放：按生效的新目录导入，本机、远端都读回原条目，远端追加后原条目仍在', async t => {
  const mini1 = fixture(t);
  await mini1.start();
  const ck = sessionFor(mini1, '会话-ck', CK, 'ck');
  seedLegacy({ repo: join(mini1.root, 'ck') }, 'notes/旧记忆', '非默认目录里的旧结论');
  assert.equal((await mini1.call('wake', {}, ck)).total, 0); // 默认目录下没有旧记忆；未开放，什么都不建
  assert.equal(existsSync(join(mini1.state, 'projects')), false);
  await mini1.host.setSettings({ 'memory.memoryDir': 'notes/旧记忆', ...sharedRows([CK, 'company-knowledge']) });
  await mini1.host.settled();
  assert.equal(readFileSync(join(mini1.state, memoryRel(CK), 'LOG.txt')).length, 600); // 导入了原条目，不是零字节的准备标记
  assert.match((await mini1.call('wake', {}, ck)).text, /^#0 .* 非默认目录里的旧结论$/);
  assert.match((await mini1.call('wake', { project: CK }, remote)).text, /^#0 .* 非默认目录里的旧结论$/);
  assert.equal((await mini1.call('note', { text: '远端追加', project: CK }, remote)).id, 1);
  assert.match((await mini1.call('wake', {}, ck)).text, /^#0 .* 非默认目录里的旧结论\n#1 .* 远端追加$/);
  assert.match((await mini1.call('recall', { pattern: '旧结论', project: CK }, remote)).text, /^#0 /);
});

// 让插件本地的机器层设置落盘一直失败，直到返回的函数被调用。
const failMachineSettings = (t, h) => {
  const target = join(h.state, 'machine-settings.json');
  const errors = captureErrors(t, /^研究记忆：保存机器层设置失败/);
  const restore = interceptFs(t, 'rename', (_from, to) => to === target, () => {
    throw Object.assign(new Error('无法替换设置文件'), { code: 'EACCES' });
  });
  return { restore, errors };
};

test('本地设置落盘失败时，已有日志的仓照宿主设置如实开放与撤销：开放后可发现可读，撤销后旧目标也被拒', async t => {
  const { mini1 } = await twoMachines(t);
  const { restore, errors } = failMachineSettings(t, mini1);
  try {
    await shareOn(mini1, [CK, 'company-knowledge']);
    assert.match(errors[0], /保存机器层设置失败/);
    assert.equal((await mini1.coda.list(ENGINE))[0].spec.repos, reposOf(['company-knowledge', CK]));
    assert.match((await mini1.call('wake', { project: CK }, remote)).text, /^#0 .* mini1 的 company-knowledge 旧结论/);
    assert.equal((await mini1.call('note', { text: '落盘失败期间的远端追加', project: CK }, remote)).id, 1);
    await shareOn(mini1);
    assert.equal((await mini1.coda.list(ENGINE))[0].spec.repos, undefined);
    await assert.rejects(mini1.call('wake', { project: CK }, remote), { code: 'forbidden' });
    await assert.rejects(mini1.call('note', { text: '撤销后', project: CK }, remote), { code: 'forbidden' });
  } finally { restore(); }
});

test('同一次保存改目录并开放而本地落盘失败：发布照常，准备推迟，不按旧目录建空日志；原样重存后按新目录导入', async t => {
  const mini1 = fixture(t);
  await mini1.start();
  const ck = sessionFor(mini1, '会话-ck', CK, 'ck');
  seedLegacy({ repo: join(mini1.root, 'ck') }, 'notes/旧记忆', '非默认目录里的旧结论');
  await mini1.call('wake', {}, ck);
  const next = { 'memory.memoryDir': 'notes/旧记忆', ...sharedRows([CK, 'company-knowledge']) };
  const { restore, errors } = failMachineSettings(t, mini1);
  try {
    await mini1.host.setSettings(next);
    await mini1.host.settled();
    assert.match(errors[0], /保存机器层设置失败/);
    assert.equal((await mini1.coda.list(ENGINE))[0].spec.repos, reposOf(['company-knowledge', CK]));
    assert.equal((await mini1.call('wake', {}, ck)).total, 0); // 本机 wake 也不按旧目录建准备标记
    assert.equal(existsSync(join(mini1.state, 'projects')), false);
    await assert.rejects(mini1.call('wake', { project: CK }, remote), { code: 'not_ready' });
  } finally { restore(); }
  await mini1.host.setSettings(next);
  await mini1.host.settled();
  assert.match((await mini1.call('wake', { project: CK }, remote)).text, /^#0 .* 非默认目录里的旧结论$/);
  assert.equal((await mini1.call('note', { text: '远端追加', project: CK }, remote)).id, 1);
  assert.match((await mini1.call('wake', {}, ck)).text, /^#0 .* 非默认目录里的旧结论\n#1 .* 远端追加$/);
});

test('落盘失败期间确认身份的会话没了：原样重存后由本机下一次 wake 按新目录导入', async t => {
  const mini1 = fixture(t);
  await mini1.start();
  seedLegacy({ repo: join(mini1.root, 'ck') }, 'notes/旧记忆', '非默认目录里的旧结论');
  const ck = sessionFor(mini1, '会话-ck', CK, 'ck');
  const next = { 'memory.memoryDir': 'notes/旧记忆', ...sharedRows([CK, 'company-knowledge']) };
  const { restore } = failMachineSettings(t, mini1);
  try {
    await mini1.host.setSettings(next);
    await mini1.host.settled();
    assert.equal((await mini1.call('wake', {}, ck)).total, 0);
  } finally { restore(); }
  mini1.workspaces.delete('会话-ck');
  await mini1.host.setSettings(next);
  await mini1.host.settled();
  await assert.rejects(mini1.call('wake', { project: CK }, remote), { code: 'not_ready' });
  assert.match((await mini1.call('wake', {}, sessionFor(mini1, '会话-again', CK, 'ck'))).text, /^#0 .* 非默认目录里的旧结论$/);
  assert.match((await mini1.call('wake', { project: CK }, remote)).text, /^#0 .* 非默认目录里的旧结论$/);
});

test('启动时初始快照同时改目录与开放：落盘前到达的本机调用不按旧目录准备，生效后按新目录导入', async t => {
  const mini1 = fixture(t, { 'memory.memoryDir': 'notes/旧记忆', ...sharedRows([CK, 'company-knowledge']) });
  mkdirSync(mini1.state);
  const file = join(mini1.state, 'machine-settings.json');
  writeFileSync(file, '{"memoryDir":".memory"}'); // 上次落盘的是默认目录
  const ck = sessionFor(mini1, '会话-ck', CK, 'ck');
  seedLegacy({ repo: join(mini1.root, 'ck') }, 'notes/旧记忆', '非默认目录里的旧结论');
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const restore = interceptFs(t, 'rename', (_from, to) => to === file, async (rename, ...args) => {
    entered.resolve();
    await resume.promise;
    return rename(...args);
  });
  let starting;
  try {
    starting = mini1.start();
    await entered.promise;
    assert.equal((await mini1.call('wake', {}, ck)).total, 0); // 新设置还没落盘：仍按上一版，不为开放建准备标记
    assert.equal(existsSync(join(mini1.state, 'projects')), false);
  } finally { resume.resolve(); try { await starting; } finally { restore(); } }
  assert.match((await mini1.call('wake', { project: CK }, remote)).text, /^#0 .* 非默认目录里的旧结论$/);
  assert.equal((await mini1.call('note', { text: '远端追加', project: CK }, remote)).id, 1);
  assert.match((await mini1.call('wake', {}, ck)).text, /^#0 .* 非默认目录里的旧结论\n#1 .* 远端追加$/);
});

test('共享调用的 recall 有可停止的执行边界：灾难性回溯的正则超预算被中止，取消即停，之后的调用照常', async t => {
  const mini1 = fixture(t);
  await mini1.start({ regexMs: 100, clock: () => 0 });
  const ck = sessionFor(mini1, '会话-ck', CK, 'ck');
  await mini1.call('note', { text: `${'a'.repeat(40)}b 灾难输入` }, ck);
  await mini1.call('note', { text: '缓存选 LRU' }, ck);
  await shareOn(mini1, [CK, 'company-knowledge']);
  const run = vm.Script.prototype.runInContext;
  const timed = t.mock.method(vm.Script.prototype, 'runInContext', function (sandbox, options) {
    if (sandbox.regex.source === '(a+)+$') {
      assert.equal(options.timeout, 100);
      throw Object.assign(new Error('VM 中止了匹配'), { code: 'ERR_SCRIPT_EXECUTION_TIMEOUT' });
    }
    return run.call(this, sandbox);
  });
  await assert.rejects(mini1.call('recall', { pattern: '(a+)+$', project: CK }, remote), { code: 'recall_too_costly' });
  assert.equal(timed.mock.callCount(), 1);
  // 正常正则、其余操作照常；本机的 recall 语义不变。
  assert.equal((await mini1.call('recall', { pattern: 'lru', project: CK }, remote)).matches, 1);
  assert.equal((await mini1.call('wake', { project: CK }, remote)).total, 2);
  assert.equal((await mini1.call('recall', { pattern: 'lru' }, ck)).matches, 1);
  // 已取消的调用在开始匹配前就停下，不读也不写。
  const gone = new AbortController(), beforeCancel = timed.mock.callCount();
  gone.abort();
  await assert.rejects(mini1.call('recall', { pattern: 'lru', project: CK }, { ...remote, signal: gone.signal }), { code: 'recall_cancelled' });
  assert.equal(timed.mock.callCount(), beforeCancel);
  assert.equal((await mini1.call('recall', { pattern: 'lru', project: CK }, remote)).matches, 1);
});

test('共享 recall 的真实 VM 中止灾难性回溯并报告 recall_too_costly', { timeout: 15_000 }, async t => {
  const mini1 = fixture(t);
  // 累计时钟不消耗预算，只有真实 VM 的执行超时能拒绝这个匹配。
  await mini1.start({ regexMs: 100, clock: () => 0 });
  const ck = sessionFor(mini1, '会话-ck', CK, 'ck');
  await mini1.call('note', { text: `${'a'.repeat(40)}b` }, ck);
  await shareOn(mini1, [CK, 'company-knowledge']);
  await assert.rejects(mini1.call('recall', { pattern: '(a+)+$', project: CK }, remote), {
    code: 'recall_too_costly',
  });
});

test('累计匹配预算按单调时钟：多批各自都能完成、合计达到预算就停，不再给后续批次额外时间', async t => {
  const mini1 = fixture(t);
  mkdirSync(join(mini1.state, memoryRel(CK)), { recursive: true });
  writeFileSync(join(mini1.state, memoryRel(CK), 'LOG.txt'), Buffer.concat(Array.from({ length: 600 }, (_, i) => encodeLog(i, '2026-11-29', `条目 ${i}`))));
  const run = vm.Script.prototype.runInContext;
  const batches = [];
  t.mock.method(vm.Script.prototype, 'runInContext', function (sandbox, { timeout }) {
    batches.push(timeout);
    return run.call(this, sandbox);
  });
  let tick = 0;
  const clock = () => (tick += 40); // 每批匹配恰好 40 ms：一批 256 行，600 行共 3 批
  await mini1.start({ regexMs: 130, clock });
  await shareOn(mini1, [CK, 'company-knowledge']);
  const all = await mini1.call('recall', { pattern: '条目', project: CK }, remote);
  assert.equal(all.matches, 600); // 40 + 40 + 40 < 130：三批都完成
  assert.deepEqual(batches.splice(0), [130, 90, 50]);
  await deactivate();
  await mini1.start({ regexMs: 80, clock });
  await assert.rejects(mini1.call('recall', { pattern: '条目', project: CK }, remote), { code: 'recall_too_costly' }); // 前两批用完 80，第三批不再运行
  assert.deepEqual(batches.splice(0), [80, 40]);
  // 最后一批也受预算：100 时前两批用 80，第三批跑完合计 120，超了就不交出结果；恰好 120 仍算在预算内。
  await deactivate();
  await mini1.start({ regexMs: 100, clock });
  await assert.rejects(mini1.call('recall', { pattern: '条目', project: CK }, remote), { code: 'recall_too_costly' });
  assert.deepEqual(batches.splice(0), [100, 60, 20]);
  await deactivate();
  await mini1.start({ regexMs: 120, clock });
  assert.equal((await mini1.call('recall', { pattern: '条目', project: CK }, remote)).matches, 600);
  assert.deepEqual(batches, [120, 80, 40]);
});

test('repos 列是 JSON 字符串：名称含等号、全角分号、引号也能无歧义还原，同名的仓各自对应自己的项目 ID', async t => {
  const { mini1 } = await twoMachines(t);
  await shareOn(mini1, [CK, 'a=b；c'], [EG, '"同名"'], ['项目-三', '"同名"']);
  const repos = JSON.parse((await mini1.coda.list(ENGINE))[0].spec.repos);
  assert.deepEqual(repos, [{ name: 'a=b；c', project: CK }, { name: '"同名"', project: EG }, { name: '"同名"', project: '项目-三' }]);
  // 实际展示：资源列里取到的就是这个字符串；按名称含分隔符的那一项选 project，读到的是它自己的那份。
  assert.match((await mini1.call('wake', { project: repos[0].project }, remote)).text, /company-knowledge/);
  assert.match((await mini1.call('wake', { project: repos[1].project }, remote)).text, /eggclaw-notes/);
  await assert.rejects(mini1.call('wake', { project: 'a=b；c' }, remote), { code: 'forbidden' }); // 名称不是项目 ID
});

test('清单：memory.shared 是行表设置，默认空；engine 记录的 shared 可选；各操作的 project 在清单里', () => {
  const setting = manifest.contributes.configuration.properties['memory.shared'];
  assert.equal(setting.type, 'array');
  assert.deepEqual(setting.default, []);
  assert.deepEqual(Object.keys(setting.items.properties), ['project', 'name']);
  assert.deepEqual(setting.items.required, ['project', 'name']);
  const [protocol] = manifest.contributes.protocols;
  assert.ok(!protocol.spec.required.includes('repos'));
  assert.ok(protocol.resource.columns.includes('repos'));
  for (const op of ['wake', 'note', 'nap', 'recall', 'zoom']) assert.equal(protocol.operations[op].input.properties.project.type, 'string');
  assert.equal(protocol.operations.forget.input.properties.project, undefined);
  // 0.5 的公布与状态：held/uncertain 都是可选的 JSON 数组字符串；wake 结果的 localProject 只在记忆不在本目录时给。
  assert.ok(!protocol.spec.required.includes('held'));
  assert.ok(!protocol.spec.required.includes('uncertain'));
  assert.equal(protocol.spec.properties.uncertain.type, 'string');
  assert.equal(protocol.operations.wake.result.properties.localProject.type, 'string');
  assert.ok(!protocol.operations.wake.result.required.includes('localProject'));
});

// ---- 同仓默认路径：mini1、mini2 上同一 Git 仓库的两个检出，两个项目 ID，不带 target/project 共用一份 ----
// 两份隔离的假宿主各当一台机器。空间做的三件事由这里代替：把一台发布的引擎记录镜像给另一台（id 为 remote:<机器>）；
// 会话工具里的 ctx.query、ctx.call 指到别台记录时转给那台的处理函数，caller 是发起会话（machine 为那台眼里的「异机」）；
// 持有端按会话或目录 ID 查询时，查到的是发起那台的会话工作区和目录 origin（同一份 workspaces、identities）。
const ORIGIN = 'github.com/acme/company-knowledge', OTHER_ORIGIN = 'gitlab.example.com/acme/company-knowledge';
const P1 = '项目-mini1', P2 = '项目-mini2', P3 = '项目-mini1-另一检出';
const offline = () => Object.assign(new Error('持有方不可达'), { code: 'peer_offline', effects: 'none' });
const engineOf = async h => (await h.coda.list(ENGINE, { scope: 'local' }))[0];
const logOf = (h, project) => join(h.state, memoryRel(project), 'LOG.txt');
// 0.4.0 留下的项目级日志：直接写进状态目录，不经任何会话。
const seedLog = (h, project, ...texts) => {
  mkdirSync(dirname(logOf(h, project)), { recursive: true });
  writeFileSync(logOf(h, project), Buffer.concat(texts.map((text, id) => Buffer.from(encodeLog(id, '2026-11-29', text)))));
};
const heldRows = entry => JSON.parse(entry.spec.held ?? '[]');
const repoDigest = origin => createHash('sha256').update(origin).digest('hex').slice(0, 32);
const holds = (project, { state, origin = ORIGIN } = {}) => entry =>
  heldRows(entry).some(row => row.project === project && row.repo === repoDigest(origin) && row.state === state);
const assertHeld = async (h, project, options) => {
  const entry = await engineOf(h);
  assert.ok(holds(project, options)(entry), `${h.name} 未公布预期的 ${project}：${entry.spec.held}`);
};

// replace 已提交宿主记录。调用者在动作前订阅，只有该动作后的匹配发布可以放行。
async function afterPublication(h, description, matches, action) {
  const { promise, resolve } = Promise.withResolvers();
  const receive = entry => {
    if (matches(entry)) resolve(entry);
  };
  const abort = () => resolve();
  h.published.add(receive);
  h.signal.addEventListener('abort', abort, { once: true });
  try {
    await action();
    const entry = await promise;
    assert.ok(entry, `${h.name} 未发布：${description}`);
    return entry;
  } finally {
    h.published.delete(receive);
    h.signal.removeEventListener('abort', abort);
  }
}

async function publishSettings(h, settings, description, matches) {
  await afterPublication(h, description, matches, async () => {
    await h.host.setSettings(settings);
    await h.host.settled();
  });
}

const retire = (h, project, matches = entry => entry.spec.held === undefined) =>
  publishSettings(h, { 'memory.retired': [{ project }] }, `撤下 ${project}`,
    entry => !heldRows(entry).some(row => row.project === project) && matches(entry));

function manualRetries() {
  const pending = new Set();
  return {
    schedule(fire) {
      const task = { fire };
      pending.add(task);
      return task;
    },
    cancel: task => pending.delete(task),
    async runOnly() {
      assert.equal(pending.size, 1, '预期恰有一个待推进的重试任务');
      const [task] = pending;
      pending.delete(task);
      await task.fire();
    },
  };
}

async function sameRepo(t, { mini1 = {}, mini2 = {} } = {}) {
  const machines = {
    mini1: fixture(t, mini1.settings, { projects: mini1.projects ?? [P1] }),
    mini2: fixture(t, mini2.settings, { projects: mini2.projects ?? [P2] }),
  };
  const unreachable = new Set();
  for (const [name, h] of Object.entries(machines)) {
    h.name = name;
    // 仓库身份是每台各自问宿主的：一台上查不出，不影响另一台给出的结果。
    const identities = { [P1]: ORIGIN, [P2]: ORIGIN, [P3]: ORIGIN, ...(name === 'mini1' ? mini1.identities : mini2.identities) };
    for (const [project, identity] of Object.entries(identities)) h.identities.set(project, identity);
    // 宿主空间同步的模拟：available 的引擎记录查询合并各台的记录（宿主里这就是空间里的记录本身），
    // 判空方现查（coda.list）以它为准，不依赖镜像的 watch 推送先到。id 与镜像一致（remote:<机器>），别台视角同一条。
    const plain = h.coda.list.bind(h.coda);
    t.mock.method(h.coda, 'list', async (kind, filter) => {
      const mine = await plain(kind, filter);
      if (kind !== ENGINE || filter?.scope !== 'available') return mine;
      const away = [];
      for (const other of Object.values(machines)) {
        if (other === h) continue;
        for (const entry of await other.coda.list(ENGINE, { scope: 'local' })) away.push({ ...entry, id: `remote:${other.name}`, local: false });
      }
      return [...mine.filter(one => one.local !== false), ...away];
    });
  }
  mini1.before?.(machines.mini1);
  mini2.before?.(machines.mini2);
  // 镜像使用本次提交的快照，同步投递给当前激活实例。测试可在发布前扣住通知。
  const mirrors = new Set(Object.keys(machines).filter(name => (name === 'mini1' ? mini1 : mini2).mirror !== false));
  for (const h of Object.values(machines)) {
    h.retries = manualRetries();
    h.host.amend(MACHINE, caller.machine, spec => { spec.name = h.name; });
    h.published.add(entry => {
      if (!mirrors.has(h.name)) return;
      for (const to of Object.values(machines)) {
        if (to !== h && to.observers.has(ENGINE)) deliver(to, entry, h.name);
      }
    });
  }
  await machines.mini1.start(machines.mini1.retries);
  await machines.mini2.start(machines.mini2.retries);
  if (mirrors.has('mini1')) deliver(machines.mini2, await engineOf(machines.mini1), 'mini1');
  const pauseMirrors = () => mirrors.clear();
  // 会话：在 h 上、属于目录 project。别台核对来源时查得到它的工作区。
  const session = (h, id, project, dir = id) => {
    mkdirSync(join(h.root, dir), { recursive: true });
    for (const other of Object.values(machines)) other.workspaces.set(id, ready(join(h.root, dir), project));
    const parent = { kind: THREAD, id };
    const send = (ref, op, input) => {
      const holder = machines[/^remote:(.*)$/.exec(ref.id)?.[1]];
      assert.equal(ref.kind, ENGINE);
      if (!holder || unreachable.has(holder.name)) throw offline();
      return holder.call(op, input, { caller: { machine: '异机', parent } });
    };
    return { caller: { ...caller, parent }, query: t.mock.fn(send), call: t.mock.fn(send) };
  };
  return { ...machines, session, unreachable, pauseMirrors };
}

test('同仓旧库首次唤醒：mini1 上 0.4.0 留下的日志由后台公布，mini2 新会话不带任何提示即读到它，本机不建副本', async t => {
  const { mini1, mini2, session } = await sameRepo(t, { mini1: { before: h => seedLog(h, P1, 'mini1 的旧结论 [docs/a.md]', '第二条旧结论 [docs/b.md]') } });
  await assertHeld(mini1, P1);
  const record = await engineOf(mini1);
  assert.deepEqual(JSON.parse(record.spec.held), [{ repo: record.spec.held && JSON.parse(record.spec.held)[0].repo, project: P1 }]);
  assert.match(JSON.parse(record.spec.held)[0].repo, /^[0-9a-f]{32}$/);
  assert.doesNotMatch(JSON.stringify(record.spec), /github\.com|acme/); // 记录里只有 origin 的摘要
  assert.equal(mini1.coda.query.mock.calls.filter(call => call.arguments[0].kind === THREAD).length, 0); // 不靠 mini1 上的任何会话

  const s2 = session(mini2, '会话-mini2', P2, '另一个路径');
  const woke = await mini2.call('wake', {}, s2);
  assert.equal(woke.awake, true);
  assert.equal(woke.machine, 'mini1');
  assert.equal(woke.project, P1);
  assert.equal(woke.localProject, P2); // 记忆不在本目录时另带本机目录的项目 ID，显式开放本机目录时填它
  assert.match(woke.text, /^#0 .* mini1 的旧结论 \[docs\/a\.md\]\n#1 .* 第二条旧结论/);
  assert.equal(woke.next, undefined);
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
  // 转给 mini1 的是安全的查询，parent 仍是发起会话。
  assert.equal(s2.query.mock.callCount(), 1);
  assert.deepEqual(s2.query.mock.calls[0].arguments.slice(0, 2), [{ kind: ENGINE, id: 'remote:mini1' }, 'wake']);
});

test('同仓双向读写、翻页与 nap 续调：两端都省略 target/project，落在 mini1 原项目 ID 的同一份日志上', async t => {
  const { mini1, mini2, session } = await sameRepo(t, { mini1: { before: h => seedLog(h, P1, 'mini1 的旧结论') } });
  await assertHeld(mini1, P1);
  const s1 = session(mini1, '会话-mini1', P1), s2 = session(mini2, '会话-mini2', P2);
  const written = await mini2.call('note', { text: 'mini2 接着记 [docs/c.md]' }, s2);
  assert.equal(written.id, 1);
  assert.equal(written.nap.block, '0-1');
  assert.equal(written.nap.project, undefined); // 同仓转发不带 project，续调照样省略
  assert.equal(s2.call.mock.callCount(), 1);
  assert.deepEqual(await mini2.call('nap', { block: '0-1', summary: '两端的结论' }, s2), { status: 'saved', block: '0-1', done: true });
  assert.equal((await mini1.call('note', { text: 'mini1 本机再记一条' }, s1)).id, 2);
  assert.deepEqual(await mini2.call('recall', { pattern: '记' }, s2), {
    matches: 2, shown: 2, truncated: false, text: (await mini1.call('recall', { pattern: '记' }, s1)).text });
  assert.equal((await mini2.call('zoom', { block: '0-1' }, s2)).text.split('\n').length, 2);
  // 翻页：mini1 那份的 config 让每片一行；next 不带 project，原样传回即续读。
  writeFileSync(join(mini1.state, memoryRel(P1), 'config'), 'PART_LINES=1');
  const first = await mini2.call('wake', {}, s2);
  assert.equal(first.awake, false);
  assert.equal(first.next.project, undefined);
  assert.match(first.text, /^#0 .* mini1 的旧结论$/);
  const pages = [first.text];
  for (let page = first; !page.awake;) {
    page = await mini2.call('wake', page.next, s2);
    assert.equal(page.next?.project, undefined);
    pages.push(page.text);
  }
  assert.equal(pages.length, 3);
  assert.match(pages.at(-1), /mini1 本机再记一条$/);
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
  assert.equal((await mini1.call('wake', {}, s1)).machine, undefined);
});

test('两端都空的全新仓：空库 wake 不建文件，mini2 首写在自己的项目里建出并公布，mini1 之后默认用它', async t => {
  const { mini1, mini2, session } = await sameRepo(t);
  const s1 = session(mini1, '会话-mini1', P1), s2 = session(mini2, '会话-mini2', P2);
  assert.deepEqual(await mini1.call('wake', {}, s1), { awake: true, total: 0, project: P1, text: '这个项目还没有记忆。用 memory_engine_note 记下第一条有长期价值的发现。' });
  assert.equal((await mini2.call('wake', {}, s2)).total, 0);
  assert.equal(existsSync(join(mini1.state, 'projects')) || existsSync(join(mini2.state, 'projects')), false);
  assert.equal((await mini2.call('note', { text: '第一条' }, s2)).id, 0);
  await assertHeld(mini2, P2);
  const woke = await mini1.call('wake', {}, s1);
  assert.equal(woke.machine, 'mini2');
  assert.equal(woke.project, P2);
  assert.match(woke.text, /第一条$/);
  assert.equal((await mini1.call('note', { text: 'mini1 的第二条' }, s1)).id, 1);
  assert.equal(existsSync(logOf(mini1, P1)), false);
  assert.match((await mini2.call('wake', {}, s2)).text, /第一条\n.*mini1 的第二条$/);
});

test('同一台的另一个检出（另一个项目 ID）也接上原日志；空的本机副本不能盖过旧日志', async t => {
  const { mini1, mini2, session } = await sameRepo(t, {
    mini1: { projects: [P1, P3], before: h => seedLog(h, P1, '原日志') },
    mini2: { before: h => { mkdirSync(dirname(logOf(h, P2)), { recursive: true }); writeFileSync(logOf(h, P2), ''); } }, // 0.4.0 开放时建的空 LOG.txt
  });
  await assertHeld(mini1, P1);
  const other = await mini1.call('wake', {}, session(mini1, '会话-另一检出', P3));
  assert.equal(other.project, P1);
  assert.equal(other.machine, undefined);
  assert.match(other.text, /原日志$/);
  const s2 = session(mini2, '会话-mini2', P2);
  assert.match((await mini2.call('wake', {}, s2)).text, /原日志$/);
  assert.equal((await mini2.call('note', { text: '不写进空副本' }, s2)).id, 1);
  assert.equal(readFileSync(logOf(mini2, P2), 'utf8'), '');
  assert.equal((await engineOf(mini2)).spec.held, undefined);
});

test('同名异源或没有可靠来源：不据名称、路径串仓，各用自己的；查不到来源时如实报错不读写', async t => {
  const { mini1, mini2, session } = await sameRepo(t, {
    // 同一目录的 origin 两台答复一致（真实宿主如此）；「查不出」才按台注入。
    mini1: { before: h => seedLog(h, P1, 'acme 的结论'), identities: { [P2]: OTHER_ORIGIN } },
    mini2: { projects: [P2, '项目-无来源'], identities: { [P2]: OTHER_ORIGIN, '项目-无来源': null } },
  });
  await assertHeld(mini1, P1);
  const same = session(mini2, '会话-异源', P2, 'company-knowledge');
  assert.equal((await mini2.call('wake', {}, same)).total, 0);
  assert.equal((await mini2.call('note', { text: '另一个源的结论' }, same)).id, 0);
  // 异源不串仓：判空各做一次 safe 探测（读与写），持有端按发起目录现查回答 not_holder，之后没有别的跨机调用。
  assert.equal(same.query.mock.callCount(), 2);
  assert.equal(same.call.mock.callCount(), 0);
  const bare = session(mini2, '会话-无来源', '项目-无来源', 'company-knowledge-2');
  assert.equal((await mini2.call('wake', {}, bare)).total, 0);
  assert.doesNotMatch((await mini1.call('wake', {}, session(mini1, '会话-mini1', P1))).text, /另一个源/);

  mini2.identities.set(P2, new Error('宿主忙'));
  const before = snapshot(mini2.root);
  for (const [op, input] of Object.entries(inputs).filter(([op]) => op !== 'where')) {
    await assert.rejects(mini2.call(op, input, same), { code: 'identity_unavailable', effects: 'none', message: /没有读写/ });
  }
  assert.deepEqual(snapshot(mini2.root), before);
});

test('持有端核对真实发起会话：别的仓的会话直接指到持有机、伪造 project 都读不到；显式共享仍只认 memory.shared', async t => {
  const { mini1, mini2, session } = await sameRepo(t, {
    mini1: { before: h => seedLog(h, P1, '只给同仓看'), identities: { '项目-别的仓': OTHER_ORIGIN } },
    mini2: { projects: [P2, '项目-别的仓'], identities: { '项目-别的仓': OTHER_ORIGIN } },
  });
  await assertHeld(mini1, P1);
  const stranger = session(mini2, '会话-别的仓', '项目-别的仓');
  const direct = { caller: { machine: '异机', parent: stranger.caller.parent } };
  const before = snapshot(mini1.root);
  for (const [op, input] of Object.entries(inputs).filter(([op]) => op !== 'where')) {
    await assert.rejects(mini1.call(op, input, direct), { code: 'not_holder', effects: 'none' });
  }
  await assert.rejects(mini1.call('wake', { project: P1 }, direct), { code: 'forbidden', effects: 'none' });
  await assert.rejects(mini2.call('wake', { project: P1 }, session(mini2, '会话-mini2', P2)), { code: 'invalid_argument' });
  // 会话自报的工作区查不到（如已删除）就不放行。
  await assert.rejects(mini1.call('wake', {}, { caller: { machine: '异机', parent: { kind: THREAD, id: '不存在的会话' } } }), { code: 'workspace_unavailable' });
  assert.deepEqual(snapshot(mini1.root), before);
  // 同仓的真实会话照常。
  assert.match((await mini1.call('wake', {}, { caller: { machine: '异机', parent: session(mini2, '会话-mini2', P2).caller.parent } })).text, /只给同仓看$/);
});

test('已知持有机失联：读写都报 holder_offline，不返回空、不在本机另建；写入结果未知时提示先核对', async t => {
  const { mini1, mini2, session, unreachable } = await sameRepo(t, { mini1: { before: h => seedLog(h, P1, '在 mini1 上') } });
  await assertHeld(mini1, P1);
  const s2 = session(mini2, '会话-mini2', P2);
  unreachable.add('mini1');
  for (const [op, input] of Object.entries(inputs).filter(([op]) => op !== 'where')) {
    await assert.rejects(mini2.call(op, input, s2), { code: 'holder_offline', effects: 'none', message: /mini1.*项目-mini1.*没有在本机另建/ });
  }
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
  s2.call.mock.mockImplementationOnce(async () => { throw Object.assign(new Error('中途断开'), { code: 'peer_offline', effects: 'unknown' }); });
  await assert.rejects(mini2.call('note', inputs.note, s2), { code: 'holder_offline', effects: 'unknown', message: /是否生效未知.*不要直接重记/ });
  unreachable.delete('mini1');
  assert.match((await mini2.call('wake', {}, s2)).text, /在 mini1 上$/);
});

test('两端已有各自的非空历史：默认读写停下并列出两份，原件不动；用 memory.retired 选定一份后两端都用它', { timeout: 15_000 }, async t => {
  const { mini1, mini2, session } = await sameRepo(t, {
    mini1: { before: h => seedLog(h, P1, 'mini1 自己的历史') },
    mini2: { before: h => seedLog(h, P2, 'mini2 自己的历史') },
  });
  await assertHeld(mini1, P1);
  await assertHeld(mini2, P2);
  const s1 = session(mini1, '会话-mini1', P1), s2 = session(mini2, '会话-mini2', P2);
  const before = [snapshot(mini1.state), snapshot(mini2.state)];
  for (const [h, s] of [[mini1, s1], [mini2, s2]]) {
    for (const [op, input] of Object.entries(inputs).filter(([op]) => op !== 'where')) {
      await assert.rejects(h.call(op, input, s), { code: 'repo_conflict', effects: 'none', message: /^(?=.*2 份非空记忆)(?=.*项目-mini1)(?=.*项目-mini2).*memory\.retired/ });
    }
  }
  assert.deepEqual([snapshot(mini1.state), snapshot(mini2.state)], before);

  await retire(mini2, P2);
  const woke = await mini2.call('wake', {}, s2);
  assert.equal(woke.machine, 'mini1');
  assert.match(woke.text, /mini1 自己的历史$/);
  assert.equal((await mini1.call('note', { text: '冲突解除后接着记' }, s1)).id, 1);
  assert.match(readFileSync(logOf(mini2, P2), 'utf8'), /mini2 自己的历史/); // 停用的那份原样留着

  // 停用的是唯一一份时不悄悄另起：如实说出停用状态。
  await publishSettings(mini2, {}, '恢复 P2 持有', holds(P2));
  await retire(mini1, P1);
  await retire(mini2, P2);
  await assert.rejects(mini2.call('note', inputs.note, s2), { code: 'retired', effects: 'none' });
});

// ---- 发现、归属与放行的行为回归：观察器注入（与宿主推送的事件同构）、手工镜像 ----
// reproject 直接调目录观察器，deliver 把指定的引擎快照送进另一台。
const watcherOfKind = (h, kind) => {
  const listener = h.observers.get(kind);
  assert.ok(listener, `${h.name} 没有 ${kind} 的活动观察器`);
  return listener;
};
const reproject = (h, id, spec) => watcherOfKind(h, PROJECT)({ type: 'MODIFIED', entry: { id, local: true, spec } });
const deliver = (h, entry, name) => watcherOfKind(h, ENGINE)({ type: 'MODIFIED', entry: { ...entry, id: `remote:${name}`, local: false } });

test('发现未完成不当作空仓：认不出的旧库只进 uncertain，判空实时问持有端、如实透传拿不准，不建副本，恢复后接上原日志', { timeout: 15_000 }, async t => {
  captureErrors(t, /^研究记忆：查不到项目 .*：宿主忙$/);
  const { mini1, mini2, session } = await sameRepo(t, {
    mini1: { identities: { [P1]: new Error('宿主忙') }, before: h => seedLog(h, P1, 'mini1 0.4.0 留下的旧结论') },
  });
  const record = await engineOf(mini1);
  assert.equal(record.spec.held, undefined); // 认不出归属就不冒充已确认的持有
  assert.equal(record.spec.uncertain, '["*"]');
  const s2 = session(mini2, '会话-mini2', P2, '另一个路径');
  // 判空实时问持有端：它本机有认不出的非空目录（未决项），先保全原件、如实报无法确认，不读写、不建副本。
  for (const [op, input] of Object.entries(inputs).filter(([op]) => op !== 'where')) {
    await assert.rejects(mini2.call(op, input, s2), { code: 'discovery_incomplete', effects: 'none', message: /查不清记忆归属/ });
  }
  assert.equal(existsSync(join(mini2.state, 'projects')), false); // 没把不确定当成空仓另建
  // 认出归属后（持有端的重扫定时器到点）：照常公布，别台下一次调用即接上，原日志原样。
  mini1.identities.set(P1, ORIGIN);
  await afterPublication(mini1, '重扫后公布 P1', holds(P1), () => mini1.retries.runOnly());
  const woke = await mini2.call('wake', {}, s2);
  assert.equal(woke.machine, 'mini1');
  assert.match(woke.text, /mini1 0\.4\.0 留下的旧结论/);
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
});

test('来源一时查不清时保留上次确认的归属：两端都如实报 identity_unavailable、原件保留，恢复即接上', { timeout: 15_000 }, async t => {
  const { mini1, mini2, session } = await sameRepo(t, { mini1: {
    projects: [P1, P3], identities: { [P3]: OTHER_ORIGIN },
    before: h => { seedLog(h, P1, '已确认归属的旧结论'); seedLog(h, P3, '另一个仓的结论'); },
  } });
  const s1 = session(mini1, '会话-mini1', P1), s2 = session(mini2, '会话-mini2', P2);
  assert.match((await mini1.call('wake', {}, s1)).text, /已确认归属的旧结论/);
  await assertHeld(mini1, P1);
  await assertHeld(mini1, P3, { origin: OTHER_ORIGIN });
  const original = heldRows(await engineOf(mini1)).find(row => row.project === P1);
  // 让同一轮扫描也改变另一个仓的公告；即使 P1 保持原样，本轮也会提交一条新记录。
  mini1.identities.set(P1, new Error('宿主忙'));
  const queried = mini1.coda.query.mock.callCount();
  const scanned = await afterPublication(mini1, '重扫后 P3 停用', holds(P3, { origin: OTHER_ORIGIN, state: 'off' }),
    () => reproject(mini1, P3, { name: '同一个显示名', disabledPlugins: ['memory'] }));
  assert.ok(mini1.coda.query.mock.calls.slice(queried).some(({ arguments: [ref, op] }) =>
    ref.kind === PROJECT && ref.id === P1 && op === 'repository-identity'));
  assert.deepEqual(heldRows(scanned).find(row => row.project === P1), original);
  assert.equal(scanned.spec.uncertain, undefined);
  const before = snapshot(mini1.state);
  // 本端与别台的默认调用都如实报状态，不读写、不另建。
  await assert.rejects(mini1.call('wake', {}, s1), { code: 'identity_unavailable', effects: 'none', message: /没有读写/ });
  await assert.rejects(mini2.call('note', inputs.note, s2), { code: 'identity_unavailable', effects: 'none', message: /没有读写/ });
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
  assert.deepEqual(snapshot(mini1.state), before);
  // 恢复即接上，无需任何人工处理。
  mini1.identities.set(P1, ORIGIN);
  assert.match((await mini2.call('wake', {}, s2)).text, /已确认归属的旧结论/);
  assert.match((await mini1.call('wake', {}, s1)).text, /已确认归属的旧结论/);
});

test('已注册目录原地换 origin：归属一经写下不改，重启前后本机与别台都报 repo_mismatch、原件保留，直接改回即恢复', { timeout: 15_000 }, async t => {
  const { mini1, mini2, session } = await sameRepo(t, { mini1: { projects: [P1, P3], before: h => seedLog(h, P1, 'origin A 时的旧结论') } });
  const s1 = session(mini1, '会话-mini1', P1), s2 = session(mini2, '会话-mini2', P2), s3 = session(mini1, '会话-另一检出', P3);
  assert.match((await mini1.call('wake', {}, s1)).text, /origin A 时的旧结论/); // 首次确认写下归属 A
  await assertHeld(mini1, P1);
  const before = snapshot(mini1.state);
  // 同一目录的 Git origin 从 A 改成 B：这份日志的归属仍是 A，A、B 谁也不能接着用；同机另一检出由持有端现查定夺。
  mini1.identities.set(P1, OTHER_ORIGIN);
  await afterPublication(mini1, 'P1 来源不符', holds(P1, { state: 'mismatch' }),
    () => reproject(mini1, P1, { name: '同一个显示名' }));
  for (const [h, s] of [[mini1, s1], [mini2, s2], [mini1, s3]]) {
    for (const [op, input] of Object.entries(inputs).filter(([op]) => op !== 'where')) {
      await assert.rejects(h.call(op, input, s), { code: 'repo_mismatch', effects: 'none', message: /origin 已经不同/ });
    }
  }
  assert.deepEqual(snapshot(mini1.state), before); // 两个来源都没写进去
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
  // 插件重启：REPO 里的归属不丢，B 的会话照旧接不上。
  await deactivate();
  await mini2.start(mini2.retries);
  await afterPublication(mini1, '重启后重新公布 P1 来源不符', holds(P1, { state: 'mismatch' }),
    () => mini1.start(mini1.retries));
  await assert.rejects(mini1.call('wake', {}, session(mini1, '会话-重启', P1)), { code: 'repo_mismatch' });
  await assert.rejects(mini2.call('wake', {}, session(mini2, '会话-重启', P2)), { code: 'repo_mismatch' });
  // 改回 origin A 即恢复：不发项目更新、不去持有端开会话，直接普通调用（别台按旧公布转发，持有端现查放行）。
  mini1.identities.set(P1, ORIGIN);
  const recovered = session(mini2, '会话-恢复', P2);
  assert.equal((await mini2.call('note', { text: '改回后接着记' }, recovered)).id, 1);
  assert.match((await mini2.call('wake', {}, recovered)).text, /origin A 时的旧结论\n#1 .* 改回后接着记$/);
  assert.equal((await mini1.call('recall', { pattern: '改回后' }, s3)).shown, 1); // 同机另一检出同样恢复
  assert.match((await mini1.call('wake', {}, s1)).text, /改回后接着记$/);
});

test('持有端交出前现查生效范围：宿主已停用而通知未达时旧记录不能读写，发现层照常标 off，恢复后不用任何通知直接继续', { timeout: 15_000 }, async t => {
  const { mini1, mini2, session } = await sameRepo(t, { mini1: { projects: [P1, P3], before: h => seedLog(h, P1, '还没停用时的结论') } });
  const s2 = session(mini2, '会话-mini2', P2), other = session(mini1, '会话-另一检出', P3);
  await assertHeld(mini1, P1);
  // 宿主里已把该目录停用本插件，但通知还没送达（观察缓存与公布都还是旧的）：交出前现查，先拒。
  mini1.host.amend(PROJECT, P1, spec => { spec.disabledPlugins = ['memory']; });
  await assert.rejects(mini2.call('wake', {}, s2), { code: 'holder_disabled', effects: 'none', message: /项目-mini1.*没有生效/ });
  await assert.rejects(mini2.call('note', inputs.note, s2), { code: 'holder_disabled' });
  // 同机另一检出交出前同样现查。
  await assert.rejects(mini1.call('recall', { pattern: '.' }, other), { code: 'holder_disabled' });
  // 0.4 显式开放仍按其独立授权：同一条日志照常按项目 ID 读写。
  await mini1.host.setSettings(sharedRows([P1, 'company-knowledge']));
  await mini1.host.settled();
  assert.match((await mini1.call('wake', { project: P1 }, remote)).text, /还没停用时的结论/);
  // 宿主改回（通知仍未送达）：普通调用直接继续，不要求先到持有机开会话。
  mini1.host.amend(PROJECT, P1, spec => { delete spec.disabledPlugins; });
  assert.match((await mini2.call('wake', {}, s2)).text, /还没停用时的结论/);
  // 插件声明了生效 Tag（research）而目录不带：同样现查拒绝；目录带上即恢复。
  mini1.host.amend(PLUGIN, 'memory', (spec, one) => { one.status.tags = ['research']; });
  await assert.rejects(mini2.call('wake', {}, s2), { code: 'holder_disabled', message: /插件 Tag/ });
  mini1.host.amend(PROJECT, P1, spec => { spec.tags = ['research']; });
  assert.match((await mini2.call('wake', {}, s2)).text, /还没停用时的结论/);
  // 通知这时才送达（观察事件只供发现）：持有端把它带状态公布，别台选路时同样得到 holder_disabled。
  const told = mini1.host.amend(PROJECT, P1, spec => { spec.disabledPlugins = ['memory']; });
  await afterPublication(mini1, 'P1 停用', holds(P1, { state: 'off' }),
    () => watcherOfKind(mini1, PROJECT)({ type: 'MODIFIED', entry: told }));
  await assert.rejects(mini2.call('wake', {}, s2), { code: 'holder_disabled' });
  const back = mini1.host.amend(PROJECT, P1, spec => { delete spec.disabledPlugins; });
  await afterPublication(mini1, 'P1 恢复持有', holds(P1),
    () => watcherOfKind(mini1, PROJECT)({ type: 'MODIFIED', entry: back }));
  assert.match((await mini2.call('wake', {}, s2)).text, /还没停用时的结论/);
});

test('持有方停用后，旧公布记录不算授权：转发到持有端现查报 not_holder，撤销停用后照常继续', { timeout: 15_000 }, async t => {
  const { mini1, mini2, session, pauseMirrors } = await sameRepo(t, { mini1: { before: h => seedLog(h, P1, '停用前的结论') } });
  const s2 = session(mini2, '会话-mini2', P2);
  await assertHeld(mini1, P1);
  pauseMirrors(); // 断开镜像：mini2 留着过期的公布
  // 持有方把这份停用（memory.retired）：别台按旧记录转发，持有端已不公布，报 not_holder。
  await retire(mini1, P1);
  for (const [op, input] of Object.entries(inputs).filter(([op]) => op !== 'where')) {
    await assert.rejects(mini2.call(op, input, s2), { code: 'not_holder', effects: 'none', message: /已没有这个研究仓可用/ });
  }
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
  // 撤销停用后照常：旧记录还是指向它，持有端现查放行。
  await publishSettings(mini1, {}, '恢复 P1 持有', holds(P1));
  assert.match((await mini2.call('wake', {}, s2)).text, /停用前的结论/);
});

test('0.4 显式开放的本机项目在本机 wake 时仍补准备：记忆在别台也转发，wake 带本机目录的 localProject；远程按项目 ID 直写本机这份', { timeout: 15_000 }, async t => {
  const { mini1, mini2, session } = await sameRepo(t, {
    mini1: { before: h => seedLog(h, P1, 'mini1 上的同仓历史') },
    mini2: { settings: sharedRows([P2, 'company-knowledge']) },
  });
  await assertHeld(mini1, P1);
  const s2 = session(mini2, '会话-p2', P2, 'p2');
  // mini2 本机 wake：先给显式开放的 P2 补准备（建空 LOG 标记），再按同仓选路转发到 mini1。
  const woke = await mini2.call('wake', {}, s2);
  assert.equal(woke.machine, 'mini1');
  assert.equal(woke.project, P1);
  assert.equal(woke.localProject, P2); // 填 memory.shared 的是本机目录的项目 ID，不是别台日志的 ID
  assert.match(woke.text, /mini1 上的同仓历史/);
  assert.equal(readFileSync(logOf(mini2, P2), 'utf8'), ''); // 准备标记已建，还是空的
  // 别台按项目 ID 显式读写 mini2 开放的这一份：落在 mini2 本机的 P2 上，不碰 mini1 的那份。
  assert.equal((await mini2.call('note', { text: '远程直写本机开放仓 [docs/x.md]', project: P2 }, remote)).id, 0);
  assert.equal(readFileSync(logOf(mini2, P2)).length, 600);
  assert.equal((await mini2.call('recall', { pattern: '直写', project: P2 }, remote)).matches, 1);
  // 现在这个仓有两份非空：默认读写停下报告冲突，各份原样保留；选定 mini1 那份后默认照旧，显式调用不受影响。
  await assert.rejects(mini2.call('wake', {}, s2), { code: 'repo_conflict', message: /2 份非空记忆/ });
  await publishSettings(mini2, { ...sharedRows([P2, 'company-knowledge']), 'memory.retired': [{ project: P2 }] },
    '撤下 P2 的持有公告', entry => entry.spec.held === undefined);
  assert.match((await mini2.call('wake', {}, s2)).text, /mini1 上的同仓历史/);
  assert.equal((await mini2.call('note', { text: '选定后仍可显式写', project: P2 }, remote)).id, 1);
  assert.match(readFileSync(logOf(mini2, P2), 'utf8'), /远程直写本机开放仓/); // 停用的那份原样留着
});

test('显式开放的目录里有旧仓内记忆时，本机 wake 补准备即导入；导入出来第二份非空报 repo_conflict，各份原样保留', { timeout: 15_000 }, async t => {
  const { mini1, mini2, session } = await sameRepo(t, {
    mini1: { before: h => seedLog(h, P1, 'mini1 上的同仓历史') },
    mini2: { settings: sharedRows([P2, 'company-knowledge']) },
  });
  await assertHeld(mini1, P1);
  const s2 = session(mini2, '会话-p2', P2, 'p2');
  seedLegacy({ repo: join(mini2.root, 'p2') }, '.memory', 'mini2 检出里的 0.2.x 旧记忆');
  const legacy = snapshot(join(mini2.root, 'p2')), before = snapshot(mini1.state);
  await assert.rejects(mini2.call('wake', {}, s2), { code: 'repo_conflict', effects: 'none', message: /2 份非空记忆/ });
  // 导入照常完成、两份都完好：原件在 mini1，导入出的副本在 mini2 的项目状态里。
  assert.match(readFileSync(logOf(mini2, P2), 'utf8'), /0\.2\.x 旧记忆/);
  assert.deepEqual(snapshot(join(mini2.root, 'p2')), legacy);
  assert.deepEqual(snapshot(mini1.state), before);
  // 用 memory.retired 选定 mini1 那份后默认照旧；导入的副本留在原处。
  await retire(mini2, P2);
  assert.match((await mini2.call('wake', {}, s2)).text, /mini1 上的同仓历史/);
  assert.match(readFileSync(logOf(mini2, P2), 'utf8'), /0\.2\.x 旧记忆/);
});

test('显式开放的空仓由别台首写后随即公布：另一台不带 target/project 的默认 wake 读到同一份', async t => {
  const { mini1, mini2, session } = await sameRepo(t, { mini1: { settings: sharedRows([P1, 'company-knowledge']) } });
  const s1 = session(mini1, '会话-ck', P1, 'ck'), s2 = session(mini2, '会话-mini2', P2);
  // 持有端本机先确认身份：显式开放补准备，建空 LOG 标记；空日志不算历史、不公布。
  assert.equal((await mini1.call('wake', {}, s1)).total, 0);
  assert.equal(readFileSync(logOf(mini1, P1), 'utf8'), '');
  assert.equal((await engineOf(mini1)).spec.held, undefined);
  // 别台按项目 ID 写的第一条：写完即公布。
  assert.equal((await mini1.call('note', { text: '别台按项目 ID 写的第一条 [docs/first.md]', project: P1 }, remote)).id, 0);
  await assertHeld(mini1, P1);
  const woke = await mini2.call('wake', {}, s2);
  assert.equal(woke.machine, 'mini1');
  assert.match(woke.text, /别台按项目 ID 写的第一条/);
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
});

test('后台开放导入也随即公布：保存设置当下用记得的会话导入旧仓内记忆，别台默认 wake 读到导入后的同一份', { timeout: 15_000 }, async t => {
  const { mini1, mini2, session } = await sameRepo(t);
  const clean = session(mini1, '会话-clean', P1, 'clean');
  assert.equal((await mini1.call('wake', {}, clean)).total, 0); // 干净检出上确认身份、登记会话：什么都不建
  assert.equal(existsSync(join(mini1.state, 'projects')), false);
  // 会话换到带 0.2.x 旧记忆的检出后再开放：开放当下就在后台导入并公布，不用等任何调用。
  mini1.workspaces.set('会话-clean', ready(join(mini1.root, 'legacy'), P1));
  seedLegacy({ repo: join(mini1.root, 'legacy') }, '.memory', '仓里的 0.2.x 旧结论');
  await publishSettings(mini1, sharedRows([P1, 'company-knowledge']), '后台导入 P1 后公布', holds(P1));
  assert.match(readFileSync(logOf(mini1, P1), 'utf8'), /0\.2\.x 旧结论/);
  assert.equal(existsSync(join(mini1.state, memoryRel(P1), 'REPO')), true); // 准备查持有机自己的登记来源，归属随导入一起发布
  assert.match((await mini2.call('wake', {}, session(mini2, '会话-mini2', P2))).text, /仓里的 0\.2\.x 旧结论/);
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
});

test('note 落盘后组装压缩提示失败（条目已记下、报 summary_corrupt）也随即公布：别台默认 recall 读到含这条的日志', async t => {
  const { mini1, mini2, session } = await sameRepo(t);
  const s1 = session(mini1, '会话-mini1', P1), s2 = session(mini2, '会话-mini2', P2);
  assert.equal((await engineOf(mini1)).spec.held, undefined);
  const replace = mini1.coda.replace;
  // 第一次本机调用先选路，再登记工具见过的项目，最后写入。选路已给出空仓，
  // 在登记时模拟旧日志和坏残尾刚出现，避免选路先替下面那次失败的写入发布 held。
  const seed = t.mock.method(mini1.coda, 'replace', async (kind, items) => {
    if (kind === ENGINE && items[0].spec.projects === 1 && !existsSync(logOf(mini1, P1))) {
      assert.equal(items[0].spec.held, undefined);
      seedLog(mini1, P1, '第一条', '第二条');
      const layer = join(mini1.state, memoryRel(P1), 'TREE/2');
      mkdirSync(dirname(layer));
      writeFileSync(layer, Buffer.concat([encodeTree('前两条的摘要'), Buffer.from('坏的残尾\n')]));
    }
    return replace(kind, items);
  });
  try {
    await assert.rejects(mini1.call('note', { text: '第三条' }, s1),
      { code: 'summary_corrupt', message: /已记为 #2，不要重记/ });
  } finally { seed.mock.restore(); }
  assert.equal(readFileSync(logOf(mini1, P1)).length, 1800); // #0、#1、#2 都在
  await assertHeld(mini1, P1);
  const found = await mini2.call('recall', { pattern: '第三条' }, s2);
  assert.equal(found.shown, 1);
  assert.match(found.text, /^#2 .* 第三条/);
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
});

test('两端都空的全新仓依次首写：A 的 note 返回即已提交、归属并公布，B 的判空现查别台记录，两条落在同一份上', async t => {
  const { mini1, mini2, session, pauseMirrors } = await sameRepo(t);
  pauseMirrors(); // 断开镜像：模拟宿主推送滞后，判空只能靠现查
  const s1 = session(mini1, '会话-a', P1), s2 = session(mini2, '会话-b', P2);
  assert.equal((await mini1.call('wake', {}, s1)).total, 0); // 两端在线、工具就绪，判空都不建
  assert.equal((await mini2.call('wake', {}, s2)).total, 0);
  // 依次 await，中间不轮询 held、不注入记录更新、不等待传播。
  assert.equal((await mini1.call('note', { text: 'A 的第一条 [docs/a.md]' }, s1)).id, 0);
  assert.equal((await mini2.call('note', { text: 'B 接着记 [docs/b.md]' }, s2)).id, 1);
  assert.equal(existsSync(logOf(mini2, P2)), false); // B 没另建第二份历史
  assert.equal(readFileSync(join(mini1.state, memoryRel(P1), 'REPO'), 'utf8').trim(), JSON.parse((await engineOf(mini1)).spec.held)[0].repo); // 归属已随首写持久化
  // 两端回读同一份。
  const woke = await mini1.call('wake', {}, s1);
  assert.match(woke.text, /#0 .* A 的第一条 \[docs\/a\.md\]\n#1 .* B 接着记 \[docs\/b\.md\]$/);
  assert.equal((await mini2.call('recall', { pattern: '接着记' }, s2)).shown, 1);
});

test('首写后公布失败不推翻写入事实：note 照常返回编号、归属已落盘，发布按退避重试，别台随后接上同一份', { timeout: 15_000 }, async t => {
  captureErrors(t, /^研究记忆：登记记录失败：宿主忙$/);
  const { mini1, mini2, session } = await sameRepo(t);
  const s1 = session(mini1, '会话-a', P1), s2 = session(mini2, '会话-b', P2);
  const failed = Promise.withResolvers();
  const submit = mini1.coda.replace;
  const publish = t.mock.method(mini1.coda, 'replace', async (kind, items) => {
    if (kind === ENGINE && holds(P1)(items[0])) {
      failed.resolve();
      throw new Error('宿主忙');
    }
    return submit(kind, items);
  });
  assert.equal((await mini1.call('note', { text: 'A 的第一条' }, s1)).id, 0); // 写入事实保留，不因公布失败让人重记
  assert.equal(readFileSync(logOf(mini1, P1)).length, 600);
  assert.equal(readFileSync(join(mini1.state, memoryRel(P1), 'REPO'), 'utf8').length, 33); // 归属完整落盘
  // 失败的发布按退避重试；重试到点后别台判空即接上。
  await failed.promise;
  publish.mock.restore();
  assert.equal((await engineOf(mini1)).spec.held, undefined);
  await afterPublication(mini1, '重试后公布首写', holds(P1), () => mini1.retries.runOnly());
  assert.equal((await mini2.call('note', { text: 'B 接着记' }, s2)).id, 1);
  assert.equal(existsSync(logOf(mini2, P2)), false);
});

test('命中一份但另有归属不明的非空历史：两端都报无法确认、不追加；查明为同仓后报冲突，选定一份后继续，别仓的历史不阻塞本仓', { timeout: 15_000 }, async t => {
  captureErrors(t, /^研究记忆：查不到项目 .*：宿主忙$/);
  const P2B = '项目-mini2-别仓';
  const { mini1, mini2, session } = await sameRepo(t, {
    mini1: { before: h => seedLog(h, P1, 'mini1 的旧历史') },
    mini2: {
      projects: [P2, P2B],
      before: h => { seedLog(h, P2, 'mini2 说不清归属的旧历史'); seedLog(h, P2B, 'mini2 别仓的旧历史'); },
      identities: { [P2]: new Error('宿主忙'), [P2B]: OTHER_ORIGIN },
    },
  });
  await assertHeld(mini1, P1);
  const s1 = session(mini1, '会话-mini1', P1), s2 = session(mini2, '会话-mini2', P2);
  // mini2 的旧库认不出属于哪个仓（另一份已确认属于别仓）：mini1 命中自己那份也先报无法确认（别台另有没认出的非空历史），
  // mini2 自己则如实报查不到来源；谁也不追加、不建副本。
  for (const [op, input] of Object.entries(inputs).filter(([op]) => op !== 'where')) {
    await assert.rejects(mini1.call(op, input, s1), { code: 'discovery_incomplete', effects: 'none', message: /mini2.*查不清记忆归属/ });
    await assert.rejects(mini2.call(op, input, s2), { code: 'identity_unavailable', effects: 'none', message: /没有读写/ });
  }
  assert.equal(readFileSync(logOf(mini1, P1)).length, 600);
  assert.equal(readFileSync(logOf(mini2, P2)).length, 600);
  // 认出属于同仓后：查明方的下一次调用先重扫并公布，两端随后都如实报冲突、各份保全。
  mini2.identities.set(P2, ORIGIN);
  await assert.rejects(mini2.call('wake', {}, s2), { code: 'repo_conflict', effects: 'none', message: /2 份非空记忆/ });
  await assert.rejects(mini1.call('wake', {}, s1), { code: 'repo_conflict', effects: 'none', message: /2 份非空记忆/ });
  assert.equal(readFileSync(logOf(mini1, P1)).length, 600);
  assert.equal(readFileSync(logOf(mini2, P2)).length, 600);
  // 选定 mini1 那份（memory.retired 停用 mini2 的）后两端继续用同一份；别仓（P2B）的历史已确认归属，不阻塞本仓。
  await retire(mini2, P2, holds(P2B, { origin: OTHER_ORIGIN }));
  assert.equal((await mini1.call('note', { text: '选定后 mini1 接着记' }, s1)).id, 1);
  assert.match((await mini2.call('wake', {}, s2)).text, /选定后 mini1 接着记$/);
  assert.equal(readFileSync(logOf(mini2, P2)).length, 600); // 各份原样保留
});




test('持有端不被旧 held 快照单独拒绝：快照没有时现查本机登记项目（纯读、内存比较），0.4 旧库首用即接上', async t => {
  captureErrors(t, /^研究记忆：查不到项目 .*：宿主忙$/);
  const { mini1, mini2, session } = await sameRepo(t, {
    mini1: { identities: { [P1]: new Error('宿主忙') }, before: h => seedLog(h, P1, 'A 上的 0.4 旧库') },
  });
  // 启动时来源查不出：这份旧库只进了 uncertain，held 快照没有它；旧 doubt 只提示需要现查。
  const initial = await engineOf(mini1);
  assert.equal(initial.spec.held, undefined);
  assert.equal(initial.spec.uncertain, '["*"]');
  // 来源恢复后不重扫、不注入项目更新、不等待 held 重发：判空实时问持有端，现查当场认出，当次就继续。
  mini1.identities.set(P1, ORIGIN);
  const s2 = session(mini2, '会话-b', P2);
  const written = await mini2.call('note', { text: 'B 接在旧库后 [docs/b.md]' }, s2);
  assert.equal(written.id, 1); // 接在 A 的旧库 #0 之后，没有另建副本
  assert.equal(existsSync(logOf(mini2, P2)), false);
  assert.match((await mini2.call('wake', {}, s2)).text, /#0 .* A 上的 0\.4 旧库\n#1 .* B 接在旧库后/);
  assert.match(readFileSync(logOf(mini1, P1), 'utf8'), /B 接在旧库后/); // 写落在 A 的原日志上
});

test('引擎记录未达的冷启动窗口（写实）：插件拿不到可判的宿主信号，普通判空本地首写；记录到达后如实报冲突、选定即接回原件', { timeout: 15_000 }, async t => {
  const { mini1, mini2, session } = await sameRepo(t, { mini1: { mirror: false, before: h => seedLog(h, P1, 'mini1 的原件') } });
  await assertHeld(mini1, P1);
  // 冷启动窗口：watch 已建、peers 暂空（mini1 的机器与引擎记录都还没跟随到 mini2）。目录跟随的进度对插件 API
  // 不可见，插件无从区分「还没有别的引擎」与「引擎记录未达」，普通会话保持免配置、本地首写。
  const s2 = session(mini2, '会话-b', P2);
  assert.deepEqual(await mini2.call('where', {}, s2), { project: P2 });
  assert.equal((await mini2.call('note', { text: '冷启动窗口的本地首写 [docs/b.md]' }, s2)).id, 0);
  // 记录跟随到达后：空间里确有两份，普通读写如实停下报告，选定 mini1 的原件后接回同一份。
  deliver(mini2, await engineOf(mini1), 'mini1');
  await assert.rejects(mini2.call('wake', {}, s2), { code: 'repo_conflict', message: /2 份非空记忆/ });
  await retire(mini2, P2);
  const woke = await mini2.call('wake', {}, s2);
  assert.equal(woke.machine, 'mini1');
  assert.match(woke.text, /mini1 的原件/);
  assert.equal((await mini2.call('note', { text: '接回原件后记' }, s2)).id, 1);
  assert.match(readFileSync(logOf(mini2, P2), 'utf8'), /冷启动窗口的本地首写/); // 本地那份原样保留
});

test('引擎互知后 mini1 首写、持仓公告未达 mini2 即离线：探测连不上不当作没有，恢复后接上同一份', async t => {
  const { mini1, mini2, session, unreachable, pauseMirrors } = await sameRepo(t);
  pauseMirrors(); // 公告未达：mini2 的副本还停在启动时
  const s1 = session(mini1, '会话-a', P1), s2 = session(mini2, '会话-b', P2);
  assert.equal((await mini1.call('note', { text: 'A 的第一条 [docs/a.md]' }, s1)).id, 0);
  unreachable.add('mini1'); // 首写后 mini1 离线
  for (const [op, input] of Object.entries(inputs).filter(([op]) => op !== 'where')) {
    await assert.rejects(mini2.call(op, input, s2), { code: 'discovery_incomplete', effects: 'none', message: /mini1 现在连不上/ });
  }
  assert.equal(existsSync(join(mini2.state, 'projects')), false); // 没把连不上当作没有、另建副本
  unreachable.delete('mini1');
  assert.equal((await mini2.call('note', { text: 'B 接着记 [docs/b.md]' }, s2)).id, 1);
  assert.match((await mini1.call('wake', {}, s1)).text, /#0 .* A 的第一条 \[docs\/a\.md\]\n#1 .* B 接着记 \[docs\/b\.md\]$/);
});

test('持有端有调用端不知道的未识别同仓疑点：远程 note 不能追加；查明为同仓后报冲突，选定一份后继续', { timeout: 15_000 }, async t => {
  const { mini1, mini2, session, pauseMirrors } = await sameRepo(t, {
    mini1: { projects: [P1, P3], before: h => { seedLog(h, P1, '已识别的一份'); seedLog(h, P3, '没识别的一份'); }, identities: { [P3]: new Error('宿主忙') } },
  });
  await assertHeld(mini1, P1);
  // 调用端只见已识别的一份：手工注入剥掉 uncertain 的副本（未识别目录的疑点只在持有端）。
  watcherOfKind(mini2, ENGINE)({ type: 'DELETED', entry: { id: 'remote:mini1', local: false } });
  const [known] = JSON.parse((await engineOf(mini1)).spec.held);
  deliver(mini2, { ...(await engineOf(mini1)), spec: { name: 'mini1', status: '就绪', projects: 0, held: JSON.stringify([known]) } }, 'mini1');
  pauseMirrors();
  const s2 = session(mini2, '会话-b', P2);
  // 调用端只看见已识别的一份，但持有端交出前用同一份本地判定发现还有疑点：保全原件、如实报无法确认。
  await assert.rejects(mini2.call('note', { text: '远程追加' }, s2), { code: 'discovery_incomplete', effects: 'none', message: /本机有目录还查不清记忆归属/ });
  assert.equal(readFileSync(logOf(mini1, P1)).length, 600);
  assert.equal(readFileSync(logOf(mini1, P3)).length, 600);
  // 查明为同仓后如实报冲突：不注入项目更新，持有端现查当场发现两份；选定一份后继续，另一份原样保留。
  mini1.identities.set(P3, ORIGIN);
  await assert.rejects(mini2.call('wake', {}, s2), { code: 'repo_conflict', effects: 'none', message: /2 份非空记忆/ });
  await retire(mini1, P3, entry => heldRows(entry).length === 1 && holds(P1)(entry));
  assert.match((await mini2.call('wake', {}, s2)).text, /已识别的一份/);
  assert.equal((await mini2.call('note', { text: '选定后接着记' }, s2)).id, 1);
  assert.equal(readFileSync(logOf(mini1, P3)).length, 600); // 停用的那份原样保留
});

test('持仓目录停用而公告未达时从另一台首次调用：探测如实报 holder_disabled、不另建，恢复后接回原历史', async t => {
  const { mini1, mini2, session, pauseMirrors } = await sameRepo(t, { mini1: { before: h => seedLog(h, P1, '停用前的结论') } });
  await assertHeld(mini1, P1);
  pauseMirrors();
  // mini2 只知道 mini1 的引擎在线，还没见过持仓公告（副本里没有 held 行）。
  watcherOfKind(mini2, ENGINE)({ type: 'DELETED', entry: { id: 'remote:mini1', local: false } });
  const bare = { ...(await engineOf(mini1)), spec: { name: 'mini1', status: '就绪', projects: 0 } };
  deliver(mini2, bare, 'mini1');
  // 宿主已把该目录停用本插件，通知与公告都没传到 mini2：探测先识别再判生效，如实报不可用，不读正文、不另建。
  mini1.host.amend(PROJECT, P1, spec => { spec.disabledPlugins = ['memory']; });
  const s2 = session(mini2, '会话-b', P2);
  for (const [op, input] of Object.entries(inputs).filter(([op]) => op !== 'where')) {
    await assert.rejects(mini2.call(op, input, s2), { code: 'holder_disabled', effects: 'none', message: /没有生效/ });
  }
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
  // 宿主恢复（通知仍未送达）：直接调用即接回原历史。
  mini1.host.amend(PROJECT, P1, spec => { delete spec.disabledPlugins; });
  assert.match((await mini2.call('wake', {}, s2)).text, /停用前的结论/);
  assert.equal((await mini2.call('note', { text: '恢复后接着记 [docs/x.md]' }, s2)).id, 1);
});

test('宿主正常说「没有可识别来源」的旧库：不算身份错误，本机原项目照用，也不挡别的仓', async t => {
  const { mini1, mini2, session } = await sameRepo(t, {
    mini1: { projects: [P1, P3], before: h => { seedLog(h, P1, '有来源的一份'); seedLog(h, P3, '没有来源的旧库'); }, identities: { [P3]: null } },
  });
  await assertHeld(mini1, P1);
  const s2 = session(mini2, '会话-b', P2);
  // 没有来源的旧库不公布也不进不确定列表：别的仓的判空、读写照常。
  assert.match((await mini2.call('wake', {}, s2)).text, /有来源的一份/);
  assert.equal((await mini2.call('note', { text: '别的仓不被挡 [docs/x.md]' }, s2)).id, 1);
  // 它仍能在本机原项目使用。
  const s3 = session(mini1, '会话-p3', P3);
  assert.match((await mini1.call('wake', {}, s3)).text, /没有来源的旧库/);
  assert.equal((await mini1.call('note', { text: '本机原项目接着记' }, s3)).id, 1);
  // 已有 REPO 而现来源消失：仍按归属不符处理，不把 A 的条目交给别的来源。
  mini1.identities.set(P1, null);
  await assert.rejects(mini1.call('wake', {}, session(mini1, '会话-p1', P1)), { code: 'repo_mismatch', effects: 'none' });
  await assert.rejects(mini2.call('wake', {}, s2), { code: 'repo_mismatch', effects: 'none' });
});

test('#10 对照：空间里别的机器在但都不装本插件（引擎镜像为空即真没有），新仓普通首写成功并可回读', async t => {
  const mini1 = fixture(t);
  await mini1.start();
  mini1.identities.set('项目-唯一', ORIGIN);
  const parent = { kind: THREAD, id: '会话-a' };
  mkdirSync(join(mini1.root, 'a'), { recursive: true });
  mini1.workspaces.set(parent.id, ready(join(mini1.root, 'a'), '项目-唯一'));
  const s1 = { caller: { ...caller, parent } };
  // 宿主的机器列表里有别的机器（在线、已同步，只是没装 memory）：引擎记录没有就是没有，远端机器数不单独作结论。
  assert.equal((await mini1.call('wake', {}, s1)).total, 0);
  assert.equal((await mini1.call('note', { text: '唯一一份的首写 [docs/a.md]' }, s1)).id, 0);
  assert.match((await mini1.call('recall', { pattern: '首写' }, s1)).text, /唯一一份的首写/);
});

test('#11 导入有效但零条的旧 LOG 不锁来源：换 origin 后新仓普通首写成功并可读回', async t => {
  const X = '项目-换源';
  const mini1 = fixture(t, { 'memory.shared': [{ project: X, name: 'x-notes' }] });
  await mini1.start();
  mini1.identities.set(X, ORIGIN);
  // 目录里有一份 0.4 的空 LOG（开放时建的空标记）：显式开放的本机 wake 会把它导入（prepare）。
  const dir = join(mini1.root, 'x');
  mkdirSync(join(dir, '.memory'), { recursive: true });
  writeFileSync(join(dir, '.memory/LOG.txt'), '');
  const parent = { kind: THREAD, id: '会话-x' };
  mini1.workspaces.set(parent.id, ready(dir, X));
  const sx = { caller: { ...caller, parent } };
  await mini1.call('wake', {}, sx);
  assert.equal(readFileSync(join(mini1.state, memoryRel(X), 'LOG.txt')).length, 0); // 导入了零条旧库
  assert.equal(existsSync(join(mini1.state, memoryRel(X), 'REPO')), false); // 空旧库不锁来源（对照：非空旧库随导入发布归属）
  // 目录换 origin 为 B：空库没有锁定来源，新仓的普通首写照常成功并可读回。
  mini1.identities.set(X, OTHER_ORIGIN);
  assert.equal((await mini1.call('note', { text: '新仓的首写 [docs/b.md]' }, sx)).id, 0);
  assert.match((await mini1.call('recall', { pattern: '新仓的首写' }, sx)).text, /新仓的首写/);
  assert.equal(readFileSync(join(mini1.state, memoryRel(X), 'REPO'), 'utf8').trim(), createHash('sha256').update(OTHER_ORIGIN).digest('hex').slice(0, 32)); // 新归属生效
});
