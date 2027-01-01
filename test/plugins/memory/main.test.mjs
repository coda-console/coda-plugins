// main.mjs：宿主适配。用仓库的假宿主（输入、结果、记录按清单 schema 校验）起一台机器。跨机转送、离线与停用归宿主，这里不测。
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { BOOK_OPERATIONS } from '../../../plugins/memory/lib/definitions.mjs';
import { memoryRel } from '../../../plugins/memory/lib/queue.mjs';
import * as service from '../../../plugins/memory/lib/service.mjs';
import { activate } from '../../../plugins/memory/main.mjs';
import manifest from '../../../plugins/memory/package.json' with { type: 'json' };
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { recordId } from '../records.mjs';
import { interceptFs, trackWrites } from './fs-fixture.mjs';
import { snapshot, temporary } from './helpers.mjs';

const BOOK = 'memory/book@1', ENGINE = 'memory/engine@3', MACHINE = 'coda/machine@1', PREFIX = 'coda://memory-1book-21/';
const NODE = { kind: ENGINE, id: recordId('memory', ENGINE, 'local') };
const inputs = { wake: {}, note: { text: '一条' }, nap: {}, recall: { pattern: '.' }, zoom: { block: '0-1' }, forget: { block: '0-1' } };
// 别台机主会话来的调用：有机器与父会话，没有 principal。
const remote = { machine: 'm2', parent: { kind: 'coda/thread@1', id: '会话' } };
// 本机机主会话直接调：带机主的 principal，没有 plugin。
const local = { machine: 'm1', parent: { kind: 'coda/thread@1', id: '会话' }, principal: { subject: '机主', owner: true } };
const visitor = { subject: 'ed25519:访客', owner: false, grant: 'g1' };

// 一台机器「甲机」（m1），盘上先有 `books` 这几本空记忆；known 为 false 时启动那会儿还没有它的机器记录；prepare 在激活前动一下宿主。
async function machine(t, books = [], { known = true, prepare } = {}) {
  const root = temporary(t, () => host?.close()), state = join(root, 'state');
  mkdirSync(state);
  trackWrites(t, root);
  for (const name of books) await service.create({ name, stateDir: state, settings: {} });
  const host = createMockCoda({
    plugin: { id: 'memory', state, protocols: manifest.contributes.protocols },
    records: known ? [{ kind: MACHINE, owner: TEST_OWNER, id: 'm1', spec: { name: '甲机' } }] : [],
  });
  const watch = t.mock.method(host.coda, 'watch');
  prepare?.(host);
  await activate(host.coda);
  return {
    host, state,
    dir: name => join(state, memoryRel(name)),
    records: async kind => (await host.coda.list(kind, { scope: 'local' })).map(({ key, spec }) => ({ key, spec })).sort((x, y) => (x.key < y.key ? -1 : 1)),
    create: (name, caller = remote) => host.call(NODE, 'create', { name }, { caller }),
    call: (target, operation, input = {}, caller = remote) => host.call({ kind: BOOK, id: target.slice(PREFIX.length) }, operation, input, { caller }),
    rename: name => watch.mock.calls[0].arguments[1]({ type: 'MODIFIED', entry: { id: 'm1', local: true, spec: { name } } }),
  };
}
const address = name => `${PREFIX}${recordId('memory', BOOK, name)}`;
const book = (name, at = '甲机') => ({ key: name, spec: { name, machine: at } });

test('启动时给出节点记录和盘上每一本的记录，坏了的本也在；改机器名后跟着变', async t => {
  const a = await machine(t, ['alpha', 'beta']);
  assert.deepEqual(await a.records(ENGINE), [{ key: 'local', spec: { machine: '甲机' } }]);
  assert.deepEqual(await a.records(BOOK), [book('alpha'), book('beta')]);
  writeFileSync(join(a.dir('beta'), 'config'), 'NOT_A_KNOB=1\n');
  await a.rename('乙机');
  await a.create('gamma');
  assert.deepEqual(await a.records(ENGINE), [{ key: 'local', spec: { machine: '乙机' } }]);
  assert.deepEqual(await a.records(BOOK), ['alpha', 'beta', 'gamma'].map(name => book(name, '乙机')));
  await assert.rejects(a.call(address('beta'), 'wake'), { code: 'config_invalid', effects: 'none' });
});

