import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fsp, { mkdir, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { CARRY_KIND } from '../../../plugins/friend-chat/lib/group-carry.mjs';
import { deriveGroupId, eventHash } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { ACCORD, groupNetwork, invite, keypair, until, signGroupEvent } from './group-network-host.mjs';

const names = async (node, group) => (await node.engine.getGroup(group)).members.map(one => one.author).sort();
const keyOf = (node, group) => `${node.root}:${group}`;
const publishes = async (node, group) => Object.hasOwn(await node.sessions(), keyOf(node, group));
const ledger = node => createGroupStore(node.dir, node.root);
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24);

const carryEvent = (node, record) => node.coda.call({ kind: ACCORD, id: 'local' }, 'publish',
  { kind: CARRY_KIND, id: record.id, body: { v: 1, record }, audience: [], expectAuthor: node.root });

/** 小明有 air、mini 两台；好友 bob 只和 mini 直连。 */
async function people(t, options = {}) {
  const net = groupNetwork(t), air = await net.node('air', options), mini = await net.node('mini', { sameRoot: air, ...options }), bob = await net.node('bob', options);
  net.befriend(mini, bob);
  return { net, air, mini, bob };
}

test('在 Air 上建群，好友通道只在 mini：mini 补齐群后签发邀请，bob 入群，两台都能收发', async t => {
  const { air, mini, bob } = await people(t), { group } = await air.engine.createGroup({ title: '小组' });
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === group && one.active), 'mini 补齐了群');
  assert.deepEqual(air.engine.listInvitees(), []);
  assert.deepEqual(mini.engine.listInvitees(), [{ author: bob.root, outdated: false }]);
  await invite(mini, bob, group);
  await until(async () => (await names(air, group)).length === 2, 'Air 看到 bob 入群');
  assert.deepEqual(await names(air, group), [air.root, bob.root].sort(), '本人两台只算一个人');

  await bob.engine.sendText(group, 'bob 说');
  await until(async () => (await air.texts(group)).includes('bob 说'), 'Air 经 mini 收到');
  await air.engine.sendText(group, 'Air 说');
  await until(async () => (await bob.texts(group)).includes('Air 说'), 'bob 经 mini 收到');
  await mini.engine.sendText(group, 'mini 说');
  for (const node of [air, bob, mini]) await until(async () => (await node.texts(group)).length === 3, `${node.name} 收齐`);
  const filter = { kind: CARRY_KIND, author: air.root };
  assert.ok((await mini.coda.query({ kind: ACCORD, id: 'local' }, 'records', filter)).records.length > 0);
  assert.deepEqual((await bob.coda.query({ kind: ACCORD, id: 'local' }, 'records', filter)).records, []);
  const carries = [...air.publishes, ...mini.publishes].filter(one => one.kind === CARRY_KIND);
  assert.ok(carries.length > 0 && carries.every(record => record.audience.length === 0));
});

test('会话只由一台在线机器发布；那台离线换另一台，回来后不抢回去；关了显示的不参选', async t => {
  const { net, air, mini } = await people(t, { sessions: true }), { group } = await mini.engine.createGroup({ title: '群' });
  await until(async () => await publishes(mini, group), 'mini 发布');
  await until(async () => (await air.engine.listGroups()).length === 1, 'Air 有群');
  const only = async node => { const other = node === air ? mini : air; await until(async () => await publishes(node, group) && !await publishes(other, group), `只有 ${node.name} 发布`); };
  await only(mini);
  net.offline(mini);
  await until(async () => await publishes(air, group), 'Air 接手');
  net.online(mini);
  await only(air);
  await air.host.setSettings({ 'friend-chat.provideSessions': false });
  await only(mini);
});

