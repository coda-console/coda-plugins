// 群管理页的后端（lib/group-view-bridge.mjs）：跑在真群引擎上的多端宿主（./group-network-host.mjs）里，覆盖快照与全部读写动作、入参拒绝，
// 以及 main.mjs 把这张动作表同时登记成 coda.self.handle 与页面消息桥。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { titleOf } from '../../helpers/accord-keys.mjs';
import { createGroupViewBridge } from '../../../plugins/friend-chat/lib/group-view-bridge.mjs';
import { activate, deactivate } from '../../../plugins/friend-chat/main.mjs';
import { deferred } from '../view-dom.mjs';
import { HOUR, groupNetwork, invite, until } from './group-network-host.mjs';

const STRANGER = `ed25519:${'d4'.repeat(32)}`;
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code && error.effects === 'none');

// 这一端的页面桥：Accord 记录取本端的账本视图（证书 active 由测试宿主按手动时钟算好）。
const bridgeOf = (_net, node) => createGroupViewBridge({ ...node.host.coda, get: ref => (ref.kind === 'coda/accord@1' ? Promise.resolve(node.accord()) : node.host.coda.get(ref)) },
  node.engine);

// A 与 B、C 互为好友；A 建群「小组」并拉 B 入群。
async function trio(t) {
  const net = groupNetwork(t);
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(name => net.node(name)));
  net.befriend(a, b);
  net.befriend(a, c);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  return { net, a, b, c, group, view: { a: bridgeOf(net, a), b: bridgeOf(net, b), c: bridgeOf(net, c) } };
}

test('groupSnapshot：身份与证书、群与成员（自己、直连好友、邻居）、可邀请好友，拉黑名单取原始 status.blocked（含非好友公钥）', async t => {
  const { net, a, b, c, group, view } = await trio(t);
  await net.touch(a);
  await view.a.groupBlock({ author: STRANGER });
  const snapshot = await view.a.groupSnapshot();
  assert.deepEqual([snapshot.v, snapshot.root, snapshot.certActive, snapshot.certUntil, snapshot.provideSessions], [2, a.root, true, a.cert.until, true]);
  assert.equal(snapshot.groups.length, 1);
  const [info] = snapshot.groups;
  assert.deepEqual([info.group, info.title, info.active, info.size], [group, '小组', true, 3]);
  assert.deepEqual(info.members.map(member => [member.author, member.name, member.self, member.link, member.blocked]).toSorted(),
    [[a.root, titleOf(a.root), true, null, false], [b.root, titleOf(b.root), false, 'ready', false]].toSorted());
  assert.deepEqual(Object.keys(info.neighbors).toSorted(), [a.root, b.root].toSorted());
  assert.deepEqual(info.neighbors[a.root].map(peer => peer.author), [b.root]);
  assert.deepEqual(snapshot.pendingInvites, []);
  // 可邀请的好友：A 的两个好友都在，只认人，不带机器与通道。
  assert.deepEqual(snapshot.friends.toSorted((x, y) => (x.author < y.author ? -1 : 1)), [b, c].map(node => ({ author: node.root, outdated: false, name: titleOf(node.root) })).toSorted((x, y) => (x.author < y.author ? -1 : 1)));
  assert.ok(![a, b, c].some(node => JSON.stringify(snapshot).includes(node.machine)), '快照里没有机器公钥');
  // 被拉黑的不是好友的公钥照样列出，带拉黑时刻与展示名。
  assert.deepEqual(snapshot.blocked, [{ author: STRANGER, since: net.clock.now(), name: titleOf(STRANGER) }]);
  assert.equal((await view.b.groupSnapshot()).blocked.length, 0, '拉黑只落在本机，不会出现在别的机器上');
});

