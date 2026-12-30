import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import fsp, { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { sealFriendInviteEnvelope } from '../../../plugins/friend-chat/lib/group-seal.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { eventHash } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { groupNetwork, invite, until } from './group-network-host.mjs';

const pendingOf = async (node, group) => (await node.engine.friendAdd.getFriendAddSummary(group)).pending;
const statusOf = async (node, group, other) => (await node.engine.friendAdd.getFriendAddSummary(group)).members.find(one => one.author === other.root)?.status;

function secretsPath(node) {
  const root = createHash('sha256').update(node.root).digest('hex').slice(0, 24);
  return join(node.dir, 'roots', root, 'friend-add-secrets.json');
}

async function secretsOf(node) {
  return JSON.parse(await readFile(secretsPath(node), 'utf8'));
}

function failNextSecretWrite(t, node) {
  const rename = fsp.rename, path = secretsPath(node);
  let failed = false;
  const stub = t.mock.method(fsp, 'rename', async (from, to) => {
    if (to !== path || failed) return rename(from, to);
    failed = true;
    throw Object.assign(new Error('写盘失败'), { code: 'EIO' });
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  return () => failed;
}

async function dump(dir) {
  let text = '';
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name.endsWith('.tmp')) continue;
    text += await readFile(join(entry.parentPath, entry.name), 'utf8');
  }
  return text;
}

// A、C 只有经 B 的群同步通道，彼此还没有好友通道。
async function trio(t) {
  const net = groupNetwork(t);
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(name => net.node(name)));
  net.befriend(a, b);
  net.befriend(b, c);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(b, c, group);
  await until(async () => (await statusOf(c, group, a)) === 'none', 'C 收到 A 的收件公钥');
  return { net, a, b, c, group };
}

test('经群中继加好友：凭据不泄露，互认后销毁私钥并可直接同步', async t => {
  const { a, b, c, group } = await trio(t);
  const { requestId } = await c.engine.friendAdd.requestFriend(group, a.root);
  const { recipientPublicKey, recipientPrivateKey } = (await secretsOf(c)).outgoingRequests[requestId];
  assert.ok(recipientPublicKey && recipientPrivateKey, '申请尚未完成时有一对一次性密钥');
  await until(async () => (await pendingOf(a, group)).some(one => one.requestId === requestId), 'A 经 B 收到申请');
  const forwarded = await dump(b.dir);
  assert.ok(forwarded.includes(requestId), 'B 确实转发了申请');
  assert.ok(!forwarded.includes(recipientPublicKey), '申请原件的收件公钥仍在密文内');
  const prepared = await a.engine.friendAdd.prepareFriendApproval(group, requestId);
  const { plaintext, envelope } = a.sealInvite(prepared);
  await a.engine.friendAdd.submitFriendInvite(group, requestId, envelope);
  await until(async () => (await secretsOf(c)).outgoingRequests[requestId].status === 'settled', 'C 完成互认');
  const relay = await dump(b.dir);
  for (const secret of [recipientPrivateKey, plaintext.authKey, plaintext.bindingToken]) {
    assert.ok(!relay.includes(secret), '中继只见密文');
  }
  assert.ok(!('recipientPrivateKey' in (await secretsOf(c)).outgoingRequests[requestId]));
  assert.ok(!(await dump(c.dir)).includes(recipientPrivateKey), '私钥已从磁盘销毁');

  await b.stop();
  await a.engine.messages.sendText(group, '新好友直达');
  await until(async () => (await c.texts(group)).includes('新好友直达'), 'A、C 脱离中继后仍可收发');
});

test('静默群里的好友申请到期也会销毁私钥并从待审消失', async t => {
  const { net, a, c, group } = await trio(t);
  const { requestId, expires } = await c.engine.friendAdd.requestFriend(group, a.root);
  assert.ok((await secretsOf(c)).outgoingRequests[requestId].recipientPrivateKey);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  await net.clock.advance(expires - net.clock.now());
  await until(async () => (await secretsOf(c)).outgoingRequests[requestId].status === 'expired'
    && (await secretsOf(a)).incomingRequests[requestId].status === 'expired', '没有新消息也按时结案');
  assert.ok(!('recipientPrivateKey' in (await secretsOf(c)).outgoingRequests[requestId]));
  assert.deepEqual(await pendingOf(a, group), []);
});

test('到期清理写盘失败后，即使没有新消息也会重试销毁私钥', async t => {
  const { net, a, c, group } = await trio(t);
  const { requestId, expires } = await c.engine.friendAdd.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  const failed = failNextSecretWrite(t, c);
  await net.clock.advance(expires - net.clock.now());
  await until(failed, 'C 第一次清理写盘失败');
  const current = async () => (await secretsOf(c)).outgoingRequests[requestId];
  assert.ok((await current()).recipientPrivateKey);
  await until(async () => {
    await net.clock.advance(5000);
    return (await current()).status === 'expired';
  }, '后台重试结案');
  assert.equal(Object.hasOwn(await current(), 'recipientPrivateKey'), false);
});

test('邀请已签发但审批状态落盘失败，重试返回原邀请，不重复签发', async t => {
  const { a, c, group } = await trio(t);
  const { requestId } = await c.engine.friendAdd.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  const { envelope } = a.sealInvite(await a.engine.friendAdd.prepareFriendApproval(group, requestId));
  const submit = () => a.engine.friendAdd.submitFriendInvite(group, requestId, envelope);
  failNextSecretWrite(t, a);
  await assert.rejects(submit(), { code: 'EIO' });
  const issued = async () => (await createGroupStore(a.dir, a.root).friendEvents(group))
    .filter(({ record }) => record.body.type === 'friend-invite' && record.body.requestId === requestId);
  const [first] = await issued();
  assert.ok(first, '失败发生在邀请入账后');
  assert.deepEqual(await submit(), { requestId, status: 'invited', hash: eventHash(first.record) });
  assert.equal((await issued()).length, 1);
  assert.equal(a.signs.filter(one => one.body?.type === 'friend-invite').length, 1);
});

test('审批只接受本机签发的邀请，封好后申请人被拉黑也不能提交', async t => {
  const { a, b, c, group } = await trio(t);
  const { requestId } = await c.engine.friendAdd.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  const { envelope, plaintext } = a.sealInvite(await a.engine.friendAdd.prepareFriendApproval(group, requestId));
  const wrong = sealFriendInviteEnvelope(plaintext, { ...envelope.header, issuerMachine: b.machineId });
  await assert.rejects(a.engine.friendAdd.submitFriendInvite(group, requestId, wrong), { code: 'invalid_input' });
  assert.equal((await pendingOf(a, group))[0].requestId, requestId);
  await a.engine.membership.blockAuthor(c.root);
  await assert.rejects(a.engine.friendAdd.submitFriendInvite(group, requestId, envelope), { code: 'invalid_state' });
  assert.deepEqual(await pendingOf(a, group), []);
  assert.ok(!a.signs.some(one => one.body?.type === 'friend-invite'));
});
