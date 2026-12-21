// main.mjs：宿主适配。用仓库的假宿主（输入、结果、记录按清单 schema 校验）起一台或几台机器，
// 各台的 coda.openStream 接到别台假宿主的私有流上，模拟空间里的按名发现、转发、冲突与离线。
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { LOG_REC, OPERATIONS } from '../../../plugins/memory/lib/definitions.mjs';
import { memoryRel } from '../../../plugins/memory/lib/queue.mjs';
import * as service from '../../../plugins/memory/lib/service.mjs';
import { activate, deactivate } from '../../../plugins/memory/main.mjs';
import manifest from '../../../plugins/memory/package.json' with { type: 'json' };
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { recordId } from '../records.mjs';
import { trackWrites } from './fs-fixture.mjs';
import { snapshot, temporary } from './helpers.mjs';

const ENGINE = 'memory/engine@2', MACHINE = 'coda/machine@1', THREAD = 'coda/thread@1';
const LOCAL = { kind: ENGINE, id: recordId('memory', ENGINE, 'local') };
const session = { kind: THREAD, id: '会话' };
const principal = { subject: `ed25519:${'a'.repeat(64)}`, owner: true };
const { protocols } = manifest.contributes;
const inputs = { list: {}, create: { name: 'book' }, wake: { name: 'book' }, note: { name: 'book', text: '一条' }, nap: { name: 'book' },
  recall: { name: 'book', pattern: '.' }, zoom: { name: 'book', block: '0-1' }, forget: { name: 'book', block: '0-1' } };
const declare = (dir, name) => {
  mkdirSync(join(dir, '.coda'), { recursive: true });
  writeFileSync(join(dir, '.coda', 'memory.json'), JSON.stringify({ name }));
};

// 一个空间：labels 里每项一台机器（ID m1、m2…，名字「<label>机」），各有自己的状态目录与假宿主，都装了本插件。
// 每台的会话「会话」默认在一个没有声明的空目录里；node.workspace(...) 换掉它。node.down 为 true 时别台问不到它，
// node.cut(body) 返回 true 时那一次请求在发出后断线。
async function space(t, labels = ['甲'], { timeoutMs = 2000, regexMs, prepare } = {}) {
  const nodes = [];
  const root = temporary(t, async () => {
    await deactivate();
    for (const node of nodes) node.host.close();
  });
  trackWrites(t, root);
  for (const [i, label] of labels.entries()) {
    const id = `m${i + 1}`, state = join(root, `state-${id}`), repo = join(root, `repo-${id}`);
    mkdirSync(state);
    mkdirSync(repo);
    nodes.push({ id, name: `${label}机`, state, repo, down: false, cut: null, workspaces: new Map([[session.id, { state: 'ready', path: repo }]]) });
  }
  for (const node of nodes) {
    const peers = nodes.filter(other => other !== node).map(other => ({
      kind: ENGINE, owner: other.id, id: `engine-${other.id}`, plugin: 'memory', location: other.name, spec: { machine: other.name, status: '就绪' }, status: { ready: true },
    }));
    node.host = createMockCoda({
      plugin: { id: 'memory', state: node.state, protocols },
      records: [{ kind: MACHINE, owner: TEST_OWNER, id: node.id, spec: { name: node.name } }, ...peers],
      openStream: t.mock.fn(async (ref, name, options) => {
        const to = nodes.find(other => `engine-${other.id}` === ref.id);
        if (!to || to.down || to.cut?.(JSON.parse(options.body))) throw Object.assign(new Error('连不上'), { code: 'peer_offline', effects: 'none' });
        const request = new Request('http://memory.peer/', { method: options.method, headers: options.headers, body: options.body });
        return to.host.stream(LOCAL, name, request, { caller: { machine: node.id, plugin: 'memory', role: 'backend', device: node.id } });
      }),
    });
    node.host.coda.query = t.mock.fn(async (ref, operation) => {
      assert.equal(ref.kind, THREAD);
      assert.equal(operation, 'workspace');
      const workspace = node.workspaces.get(ref.id);
      if (workspace instanceof Error) throw workspace;
      if (!workspace) throw Object.assign(new Error('会话已删除'), { code: 'not_found' });
      return workspace;
    });
    node.caller = { machine: node.id, parent: session, principal };
    node.call = (operation, input = {}, caller = node.caller) => node.host.call(LOCAL, operation, input, caller === null ? {} : { caller });
    node.settings = raw => node.host.setSettings(raw);
    node.book = name => join(node.state, memoryRel(name));
    node.workspace = (path, members) => node.workspaces.set(session.id, { state: 'ready', path, ...members && { members } });
    node.peer = (body, caller = { machine: nodes.find(other => other !== node)?.id, plugin: 'memory', role: 'backend' }, record = LOCAL) => node.host.stream(record, 'peer',
      new Request('http://memory.peer/', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }), { caller });
  }
  for (const node of nodes) {
    prepare?.(node);
    await activate(node.host.coda, { timeoutMs, regexMs });
  }
  return nodes;
}

test('发布封闭的节点记录（只有机器名与就绪状态），登记八个处理函数；建本、记录之后记录里也没有任何名字', async t => {
  const [a] = await space(t);
  assert.deepEqual(await a.host.coda.list(ENGINE, { scope: 'local' }).then(entries => entries.map(({ spec, status, key }) => ({ key, spec, status }))),
    [{ key: 'local', spec: { machine: '甲机', status: '就绪' }, status: { ready: true } }]);
  await a.call('create', { name: 'secret-project' });
  await a.call('note', { name: 'secret-project', text: '机密结论' });
  const published = JSON.stringify(await a.host.coda.list(ENGINE));
  assert.doesNotMatch(published, /secret-project|机密/);
  for (const operation of OPERATIONS) {
    await a.call(operation, operation === 'create' ? { name: 'other' } : { ...inputs[operation], name: 'secret-project' })
      .catch(error => assert.doesNotMatch(error.message, /插件没有登记/, operation));
  }
});

