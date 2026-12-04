// 群聊接入 coda/session@1：群投影成独立容器的多人会话，read / post 按记录 key 分派到群引擎，head 与已读游标、provideSessions 与私聊共存，
// 以及两人群不被 friend-chat-list / friend-chat-send 当成私聊。多端宿主见 ./group-network-host.mjs（sessions: true 的端同时跑私聊服务与群引擎）。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { titleOf } from '../../helpers/accord-keys.mjs';
import { EVENT_KIND, buildMessageEvent, parseEventRecord } from '../../../plugins/friend-chat/lib/envelope.mjs';
import { dmConversationId } from '../../../plugins/friend-chat/lib/identity.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { createStore } from '../../../plugins/friend-chat/lib/store.mjs';
import { HOUR, groupNetwork, invite, until } from './group-network-host.mjs';
import { SESSION } from './host.mjs';

const PROVIDE = 'friend-chat.provideSessions';
const keyOf = (node, group) => `${node.root}:${group}`;
const sessionOf = async (node, group) => (await node.sessions())[keyOf(node, group)];
const has = (node, group, text) => async () => (await node.texts(group)).includes(text);
const texts = async (node, key, input) => (await node.read(key, input)).messages.map(message => message.text);
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code && error.effects === 'none');
const ids = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// A 建群并邀请 B、C 入群：三端都起了会话投影。
async function trio(t, options = {}) {
  const net = groupNetwork(t);
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(name => net.node(name, { sessions: true, ...options[name] })));
  net.befriend(a, b);
  net.befriend(a, c);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(a, c, group);
  for (const node of [a, b, c]) await until(async () => (await sessionOf(node, group))?.status.participants.length === 3, `${node.name} 投影出群会话`);
  return { net, a, b, c, group };
}

test('群会话独立容器：群名实时更新，participants 是当前成员并标出本机', async t => {
  const { a, b, c, group } = await trio(t);
  const one = await sessionOf(a, group);
  assert.deepEqual(one.spec, { title: '小组', container: { id: `${a.root}:groups`, title: '群聊' } });
  assert.deepEqual([one.status.state, one.status.notify, 'head' in one.status], ['active', true, false]);
  assert.deepEqual(one.status.participants.map(person => [person.id, person.name, person.kind, person.self === true, typeof person.avatar?.path]).toSorted(),
    [a, b, c].map(node => [node.root, titleOf(node.root), 'person', node === a, 'string']).toSorted());
  assert.equal((await sessionOf(c, group)).spec.container.id, `${c.root}:groups`);

  await b.engine.updateTitle(group, '新群名');
  for (const node of [a, b, c]) await until(async () => (await sessionOf(node, group)).spec.title === '新群名', `${node.name} 看到新群名`);
});

test('read 带 sender 与 senderName，已退群成员的历史发言仍显示名字；post 发纯文本，返回的 cursor 与 status.head 一致，群友收得到', async t => {
  const { a, b, c, group } = await trio(t);
  const sent = await b.post(keyOf(b, group), { text: '大家好' });
  assert.equal(sent.message.cursor, '1');
  assert.equal((await sessionOf(b, group)).status.head, sent.message.cursor, '发完立即推进 head，宿主据此不给自己的发言推送');
  await until(has(a, group, '大家好'), 'A 收到');
  await until(has(c, group, '大家好'), 'C 收到');
  const [message] = (await a.read(keyOf(a, group))).messages;
  assert.deepEqual(message, { id: sent.message.id, cursor: '1', sender: b.root, senderName: titleOf(b.root), text: '大家好', parts: [{ type: 'text', text: '大家好' }], createdAt: message.createdAt });
  await until(async () => (await sessionOf(a, group)).status.head === '1', 'A 的 head 推进');

  const reply = await c.post(keyOf(c, group), { text: '收到' });
  await until(has(a, group, '收到'), 'A 收到回复');
  assert.equal(reply.message.cursor, '2');
  await c.engine.leaveGroup(group);
  await until(async () => (await sessionOf(a, group)).status.participants.length === 2, 'A 看到 C 退群');
  const after = (await a.read(keyOf(a, group))).messages.at(-1);
  assert.deepEqual([after.sender, after.senderName, after.text], [c.root, titleOf(c.root), '收到']);
});

