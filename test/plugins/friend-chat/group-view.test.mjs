import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { eventHash, signerOf } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { createGroupViewBridge } from '../../../plugins/friend-chat/lib/group-view-bridge.mjs';
import { XS_A, XS_B } from '../../helpers/accord-keys.mjs';
import { actor, key } from './group-fixtures.mjs';
import { groupNetwork, invite, until } from './group-network-host.mjs';

const rejects = (promise, code) => assert.rejects(promise, error => error.code === code && error.effects === 'none');

// 这一端的页面桥：Accord 记录取本端的账本视图（证书 active 由测试宿主按手动时钟算好）。
const bridgeOf = node => createGroupViewBridge({ ...node.host.coda, get: ref => (ref.kind === 'coda/accord@1' ? Promise.resolve(node.accord()) : node.host.coda.get(ref)) },
  node.engine);

const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
const secretsOf = async node => JSON.parse(await readFile(join(node.dir, 'roots', digest(node.root), 'friend-add-secrets.json'), 'utf8'));
const memberOf = async (view, group, author) => (await view.groupSnapshot()).groups.find(info => info.group === group).members.find(member => member.author === author);

async function chain(t) {
  const net = groupNetwork(t);
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(name => net.node(name)));
  net.befriend(a, b);
  net.befriend(b, c);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(b, c, group);
  const view = { a: bridgeOf(a), b: bridgeOf(b), c: bridgeOf(c) };
  await until(async () => (await memberOf(view.a, group, c.root))?.friend?.status === 'none' && (await memberOf(view.c, group, a.root))?.friend?.status === 'none', 'A、C 互相拿到收件公钥');
  return { a, c, group, view };
}

