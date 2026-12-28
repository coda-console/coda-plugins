import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fsp, { mkdir, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { CARRY_KIND } from '../../../plugins/friend-chat/lib/group-carry.mjs';
import { deriveGroupId, eventHash, signerOf } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { RETRY_MAX } from '../../../plugins/friend-chat/lib/group-sync.mjs';
import { ACCORD, groupNetwork, invite, keypair, until, signGroupEvent } from './group-network-host.mjs';
import { over } from './interaction-fixtures.mjs';
import { oldModules } from './old-modules.mjs';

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

// 真机形状：mini 上旧群的日志只有一行包装好的 text、没有 create（重放到第 1 行是 pending）。
test('坏群日志只隔离该群：健康群与单聊照常，原件原样移出扫描范围、不投影；搬运记录可见后按 create+text 从干净目录恢复，重启可读', async t => {
  const { net, air, mini, bob } = await people(t, { sessions: true }), chat = over(null, [mini, bob], net.clock);
  const { group: healthy } = await air.engine.createGroup({ title: '123' });
  await air.engine.sendText(healthy, '健康群的话');
  await until(async () => (await mini.texts(healthy)).includes('健康群的话'), 'mini 经搬运收到');
  const nonce = randomBytes(16).toString('hex'), broken = deriveGroupId(air.root, air.machine, nonce);
  const create = await signGroupEvent(air, { group: broken, type: 'create', nonce, title: '测试' }, net.clock.now());
  const text = await signGroupEvent(air, { group: broken, type: 'text', termHash: eventHash(create), text: '坏群的话' }, net.clock.now() + 1);
  await mini.stop();
  const bad = Buffer.from(`${JSON.stringify({ receivedAt: net.clock.now(), record: text })}\n`);
  await mkdir(groupDir(mini, broken), { recursive: true });
  await fsp.writeFile(join(groupDir(mini, broken), 'events.ndjson'), bad);

  // 启动阶段：坏群不拖垮模块。
  await mini.start();
  await mini.settled();
  await mini.service.settled();
  const isolated = join(mini.dir, 'roots', digest(mini.root), 'groups-v2-isolated'), [copy] = await fsp.readdir(isolated);
  assert.ok(copy.startsWith(`${digest(broken)}.`));
  assert.deepEqual(await readFile(join(isolated, copy, 'events.ndjson')), bad, '坏原件逐字节留在隔离处');
  await assert.rejects(fsp.stat(groupDir(mini, broken)), { code: 'ENOENT' });
  assert.deepEqual((await mini.engine.listGroups()).map(one => one.group), [healthy]);
  // 群会话由本人一台机器发布，单聊每台各自发布。
  const published = async group => await publishes(air, group) || await publishes(mini, group);
  await until(() => published(healthy), '健康群照常投影');
  assert.ok((await mini.sessions())[`${mini.root}:${bob.root}`], 'mini 照常投影单聊');
  assert.equal(await published(broken), false, '坏群不投影');
  assert.deepEqual(await mini.texts(healthy), ['健康群的话']);
  await mini.engine.sendText(healthy, 'mini 照常发');
  await until(async () => (await air.texts(healthy)).includes('mini 照常发'), 'Air 收到');
  await chat.say(bob, 'bob 单聊', mini);
  await chat.say(mini, 'mini 单聊', bob);
  await assert.rejects(mini.engine.sendText(broken, '不该发出'), { code: 'invalid_state' });

  // 恢复阶段：Air 的同群签名 create、text 搬运记录可见后，经既有扫描与验签补回干净的原群目录。
  await carryEvent(air, text);
  await mini.settled();
  assert.equal((await mini.engine.listGroups()).some(one => one.group === broken), false, '只有 text 时仍隔离');
  await carryEvent(air, create);
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === broken), 'mini 补齐坏群');
  const lines = async () => (await readFile(join(groupDir(mini, broken), 'events.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).record);
  assert.deepEqual((await lines()).map(record => [record.body.type, record.sig]), [['create', create.sig], ['text', text.sig]]);
  assert.deepEqual(await mini.texts(broken), ['坏群的话']);
  await until(() => published(broken), '坏群恢复投影');
  await mini.stop();
  await mini.start();
  await mini.settled();
  assert.deepEqual((await mini.engine.listGroups()).map(one => one.group).sort(), [broken, healthy].sort());
  assert.deepEqual(await mini.texts(broken), ['坏群的话']);
  assert.deepEqual(await readFile(join(isolated, copy, 'events.ndjson')), bad, '隔离副本不被覆写或合并');
  assert.deepEqual(await fsp.readdir(isolated), [copy]);
});

test('隔离落盘失败：坏群原文件不动、不可用，健康群、单聊与同批健康搬运照常；隔离处能写后由引擎自己的重试扫描恢复', async t => {
  const { net, air, mini, bob } = await people(t, { sessions: true }), chat = over(null, [mini, bob], net.clock);
  const { group: healthy } = await air.engine.createGroup({ title: '123' });
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === healthy), 'mini 经搬运补齐');
  const nonce = randomBytes(16).toString('hex'), broken = deriveGroupId(air.root, air.machine, nonce);
  const create = await signGroupEvent(air, { group: broken, type: 'create', nonce, title: '测试' }, net.clock.now());
  const text = await signGroupEvent(air, { group: broken, type: 'text', termHash: eventHash(create), text: '坏群的话' }, net.clock.now() + 1);
  await mini.stop();
  const path = join(groupDir(mini, broken), 'events.ndjson'), bad = `${JSON.stringify({ receivedAt: net.clock.now(), record: text })}\n`;
  const blocker = join(mini.dir, 'roots', digest(mini.root), 'groups-v2-isolated');
  await mkdir(groupDir(mini, broken), { recursive: true });
  await fsp.writeFile(path, bad);
  await fsp.writeFile(blocker, '占住隔离处');
  t.mock.method(console, 'error', () => {});

  await mini.start();
  await mini.settled();
  assert.deepEqual((await mini.engine.listGroups()).map(one => one.group), [healthy]);
  await chat.say(bob, 'bob 单聊', mini);
  await assert.rejects(mini.engine.getGroup(broken), /第 1 行损坏：pending/);
  // 同一批搬运里坏群排在前面（更新），健康群的那条照样收下。
  net.offline(mini);
  await air.engine.sendText(healthy, '同批健康');
  net.clock.pass(10);
  await carryEvent(air, create);
  await carryEvent(air, text);
  net.online(mini);
  await until(async () => (await mini.texts(healthy)).includes('同批健康'), 'mini 收到同批健康搬运');
  await mini.settled();
  assert.equal(await readFile(path, 'utf8'), bad, '隔离失败不删改原文件');
  // 坏群每轮入站都失败，健康群照样往外搬。
  await mini.engine.sendText(healthy, 'mini 在隔离不成时发');
  await until(async () => (await air.texts(healthy)).includes('mini 在隔离不成时发'), 'Air 收到 mini 的健康群消息');

  await rm(blocker);
  await net.clock.advance(RETRY_MAX);
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === broken), 'mini 重试后补齐坏群');
  assert.deepEqual(await mini.texts(broken), ['坏群的话']);
  const [copy] = await fsp.readdir(blocker);
  assert.equal(await readFile(join(blocker, copy, 'events.ndjson'), 'utf8'), bad);
});