test('本机会话门禁：插件代调、别台直接调用、非会话父级一律 forbidden，在任何读盘、工作区查询与转发之前，且不透露名字存不存在', async t => {
  const [a, b] = await space(t, ['甲', '乙']);
  await a.call('create', { name: 'book' });
  const before = snapshot(a.state), queried = a.host.coda.query.mock.callCount(), opened = a.host.coda.openStream.mock.callCount();
  const callers = [null, {}, { ...a.caller, plugin: 'other' }, { ...a.caller, plugin: 'memory' }, { ...a.caller, machine: b.id },
    { ...a.caller, machine: undefined }, { ...a.caller, machine: '' }, { ...a.caller, parent: undefined }, { ...a.caller, parent: { kind: 'coda/workflow@1', id: '流程' } },
    { ...a.caller, parent: { kind: THREAD, id: '' } }, { device: 'phone', principal }];
  for (const caller of callers) {
    for (const operation of OPERATIONS) {
      for (const name of ['book', 'missing']) {
        const input = operation === 'list' ? {} : { ...inputs[operation], name };
        await assert.rejects(a.call(operation, input, caller), { code: 'forbidden', effects: 'none', message: '研究记忆的工具只接受本机机主会话的调用' });
      }
    }
  }
  assert.equal(a.host.coda.query.mock.callCount(), queried);
  assert.equal(a.host.coda.openStream.mock.callCount(), opened);
  assert.deepEqual(snapshot(a.state), before);
});

test('机器监听还没给出本机 ID 时只为通过初核的调用现查本机记录，查不到报 service_unavailable，机器不符报 forbidden', async t => {
  const [a] = await space(t, ['甲'], { prepare: node => {
    const watch = node.host.coda.watch.bind(node.host.coda);
    node.host.coda.watch = async (kind, ...rest) => kind === MACHINE ? { dispose() {} } : watch(kind, ...rest);
  } });
  const list = t.mock.method(a.host.coda, 'list');
  for (const caller of [{ ...a.caller, parent: undefined }, { ...a.caller, machine: '' }]) {
    await assert.rejects(a.call('wake', {}, caller), { code: 'forbidden', effects: 'none' });
  }
  assert.equal(list.mock.callCount(), 0);
  const unavailable = { code: 'service_unavailable', effects: 'none', message: '暂时无法确认本机机器身份，请稍后重试' };
  list.mock.mockImplementationOnce(async () => []);
  await assert.rejects(a.call('wake'), unavailable);
  list.mock.mockImplementationOnce(async () => { throw new Error('宿主读取失败'); });
  await assert.rejects(a.call('wake'), unavailable);
  await assert.rejects(a.call('wake', {}, { ...a.caller, machine: 'm2' }), { code: 'forbidden', effects: 'none' });
  assert.equal(a.host.coda.query.mock.callCount(), 0);
  assert.deepEqual(await a.call('wake', {}, { ...a.caller, principal: undefined }), { awake: true, declared: false, books: [], text: '' });
  assert.deepEqual(list.mock.calls[2].arguments, [MACHINE, { scope: 'local' }]);
  assert.deepEqual(await a.call('wake'), { awake: true, declared: false, books: [], text: '' });
  assert.equal(list.mock.callCount(), 3);
});

test('本机按名走通八个工具：create 不覆盖，list 汇总持有机，结果都带 name，wake 带持有机', async t => {
  const [a] = await space(t);
  assert.deepEqual(await a.call('create', { name: 'company-knowledge' }), { name: 'company-knowledge', created: true, machine: '甲机', machineId: 'm1', total: 0 });
  assert.equal(readFileSync(join(a.book('company-knowledge'), 'LOG.txt')).length, 0);
  assert.deepEqual(await a.call('wake', { name: 'company-knowledge' }), { awake: true, name: 'company-knowledge', total: 0,
    text: '记忆本 company-knowledge 还没有记忆。用 memory_engine_note 记下第一条有长期价值的发现。', machine: '甲机', machineId: 'm1' });
  const first = await a.call('note', { name: 'company-knowledge', text: '第一条 [docs/a.md]' });
  assert.deepEqual({ ...first, date: undefined }, { name: 'company-knowledge', id: 0, total: 1, date: undefined });
  const second = await a.call('note', { name: 'company-knowledge', text: '第二条' });
  assert.equal(second.nap.name, 'company-knowledge');
  assert.equal((await a.call('nap', { name: 'company-knowledge', block: second.nap.block, summary: '两条的摘要' })).status, 'saved');
  assert.deepEqual(await a.call('create', { name: 'company-knowledge' }), { name: 'company-knowledge', created: false, machine: '甲机', machineId: 'm1', total: 2 });
  const woken = await a.call('wake', { name: 'company-knowledge' });
  assert.equal(woken.machine, '甲机');
  assert.equal(woken.machineId, 'm1');
  assert.equal(woken.wakeLines, 96);
  assert.equal((await a.call('recall', { name: 'company-knowledge', pattern: '第二' })).matches, 1);
  assert.equal((await a.call('zoom', { name: 'company-knowledge', block: '0-1' })).name, 'company-knowledge');
  assert.equal((await a.call('forget', { name: 'company-knowledge', block: '0-1' })).forgotten, 1);
  await a.call('create', { name: 'alpha' });
  assert.deepEqual(await a.call('list'), { books: [
    { name: 'alpha', state: 'ready', holders: [{ machine: '甲机', machineId: 'm1', total: 0 }] },
    { name: 'company-knowledge', state: 'ready', holders: [{ machine: '甲机', machineId: 'm1', total: 2 }] },
  ], complete: true, unavailable: [] });
  assert.deepEqual(await a.call('list', { limit: 1 }), { books: [{ name: 'alpha', state: 'ready', holders: [{ machine: '甲机', machineId: 'm1', total: 0 }] }],
    complete: true, unavailable: [], next: 'alpha' });
  assert.equal((await a.call('list', { cursor: 'alpha' })).books[0].name, 'company-knowledge');
});

