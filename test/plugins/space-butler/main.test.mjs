// 空间管家的模块（Coda 的 docs/plugins.md「插件宿主」）：本机的设置、管家目录的定位与一键准备、控制面待签数（0 与未知分开）、
// 管家目录里近期的根会话与运行态，都从假宿主的记录里读出，推给打开的浮窗。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activate, deactivate } from '../../../plugins/space-butler/main.mjs';

// `on`：这个目录里生效的插件，只给假宿主的 `plugin-contributions` 用；目录记录本身看不出来。
const project = (id, name, { provider = 'empty', on = [] } = {}) => ({ id, on, spec: { name, provider, tags: [], disabledPlugins: [] }, status: {} });
const BOTH = ['control', 'space-butler'];
const ON = { control: { enabled: true }, 'space-butler': { enabled: true } };
// Level 36 交给插件的 coda/thread@1 条目就是这些键：没有 createdAt、creationSequence，排序只能看 `threads` 的侧栏顺序。
const thread = (id, projectId, { title = id, archived = false, parent } = {}) => ({
  owner: 'me', location: 'here', id, plugin: null, local: true, labels: {}, version: 1,
  spec: { project: projectId, ...(parent ? { parent: { kind: 'coda/thread@1', id: parent } } : {}) }, status: { title, archived } });
const proposal = (id, input = {}, extra = {}) => ({ id, machine: 'm1', record: 'm1', kind: 'coda/machine@1', operation: 'create-project', state: 'pending',
  input: { provider: 'empty', name: '空间管家', plugins: ON, ...input }, ...extra });
const GOOD = project('p1', '管家', { on: BOTH });

// live：`threads` 初始回放的会话 ID，侧栏从新到旧，在 watch 返回前依次投递。
function host({ projects = [], threads = [], live = threads.map(entry => entry.id), settings = {}, count = 0, actions = [], pages, invoke } = {}) {
  const records = { 'coda/project@1': new Map(projects.map(entry => [entry.id, entry])), 'coda/thread@1': new Map(threads.map(entry => [entry.id, entry])) };
  const watchers = new Map(), changes = [], calls = [], disposed = [], inspected = [];
  let views, onSettings, value = settings, countResult = count, queue = actions, listFailure = null, inspectFailure = null, held = null;
  const effective = new Map(projects.map(entry => [entry.id, entry.on]));
  const coda = {
    views: { register: (id, provider) => { assert.equal(id, 'butler'); views = provider; } },
    settings: { get: async () => value, onChange: fn => { onSettings = fn; return { dispose: () => disposed.push('settings') }; } },
    list: async (kind, options) => {
      assert.deepEqual(options, { scope: 'local' });
      if (kind === 'coda/project@1' && listFailure) throw listFailure;
      return kind === 'coda/control@1' ? [{ id: 'm1' }] : [...records[kind].values()];
    },
    watch: async (name, fn, options) => {
      if (name !== 'threads') assert.deepEqual(options, { scope: 'local' });
      watchers.set(name, fn);
      if (name === 'threads') for (const id of live) fn({ type: 'ADDED', id, object: { id, title: '' } });
      return { dispose: () => disposed.push(name) };
    },
    query: async (ref, operation, input) => {
      assert.deepEqual(ref, { kind: 'coda/control@1', id: 'm1' });
      if (operation === 'pending-count') { assert.deepEqual(input, {}); if (countResult instanceof Error) throw countResult; return countResult; }
      if (operation === 'query') {
        const { id, ...rest } = input;
        assert.deepEqual(rest, { kind: 'coda/project@1', operation: 'plugin-contributions' });
        inspected.push(id);
        if (inspectFailure) throw inspectFailure;
        const answer = { result: { plugins: effective.get(id).map(plugin => ({ plugin })), skills: [] } };
        if (held) await new Promise(resolve => held.push(resolve));
        return answer;
      }
      assert.equal(operation, 'actions');
      if (queue instanceof Error) throw queue;
      if (pages) { const at = Number(input.cursor ?? 0); return { actions: pages[at], ...(at + 1 < pages.length ? { next: String(at + 1) } : {}) }; }
      assert.deepEqual(input, { state: 'pending' });
      return { actions: typeof queue === 'function' ? await queue() : queue };
    },
    call: async (ref, operation, input) => { calls.push({ ref, operation, input }); return invoke ? invoke() : { actionId: 'a1', state: 'pending' }; },
  };
  const open = () => {
    const page = { got: [], tell: null, close: null };
    views.open({ postMessage: message => page.got.push(message), onMessage: fn => { page.tell = fn; }, onClose: fn => { page.close = fn; } });
    return page;
  };
  return {
    coda, open, calls, disposed, changes, inspected,
    // 只改环境里的插件开关：目录记录不动。
    toggle: (id, on) => { effective.set(id, on); },
    failInspect: error => { inspectFailure = error; },
    // 从现在起每次查询都停住，按发出的次序各有一个放行的函数。
    holdInspect: () => held = [],
    watched: (name, event) => watchers.get(name)(event),
    setting: next => { value = next; onSettings(next); },
    count: next => { countResult = next; },
    queue: next => { queue = next; },
    failList: error => { listFailure = error; },
    put: (kind, entry) => {
      records[kind].set(entry.id, entry);
      if (kind === 'coda/project@1') effective.set(entry.id, entry.on);
      watchers.get(kind)({ type: 'ADDED', id: entry.id, entry });
    },
  };
}
const started = async (options, t) => {
  const h = host(options);
  t.after(deactivate);
  await activate(h.coda);
  const page = h.open();
  page.tell({ type: 'hello' });
  return { h, page, state: () => page.got.filter(m => m.type === 'state').at(-1) };
};
const tick = () => new Promise(resolve => setImmediate(resolve));