test('待处理邀请：受邀方的快照列出群名与邀请人，同意后成为成员、邀请消失；拒绝后也消失', async t => {
  const { a, c, group, view } = await trio(t);
  const second = (await a.engine.createGroup({ title: '另一个群' })).group;
  const firstInvite = await a.engine.inviteFriend(group, a.friend(c));
  const secondInvite = await a.engine.inviteFriend(second, a.friend(c));
  await until(async () => (await view.c.groupSnapshot()).pendingInvites.length === 2, 'C 收到两条邀请');
  const { pendingInvites, groups } = await view.c.groupSnapshot();
  assert.deepEqual(groups, []);
  assert.deepEqual(pendingInvites.map(one => [one.group, one.admitHash]).toSorted(),
    [[group, firstInvite.admitHash], [second, secondInvite.admitHash]].toSorted());
  assert.deepEqual(pendingInvites.map(one => [one.group, one.title, one.inviter]).toSorted(), [
    [group, '小组', { author: a.root, name: titleOf(a.root) }],
    [second, '另一个群', { author: a.root, name: titleOf(a.root) }]].toSorted());

  await view.c.groupAcceptInvite({ group });
  await view.c.groupDeclineInvite({ group: second });
  const after = await view.c.groupSnapshot();
  assert.deepEqual([after.pendingInvites, after.groups.map(info => [info.group, info.title, info.active])], [[], [[group, '小组', true]]]);
});

test('写动作：建群、邀请好友、改名、退群（退后仍列出为只读历史）、拉黑成员与按公钥拉黑、解除拉黑', async t => {
  const { a, b, c, group, view } = await trio(t);
  const { group: made } = await view.a.groupCreate({ title: '  新群  ' });
  assert.equal((await view.a.groupSnapshot()).groups.find(info => info.group === made).title, '新群', '群名去掉首尾空白');

  const friend = (await view.a.groupSnapshot()).friends.find(one => one.author === c.root);
  const sent = await view.a.groupInvite({ group, author: friend.author });
  assert.match(sent.admitHash, /^[0-9a-f]{64}$/);
  await until(async () => (await view.c.groupSnapshot()).pendingInvites.length === 1, 'C 收到邀请');

  await view.b.groupRename({ group, title: '新群名' });
  await until(async () => (await view.a.groupSnapshot()).groups.find(info => info.group === group).title === '新群名', 'A 看到新群名');

  await view.a.groupBlock({ author: b.root });
  const blockedMember = (await view.a.groupSnapshot()).groups.find(info => info.group === group).members.find(member => member.author === b.root);
  assert.deepEqual([blockedMember.blocked, blockedMember.link], [true, 'none'], '被拉黑的成员仍在成员表里，标已拉黑、不再是可搬运的直连好友');
  assert.deepEqual((await view.a.groupSnapshot()).blocked.map(one => one.author), [b.root]);
  await view.a.groupUnblock({ author: b.root });
  assert.deepEqual((await view.a.groupSnapshot()).blocked, []);

  await view.a.groupLeave({ group: made });
  const left = (await view.a.groupSnapshot()).groups;
  assert.equal(left.find(info => info.group === made), undefined, '退群后没有消息历史的群不再列出');
  await a.engine.sendText(group, '留下的话');
  await view.a.groupLeave({ group });
  const kept = (await view.a.groupSnapshot()).groups.find(info => info.group === group);
  assert.deepEqual([kept.title, kept.active], ['新群名', false], '有历史的退群仍列出，标为不在籍');
});