test('旧库 config 的 WAKE_LINES 小于 8：经公开 schema 把首片的 next 原样传回即可续读到最后一片', async t => {
  const [a] = await space(t);
  await a.call('create', { name: 'tiny' });
  for (const text of ['第一条', '第二条', '第三条']) await a.call('note', { name: 'tiny', text });
  assert.equal((await a.call('nap', { name: 'tiny', block: '0-1', summary: '前两条的摘要' })).status, 'saved');
  writeFileSync(join(a.book('tiny'), 'config'), 'WAKE_LINES=1\nPART_LINES=1\n');
  const first = await a.call('wake', { name: 'tiny' });
  assert.equal(first.text, '#0-1 前两条的摘要');
  assert.equal(first.next.wakeLines, 1);
  const rest = await a.call('wake', first.next);
  assert.equal(rest.awake, true);
  assert.equal(rest.part, 2);
  assert.match(rest.text, /^#2 .* 第三条$/);
});

test('名字与参数不合规一律 invalid_argument；自由名不存在报 book_not_found，提示先 list 或 create，什么都不建', async t => {
  const [a] = await space(t);
  for (const name of ['Upper', 'con', 'a_b', '-a', 'a'.repeat(65)]) {
    await assert.rejects(a.call('create', { name }), error => ['invalid_argument', 'invalid_input'].includes(error.code));
  }
  await assert.rejects(a.call('list', { cursor: 'Bad' }), { code: 'invalid_input' });
  const before = snapshot(a.state);
  for (const operation of OPERATIONS.filter(op => !['list', 'create'].includes(op))) {
    await assert.rejects(a.call(operation, { ...inputs[operation], name: 'nowhere' }), { code: 'book_not_found', message: /nowhere.*memory_engine_list.*memory_engine_create/ });
  }
  assert.deepEqual(snapshot(a.state), before);
});

test('wake 省略 name：没有声明是 declared 为 false 的空操作；声明一本直接唤醒；声明多本按总预算稳定均分，放不下的列为延后', async t => {
  const [a] = await space(t);
  assert.deepEqual(await a.call('wake', {}, { ...a.caller, principal: undefined }), { awake: true, declared: false, books: [], text: '' });
  a.workspaces.set(session.id, { state: 'preparing' });
  assert.deepEqual(await a.call('wake', {}, { ...a.caller, principal: undefined }), { awake: true, declared: false, books: [], text: '' });
  // 单仓声明一本：还没有时给出建本的提示；建了以后直接唤醒那一本。
  declare(a.repo, 'solo-notes');
  a.workspace(a.repo);
  assert.deepEqual(await a.call('wake'), { awake: true, declared: true, name: 'solo-notes', total: 0,
    text: '记忆本 solo-notes 已在工作区声明，空间里还没有：普通写入用 memory_engine_note 记下第一条即在本机建出它；带 existing 的写入（如访客经宿主发起的）不建本，要机主先在本机建好。' });
  await a.call('note', { text: '单本省略 name 也能记' });
  const solo = await a.call('wake');
  assert.equal(solo.declared, true);
  assert.equal(solo.name, 'solo-notes');
  assert.equal(solo.machine, '甲机');
  assert.match(solo.text, /单本省略 name 也能记/);
  // 复合环境：只读成员根，容器根的声明不算。
  const container = join(a.state, '..', 'container');
  for (const [mount, name] of [['self', 'gamma'], ['backend', 'alpha'], ['plugins', 'beta']]) declare(join(container, mount), name);
  declare(container, 'container-root');
  a.workspace(container, ['self', 'backend', 'plugins']);
  const several = await a.call('wake');
  assert.deepEqual(several.books, [{ name: 'alpha', wakeLines: 32, state: 'pending' }, { name: 'beta', wakeLines: 32, state: 'pending' }, { name: 'gamma', wakeLines: 32, state: 'pending' }]);
  assert.equal(several.awake, false);
  assert.equal(several.declared, true);
  assert.match(several.text, /3 本记忆，共 96 行预算/);
  assert.deepEqual((await a.call('wake', { wakeLines: 25 })).books.map(book => book.wakeLines), [9, 8, 8]);
  const tight = await a.call('wake', { wakeLines: 20 });
  assert.deepEqual(tight.books, [{ name: 'alpha', wakeLines: 10, state: 'pending' }, { name: 'beta', wakeLines: 10, state: 'pending' }, { name: 'gamma', wakeLines: 0, state: 'deferred' }]);
  assert.match(tight.text, /预算放不下 gamma/);
  await a.settings({ 'memory.wakeLines': 16 });
  assert.deepEqual((await a.call('wake')).books.map(book => book.state), ['pending', 'pending', 'deferred']);
  await assert.rejects(a.call('wake', { part: 2 }), { code: 'invalid_argument' });
  // 逐本唤醒：声明名的首条 note 建出那一本；显式 wakeLines 盖过它 config 里的 WAKE_LINES。
  for (let i = 0; i < 21; i++) {
    for (let { nap } = await a.call('note', { name: 'alpha', text: `第 ${i} 条` }); nap;) {
      ({ nap } = await a.call('nap', { name: nap.name, block: nap.block, summary: `摘要 ${nap.block}` }));
    }
  }
  writeFileSync(join(a.book('alpha'), 'config'), 'WAKE_LINES=8\n');
  const explicit = await a.call('wake', { name: 'alpha', wakeLines: 12 });
  assert.equal(explicit.wakeLines, 12);
  assert.equal(explicit.text.split('\n').length, 12);
  assert.equal((await a.call('wake', { name: 'alpha' })).wakeLines, 8);
});

test('省略 name 的工作区诊断：坏声明给出 problems，成员清单不合规报 workspace_invalid，会话没了报 no_session，查询失败报 workspace_unavailable', async t => {
  const [a] = await space(t);
  declare(join(a.repo, 'self'), 'good-notes');
  mkdirSync(join(a.repo, 'bad', '.coda'), { recursive: true });
  writeFileSync(join(a.repo, 'bad', '.coda', 'memory.json'), '{"name":"SECRET-CONTENT"}');
  a.workspace(a.repo, ['self', 'bad']);
  const result = await a.call('wake');
  assert.deepEqual(result.problems, ['bad/.coda/memory.json：名字须为 1–64 字节的小写 slug（如 company-knowledge）']);
  assert.doesNotMatch(JSON.stringify(result), /SECRET-CONTENT/);
  a.workspace(a.repo, ['self', '../escape']);
  await assert.rejects(a.call('wake'), { code: 'workspace_invalid', effects: 'none' });
  await assert.rejects(a.call('note', { text: '写不进去' }), { code: 'workspace_invalid' });
  a.workspaces.delete(session.id);
  await assert.rejects(a.call('wake'), { code: 'no_session', effects: 'none' });
  a.workspaces.set(session.id, new Error('读取超时'));
  await assert.rejects(a.call('wake'), { code: 'workspace_unavailable', message: /读取超时/ });
});

test('name 的省略与新建：单本声明可省略；多本或无声明要 name；声明名的首条 note 在本机建本，自由名不建', async t => {
  const [a] = await space(t);
  for (const operation of ['note', 'nap', 'recall', 'zoom', 'forget']) {
    const { name, ...rest } = inputs[operation];
    await assert.rejects(a.call(operation, rest), { code: 'name_required', message: /没有声明记忆本/ });
  }
  for (const [mount, name] of [['self', 'one'], ['backend', 'two']]) declare(join(a.repo, mount), name);
  a.workspace(a.repo, ['self', 'backend']);
  await assert.rejects(a.call('note', { text: '多本要带 name' }), { code: 'name_required', message: /2 本记忆（one、two）/ });
  assert.deepEqual(readdirSync(a.state), []);
  const created = await a.call('note', { name: 'two', text: '声明名的首条' });
  assert.deepEqual({ ...created, date: undefined }, { name: 'two', id: 0, total: 1, date: undefined });
  await assert.rejects(a.call('note', { name: 'free-topic', text: '自由名' }), { code: 'book_not_found' });
  assert.deepEqual(readdirSync(join(a.state, 'memories')), ['two']);
  a.workspace(join(a.repo, 'backend'));
  assert.equal((await a.call('note', { text: '单本可省略' })).id, 1);
  assert.equal((await a.call('recall', { pattern: '单本' })).name, 'two');
});

test('note 带 existing 只追加到已有的本：声明了但还没有的本报 book_not_found、什么都不建，空本照常追加', async t => {
  const [a] = await space(t);
  declare(a.repo, 'guest-notes');
  a.workspace(a.repo);
  for (const input of [{ name: 'guest-notes', text: '缺本', existing: true }, { text: '缺本', existing: true }])
    await assert.rejects(a.call('note', input), { code: 'book_not_found', effects: 'none', message: /guest-notes 本机还没有.*没有新建/ });
  assert.deepEqual(readdirSync(a.state), []);
  assert.equal((await a.call('create', { name: 'guest-notes' })).total, 0);
  assert.equal((await a.call('note', { name: 'guest-notes', text: '空本', existing: true })).id, 0);
  assert.equal((await a.call('note', { text: '省略 name', existing: true })).id, 1);
  await assert.rejects(a.call('note', { name: 'guest-notes', text: 'x', existing: 'yes' }), { code: 'invalid_input' });
});

test('note 带 existing 只认本机：别台的探查被拒时缺本报 book_not_found、不建本，本机已有照常追加，别台持有的本也不转发', async t => {
  const [a, b] = await space(t, ['甲', '乙']);
  await b.call('create', { name: 'on-b' });
  declare(a.repo, 'guest-notes');
  a.workspace(a.repo);
  // 访客的跨机探查被宿主拒绝：对插件而言乙问不到。
  b.cut = () => true;
  for (const input of [{ name: 'guest-notes', text: '缺本', existing: true }, { text: '缺本', existing: true }])
    await assert.rejects(a.call('note', input), { code: 'book_not_found', effects: 'none', message: /guest-notes 本机还没有.*没有新建/ });
  assert.deepEqual(readdirSync(a.state), []);
  b.cut = null;
  await assert.rejects(a.call('note', { name: 'on-b', text: '不转去乙', existing: true }), { code: 'book_not_found', message: /on-b 本机还没有/ });
  assert.equal((await b.call('recall', { name: 'on-b', pattern: '不转去乙' })).matches, 0);
  b.cut = () => true;
  await service.create({ name: 'guest-notes', stateDir: a.state, settings: { wakeLines: 96 } });
  assert.equal((await a.call('note', { text: '本机已有', existing: true })).id, 0);
  assert.equal((await a.call('note', { name: 'guest-notes', text: '再记一条', existing: true })).id, 1);
});

test('别台持有：按名发现并转发 wake、note、nap、recall、zoom，写进持有机的同一本；forget 只能在持有机本机；list 汇总各台', async t => {
  const [a, b] = await space(t, ['甲', '乙']);
  await a.call('create', { name: 'shared-notes' });
  await a.call('note', { name: 'shared-notes', text: '甲记的' });
  assert.deepEqual(await b.call('create', { name: 'shared-notes' }), { name: 'shared-notes', created: false, machine: '甲机', machineId: 'm1', total: 1 });
  const woken = await b.call('wake', { name: 'shared-notes' });
  assert.equal(woken.machine, '甲机');
  assert.equal(woken.machineId, 'm1');
  assert.match(woken.text, /甲记的/);
  const added = await b.call('note', { name: 'shared-notes', text: '乙记的' });
  assert.equal(added.id, 1);
  assert.equal(readFileSync(join(a.book('shared-notes'), 'LOG.txt')).length, 2 * LOG_REC);
  assert.deepEqual(readdirSync(b.state), []);
  assert.equal((await b.call('nap', { name: 'shared-notes', block: added.nap.block, summary: '甲乙各一条' })).status, 'saved');
  assert.equal((await b.call('recall', { name: 'shared-notes', pattern: '乙' })).matches, 1);
  assert.match((await b.call('zoom', { name: 'shared-notes', block: '0-1' })).text, /乙记的/);
  await assert.rejects(b.call('forget', { name: 'shared-notes', block: '0-1' }), { code: 'forbidden', message: /只能在持有机本机/ });
  await b.call('create', { name: 'beta-notes' });
  assert.deepEqual(await b.call('list'), { books: [
    { name: 'beta-notes', state: 'ready', holders: [{ machine: '乙机', machineId: 'm2', total: 0 }] },
    { name: 'shared-notes', state: 'ready', holders: [{ machine: '甲机', machineId: 'm1', total: 2 }] },
  ], complete: true, unavailable: [] });
  // 续页经私有流走通：next 带 name，原样传回。
  writeFileSync(join(a.book('shared-notes'), 'config'), 'PART_LINES=1\n');
  const page = await b.call('wake', { name: 'shared-notes' });
  assert.deepEqual(Object.keys(page.next), ['name', 'part', 'snapshot', 'digest', 'wakeLines']);
  const rest = await b.call('wake', page.next);
  assert.equal(rest.awake, true);
  assert.equal(rest.machine, '甲机');
});

test('同名本多台持有报 name_conflict 并列出各台；在放弃机写进 disabledNames 后重新发现即收敛', async t => {
  const [a, b] = await space(t, ['甲', '乙']);
  await a.call('create', { name: 'dup' });
  await a.call('note', { name: 'dup', text: '甲的历史' });
  // 乙在断开时各自建了一本（绕过发现，模拟旧库认领或离线期间的新建）。
  await service.note({ name: 'dup', stateDir: b.state, settings: { wakeLines: 96 }, create: true }, { text: '乙的历史' });
  for (const node of [a, b]) {
    await assert.rejects(node.call('wake', { name: 'dup' }), { code: 'name_conflict', effects: 'none', message: /2 台机器启用（本机（[甲乙]机）、[甲乙]机）.*memory\.disabledNames/ });
    await assert.rejects(node.call('note', { name: 'dup', text: '不混写' }), { code: 'name_conflict' });
  }
  assert.deepEqual((await a.call('list')).books, [{ name: 'dup', state: 'conflict', holders: [{ machine: '甲机', machineId: 'm1', total: 1 }, { machine: '乙机', machineId: 'm2', total: 1 }] }]);
  await b.settings({ 'memory.disabledNames': [{ name: 'dup' }] });
  assert.match((await a.call('wake', { name: 'dup' })).text, /甲的历史/);
  const fromB = await b.call('wake', { name: 'dup' });
  assert.equal(fromB.machine, '甲机');
  assert.doesNotMatch(fromB.text, /乙的历史/);
  assert.match(readFileSync(join(b.book('dup'), 'LOG.txt'), 'utf8'), /乙的历史/);
  assert.deepEqual((await b.call('list')).books, [{ name: 'dup', state: 'ready', holders: [{ machine: '甲机', machineId: 'm1', total: 1 }] }]);
  // 本机停用而别处没有：报 name_disabled，create 也拒绝。
  await b.settings({ 'memory.disabledNames': [{ name: 'dup' }, { name: 'only-b' }, { name: 'Bad-Row' }, 'raw-string'] });
  await service.create({ name: 'only-b', stateDir: b.state, settings: { wakeLines: 96 } });
  await assert.rejects(b.call('wake', { name: 'only-b' }), { code: 'name_disabled', message: /memory\.disabledNames/ });
  await assert.rejects(b.call('create', { name: 'only-b' }), { code: 'name_disabled' });
  await assert.rejects(a.call('wake', { name: 'only-b' }), { code: 'book_not_found' });
});

test('问不到的机器：没找到持有机报 discovery_incomplete，上次知道的持有机断线报 holder_offline，写请求发出后断线 effects 为 unknown；新建要求问遍每台', async t => {
  const [a, b, c] = await space(t, ['甲', '乙', '丙']);
  await a.call('create', { name: 'on-a' });
  await b.call('create', { name: 'on-b' });
  assert.equal((await b.call('wake', { name: 'on-a' })).machine, '甲机');
  a.down = true;
  await assert.rejects(b.call('wake', { name: 'on-a' }), { code: 'holder_offline', effects: 'none', message: /甲机.*这次没有读写/ });
  await assert.rejects(c.call('wake', { name: 'on-a' }), { code: 'discovery_incomplete', effects: 'none', message: /甲机 现在问不到/ });
  await assert.rejects(b.call('create', { name: 'fresh' }), { code: 'discovery_incomplete' });
  declare(c.repo, 'declared-new');
  c.workspace(c.repo);
  await assert.rejects(c.call('note', { text: '新建要求问遍每台' }), { code: 'discovery_incomplete' });
  assert.deepEqual(readdirSync(c.state), []);
  // 已找到唯一一台持有的读写照常（本机的、在线别台的）。
  assert.equal((await b.call('note', { name: 'on-b', text: '本机的照常' })).id, 0);
  assert.equal((await c.call('wake', { name: 'on-b' })).machine, '乙机');
  assert.deepEqual(await c.call('list'), { books: [{ name: 'on-b', state: 'ready', holders: [{ machine: '乙机', machineId: 'm2', total: 1 }] }],
    complete: false, unavailable: [{ machine: '甲机', machineId: 'm1' }] });
  a.down = false;
  // 写请求发出后断线：结果未知。
  a.cut = body => body.action === 'note';
  await assert.rejects(b.call('note', { name: 'on-a', text: '断线的写' }), { code: 'holder_offline', effects: 'unknown', message: /是否生效未知/ });
  a.cut = null;
  assert.equal((await c.call('note', { text: '问遍了就能建' })).name, 'declared-new');
  assert.deepEqual(readdirSync(join(c.state, 'memories')), ['declared-new']);
});

test('私有流持有端：只收空间里本插件后端的请求；好友、客户端、别的插件、陌生机器、别的记录、坏请求一律拒绝；停用的名字不存在', async t => {
  const [a, b] = await space(t, ['甲', '乙']);
  await a.call('create', { name: 'kept' });
  await a.call('create', { name: 'hidden' });
  const ok = { machine: b.id, plugin: 'memory', role: 'backend' };
  const read = async response => ({ status: response.status, body: await response.json(), cache: response.headers.get('cache-control') });
  assert.deepEqual(await read(await a.peer({ action: 'probe', name: 'kept' }, ok)), { status: 200, body: { result: { total: 0 } }, cache: 'no-store' });
  for (const caller of [{ ...ok, plugin: 'other' }, { ...ok, plugin: undefined }, { ...ok, machine: 'stranger' }, { ...ok, machine: a.id }, { ...ok, role: 'client' },
    { friend: { author: 'ed25519:x', channel: 'link:1', scope: 's' } }, { local: true, plugin: 'memory' }, { ...ok, machine: undefined }]) {
    const { status, body } = await read(await a.peer({ action: 'list' }, caller));
    assert.equal(status, 403, JSON.stringify(caller));
    assert.equal(body.error.code, 'forbidden');
    assert.doesNotMatch(JSON.stringify(body), /kept|hidden/);
  }
  assert.equal((await a.peer({ action: 'list' }, ok, { kind: ENGINE, id: 'engine-m2' })).status, 403);
  for (const body of ['{坏的', '[]', { action: 'forget', name: 'kept', input: { block: '0-1' } }, { action: 'create', name: 'x' }, { action: 'probe', name: 'Bad' },
    { action: 'probe' }, { action: 'list', name: 'kept' }, { action: 'wake', name: 'kept', input: {}, machine: 'm9' }]) {
    assert.equal((await a.peer(body, ok)).status, 400, JSON.stringify(body));
  }
  assert.equal((await a.peer(JSON.stringify({ action: 'probe', name: 'kept', pad: 'x'.repeat(70 * 1024) }), ok)).status, 413);
  await a.settings({ 'memory.disabledNames': [{ name: 'hidden' }] });
  assert.deepEqual((await read(await a.peer({ action: 'probe', name: 'hidden' }, ok))).body, { result: { total: null } });
  assert.deepEqual((await read(await a.peer({ action: 'list' }, ok))).body, { result: { books: [{ name: 'kept', total: 0 }] } });
  assert.equal((await read(await a.peer({ action: 'wake', name: 'hidden', input: {} }, ok))).body.error.code, 'book_not_found');
  assert.equal((await read(await a.peer({ action: 'wake', name: 'kept', input: { target: 'x' } }, ok))).body.error.code, 'invalid_argument');
});

test('别台转来的 recall 受匹配时间预算约束，灾难性回溯以 recall_too_costly 中止', async t => {
  const [a, b] = await space(t, ['甲', '乙'], { regexMs: 5 });
  const ctx = { name: 'slow', stateDir: a.state, settings: { wakeLines: 96 }, create: true };
  for (let i = 0; i < 40; i++) await service.note(ctx, { text: `${'a'.repeat(28)}!` });
  assert.equal((await a.call('recall', { name: 'slow', pattern: '^#0 ' })).matches, 1);
  await assert.rejects(b.call('recall', { name: 'slow', pattern: '(a+)+$' }), { code: 'recall_too_costly' });
});

test('create 先查全空间：本机停用了同名本而别台唯一持有时返回别台的归属；空间里也没有别的持有机才报 name_disabled', async t => {
  const [a, b] = await space(t, ['甲', '乙']);
  await a.call('create', { name: 'dup' });
  await service.create({ name: 'dup', stateDir: b.state, settings: { wakeLines: 96 } });
  await assert.rejects(b.call('create', { name: 'dup' }), { code: 'name_conflict' });
  await b.settings({ 'memory.disabledNames': [{ name: 'dup' }] });
  assert.deepEqual(await b.call('create', { name: 'dup' }), { name: 'dup', created: false, machine: '甲机', machineId: 'm1', total: 0 });
  await a.settings({ 'memory.disabledNames': [{ name: 'dup' }] });
  await assert.rejects(b.call('create', { name: 'dup' }), { code: 'name_disabled', message: /空间里也没有别的机器持有它/ });
  assert.equal(readFileSync(join(b.book('dup'), 'LOG.txt')).length, 0);
});

test('已知持有机离线时报 holder_offline：别台冒出的同名副本不接手读写，但这次探到的它也记下', async t => {
  const [a, b, c] = await space(t, ['甲', '乙', '丙']);
  await a.call('create', { name: 'kept' });
  await a.call('note', { name: 'kept', text: '甲的历史' });
  assert.equal((await c.call('wake', { name: 'kept' })).machine, '甲机');
  await service.create({ name: 'kept', stateDir: b.state, settings: { wakeLines: 96 } });
  const copy = readFileSync(join(b.book('kept'), 'LOG.txt'));
  a.down = true;
  await assert.rejects(c.call('note', { name: 'kept', text: '不能写到乙' }), { code: 'holder_offline', effects: 'none', message: /记忆本 kept 在 甲机/ });
  await assert.rejects(c.call('wake', { name: 'kept' }), { code: 'holder_offline', effects: 'none' });
  assert.deepEqual(readFileSync(join(b.book('kept'), 'LOG.txt')), copy);
  // 甲乙都记下了：甲回来、乙断开时也不读甲那一本；都在线即是冲突。
  a.down = false;
  b.down = true;
  await assert.rejects(c.call('wake', { name: 'kept' }), { code: 'holder_offline', message: /记忆本 kept 在 乙机/ });
  b.down = false;
  await assert.rejects(c.call('wake', { name: 'kept' }), { code: 'name_conflict' });
});

test('因已知持有机离线被拒的那次探查也记下新冒出的持有机：两台交替离线都报 holder_offline，不写剩下那台', async t => {
  const [a, b, c] = await space(t, ['甲', '乙', '丙']);
  await b.call('create', { name: 'kept' });
  await b.call('note', { name: 'kept', text: '乙的历史' });
  assert.equal((await c.call('wake', { name: 'kept' })).machine, '乙机');
  b.down = true;
  await service.create({ name: 'kept', stateDir: a.state, settings: { wakeLines: 96 } });
  await assert.rejects(c.call('wake', { name: 'kept' }), { code: 'holder_offline', message: /记忆本 kept 在 乙机/ });
  const copy = readFileSync(join(b.book('kept'), 'LOG.txt'));
  a.down = true;
  b.down = false;
  await assert.rejects(c.call('note', { name: 'kept', text: '不能写到乙' }), { code: 'holder_offline', effects: 'none', message: /记忆本 kept 在 甲机/ });
  await assert.rejects(c.call('wake', { name: 'kept' }), { code: 'holder_offline', effects: 'none' });
  assert.deepEqual(readFileSync(join(b.book('kept'), 'LOG.txt')), copy);
});

test('先发起、后返回的旧 list 不抹掉较新探查记下的持有机', async t => {
  const [a, b, c] = await space(t, ['甲', '乙', '丙', '丁']);
  await a.call('create', { name: 'dup' });
  await service.create({ name: 'dup', stateDir: b.state, settings: { wakeLines: 96 } });
  await b.settings({ 'memory.disabledNames': [{ name: 'dup' }] });
  // 丙的 list：乙停用时答了空清单，丁那一路卡住不返回。
  let answered, release;
  const fromB = new Promise(resolve => { answered = resolve; }), stuck = new Promise(resolve => { release = resolve; });
  const open = c.host.coda.openStream;
  c.host.coda.openStream = async (ref, name, options) => {
    const listing = JSON.parse(options.body).action === 'list';
    if (listing && ref.id === 'engine-m4') await stuck;
    const response = await open(ref, name, options);
    if (listing && ref.id === 'engine-m2') answered();
    return response;
  };
  const listing = c.call('list');
  await fromB;
  await b.settings({ 'memory.disabledNames': [] });
  await assert.rejects(c.call('wake', { name: 'dup' }), { code: 'name_conflict' });
  release();
  await listing;
  const before = readFileSync(join(a.book('dup'), 'LOG.txt'));
  b.down = true;
  await assert.rejects(c.call('note', { name: 'dup', text: '不能只写到甲' }), { code: 'holder_offline', effects: 'none', message: /记忆本 dup 在 乙机/ });
  await assert.rejects(c.call('wake', { name: 'dup' }), { code: 'holder_offline', effects: 'none' });
  assert.deepEqual(readFileSync(join(a.book('dup'), 'LOG.txt')), before);
});

test('还没建立别台节点记录的监听时一律阻断：本机有同名本也报 discovery_incomplete', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  const [a] = await space(t, ['甲', '乙'], { prepare: node => {
    if (node.id !== 'm1') return;
    const watch = node.host.coda.watch.bind(node.host.coda);
    node.host.coda.watch = async (kind, ...rest) => {
      if (kind === ENGINE) throw new Error('宿主拒绝监听');
      return watch(kind, ...rest);
    };
  } });
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /读不到别台的研究记忆记录/);
  await service.create({ name: 'local-only', stateDir: a.state, settings: { wakeLines: 96 } });
  for (const [operation, input] of [['wake', {}], ['note', { text: '不放行' }], ['recall', { pattern: '.' }]]) {
    await assert.rejects(a.call(operation, { name: 'local-only', ...input }), { code: 'discovery_incomplete', effects: 'none' });
  }
  assert.equal(readFileSync(join(a.book('local-only'), 'LOG.txt')).length, 0);
  assert.equal((await a.call('list')).complete, false);
});

