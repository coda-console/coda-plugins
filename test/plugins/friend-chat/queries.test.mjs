// 机器级会话投影开关 friend-chat.provideSessions，与空间好友会话的只读查询（self.handle：list-sessions、resolve-session）。
import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { titleOf } from '../../helpers/accord-keys.mjs';
import { ACTIVE, author, friend, network, SESSION, side, START } from './host.mjs';

const [A, B, C, D] = ['a', 'b', 'c', 'd'].map(author);
const SETTING = 'friend-chat.provideSessions', MACHINE_KIND = 'coda/machine@1';
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code && error.effects === 'none');
const ids = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const files = async dir => (await readdir(join(dir, 'roots'), { recursive: true }).catch(() => [])).filter(name => name.endsWith('.json')).sort();

test('provideSessions=false 启动：不读 Accord、只撤下记录；self.handle 与 post 照常，打开后立即同步', async t => {
  const net = network();
  const bob = await side(t, net, { root: B, friends: [friend(A)] });
  const alice = await side(t, net, { root: A, friends: [friend(B)], settings: { [SETTING]: false } });
  await bob.post(A, { text: '你好' }, { id: 'c1' });
  assert.deepEqual(alice.writes, [['replace', []]]);
  assert.equal(alice.accord.queries.length, 0);
  assert.deepEqual(Object.keys(await alice.sessions()), []);
  assert.equal(alice.clock.timers.size, 0);
  assert.deepEqual((await alice.self('list-sessions')).sessions, []);
  // 关着也能代发（不投影）；账本里有这条，打开后与对端的消息一并投影。
  await alice.post(B, { text: '在吗' }, { id: 'c2' });
  assert.deepEqual(Object.keys(await alice.sessions()), []);
  await alice.host.setSettings({ [SETTING]: true });
  await alice.service.settled();
  assert.deepEqual((await alice.read(B)).messages.map(message => message.text).sort(), ['你好', '在吗']);
  assert.equal(alice.clock.timers.size, 1);
});

test('provideSessions 运行中 true -> false -> true：撤下记录与定时器，保留磁盘历史，self.handle 可用，重开后重新投影', async t => {
  const net = network();
  const alice = await side(t, net, { root: A, friends: [friend(B)] });
  const bob = await side(t, net, { root: B, friends: [friend(A)] });
  await bob.post(A, { text: '一' }, { id: 'c1' });
  await alice.service.settled();
  const history = await files(alice.dir);
  assert.equal(history.length, 1);
  assert.equal(alice.clock.timers.size, 1);

  await alice.host.setSettings({ [SETTING]: false });
  await alice.service.settled();
  assert.deepEqual(Object.keys(await alice.sessions()), []);
  assert.deepEqual(await files(alice.dir), history, '历史文件不删');
  assert.equal(alice.clock.timers.size, 0);
  assert.deepEqual((await alice.self('list-sessions')).sessions, []);
  // 关着时对端的新消息不收，也不再写会话记录。
  const before = alice.writes.length;
  await bob.post(A, { text: '二' }, { id: 'c2' });
  await alice.service.settled();
  assert.deepEqual(alice.writes.slice(before), []);

  await alice.host.setSettings({ [SETTING]: true });
  await alice.service.settled();
  assert.deepEqual((await alice.read(B)).messages.map(message => message.text), ['一', '二']);
  assert.equal(alice.clock.timers.size, 1);
  assert.equal((await alice.self('list-sessions')).sessions.length, 1);
});

