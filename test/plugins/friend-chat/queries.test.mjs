// 机器级会话投影开关 friend-chat.provideSessions，与空间好友会话的只读查询（self.handle：list-sessions、resolve-session）。
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { groupNetwork, until } from './group-network-host.mjs';
import { talk } from './interaction-fixtures.mjs';
import { author, manualClock, SESSION } from './host.mjs';

const [A, C, D] = ['a', 'c', 'd'].map(author);
const SETTING = 'friend-chat.provideSessions', MACHINE_KIND = 'coda/machine@1';
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code && error.effects === 'none');
const ids = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const provide = async (node, on) => { await node.host.setSettings({ [SETTING]: on }); await node.service.settled(); };

test('provideSessions 关着启动：没有会话、不排定时器，代发照常；打开后立即投影出来', async t => {
  const clock = manualClock(), node = await groupNetwork(t).node('A', { sessions: true, serviceClock: clock, settings: { [SETTING]: false } });
  const { group } = await node.engine.membership.createGroup({ title: '小组' }), key = `${node.root}:${group}`;
  await node.service.settled();
  assert.deepEqual([await node.sessions(), clock.timers.size, (await node.self('list-sessions')).sessions], [{}, 0, []]);
  const { message } = await node.post(key, { text: '在吗' });
  assert.deepEqual(await node.sessions(), {});
  await provide(node, true);
  assert.deepEqual([(await node.sessions())[key].status.head, clock.timers.size], [message.cursor, 1]);
});

test('provideSessions 运行中关了再开：撤下记录、不再写，磁盘历史还在、消息照收；重开后重新投影', async t => {
  const { a, b, group, say, key, head } = await talk(t), writes = [], { put, replace } = b.coda;
  await say(a, '一');
  b.coda.put = async (...args) => { if (args[0].kind === SESSION) writes.push('put'); return put(...args); };
  b.coda.replace = async (...args) => { writes.push('replace'); return replace(...args); };
  const [root] = await readdir(join(b.dir, 'roots')), groups = join(b.dir, 'roots', root, 'groups-v2'), [dir] = await readdir(groups), log = () => readFile(join(groups, dir, 'events.ndjson'), 'utf8'), history = await log();
  await provide(b, false);
  assert.deepEqual([await b.sessions(), (await b.self('list-sessions')).sessions, writes, await log()], [{}, [], ['replace'], history]);
  const { message } = await a.post(key(a), { text: '二' });
  await until(async () => (await b.texts(group)).length === 2, '关着也照收');
  await b.service.settled();
  assert.deepEqual(writes, ['replace']);
  await provide(b, true);
  assert.deepEqual([(await b.read(key(b))).messages.map(one => one.text), await head(b), (await b.self('list-sessions')).sessions.length], [['一', '二'], message.cursor, 1]);
});

test('provideSessions 在一轮投影算到一半时关掉：不写出投影，只撤下', async t => {
  const { a, b, group, key } = await talk(t), { listGroups } = b.engine.membership, reached = Promise.withResolvers(), gate = Promise.withResolvers(), writes = [], { put } = b.coda;
  b.engine.membership.listGroups = async () => { const list = await listGroups(); reached.resolve(); await gate.promise; return list; };
  b.coda.put = async (...args) => { if (args[0].kind === SESSION) writes.push(args[0].key); return put(...args); };
  await a.post(key(a), { text: '在途' });
  await until(async () => (await b.texts(group)).length === 1, 'B 收到');
  await reached.promise;
  await b.host.setSettings({ [SETTING]: false });
  gate.resolve();
  await b.service.settled();
  assert.deepEqual([writes, await b.sessions()], [[], {}]);
});

test('没有 coda.settings 时默认投影', async t => {
  const node = await groupNetwork(t).node('A', { sessions: true }), { group } = await node.engine.membership.createGroup();
  await node.stop();
  delete node.coda.settings;
  await node.start();
  assert.deepEqual(Object.keys(await node.sessions()), [`${node.root}:${group}`]);
});

// 别的机器上的一条会话记录：目录条目不带 key，身份只在参与者里。
const ME = { id: A, name: '甲', kind: 'person', self: true }, THEM = { id: C, name: '丙丙', kind: 'person' }, FOURTH = { id: D, name: '丁丁', kind: 'person' };
const remote = (n, extra = {}) => ({
  kind: SESSION, id: ids(n), owner: 'm-mini', plugin: 'friend-chat',
  spec: { title: `远端${n}`, container: { id: `${A}:groups`, title: '群聊' } },
  status: { participants: [ME, THEM], state: 'active' },
  ...extra,
});
const blocked = reason => ({ participants: [ME, THEM], state: 'unreachable', reason });