test('无关机器离线不阻断唯一在线持有机；它上线后也持有同名本就报 name_conflict 停写', async t => {
  const [a, b, c] = await space(t, ['甲', '乙', '丙']);
  await a.call('create', { name: 'solo' });
  c.down = true;
  assert.equal((await a.call('note', { name: 'solo', text: '本机照常' })).id, 0);
  assert.equal((await b.call('note', { name: 'solo', text: '转给甲照常' })).id, 1);
  assert.equal((await b.call('wake', { name: 'solo' })).machine, '甲机');
  await service.create({ name: 'solo', stateDir: c.state, settings: { wakeLines: 96 } });
  c.down = false;
  for (const node of [a, b]) await assert.rejects(node.call('note', { name: 'solo', text: '停写' }), { code: 'name_conflict' });
  assert.equal(readFileSync(join(a.book('solo'), 'LOG.txt')).length, 2 * LOG_REC);
});

for (const via of ['wake', 'list']) {
  test(`经 ${via} 观测到的同名冲突在其中一台离线后仍阻断（holder_offline）；那台上线并停用后收敛到剩下的一份`, async t => {
    const [a, b, c] = await space(t, ['甲', '乙', '丙']);
    await a.call('create', { name: 'dup' });
    await a.call('note', { name: 'dup', text: '甲的历史' });
    await service.note({ name: 'dup', stateDir: b.state, settings: { wakeLines: 96 }, create: true }, { text: '乙的历史' });
    if (via === 'wake') await assert.rejects(c.call('wake', { name: 'dup' }), { code: 'name_conflict' });
    else assert.equal((await c.call('list')).books[0].state, 'conflict');
    const logs = () => [a, b].map(node => readFileSync(join(node.book('dup'), 'LOG.txt')));
    const before = logs();
    b.down = true;
    await assert.rejects(c.call('note', { name: 'dup', text: '不能只写到甲' }), { code: 'holder_offline', effects: 'none', message: /记忆本 dup 在 乙机/ });
    await assert.rejects(c.call('wake', { name: 'dup' }), { code: 'holder_offline', effects: 'none' });
    assert.deepEqual(logs(), before);
    b.down = false;
    await b.settings({ 'memory.disabledNames': [{ name: 'dup' }] });
    assert.equal((await c.call('note', { name: 'dup', text: '收敛后写甲' })).id, 1);
    const woken = await c.call('wake', { name: 'dup' });
    assert.equal(woken.machine, '甲机');
    assert.match(woken.text, /收敛后写甲/);
    assert.deepEqual(readFileSync(join(b.book('dup'), 'LOG.txt')), before[1]);
  });
}

