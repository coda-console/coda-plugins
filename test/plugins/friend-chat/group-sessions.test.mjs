import assert from 'node:assert/strict';
import { test } from 'node:test';
import { titleOf, XS_A, XS_B } from '../../helpers/accord-keys.mjs';
import { CARRY_KIND } from '../../../plugins/friend-chat/lib/group-carry.mjs';
import { eventHash, signerOf } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { createGroupViewBridge } from '../../../plugins/friend-chat/lib/group-view-bridge.mjs';
import { actor, key as keyAt } from './group-fixtures.mjs';
import { talk } from './interaction-fixtures.mjs';
import { HOUR, groupNetwork, invite, until, signGroupEvent, pushGroupEvents } from './group-network-host.mjs';

const keyOf = (node, group) => `${node.root}:${group}`;
const sessionOf = async (node, group) => (await node.sessions())[keyOf(node, group)];
const has = (node, group, text) => async () => (await node.texts(group)).includes(text);
const texts = async (node, key, input) => (await node.read(key, input)).messages.map(message => message.text);
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code && error.effects === 'none');

// A 建群并邀请 B、C 入群：三端都起了会话投影。
async function trio(t, options = {}) {
  const net = groupNetwork(t);
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(name => net.node(name, { sessions: true, ...options[name] })));
  net.befriend(a, b);
  net.befriend(a, c);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(a, c, group);
  for (const node of [a, b, c]) await until(async () => (await sessionOf(node, group))?.status.participants.length === 3, `${node.name} 投影出群会话`);
  return { net, a, b, c, group };
}

test('read 带 sender 与 senderName，已退群成员的历史发言仍显示名字；post 发纯文本，返回的 cursor 与 status.head 一致，群友收得到', async t => {
  const { net, a, b, c, group } = await trio(t);
  const sent = await b.post(keyOf(b, group), { text: '大家好' });
  assert.match(sent.message.cursor, /^\d{1,16}\/[0-9a-f]{64}$/);
  assert.equal((await sessionOf(b, group)).status.head, sent.message.cursor, '发完立即推进 head，宿主据此不给自己的发言推送');
  await until(has(a, group, '大家好'), 'A 收到');
  await until(has(c, group, '大家好'), 'C 收到');
  const [message] = (await a.read(keyOf(a, group))).messages;
  assert.deepEqual(message, { id: sent.message.id, cursor: sent.message.cursor, sender: b.root, senderName: titleOf(b.root), text: '大家好', parts: [{ type: 'text', text: '大家好' }], createdAt: message.createdAt });
  await until(async () => (await sessionOf(a, group)).status.head === sent.message.cursor, 'A 的 head 推进');

  net.clock.pass(10);
  const reply = await c.post(keyOf(c, group), { text: '收到' });
  await until(has(a, group, '收到'), 'A 收到回复');
  assert.equal((await a.read(keyOf(a, group))).cursor, reply.message.cursor);
  await c.engine.membership.leaveGroup(group);
  await until(async () => (await sessionOf(a, group)).status.participants.length === 2, 'A 看到 C 退群');
  const after = (await a.read(keyOf(a, group))).messages.at(-1);
  assert.deepEqual([after.sender, after.senderName, after.text], [c.root, titleOf(c.root), '收到']);
});