test('入参拒绝：群 ID、群名、公钥不合法，邀请不是此刻的直连好友（含已拉黑），拉黑自己；都不改状态', async t => {
  const { a, c, group, view } = await trio(t);
  const friend = a.friend(c);
  await rejects(view.a.groupCreate({ title: '   ' }), 'invalid_input');
  await rejects(view.a.groupCreate({ title: 7 }), 'invalid_input');
  await rejects(view.a.groupCreate(), 'invalid_input');
  for (const call of ['groupAcceptInvite', 'groupDeclineInvite', 'groupLeave']) await rejects(view.a[call]({ group: 'grp:zz' }), 'invalid_input');
  await rejects(view.a.groupRename({ group: 'x', title: '甲' }), 'invalid_input');
  await rejects(view.a.groupRename({ group, title: '' }), 'invalid_input');
  await rejects(view.a.groupInvite({ group: 'x', ...friend }), 'invalid_input');
  await rejects(view.a.groupInvite({ group }), 'invalid_input');
  await rejects(view.a.groupInvite({ group, author: STRANGER }), 'invalid_input');
  for (const call of ['groupBlock', 'groupUnblock']) {
    await rejects(view.a[call]({ author: 'ed25519:xyz' }), 'invalid_input');
    await rejects(view.a[call]({}), 'invalid_input');
  }
  await rejects(view.a.groupBlock({ author: a.root }), 'invalid_input');
  await rejects(view.a.groupBlock({ author: a.machine }), 'invalid_input');
  // 好友被拉黑后不能再邀请。
  await view.a.groupBlock({ author: c.root });
  await rejects(view.a.groupInvite({ group, ...friend }), 'invalid_input');
  assert.deepEqual((await view.a.groupSnapshot()).blocked.map(one => one.author), [c.root]);
});

test('裸机器钥匙好友（certified: false）不可邀请：快照的可邀请列表里没有它，直接 groupInvite 也被拒，不签 admit', async t => {
  const { net, a, b, c, group, view } = await trio(t);
  c.certified = false;
  net.touch(a);
  assert.deepEqual((await view.a.groupSnapshot()).friends.map(one => one.author), [b.root]);
  const signed = a.signs.length;
  await rejects(view.a.groupInvite({ group, ...a.friend(c) }), 'invalid_input');
  assert.equal(a.signs.length, signed);
  assert.deepEqual(await c.engine.listPendingInvites(), []);
});

test('个人证书过期：快照标 certActive 为假，建群、邀请、改名、退群被宿主拒绝，拉黑与读取不受影响', async t => {
  const { net, a, c, group, view } = await trio(t);
  const friend = a.friend(c);
  net.clock.pass(49 * HOUR);
  assert.equal((await view.a.groupSnapshot()).certActive, false);
  await rejects(view.a.groupCreate({ title: '新群' }), 'invalid_state');
  await rejects(view.a.groupInvite({ group, ...friend }), 'invalid_state');
  await rejects(view.a.groupRename({ group, title: '改名' }), 'invalid_state');
  await rejects(view.a.groupLeave({ group }), 'invalid_state');
  await view.a.groupBlock({ author: STRANGER });
  const snapshot = await view.a.groupSnapshot();
  assert.deepEqual([snapshot.groups.length, snapshot.blocked.length, snapshot.certActive], [1, 1, false]);
});

test('groupInvite 落盘登记后立即返回：对端网络卡住时也不等投递，admit 已在本机账本里，对端恢复后自动补投', async t => {
  const { net, a, c, group, view } = await trio(t);
  net.offline(c);
  const friend = a.friend(c);
  const sent = await Promise.race([view.a.groupInvite({ group, ...friend }), new Promise(resolve => setTimeout(() => resolve('卡住'), 2000))]);
  assert.match(sent.admitHash, /^[0-9a-f]{64}$/);
  assert.deepEqual((await c.engine.listPendingInvites()), []);
  net.online(c);
  net.touch(a);
  await until(async () => (await c.engine.listPendingInvites()).length === 1, '对端恢复后收到补投的邀请');
});