/** 有一个自己的群「本机的群」、看得到 `records` 的一台；`reads` 数读过几次消息。 */
async function listing(t, records, options = {}) {
  const node = await groupNetwork(t).node('A', { sessions: true, records, ...options }), { group } = await node.engine.membership.createGroup({ title: '本机的群' }), { readMessages } = node.engine.messages;
  await node.service.settled();
  node.reads = 0;
  node.engine.messages.readMessages = (...args) => { node.reads++; return readMessages(...args); };
  node.local = (await node.sessions())[`${node.root}:${group}`];
  return node;
}

test('list-sessions：本插件的对话都列出，两人的、多人的、只有自己的与已退群的同一种形状；别的插件的不列；只读元数据，不读消息', async t => {
  const group = (title, participants, extra = {}) => ({ spec: { title, container: { id: `${A}:groups`, title: '群聊' } }, status: { participants, state: 'active', ...extra } });
  const alice = await listing(t, [
    { kind: MACHINE_KIND, id: 'm-mini', owner: 'm-mini', spec: { name: 'macmini' } },
    remote(1),
    remote(2, { plugin: 'coda' }),
    remote(3, { plugin: 'other-chat' }),
    remote(4, group('一家人', [FOURTH, ME, THEM])),
    remote(5, group('刚建的群', [ME])),
    remote(6, group('退了的群', [FOURTH, THEM], { state: 'unreachable', reason: '你已不在这个群里' })),
    remote(7, { status: blocked('本机签名证书已过期') }),
  ]);
  const { sessions } = await alice.self('list-sessions');
  const { local } = alice, found = id => sessions.find(one => one.recordId === id);
  assert.deepEqual(sessions.map(one => one.recordId).toSorted(), [local.id, ...[1, 4, 5, 6, 7].map(ids)].toSorted());
  assert.deepEqual(sessions.slice(-2).map(one => one.recordId).toSorted(), [ids(6), ids(7)], 'unreachable 在 active 之后');
  const sender = { id: A, name: '甲' }, them = { id: C, name: '丙丙' }, fourth = { id: D, name: '丁丁' };
  assert.deepEqual(found(ids(1)), {
    recordId: ids(1), address: `coda://sessions/${ids(1)}`, title: '远端1', machineId: 'm-mini', machineName: 'macmini',
    sender, recipients: [them], state: 'active', reason: null,
  });
  const shape = ({ title, sender, recipients, state, reason }) => ({ title, sender, recipients, state, reason });
  assert.deepEqual(shape(found(ids(4))), { title: '一家人', sender, recipients: [them, fourth], state: 'active', reason: null }, '收件人按 id 排序');
  assert.deepEqual(shape(found(ids(5))), { title: '刚建的群', sender, recipients: [], state: 'active', reason: null });
  assert.deepEqual(shape(found(ids(6))), { title: '退了的群', sender: null, recipients: [them, fourth], state: 'unreachable', reason: '你已不在这个群里' });
  assert.deepEqual([found(ids(7)).state, found(ids(7)).reason], ['unreachable', '本机签名证书已过期']);
  const mine = found(local.id);
  assert.deepEqual([mine.title, mine.machineId, mine.machineName, mine.sender.id, mine.recipients, mine.state], ['本机的群', TEST_OWNER, '本机', alice.root, [], 'active']);
  assert.deepEqual((await alice.self('list-sessions', { query: '丁丁' })).sessions.map(one => one.recordId).toSorted(), [ids(4), ids(6)], '按任一收件人的名字');
  assert.deepEqual((await alice.self('list-sessions', { query: D })).sessions.map(one => one.recordId).toSorted(), [ids(4), ids(6)], '按任一收件人的 ID');
  assert.equal(alice.reads, 0, '没有读过任何消息');
});