test('较新的完整 list 已确认某台没有的名字（缓存里原本没有），先发起、后返回的旧 list 不把它加回来', async t => {
  const [a, b, c] = await space(t, ['甲', '乙', '丙', '丁']);
  await a.call('create', { name: 'dup' });
  await service.create({ name: 'dup', stateDir: b.state, settings: { wakeLines: 96 } });
  // 丙的第 1 次 list：乙答了含 dup 的清单，丁那一路卡住不返回；第 2 次 list 里甲在乙之后才应答。
  const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
  const fromB = [null, deferred(), deferred()], stuck = deferred(), open = c.host.coda.openStream;
  let round = 0;
  c.host.coda.openStream = async (ref, name, options) => {
    const at = JSON.parse(options.body).action === 'list' ? round : 0;
    if (at === 1 && ref.id === 'engine-m4') await stuck.promise;
    if (at === 2 && ref.id === 'engine-m1') await fromB[2].promise;
    const response = await open(ref, name, options);
    if (at && ref.id === 'engine-m2') fromB[at].resolve();
    return response;
  };
  round = 1;
  const older = c.call('list');
  await fromB[1].promise;
  await b.settings({ 'memory.disabledNames': [{ name: 'dup' }] });
  round = 2;
  const newer = c.call('list');
  assert.deepEqual((await newer).books.map(book => book.holders.map(holder => holder.machine)), [['甲机']]);
  stuck.resolve();
  await older;
  b.down = true;
  assert.equal((await c.call('note', { name: 'dup', text: '写到甲' })).id, 0);
  assert.equal((await c.call('wake', { name: 'dup' })).machine, '甲机');
});