test('settings are normalised and a change is pushed', async t => {
  const { h, state } = await started({ settings: { 'space-butler.agent': {}, 'space-butler.character': 'bogus', 'space-butler.project': '  ' } }, t);
  assert.equal(state().agent, null);
  assert.equal(state().character, 'pina');
  h.setting({ 'space-butler.agent': { agent: 'codex' }, 'space-butler.character': 'lumi', 'space-butler.project': ' p1 ' });
  assert.deepEqual(state().agent, { agent: 'codex' });
  assert.equal(state().character, 'lumi');
  assert.equal(state().project.staleProjectId, 'p1', 'the setting is trimmed');
});

test('a configured directory is chosen, and told when the control plugin is off there', async t => {
  const bare = project('p2', '随便', { provider: 'path' });
  const { h, state } = await started({ projects: [GOOD, bare], settings: { 'space-butler.project': 'p1' } }, t);
  assert.deepEqual(state().project, { status: 'ready', id: 'p1', name: '管家', missingControl: false });
  h.setting({ 'space-butler.project': 'p2' });
  await tick();
  assert.deepEqual(state().project, { status: 'ready', id: 'p2', name: '随便', missingControl: true }, 'a path directory is asked too once it is configured');
});

test('a configured directory that is gone falls back to the only qualified one, keeping a hint', async t => {
  const other = project('p3', '别的', { on: ['control'] });
  const { state } = await started({ projects: [GOOD, other], settings: { 'space-butler.project': 'gone' } }, t);
  assert.deepEqual(state().project, { status: 'ready', id: 'p1', name: '管家', missingControl: false, staleProjectId: 'gone' });
});

test('a configured directory that is gone with nothing to fall back to is missing, and prepare proposes one', async t => {
  const { h, page, state } = await started({ projects: [project('p9', '别的', { on: ['control'] })], settings: { 'space-butler.project': 'gone' } }, t);
  assert.deepEqual(state().project, { status: 'missing', staleProjectId: 'gone' });
  page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.equal(h.calls.length, 1);
  assert.deepEqual(page.got.at(-1), { type: 'prepared', request: 7, ok: true, status: 'pending', actionId: 'a1' });
});

test('with nothing configured only an empty directory with both plugins on is found, whatever its name', async t => {
  const half = project('p2', '空间管家', { on: ['control'] });
  const other = project('p3', '关了', { on: ['space-butler'] });
  const path = project('p4', '路径', { provider: 'path', on: BOTH });
  const { h, state } = await started({ projects: [half, other, path, GOOD] }, t);
  assert.equal(state().project.id, 'p1');
  assert.deepEqual(h.inspected.sort(), ['p1', 'p2', 'p3'], 'only the empty directories are asked');
});