test('成员直连状态按人算：没发同步名片的好友与可达好友可区分，他任一台机器有通道就算，自己没有状态', async t => {
  const net = groupNetwork(t);
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(name => net.node(name))), b2 = await net.node('B2', { sameRoot: b });
  net.befriend(a, b);
  net.befriend(b, c);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(b, c, group);
  const view = bridgeOf(net, a), linkOf = async node => (await view.groupSnapshot()).groups[0].members.find(member => member.author === node.root).link;
  await until(async () => (await a.engine.getGroup(group)).members.length === 3, 'A 看到 C 入群');
  assert.deepEqual([await linkOf(a), await linkOf(b), await linkOf(c)], [null, 'ready', 'none'], 'A 与 C 还不是好友');
  // A 与 C 成了好友，但 C 的群同步名片读不到：名片查询还没回来时是 pending，不当作可达；查完没有名片是 no_card。
  const card = net.cards.get('C'), hold = deferred();
  net.cards.delete('C');
  a.holdQuery = hold.promise;
  net.befriend(a, c);
  await until(async () => (await linkOf(c)) === 'pending', 'C 名片查询中');
  assert.equal(await linkOf(b), 'ready', 'B 的同步已建立，名片缓存清了也仍可达');
  hold.resolve();
  await until(async () => (await linkOf(c)) === 'no_card', 'C 待同步名片');
  assert.equal(await linkOf(b), 'ready');
  net.cards.set('C', card);
  net.touch(a);
  await until(async () => (await linkOf(c)) === 'ready', 'C 名片到了，直连可达');
  // A 与 B 原来那台的通道没了，换成与他另一台（B2）的：仍是直连；都没了才不是。
  net.unfriend(a, b);
  await until(async () => (await linkOf(b)) === 'none', '通道没了');
  net.befriend(a, b2);
  await until(async () => (await linkOf(b)) === 'ready', '经另一台直连');
});

test('后台投递受停止约束：名片查询挂着时 inviteFriend 已返回、stop 不被卡住，之后查询放行也不再开流', async t => {
  const { net, a, c, group } = await trio(t);
  const hold = deferred();
  a.holdQuery = hold.promise;
  net.touch(a);
  const opened = () => net.log.filter(one => one.from === 'A').length;
  assert.match((await a.engine.inviteFriend(group, a.friend(c))).admitHash, /^[0-9a-f]{64}$/);
  await until(() => a.held > 0, '投递卡在名片查询上');
  const stopped = await Promise.race([a.stop().then(() => '已停'), new Promise(resolve => setTimeout(() => resolve('卡住'), 2000))]);
  assert.equal(stopped, '已停');
  const before = opened();
  hold.resolve();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(opened(), before, '停止之后 A 没有再开流');
});

test('没绑个人身份：快照 root 为 null、没有群，写动作报 invalid_state', async t => {
  const net = groupNetwork(t);
  const node = await net.node('A');
  const bridge = createGroupViewBridge({ ...node.host.coda, get: () => Promise.resolve({ kind: 'coda/accord@1', id: 'local', spec: { author: node.machine }, status: { certificate: null, friends: [], blocked: [] } }) },
    { ...node.engine, selfRoot: () => null, listGroups: async () => [], listPendingInvites: async () => [], listInvitees: () => [] }, { now: net.clock.now });
  const snapshot = await bridge.groupSnapshot();
  assert.deepEqual([snapshot.root, snapshot.certActive, snapshot.groups, snapshot.pendingInvites], [null, false, [], []]);
});