test('post 只收纯文本：媒体、引用回复、提及都拒绝且不写入', async t => {
  const { b, group } = await trio(t);
  const key = keyOf(b, group);
  await rejects(b.post(key, { text: 'x', parts: [{ type: 'image', name: 'a.png', blob: { owner: ids(1), path: 'a.png' } }] }), 'unsupported');
  await rejects(b.post(key, { text: 'x', replyTo: 'm1' }), 'unsupported');
  await rejects(b.post(key, { text: 'x', mentions: [b.root] }), 'unsupported');
  await rejects(b.post(key, { text: '' }), 'invalid_input');
  assert.deepEqual(await b.texts(group), []);
  assert.equal('head' in (await sessionOf(b, group)).status, false);
});

test('退群后：有历史的群会话转 unreachable 仍可读、不能发；没有历史的群会话撤下', async t => {
  const { a, c, group } = await trio(t);
  await c.post(keyOf(c, group), { text: '我先说一句' });
  await until(has(a, group, '我先说一句'), 'A 收到');
  const { group: empty } = await a.engine.createGroup({ title: '空群' });
  await invite(a, c, empty);
  await until(async () => (await sessionOf(c, empty))?.status.state === 'active', 'C 投影出空群');

  await c.engine.leaveGroup(group);
  await c.engine.leaveGroup(empty);
  await until(async () => (await sessionOf(c, empty)) === undefined, '没有历史的群撤下');
  await until(async () => (await sessionOf(c, group)).status.state === 'unreachable', '有历史的群转 unreachable');
  const left = await sessionOf(c, group);
  assert.match(left.status.reason, /不在这个群/);
  assert.equal(left.status.head, '1');
  assert.deepEqual(await texts(c, keyOf(c, group)), ['我先说一句']);
  await rejects(c.post(keyOf(c, group), { text: '走了还说' }), 'invalid_state');
  assert.deepEqual(await texts(c, keyOf(c, group)), ['我先说一句']);
  assert.equal((await sessionOf(c, group)).status.head, '1', '拒发不改 head');
});

test('个人证书过期：会话转 unreachable，历史照常可读，post 拒绝且不改 head', async t => {
  const { net, a, b, group } = await trio(t, { B: { certHours: 1 } });
  await b.post(keyOf(b, group), { text: '过期前' });
  await until(has(a, group, '过期前'), 'A 收到');
  await net.clock.advance(2 * HOUR);
  await until(async () => (await sessionOf(b, group)).status.state === 'unreachable', 'B 的群会话转 unreachable');
  assert.match((await sessionOf(b, group)).status.reason, /证书已过期/);
  assert.deepEqual(await texts(b, keyOf(b, group)), ['过期前']);
  await rejects(b.post(keyOf(b, group), { text: '过期后' }), 'invalid_state');
  assert.deepEqual(await b.texts(group), ['过期前']);
  assert.equal((await sessionOf(b, group)).status.head, '1');
});

test('重启重放后会话记录一模一样（head 不变，不会二次提醒）', async t => {
  const { a, b, group } = await trio(t);
  await b.post(keyOf(b, group), { text: '一' });
  await b.post(keyOf(b, group), { text: '二' });
  await until(async () => (await sessionOf(a, group)).status.head === '2', 'A 收到两条');
  const before = await sessionOf(a, group);
  await a.stop();
  await a.start();
  await a.service.settled();
  const after = await sessionOf(a, group);
  assert.deepEqual(after.status, before.status);
  assert.deepEqual(after.spec, before.spec);
  assert.deepEqual(await texts(a, keyOf(a, group)), ['一', '二']);
});