test('a directory is asked again when its record moves or a panel is opened, and at no other time', async t => {
  const bare = project('p2', '随便');
  const { h, page, state } = await started({ projects: [bare] }, t);
  assert.deepEqual(h.inspected, ['p2']);
  h.toggle('p2', BOTH);
  h.watched('coda/control@1', { type: 'MODIFIED', id: 'm1' });
  h.put('coda/thread@1', thread('t1', 'p2'));
  page.tell({ type: 'hello' });
  await tick();
  assert.deepEqual(h.inspected, ['p2']);
  assert.equal(state().project.status, 'missing');
  page.tell({ type: 'refresh' });
  await tick();
  assert.deepEqual(h.inspected, ['p2', 'p2']);
  assert.equal(state().project.id, 'p2');
  h.put('coda/project@1', project('p3', '新的'));
  await tick();
  assert.deepEqual(h.inspected, ['p2', 'p2', 'p3'], 'only the one that moved');
});

const BUSY = () => Object.assign(new Error('忙'), { code: 'busy' });
const UNREAD = { ok: false, status: 'error', error: { code: 'busy', message: '读不到目录里生效的插件：忙' } };

test('a directory whose latest read failed is said to be unread, not missing, and nothing is proposed until it is read', async t => {
  const { h, page, state } = await started({ projects: [GOOD] }, t);
  h.failInspect(BUSY());
  page.tell({ type: 'refresh', request: 3 });
  await tick();
  assert.deepEqual([state().project, state().request], [{ status: 'unknown', message: '忙' }, 3]);
  page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.deepEqual(page.got.filter(m => m.type === 'prepared').at(-1), { type: 'prepared', request: 7, ...UNREAD });
  assert.equal(h.calls.length, 0);
  h.failInspect(null);
  page.tell({ type: 'refresh', request: 4 });
  await tick();
  assert.deepEqual([state().project.id, state().request], ['p1', 4]);
});

test('the first survey failing says unread, not missing', async t => {
  const blind = host({ projects: [GOOD] });
  t.after(deactivate);
  blind.failInspect(BUSY());
  await activate(blind.coda);
  const page = blind.open();
  page.tell({ type: 'hello' });
  assert.equal(page.got.at(-1).project.status, 'unknown');
});

test('a read that fails while prepare looks at the queue stops the proposal', async t => {
  const { h, page } = await started({ projects: [project('p2', '随便')] }, t);
  h.queue(() => {
    h.failInspect(BUSY());
    h.put('coda/project@1', project('p5', '刚冒出来的', { on: BOTH }));
    return [];
  });
  page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  await tick();
  assert.deepEqual(page.got.filter(m => m.type === 'prepared').at(-1), { type: 'prepared', request: 7, ...UNREAD });
  assert.equal(h.calls.length, 0);
});

test('a read replaced by a newer one is not answered from the old one: prepare and a tap wait for the newest', async t => {
  const bare = project('p1', '管家');
  const { h, page, state } = await started({ projects: [bare] }, t);
  let reads;
  h.queue(() => { reads = h.holdInspect(); h.put('coda/project@1', GOOD); return []; });
  page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  h.put('coda/project@1', GOOD);
  reads[0]();
  await tick();
  assert.equal(reads.length, 2);
  assert.deepEqual([h.calls.length, page.got.filter(m => m.type === 'prepared')], [0, []], 'the newest read is still out');
  reads[1]();
  await tick();
  assert.equal(page.got.filter(m => m.type === 'prepared').at(-1).status, 'exists');
  assert.equal(h.calls.length, 0);

  page.tell({ type: 'refresh', request: 8 });
  h.put('coda/project@1', bare);
  reads[2]();
  await tick();
  assert.equal(state().request, undefined, 'the tap is not answered with what was replaced');
  reads[3]();
  await tick();
  assert.deepEqual([state().project.status, state().request], ['missing', 8]);
});

test('the newest read is shown as soon as it is back, whatever older one is still out', async t => {
  const { h, state } = await started({ projects: [GOOD] }, t), reads = h.holdInspect();
  h.put('coda/project@1', GOOD);
  h.put('coda/project@1', project('p1', '管家'));
  reads[1]();
  await tick();
  assert.equal(state().project.status, 'missing');
  reads[0]();
  await tick();
  assert.equal(state().project.status, 'missing');
});

test('several candidates are listed, and the one the user picks is used', async t => {
  const other = project('p2', '管家二', { on: BOTH });
  const { page, state } = await started({ projects: [GOOD, other] }, t);
  assert.deepEqual(state().project, { status: 'ambiguous', candidates: [{ id: 'p1', name: '管家' }, { id: 'p2', name: '管家二' }] });
  page.tell({ type: 'selectProject', id: 'nope' });
  assert.equal(state().project.status, 'ambiguous');
  page.tell({ type: 'selectProject', id: 'p2' });
  assert.equal(state().project.id, 'p2');
});