test('list-sessions：关键词不分大小写匹配标题、收件人名与 ID、机器名、记录 ID；排序 active 在前再按标题与机器名；机器名依次降级为机器记录、location、owner', async t => {
  const alice = await listing(t, [
    { kind: MACHINE_KIND, id: 'm-mini', owner: 'm-mini', spec: { name: 'MacMini' } },
    remote(1, { spec: { title: 'zeta', container: { id: A } } }),
    remote(2, { spec: { title: 'alpha', container: { id: A } }, owner: 'x-unknown' }),
    remote(3, { spec: { title: 'alpha', container: { id: A } } }),
    remote(4, { spec: { title: 'aaa', container: { id: A } }, status: blocked('x') }),
    remote(5, { spec: { title: 'beta', container: { id: A } }, owner: 'x-owner', location: 'x-place' }),
  ]);
  const titles = async query => (await alice.self('list-sessions', { query })).sessions.map(one => `${one.title}@${one.machineName}`);
  const all = await titles(undefined);
  assert.deepEqual(all.toSpliced(all.indexOf('本机的群@本机'), 1),
    ['alpha@MacMini', 'alpha@x-owner'.replace('x-owner', 'x-unknown'), 'beta@x-place', 'zeta@MacMini', 'aaa@MacMini'], 'active 在前，再按标题，同标题按机器名');
  assert.deepEqual(await titles('  MACMINI '), ['alpha@MacMini', 'zeta@MacMini', 'aaa@MacMini']);
  assert.deepEqual(await titles('ZETA'), ['zeta@MacMini']);
  assert.equal((await titles('丙丙')).length, 5);
  assert.deepEqual(await titles(C.toUpperCase().replace('ED25519', 'ed25519')), await titles(C));
  assert.deepEqual(await titles(ids(2).slice(-6)), ['alpha@x-unknown']);
  assert.deepEqual(await titles('没有'), []);
});

test('本机关闭投影时，两个查询仍能查到远端好友会话', async t => {
  const alice = await listing(t, [remote(1)], { settings: { [SETTING]: false } });
  assert.deepEqual((await alice.self('list-sessions')).sessions.map(one => one.recordId), [ids(1)]);
  assert.equal((await alice.self('resolve-session', { record: ids(1), requireActive: true })).session.recipients[0].id, C);
});

test('resolve-session：UUID 与 coda://sessions/ 都可；格式不对 invalid_input、找不到或不是本插件的对话 not_found、requireActive 对非 active（含已退群）抛 invalid_state', async t => {
  const alice = await listing(t, [
    remote(1),
    remote(2, { plugin: 'coda' }),
    remote(3, { status: blocked('本机签名证书已过期') }),
    remote(4, { status: { participants: [THEM, FOURTH], state: 'unreachable', reason: '你已不在这个群里' } }),
  ]);
  const one = (await alice.self('resolve-session', { record: ids(1) })).session;
  assert.equal(one.address, `coda://sessions/${ids(1)}`);
  assert.deepEqual(await alice.self('resolve-session', { record: `coda://sessions/${ids(1).toUpperCase()}`, requireActive: true }), { session: one });
  // 新址按同一条 coda/session@1 记录查，答回的 address 仍是旧址。
  assert.deepEqual(await alice.self('resolve-session', { record: `coda://coda.session/external/${ids(1)}`, requireActive: true }), { session: one });
  for (const record of [`coda://coda.session/thread/${ids(1)}`, `coda://coda.session/external/${ids(1)}?mode=read`, `coda://coda.session/external/${ids(1)}#x`, `coda://coda.agent/instance/${ids(1)}`,
    `coda://alice.session/external/${ids(1)}`, 'coda://coda.session/external/abc', `coda://sessions/${ids(1)}?mode=read`, [`coda://coda.session/external/${ids(1)}`]])
    await rejects(alice.self('resolve-session', { record }), 'invalid_input');
  await rejects(alice.self('resolve-session', { record: `coda://coda.session/external/${ids(2)}` }), 'not_found');
  // 非字符串（含单元素数组，会被字符串化成合法 UUID）一律拒绝。
  for (const record of ['', 'abc', `coda://sessions/${ids(1)}/x`, `coda://threads/${ids(1)}`, 5, undefined, [ids(1)], [`coda://sessions/${ids(1)}`]]) {
    await rejects(alice.self('resolve-session', { record }), 'invalid_input');
  }
  await rejects(alice.self('resolve-session', { record: ids(2) }), 'not_found');
  await rejects(alice.self('resolve-session', { record: ids(9) }), 'not_found');
  assert.equal((await alice.self('resolve-session', { record: ids(3) })).session.state, 'unreachable');
  await assert.rejects(alice.self('resolve-session', { record: ids(3), requireActive: true }), error => error.code === 'invalid_state' && error.message === '本机签名证书已过期');
  assert.equal((await alice.self('resolve-session', { record: ids(4) })).session.sender, null);
  await assert.rejects(alice.self('resolve-session', { record: ids(4), requireActive: true }), error => error.code === 'invalid_state' && error.message === '你已不在这个群里');
  assert.equal(alice.reads, 0);
});