test('隔离重建后离线群友的旧同步游标不落进新日志：Bob 持游标 6、坏文件只剩一条 text，mini 重建并再次重启后发的消息 Bob 都收齐，长读接着前进', async t => {
  const { net, air, mini, bob } = await people(t), { group } = await mini.engine.createGroup({ title: '游标' });
  await invite(mini, bob, group);
  for (const text of ['b1', 'b2', 'b3']) await bob.engine.sendText(group, text);
  const cursorOnMini = async () => (await ledger(bob).meta(group)).peerCursors[mini.machine];
  await until(async () => await cursorOnMini() === '6', 'Bob 持有 mini 日志的游标 6');
  await air.stop();
  net.offline(air);
  net.offline(bob);
  await mini.stop();
  // 坏文件只剩一条包装好的 text；三条 text 的搬运记录也不在了，mini 只能重建前三条资格事件。
  const path = join(groupDir(mini, group), 'events.ndjson'), lines = (await readFile(path, 'utf8')).trim().split('\n');
  for (const line of lines.slice(3)) net.carries.delete(`${mini.root}\n${JSON.parse(line).record.id}`);
  await fsp.writeFile(path, `${lines[5]}\n`);
  t.mock.method(console, 'error', () => {});
  await mini.start();
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === group), 'mini 从搬运重建');
  await mini.settled();
  assert.equal((await mini.engine.getGroup(group)).size, 3);
  await mini.engine.sendText(group, '重建后');
  await mini.stop();
  await mini.start();
  await mini.settled();
  await mini.engine.sendText(group, '再启动后');

  net.online(bob);
  const all = ['b1', 'b2', 'b3', '重建后', '再启动后'];
  // 断线退避按测试时钟走：边推进边等。
  let seen = [];
  await until(async () => { await net.clock.advance(RETRY_MAX); seen = await bob.texts(group); return all.every(text => seen.includes(text)); }, 'Bob 收齐重建前后的消息');
  // 长读接着前进：Bob 的游标走到新日志末尾，之后的新消息照常送到。
  const tail = async () => (await ledger(mini).exportEvents(group, { limit: 100 })).nextCursor;
  await until(async () => await cursorOnMini() === await tail(), 'Bob 的游标前进到新日志末尾');
  assert.equal((await ledger(bob).meta(group)).peerGenerations[mini.machine], 1);
  await mini.engine.sendText(group, '追加');
  await until(async () => (await bob.texts(group)).includes('追加'), 'Bob 经长读收到追加');
  await until(async () => await cursorOnMini() === await tail(), 'Bob 的游标再前进');
  assert.deepEqual((await ledger(mini).exportEvents(group, { after: await cursorOnMini() })).events, []);
});