test('no directory is missing', async t => {
  const { state } = await started({ projects: [project('p9', '别的', { on: ['control'] })] }, t);
  assert.deepEqual(state().project, { status: 'missing' });
});

test('prepare proposes the directory once, and the approved directory turns it ready', async t => {
  const { h, page, state } = await started({}, t);
  const prepared = () => page.got.filter(m => m.type === 'prepared').at(-1);
  page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.deepEqual(h.calls, [{ ref: { kind: 'coda/control@1', id: 'm1' }, operation: 'invoke', input: {
    kind: 'coda/machine@1', id: 'm1', operation: 'create-project', input: { provider: 'empty', name: '空间管家', plugins: ON },
    reason: '准备一个可使用控制面工具的管家会话目录' } }]);
  assert.deepEqual(prepared(), { type: 'prepared', request: 7, ok: true, status: 'pending', actionId: 'a1' });
  h.queue([proposal('a1')]);
  page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.equal(h.calls.length, 1, 'already queued: not queued again');
  assert.deepEqual(prepared(), { type: 'prepared', request: 7, ok: true, status: 'reused', actionId: 'a1', canForce: true });
  h.put('coda/project@1', GOOD);
  await tick();
  assert.equal(state().project.status, 'ready');
});

for (const [entry, ready] of [[GOOD, true], [project('p2', '别的', { on: ['control'] }), false]]) {
  test(`prepare receives ${ready ? 'the butler directory' : 'an unrelated project'} while reading pending actions`, async t => {
    const pending = Promise.withResolvers();
    const actions = t.mock.fn(() => pending.promise);
    const { h, page, state } = await started({ actions }, t);
    const reply = page.tell({ type: 'prepareProject', request: 28 });
    await tick();
    assert.equal(actions.mock.callCount(), 1);
    h.put('coda/project@1', entry);
    await tick();
    assert.equal(state().project.status, ready ? 'ready' : 'missing');
    pending.resolve([]);
    await reply;
    assert.equal(actions.mock.callCount(), 1);
    assert.equal(h.calls.length, ready ? 0 : 1);
    assert.deepEqual(page.got.at(-1), ready
      ? { type: 'prepared', request: 28, ok: true, status: 'exists', project: state().project }
      : { type: 'prepared', request: 28, ok: true, status: 'pending', actionId: 'a1' });
  });
}

test('two rounds pressed together share one proposal, and each reply carries its own request', async t => {
  const { h, page } = await started({}, t);
  page.tell({ type: 'prepareProject', request: 1 });
  page.tell({ type: 'prepareProject', request: 2 });
  await tick();
  assert.equal(h.calls.length, 1, 'still proposed once');
  assert.deepEqual(page.got.filter(m => m.type === 'prepared').map(m => [m.request, m.status, m.actionId]), [[1, 'pending', 'a1'], [2, 'pending', 'a1']]);
});

test('an action already queued by an earlier run is reused', async t => {
  const { h, page } = await started({ actions: [proposal('old')] }, t);
  page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.equal(h.calls.length, 0);
  assert.deepEqual(page.got.at(-1), { type: 'prepared', request: 7, ok: true, status: 'reused', actionId: 'old', canForce: true });
});

test('prepare reads the directories again first and does nothing when one is there', async t => {
  const { h, page } = await started({}, t);
  h.put('coda/project@1', GOOD);
  page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.equal(h.calls.length, 0);
  assert.equal(page.got.at(-1).status, 'exists');
  assert.equal(page.got.at(-1).project.id, 'p1');
});

