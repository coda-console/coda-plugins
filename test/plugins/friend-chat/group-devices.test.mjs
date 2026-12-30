import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fsp, { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { CARRY_KIND } from '../../../plugins/friend-chat/lib/group-carry.mjs';
import { deriveGroupId, eventHash } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { ACCORD, groupNetwork, invite, until, signGroupEvent } from './group-network-host.mjs';
import { over } from './interaction-fixtures.mjs';

const names = async (node, group) => (await node.engine.membership.getGroup(group)).members.map(one => one.author).sort();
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
  const { air, mini, bob } = await people(t), { group } = await air.engine.membership.createGroup({ title: '小组' });
  await until(async () => (await mini.engine.membership.listGroups()).some(one => one.group === group && one.active), 'mini 补齐了群');
  assert.deepEqual(air.engine.membership.listInvitees(), []);
  assert.deepEqual(mini.engine.membership.listInvitees(), [{ author: bob.root, outdated: false }]);
  await invite(mini, bob, group);
  await until(async () => (await names(air, group)).length === 2, 'Air 看到 bob 入群');
  assert.deepEqual(await names(air, group), [air.root, bob.root].sort(), '本人两台只算一个人');

  await bob.engine.messages.sendText(group, 'bob 说');
  await until(async () => (await air.texts(group)).includes('bob 说'), 'Air 经 mini 收到');
  await air.engine.messages.sendText(group, 'Air 说');
  await until(async () => (await bob.texts(group)).includes('Air 说'), 'bob 经 mini 收到');
  await mini.engine.messages.sendText(group, 'mini 说');
  for (const node of [air, bob, mini]) await until(async () => (await node.texts(group)).length === 3, `${node.name} 收齐`);
  const filter = { kind: CARRY_KIND, author: air.root };
  assert.ok((await mini.coda.query({ kind: ACCORD, id: 'local' }, 'records', filter)).records.length > 0);
  assert.deepEqual((await bob.coda.query({ kind: ACCORD, id: 'local' }, 'records', filter)).records, []);
  const carries = [...air.publishes, ...mini.publishes].filter(one => one.kind === CARRY_KIND);
  assert.ok(carries.length > 0 && carries.every(record => record.audience.length === 0));
});

test('会话只由一台在线机器发布；那台离线换另一台，回来后不抢回去；关了显示的不参选', async t => {
  const { net, air, mini } = await people(t, { sessions: true }), { group } = await mini.engine.membership.createGroup({ title: '群' });
  await until(async () => await publishes(mini, group), 'mini 发布');
  await until(async () => (await air.engine.membership.listGroups()).length === 1, 'Air 有群');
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
  const { group } = await air.engine.membership.createGroup({ title: '群' });
  await until(async () => (await mini.engine.membership.getGroup(group)).active, 'mini 已补齐建群');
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
  assert.deepEqual(await mini.engine.membership.listGroups(), []);
  assert.equal(await ledger(mini).has(group, eventHash(record)), false);
});

test('在没有好友通道的那台上退群：另一台随之停下，并替它告诉群友', async t => {
  const { net, air, mini, bob } = await people(t), { group } = await mini.engine.membership.createGroup({ title: '群' });
  await invite(mini, bob, group);
  await until(async () => (await air.engine.membership.listGroups()).some(one => one.active), 'Air 补齐');
  await until(() => net.pipes(mini, bob) > 0, '在同步');
  await air.engine.membership.leaveGroup(group);
  await until(async () => (await names(bob, group)).join() === bob.root, 'bob 看到退群');
  await until(() => net.pipes(mini, bob) === 0, 'mini 与 bob 的长读断开');
});

test('Air 建的群经搬运落盘到 mini；Air 离线、搬运记录清空后只重启 mini，群与同一条签名 create 从 mini 磁盘恢复，Air 回来后两台互通', async t => {
  const { net, air, mini } = await people(t), { group } = await air.engine.membership.createGroup({ title: '验收' });
  await air.engine.messages.sendText(group, '重启前');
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
  assert.deepEqual((await mini.engine.membership.listGroups()).map(one => [one.group, one.title, one.active]), [[group, '验收', true]]);
  assert.equal(await ledger(mini).has(group, eventHash(carried)), true);
  assert.deepEqual(await creates(), before);
  assert.deepEqual(await mini.texts(group), ['重启前']);
  assert.ok([...net.carries.values()].every(({ from }) => from === mini), '重启后的搬运记录只来自 mini 自己');

  net.online(air);
  await air.start();
  await mini.engine.messages.sendText(group, 'mini 重启后说');
  await until(async () => (await air.texts(group)).includes('mini 重启后说'), 'Air 收到 mini 的');
  await air.engine.messages.sendText(group, 'Air 回来说');
  await until(async () => (await mini.texts(group)).includes('Air 回来说'), 'mini 收到 Air 的');
});
const groupDir = (node, group) => join(node.dir, 'roots', digest(node.root), 'groups-v2', digest(group));