test('拉黑成员：head 只增不减（拉黑最新发言者前后、重启后都不变），被拉黑者的新消息不推进，其他人的新消息照常推进；read 隐藏并跨空洞翻页', async t => {
  const { net, a, b, c, group } = await trio(t);
  net.befriend(b, c);
  const key = keyOf(a, group), headOf = async () => (await sessionOf(a, group)).status.head;
  // A 磁盘上的全部文本（不看拉黑），用来等被隐藏的消息到达。
  const stored = async () => (await createGroupStore(a.dir, a.root).readTexts(group, { limit: 100 })).messages.map(message => message.text);
  await c.post(keyOf(c, group), { text: 'c1' });
  await until(has(a, group, 'c1'), 'A 收到 c1');
  await b.post(keyOf(b, group), { text: 'b1' });
  await until(has(a, group, 'b1'), 'A 收到 b1');
  await b.post(keyOf(b, group), { text: 'b2' });
  await until(async () => (await headOf()) === '3', 'A 的 head 到 3');

  await a.engine.blockAuthor(b.root);
  await a.service.settled();
  assert.equal(await headOf(), '3', '拉黑最新发言者，head 不退');
  assert.deepEqual(await texts(a, key), ['c1']);
  await a.stop();
  await a.start();
  await a.service.settled();
  assert.equal(await headOf(), '3', '重启后 head 不变');

  await b.post(keyOf(b, group), { text: 'b3' });
  await until(async () => (await stored()).includes('b3'), 'b3 经 C 到了 A（被拉黑者的消息照收不显示）');
  await a.service.settled();
  assert.equal(await headOf(), '3', '被拉黑者的新消息不推进 head');
  await c.post(keyOf(c, group), { text: 'c2' });
  await until(async () => (await headOf()) === '5', '未拉黑者的新消息照常推进');
  const page = await a.read(key, { after: '1', limit: 1 });
  assert.deepEqual([page.messages.map(message => message.text), page.cursor, page.more], [['c2'], '5', false], '跨过被隐藏的 b1、b2、b3');
  assert.deepEqual(await texts(a, key), ['c1', 'c2']);

  await a.engine.unblockAuthor(b.root);
  await until(async () => (await texts(a, key)).length === 5, '取消拉黑后历史恢复');
  assert.equal(await headOf(), '5');
});

test('退群后全部历史都被拉黑隐藏，只读会话仍在（以本地有过文本消息为准）', async t => {
  const { a, c, group } = await trio(t);
  await a.post(keyOf(a, group), { text: 'a1' });
  await until(has(c, group, 'a1'), 'C 收到');
  await c.engine.blockAuthor(a.root);
  await c.engine.leaveGroup(group);
  await until(async () => (await sessionOf(c, group)).status.state === 'unreachable', 'C 的群会话转 unreachable');
  assert.deepEqual(await texts(c, keyOf(c, group)), []);
  assert.equal((await sessionOf(c, group)).status.head, '1');
});

test('read 的字节预算按最终消息（含 senderName 与 parts）算：多条 16 KiB 长消息翻页，每页序列化后都低于 1 MiB，不漏不重', async t => {
  const net = groupNetwork(t);
  const a = await net.node('A', { sessions: true });
  const { group } = await a.engine.createGroup({ title: '长消息' });
  const key = keyOf(a, group);
  await until(async () => (await sessionOf(a, group)) !== undefined, '投影出群会话');
  const total = 60;
  for (let n = 1; n <= total; n++) await a.post(key, { text: `${String(n).padStart(3, '0')}${'x'.repeat(16_000)}` });
  const seen = [];
  for (let before; ;) {
    const page = await a.read(key, { limit: 100, ...(before ? { before } : {}) });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 1024 * 1024, '最终响应不超过宿主 1 MiB 上限');
    assert.equal(page.cursor, page.messages.at(-1).cursor);
    seen.unshift(...page.messages.map(message => message.text.slice(0, 3)));
    if (!page.more) break;
    before = page.messages[0].cursor;
  }
  assert.deepEqual(seen, Array.from({ length: total }, (_, n) => String(n + 1).padStart(3, '0')));
});