test('快照带成员加好友状态与收到的申请，整份快照与各动作回包都不含私钥、一次性口令与封套明文', async t => {
  const { a, c, group, view } = await chain(t);
  const sent = await view.c['friend-request-send']({ group, targetAuthor: a.root });
  assert.deepEqual([sent.result.status, (await memberOf(view.c, group, a.root)).friend], ['requested', { status: 'outgoing', requestId: sent.result.requestId, expires: sent.result.expires }]);
  assert.equal(sent.snapshot.groups[0].members.find(member => member.author === a.root).friend.status, 'outgoing', '写动作随回刷新后的快照');
  await until(async () => (await view.a.groupSnapshot()).groups[0].incoming.length === 1, 'A 经 B 收到申请');
  const requestId = sent.result.requestId, one = (await view.a.groupSnapshot()).groups[0].incoming[0];
  assert.equal(one.requester, c.root);

  // 一次性收件私钥互认后即销毁，趁握手还没进行先取下。
  const oneTimeKey = (await secretsOf(c)).outgoingRequests[requestId].recipientPrivateKey;
  assert.ok(oneTimeKey);
  const prepared = await view.a['friend-request-prepare']({ group, requestId });
  const { envelope, plaintext } = a.sealInvite(prepared);
  const approved = await view.a['friend-request-approve']({ group, requestId, envelope });
  assert.equal(approved.result.status, 'invited');
  assert.deepEqual((await view.a.groupSnapshot()).groups[0].incoming, [], '审批后待处理的申请已消失');

  const secrets = [(await secretsOf(a)).inboxKey.privateKey, (await secretsOf(c)).inboxKey.privateKey, oneTimeKey,
    plaintext.authKey, plaintext.bindingToken, plaintext.control];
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

test('提交时核对选中的邀请，不能拿新待办替换消失的旧邀请', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.membership.createGroup({ title: '小组' }), view = bridgeOf(b);
  // 名片是 2（0.12.x）的好友算旧版：邀请被拒、不签发；名片到 3 就能邀请。
  const card = async (groups, outdated) => {
    net.cards.get('B').body.groups = groups;
    net.touch(a);
    await until(() => a.engine.membership.listInvitees()[0].outdated === outdated, `名片 ${groups}`);
  };
  assert.equal(net.cards.get('B').body.groups, 3);
  await card(2, true);
  await assert.rejects(a.engine.membership.inviteFriend(group, { author: b.root }), error => error.code === 'invalid_state' && error.effects === 'none' && /升级到 0\.13\.0/.test(error.message));
  assert.equal((await a.engine.membership.getGroup(group)).size, 1, '没有签发 admit');
  await card(3, false);
  const { admitHash } = await a.engine.membership.inviteFriend(group, { author: b.root });
  await until(async () => (await b.engine.membership.listPendingInvites()).length === 1, 'B 收到邀请');
  const second = await a.engine.membership.inviteFriend(group, { author: b.root });
  await until(async () => (await b.engine.membership.listPendingInvites()).length === 2, 'B 收到第二封邀请');
  const pending = async () => (await view.groupSnapshot()).pendingInvites.map(one => one.admitHash);
  assert.deepEqual(await pending(), [admitHash, second.admitHash]);
  const payload = { expectedRoot: b.root, group, admitHash: '0'.repeat(64) };
  await rejects(view.groupAcceptInvite({ payload }, { fromView: true }), 'invalid_state');
  await rejects(view.groupDeclineInvite({ payload }, { fromView: true }), 'invalid_state');
  await view.groupDeclineInvite({ payload: { ...payload, admitHash } }, { fromView: true });
  assert.deepEqual(await pending(), [second.admitHash]);
  await view.groupAcceptInvite({ payload: { ...payload, admitHash: second.admitHash } }, { fromView: true });
  assert.ok((await b.engine.membership.getGroup(group)).active);
});

test('公开取件从签发消息的机器取得原件和预览，无消息时仍能按作者取', async () => {
  const group = 'grp:' + '1'.repeat(32), fromAuthor = 'ed25519:' + 'ab'.repeat(32);
  const [file, preview, other] = ['a', 'b', 'c'].map(c => c.repeat(64));
  const view = createGroupViewBridge({}, {
    membership: {},
    attachments: {
      attachedMessages: async () => [{ author: fromAuthor, machine: 'B', attachments: [{ sha256: file, preview: { sha256: preview } }] }],
      async cacheGroupAttachment({ fromMachine, sha256 }) {
        if ((fromMachine ?? 'A') !== (sha256 === other ? 'A' : 'B')) throw new Error('not_found');
        return { sha256, size: 42 };
      },
    },
  });
  for (const sha256 of [file, preview, other]) assert.equal((await view.fetchGroupAttachment({ group, fromAuthor, sha256 })).sha256, sha256);
});

test('持有机已换身份时拒绝旧身份的同意邀请，并保留原邀请', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  const { admitHash } = await a.engine.membership.inviteFriend(group, { author: b.root });
  await until(async () => (await b.engine.membership.listPendingInvites()).length === 1, 'B 收到邀请');
  const owner = b.root, view = bridgeOf(b);
  b.rebind();
  await rejects(view.groupAcceptInvite({ payload: { expectedRoot: owner, group, admitHash } }, { fromView: true }), 'invalid_state');
  assert.equal((await b.engine.membership.getGroup(group)).size, 0);
  assert.equal((await b.engine.membership.listPendingInvites()).length, 1);
});

test('页面退群须携带当前身份，缺失或过时都不能代另一身份退出', async t => {
  const { a, c, group, view } = await chain(t);
  for (const [input, code] of [
    [{ group }, 'invalid_input'],
    [{ payload: { group, expectedRoot: c.root } }, 'invalid_state'],
  ]) await rejects(view.a.groupLeave(input, { fromView: true }), code);
  assert.ok((await a.engine.membership.getGroup(group)).active);
});