test('Bob 同步过重建群后离线、mini 退回 0.12.0 再发：Bob 重连按 0.12.0 的分页补齐，长读接着前进；mini 再升回来照常', async t => {
  const { net, air, mini, bob } = await people(t), { group } = await mini.engine.createGroup({ title: '回退' }), current = mini.lib;
  const old = await oldModules('0.12.0');
  await invite(mini, bob, group);
  for (const text of ['b1', 'b2']) await bob.engine.sendText(group, text);
  await until(async () => (await mini.texts(group)).includes('b2'), 'mini 收到 Bob 的消息');
  await air.stop();
  net.offline(air);
  // mini 的日志坏到只剩最后一条 text，从搬运重建成新一代。
  await mini.stop();
  const path = join(groupDir(mini, group), 'events.ndjson'), lines = (await readFile(path, 'utf8')).trim().split('\n');
  await fsp.writeFile(path, `${lines.at(-1)}\n`);
  t.mock.method(console, 'error', () => {});
  await mini.start();
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === group) && (await mini.engine.getGroup(group)).size === lines.length, 'mini 从搬运重建');
  assert.equal(await ledger(mini).rebuilt(group), true);
  const cursorOnMini = async () => (await ledger(bob).meta(group)).peerCursors[mini.machine];
  const tail = async () => (await ledger(mini).exportEvents(group, { limit: 100 })).nextCursor;
  const generationOnMini = async () => (await ledger(bob).meta(group)).peerGenerations[mini.machine];
  const logLines = async () => String((await readFile(path, 'utf8')).trim().split('\n').length);
  await mini.engine.sendText(group, '重建后');
  await until(async () => { await net.clock.advance(RETRY_MAX); return (await bob.texts(group)).includes('重建后') && await cursorOnMini() === await tail(); }, 'Bob 同步到重建日志末尾');
  assert.equal(await cursorOnMini(), await logLines(), 'Bob 存的游标是旧版能用的日志位置');
  assert.equal(await generationOnMini(), 1, '代次另存');
  await mini.settled();

  // Bob 离线期间 mini 退回 0.12.0 并发消息；此后 Bob 拒收 mini 的 push，只能靠他自己按游标 pull 与长读。
  net.offline(bob);
  bob.gate = sent => (sent.from === mini.name && sent.stream === 'sync' && sent.body?.op === 'push' ? new Response(null, { status: 503 }) : undefined);
  await mini.stop();
  mini.lib = old;
  await mini.start();
  await mini.settled();
  await mini.engine.sendText(group, '回退后');
  net.online(bob);
  await until(async () => { await net.clock.advance(RETRY_MAX); return (await bob.texts(group)).includes('回退后'); }, 'Bob 重连补齐 0.12.0 发的消息');
  await until(async () => await cursorOnMini() === await tail(), 'Bob 的游标前进到 0.12.0 日志末尾');
  await mini.engine.sendText(group, '回退后再发');
  await until(async () => (await bob.texts(group)).includes('回退后再发') && await cursorOnMini() === await tail(), 'Bob 的游标再前进');
  assert.equal(await cursorOnMini(), await logLines());
  assert.equal(await generationOnMini(), undefined, '0.12.0 不报代次，不记成第 0 代');

  // 再升回本版：仍是重建那一代，Bob 离线期间发的照样补齐。
  net.offline(bob);
  await mini.stop();
  mini.lib = current;
  await mini.start();
  await mini.settled();
  await mini.engine.sendText(group, '升回后');
  net.online(bob);
  await until(async () => { await net.clock.advance(RETRY_MAX); return (await bob.texts(group)).includes('升回后'); }, 'Bob 重连补齐升回后的消息');
  await until(async () => await cursorOnMini() === await tail(), 'Bob 的游标前进到末尾');
  assert.equal(await generationOnMini(), 1, '升回后按代次重新补过');
  assert.deepEqual((await bob.texts(group)).toSorted(), ['b1', 'b2', '升回后', '回退后', '回退后再发', '重建后'].toSorted());
});