test('在线持有机报存储或配置错误时阻断选路：不当作问不到、不转写进另一台同名本', async t => {
  const [a, b, c] = await space(t, ['甲', '乙', '丙']);
  for (const node of [a, b]) await service.note({ name: 'dup', stateDir: node.state, settings: { wakeLines: 96 }, create: true }, { text: `${node.name}的历史` });
  writeFileSync(join(a.book('dup'), 'config'), 'NOT_A_KNOB=1\n');
  declare(c.repo, 'dup');
  c.workspace(c.repo);
  const before = readFileSync(join(b.book('dup'), 'LOG.txt'));
  await assert.rejects(c.call('note', { name: 'dup', text: '不能转写进乙' }), { code: 'config_invalid', effects: 'none', message: /甲机.*dup.*唯一归属/ });
  await assert.rejects(c.call('wake', { name: 'dup' }), { code: 'config_invalid', effects: 'none' });
  assert.deepEqual(readFileSync(join(b.book('dup'), 'LOG.txt')), before);
  assert.deepEqual(readdirSync(c.state), []);
  // list 不被单台损坏打断：那台列为 unavailable。
  const listed = await c.call('list');
  assert.equal(listed.complete, false);
  assert.deepEqual(listed.unavailable, [{ machine: '甲机', machineId: 'm1' }]);
});