test('main.mjs：动作表登记成 self.handle，也经 groups 页面消息桥调用；未知消息忽略，失败回错误与 code', async t => {
  const net = groupNetwork(t);
  const node = await net.node('A', { sessions: true });
  await node.stop();
  // main.mjs 用真实时钟：证书要在此刻有效。
  node.cert.from = Date.now() - HOUR;
  node.renew(48);
  const views = new Map();
  await activate({ ...node.coda, views: { register: (name, spec) => { views.set(name, spec); return { dispose() {} }; } } });
  t.after(() => deactivate());
  const sent = [], messages = [];
  views.get('groups').open({ onMessage: fn => messages.push(fn), postMessage: message => sent.push(message) });
  const [onMessage] = messages;

  await onMessage({ type: 'groupBlock', rid: 'r1', author: STRANGER });
  await onMessage({ type: 'groupSnapshot', rid: 'r2' });
  await onMessage({ type: 'groupBlock', rid: 'r3', author: 'nope' });
  await onMessage({ type: 'groupSnapshot' });
  await onMessage({ type: 'constructor', rid: 'r4' });
  await onMessage({ type: 'nope', rid: 'r5' });
  assert.deepEqual(sent.map(one => [one.rid, one.ok]), [['r1', true], ['r2', true], ['r3', false]]);
  assert.deepEqual(sent[1].value.blocked.map(one => one.author), [STRANGER]);
  assert.deepEqual([sent[2].code, sent[2].effects], ['invalid_input', 'none']);
  assert.deepEqual((await node.self('groupSnapshot')).blocked.map(one => one.author), [STRANGER]);
  await node.self('groupUnblock', { author: STRANGER });
  assert.deepEqual((await node.self('groupSnapshot')).blocked, []);
  const { group } = await node.self('groupCreate', { title: '内部调用' });
  await onMessage({ type: 'groupRename', rid: 'old', group, title: '旧页面' });
  assert.deepEqual([sent.at(-1).rid, sent.at(-1).effects], ['old', 'none']);
  assert.match(sent.at(-1).error, /升级.*刷新/);
  await onMessage({ type: 'groupRename', rid: 'new', payload: { expectedRoot: node.root, group, title: '新页面' } });
  assert.deepEqual([sent.at(-1).rid, sent.at(-1).ok], ['new', true]);
  assert.equal((await node.self('groupSnapshot')).groups[0].title, '新页面');
  assert.equal(node.signs.filter(one => one.body.type === 'profile').length, 1);
  // 加好友的 4 个动作同样既是 self.handle 也是页面消息。
  for (const name of ['friend-request-send', 'friend-request-prepare', 'friend-request-approve', 'friend-request-dismiss']) {
    await onMessage({ type: name, rid: name, group: 'nope' });
    assert.deepEqual(sent.at(-1).rid === name ? [sent.at(-1).ok, sent.at(-1).code] : null, [false, 'invalid_input']);
    await rejects(node.self(name, { group: 'nope' }), 'invalid_input');
  }
});

test('六项个人写入：新旧格式混用、缺根、非法根和换根均不调用引擎，合法消息传递发起根', async t => {
  const net = groupNetwork(t), node = await net.node('A'), friend = await net.node('B');
  net.befriend(node, friend);
  const group = `grp:${'1'.repeat(32)}`, title = '新群', target = node.friend(friend);
  const cases = [
    ['groupCreate', 'createGroup', { title }, [{ title }]],
    ['groupRename', 'updateTitle', { group, title }, [group, title]],
    ['groupInvite', 'inviteFriend', { group, ...target }, [group, { author: friend.root }]],
    ['groupAcceptInvite', 'acceptInvite', { group }, [group]],
    ['groupDeclineInvite', 'declineInvite', { group }, [group]],
    ['groupLeave', 'leaveGroup', { group }, [group]],
  ];
  const calls = [], engine = { selfRoot: () => node.root, listInvitees: () => [{ author: friend.root, outdated: false }] };
  const actions = createGroupViewBridge(node.coda, engine);
  for (const [type, method, fields, args] of cases) {
    engine[method] = (...values) => calls.push(values);
    const head = { type, rid: type }, payload = { ...fields, expectedRoot: node.root };
    const send = input => actions[type]({ ...head, ...input }, { fromView: true });
    await rejects(send(fields), 'invalid_input');
    await rejects(send(payload), 'invalid_input');
    await rejects(send({ payload: fields }), 'invalid_input');
    await rejects(send({ payload: { ...fields, expectedRoot: 'bad' } }), 'invalid_input');
    await rejects(send({ payload: { ...fields, expectedRoot: friend.root } }), 'invalid_state');
    // 旧处理器只取顶层业务字段，沿用 self.handle 同一套校验。
    await rejects(actions[type]({ ...head, payload }), 'invalid_input');
    assert.equal(calls.length, 0);
    await send({ payload });
    assert.deepEqual(calls.splice(0), [[...args, node.root]]);
  }
});