test('启动时还没有本机的机器记录：先用主机名登记，操作明确拒绝；记录一到就换上名字并可用', async t => {
  const a = await machine(t, ['alpha'], { known: false });
  assert.deepEqual(await a.records(BOOK), [book('alpha', hostname())]);
  await assert.rejects(a.call(address('alpha'), 'note', { text: '一条' }), { code: 'service_unavailable', effects: 'none' });
  await a.rename('甲机');
  assert.equal((await a.create('alpha')).machineId, 'm1');
  assert.deepEqual(await a.records(BOOK), [book('alpha')]);
});

test('create 立刻多一条记录并给出可用的地址；重名返回原来那本；同时建几本一本不少；名字不合规什么都不建', async t => {
  const a = await machine(t, ['alpha']);
  const made = await a.create('company-knowledge');
  assert.deepEqual(made, { name: 'company-knowledge', created: true, address: address('company-knowledge'), machine: '甲机', machineId: 'm1', total: 0 });
  assert.deepEqual(await a.records(BOOK), [book('alpha'), book('company-knowledge')]);
  assert.equal((await a.call(made.address, 'note', { text: '第一条' })).id, 0);
  assert.deepEqual(await a.create('company-knowledge'), { ...made, created: false, total: 1 });
  const several = await Promise.all(['one', 'two', 'three'].map(name => a.create(name)));
  assert.deepEqual(several.map(one => one.address), ['one', 'two', 'three'].map(address));
  assert.equal((await a.records(BOOK)).length, 5);
  for (const name of ['Upper', 'con', '-a', 'a'.repeat(65)]) await assert.rejects(a.create(name), error => ['invalid_argument', 'invalid_input'].includes(error.code));
  assert.equal((await a.records(BOOK)).length, 5);
});

