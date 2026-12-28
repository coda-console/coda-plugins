import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGroupViewBridge } from '../../../plugins/friend-chat/lib/group-view-bridge.mjs';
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
  const { group } = await a.engine.createGroup({ title: '小组' });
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
  const { group } = await a.engine.createGroup({ title: '小组' }), view = bridgeOf(b);
  const { admitHash } = await a.engine.inviteFriend(group, { author: b.root });
  await until(async () => (await b.engine.listPendingInvites()).length === 1, 'B 收到邀请');
  const second = await a.engine.inviteFriend(group, { author: b.root });
  await until(async () => (await b.engine.listPendingInvites()).length === 2, 'B 收到第二封邀请');
  const pending = async () => (await view.groupSnapshot()).pendingInvites.map(one => one.admitHash);
  assert.deepEqual(await pending(), [admitHash, second.admitHash]);
  const payload = { expectedRoot: b.root, group, admitHash: '0'.repeat(64) };
  await rejects(view.groupAcceptInvite({ payload }, { fromView: true }), 'invalid_state');
  await rejects(view.groupDeclineInvite({ payload }, { fromView: true }), 'invalid_state');
  await view.groupDeclineInvite({ payload: { ...payload, admitHash } }, { fromView: true });
  assert.deepEqual(await pending(), [second.admitHash]);
  await view.groupAcceptInvite({ payload: { ...payload, admitHash: second.admitHash } }, { fromView: true });
  assert.ok((await b.engine.getGroup(group)).active);
});

test('公开取件从签发消息的机器取得原件和预览，无消息时仍能按作者取', async () => {
  const group = 'grp:' + '1'.repeat(32), fromAuthor = 'ed25519:' + 'ab'.repeat(32);
  const [file, preview, other] = ['a', 'b', 'c'].map(c => c.repeat(64));
  const view = createGroupViewBridge({}, {
    attachedMessages: async () => [{ author: fromAuthor, machine: 'B', attachments: [{ sha256: file, preview: { sha256: preview } }] }],
    async cacheGroupAttachment({ fromMachine, sha256 }) {
      if ((fromMachine ?? 'A') !== (sha256 === other ? 'A' : 'B')) throw new Error('not_found');
      return { sha256, size: 42 };
    },
  });
  for (const sha256 of [file, preview, other]) assert.equal((await view.fetchGroupAttachment({ group, fromAuthor, sha256 })).sha256, sha256);
});

test('公开取件遇同作者同摘要多台签发：最近那台明确无路或缺件才换有证据的另一台，别的失败原样报', async () => {
  const group = 'grp:' + '1'.repeat(32), fromAuthor = 'ed25519:' + 'ab'.repeat(32), stranger = 'ed25519:' + 'cd'.repeat(32);
  const [dup, preview, other] = ['a', 'b', 'c'].map(c => c.repeat(64));
  const failure = (code, effects) => Object.assign(new Error(code), { code, effects });
  let calls, answer;
  const view = createGroupViewBridge({}, {
    // 新的在前：M2 最近一条，M1 更早还带预览；陌生人的 M9 有同一摘要但不算证据。
    attachedMessages: async () => [
      { author: fromAuthor, machine: 'M2', attachments: [{ sha256: dup }] },
      { author: stranger, machine: 'M9', attachments: [{ sha256: dup }] },
      { author: fromAuthor, machine: 'M1', attachments: [{ sha256: dup, preview: { sha256: preview } }] },
      { author: fromAuthor, machine: 'M2', attachments: [{ sha256: dup }] },
    ],
    async cacheGroupAttachment({ fromAuthor: author, fromMachine, sha256 }) {
      assert.equal(author, fromAuthor);
      calls.push(fromMachine);
      const error = answer(fromMachine);
      if (error) throw error;
      return { sha256, size: 42 };
    },
  });
  const fetch = async (sha256, by) => { calls = []; answer = by; return view.fetchGroupAttachment({ group, fromAuthor, sha256 }); };

  for (const code of ['no_route', 'not_found']) {
    assert.equal((await fetch(dup, machine => (machine === 'M2' ? failure(code, 'none') : null))).size, 42);
    assert.deepEqual(calls, ['M2', 'M1']);
  }
  await fetch(preview, () => null);
  assert.deepEqual(calls, ['M1'], '预览摘要只认带它的那台');
  await fetch(other, () => null);
  assert.deepEqual(calls, [undefined], '无匹配仍按作者选路');

  for (const kept of [failure('interrupted', 'none'), failure('integrity_error', 'none'), failure('forbidden', 'none'), failure('not_found', 'unknown'), failure('busy', 'none')]) {
    await assert.rejects(fetch(dup, machine => (machine === 'M2' ? kept : null)), error => error === kept);
    assert.deepEqual(calls, ['M2'], `${kept.code} / ${kept.effects} 不换机器`);
  }
  const firstError = failure('no_route', 'none');
  await assert.rejects(fetch(dup, machine => (machine === 'M2' ? firstError : failure('not_found', 'none'))), error => error === firstError);
  assert.deepEqual(calls, ['M2', 'M1']);
});

test('持有机已换身份时拒绝旧身份的同意邀请，并保留原邀请', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '小组' });
  const { admitHash } = await a.engine.inviteFriend(group, { author: b.root });
  await until(async () => (await b.engine.listPendingInvites()).length === 1, 'B 收到邀请');
  const owner = b.root, view = bridgeOf(b);
  b.rebind();
  await rejects(view.groupAcceptInvite({ payload: { expectedRoot: owner, group, admitHash } }, { fromView: true }), 'invalid_state');
  assert.equal((await b.engine.getGroup(group)).size, 0);
  assert.equal((await b.engine.listPendingInvites()).length, 1);
});

test('页面退群须携带当前身份，缺失或过时都不能代另一身份退出', async t => {
  const { a, c, group, view } = await chain(t);
  for (const [input, code] of [
    [{ group }, 'invalid_input'],
    [{ payload: { group, expectedRoot: c.root } }, 'invalid_state'],
  ]) await rejects(view.a.groupLeave(input, { fromView: true }), code);
  assert.ok((await a.engine.getGroup(group)).active);
});

test('发出申请后刷新失败，回执仍说明已提交，防止误重发', async t => {
  const { a, c, group, view } = await chain(t);
  const bridge = createGroupViewBridge({ ...c.host.coda, get: async () => { throw new Error('读取失败'); } }, c.engine);
  const sent = await bridge['friend-request-send']({ group, targetAuthor: a.root });
  assert.deepEqual([sent.result.status, sent.snapshot, sent.snapshotError], ['requested', undefined, '读取失败']);
  assert.equal((await memberOf(view.c, group, a.root)).friend.requestId, sent.result.requestId);
});