test('a refused or failed proposal is reported', async t => {
  const refused = await started({ invoke: () => { throw Object.assign(new Error('没有权限'), { code: 'forbidden' }); } }, t);
  refused.page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.deepEqual(refused.page.got.at(-1), { type: 'prepared', request: 7, ok: false, status: 'rejected', error: { code: 'forbidden', message: '没有权限' } });
  deactivate();
  const unsent = await started({ invoke: () => { throw Object.assign(new Error('控制面没就绪'), { code: 'unavailable', effects: 'none' }); } }, t);
  unsent.page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.deepEqual(unsent.page.got.at(-1), { type: 'prepared', request: 7, ok: false, status: 'error', error: { code: 'unavailable', message: '控制面没就绪' } },
    'surely not invoked: a plain error, retried directly');
  deactivate();
  for (const failure of [new Error('断了'), Object.assign(new Error('超时'), { code: 'timeout' }), Object.assign(new Error('只做了一部分'), { code: 'error', effects: 'some' })]) {
    const broken = await started({ invoke: () => { throw failure; } }, t);
    broken.page.tell({ type: 'prepareProject', request: 7 });
    await tick();
    assert.deepEqual(broken.page.got.at(-1), { type: 'prepared', request: 7, ok: false, status: 'unknown', error: { code: failure.code ?? 'error', message: failure.message } },
      `${failure.message}: it may have reached the control plane`);
    deactivate();
  }
  const unknown = await started({ invoke: () => ({ state: 'pending' }) }, t);
  unknown.page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.equal(unknown.page.got.at(-1).status, 'unknown');
});

test('a proposal a grant covers is done at once: nothing is left to approve, and the directory it made turns it ready', async t => {
  const { h, page, state } = await started({ invoke: () => ({ actionId: 'a1', state: 'completed', grantId: 'g1', result: { id: 'p1' } }) }, t);
  page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.deepEqual(page.got.at(-1), { type: 'prepared', request: 7, ok: true, status: 'exists', project: { status: 'missing' } });
  h.put('coda/project@1', GOOD);
  await tick();
  assert.equal(state().project.status, 'ready');
});

test('the pending count tells 0 from unknown and is read again when the control record moves', async t => {
  const { h, state } = await started({ count: 0 }, t);
  assert.equal(state().pendingCount, 0);
  h.count({ count: 3 });
  h.watched('coda/control@1', { type: 'MODIFIED', id: 'm1' });
  await tick();
  assert.equal(state().pendingCount, 3);
  h.count(new Error('unsupported'));
  h.watched('coda/control@1', { type: 'MODIFIED', id: 'm1' });
  await tick();
  assert.equal(state().pendingCount, null, 'a failed read is unknown, not 0');
  h.count(-1);
  h.watched('coda/control@1', { type: 'MODIFIED', id: 'm1' });
  await tick();
  assert.equal(state().pendingCount, null);
  h.count(0);
  h.watched('coda/control@1', { type: 'MODIFIED', id: 'm1' });
  await tick();
  assert.equal(state().pendingCount, 0);
});

test('recent threads are the butler directory\'s live roots, in the sidebar\'s order, five of them, with what runs', async t => {
  const threads = [
    thread('t1', 'p1'), thread('t2', 'p1'), thread('t3', 'p1'), thread('t4', 'p1'), thread('t5', 'p1'), thread('t6', 'p1'),
    thread('gone', 'p1', { archived: true }), thread('child', 'p1', { parent: 't6' }), thread('elsewhere', 'p2'),
  ];
  const live = ['gone', 't4', 'child', 't6', 'elsewhere', 't2', 't5', 't1', 't3'];
  const { h, state } = await started({ projects: [GOOD], threads, live }, t);
  assert.deepEqual(state().threads.map(row => row.id), ['t4', 't6', 't2', 't5', 't1'], 'the order the replay came in, not the list\'s');
  assert.equal(state().working, false);
  h.watched('threads', { type: 'MODIFIED', id: 't5', object: { id: 't5', turn: 'x', needsAction: true, title: '' } });
  assert.deepEqual(state().threads[0], { id: 't5', title: 't5', running: true, needsAction: true }, 'what moves goes to the top');
  assert.equal(state().working, true);
  h.watched('threads', { type: 'DELETED', id: 't5' });
  assert.equal(state().working, false);
});

test('with five threads already, a new sixth one goes to the top as soon as it arrives in threads, and the oldest drops off', async t => {
  const threads = ['t1', 't2', 't3', 't4', 't5'].map(id => thread(id, 'p1'));
  const { h, state } = await started({ projects: [GOOD], threads, live: ['t5', 't4', 't3', 't2', 't1'] }, t);
  assert.deepEqual(state().threads.map(row => row.id), ['t5', 't4', 't3', 't2', 't1']);
  h.put('coda/thread@1', thread('t6', 'p1', { title: '新的' }));
  h.watched('threads', { type: 'ADDED', id: 't6', object: { id: 't6', title: '' } });
  assert.deepEqual(state().threads.map(row => row.id), ['t6', 't5', 't4', 't3', 't2']);
  assert.equal(state().threads[0].title, '新的');
  h.watched('coda/thread@1', { type: 'DELETED', id: 't6' });
  assert.deepEqual(state().threads.map(row => row.id), ['t5', 't4', 't3', 't2', 't1']);
});