test('没有 principal 的别台调用走通全部操作：结果带 name，next 原样传回即可续读', async t => {
  const a = await machine(t), { address: target } = await a.create('notes');
  const empty = await a.call(target, 'wake');
  assert.deepEqual(empty, { awake: true, name: 'notes', total: 0, text: '记忆本 notes 还没有记忆。用 memory_book_note 记下第一条有长期价值的发现。', machine: '甲机', machineId: 'm1' });
  await a.call(target, 'note', { text: '第一条' });
  const { nap } = await a.call(target, 'note', { text: '第二条' });
  assert.equal(nap.name, 'notes');
  assert.equal((await a.call(target, 'nap', { block: nap.block, summary: '两条的摘要' })).status, 'saved');
  writeFileSync(join(a.dir('notes'), 'config'), 'PART_LINES=1\n');
  const first = await a.call(target, 'wake'), last = await a.call(target, 'wake', first.next);
  assert.deepEqual([first.awake, last.awake, last.part, last.machineId], [false, true, 2, 'm1']);
  assert.match(last.text, /^#1 .* 第二条$/);
  assert.equal((await a.call(target, 'recall', { pattern: '第二' })).matches, 1);
  assert.match((await a.call(target, 'zoom', { block: '0-1' })).text, /第一条/);
  assert.equal((await a.call(target, 'forget', { block: '0-1' })).forgotten, 1);
  // 本机机主会话带着 principal 来，同样放行；设置里的行数预算生效。
  await a.host.setSettings({ 'memory.wakeLines': 12 });
  assert.equal((await a.call(target, 'wake', {}, local)).wakeLines, 12);
  await assert.rejects(a.call(target, 'note', { text: 'x', name: 'notes' }), { code: 'invalid_input' });
});

test('recall 的匹配时限只管别台来的调用，本机会话的不受限', async t => {
  const a = await machine(t, ['notes']), limited = t.mock.method(vm.Script.prototype, 'runInContext');
  await a.call(address('notes'), 'note', { text: '一条' }, local);
  for (const [caller, times] of [[local, 0], [remote, 1]]) {
    limited.mock.resetCalls();
    assert.equal((await a.call(address('notes'), 'recall', { pattern: '一条' }, caller)).matches, 1);
    assert.equal(limited.mock.callCount(), times);
  }
});

test('访客和别的插件调两种记录的每个操作都被拒，不碰盘；会话直接调照常放行', async t => {
  const a = await machine(t, ['notes']), before = snapshot(a.state), touched = [];
  for (const method of ['open', 'lstat', 'readdir', 'mkdir', 'realpath', 'stat']) {
    interceptFs(t, method, path => String(path).startsWith(a.state), (real, ...args) => { touched.push(method); return real(...args); });
  }
  const forbidden = { code: 'forbidden', effects: 'none', message: /访客.*插件/ };
  for (const caller of [
    { ...remote, principal: visitor }, { principal: visitor }, { machine: 'm1', plugin: 'other', principal: visitor },
    // 插件流程的步骤、插件自己发起的调用：宿主不带 principal，起流程的可能正是访客。
    { machine: 'm1', plugin: 'other', parent: { kind: 'coda/workflow-run@1', id: '运行' } },
    { machine: 'm1', plugin: 'other', parent: { kind: 'coda/thread@1', id: '会话' } },
    { ...local, plugin: 'other' },
  ]) {
    for (const operation of BOOK_OPERATIONS) await assert.rejects(a.call(address('notes'), operation, inputs[operation], caller), forbidden, operation);
    for (const name of ['notes', 'fresh']) await assert.rejects(a.create(name, caller), forbidden);
  }
  assert.deepEqual(touched, []);
  for (const caller of [local, remote]) {
    assert.equal((await a.call(address('notes'), 'wake', {}, caller)).awake, true);
    assert.equal((await a.create('notes', caller)).created, false);
  }
  assert.notDeepEqual(touched, []);
  assert.deepEqual(snapshot(a.state), before);
});

test('失败的 effects：没写是 none，记下之后才出错是 some；建了本却登记不上是 some，再调一次补上', async t => {
  const a = await machine(t, ['notes', 'gone']);
  for (let i = 0; i < 2; i++) await a.call(address('notes'), 'note', { text: `第 ${i} 条` });
  await assert.rejects(a.call(address('notes'), 'nap', { block: '2-3', summary: '压错块' }), { code: 'wrong_block', effects: 'none' });
  await a.call(address('notes'), 'nap', { block: '0-1', summary: '摘要' });
  await a.call(address('notes'), 'note', { text: '第三条' });
  mkdirSync(join(a.dir('notes'), 'TREE', '4'));
  await assert.rejects(a.call(address('notes'), 'note', { text: '第四条' }), { code: 'store_corrupt', effects: 'some', message: /^已记为 #3，不要重记/ });
  rmSync(a.dir('gone'), { recursive: true });
  await assert.rejects(a.call(address('gone'), 'note', { text: 'x' }), { code: 'book_not_found', effects: 'none' });
  const replace = t.mock.method(a.host.coda, 'replace', async () => { throw new Error('目录库忙'); });
  await assert.rejects(a.create('fresh'), { code: 'service_unavailable', effects: 'some', message: /fresh.*目录库忙.*memory_engine_create/ });
  replace.mock.restore();
  assert.deepEqual(await a.create('fresh'), { name: 'fresh', created: false, address: address('fresh'), machine: '甲机', machineId: 'm1', total: 0 });
  assert.deepEqual(await a.records(BOOK), [book('fresh'), book('notes')]);
});

// 登记失败后的重试：假时钟走时间；failing 为真时 replace 失败，gate 给了就先等它；timers 是还等着的计时器。
// during 做一件事、pass 走过一段时间，都断言这期间 replace 恰好被调 times 次：失败的一轮 1 次（停在节点记录），成功的一轮 2 次。
// 成功的一轮两次之间要读真实的盘，所以等到调满次数、都有了结果，再多等一会儿看有没有多调；不靠数事件循环的轮数。
const RETRY = 30_000;
const turn = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 50; i++) await turn(); };
const until = async done => { for (const end = performance.now() + 5_000; !done() && performance.now() < end;) await turn(); };
function flaky(t) {
  let calls = 0, ended = 0;
  const timers = new Set();
  t.mock.method(console, 'error', () => {});
  return {
    failing: true, gate: null, timers,
    prepare({ coda }) {
      const replace = coda.replace.bind(coda);
      coda.replace = async (...args) => {
        calls++;
        try {
          await this.gate;
          if (this.failing) throw new Error('目录库忙');
          return await replace(...args);
        } finally { ended++; }
      };
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { setTimeout: set, clearTimeout: clear } = globalThis;
      t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
        const timer = set(() => { timers.delete(timer); fn(); }, ms);
        timers.add(timer);
        return timer;
      });
      t.mock.method(globalThis, 'clearTimeout', timer => { timers.delete(timer); clear(timer); });
    },
    async during(act, times) {
      await settle();
      const before = calls;
      act();
      await until(() => calls - before >= times && (this.gate || ended === calls));
      await settle();
      assert.equal(calls - before, times);
    },
    pass(ms, times) { return this.during(() => t.mock.timers.tick(ms), times); },
  };
}
// 盘上有一本 alpha、replace 由 `host` 管着的一台机器。
const unready = (t, host) => machine(t, ['alpha'], { prepare: mock => host.prepare(mock) });