test('退群后：有历史的群会话转 unreachable 仍可读、不能发；没有历史的群会话撤下', async t => {
  const { a, b, c, group } = await trio(t);
  const sent = await c.post(keyOf(c, group), { text: '我先说一句' });
  await until(has(a, group, '我先说一句'), 'A 收到');
  const { group: empty } = await a.engine.membership.createGroup({ title: '空群' });
  await invite(a, c, empty);
  await until(async () => (await sessionOf(c, empty))?.status.state === 'active', 'C 投影出空群');

  await c.engine.membership.leaveGroup(group);
  await c.engine.membership.leaveGroup(empty);
  await until(async () => (await sessionOf(c, empty)) === undefined, '没有历史的群撤下');
  await until(async () => (await sessionOf(c, group)).status.state === 'unreachable', '有历史的群转 unreachable');
  const left = await sessionOf(c, group);
  assert.match(left.status.reason, /不在这个群/);
  assert.equal(left.status.head, sent.message.cursor);
  assert.deepEqual(await texts(c, keyOf(c, group)), ['我先说一句']);
  const { id } = left, one = (await c.self('list-sessions')).sessions.find(session => session.recordId === id);
  assert.deepEqual([one.title, one.sender, one.recipients.map(person => person.id), one.state], ['小组', null, [a.root, b.root].sort(), 'unreachable'], '代发查询列得出');
  await rejects(c.self('resolve-session', { record: id, requireActive: true }), 'invalid_state');
  await rejects(c.post(keyOf(c, group), { text: '走了还说' }), 'invalid_state');
  assert.deepEqual(await texts(c, keyOf(c, group)), ['我先说一句']);
  assert.equal((await sessionOf(c, group)).status.head, sent.message.cursor, '拒发不改 head');
});

test('重启重放后会话记录一模一样（head 不变，不会二次提醒）', async t => {
  const { a, b, group } = await trio(t);
  await b.post(keyOf(b, group), { text: '一' });
  await until(has(a, group, '一'), 'A 收到第一条');
  const firstRead = await a.read(keyOf(a, group));
  const second = await b.post(keyOf(b, group), { text: '二' });
  await until(async () => (await sessionOf(a, group)).status.head === second.message.cursor, 'A 收到两条');
  const before = await sessionOf(a, group);
  await a.stop();
  await a.start();
  await a.service.settled();
  const after = await sessionOf(a, group);
  assert.equal(after.status.head, before.status.head);
  assert.deepEqual(await texts(a, keyOf(a, group)), ['一', '二']);
  assert.deepEqual(await texts(a, keyOf(a, group), { after: firstRead.messages[0].cursor }), ['二']);
});

test('拉黑成员：head 跟随最后可见消息，被拉黑者的新消息不推进，其他人的新消息照常推进；read 隐藏并跨空洞翻页', async t => {
  const { net, a, b, c, group } = await trio(t);
  net.befriend(b, c);
  const key = keyOf(a, group), headOf = async () => (await sessionOf(a, group)).status.head;
  // A 磁盘上的全部文本（不看拉黑），用来等被隐藏的消息到达。
  const stored = async () => (await createGroupStore(a.dir, a.root).readTexts(group, { limit: 100 })).messages.map(message => message.text);
  const first = (await c.post(keyOf(c, group), { text: 'c1' })).message.cursor;
  await until(has(a, group, 'c1'), 'A 收到 c1');
  await until(has(b, group, 'c1'), 'B 收到 c1');
  net.clock.pass(10);
  await b.post(keyOf(b, group), { text: 'b1' });
  await until(has(a, group, 'b1'), 'A 收到 b1');
  const hidden = (await b.post(keyOf(b, group), { text: 'b2' })).message.cursor;
  await until(async () => (await headOf()) === hidden, 'A 收到 b2');

  await a.engine.membership.blockAuthor(b.root);
  await a.service.settled();
  assert.equal(await headOf(), first, '拉黑后露出 c1');
  assert.deepEqual(await texts(a, key), ['c1']);
  await a.stop();
  await a.start();
  await a.service.settled();
  assert.equal(await headOf(), first, '重启后 head 不变');

  net.clock.pass(10);
  await b.post(keyOf(b, group), { text: 'b3' });
  await until(async () => (await stored()).includes('b3'), 'b3 经 C 到了 A（被拉黑者的消息照收不显示）');
  await a.service.settled();
  assert.equal(await headOf(), first, '被拉黑者的新消息不推进 head');
  net.clock.pass(10);
  const last = (await c.post(keyOf(c, group), { text: 'c2' })).message.cursor;
  await until(async () => (await headOf()) === last, '未拉黑者的新消息照常推进');
  const page = await a.read(key, { after: first, limit: 1 });
  assert.deepEqual([page.messages.map(message => message.text), page.cursor, page.more], [['c2'], last, false], '跨过被隐藏的 b1、b2、b3');
  assert.deepEqual(await texts(a, key), ['c1', 'c2']);

  await a.engine.membership.unblockAuthor(b.root);
  await until(async () => (await texts(a, key)).length === 5, '取消拉黑后历史恢复');
  assert.equal(await headOf(), last);
});

