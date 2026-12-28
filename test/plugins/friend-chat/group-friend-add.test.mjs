import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import fsp, { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFriendAdd } from '../../../plugins/friend-chat/lib/group-friend-add.mjs';
import { sealFriendInviteEnvelope } from '../../../plugins/friend-chat/lib/group-seal.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { eventHash } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { RETRY_MAX } from '../../../plugins/friend-chat/lib/group-sync.mjs';
import { groupNetwork, invite, until } from './group-network-host.mjs';

const pendingOf = async (node, group) => (await node.engine.getFriendAddSummary(group)).pending;
const statusOf = async (node, group, other) => (await node.engine.getFriendAddSummary(group)).members.find(one => one.author === other.root)?.status;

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
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(b, c, group);
  await until(async () => (await statusOf(c, group, a)) === 'none', 'C 收到 A 的收件公钥');
  return { net, a, b, c, group };
}

test('经群中继加好友：凭据不泄露，互认后销毁私钥并可直接同步', async t => {
  const { a, b, c, group } = await trio(t);
  const { requestId } = await c.engine.requestFriend(group, a.root);
  const { recipientPublicKey, recipientPrivateKey } = (await secretsOf(c)).outgoingRequests[requestId];
  assert.ok(recipientPublicKey && recipientPrivateKey, '申请尚未完成时有一对一次性密钥');
  await until(async () => (await pendingOf(a, group)).some(one => one.requestId === requestId), 'A 经 B 收到申请');
  const forwarded = await dump(b.dir);
  assert.ok(forwarded.includes(requestId), 'B 确实转发了申请');
  assert.ok(!forwarded.includes(recipientPublicKey), '申请原件的收件公钥仍在密文内');
  const prepared = await a.engine.prepareFriendApproval(group, requestId);
  const { plaintext, envelope } = a.sealInvite(prepared);
  await a.engine.submitFriendInvite(group, requestId, envelope);
  await until(async () => (await secretsOf(c)).outgoingRequests[requestId].status === 'settled', 'C 完成互认');
  const relay = await dump(b.dir);
  for (const secret of [recipientPrivateKey, plaintext.authKey, plaintext.bindingToken]) {
    assert.ok(!relay.includes(secret), '中继只见密文');
  }
  assert.ok(!('recipientPrivateKey' in (await secretsOf(c)).outgoingRequests[requestId]));
  assert.ok(!(await dump(c.dir)).includes(recipientPrivateKey), '私钥已从磁盘销毁');

  await b.stop();
  await a.engine.sendText(group, '新好友直达');
  await until(async () => (await c.texts(group)).includes('新好友直达'), 'A、C 脱离中继后仍可收发');
});

test('坏群日志隔离落盘失败、隔离成功、隔离中再启动都不把已发出的申请当成没签出：私钥留着，日志从搬运恢复后照常解封互认', async t => {
  const { net, a, c, group } = await trio(t), c2 = await net.node('C2', { sameRoot: c });
  await until(async () => (await c2.engine.listGroups()).some(one => one.group === group), 'C2 经搬运补齐');
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).some(one => one.requestId === requestId), 'A 经 B 收到申请');
  const carried = () => [...net.carries.values()].some(({ record }) => record.body.record.body.requestId === requestId);
  await until(carried, '申请已搬运到本人另一台');
  const key = (await secretsOf(c)).outgoingRequests[requestId].recipientPrivateKey, kept = async () => (await secretsOf(c)).outgoingRequests[requestId].recipientPrivateKey === key;
  assert.ok(key);

  await c.stop();
  const rootDir = join(c.dir, 'roots', createHash('sha256').update(c.root).digest('hex').slice(0, 24)), blocker = join(rootDir, 'groups-v2-isolated');
  const path = join(rootDir, 'groups-v2', createHash('sha256').update(group).digest('hex').slice(0, 24), 'events.ndjson');
  const lines = (await readFile(path, 'utf8')).trim().split('\n'), first = JSON.parse(lines[0]);
  const bad = `${lines.toSpliced(1, 0, JSON.stringify({ ...first, record: { ...first.record, body: { ...first.record.body, title: '篡改' } } })).join('\n')}\n`;
  await fsp.writeFile(path, bad);
  await fsp.writeFile(blocker, '占住隔离处');
  // 搬运记录暂时不可见：C 的群这几次启动都补不回来。
  const stash = new Map(net.carries);
  net.carries.clear();
  t.mock.method(console, 'error', () => {});
  await c.start();
  await c.settled();
  assert.ok(await kept(), '隔离落盘失败：私钥留着');
  assert.equal(await readFile(path, 'utf8'), bad);
  await c.stop();
  await fsp.rm(blocker);
  await c.start();
  await c.settled();
  assert.ok(await kept(), '隔离成功：私钥留着');
  await c.stop();
  await c.start();
  await c.settled();
  assert.ok(await kept(), '隔离中再启动：私钥留着');

  for (const [id, one] of stash) net.carries.set(id, one);
  net.touch(c);
  await until(async () => (await c.engine.listGroups()).some(one => one.group === group), 'C 从搬运恢复');
  const { envelope } = a.sealInvite(await a.engine.prepareFriendApproval(group, requestId));
  await a.engine.submitFriendInvite(group, requestId, envelope);
  await until(async () => (await secretsOf(c)).outgoingRequests[requestId].status === 'settled', 'C 解封邀请并完成互认');
  assert.ok(!('recipientPrivateKey' in (await secretsOf(c)).outgoingRequests[requestId]));
});