test('several threads that move in one batch keep the order the host gave them, all above what was there', async t => {
  const threads = ['t1', 't2', 't3', 't4', 't5'].map(id => thread(id, 'p1'));
  const { h, state } = await started({ projects: [GOOD], threads, live: ['t5', 't4', 't3', 't2', 't1'] }, t);
  h.watched('threads', { type: 'MODIFIED', id: 't2', object: { id: 't2', turn: 'x' } });
  h.watched('threads', { type: 'MODIFIED', id: 't1', object: { id: 't1', turn: 'x' } });
  assert.deepEqual(state().threads.map(row => row.id), ['t2', 't1', 't5', 't4', 't3'], 'the older t1 does not jump over t2');
  await tick();
  h.watched('threads', { type: 'MODIFIED', id: 't4', object: { id: 't4', turn: 'x' } });
  assert.deepEqual(state().threads.map(row => row.id), ['t4', 't2', 't1', 't5', 't3'], 'a later batch goes above');
});

test('without a butler directory there are no threads, and stopping lets every subscription go', async t => {
  const h = host({ threads: [thread('t1', 'p1')] });
  await activate(h.coda);
  const page = h.open();
  page.tell({ type: 'hello' });
  assert.deepEqual(page.got.at(-1).threads, []);
  deactivate();
  assert.deepEqual(h.disposed.sort(), ['coda/control@1', 'coda/project@1', 'coda/thread@1', 'settings', 'threads']);
  const told = page.got.length;
  h.setting({ 'space-butler.character': 'miyu' });
  assert.equal(page.got.length, told, 'nothing is pushed after stopping');
});

test('a queue that does not show our own action does not let it be proposed twice, until the queue is empty again', async t => {
  const { h, page } = await started({ count: 0 }, t);
  const prepare = async () => { page.tell({ type: 'prepareProject', request: 7 }); await tick(); return page.got.at(-1); };
  assert.deepEqual(await prepare(), { type: 'prepared', request: 7, ok: true, status: 'pending', actionId: 'a1' });
  h.count(1);
  h.watched('coda/control@1', { type: 'MODIFIED', id: 'm1' });
  await tick();
  assert.deepEqual(await prepare(), { type: 'prepared', request: 7, ok: true, status: 'unconfirmed', actionId: 'a1', canForce: true }, 'the host listed nothing: ours is remembered');
  assert.equal(h.calls.length, 1);
  h.count(0);
  h.watched('coda/control@1', { type: 'MODIFIED', id: 'm1' });
  await tick();
  assert.deepEqual(await prepare(), { type: 'prepared', request: 7, ok: true, status: 'pending', actionId: 'a1' });
  assert.equal(h.calls.length, 2, 'nothing waits any more: proposed again');
  h.count(1);
  h.watched('coda/control@1', { type: 'MODIFIED', id: 'm1' });
  await tick();
  page.tell({ type: 'prepareProject', request: 7, force: true });
  await tick();
  assert.equal(h.calls.length, 3, 'forced');
});

test('only our own proposal in the queue is reused, wherever its page is', async t => {
  const others = [proposal('x1', { provider: 'path' }), proposal('x2', { plugins: { control: { enabled: true } } }), proposal('x3', { name: '别的' }),
    proposal('x4', {}, { machine: 'm2' }), proposal('x5', {}, { state: 'running' }), { ...proposal('x6'), operation: 'set-plugin-tags' }];
  const { h, page } = await started({ pages: [others, [proposal('mine')]] }, t);
  page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.equal(h.calls.length, 0);
  assert.deepEqual(page.got.at(-1), { type: 'prepared', request: 7, ok: true, status: 'reused', actionId: 'mine', canForce: true });
  deactivate();
  const none = await started({ pages: [others, others.slice(0, 1)] }, t);
  none.page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.equal(none.h.calls.length, 1, 'a look-alike is not ours');
});