test('收到本人搬运记录仍验签，坏签名不入账', async t => {
  const { net, air, mini } = await people(t);
  const { group } = await air.engine.createGroup({ title: '群' });
  await until(async () => (await mini.engine.getGroup(group)).active, 'mini 已补齐建群');
  const store = ledger(air);
  const termHash = (await store.term(group, air.root)).hash;
  const version = net.clock.now() + 10;
  const tampered = await signGroupEvent(air, { group, type: 'text', termHash, text: '坏签名' }, version);
  const genuine = await signGroupEvent(air, { group, type: 'text', termHash, text: '合法搬运' }, version + 1);
  net.offline(mini);
  await carryEvent(air, { ...tampered, sig: 'invalid' });
  await carryEvent(air, genuine);
  net.online(mini);
  await until(async () => (await mini.texts(group)).includes('合法搬运'), 'mini 已读到同批的有效记录');
  await mini.settled();
  assert.deepEqual(await mini.texts(group), ['合法搬运']);
  assert.equal(await ledger(mini).has(group, eventHash(tampered)), false);
});

test('验收搬运记录期间换绑，旧身份的群不进入新账本', async t => {
  const { net, air, mini } = await people(t);
  await mini.settled();
  const nonce = 'b'.repeat(32), group = deriveGroupId(air.root, air.machine, nonce);
  const record = await signGroupEvent(air, { group, type: 'create', nonce, title: '旧身份的群' }, net.clock.now());
  // 定时扫描读到这条记录，换绑通知可在验签结束前处理。
  net.carries.set(`${air.root}\n${record.id}`, {
    record: { kind: CARRY_KIND, author: air.root, id: record.id, version: net.clock.now(), body: { v: 1, record } },
    from: air,
  });
  const query = mini.coda.query, release = Promise.withResolvers();
  let verifying = false;
  t.mock.method(mini.coda, 'query', async (ref, operation, input) => {
    if (operation === 'verify' && input.record.id === record.id) {
      verifying = true;
      await release.promise;
    }
    return query(ref, operation, input);
  });
  try {
    await net.clock.advance(10 * 60_000);
    await until(() => verifying, '旧身份的记录进入验签');
    mini.rebind();
    net.touch(mini);
    await until(() => mini.engine.selfRoot() === mini.root, '新身份载入');
  } finally {
    release.resolve();
  }
  await mini.settled();
  assert.deepEqual(await mini.engine.listGroups(), []);
  assert.equal(await ledger(mini).has(group, eventHash(record)), false);
});

test('在没有好友通道的那台上退群：另一台随之停下，并替它告诉群友', async t => {
  const { net, air, mini, bob } = await people(t), { group } = await mini.engine.createGroup({ title: '群' });
  await invite(mini, bob, group);
  await until(async () => (await air.engine.listGroups()).some(one => one.active), 'Air 补齐');
  await until(() => net.pipes(mini, bob) > 0, '在同步');
  await air.engine.leaveGroup(group);
  await until(async () => (await names(bob, group)).join() === bob.root, 'bob 看到退群');
  await until(() => net.pipes(mini, bob) === 0, 'mini 与 bob 的长读断开');
});