test('Bob 持第 1 代位置 6 离线，mini 再次重建成三条资格事件后退回 0.12.0 发第 4 条：回显的 6 不当真，Bob 从头补齐、长读接着前进', async t => {
  const { net, air, mini, bob } = await people(t), { group } = await mini.engine.createGroup({ title: '再重建' });
  const old = await oldModules('0.12.0');
  await invite(mini, bob, group);
  for (const text of ['b1', 'b2']) await bob.engine.sendText(group, text);
  await until(async () => (await mini.texts(group)).includes('b2'), 'mini 收到 Bob 的消息');
  await air.stop();
  net.offline(air);
  t.mock.method(console, 'error', () => {});
  const path = join(groupDir(mini, group), 'events.ndjson'), readLines = async () => (await readFile(path, 'utf8')).trim().split('\n');
  // 日志坏到只剩最后一条 text，mini 从搬运重建。
  const rebuild = async () => {
    await mini.stop();
    await fsp.writeFile(path, `${(await readLines()).at(-1)}\n`);
    await mini.start();
    await until(async () => (await mini.engine.listGroups()).some(one => one.group === group), 'mini 从搬运重建');
  };
  const meta = async () => (await ledger(bob).meta(group)), tail = async () => String((await readLines()).length);
  await rebuild();
  await mini.engine.sendText(group, '重建后');
  await until(async () => { await net.clock.advance(RETRY_MAX); return (await bob.texts(group)).includes('重建后') && (await meta()).peerCursors[mini.machine] === await tail(); }, 'Bob 同步到第 1 代末尾');
  assert.deepEqual([(await meta()).peerCursors[mini.machine], (await meta()).peerGenerations[mini.machine]], ['6', 1], 'Bob 持第 1 代位置 6');
  await mini.settled();

  // Bob 离线、拒收 mini 的 push；三条 text 的搬运记录不在了，mini 再次重建只剩三条资格事件。
  net.offline(bob);
  bob.gate = sent => (sent.from === mini.name && sent.stream === 'sync' && sent.body?.op === 'push' ? new Response(null, { status: 503 }) : undefined);
  for (const line of (await readLines()).slice(3)) net.carries.delete(`${mini.root}\n${JSON.parse(line).record.id}`);
  await rebuild();
  await until(async () => (await mini.engine.getGroup(group)).size === 3, 'mini 第 2 代只有三条资格事件');
  await mini.stop();
  mini.lib = old;
  await mini.start();
  await mini.settled();
  await mini.engine.sendText(group, '第 4 条');
  assert.equal(await tail(), '4');

  net.online(bob);
  await until(async () => { await net.clock.advance(RETRY_MAX); return (await bob.texts(group)).includes('第 4 条'); }, 'Bob 重连从头补齐第 4 条');
  await until(async () => (await meta()).peerCursors[mini.machine] === await tail(), 'Bob 存下 0.12.0 日志里的真实位置');
  assert.equal(Object.hasOwn((await meta()).peerGenerations, mini.machine), false, '0.12.0 没报代次，不记成第 0 代');
  await mini.engine.sendText(group, '长读');
  await until(async () => (await bob.texts(group)).includes('长读') && (await meta()).peerCursors[mini.machine] === await tail(), 'Bob 经长读收到并前进');
});

test('Bob 从 0.12.0 存下无代次位置 6 后离线，mini 升级隔离重建成三条资格事件、退回 0.12.0 再发第 4 条起的多页：Bob 本轮从头读一次、接着翻页，长读接着前进', async t => {
  const { net, air, mini, bob } = await people(t), { group } = await mini.engine.createGroup({ title: '无代次' }), current = mini.lib;
  const old = await oldModules('0.12.0');
  await invite(mini, bob, group);
  await air.stop();
  net.offline(air);
  t.mock.method(console, 'error', () => {});
  const path = join(groupDir(mini, group), 'events.ndjson'), readLines = async () => (await readFile(path, 'utf8')).trim().split('\n');
  const meta = async () => (await ledger(bob).meta(group)), tail = async () => String((await readLines()).length);
  // mini 先退到 0.12.0，Bob 跟它同步到位置 6：回答没有代次，Bob 不记代次。
  await mini.stop();
  mini.lib = old;
  await mini.start();
  await mini.settled();
  for (const text of ['b1', 'b2', 'b3']) await bob.engine.sendText(group, text);
  await until(async () => { await net.clock.advance(RETRY_MAX); return (await meta()).peerCursors[mini.machine] === '6' && await tail() === '6'; }, 'Bob 从 0.12.0 存下位置 6');
  assert.equal(Object.hasOwn((await meta()).peerGenerations, mini.machine), false, 'Bob 没有代次可证明位置 6');
  await mini.settled();

  // Bob 离线、拒收 mini 的 push；三条 text 的搬运记录不在了，mini 用本版隔离重建只剩三条资格事件，再退回 0.12.0 追加。
  net.offline(bob);
  bob.gate = sent => (sent.from === mini.name && sent.stream === 'sync' && sent.body?.op === 'push' ? new Response(null, { status: 503 }) : undefined);
  for (const line of (await readLines()).slice(3)) net.carries.delete(`${mini.root}\n${JSON.parse(line).record.id}`);
  await mini.stop();
  await fsp.writeFile(path, `${(await readLines()).at(-1)}\n`);
  mini.lib = current;
  await mini.start();
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === group) && (await mini.engine.getGroup(group)).size === 3, 'mini 重建出三条资格事件');
  assert.equal(await ledger(mini).rebuilt(group), true);
  await mini.stop();
  mini.lib = old;
  await mini.start();
  await mini.settled();
  // 第 4 条起共 101 条，本轮要翻过一页。
  const sent = ['第 4 条', ...Array.from({ length: 100 }, (_, index) => `补 ${index}`)];
  for (const text of sent) await mini.engine.sendText(group, text);
  assert.equal(await tail(), '104');

  const mark = net.log.length, pulls = () => net.log.slice(mark).filter(one => one.from === bob.name && one.stream === 'sync' && one.body?.op === 'pull').map(one => one.body.after);
  net.online(bob);
  // mini 日志里的每一条 Bob 都有（消息页只看得到最近 100 条）。
  const hasAll = async () => (await Promise.all((await readLines()).map(line => ledger(bob).has(group, eventHash(JSON.parse(line).record))))).every(Boolean);
  await until(async () => { await net.clock.advance(RETRY_MAX); return await hasAll(); }, 'Bob 重连从头补齐第 4 条起的全部');
  assert.equal((await ledger(bob).info(group)).texts, 3 + sent.length);
  await until(async () => (await meta()).peerCursors[mini.machine] === await tail(), 'Bob 存下 0.12.0 日志里的真实位置');
  assert.deepEqual(pulls(), ['6', undefined, '100'], '本轮只从头读一次，后续分页用本轮确认的位置');
  assert.equal(Object.hasOwn((await meta()).peerGenerations, mini.machine), false, '0.12.0 没报代次，不记成第 0 代');
  await mini.engine.sendText(group, '长读');
  await until(async () => (await bob.texts(group)).includes('长读') && (await meta()).peerCursors[mini.machine] === await tail(), 'Bob 经长读收到并前进');
  assert.deepEqual(pulls(), ['6', undefined, '100'], '长读接着前进，不再重拉');
});