test('provideSessions 关闭时在途同步不再收消息也不写投影：卡在读 Accord 时关掉，放行后只撤下记录', async t => {
  const net = network();
  const alice = await side(t, net, { root: A, friends: [friend(B)] });
  const bob = await side(t, net, { root: B, friends: [friend(A)] });
  const history = await files(alice.dir);
  const reached = Promise.withResolvers(), gate = Promise.withResolvers();
  alice.beforeQuery = () => { reached.resolve(); return gate.promise; };
  const before = alice.writes.length;
  await bob.post(A, { text: '在途' }, { id: 'c1' });
  await reached.promise;
  await alice.host.setSettings({ [SETTING]: false });
  gate.resolve();
  await alice.service.settled();
  assert.deepEqual(await files(alice.dir), history, '在途同步没把消息收进磁盘');
  assert.deepEqual(alice.writes.slice(before), [['replace', []]], '只撤下，没有写出投影');
  assert.deepEqual(Object.keys(await alice.sessions()), []);
  alice.beforeQuery = null;
  await alice.host.setSettings({ [SETTING]: true });
  await alice.service.settled();
  assert.deepEqual((await alice.read(B)).messages.map(message => message.text), ['在途']);
});

test('provideSessions 关闭时 post 不扫历史目录：目录里有损坏文件也照常代发', async t => {
  const net = network();
  const alice = await side(t, net, { root: A, friends: [friend(B)], settings: { [SETTING]: false } });
  await mkdir(join(alice.dir, 'roots', 'bad'), { recursive: true });
  await writeFile(join(alice.dir, 'roots', 'bad', `${'0'.repeat(24)}.json`), '{损坏');
  await alice.post(B, { text: '在吗' }, { id: 'c1' });
  assert.deepEqual(alice.writes, [['replace', []]]);
});

test('没有 coda.settings 时默认投影', async t => {
  const net = network();
  const alice = await side(t, net, { root: A, friends: [friend(B)], start: false });
  delete alice.coda.settings;
  await alice.start();
  assert.deepEqual(Object.keys(await alice.sessions()), [`${A}:${B}`]);
});

// 别的机器上的一条会话记录：目录条目不带 key，身份只在参与者里。
const ME = { id: A, name: '甲', kind: 'person', self: true }, THEM = { id: C, name: '丙丙', kind: 'person' }, FOURTH = { id: D, name: '丁丁', kind: 'person' };
const remote = (n, extra = {}) => ({
  kind: SESSION, id: ids(n), owner: 'm-mini', plugin: 'friend-chat',
  spec: { title: `远端${n}`, container: { id: A, title: '好友对话' } },
  status: { participants: [ME, THEM], state: 'active' },
  ...extra,
});
const blocked = reason => ({ participants: [ME, THEM], state: 'unreachable', reason });

async function listing(t, records, options = {}) {
  const net = network();
  return side(t, net, { root: A, friends: [friend(B)], records, ...options });
}

test('list-sessions：本插件的对话都列出，单聊、多人群、只有自己的群与已退群的同一种形状；别的插件的不列；只读元数据，不读消息', async t => {
  const group = (title, participants, extra = {}) => ({ spec: { title, container: { id: `${A}:groups`, title: '群聊' } }, status: { participants, state: 'active', ...extra } });
  const alice = await listing(t, [
    { kind: MACHINE_KIND, id: 'm-mini', owner: 'm-mini', spec: { name: 'macmini' } },
    { kind: MACHINE_KIND, id: TEST_OWNER, owner: TEST_OWNER, spec: { name: 'Studio' } },
    remote(1),
    remote(2, { plugin: 'coda' }),
    remote(3, { plugin: 'other-chat' }),
    remote(4, group('一家人', [FOURTH, ME, THEM])),
    remote(5, group('刚建的群', [ME])),
    remote(6, group('退了的群', [FOURTH, THEM], { state: 'unreachable', reason: '你已不在这个群里' })),
    remote(7, { status: blocked('对方已不是你的好友') }),
  ]);
  const { sessions } = await alice.self('list-sessions');
  const local = await alice.session(B), found = id => sessions.find(one => one.recordId === id);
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
  assert.deepEqual([found(ids(7)).state, found(ids(7)).reason], ['unreachable', '对方已不是你的好友']);
  const mine = found(local.id);
  assert.deepEqual([mine.machineId, mine.machineName, mine.recipients, mine.state], [TEST_OWNER, 'Studio', [{ id: B, name: titleOf(B) }], 'active']);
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
  assert.deepEqual(all.toSpliced(all.indexOf(`${titleOf(B)}@本机`), 1),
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