test('启动时登记失败不让激活失败：每隔 30 秒再试，成功后记录出现且不再重试', async t => {
  const host = flaky(t), a = await unready(t, host);
  assert.deepEqual(await a.records(BOOK), []);
  assert.match(console.error.mock.calls[0].arguments[0], /登记.*目录库忙/);
  await host.pass(RETRY, 1);
  host.failing = false;
  await host.pass(RETRY - 1, 0);
  await host.pass(1, 2);
  assert.deepEqual([await a.records(ENGINE), await a.records(BOOK)], [[{ key: 'local', spec: { machine: '甲机' } }], [book('alpha')]]);
  await host.pass(RETRY * 3, 0);
});

test('改机器名后登记失败也会再试，接连失败几次只留一个计时器', async t => {
  const host = flaky(t);
  host.failing = false;
  const a = await unready(t, host);
  host.failing = true;
  await host.during(() => { a.rename('乙机'); a.rename('丙机'); }, 2);
  assert.equal(host.timers.size, 1);
  host.failing = false;
  assert.deepEqual(await a.records(BOOK), [book('alpha')]);
  await host.pass(RETRY, 2);
  assert.deepEqual(await a.records(BOOK), [book('alpha', '丙机')]);
  await host.pass(RETRY * 3, 0);
});

test('停用时取消等着的重试', async t => {
  const host = flaky(t), a = await unready(t, host);
  await settle();
  assert.equal(host.timers.size, 1);
  await a.host.dispose();
  assert.equal(host.timers.size, 0);
  await host.pass(RETRY * 2, 0);
});

for (const failing of [true, false]) {
  test(`停用时正在登记的那次随后${failing ? '失败，不再排新的一轮' : '成功，不接着写'}，排在后面的也不写`, async t => {
    const host = flaky(t), a = await unready(t, host);
    let open;
    host.gate = new Promise(resolve => { open = resolve; });
    await host.pass(RETRY, 1);
    a.rename('乙机');
    await a.host.dispose();
    host.failing = failing;
    host.gate = null;
    await host.during(open, 0);
    assert.equal(host.timers.size, 0);
    await host.pass(RETRY * 2, 0);
  });
}