test('0.12.0 的 Bob 存下位置 6 后离线，mini 重建成三条资格事件再发第 4 条：pull 与 events 都明确拒绝、提示升级，Bob 升级后从头补齐；新版首次连接的 Carol 照常同步', async t => {
  const net = groupNetwork(t), old = await oldModules('0.12.0');
  const air = await net.node('air'), mini = await net.node('mini', { sameRoot: air }), bob = await net.node('bob', { lib: old }), current = mini.lib;
  net.befriend(mini, bob);
  const { group } = await mini.engine.createGroup({ title: '旧收端' });
  await invite(mini, bob, group);
  await air.stop();
  net.offline(air);
  t.mock.method(console, 'error', () => {});
  const path = join(groupDir(mini, group), 'events.ndjson'), readLines = async () => (await readFile(path, 'utf8')).trim().split('\n');
  const cursorOnMini = async () => (await old.createGroupStore(bob.dir, bob.root).meta(group)).peerCursors[mini.machine], tail = async () => String((await readLines()).length);
  for (const text of ['b1', 'b2', 'b3']) await bob.engine.sendText(group, text);
  await until(async () => { await net.clock.advance(RETRY_MAX); return await cursorOnMini() === '6' && await tail() === '6'; }, '0.12.0 的 Bob 存下位置 6');
  await mini.settled();

  // Bob 离线、拒收 mini 的 push；三条 text 的搬运记录不在了，mini 隔离重建只剩三条资格事件，再发第 4 条。
  net.offline(bob);
  bob.gate = sent => (sent.from === mini.name && sent.stream === 'sync' && sent.body?.op === 'push' ? new Response(null, { status: 503 }) : undefined);
  for (const line of (await readLines()).slice(3)) net.carries.delete(`${mini.root}\n${JSON.parse(line).record.id}`);
  await mini.stop();
  await fsp.writeFile(path, `${(await readLines()).at(-1)}\n`);
  await mini.start();
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === group) && (await mini.engine.getGroup(group)).size === 3, 'mini 重建出三条资格事件');
  await mini.engine.sendText(group, '第 4 条');
  assert.equal(await tail(), '4');

  const mark = net.log.length, fromBob = stream => net.log.slice(mark).filter(one => one.from === bob.name && one.to === mini.name && one.stream === stream);
  net.online(bob);
  const answered = () => fromBob('sync').filter(one => one.body?.op === 'pull' && one.status !== undefined);
  await until(async () => { await net.clock.advance(RETRY_MAX); return answered().length >= 2 || fromBob('events').length > 0; }, 'Bob 重连');
  const pulls = answered();
  assert.deepEqual([...new Set(pulls.map(one => `${one.body.after}/${one.body.generation}/${one.status}`))], ['6/undefined/409'], 'pull 明确拒绝');
  assert.ok(pulls.length >= 2, 'Bob 一直在重试');
  assert.deepEqual(fromBob('events'), [], '没当成同步成功去长读');
  assert.equal(await cursorOnMini(), '6');
  assert.equal((await bob.texts(group)).includes('第 4 条'), false);
  // 旧版长读也只带 after：同样明确拒绝，不给空的长读。
  const suffix = `/${[`link:${mini.name}`, 'coda-tailnet/test', 'friend-chat/group-sync@1', mini.syncRecordId].map(encodeURIComponent).join('/')}/streams/events`;
  const refused = await bob.open({ suffix, search: `?group=${encodeURIComponent(group)}&after=6` });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /升级/);

  // Bob 升级：带着无代次的位置 6 按第 0 代问，mini 从头给；之后的长读带代次前进。
  await bob.stop();
  bob.lib = current;
  await bob.start();
  const generation = (await ledger(mini).exportEvents(group, { limit: 1 })).generation;
  await until(async () => { await net.clock.advance(RETRY_MAX); return (await bob.texts(group)).includes('第 4 条'); }, '升级后的 Bob 补齐第 4 条');
  await until(async () => await cursorOnMini() === await tail(), 'Bob 存下这一代的末尾');
  assert.equal((await ledger(bob).meta(group)).peerGenerations[mini.machine], generation);
  await mini.engine.sendText(group, '长读');
  await until(async () => (await bob.texts(group)).includes('长读') && await cursorOnMini() === await tail(), 'Bob 经长读收到并前进');

  // 新版的 Carol 首次连接这个重建群，本地没有游标。
  const carol = await net.node('carol');
  net.befriend(mini, carol);
  await invite(mini, carol, group);
  await until(async () => { await net.clock.advance(RETRY_MAX); return (await carol.texts(group)).includes('长读'); }, 'Carol 补齐');
  await mini.engine.sendText(group, '给 Carol');
  await until(async () => (await carol.texts(group)).includes('给 Carol') && (await ledger(carol).meta(group)).peerCursors[mini.machine] === await tail(), 'Carol 经长读收到并前进');
  assert.equal((await ledger(carol).meta(group)).peerGenerations[mini.machine], generation);
});