test('启动时有一个坏群目录：插件照常激活，健康群与单聊照常，坏群不投影，原目录整个移进旁路目录、文件原样', async t => {
  const { net, air, mini, bob } = await people(t, { sessions: true }), chat = over(null, [mini, bob], net.clock);
  const { group: healthy } = await air.engine.membership.createGroup({ title: '健康' });
  await air.engine.messages.sendText(healthy, '健康群的话');
  await until(async () => (await mini.texts(healthy)).includes('健康群的话'), 'mini 经搬运收到');
  // 坏群只有 text、缺 create，连同 state.json 放进 mini 的群目录。
  const nonce = randomBytes(16).toString('hex'), broken = deriveGroupId(air.root, air.machine, nonce);
  const create = await signGroupEvent(air, { group: broken, type: 'create', nonce, title: '坏' }, net.clock.now());
  const text = await signGroupEvent(air, { group: broken, type: 'text', termHash: eventHash(create), text: '坏群的话' }, net.clock.now() + 1);
  await mini.stop();
  const dir = groupDir(mini, broken), files = { 'events.ndjson': `${JSON.stringify({ receivedAt: net.clock.now(), record: text })}\n`, 'state.json': `${JSON.stringify({ v: 2, group: broken })}\n` };
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) await fsp.writeFile(join(dir, name), content);
  const errors = t.mock.method(console, 'error', () => {});

  await mini.start();
  await mini.settled();
  await mini.service.settled();
  const aside = join(mini.dir, 'roots', digest(mini.root), 'groups-v2.discarded'), moved = await fsp.readdir(aside);
  assert.equal(moved.length, 1);
  assert.ok(moved[0].startsWith(`${digest(broken)}.`));
  for (const [name, content] of Object.entries(files)) assert.equal(await readFile(join(aside, moved[0], name), 'utf8'), content, `${name} 原样在旁路目录`);
  await assert.rejects(fsp.stat(dir), { code: 'ENOENT' });
  const logged = errors.mock.calls.map(call => call.arguments.join(' ')).filter(line => line.includes(broken));
  assert.equal(logged.length, 1);
  assert.ok(logged[0].includes(dir) && logged[0].includes(join(aside, moved[0])) && logged[0].includes('第 1 行损坏'), logged[0]);

  assert.deepEqual((await mini.engine.membership.listGroups()).map(one => one.group), [healthy]);
  const published = async group => await publishes(air, group) || await publishes(mini, group);
  await until(() => published(healthy), '健康群照常投影');
  assert.equal(await published(broken), false, '坏群不投影');
  await mini.engine.messages.sendText(healthy, 'mini 照常发');
  await until(async () => (await air.texts(healthy)).includes('mini 照常发'), 'Air 收到');
  await chat.say(bob, 'bob 单聊', mini);
  await chat.say(mini, 'mini 单聊', bob);
});

test('坏群目录移走后，经本人另一台的搬运记录在原路径补回，照常投影', async t => {
  const { net, air, mini } = await people(t, { sessions: true }), { group } = await air.engine.membership.createGroup({ title: '要补回的' });
  await air.engine.messages.sendText(group, '补回的话');
  await until(async () => (await mini.texts(group)).includes('补回的话'), 'mini 经搬运收到');
  await mini.stop();
  const path = join(groupDir(mini, group), 'events.ndjson'), bad = `{坏\n${await readFile(path, 'utf8')}`;
  await fsp.writeFile(path, bad);
  t.mock.method(console, 'error', () => {});

  await mini.start();
  await until(async () => (await mini.engine.membership.listGroups()).some(one => one.group === group), 'mini 补回群');
  assert.deepEqual(await mini.texts(group), ['补回的话']);
  const types = (await readFile(path, 'utf8')).trim().split('\n').map(one => JSON.parse(one).record.body.type);
  assert.ok(types.includes('create') && types.includes('text'), '原路径重新落盘');
  const aside = join(mini.dir, 'roots', digest(mini.root), 'groups-v2.discarded'), [moved] = await fsp.readdir(aside);
  assert.equal(await readFile(join(aside, moved, 'events.ndjson'), 'utf8'), bad, '坏原件留在旁路目录');
  await until(async () => await publishes(air, group) || await publishes(mini, group), '照常投影');
});
