import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { encodeLog } from '../../../plugins/memory/lib/optmem.mjs';
import { memoryRel } from '../../../plugins/memory/lib/queue.mjs';
import { activate, deactivate } from '../../../plugins/memory/main.mjs';
import manifest from '../../../plugins/memory/package.json' with { type: 'json' };
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { recordId } from '../records.mjs';
import { snapshot, temporary } from './helpers.mjs';

const ENGINE = 'memory/engine@1', MACHINE = 'coda/machine@1', THREAD = 'coda/thread@1', PROJECT = 'coda/project@1';
const engine = { kind: ENGINE, id: recordId('memory', ENGINE, 'local') };
const caller = { machine: '本机', parent: { kind: THREAD, id: '会话' } };
const ready = (path, id = '项目') => ({ path, project: { id }, state: 'ready' });
const expectedRecord = (name, projects) => [{ key: 'local', spec: { name, status: '就绪', projects }, status: { ready: true } }];
const inputs = { wake: {}, note: { text: '一条记忆' }, nap: { block: '0-1', summary: '两条摘要' },
  recall: { pattern: '记忆' }, zoom: { block: '0-1' }, forget: { block: '0-1' } };
// 记忆目录设置现在只指向旧版仓内记忆，项目第一次调用时导入：在目录里放一条旧记忆，清掉项目级记忆后再 wake，读到哪条就是哪个目录生效。
const seedLegacy = (h, dir, text) => {
  mkdirSync(join(h.repo, dir), { recursive: true });
  writeFileSync(join(h.repo, dir, 'LOG.txt'), encodeLog(0, '2026-11-29', text));
};
const wakeAfterReset = async h => {
  rmSync(join(h.state, 'projects'), { recursive: true, force: true });
  return (await h.call('wake')).text;
};
const instructions = fileURLToPath(new URL('../../../plugins/memory/scripts/instructions.mjs', import.meta.url));