test('Air 建的群经搬运落盘到 mini；Air 离线、搬运记录清空后只重启 mini，群与同一条签名 create 从 mini 磁盘恢复，Air 回来后两台互通', async t => {
  const { net, air, mini } = await people(t), { group } = await air.engine.createGroup({ title: '验收' });
  await air.engine.sendText(group, '重启前');
  await until(async () => (await mini.texts(group)).includes('重启前'), 'mini 经搬运收到');
  await mini.settled();
  const carried = air.publishes.find(one => one.kind === CARRY_KIND && one.body.record.body.type === 'create' && one.body.record.body.group === group).body.record;
  const path = join(mini.dir, 'roots', digest(mini.root), 'groups-v2', digest(group), 'events.ndjson');
  const onDisk = async () => (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const creates = async () => (await onDisk()).filter(line => line.record.body.type === 'create');
  const before = await creates();
  assert.equal(before.length, 1);
  assert.ok(Number.isSafeInteger(before[0].receivedAt));
  assert.deepEqual([before[0].record.id, before[0].record.sig], [carried.id, carried.sig], 'mini 落盘的是 Air 签的那条 create');

  // 断掉搬运来源：Air 停机离线，目录里的搬运记录也清空，mini 重启后只剩本机磁盘。
  await air.stop();
  net.offline(air);
  net.carries.clear();
  await mini.stop();
  await mini.start();
  await mini.settled();
  assert.deepEqual((await mini.engine.listGroups()).map(one => [one.group, one.title, one.active]), [[group, '验收', true]]);
  assert.equal(await ledger(mini).has(group, eventHash(carried)), true);
  assert.deepEqual(await creates(), before);
  assert.deepEqual(await mini.texts(group), ['重启前']);
  assert.ok([...net.carries.values()].every(({ from }) => from === mini), '重启后的搬运记录只来自 mini 自己');

  net.online(air);
  await air.start();
  await mini.engine.sendText(group, 'mini 重启后说');
  await until(async () => (await air.texts(group)).includes('mini 重启后说'), 'Air 收到 mini 的');
  await air.engine.sendText(group, 'Air 回来说');
  await until(async () => (await mini.texts(group)).includes('Air 回来说'), 'mini 收到 Air 的');
});

const groupDir = (node, group) => join(node.dir, 'roots', digest(node.root), 'groups-v2', digest(group));
const leavesOnDisk = async (node, group) => (await readFile(join(groupDir(node, group), 'events.ndjson'), 'utf8')).trim().split('\n')
  .map(line => JSON.parse(line).record).filter(record => record.author === node.root && record.body.type === 'leave').length;

/** mini 经 bob 的两封平行邀请开着两期：先同意第一封，再用补到的第二封另签一次 join。 */
async function twoTerms(t) {
  const { net, air, mini, bob } = await people(t), { group } = await bob.engine.createGroup({ title: '两期' });
  const first = await bob.engine.inviteFriend(group, { author: mini.root }), second = await bob.engine.inviteFriend(group, { author: mini.root });
  await until(async () => (await mini.engine.listPendingInvites()).length === 2, 'mini 收到两封邀请');
  await mini.engine.acceptInvite(group, undefined, first.admitHash);
  await until(async () => await ledger(mini).has(group, second.admitHash), 'mini 补到第二封邀请');
  await carryEvent(mini, await signGroupEvent(mini, { group, type: 'join', admitHash: second.admitHash }, net.clock.now()));
  await until(async () => (await ledger(mini).openEntries(group, mini.root)).length === 2, 'mini 开着两期');
  return { net, air, mini, bob, group };
}

test('多任期退群：签第二期失败时一条 leave 也不落盘，重试关掉两期', async t => {
  const { mini, group } = await twoTerms(t), call = mini.coda.call;
  let leaves = 0;
  const stub = t.mock.method(mini.coda, 'call', async (ref, operation, input) => {
    if (operation === 'sign' && input.body?.type === 'leave' && ++leaves === 2) throw Object.assign(new Error('签名中断'), { code: 'unavailable', effects: 'none' });
    return call(ref, operation, input);
  });
  await assert.rejects(mini.engine.leaveGroup(group), { code: 'unavailable', effects: 'none' });
  assert.equal(await leavesOnDisk(mini, group), 0, '签发中断不写日志');
  assert.equal((await ledger(mini).openEntries(group, mini.root)).length, 2);
  assert.ok((await mini.engine.getGroup(group)).active);
  stub.mock.restore();
  await mini.engine.leaveGroup(group);
  assert.equal(await leavesOnDisk(mini, group), 2);
  assert.deepEqual(await ledger(mini).openEntries(group, mini.root), []);
});

test('退群入账后登记待通知群友失败：如实报 effects: some，记录保留，仍断流并告诉群友', async t => {
  const { net, mini, bob } = await people(t), { group } = await bob.engine.createGroup({ title: '群' });
  await invite(bob, mini, group);
  await until(() => net.pipes(mini, bob) > 0, '在同步');
  const target = join(groupDir(mini, group), 'state.json'), rename = fsp.rename;
  let failed = false;
  const stub = t.mock.method(fsp, 'rename', async (from, to) => {
    if (to === target && (await readFile(from, 'utf8')).includes('"leaveHash"')) { failed = true; throw Object.assign(new Error('写盘失败'), { code: 'EIO' }); }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(mini.engine.leaveGroup(group), { effects: 'some' });
  assert.ok(failed);
  assert.equal(await leavesOnDisk(mini, group), 1, '已入账的 leave 保留');
  assert.deepEqual(await ledger(mini).openEntries(group, mini.root), []);
  await until(() => net.pipes(mini, bob) === 0, 'mini 与 bob 的同步流断开');
  await until(async () => (await names(bob, group)).join() === bob.root, 'bob 仍收到退群');
});

test('退群入账后附件索引写不进：如实报 effects: some，记录保留，仍告诉群友', async t => {
  const { net, mini, bob } = await people(t), { group } = await bob.engine.createGroup({ title: '群' });
  await invite(bob, mini, group);
  await mini.engine.registerGroupAttachment({ group, bytes: randomBytes(1000) });
  const blocker = join(mini.dir, 'group-attachments', 'index.json.tmp');
  await mkdir(blocker);
  t.after(() => rm(blocker, { recursive: true, force: true }));
  await assert.rejects(mini.engine.leaveGroup(group), { effects: 'some' });
  assert.equal(await leavesOnDisk(mini, group), 1);
  assert.deepEqual(await ledger(mini).openEntries(group, mini.root), []);
  assert.ok(!(await mini.engine.getGroup(group)).active);
  await until(() => net.pipes(mini, bob) === 0, 'mini 与 bob 的同步流断开');
  await until(async () => (await names(bob, group)).join() === bob.root, 'bob 收到退群');
});

/**
 * B 先入群再退群，换绑成 A 入群、登记附件后退群；A 写待通知群友时卡住，`swap(b)` 换回 B 的某种时序后再让写盘失败。
 * 补投的身份复核读 Accord 时（调用栈里有 notifyLeave）记为检查点；无论哪种时序都不能从本机推出退群。
 * `late`：A 签 leave 时占着群锁，bob 新发的一条只经 A 的出站同步到达，那一帧的游标写入排到群锁后面，换绑之后才轮到。
 */
async function leaveWhileRebinding(t, swap, { late = false } = {}) {
  const net = groupNetwork(t), me = await net.node('me'), bob = await net.node('bob');
  net.befriend(me, bob);
  const { group } = await bob.engine.createGroup({ title: '群' });
  const b = me.keys.root, bRoot = me.root;
  await invite(bob, me, group);
  await me.engine.leaveGroup(group);
  await until(async () => (await names(bob, group)).join() === bob.root, 'bob 看到 B 退群');
  await until(async () => (await createGroupStore(me.dir, bRoot).meta(group)).pendingLeavePeers.length === 0, 'B 的退群已确认送达');
  const bMeta = await createGroupStore(me.dir, bRoot).meta(group);

  await adopt(net, me, keypair());
  const aRoot = me.root, { frames } = me.coda;
  // 长读带游标的首帧：yield 之后生成器被恢复，才算 A 处理完这一帧（含排群锁写游标）。
  let consumed = false;
  me.coda.frames = { ...frames, async *read(...args) {
    for await (const frame of frames.read(...args)) {
      yield frame;
      if (typeof frame.cursor === 'string') consumed = true;
    }
  } };
  t.after(() => { me.coda.frames = frames; });
  await invite(bob, me, group);
  // A 对 bob 的初始 pull 游标已落盘、出站长读的首帧已处理完：之后不再有排在群锁后的初始游标写入。
  await until(async () => consumed && Object.hasOwn((await createGroupStore(me.dir, aRoot).meta(group)).peerCursors, bob.machine), 'A 处理完长读首帧');
  const { sha256 } = await me.engine.registerGroupAttachment({ group, bytes: randomBytes(1000) });
  const aTerm = (await createGroupStore(me.dir, aRoot).term(group, aRoot)).hash;
  const target = join(groupDir(me, group), 'state.json'), rename = fsp.rename, writing = Promise.withResolvers(), release = Promise.withResolvers();
  const stub = t.mock.method(fsp, 'rename', async (from, to) => {
    if (to !== target || !(await readFile(from, 'utf8')).includes('"leaveHash"')) return rename(from, to);
    writing.resolve();
    await release.promise;
    throw Object.assign(new Error('写盘失败'), { code: 'EIO' });
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  const get = me.coda.get, checked = [];
  t.mock.method(me.coda, 'get', async (...args) => {
    const fromNotice = /notifyLeave/.test(new Error().stack), value = await get(...args);
    if (fromNotice) checked.push(value.spec.author);
    return value;
  });

  const signing = Promise.withResolvers(), signed = Promise.withResolvers();
  if (late) {
    const call = me.coda.call;
    t.mock.method(me.coda, 'call', async (ref, op, input) => {
      if (op === 'sign' && input.body?.type === 'leave') { signing.resolve(); await signed.promise; }
      return call(ref, op, input);
    });
    me.gate = sent => (sent.stream === 'sync' && sent.body?.op === 'push' ? new Response(null, { status: 503 }) : undefined);
  }

  const leaving = me.engine.leaveGroup(group);
  if (late) {
    await signing.promise;
    await bob.engine.sendText(group, '迟到的一帧');
    await until(async () => (await me.texts(group)).includes('迟到的一帧'), 'A 经出站同步收到');
    me.gate = null;
    // 入账之后到游标写入排进群锁只隔微任务。
    await new Promise(setImmediate);
    signed.resolve();
  }
  await writing.promise;
  const mark = net.log.length, pushed = () => net.log.slice(mark).filter(one => one.from === 'me' && one.stream === 'sync' && one.body?.op === 'push');
  await swap(net, me, b);
  release.resolve();
  await assert.rejects(leaving, { effects: 'some' });
  return { me, net, group, aRoot, bRoot, bMeta, sha256, aTerm, checked, pushed };
}
async function adopt(net, node, key) {
  node.rebind(key);
  for (const one of net.nodes.values()) net.touch(one);
  await until(() => node.engine.selfRoot() === node.root, '引擎换到新身份');
}
async function keptAfterRebind({ me, net, group, aRoot, bRoot, bMeta, sha256, aTerm, pushed }) {
  for (const one of net.nodes.values()) net.touch(one);
  await until(() => me.engine.selfRoot() === bRoot, '引擎在 B');
  await me.settled();
  assert.deepEqual(pushed().map(one => one.body.events.filter(record => record.body.type === 'leave').map(record => record.author)), [], '换绑后不从本机推退群');
  const aStore = createGroupStore(me.dir, aRoot), aEvents = (await aStore.exportEvents(group, { limit: 100 })).events;
  assert.equal(aEvents.filter(record => record.author === aRoot && record.body.type === 'leave').length, 1, 'A 的退群已入账');
  assert.deepEqual(await aStore.openEntries(group, aRoot), []);
  assert.deepEqual(await createGroupStore(me.dir, bRoot).meta(group), bMeta, 'B 的待通知记录不动');
  const index = JSON.parse(await readFile(join(me.dir, 'group-attachments', 'index.json'), 'utf8'));
  assert.ok(!index.files[sha256].uses.some(use => use.term === aTerm), 'A 那一期的附件供应已收回');
}

test('宿主已换到 B、Accord 通知还没到时登记失败：补投开流前实时复核身份，不以 B 推 A 的退群', async t => {
  const run = await leaveWhileRebinding(t, async (net, me, b) => me.rebind(b));
  // 检查点：补投读到宿主此刻的个人根（或已经开流推了出去）；复核之后到开流之间只有微任务。
  await until(() => run.checked.length > 0 || run.pushed().length > 0, '补投走到开流前的身份复核');
  await new Promise(setImmediate);
  assert.deepEqual(run.pushed(), []);
  assert.deepEqual(run.checked, [run.bRoot]);
  await keptAfterRebind(run);
});

test('引擎已采纳 B 后登记失败：补投在发起时就停下，不读 Accord 也不开流', async t => {
  const run = await leaveWhileRebinding(t, adopt);
  // 补投是在登记失败、退群报错之前同步发起的，账本已换就当场返回。
  assert.deepEqual([run.checked, run.pushed()], [[], []]);
  await keptAfterRebind(run);
});

test('退群占着群锁时出站同步排队写游标，引擎随后采纳 B：放锁后不把 A 的游标写进 B 的账本', async t => {
  await keptAfterRebind(await leaveWhileRebinding(t, adopt, { late: true }));
});