test('持有机已换根但引擎还没收到通知，个人写入核对实时身份，拒绝旧稿且不清邀请', async t => {
  const { a, c, group, view } = await trio(t);
  await a.engine.inviteFriend(group, a.friend(c));
  await until(async () => (await c.engine.listPendingInvites()).length === 1, '收到邀请');
  const signed = a.signs.length, owner = a.root, invited = c.root;
  a.rebind();
  c.rebind();
  const send = (actions, name, expectedRoot, fields) => actions[name]({ payload: { expectedRoot, ...fields } }, { fromView: true });
  await rejects(view.a.groupSnapshot(), 'invalid_state');
  await rejects(send(view.a, 'groupCreate', owner, { title: '旧稿' }), 'invalid_state');
  await rejects(send(view.a, 'groupRename', owner, { group, title: '旧稿' }), 'invalid_state');
  await rejects(send(view.a, 'groupInvite', owner, { group, ...a.friend(c) }), 'invalid_state');
  await rejects(send(view.a, 'groupLeave', owner, { group }), 'invalid_state');
  await rejects(send(view.c, 'groupAcceptInvite', invited, { group }), 'invalid_state');
  await rejects(send(view.c, 'groupDeclineInvite', invited, { group }), 'invalid_state');
  assert.equal(a.signs.length, signed);
  assert.equal(c.signs.length, 0);
  assert.equal((await c.engine.getGroup(group)).size, 0);
  assert.equal((await c.engine.listPendingInvites()).length, 1);
});

// ---- 群内免扫码加好友：A—B—C 一个群，只有 A↔B、B↔C 是直连好友 ----
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
const secretsOf = async node => JSON.parse(await readFile(join(node.dir, 'roots', digest(node.root), 'friend-add-secrets.json'), 'utf8'));
const memberOf = async (view, group, author) => (await view.groupSnapshot()).groups.find(info => info.group === group).members.find(member => member.author === author);

async function chain(t) {
  const net = groupNetwork(t);
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(name => net.node(name)));
  net.befriend(a, b);
  net.befriend(b, c);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(b, c, group);
  const view = { a: bridgeOf(net, a), b: bridgeOf(net, b), c: bridgeOf(net, c) };
  await until(async () => (await memberOf(view.a, group, c.root))?.friend?.status === 'none' && (await memberOf(view.c, group, a.root))?.friend?.status === 'none', 'A、C 互相拿到收件公钥');
  return { net, a, b, c, group, view };
}

test('快照带成员加好友状态与收到的申请，整份快照与各动作回包都不含私钥、一次性口令与封套明文', async t => {
  const { a, b, c, group, view } = await chain(t);
  assert.deepEqual((await memberOf(view.a, group, b.root)).friend, { status: 'friend' });
  assert.equal((await memberOf(view.a, group, a.root)).friend, null, '自己没有加好友状态');
  const sent = await view.c['friend-request-send']({ group, targetAuthor: a.root });
  assert.deepEqual([sent.result.status, (await memberOf(view.c, group, a.root)).friend], ['requested', { status: 'outgoing', requestId: sent.result.requestId, expires: sent.result.expires }]);
  assert.equal(sent.snapshot.groups[0].members.find(member => member.author === a.root).friend.status, 'outgoing', '写动作随回刷新后的快照');
  await until(async () => (await view.a.groupSnapshot()).groups[0].incoming.length === 1, 'A 经 B 收到申请');
  const requestId = sent.result.requestId, one = (await view.a.groupSnapshot()).groups[0].incoming[0];
  assert.deepEqual([one.requestId, one.requester, one.name, one.expires], [requestId, c.root, titleOf(c.root), sent.result.expires]);
  assert.deepEqual((await memberOf(view.a, group, c.root)).friend, { status: 'incoming', requestId, expires: sent.result.expires });

  // 一次性收件私钥互认后即销毁，趁握手还没进行先取下。
  const oneTimeKeys = Object.values((await secretsOf(c)).outgoingRequests ?? {}).map(one => one.recipientPrivateKey);
  const prepared = await view.a['friend-request-prepare']({ group, requestId });
  assert.deepEqual(Object.keys(prepared).toSorted(), ['expires', 'group', 'request', 'requestId', 'requester']);
  assert.deepEqual([prepared.group, prepared.requestId, prepared.requester, prepared.request.author], [group, requestId, c.root, c.root]);
  const { envelope, plaintext } = a.sealInvite(prepared);
  const approved = await view.a['friend-request-approve']({ group, requestId, envelope });
  assert.equal(approved.result.status, 'invited');
  assert.deepEqual((await view.a.groupSnapshot()).groups[0].incoming, [], '审批后待处理的申请已消失');

  const secrets = [(await secretsOf(a)).inboxKey.privateKey, (await secretsOf(c)).inboxKey.privateKey, ...oneTimeKeys,
    plaintext.authKey, plaintext.bindingToken, plaintext.control].filter(Boolean);
  assert.ok(secrets.length >= 5);
  // 握手进行到哪一步不定，页面可见的数据在每个阶段都不含私钥、口令与封套明文。
  const noSecrets = async (...seen) => {
    const shown = JSON.stringify([...seen, await view.a.groupSnapshot(), await view.b.groupSnapshot(), await view.c.groupSnapshot()]);
    for (const secret of secrets) assert.ok(!shown.includes(secret), '页面可见的数据里没有私钥与口令');
    assert.ok(!/authKey|bindingToken|privateKey/i.test(shown));
  };
  await noSecrets(sent, prepared, approved);
  await until(async () => (await memberOf(view.a, group, c.root)).friend.status === 'friend' && (await memberOf(view.c, group, a.root)).friend.status === 'friend', 'C 自动接入后互为好友');
  assert.deepEqual((await view.a.groupSnapshot()).groups[0].incoming, []);
  await noSecrets(sent, prepared, approved);
});