test('旧消息补回原位，不改变末条游标', async t => {
  const { net, a, b, group } = await trio(t);
  const key = keyOf(a, group);
  const termHash = (await createGroupStore(b.dir, b.root).term(group, b.root)).hash;
  const at = net.clock.now();
  const early = await signGroupEvent(b, { group, type: 'text', termHash, text: '先签' }, at + 1);
  const later = await signGroupEvent(b, { group, type: 'text', termHash, text: '后签' }, at + 2);
  await net.clock.advance(60 * 60_000);
  const last = (await a.post(key, { text: '一小时后' })).message.cursor;
  const response = await pushGroupEvents(b, a, group, [later, early]);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).results, ['accepted', 'accepted']);
  await a.service.settled();
  assert.deepEqual(await texts(a, key), ['先签', '后签', '一小时后']);
  assert.deepEqual(await texts(a, key, { after: last }), []);
  assert.equal((await sessionOf(a, group)).status.head, last);
});

test('个人证书过期：会话转 unreachable，历史照常可读，post 拒绝且不改 head', async t => {
  const { net, a, b, group } = await trio(t, { B: { certHours: 1 } });
  const sent = await b.post(keyOf(b, group), { text: '过期前' });
  await until(has(a, group, '过期前'), 'A 收到');
  await net.clock.advance(2 * HOUR);
  await until(async () => (await sessionOf(b, group)).status.state === 'unreachable', 'B 的群会话转 unreachable');
  assert.match((await sessionOf(b, group)).status.reason, /证书已过期/);
  assert.deepEqual(await texts(b, keyOf(b, group)), ['过期前']);
  await rejects(b.post(keyOf(b, group), { text: '过期后' }), 'invalid_state');
  assert.deepEqual(await b.texts(group), ['过期前']);
  assert.equal((await sessionOf(b, group)).status.head, sent.message.cursor);
});

test('不写群名建群、邀请一位好友、互发，再拉第三人：标题跟着成员变，三人都收得到', async t => {
  const net = groupNetwork(t), [a, b, c] = await Promise.all(['A', 'B', 'C'].map(name => net.node(name, { sessions: true })));
  net.befriend(a, b);
  net.befriend(b, c);
  const view = node => createGroupViewBridge(node.coda, node.engine, node.service.sessionOf), { group } = await view(a).groupCreate({ title: ' ' });
  const titled = (node, ...others) => until(async () => {
    const expected = others.map(one => one.root).sort().map(author => titleOf(author)).join('、') || '群聊';
    const [shown] = (await view(node).groupSnapshot()).groups;
    return (await sessionOf(node, group))?.spec.title === expected && shown?.title === expected && shown.name === '';
  }, `${node.name} 的标题是 ${others.map(one => one.name)}`);
  await titled(a);
  await invite(a, b, group);
  await titled(a, b);
  await titled(b, a);
  for (const node of [a, b]) assert.equal((await view(node).groupSnapshot()).groups[0].session, (await sessionOf(node, group)).id, '快照带这台发布着的会话 ID');
  await a.post(keyOf(a, group), { text: '在吗' });
  await until(has(b, group, '在吗'), 'B 收到');
  await b.post(keyOf(b, group), { text: '在' });
  await until(has(a, group, '在'), 'A 收到');

  await invite(b, c, group);
  await titled(a, b, c);
  await titled(b, a, c);
  await titled(c, a, b);
  for (const [from, text] of [[a, 'A 说'], [b, 'B 说'], [c, 'C 说']]) {
    await from.post(keyOf(from, group), { text });
    for (const node of [a, b, c]) await until(has(node, group, text), `${node.name} 收到 ${text}`);
  }
  await c.engine.membership.leaveGroup(group);
  await titled(a, b);
  await a.engine.membership.updateTitle(group, '老朋友');
  await until(async () => (await sessionOf(b, group)).spec.title === '老朋友', '起了名字就用群名');
});