test('同一群并发 post 按顺序落盘并发布：每条返回的 cursor 都是当时发布的 head', async t => {
  const net = groupNetwork(t);
  const a = await net.node('A', { sessions: true });
  const { group } = await a.engine.createGroup({ title: '并发' });
  const key = keyOf(a, group), heads = [];
  await until(async () => (await sessionOf(a, group)) !== undefined, '投影出群会话');
  await a.host.coda.watch(SESSION, change => { if (change.entry?.key === key && change.entry.status.head) heads.push(change.entry.status.head); }, {});
  const results = await Promise.all(['一', '二', '三', '四'].map(text => a.post(key, { text })));
  assert.deepEqual(results.map(result => result.message.cursor), ['1', '2', '3', '4']);
  await a.service.settled();
  assert.deepEqual(heads, ['1', '2', '3', '4'], '每个 cursor 发布过一次，且发布在下一条开始之前');
  assert.deepEqual(await texts(a, key), ['一', '二', '三', '四']);
});

test('群变更触发的只重算投影的一轮，不清掉还没做完的私聊入账重试：退避到期后补扫照常入账', async t => {
  const net = groupNetwork(t);
  const [a, b] = await Promise.all(['A', 'B'].map(name => net.node(name, { sessions: true })));
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '旧名' });
  const { recordId, body } = buildMessageEvent({ conv: dmConversationId(a.root, b.root), id: randomUUID(), sentAt: 1_800_000_000_000, text: '私聊补扫' });
  net.events.push({ kind: EVENT_KIND, author: b.root, id: recordId, version: 1, body, audience: [a.root] });
  a.queryFault = new Error('暂时读不到');
  net.touch(a);
  await a.service.settled();
  const dmKey = `${a.root}:${b.root}`;
  assert.equal((await a.sessions())[dmKey].status.head, undefined, '还没入账');

  await a.engine.updateTitle(group, '新名');
  await until(async () => (await sessionOf(a, group)).spec.title === '新名', '群变更照常投影');
  await a.service.settled();
  a.queryFault = null;
  await net.clock.advance(5000);
  await a.service.settled();
  assert.equal((await a.sessions())[dmKey].status.head, '1', '退避到期后私聊账本补扫成功入账');
  assert.deepEqual(await texts(a, dmKey), ['私聊补扫']);
});

// 把一条 B 发给 A 的私聊消息直接写进 A 的私聊库（A 停着时），再起来。
async function seedDm(a, b, text) {
  await a.stop();
  const { recordId, body } = buildMessageEvent({ conv: dmConversationId(a.root, b.root), id: randomUUID(), sentAt: 1_800_000_000_000, text });
  const event = parseEventRecord({ kind: EVENT_KIND, author: b.root, id: recordId, body }, { selfRoot: a.root, peerAuthor: b.root });
  await createStore(a.dir, a.root).ingest(event, b.root);
  await a.start();
  await a.service.settled();
}