// `node` 的群 `group` 日志第 2 行插一条篡改过的 create（完整坏行），给 `{ path, bad }`。
async function breakLog(node, group) {
  const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
  const path = join(node.dir, 'roots', hash(node.root), 'groups-v2', hash(group), 'events.ndjson');
  const lines = (await readFile(path, 'utf8')).trim().split('\n'), first = JSON.parse(lines[0]);
  const bad = `${lines.toSpliced(1, 0, JSON.stringify({ ...first, record: { ...first.record, body: { ...first.record.body, title: '篡改' } } })).join('\n')}\n`;
  await fsp.writeFile(path, bad);
  return { path, bad };
}

test('同一好友另有共享群而那群隔离不成：健康群的快照与申请匹配照常，坏群那条申请的私钥留着', async t => {
  const { net, a, b, c, group } = await trio(t), { group: other } = await a.engine.createGroup({ title: '另一群' });
  await invite(a, b, other);
  await invite(b, c, other);
  await until(async () => (await statusOf(c, other, a)) === 'none', 'C 在另一群收到 A 的收件公钥');
  const { requestId } = await c.engine.requestFriend(other, a.root);
  await until(async () => (await pendingOf(a, other)).some(one => one.requestId === requestId), 'A 收到另一群的申请');
  const key = (await secretsOf(c)).outgoingRequests[requestId].recipientPrivateKey;
  await c.stop();
  const { path, bad } = await breakLog(c, other);
  await fsp.writeFile(join(c.dir, 'roots', createHash('sha256').update(c.root).digest('hex').slice(0, 24), 'groups-v2-isolated'), '占住隔离处');
  t.mock.method(console, 'error', () => {});
  await c.start();
  await c.settled();
  assert.deepEqual((await c.engine.getFriendAddSummary(group)).members.map(one => [one.author, one.status]).sort(), [[a.root, 'none'], [b.root, 'friend']].sort());
  const fresh = await c.engine.requestFriend(group, a.root);
  assert.equal(fresh.status, 'requested', '坏群那条不参与本轮匹配，健康群照常发起');
  await until(async () => (await pendingOf(a, group)).some(one => one.requestId === fresh.requestId), 'A 在健康群收到');
  assert.equal((await secretsOf(c)).outgoingRequests[requestId].recipientPrivateKey, key, '坏群那条的私钥留着');
  assert.equal(await readFile(path, 'utf8'), bad);
});