test('a directory list that cannot be read again keeps what is known and tells the page', async t => {
  const { h, page, state } = await started({ projects: [GOOD] }, t);
  assert.equal(state().project.status, 'ready');
  h.failList(Object.assign(new Error('忙'), { code: 'busy' }));
  page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.deepEqual(page.got.at(-1), { type: 'prepared', request: 7, ok: false, status: 'error', error: { code: 'busy', message: '读不到本机的目录：忙' } });
  assert.equal(h.calls.length, 0);
  assert.equal(state().project.status, 'ready', 'the known directories stay');
});

test('a second press before the new count has been heard reads it afresh and does not queue again', async t => {
  const { h, page } = await started({ count: 0 }, t);
  const prepare = async () => { page.tell({ type: 'prepareProject', request: 7 }); await tick(); return page.got.at(-1); };
  assert.equal((await prepare()).actionId, 'a1');
  h.count(1);
  assert.deepEqual(await prepare(), { type: 'prepared', request: 7, ok: true, status: 'unconfirmed', actionId: 'a1', canForce: true }, 'the count held in memory is still the old 0');
  h.count(new Error('unsupported'));
  assert.deepEqual(await prepare(), { type: 'prepared', request: 7, ok: true, status: 'unconfirmed', actionId: 'a1', canForce: true }, 'an unknown count is not an empty queue');
  assert.equal(h.calls.length, 1);
  h.count(0);
  assert.equal((await prepare()).status, 'pending');
  assert.equal(h.calls.length, 2, 'the queue is empty: proposed again');
});

test('a pending list that cannot be read is an error, and nothing is proposed', async t => {
  const { h, page } = await started({ actions: Object.assign(new Error('断了'), { code: 'unavailable' }) }, t);
  page.tell({ type: 'prepareProject', request: 7 });
  await tick();
  assert.equal(h.calls.length, 0, 'not knowing what waits is not an empty queue');
  assert.deepEqual(page.got.at(-1), { type: 'prepared', request: 7, ok: false, status: 'error', error: { code: 'unavailable', message: '读不到控制面的待签：断了' } });
});

test('after ours is turned down while other actions still wait, force proposes it again', async t => {
  const { h, page } = await started({ count: 0 }, t);
  const prepare = async (force) => { page.tell({ type: 'prepareProject', request: 7, ...(force ? { force: true } : {}) }); await tick(); return page.got.at(-1); };
  assert.equal((await prepare()).status, 'pending');
  h.queue([proposal('x1', { name: '别的' })]);
  h.count(1);
  assert.deepEqual(await prepare(), { type: 'prepared', request: 7, ok: true, status: 'unconfirmed', actionId: 'a1', canForce: true }, 'turned down, yet another one keeps the queue from emptying');
  assert.equal(h.calls.length, 1);
  assert.deepEqual(await prepare(true), { type: 'prepared', request: 7, ok: true, status: 'pending', actionId: 'a1' });
  assert.equal(h.calls.length, 2, 'forced: queued again');
  h.queue([proposal('matched')]);
  assert.deepEqual(await prepare(true), { type: 'prepared', request: 7, ok: true, status: 'reused', actionId: 'matched', canForce: true });
  assert.equal(h.calls.length, 2, 'force still reuses a matching proposal');
});

test('a forced retry that cannot read the pending list keeps the earlier proposal for the next plain press', async t => {
  const { h, page } = await started({ count: 0 }, t);
  const prepare = async (force) => { page.tell({ type: 'prepareProject', request: 7, ...(force ? { force: true } : {}) }); await tick(); return page.got.at(-1); };
  assert.equal((await prepare()).actionId, 'a1');
  h.count(1);
  h.queue(new Error('断了'));
  assert.equal((await prepare(true)).status, 'error');
  h.queue([]);
  assert.deepEqual(await prepare(), { type: 'prepared', request: 7, ok: true, status: 'unconfirmed', actionId: 'a1', canForce: true }, 'the failed force did not drop it');
  assert.equal(h.calls.length, 1);
});

test('initial replay computes recent threads in one batch and preserves the sidebar order', async t => {
  let reads = 0;
  const threads = Array.from({ length: 300 }, (_, i) => {
    const entry = thread(String(i), 'p1');
    Object.defineProperty(entry.spec, 'project', { get() { reads++; return 'p1'; } });
    return entry;
  });
  const { state } = await started({ projects: [GOOD], threads, live: threads.map(row => row.id).reverse() }, t);
  assert.deepEqual(state().threads.map(row => row.id), ['299', '298', '297', '296', '295']);
  assert.ok(reads < threads.length * 10, 'bounded passes over threads, not a full scan per event');
});