test('已声明的本在续页期间消失：带续页状态的旧 wake 报 book_not_found，不当成空本', async t => {
  const [a, , c] = await space(t, ['甲', '乙', '丙']);
  await a.call('create', { name: 'paged' });
  for (const text of ['第一条', '第二条', '第三条']) await a.call('note', { name: 'paged', text });
  writeFileSync(join(a.book('paged'), 'config'), 'PART_LINES=1\n');
  declare(c.repo, 'paged');
  c.workspace(c.repo);
  const first = await c.call('wake', { name: 'paged' });
  assert.ok(first.next);
  await a.settings({ 'memory.disabledNames': [{ name: 'paged' }] });
  await assert.rejects(c.call('wake', first.next), { code: 'book_not_found', effects: 'none', message: /续页期间/ });
  assert.equal((await c.call('wake', { name: 'paged' })).total, 0);
});

test('机器 watch 未送达时回退核实的本机 ID 绑定到 digest：watch 稍后送达同一 ID 续页照常，不同持有机的 digest 不同', async t => {
  const deliver = new Map();
  const [a, b, c] = await space(t, ['甲', '乙', '丙'], { prepare: node => {
    if (node.id === 'm3') return;
    const watch = node.host.coda.watch.bind(node.host.coda);
    node.host.coda.watch = async (kind, ...rest) => {
      if (kind !== MACHINE) return watch(kind, ...rest);
      deliver.set(node.id, () => watch(kind, ...rest));
      return { dispose() {} };
    };
  } });
  const now = new Date('2026-01-02T03:04:05Z');
  for (const node of [a, b]) {
    for (const text of ['第一条', '第二条', '第三条']) await service.note({ name: 'paged', stateDir: node.state, settings: { wakeLines: 96 }, create: true, now }, { text });
    writeFileSync(join(node.book('paged'), 'config'), 'PART_LINES=1\n');
  }
  await b.settings({ 'memory.disabledNames': [{ name: 'paged' }] });
  // 先经私有流（甲还没被公开入口调过），再经甲的公开入口。
  const forwarded = await c.call('wake', { name: 'paged' });
  assert.equal(forwarded.machineId, 'm1');
  const local = await a.call('wake', { name: 'paged' });
  assert.equal(local.machineId, 'm1');
  assert.equal(local.next.digest, forwarded.next.digest);
  await deliver.get('m1')();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await c.call('wake', forwarded.next)).part, 2);
  assert.equal((await a.call('wake', local.next)).part, 2);
  await a.settings({ 'memory.disabledNames': [{ name: 'paged' }] });
  await b.settings({ 'memory.disabledNames': [] });
  const other = await b.call('wake', { name: 'paged' });
  assert.equal(other.machineId, 'm2');
  assert.equal(other.text, local.text);
  assert.notEqual(other.next.digest, local.next.digest);
});