test('私聊与群聊共存、互不覆盖；provideSessions 关闭撤下两类投影而群同步照常，重开后立即恢复', async t => {
  const net = groupNetwork(t);
  const [a, b] = await Promise.all(['A', 'B'].map(name => net.node(name, { sessions: true })));
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '二人小组' });
  await invite(a, b, group);
  await seedDm(a, b, '私聊一');
  const dmKey = `${a.root}:${b.root}`, groupKey = keyOf(a, group);
  const both = async () => Object.keys(await a.sessions()).toSorted();
  await until(async () => (await both()).length === 2, '私聊与群聊同时投影');
  assert.deepEqual(await both(), [dmKey, groupKey].toSorted());
  const sessions = await a.sessions();
  assert.deepEqual([sessions[dmKey].spec.container, sessions[groupKey].spec.container], [{ id: a.root, title: '好友对话' }, { id: `${a.root}:groups`, title: '群聊' }]);
  assert.deepEqual(await texts(a, dmKey), ['私聊一']);

  await b.post(keyOf(b, group), { text: '群一' });
  await until(async () => (await sessionOf(a, group)).status.head === '1', '群消息推进群 head');
  assert.deepEqual(await both(), [dmKey, groupKey].toSorted(), '群里的变化不动私聊投影');
  assert.equal((await a.sessions())[dmKey].status.head, '1');

  await a.host.setSettings({ [PROVIDE]: false });
  await a.service.settled();
  assert.deepEqual(await both(), []);
  await b.engine.sendText(group, '群二');
  await until(has(a, group, '群二'), '关了会话投影，群同步引擎照常收新消息');
  await a.service.settled();
  assert.deepEqual(await both(), []);
  assert.deepEqual((await a.engine.listGroups()).map(one => one.group), [group]);

  await a.host.setSettings({ [PROVIDE]: true });
  await a.service.settled();
  assert.deepEqual(await both(), [dmKey, groupKey].toSorted());
  assert.equal((await sessionOf(a, group)).status.head, '2');
  assert.deepEqual(await texts(a, groupKey), ['群一', '群二']);
  assert.deepEqual(await texts(a, dmKey), ['私聊一']);
});

test('两人群不是私聊：friend-chat-list 列不出、friend-chat-send 的解析拒绝，本机群记录与远端无 key 的两人群都一样', async t => {
  const net = groupNetwork(t);
  const me = { name: '甲', kind: 'person', self: true }, them = { name: '乙', kind: 'person' };
  const remote = (n, { spec, status = {}, ...extra }) => ({ kind: SESSION, id: ids(n), owner: 'm-mini', plugin: 'friend-chat', spec, status: { state: 'active', ...status }, ...extra });
  const [a, b] = await Promise.all([
    net.node('A', { sessions: true, records: node => {
      const people = [{ ...me, id: node.root }, { ...them, id: 'ed25519:' + 'b'.repeat(64) }];
      return [
        remote(1, { spec: { title: '远端两人群', container: { id: `${node.root}:groups`, title: '群聊' } }, status: { participants: people } }),
        remote(2, { spec: { title: '带群 key', container: { id: node.root } }, status: { participants: people }, key: `${node.root}:grp:${'0'.repeat(32)}` }),
        remote(3, { spec: { title: '没有容器', }, status: { participants: people } }),
        remote(4, { spec: { title: '远端单聊', container: { id: node.root, title: '好友对话' } }, status: { participants: people } }),
      ];
    } }),
    net.node('B', { sessions: true }),
  ]);
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '两人群' });
  await invite(a, b, group);
  await until(async () => (await sessionOf(a, group))?.status.participants.length === 2, 'A 投影出两人群');
  const local = await sessionOf(a, group);
  assert.equal(local.status.participants.filter(person => person.kind === 'person').length, 2);

  const listed = (await a.self('list-sessions')).sessions;
  const dm = (await a.sessions())[`${a.root}:${b.root}`];
  assert.deepEqual(listed.map(one => one.recordId).toSorted(), [dm.id, ids(4)].toSorted(), '只剩本机与 B 的单聊和真正的远端单聊');
  assert.deepEqual((await a.self('list-sessions', { query: '两人群' })).sessions, []);
  for (const id of [local.id, ids(1), ids(2), ids(3)]) {
    await rejects(a.self('resolve-session', { record: id }), 'not_found');
    await rejects(a.self('resolve-session', { record: `coda://sessions/${id}`, requireActive: true }), 'not_found');
  }
  assert.equal((await a.self('resolve-session', { record: ids(4), requireActive: true })).session.recordId, ids(4));
});