// 只对 `match(...参数)` 为真的 fs/promises `method` 调用注入 EACCES，与运行测试的 Unix 用户权限无关；`restore()` 撤销（清理时也撤销），`denied()` 数注入了几次。
function denyFs(t, method, match) {
  const real = fsp[method];
  let count = 0, on = true;
  const stub = t.mock.method(fsp, method, async (...args) => {
    if (on && match(...args)) { count += 1; throw Object.assign(new Error('没有权限'), { code: 'EACCES' }); }
    return real(...args);
  });
  syncBuiltinESMExports();
  const restore = () => {
    if (!on) return;
    on = false;
    stub.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(restore);
  return { restore, denied: () => count };
}

test('隔离目录没有权限（EACCES）：健康群与单聊照常，坏群原件不动、不投影', async t => {
  const { net, air, mini, bob } = await people(t, { sessions: true }), chat = over(null, [mini, bob], net.clock);
  const { group: healthy } = await air.engine.createGroup({ title: '123' });
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === healthy), 'mini 经搬运补齐');
  const nonce = randomBytes(16).toString('hex'), broken = deriveGroupId(air.root, air.machine, nonce);
  const create = await signGroupEvent(air, { group: broken, type: 'create', nonce, title: '测试' }, net.clock.now());
  const text = await signGroupEvent(air, { group: broken, type: 'text', termHash: eventHash(create), text: '坏群的话' }, net.clock.now() + 1);
  await mini.stop();
  const path = join(groupDir(mini, broken), 'events.ndjson'), bad = `${JSON.stringify({ receivedAt: net.clock.now(), record: text })}\n`;
  const isolated = join(mini.dir, 'roots', digest(mini.root), 'groups-v2-isolated');
  await mkdir(groupDir(mini, broken), { recursive: true });
  await fsp.writeFile(path, bad);
  // 移进隔离处的 rename 没有权限。
  const fault = denyFs(t, 'rename', (from, to) => String(to).startsWith(`${isolated}${sep}`));
  t.mock.method(console, 'error', () => {});
  try {
    await mini.start();
    await mini.settled();
    assert.deepEqual((await mini.engine.listGroups()).map(one => one.group), [healthy]);
    await chat.say(bob, 'bob 单聊', mini);
    await chat.say(mini, 'mini 单聊', bob);
    await mini.engine.sendText(healthy, 'mini 照常发');
    await until(async () => (await air.texts(healthy)).includes('mini 照常发'), 'Air 收到');
    assert.equal(await readFile(path, 'utf8'), bad);
    assert.ok(fault.denied() > 0, '隔离的 rename 遇到了 EACCES');
  } finally { fault.restore(); }
});

// 群 `group` 的重建代次文件（身份账本根下，不在 groups-v2 里）。
const generationFile = (node, group) => join(node.dir, 'roots', digest(node.root), `${digest(group)}.rebuild.json`);