test('重建过的群里已签发邀请、存 invited 失败：重启后从可读的重建日志推进为 invited，不再待审', async t => {
  const { net, a, c, group } = await trio(t), a2 = await net.node('A2', { sameRoot: a });
  await until(async () => (await a2.engine.listGroups()).some(one => one.group === group), 'A2 经搬运补齐');
  await a.stop();
  await breakLog(a, group);
  t.mock.method(console, 'error', () => {});
  await a.start();
  await until(async () => (await a.engine.listGroups()).some(one => one.group === group), 'A 从搬运重建');
  assert.equal(await createGroupStore(a.dir, a.root).rebuilt(group), true);
  await until(async () => (await statusOf(c, group, a)) === 'none', 'C 看得到 A 的收件公钥');
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).some(one => one.requestId === requestId), 'A 收到申请');
  const { envelope } = a.sealInvite(await a.engine.prepareFriendApproval(group, requestId));
  failNextSecretWrite(t, a);
  await assert.rejects(a.engine.submitFriendInvite(group, requestId, envelope), { code: 'EIO' });
  assert.ok((await createGroupStore(a.dir, a.root).friendEvents(group)).some(({ record }) => record.body.type === 'friend-invite' && record.body.requestId === requestId), '邀请已入账');
  await a.stop();
  await a.start();
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'invited');
  assert.equal((await pendingOf(a, group)).some(one => one.requestId === requestId), false);
});

test('已签发邀请、存 invited 失败，重启时该群代次文件读不了：同一进程读通、恢复登记后待审消失，状态为 invited', async t => {
  const { net, a, c, group } = await trio(t);
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).some(one => one.requestId === requestId), 'A 收到申请');
  // C 离线：邀请到不了它，A 这边停在 invited。
  net.offline(c);
  const { envelope } = a.sealInvite(await a.engine.prepareFriendApproval(group, requestId));
  failNextSecretWrite(t, a);
  await assert.rejects(a.engine.submitFriendInvite(group, requestId, envelope), { code: 'EIO' });
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'pending', '邀请已入账、私密状态没写进');
  await a.stop();
  // 只对这个群的代次文件注入 EACCES，读通时撤销。
  const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
  const marker = join(a.dir, 'roots', hash(a.root), `${hash(group)}.rebuild.json`), realRead = fsp.readFile;
  let denied = true;
  const reads = t.mock.method(fsp, 'readFile', async (file, ...rest) => {
    if (denied && String(file) === marker) throw Object.assign(new Error('没有权限'), { code: 'EACCES' });
    return realRead(file, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(console, 'error', () => {});
  await a.start();
  await a.settled();
  assert.deepEqual((await a.engine.listGroups()).map(one => one.group), [], '这群暂不可读、没登记');
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'pending', '启动对照跳过了这群');

  // 不重启：延后重试的那轮对齐读通这群、恢复登记，顺带对照已签发的邀请。
  denied = false;
  await net.clock.advance(RETRY_MAX);
  await until(async () => (await a.engine.listGroups()).some(one => one.group === group), 'A 恢复登记这群');
  await until(async () => (await secretsOf(a)).incomingRequests[requestId].status === 'invited', 'A 推进为 invited');
  assert.equal((await pendingOf(a, group)).some(one => one.requestId === requestId), false, '待审消失');
  assert.equal(await statusOf(a, group, c), 'invited');
  assert.equal(a.signs.filter(one => one.body?.type === 'friend-invite').length, 1, '不重签');
});

// A 同意 C 的申请：邀请入账、存 invited 失败；C 离线，A 这边停在 invited。给 requestId。
async function approvedButPending(t, { net, a, c, group }) {
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).some(one => one.requestId === requestId), 'A 收到申请');
  net.offline(c);
  const { envelope } = a.sealInvite(await a.engine.prepareFriendApproval(group, requestId));
  failNextSecretWrite(t, a);
  await assert.rejects(a.engine.submitFriendInvite(group, requestId, envelope), { code: 'EIO' });
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'pending', '邀请已入账、私密状态没写进');
  return requestId;
}
const markerOf = (node, group) => {
  const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
  return join(node.dir, 'roots', hash(node.root), `${hash(group)}.rebuild.json`);
};