test('忽略申请后不再列出；已是好友、对方先申请（本人公钥较小）、同人重复申请回对应状态；入参拒绝', async t => {
  const { a, b, c, group, view } = await chain(t);
  assert.deepEqual((await view.a['friend-request-send']({ group, targetAuthor: b.root })).result, { status: 'already_friend' });
  // 公钥较小的一方（small）收到较大者（large）的申请后再申请对方，不另发，回 incoming_pending。
  const [small, large] = a.root < c.root ? [a, c] : [c, a];
  const first = await view[large.name.toLowerCase()]['friend-request-send']({ group, targetAuthor: small.root });
  assert.deepEqual((await view[large.name.toLowerCase()]['friend-request-send']({ group, targetAuthor: small.root })).result, { status: 'outgoing', requestId: first.result.requestId, expires: first.result.expires });
  const smallView = view[small.name.toLowerCase()];
  await until(async () => (await smallView.groupSnapshot()).groups[0].incoming.length === 1, '较小公钥一方收到申请');
  const pending = await smallView['friend-request-send']({ group, targetAuthor: large.root });
  assert.deepEqual(pending.result, { status: 'incoming_pending', requestId: first.result.requestId, group, expires: first.result.expires });
  const dismissed = await smallView['friend-request-dismiss']({ group, requestId: first.result.requestId });
  assert.deepEqual([dismissed.result.status, dismissed.snapshot.groups[0].incoming, (await memberOf(smallView, group, large.root)).friend.status], ['dismissed', [], 'none']);
  await rejects(smallView['friend-request-dismiss']({ group, requestId: first.result.requestId.replace(/.$/, c => (c === '0' ? '1' : '0')) }), 'not_found');

  await rejects(view.a['friend-request-send']({ group: 'x', targetAuthor: c.root }), 'invalid_input');
  await rejects(view.a['friend-request-send']({ group, targetAuthor: 'ed25519:xyz' }), 'invalid_input');
  await rejects(view.a['friend-request-send']({ group }), 'invalid_input');
  await rejects(view.a['friend-request-prepare']({ group, requestId: '' }), 'invalid_input');
  await rejects(view.a['friend-request-prepare']({ group: 'x', requestId: first.result.requestId }), 'invalid_input');
  await rejects(view.a['friend-request-approve']({ group, requestId: first.result.requestId }), 'invalid_input');
  await rejects(view.a['friend-request-approve']({ group, requestId: first.result.requestId, envelope: null }), 'invalid_input');
  await rejects(view.a['friend-request-dismiss']({ group }), 'invalid_input');
});