test('入群与第一句话同一批补到：入账途中来读，读得到那句话就有名字', async t => {
  const { net, a, b, group } = await talk(t), c = await net.node('C'), at = net.clock.now(), key = keyOf(a, group);
  await a.read(key);
  const admit = await signGroupEvent(b, { group, type: 'admit', invitee: c.root }, at + 1);
  const join = await signGroupEvent(c, { group, type: 'join', admitHash: eventHash(admit) }, at + 2);
  const said = await signGroupEvent(c, { group, type: 'text', termHash: eventHash(join), text: '我来了' }, at + 3);
  const names = [], deadline = performance.now() + 15_000;
  const readNames = async () => names.push(...(await a.read(key)).messages.map(message => message.senderName));
  let pushing = true, during = 0;
  const pushed = pushGroupEvents(b, a, group, [admit, join, said]).finally(() => { pushing = false; });
  // 读完一次再读下一次，一直读到推送有了回执；during 是推送还没回执时就读完的次数。
  while (pushing) {
    assert.ok(performance.now() < deadline, '推送一直没有回执');
    await readNames();
    if (pushing) during++;
    await new Promise(setImmediate);
  }
  assert.equal((await pushed).status, 200);
  assert.ok(during, '入账途中读过');
  await readNames();
  assert.ok(names.length);
  assert.deepEqual([...new Set(names)], [titleOf(c.root)]);
});

test('引擎还在对齐时又拉黑了人：对齐完读到的名字按新的拉黑名单算', async t => {
  const net = groupNetwork(t), a = await net.node('A', { sessions: true }), { group } = await a.engine.membership.createGroup({ title: '小组' });
  await a.stop();
  // XS_A 在群里说过话；与他撞号的 XS_B 只出现在 C 的邻居里，拉黑 C 就不再算他。
  const store = createGroupStore(a.dir, a.root), [xa, c] = [[XS_A, keyAt(0xa1)], [keyAt(0x0c), keyAt(0xc1)]].map(([author, machine]) => actor(author, machine, group));
  const me = actor(a.root, a.machine, group), at = net.clock.now(), admits = [xa, c].map(({ author }, i) => me.draft('admit', { invitee: author }, { at: at + i }));
  const joins = [xa, c].map((one, i) => one.sign('join', { admitHash: eventHash(admits[i]) }, { at: at + 2 }));
  const records = [...admits, ...joins, xa.sign('text', { text: '在' }, { at: at + 3 }), c.neighbors([{ author: XS_B, machine: keyAt(0xb1) }], { at: at + 4 })];
  assert.ok((await store.ingest(group, records.map(record => ({ record, signer: signerOf(record) })))).every(one => one.status === 'accepted'));
  await a.start();
  await a.settled();
  await a.service.settled();
  const name = async () => (await a.read(keyOf(a, group))).messages[0].senderName;
  assert.equal(await name(), 'xs #04084');
  const { query } = a.coda;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  // 引擎对齐时先读搬运记录，卡在这里。
  a.coda.query = async (ref, operation, input) => { if (input.kind === CARRY_KIND) await held; return query(ref, operation, input); };
  net.touch(a);
  a.blocked.set(c.author, 1);
  net.touch(a);
  await a.service.settled();
  release();
  await a.settled();
  await a.service.settled();
  assert.equal(await name(), 'xs #4084');
});