test('已签发邀请、存 invited 失败，重启时这群的代次第一次记不下：启动只枚举一次、扣住它，紧接着的对齐读通、登记并推进为 invited', async t => {
  const trioed = await trio(t), { a, group } = trioed, requestId = await approvedButPending(t, trioed);
  await a.stop();
  // 这一代记着没用过、日志却有事件（隔离后旧版填回的样子）：载入时要先记为已用，第一次写不进。
  const marker = markerOf(a, group), realWrite = fsp.writeFile;
  await realWrite(marker, `${JSON.stringify({ v: 1, generation: 1, used: false })}\n`, { mode: 0o600 });
  let failed = false;
  const writes = t.mock.method(fsp, 'writeFile', async (file, ...rest) => {
    if (!failed && String(file).startsWith(marker)) { failed = true; throw Object.assign(new Error('写盘失败'), { code: 'EIO' }); }
    return realWrite(file, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { writes.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(console, 'error', () => {});
  await a.start();
  await a.settled();
  assert.ok(failed, '第一次记为已用写不进');
  assert.ok((await a.engine.listGroups()).some(one => one.group === group), '读通后登记');
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'invited', '不重启、不等 60 秒就对照');
  assert.equal((await pendingOf(a, group)).some(one => one.requestId === requestId), false, '待审消失');
});

test('已签发邀请、存 invited 失败，重启时这群代次文件读不了；读通后先搬回的是普通消息、不带邀请：这群照样在原账本上对照，推进为 invited', async t => {
  const trioed = await trio(t), { net, a, group } = trioed, a2 = await net.node('A2', { sameRoot: a });
  await until(async () => (await a2.engine.listGroups()).some(one => one.group === group), 'A2 经搬运补齐');
  const requestId = await approvedButPending(t, trioed);
  const [{ record: invited }] = (await createGroupStore(a.dir, a.root).friendEvents(group)).filter(({ record }) => record.body.type === 'friend-invite');
  await until(() => net.carries.has(`${a.root}\n${invited.id}`), 'A 搬出了邀请');
  await a.stop();
  // 邀请的搬运记录不在了：之后搬回 A 的只有普通消息。
  net.carries.delete(`${a.root}\n${invited.id}`);
  const marker = markerOf(a, group), realRead = fsp.readFile;
  let denied = true;
  const reads = t.mock.method(fsp, 'readFile', async (file, ...rest) => {
    if (denied && String(file) === marker) throw Object.assign(new Error('没有权限'), { code: 'EACCES' });
    return realRead(file, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(console, 'error', () => {});
  await a.start();
  await a.settled();
  assert.equal((await a.engine.listGroups()).some(one => one.group === group), false, '这群暂不可读、没登记');
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'pending');

  // 读通后、60 秒重试之前，A2 的普通消息经搬运先到：这群因入账登记了，加好友对照仍要做。
  denied = false;
  await a2.engine.sendText(group, 'A2 说');
  await until(async () => (await a.texts(group)).includes('A2 说'), 'A 经搬运收到普通消息');
  await until(async () => (await secretsOf(a)).incomingRequests[requestId].status === 'invited', 'A 推进为 invited');
  assert.equal((await pendingOf(a, group)).some(one => one.requestId === requestId), false, '待审消失');
});

test('已签发邀请、存 invited 失败，重启时这群日志坏了被隔离：邀请从搬运补回入账，不重启就推进为 invited', async t => {
  const trioed = await trio(t), { net, a, group } = trioed, a2 = await net.node('A2', { sameRoot: a });
  await until(async () => (await a2.engine.listGroups()).some(one => one.group === group), 'A2 经搬运补齐');
  const requestId = await approvedButPending(t, trioed);
  const [{ record: invited }] = (await createGroupStore(a.dir, a.root).friendEvents(group)).filter(({ record }) => record.body.type === 'friend-invite');
  await until(() => net.carries.has(`${a.root}\n${invited.id}`), 'A 搬出了邀请');
  await a.stop();
  await breakLog(a, group);
  t.mock.method(console, 'error', () => {});
  await a.start();
  await until(async () => (await a.engine.listGroups()).some(one => one.group === group), 'A 从搬运重建');
  assert.equal(await createGroupStore(a.dir, a.root).rebuilt(group), true);
  await until(async () => (await secretsOf(a)).incomingRequests[requestId].status === 'invited', 'A 推进为 invited');
  assert.equal((await pendingOf(a, group)).some(one => one.requestId === requestId), false, '待审消失');
});

test('搬运补回的有效邀请已入账、记 invited 又失败一次：同一进程无新事件的重扫仍推进为 invited，健康群的搬运读写照常', async t => {
  const trioed = await trio(t), { net, a, group } = trioed, a2 = await net.node('A2', { sameRoot: a });
  const { group: other } = await a.engine.createGroup({ title: '只有本人' });
  await until(async () => (await a2.engine.listGroups()).filter(one => [group, other].includes(one.group)).length === 2, 'A2 经搬运补齐两个群');
  const requestId = await approvedButPending(t, trioed);
  const [{ record: invited }] = (await createGroupStore(a.dir, a.root).friendEvents(group)).filter(({ record }) => record.body.type === 'friend-invite');
  await until(() => net.carries.has(`${a.root}\n${invited.id}`), 'A 搬出了邀请');
  await a.stop();
  await breakLog(a, group);
  await a2.engine.sendText(other, 'A 停机时 A2 说');
  // 启动后从搬运补回邀请、入账，接着记 invited 的那次写不进。
  const rename = fsp.rename, path = secretsPath(a);
  let failed = false;
  const stub = t.mock.method(fsp, 'rename', async (from, to) => {
    if (to === path && !failed && JSON.parse(await readFile(from, 'utf8')).incomingRequests[requestId]?.status === 'invited') {
      failed = true;
      throw Object.assign(new Error('写盘失败'), { code: 'EIO' });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(console, 'error', () => {});
  await a.start();
  await a.settled();
  assert.ok(failed, '记 invited 失败了一次');
  assert.ok(await createGroupStore(a.dir, a.root).has(group, eventHash(invited)), '邀请已入账');
  assert.ok((await a.texts(other)).includes('A 停机时 A2 说'), '健康群照常收');

  // 不重启、没有新事件：之后的重扫（本机搬出触发的、延后重试的）再对照一次。
  await net.clock.advance(RETRY_MAX);
  await a.settled();
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'invited');
  assert.equal((await pendingOf(a, group)).some(one => one.requestId === requestId), false, '待审消失');
  await a.engine.sendText(other, 'A 恢复后说');
  await until(async () => (await a2.texts(other)).includes('A 恢复后说'), 'A2 经搬运收到');
});

test('已签发邀请、存 invited 失败，本人另一台更早签的退群让它作废：重新入群、重启后搬来重复原件，申请仍待审', async t => {
  const trioed = await trio(t), { net, a, b, group } = trioed, a2 = await net.node('A2', { sameRoot: a });
  await until(async () => (await a2.engine.listGroups()).some(one => one.group === group), 'A2 经搬运补齐');
  // A2 离线时先退群（签得更早），A 随后同意申请；A2 的退群一到，A 的这条邀请就作废。
  net.offline(a2);
  await a2.engine.leaveGroup(group);
  net.clock.pass(10);
  const requestId = await approvedButPending(t, trioed);
  const issued = async () => (await createGroupStore(a.dir, a.root).friendEvents(group)).filter(({ record }) => record.body.type === 'friend-invite');
  const [{ record: invited }] = await issued();
  await until(() => net.carries.has(`${a.root}\n${invited.id}`), 'A 搬出了邀请');
  net.online(a2);
  await until(async () => !(await a.engine.getGroup(group)).members.some(one => one.author === a.root), 'A 收到 A2 的退群');
  await until(async () => !(await b.engine.getGroup(group)).members.some(one => one.author === a.root), 'B 收到 A 的退群');
  assert.deepEqual(await issued(), [], '邀请作废');
  await invite(b, a, group);
  await a.stop();
  await a.start();
  await a.settled();
  assert.ok(await createGroupStore(a.dir, a.root).has(group, eventHash(invited)), '作废的原件在账本里，搬来的是重复');
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'pending', '作废的邀请不算已签发');
  assert.ok((await pendingOf(a, group)).some(one => one.requestId === requestId), '仍待审');
});

// 加好友对照的假账本：按 requestId 的读取先挂住，由测试放行；写只记下来。
function pausedLedger({ events, outgoing = {}, incoming = {} }) {
  const writes = [], held = [];
  const hold = value => new Promise(resolve => held.push(() => resolve(structuredClone(value ?? null))));
  const from = {
    rebuilt: async () => false,
    friendEvents: async () => structuredClone(events),
    outgoingWhere: async test => Object.values(outgoing).filter(test),
    incomingWhere: async test => Object.values(incoming).filter(test),
    outgoingRequest: requestId => hold(outgoing[requestId]),
    incomingRequest: requestId => hold(incoming[requestId]),
    closeOutgoingRequest: async requestId => { writes.push(['close', requestId]); },
    saveIncomingRequest: async ({ requestId, status }) => { writes.push([status, requestId]); },
  };
  // 等到有一次读取挂住。
  const paused = async () => { while (!held.length) await new Promise(resolve => setImmediate(resolve)); };
  return { from, writes, paused, release: () => held.shift()() };
}

test('加好友对照按 requestId 读完、写之前复核：读的期间引擎停了或换绑，出站缺失结案、入站确认（含搬运的）都不写、不销毁私钥', async () => {
  const friendAdd = createFriendAdd({}, { accord: {}, now: Date.now, setTimer: setTimeout, clearTimer: clearTimeout, host: { lock: (group, run) => run() } });
  const inviteEvent = { record: { author: 'me', body: { type: 'friend-invite', requestId: 'in' } }, hash: 'h-in' };
  const cases = {
    出站缺失结案: { events: [], outgoing: { out: { requestId: 'out', group: 'g', status: 'pending', recipientPrivateKey: 'k' } }, wrote: ['close', 'out'],
      run: (from, keep) => friendAdd.openRequests(from).then(open => friendAdd.settle(from, 'me', 'g', open, keep)) },
    入站确认: { events: [inviteEvent], incoming: { in: { requestId: 'in', group: 'g', status: 'pending' } }, wrote: ['invited', 'in'],
      run: (from, keep) => friendAdd.openRequests(from).then(open => friendAdd.settle(from, 'me', 'g', open, keep)) },
    搬运确认: { events: [inviteEvent], incoming: { in: { requestId: 'in', group: 'g', status: 'pending' } }, wrote: ['invited', 'in'],
      run: (from, keep) => friendAdd.confirmInvites(from, 'me', 'g', ['h-in'], keep) },
  };
  for (const [name, { run, wrote, ...tables }] of Object.entries(cases)) {
    for (const staysLive of [true, false]) {
      const { from, writes, paused, release } = pausedLedger(tables);
      let live = true;
      const done = run(from, () => live);
      // 定点读取挂着时引擎停了（或换绑），之后才读完。
      await paused();
      live = staysLive;
      release();
      await done;
      assert.deepEqual(writes, staysLive ? [wrote] : [], `${name}${staysLive ? '：照常写' : '：失效后不写'}`);
    }
  }
});

test('静默群里的好友申请到期也会销毁私钥并从待审消失', async t => {
  const { net, a, c, group } = await trio(t);
  const { requestId, expires } = await c.engine.requestFriend(group, a.root);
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
  const { requestId, expires } = await c.engine.requestFriend(group, a.root);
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
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  const { envelope } = a.sealInvite(await a.engine.prepareFriendApproval(group, requestId));
  const submit = () => a.engine.submitFriendInvite(group, requestId, envelope);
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
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  const { envelope, plaintext } = a.sealInvite(await a.engine.prepareFriendApproval(group, requestId));
  const wrong = sealFriendInviteEnvelope(plaintext, { ...envelope.header, issuerMachine: b.machineId });
  await assert.rejects(a.engine.submitFriendInvite(group, requestId, wrong), { code: 'invalid_input' });
  assert.equal((await pendingOf(a, group))[0].requestId, requestId);
  await a.engine.blockAuthor(c.root);
  await assert.rejects(a.engine.submitFriendInvite(group, requestId, envelope), { code: 'invalid_state' });
  assert.deepEqual(await pendingOf(a, group), []);
  assert.ok(!a.signs.some(one => one.body?.type === 'friend-invite'));
});