test('申请人退群、被拉黑（个人公钥或只拉黑机器钥匙）后：不再列为待审，成员状态不再给加好友入口，成员标已拉黑', async t => {
  const cases = [
    ['申请人退群', async ({ c, group }) => c.engine.leaveGroup(group), (info, c) => info.members.every(member => member.author !== c.root)],
    ['拉黑个人公钥', async ({ view, c }) => view.a.groupBlock({ author: c.root }), (info, c) => info.members.find(member => member.author === c.root).blocked],
    ['只拉黑机器钥匙', async ({ view, c }) => view.a.groupBlock({ author: c.machine }), (info, c) => info.incoming.length === 0 && !info.members.find(member => member.author === c.root).blocked],
  ];
  for (const [name, act, gone] of cases) {
    const env = await chain(t), { a, c, group, view } = env;
    const sent = await view.c['friend-request-send']({ group, targetAuthor: a.root });
    await until(async () => (await view.a.groupSnapshot()).groups[0].incoming.length === 1, `${name}：A 收到申请`);
    await act(env);
    await until(async () => gone((await view.a.groupSnapshot()).groups[0], c), `${name}：成员状态更新`);
    const [info] = (await view.a.groupSnapshot()).groups, mine = info.members.find(member => member.author === c.root);
    assert.deepEqual(info.incoming, [], `${name}：不再待审`);
    assert.ok(!mine || mine.friend === null || (name === '只拉黑机器钥匙' && mine.friend.status === 'no_inbox_key'), `${name}：没有加好友入口`);
    await rejects(view.a['friend-request-prepare']({ group, requestId: sent.result.requestId }), 'invalid_state');
  }
});

test('写入成功但随后的快照读取失败：send / approve / dismiss 仍返回已提交的结果并附 snapshotError，不报成失败', async t => {
  // 本端桥的 Accord 读取一律失败，快照读不出来；引擎自己的读写不受影响。
  const flakyOf = node => createGroupViewBridge({ ...node.host.coda, get: () => Promise.reject(new Error('读快照失败')) }, node.engine);
  const { a, c, group, view } = await chain(t);
  const sent = await flakyOf(c)['friend-request-send']({ group, targetAuthor: a.root });
  assert.deepEqual([sent.result.status, sent.snapshot, sent.snapshotError], ['requested', undefined, '读快照失败']);
  assert.equal((await memberOf(view.c, group, a.root)).friend.status, 'outgoing', '申请确实已发出');
  await until(async () => (await view.a.groupSnapshot()).groups[0].incoming.length === 1, 'A 收到申请');

  const { envelope } = a.sealInvite(await a.engine.prepareFriendApproval(group, sent.result.requestId));
  const approved = await flakyOf(a)['friend-request-approve']({ group, requestId: sent.result.requestId, envelope });
  assert.deepEqual([approved.result.status, approved.snapshot, approved.snapshotError], ['invited', undefined, '读快照失败']);
  // C 可能在审批回包前就完成互认，验证写入后的最终状态。
  await until(async () => (await memberOf(view.a, group, c.root)).friend.status === 'friend', '邀请签发后 C 自动接入');

  const other = await chain(t);
  const again = await other.view.c['friend-request-send']({ group: other.group, targetAuthor: other.a.root });
  await until(async () => (await other.view.a.groupSnapshot()).groups[0].incoming.length === 1, '另一个群里 A 收到申请');
  const dismissed = await flakyOf(other.a)['friend-request-dismiss']({ group: other.group, requestId: again.result.requestId });
  assert.deepEqual([dismissed.result.status, dismissed.snapshot, dismissed.snapshotError], ['dismissed', undefined, '读快照失败']);
  assert.deepEqual((await other.view.a.groupSnapshot()).groups[0].incoming, []);
});