test('只有一群的代次文件读不了（EACCES）：那群这一轮不可用、原件不动，健康群与单聊照常启动；权限恢复后重启照常', async t => {
  const { net, air, mini, bob } = await people(t, { sessions: true }), chat = over(null, [mini, bob], net.clock);
  const { group: healthy } = await air.engine.createGroup({ title: '健康' }), { group: other } = await air.engine.createGroup({ title: '另一群' });
  await air.engine.sendText(other, '另一群的话');
  await until(async () => (await mini.texts(other)).includes('另一群的话'), 'mini 经搬运补齐两个群');
  await mini.stop();
  const marker = generationFile(mini, other), events = join(groupDir(mini, other), 'events.ndjson'), before = await readFile(events);
  await fsp.writeFile(marker, `${JSON.stringify({ v: 1, generation: 1, used: true })}\n`, { mode: 0o600 });
  // 只有这群的代次文件读不了。
  const fault = denyFs(t, 'readFile', file => String(file) === marker);
  const errors = t.mock.method(console, 'error', () => {});
  try {
    await mini.start();
    await mini.settled();
    assert.deepEqual((await mini.engine.listGroups()).map(one => one.group), [healthy]);
    assert.ok(errors.mock.calls.some(({ arguments: [message] }) => String(message).includes(marker)), '日志写明是哪个代次文件');
    await chat.say(bob, 'bob 单聊', mini);
    await chat.say(mini, 'mini 单聊', bob);
    await mini.engine.sendText(healthy, 'mini 照常发');
    await until(async () => (await air.texts(healthy)).includes('mini 照常发'), 'Air 收到');
    assert.deepEqual(await readFile(events), before, '原件不动');
    assert.ok(fault.denied() > 0, '代次文件的读取遇到了 EACCES');
  } finally { fault.restore(); }
  await mini.stop();
  await mini.start();
  await mini.settled();
  assert.deepEqual((await mini.engine.listGroups()).map(one => one.group).sort(), [healthy, other].sort());
  assert.equal((await ledger(mini).exportEvents(other, { limit: 100 })).generation, 1, '仍是第 1 代，不落回第 0 代');
});

test('本地群只因代次文件读不了没登记、搬运目录为空：同一进程恢复读权限，不重启、没有新消息也重新登记群与会话并恢复同步，健康群与单聊照常', async t => {
  const net = groupNetwork(t), mini = await net.node('mini', { sessions: true }), bob = await net.node('bob', { sessions: true }), chat = over(null, [mini, bob], net.clock);
  net.befriend(mini, bob);
  const { group: healthy } = await mini.engine.createGroup({ title: '健康' }), { group: local } = await mini.engine.createGroup({ title: '本地' });
  await invite(mini, bob, healthy);
  await invite(mini, bob, local);
  await mini.engine.sendText(local, '本地群的话');
  await until(async () => (await bob.texts(local)).includes('本地群的话'), 'bob 收到本地群的话');
  await until(async () => await publishes(mini, local), 'mini 发布本地群的会话');
  await mini.stop();
  const marker = generationFile(mini, local), size = (await ledger(mini).info(local)).size, base = join(mini.dir, 'roots', digest(mini.root), 'groups-v2');
  await fsp.writeFile(marker, `${JSON.stringify({ v: 1, generation: 1, used: true })}\n`, { mode: 0o600 });
  // 只对这个代次文件注入 EACCES，恢复时撤销；顺带数群目录被枚举了几次。
  const realRead = fsp.readFile, realList = fsp.readdir;
  let denied = true, scans = 0;
  const reads = t.mock.method(fsp, 'readFile', async (file, ...rest) => {
    if (denied && String(file) === marker) throw Object.assign(new Error('没有权限'), { code: 'EACCES' });
    return realRead(file, ...rest);
  });
  const lists = t.mock.method(fsp, 'readdir', async (path, ...rest) => { if (String(path) === base) scans++; return realList(path, ...rest); });
  syncBuiltinESMExports();
  t.after(() => { reads.mock.restore(); lists.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(console, 'error', () => {});
  await mini.start();
  await mini.settled();
  await mini.service.settled();
  assert.deepEqual((await mini.engine.listGroups()).map(one => one.group), [healthy]);
  assert.equal(await publishes(mini, local), false);
  assert.deepEqual((await mini.coda.query({ kind: ACCORD, id: 'local' }, 'records', { kind: CARRY_KIND, author: mini.root })).records, [], '搬运目录为空');
  await chat.say(bob, 'bob 单聊', mini);
  await mini.engine.sendText(healthy, '扣住时照常发');
  await until(async () => (await bob.texts(healthy)).includes('扣住时照常发'), 'bob 收到健康群消息');

  // 读权限恢复、不重启、没有新消息：延后重试的那轮对齐重读这个群。
  const scanned = scans;
  denied = false;
  await net.clock.advance(RETRY_MAX);
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === local), 'mini 重新登记本地群');
  await until(async () => await publishes(mini, local), 'mini 重新投影本地群的会话');
  assert.equal(scans, scanned, '没有重新枚举群目录');
  assert.equal((await ledger(mini).info(local)).size, size, '没有新增事件');
  assert.deepEqual(await mini.texts(local), ['本地群的话']);
  assert.deepEqual((await mini.coda.query({ kind: ACCORD, id: 'local' }, 'records', { kind: CARRY_KIND, author: mini.root })).records, [], '不靠搬运');
  await mini.engine.sendText(local, '恢复后');
  await until(async () => (await bob.texts(local)).includes('恢复后'), 'bob 收到恢复后的本地群消息');
  assert.ok(await publishes(mini, healthy));
  await chat.say(mini, 'mini 单聊', bob);
  await mini.engine.sendText(healthy, '恢复后照常发');
  await until(async () => (await bob.texts(healthy)).includes('恢复后照常发'), 'bob 收到');
});