test('发出申请后刷新失败，回执仍说明已提交，防止误重发', async t => {
  const { a, c, group, view } = await chain(t);
  const bridge = createGroupViewBridge({ ...c.host.coda, get: async () => { throw new Error('读取失败'); } }, c.engine);
  const sent = await bridge['friend-request-send']({ group, targetAuthor: a.root });
  assert.deepEqual([sent.result.status, sent.snapshot, sent.snapshotError], ['requested', undefined, '读取失败']);
  assert.equal((await memberOf(view.c, group, a.root)).friend.requestId, sent.result.requestId);
});

test('撞号的两人处处是同一个名字：会话标题、参与者、消息的发送者与引用和回应、群管理页，其中一位已退群、只剩历史发言', async t => {
  const net = groupNetwork(t), a = await net.node('A', { sessions: true }), { group } = await a.engine.membership.createGroup();
  await a.stop();
  // 撞号的公钥没有私钥：直接写进 A 的账本，重启后由引擎重放。XS_A 入群发言后退群，XS_B 在籍，引用并回应了他。
  const store = createGroupStore(a.dir, a.root), [xa, xb] = [[XS_A, key(0xa1)], [XS_B, key(0xb1)]].map(([author, machine]) => actor(author, machine, group));
  const me = actor(a.root, a.machine, group), termHash = (await store.term(group, a.root)).hash, at = net.clock.now(), said = [];
  const admits = [xa, xb].map(({ author }, i) => me.draft('admit', { invitee: author }, { at: at + i }));
  const joins = [xa, xb].map((one, i) => one.sign('join', { admitHash: eventHash(admits[i]) }, { at: at + 2 }));
  said.push(xa.sign('text', { text: '我先说' }, { at: at + 3 }));
  const about = `${XS_A}/${eventHash(said[0])}`;
  said.push(xb.sign('text', { text: '回你', replyTo: about }, { at: at + 4 }));
  said.push(xb.sign('text', { text: '回应了 👍', about: { message: about, change: 'reaction', value: '👍' } }, { at: at + 5 }));
  said.push(me.draft('text', { text: '最后一条' }, { at: at + 6, term: termHash }));
  const records = [...admits, ...joins, ...said, xa.sign('leave', {}, { at: at + 7 })];
  assert.ok((await store.ingest(group, records.map(record => ({ record, signer: signerOf(record) })))).every(one => one.status === 'accepted'));
  await a.start();
  await a.service.settled();

  const [gone, here] = ['xs #04084', 'xs #14084'], id = `${a.root}:${group}`, { spec, status } = (await a.sessions())[id];
  const nameIn = (list, author) => list.find(one => (one.id ?? one.author) === author)?.name;
  assert.deepEqual([spec.title, nameIn(status.participants, XS_B), nameIn(status.participants, XS_A)], [here, here, undefined]);
  const { messages } = await a.read(id, { accept: ['interactions'] });
  assert.deepEqual(messages.slice(0, 3).map(message => message.senderName), [gone, here, here]);
  assert.deepEqual([messages[1].quote.senderName, messages[0].reactions[0].by, messages[2].about.reactions[0].by], [gone, [{ id: XS_B, name: here }], [{ id: XS_B, name: here }]]);
  // 名字不随这一页里有谁变：只读到 XS_B 的那条也一样。
  assert.deepEqual((await a.read(id, { before: messages[2].cursor, limit: 1 })).messages.map(message => message.senderName), [here]);
  const { groups: [info] } = await bridgeOf(a).groupSnapshot();
  assert.deepEqual([info.title, nameIn(info.members, XS_B)], [here, here]);

  // 把退群的那位拉黑：拉黑名单里也是这个名字，别人的不变。
  a.blocked.set(XS_A, 1);
  net.touch(a);
  await a.settled();
  await a.service.settled();
  const after = await bridgeOf(a).groupSnapshot();
  assert.deepEqual([after.blocked[0].name, after.groups[0].title, (await a.sessions())[id].spec.title], [gone, here, here]);
});