test('节点监听首次建立失败后，下次按名操作自动重试，宿主恢复即发现远端持有机', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  let broken = true;
  const [a, b] = await space(t, ['甲', '乙'], { prepare: node => {
    if (node.id !== 'm1') return;
    const watch = node.host.coda.watch.bind(node.host.coda);
    node.host.coda.watch = async (kind, ...rest) => {
      if (kind === ENGINE && broken) throw new Error('宿主拒绝监听');
      return watch(kind, ...rest);
    };
  } });
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /读不到别台的研究记忆记录/);
  await service.create({ name: 'remote-book', stateDir: b.state, settings: { wakeLines: 96 } });
  await assert.rejects(a.call('wake', { name: 'remote-book' }), { code: 'discovery_incomplete', effects: 'none' });
  broken = false;
  assert.equal((await a.call('wake', { name: 'remote-book' })).machine, '乙机');
  assert.equal((await a.call('list')).complete, true);
});

test('持有机核实不到本机 ID 时远程 wake 报 service_unavailable、不签发 next；恢复后签发的 next 续到第 2 页', async t => {
  let deliver;
  const [a, , c] = await space(t, ['甲', '乙', '丙'], { prepare: node => {
    if (node.id !== 'm1') return;
    const watch = node.host.coda.watch.bind(node.host.coda);
    node.host.coda.watch = async (kind, ...rest) => {
      if (kind !== MACHINE) return watch(kind, ...rest);
      deliver = () => watch(kind, ...rest);
      return { dispose() {} };
    };
  } });
  for (const text of ['第一条', '第二条', '第三条']) await service.note({ name: 'paged', stateDir: a.state, settings: { wakeLines: 96 }, create: true }, { text });
  writeFileSync(join(a.book('paged'), 'config'), 'PART_LINES=1\n');
  const list = a.host.coda.list.bind(a.host.coda);
  let failing = true;
  a.host.coda.list = async (kind, ...rest) => {
    if (kind === MACHINE && failing) throw new Error('宿主读取失败');
    return list(kind, ...rest);
  };
  await assert.rejects(c.call('wake', { name: 'paged' }), { code: 'service_unavailable', effects: 'none', message: /无法核实本机身份/ });
  failing = false;
  const first = await c.call('wake', { name: 'paged' });
  assert.ok(first.next);
  await deliver();
  await new Promise(resolve => setImmediate(resolve));
  const second = await c.call('wake', first.next);
  assert.equal(second.part, 2);
  assert.equal(second.machineId, 'm1');
});

test('持有机核实不到本机 ID 时，经私有流 wake 已停用的本仍报 book_not_found', async t => {
  const [a, b] = await space(t, ['甲', '乙'], { prepare: node => {
    if (node.id !== 'm1') return;
    const watch = node.host.coda.watch.bind(node.host.coda);
    node.host.coda.watch = async (kind, ...rest) => kind === MACHINE ? { dispose() {} } : watch(kind, ...rest);
  } });
  await service.create({ name: 'hidden', stateDir: a.state, settings: { wakeLines: 96 } });
  await a.settings({ 'memory.disabledNames': [{ name: 'hidden' }] });
  const list = a.host.coda.list.bind(a.host.coda);
  a.host.coda.list = async (kind, ...rest) => {
    if (kind === MACHINE) throw new Error('宿主读取失败');
    return list(kind, ...rest);
  };
  const response = await a.peer({ action: 'wake', name: 'hidden', input: {} }, { machine: b.id, plugin: 'memory', role: 'backend' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).error.code, 'book_not_found');
});