test('只有待处理邀请、本人从没入过群的群因代次文件读不了没登记：同一进程恢复读权限，不重启、不重投、不靠搬运，原邀请重新列出并能同意', async t => {
  const net = groupNetwork(t), mini = await net.node('mini'), bob = await net.node('bob');
  net.befriend(mini, bob);
  const { group } = await mini.engine.createGroup({ title: '待办' });
  await mini.engine.inviteFriend(group, mini.friend(bob));
  await until(async () => (await bob.engine.listPendingInvites()).some(one => one.group === group), 'bob 收到邀请');
  await mini.settled();
  const pending = await bob.engine.listPendingInvites(), base = join(bob.dir, 'roots', digest(bob.root), 'groups-v2');
  assert.equal(await ledger(bob).entered(group, bob.root), false, 'bob 从没入过群');
  // 邀请人离线：这期间不会有重投。
  net.offline(mini);
  await bob.stop();
  const marker = generationFile(bob, group);
  await fsp.writeFile(marker, `${JSON.stringify({ v: 1, generation: 1, used: true })}\n`, { mode: 0o600 });
  // 只对这个代次文件注入 EACCES，恢复时撤销；顺带数群目录被枚举了几次。
  const realRead = fsp.readFile, realList = fsp.readdir;
  let denied = true, scans = 0;
  const reads = t.mock.method(fsp, 'readFile', async (file, ...rest) => {
    if (denied && String(file) === marker) throw Object.assign(new Error('没有权限'), { code: 'EACCES' });
    return realRead(file, ...rest);
  });
  const lists = t.mock.method(fsp, 'readdir', async (path, ...rest) => { if (String(path) === base) scans++; return realList(path, ...rest); });
  syncBuiltinESMExports();
  t.after(() => { reads.mock.restore(); lists.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(console, 'error', () => {});
  await bob.start();
  await bob.settled();
  assert.deepEqual(await bob.engine.listPendingInvites(), [], '扣住时不列');

  const scanned = scans;
  denied = false;
  await net.clock.advance(RETRY_MAX);
  await until(async () => (await bob.engine.listPendingInvites()).length > 0, 'bob 重新列出原邀请');
  assert.deepEqual(await bob.engine.listPendingInvites(), pending, '同一封邀请、同一邀请人');
  assert.equal(scans, scanned, '没有重新枚举群目录');
  assert.deepEqual((await bob.coda.query({ kind: ACCORD, id: 'local' }, 'records', { kind: CARRY_KIND, author: bob.root })).records, [], '不靠搬运');
  net.online(mini);
  await bob.engine.acceptInvite(group);
  await until(async () => (await mini.engine.getGroup(group)).members.some(member => member.author === bob.root), 'mini 看到 bob 入群');
});

test('启动枚举之后旧进程才把群写进同一账本、搬运原件全是已有的：不重启、没有新入账也登记该群并发布会话，健康群照常', async t => {
  const { net, air, mini } = await people(t, { sessions: true });
  await air.host.setSettings({ 'friend-chat.provideSessions': false });
  const { group: healthy } = await air.engine.createGroup({ title: '健康' });
  await until(async () => await publishes(mini, healthy), 'mini 发布健康群的会话');
  await mini.settled();
  // mini 已启动、枚举过群目录；离线期间 Air 建群，搬运记录 mini 暂时读不到。
  net.offline(mini);
  const { group: late } = await air.engine.createGroup({ title: '后写' });
  await air.engine.sendText(late, '后写群的话');
  // 换版本时还活着的旧进程把这些原件写进 mini 的同一账本。
  const { events } = await ledger(air).exportEvents(late, { limit: 100 });
  assert.ok((await ledger(mini).ingest(late, events.map(record => ({ record, signer: signerOf(record) })))).every(one => one.status === 'accepted'));
  const size = (await ledger(mini).info(late)).size;
  assert.equal((await mini.engine.listGroups()).some(one => one.group === late), false);

  net.online(mini);
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === late), 'mini 登记后写的群');
  await until(async () => await publishes(mini, late), 'mini 发布后写群的会话');
  assert.equal((await ledger(mini).info(late)).size, size, '搬来的全是已有原件，没有新入账');
  assert.deepEqual(await mini.texts(late), ['后写群的话']);
  assert.ok(await publishes(mini, healthy));
  await mini.engine.sendText(healthy, 'mini 照常发');
  await until(async () => (await air.texts(healthy)).includes('mini 照常发'), 'Air 收到');
});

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