// 复用仓库的假宿主校验清单中的记录、输入与结果。只补本插件所用的调用方上下文及工作区查询。
// `projects`：这台已登记的目录（coda/project@1 的本机记录），后台按它们公布非空日志。
function fixture(t, settings = {}, { projects = [] } = {}) {
  const root = temporary(t), repo = join(root, '仓库'), state = join(root, 'state');
  mkdirSync(repo);
  const host = createMockCoda({
    plugin: { id: 'memory', state, protocols: manifest.contributes.protocols }, settings,
    records: [
      { kind: MACHINE, owner: TEST_OWNER, id: caller.machine, spec: { name: '测试机' } },
      { kind: MACHINE, owner: 'other', id: '异机', spec: { name: '另一台机器' } },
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
    for (const tell of published) tell(entries);
    return entries;
  });
  t.mock.method(coda, 'watch');
  t.mock.method(coda.settings, 'onChange');
  t.after(async () => { await deactivate(); host.close(); assert.equal(coda.on.mock.callCount(), 0); });
  return {
    coda, host, repo, root, state, workspaces, identities, published,
    start: options => activate(coda, options),
    call: (op, input = {}, ctx = { caller }) => contexts.run(ctx, () => host.call(engine, op, input)),
    change: raw => coda.settings.onChange.mock.calls[0].arguments[0](raw),
    renameMachine: name => coda.watch.mock.calls[0].arguments[1]({
      type: 'MODIFIED', entry: { id: caller.machine, local: true, spec: { name } },
    }),
  };
}

test('发布一条就绪的本机记录，登记清单中的六个处理函数', async t => {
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
  execFileSync('git', ['init', '-q', '-b', 'main', h.repo]);
  execFileSync('git', ['-C', h.repo, 'worktree', 'add', '--orphan', '-q', '-b', 'research', worktree]);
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
  const h = fixture(t), timers = [], errors = t.mock.method(console, 'error', () => {});
  const schedule = (fire, ms) => { const timer = { fire, ms }; timers.push(timer); return timer; };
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
  assert.equal(errors.mock.callCount(), 8);
  assert.deepEqual(replace.calls.at(-1).arguments[1], expectedRecord('更新名', 1));
  assert.equal((await h.coda.list(ENGINE)).length, 1);

  replace.mockImplementationOnce(busy);
  h.renameMachine('停止前');
  await nextTurn();
  const waiting = timers.at(-1);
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
  const rename = fsp.rename;
  let failSave = false;
  const patch = t.mock.method(fsp, 'rename', async (from, to, ...args) => {
    if (to === file) {
      if (failSave) throw Object.assign(new Error('无法替换设置文件'), { code: 'EACCES' });
      entered.resolve(from);
      await resume.promise;
    }
    return rename(from, to, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { patch.mock.restore(); syncBuiltinESMExports(); });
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

  const errors = t.mock.method(console, 'error', () => {});
  failSave = true;
  await h.change({ 'memory.memoryDir': '失败目录' });
  assert.deepEqual(readdirSync(h.state).filter(name => name !== 'projects'), ['machine-settings.json']); // 没有留下临时文件
  assert.deepEqual(disk(), { memoryDir: '新目录' });
  assert.match(errors.mock.calls[0].arguments[0], /保存机器层设置失败/);
  assert.match(await wakeAfterReset(h), / 新目录$/);
  failSave = false;
  await Promise.all([h.change({ 'memory.memoryDir': '过渡目录' }), h.change({ 'memory.memoryDir': '最后目录' })]);
  assert.deepEqual(disk(), { memoryDir: '最后目录' });
  assert.match(await wakeAfterReset(h), / 最后目录$/);
  assert.equal(h.coda.replace.mock.callCount(), 2);
});

test('启动保存失败沿用上次落盘的目录，设置通知早于初始快照时采用通知', async t => {
  const h = fixture(t, { 'memory.memoryDir': '未落盘' });
  for (const dir of ['上次生效', '通知值']) seedLegacy(h, dir, dir);
  mkdirSync(h.state);
  const file = join(h.state, 'machine-settings.json');
  writeFileSync(file, '{"memoryDir":"上次生效"}');
  t.mock.method(console, 'error', () => {});
  const rename = t.mock.method(fsp, 'rename', async () => { throw new Error('替换失败'); });
  syncBuiltinESMExports();
  try { await h.start(); } finally { rename.mock.restore(); syncBuiltinESMExports(); }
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
    env: { ...process.env, CODA_PLUGIN_STATE: h.state, CODA_PLUGIN_SETTINGS: JSON.stringify(directory) } });
  assert.match(intro, /插件状态目录/);
  assert.doesNotMatch(intro, /目录覆盖|notes\/memory/);
  assert.equal(existsSync(join(h.repo, '目录覆盖')), false);
});

test('deactivate 等待在途设置换名和记录发布完成', async t => {
  const h = fixture(t, { 'memory.memoryDir': '原目录' });
  await h.start();
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const publishing = Promise.withResolvers(), published = Promise.withResolvers();
  h.coda.replace.mock.mockImplementationOnce(async () => { publishing.resolve(); await published.promise; });
  h.renameMachine('停用前的名字');
  const rename = fsp.rename;
  const patch = t.mock.method(fsp, 'rename', async (...args) => {
    entered.resolve();
    await resume.promise;
    return rename(...args);
  });
  syncBuiltinESMExports();
  const saving = h.change({ 'memory.memoryDir': '停用前的目录' });
  let stopped = false;
  try {
    await Promise.all([entered.promise, publishing.promise]);
    const stopping = Promise.resolve(deactivate()).then(() => { stopped = true; });
    await nextTurn();
    assert.equal(stopped, false);
    resume.resolve();
    await saving;
    await nextTurn();
    assert.equal(stopped, false);
    published.resolve();
    await stopping;
    assert.deepEqual(JSON.parse(readFileSync(join(h.state, 'machine-settings.json'))), { memoryDir: '停用前的目录' });
  } finally {
    resume.resolve();
    published.resolve();
    await saving;
    patch.mock.restore();
    syncBuiltinESMExports();
  }
});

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
  for (const [op, input] of Object.entries(inputs).filter(([op]) => op !== 'forget')) {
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
  for (const [op, input] of Object.entries(inputs)) {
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
const failMachineSettings = t => {
  t.mock.method(console, 'error', () => {});
  const rename = t.mock.method(fsp, 'rename', async () => { throw Object.assign(new Error('无法替换设置文件'), { code: 'EACCES' }); });
  syncBuiltinESMExports();
  return () => { rename.mock.restore(); syncBuiltinESMExports(); };
};

test('本地设置落盘失败时，已有日志的仓照宿主设置如实开放与撤销：开放后可发现可读，撤销后旧目标也被拒', async t => {
  const { mini1 } = await twoMachines(t);
  const restore = failMachineSettings(t);
  try {
    await shareOn(mini1, [CK, 'company-knowledge']);
    assert.match(console.error.mock.calls[0].arguments[0], /保存机器层设置失败/);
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
  const restore = failMachineSettings(t);
  try {
    await mini1.host.setSettings(next);
    await mini1.host.settled();
    assert.match(console.error.mock.calls[0].arguments[0], /保存机器层设置失败/);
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
  const restore = failMachineSettings(t);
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
  const entered = Promise.withResolvers(), resume = Promise.withResolvers(), rename = fsp.rename;
  const patch = t.mock.method(fsp, 'rename', async (from, to, ...args) => {
    if (to === file) { entered.resolve(); await resume.promise; }
    return rename(from, to, ...args);
  });
  syncBuiltinESMExports();
  let starting;
  try {
    starting = mini1.start();
    await entered.promise;
    assert.equal((await mini1.call('wake', {}, ck)).total, 0); // 新设置还没落盘：仍按上一版，不为开放建准备标记
    assert.equal(existsSync(join(mini1.state, 'projects')), false);
  } finally { resume.resolve(); await starting; patch.mock.restore(); syncBuiltinESMExports(); }
  assert.match((await mini1.call('wake', { project: CK }, remote)).text, /^#0 .* 非默认目录里的旧结论$/);
  assert.equal((await mini1.call('note', { text: '远端追加', project: CK }, remote)).id, 1);
  assert.match((await mini1.call('wake', {}, ck)).text, /^#0 .* 非默认目录里的旧结论\n#1 .* 远端追加$/);
});

test('共享调用的 recall 有可停止的执行边界：灾难性回溯的正则超预算被中止，取消即停，之后的调用照常', async t => {
  const mini1 = fixture(t);
  await mini1.start({ regexMs: 100 });
  const ck = sessionFor(mini1, '会话-ck', CK, 'ck');
  await mini1.call('note', { text: `${'a'.repeat(40)}b 灾难输入` }, ck);
  await mini1.call('note', { text: '缓存选 LRU' }, ck);
  await shareOn(mini1, [CK, 'company-knowledge']);
  const started = Date.now();
  await assert.rejects(mini1.call('recall', { pattern: '(a+)+$', project: CK }, remote), { code: 'recall_too_costly' });
  assert.ok(Date.now() - started < 3000);
  // 正常正则、其余操作照常；本机的 recall 语义不变。
  assert.equal((await mini1.call('recall', { pattern: 'lru', project: CK }, remote)).matches, 1);
  assert.equal((await mini1.call('wake', { project: CK }, remote)).total, 2);
  assert.equal((await mini1.call('recall', { pattern: 'lru' }, ck)).matches, 1);
  // 已取消的调用在开始匹配前就停下，不读也不写。
  const gone = new AbortController();
  gone.abort();
  await assert.rejects(mini1.call('recall', { pattern: 'lru', project: CK }, { ...remote, signal: gone.signal }), { code: 'recall_cancelled' });
  assert.equal((await mini1.call('recall', { pattern: 'lru', project: CK }, remote)).matches, 1);
});

test('累计匹配预算按单调时钟：多批各自都能完成、合计达到预算就停，不再给后续批次额外时间', async t => {
  const mini1 = fixture(t);
  mkdirSync(join(mini1.state, memoryRel(CK)), { recursive: true });
  writeFileSync(join(mini1.state, memoryRel(CK), 'LOG.txt'), Buffer.concat(Array.from({ length: 600 }, (_, i) => encodeLog(i, '2026-11-29', `条目 ${i}`))));
  let tick = 0;
  const clock = () => (tick += 40); // 每批匹配恰好 40 ms：一批 256 行，600 行共 3 批
  await mini1.start({ regexMs: 130, clock });
  await shareOn(mini1, [CK, 'company-knowledge']);
  const all = await mini1.call('recall', { pattern: '条目', project: CK }, remote);
  assert.equal(all.matches, 600); // 40 + 40 + 40 < 130：三批都完成
  await deactivate();
  await mini1.start({ regexMs: 80, clock });
  await assert.rejects(mini1.call('recall', { pattern: '条目', project: CK }, remote), { code: 'recall_too_costly' }); // 前两批用完 80，第三批不再运行
  // 最后一批也受预算：100 时前两批用 80，第三批跑完合计 120，超了就不交出结果；恰好 120 仍算在预算内。
  await deactivate();
  await mini1.start({ regexMs: 100, clock });
  await assert.rejects(mini1.call('recall', { pattern: '条目', project: CK }, remote), { code: 'recall_too_costly' });
  await deactivate();
  await mini1.start({ regexMs: 120, clock });
  assert.equal((await mini1.call('recall', { pattern: '条目', project: CK }, remote)).matches, 600);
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
async function until(check) {
  for (let i = 0; i < 500; i++) { if (await check()) return; await nextTurn(); }
  throw new Error('等不到预期状态');
}

async function sameRepo(t, { mini1 = {}, mini2 = {} } = {}) {
  const machines = {
    mini1: fixture(t, mini1.settings, { projects: mini1.projects ?? [P1] }),
    mini2: fixture(t, mini2.settings, { projects: mini2.projects ?? [P2] }),
  };
  const unreachable = new Set();
  for (const [name, h] of Object.entries(machines)) {
    h.name = name;
    for (const [project, identity] of Object.entries({ [P1]: ORIGIN, [P2]: ORIGIN, [P3]: ORIGIN, ...mini1.identities, ...mini2.identities })) h.identities.set(project, identity);
  }
  mini1.before?.(machines.mini1);
  mini2.before?.(machines.mini2);
  const watcherOf = h => h.coda.watch.mock.calls.find(call => call.arguments[0] === ENGINE)?.arguments[1];
  const mirror = async from => {
    const entry = await engineOf(from);
    for (const to of Object.values(machines)) {
      if (to !== from && entry) await watcherOf(to)?.({ type: 'MODIFIED', entry: { ...entry, id: `remote:${from.name}`, local: false } });
    }
  };
  for (const h of Object.values(machines)) h.published.add(() => mirror(h));
  for (const h of Object.values(machines)) { await h.start(); h.renameMachine(h.name); }
  await nextTurn();
  for (const h of Object.values(machines)) await mirror(h);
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
  return { ...machines, session, unreachable, published: async h => until(async () => (await engineOf(h))?.spec.held !== undefined) };
}

test('同仓旧库首次唤醒：mini1 上 0.4.0 留下的日志由后台公布，mini2 新会话不带任何提示即读到它，本机不建副本', async t => {
  const { mini1, mini2, session, published } = await sameRepo(t, { mini1: { before: h => seedLog(h, P1, 'mini1 的旧结论 [docs/a.md]', '第二条旧结论 [docs/b.md]') } });
  await published(mini1);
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
  assert.match(woke.text, /^#0 .* mini1 的旧结论 \[docs\/a\.md\]\n#1 .* 第二条旧结论/);
  assert.equal(woke.next, undefined);
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
  // 转给 mini1 的是安全的查询，parent 仍是发起会话。
  assert.equal(s2.query.mock.callCount(), 1);
  assert.deepEqual(s2.query.mock.calls[0].arguments.slice(0, 2), [{ kind: ENGINE, id: 'remote:mini1' }, 'wake']);
});

test('同仓双向读写、翻页与 nap 续调：两端都省略 target/project，落在 mini1 原项目 ID 的同一份日志上', async t => {
  const { mini1, mini2, session, published } = await sameRepo(t, { mini1: { before: h => seedLog(h, P1, 'mini1 的旧结论') } });
  await published(mini1);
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
  await until(async () => (await engineOf(mini2))?.spec.held);
  const woke = await mini1.call('wake', {}, s1);
  assert.equal(woke.machine, 'mini2');
  assert.equal(woke.project, P2);
  assert.match(woke.text, /第一条$/);
  assert.equal((await mini1.call('note', { text: 'mini1 的第二条' }, s1)).id, 1);
  assert.equal(existsSync(logOf(mini1, P1)), false);
  assert.match((await mini2.call('wake', {}, s2)).text, /第一条\n.*mini1 的第二条$/);
});

test('同一台的另一个检出（另一个项目 ID）也接上原日志；空的本机副本不能盖过旧日志', async t => {
  const { mini1, mini2, session, published } = await sameRepo(t, {
    mini1: { projects: [P1, P3], before: h => seedLog(h, P1, '原日志') },
    mini2: { before: h => { mkdirSync(dirname(logOf(h, P2)), { recursive: true }); writeFileSync(logOf(h, P2), ''); } }, // 0.4.0 开放时建的空 LOG.txt
  });
  await published(mini1);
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
  const { mini1, mini2, session, published } = await sameRepo(t, {
    mini1: { before: h => seedLog(h, P1, 'acme 的结论') },
    mini2: { projects: [P2, '项目-无来源'], identities: { [P2]: OTHER_ORIGIN, '项目-无来源': null } },
  });
  await published(mini1);
  const same = session(mini2, '会话-异源', P2, 'company-knowledge');
  assert.equal((await mini2.call('wake', {}, same)).total, 0);
  assert.equal((await mini2.call('note', { text: '另一个源的结论' }, same)).id, 0);
  assert.equal(same.query.mock.callCount() + same.call.mock.callCount(), 0);
  const bare = session(mini2, '会话-无来源', '项目-无来源', 'company-knowledge-2');
  assert.equal((await mini2.call('wake', {}, bare)).total, 0);
  assert.doesNotMatch((await mini1.call('wake', {}, session(mini1, '会话-mini1', P1))).text, /另一个源/);

  mini2.identities.set(P2, new Error('宿主忙'));
  const before = snapshot(mini2.root);
  for (const [op, input] of Object.entries(inputs)) {
    await assert.rejects(mini2.call(op, input, same), { code: 'identity_unavailable', effects: 'none', message: /没有读写/ });
  }
  assert.deepEqual(snapshot(mini2.root), before);
});

test('持有端核对真实发起会话：别的仓的会话直接指到持有机、伪造 project 都读不到；显式共享仍只认 memory.shared', async t => {
  const { mini1, mini2, session, published } = await sameRepo(t, {
    mini1: { before: h => seedLog(h, P1, '只给同仓看') },
    mini2: { projects: [P2, '项目-别的仓'], identities: { '项目-别的仓': OTHER_ORIGIN } },
  });
  await published(mini1);
  const stranger = session(mini2, '会话-别的仓', '项目-别的仓');
  const direct = { caller: { machine: '异机', parent: stranger.caller.parent } };
  const before = snapshot(mini1.root);
  for (const [op, input] of Object.entries(inputs)) {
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
  const { mini1, mini2, session, published, unreachable } = await sameRepo(t, { mini1: { before: h => seedLog(h, P1, '在 mini1 上') } });
  await published(mini1);
  const s2 = session(mini2, '会话-mini2', P2);
  unreachable.add('mini1');
  for (const [op, input] of Object.entries(inputs)) {
    await assert.rejects(mini2.call(op, input, s2), { code: 'holder_offline', effects: 'none', message: /mini1.*项目-mini1.*没有在本机另建/ });
  }
  assert.equal(existsSync(join(mini2.state, 'projects')), false);
  s2.call.mock.mockImplementationOnce(async () => { throw Object.assign(new Error('中途断开'), { code: 'peer_offline', effects: 'unknown' }); });
  await assert.rejects(mini2.call('note', inputs.note, s2), { code: 'holder_offline', effects: 'unknown', message: /是否生效未知.*不要直接重记/ });
  unreachable.delete('mini1');
  assert.match((await mini2.call('wake', {}, s2)).text, /在 mini1 上$/);
});

test('两端已有各自的非空历史：默认读写停下并列出两份，原件不动；用 memory.retired 选定一份后两端都用它', async t => {
  const { mini1, mini2, session, published } = await sameRepo(t, {
    mini1: { before: h => seedLog(h, P1, 'mini1 自己的历史') },
    mini2: { before: h => seedLog(h, P2, 'mini2 自己的历史') },
  });
  await published(mini1);
  await published(mini2);
  const s1 = session(mini1, '会话-mini1', P1), s2 = session(mini2, '会话-mini2', P2);
  const before = [snapshot(mini1.state), snapshot(mini2.state)];
  for (const [h, s] of [[mini1, s1], [mini2, s2]]) {
    for (const [op, input] of Object.entries(inputs)) {
      await assert.rejects(h.call(op, input, s), { code: 'repo_conflict', effects: 'none', message: /^(?=.*2 份非空记忆)(?=.*项目-mini1)(?=.*项目-mini2).*memory\.retired/ });
    }
  }
  assert.deepEqual([snapshot(mini1.state), snapshot(mini2.state)], before);

  await mini2.host.setSettings({ 'memory.retired': [{ project: P2 }] });
  await mini2.host.settled();
  await until(async () => (await engineOf(mini2)).spec.held === undefined);
  const woke = await mini2.call('wake', {}, s2);
  assert.equal(woke.machine, 'mini1');
  assert.match(woke.text, /mini1 自己的历史$/);
  assert.equal((await mini1.call('note', { text: '冲突解除后接着记' }, s1)).id, 1);
  assert.match(readFileSync(logOf(mini2, P2), 'utf8'), /mini2 自己的历史/); // 停用的那份原样留着

  // 停用的是唯一一份时不悄悄另起：如实说出停用状态。
  await mini2.host.setSettings({});
  await mini2.host.settled();
  await until(async () => (await engineOf(mini2)).spec.held !== undefined);
  await mini1.host.setSettings({ 'memory.retired': [{ project: P1 }] });
  await mini1.host.settled();
  await until(async () => (await engineOf(mini1)).spec.held === undefined);
  await mini2.host.setSettings({ 'memory.retired': [{ project: P2 }] });
  await mini2.host.settled();
  await until(async () => (await engineOf(mini2)).spec.held === undefined);
  await assert.rejects(mini2.call('note', inputs.note, s2), { code: 'retired', effects: 'none' });
});
