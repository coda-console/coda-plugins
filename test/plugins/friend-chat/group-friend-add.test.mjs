// 群内免扫码加好友在多端测试宿主里整段跑（./group-network-host.mjs）：A—B—C 一个群，只有 A↔B、B↔C 是直连好友，
// C 经群日志（B 中继）向 A 申请、A 审批回邀请、C 在后台 accept + handshake 接成直连好友，之后 B 下线 A、C 照样直接同步。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { GROUP_EVENT_KIND, eventHash } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { GROUP_SYNC, linkIdOf } from '../../../plugins/friend-chat/lib/group-engine.mjs';
import { REQUEST_KIND, generateX25519KeyPair, sealFriendInviteEnvelope, sealFriendRequest } from '../../../plugins/friend-chat/lib/group-seal.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { ACCORD, HOUR, SCOPE, groupNetwork, invite, until } from './group-network-host.mjs';

const DAY = 24 * HOUR, REF = { kind: ACCORD, id: 'local' };
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
const fail = (code, message) => Object.assign(new Error(message), { code, effects: 'none' });
const has = (node, group, text) => async () => (await node.texts(group)).includes(text);
const secretsOf = async node => JSON.parse(await readFile(join(node.dir, 'roots', digest(node.root), 'friend-add-secrets.json'), 'utf8'));
const statusOf = async (node, group, other) => (await node.engine.getFriendAddSummary(group)).members.find(one => one.author === other.root)?.status;
// 这一端签过的 friend-invite 群事件条数（邻居快照等后台签发不算）。
const invitesSigned = node => node.signs.filter(one => one.body?.type === 'friend-invite').length;
const pendingOf = async (node, group) => (await node.engine.getFriendAddSummary(group)).pending;
// 这一端目录下所有文件拼起来的文本（查明文泄漏）。原子写入的临时文件（*.tmp）可能列出后就被 rename 掉，读不到的算已落成最终文件，最终文件照读。
async function dump(dir) {
  let text = '';
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    try { text += await readFile(join(entry.parentPath, entry.name), 'utf8'); } catch (error) { if (error.code !== 'ENOENT' || !entry.name.endsWith('.tmp')) throw error; }
  }
  return text;
}
// 从现在数，`node` 私密状态（friend-add-secrets.json）的第 `nth` 次落盘在 rename 时失败一次（模拟临时写盘失败）；给的 `failed` 表示已失败过。
function failSecretWrite(t, node, nth = 1) {
  const original = fs.promises.rename, fault = { failed: false };
  let count = 0;
  fs.promises.rename = async (from, to) => {
    if (String(to).startsWith(node.dir) && String(to).endsWith('friend-add-secrets.json') && ++count === nth) {
      fault.failed = true;
      throw Object.assign(new Error('写盘失败'), { code: 'EIO' });
    }
    return original(from, to);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.promises.rename = original; syncBuiltinESMExports(); });
  return fault;
}
// 等这一端把此前入账的都对齐一遍（含加好友收尾）：取消拉黑一把不存在的钥匙会重读 Accord 并等这一轮对齐跑完。
const settle = node => node.engine.unblockAuthor(`ed25519:${'0'.repeat(64)}`);
// `from` 经好友通道直接对 `to` 的 sync 流发一次请求。
async function sync(from, to, body) {
  const suffix = `/${[`link:${to.name}`, SCOPE, GROUP_SYNC, to.syncRecordId].map(encodeURIComponent).join('/')}/streams/sync`;
  return (await from.open({ suffix, body: JSON.stringify(body) })).json();
}

// A 建群拉 B，B 拉 C；只有 A↔B、B↔C 是直连好友。等 C 拿到 A 的收件公钥（经 B 转来的邻居快照）。
async function trio(t, { sessions = false, certHours = {} } = {}) {
  const net = groupNetwork(t);
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(name => net.node(name, { sessions, ...(certHours[name] ? { certHours: certHours[name] } : {}) })));
  net.befriend(a, b);
  net.befriend(b, c);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(b, c, group);
  await until(async () => await statusOf(c, group, a) === 'none' && await statusOf(a, group, c) === 'none', 'A、C 互相拿到收件公钥');
  return { net, a, b, c, group };
}
// A 等到 C 的申请、取出原件、页面封邀请、提交。
async function approve(a, group, requestId) {
  await until(async () => (await pendingOf(a, group)).some(one => one.requestId === requestId), `${a.name} 收到申请`);
  const prepared = await a.engine.prepareFriendApproval(group, requestId);
  const sealed = a.sealInvite(prepared);
  await a.engine.submitFriendInvite(group, requestId, sealed.envelope);
  return { prepared, ...sealed };
}
const friends = (x, y, group) => until(async () => await statusOf(x, group, y) === 'friend' && await statusOf(y, group, x) === 'friend', `${x.name}、${y.name} 成为直连好友`);
// 推进时钟让退避的重连与重试到点，直到 `check()` 成立。
const advanceUntil = (net, check, what, step = 1000) => until(async () => { await net.clock.advance(step); return check(); }, what);

test('C 经中继 B 申请加 A：中继与聊天投影零明文，A 审批后 C 自动 accept + handshake，B 停机后 A、C 直接同步', async t => {
  const { a, b, c, group } = await trio(t, { sessions: true });
  // 每人的邻居快照都带本机收件公钥；没有邻居的新群也先发一张。
  const solo = (await a.engine.createGroup({ title: '一个人' })).group;
  assert.deepEqual((await a.engine.getGroup(solo)).neighbors, { [a.root]: [] });
  const inboxA = (await secretsOf(a)).inboxKey.publicKey;
  const pulled = await sync(b, a, { op: 'pull', group, limit: 100 });
  assert.equal(pulled.neighbors[a.root].body.inboxPublicKey, inboxA);
  assert.equal(pulled.neighbors[b.root].body.inboxPublicKey, (await secretsOf(b)).inboxKey.publicKey);
  assert.equal(pulled.neighbors[c.root].body.inboxPublicKey, (await secretsOf(c)).inboxKey.publicKey);

  const sent = await c.engine.requestFriend(group, a.root);
  assert.equal(sent.status, 'requested');
  assert.deepEqual(await c.engine.requestFriend(group, a.root), { status: 'outgoing', requestId: sent.requestId, expires: sent.expires }, '同群同人幂等');
  const mine = (await secretsOf(c)).outgoingRequests[sent.requestId];
  assert.equal((await stat(join(c.dir, 'roots', digest(c.root), 'friend-add-secrets.json'))).mode & 0o777, 0o600);
  assert.deepEqual([mine.status, mine.targetAuthor, mine.targetMachineKey, mine.linkId, typeof mine.recipientPrivateKey], ['pending', a.root, a.machine, linkIdOf(a.root), 'string']);
  assert.ok(sent.expires <= mine.createdAt + DAY && sent.expires > mine.createdAt + DAY - 60_000);
  assert.equal(await statusOf(c, group, a), 'outgoing');

  // 中继 B 的群日志与私有目录里没有申请原件（其中的一次性收件公钥）。
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 经 B 收到申请');
  const relayed = await dump(b.dir);
  assert.ok(relayed.includes(sent.requestId), 'B 确实转交了这条申请');
  assert.ok(!relayed.includes(mine.recipientPublicKey) && !relayed.includes(mine.recipientPrivateKey));
  const { plaintext, envelope } = await approve(a, group, sent.requestId);
  assert.deepEqual((await pendingOf(a, group)), []);
  await friends(a, c, group);
  // C 只接了一次：确定性 linkId、预期作者是 A、邀请期限取自封套。
  const linkId = linkIdOf(a.root);
  assert.match(linkId, /^fc-[0-9a-f]{60}$/);
  assert.deepEqual(c.accepts, [{ linkId, scope: SCOPE, control: plaintext.control, authKey: plaintext.authKey, peerNode: plaintext.peerNode,
    bindingToken: plaintext.bindingToken, expectedAuthor: a.root, inviteExpires: envelope.header.expires }]);
  assert.deepEqual(c.handshakes, [{ node: `link:${linkId}`, peerNode: plaintext.peerNode, expectedAuthor: a.root }]);
  await until(async () => (await secretsOf(a)).incomingRequests[sent.requestId].status === 'settled', 'A 那条申请结案');
  const settled = (await secretsOf(c)).outgoingRequests[sent.requestId];
  assert.equal(settled.status, 'settled');
  assert.ok(!('recipientPrivateKey' in settled), '互认后销毁一次性私钥');
  // 两端刷新邻居快照，列出对方。
  await until(async () => {
    const { neighbors } = await b.engine.getGroup(group);
    return neighbors[a.root]?.includes(c.root) && neighbors[c.root]?.includes(a.root);
  }, 'A、C 的邻居快照互列');

  // B 也看不到邀请明文里的入网地址、入网码与口令；三端的聊天投影只有聊天。
  const relay = await dump(b.dir);
  for (const secret of [mine.recipientPrivateKey, plaintext.authKey, plaintext.bindingToken, plaintext.control]) assert.ok(!relay.includes(secret));
  for (const node of [a, b, c]) {
    const read = await node.read(`${node.root}:${group}`, { limit: 100 });
    assert.deepEqual(read.messages, [], `${node.name} 的群会话没有加好友事件`);
    assert.ok(!JSON.stringify(await node.sessions()).includes(sent.requestId));
  }
  const summary = JSON.stringify([await a.engine.getFriendAddSummary(group), await c.engine.getFriendAddSummary(group)]);
  for (const secret of [mine.recipientPrivateKey, plaintext.authKey, plaintext.bindingToken]) assert.ok(!summary.includes(secret), '摘要不含私钥与凭据');

  // 中继彻底下线：A、C 直接互通。
  await b.stop();
  await a.engine.sendText(group, 'A 直达');
  await until(has(c, group, 'A 直达'), 'C 直接收到 A');
  await c.engine.sendText(group, 'C 直达');
  await until(has(a, group, 'C 直达'), 'A 直接收到 C');
  assert.deepEqual(await c.engine.requestFriend(group, a.root), { status: 'already_friend' }, '已直连不再申请');
});

test('离线补投与重启恢复：A 离线时 C 申请、A 重启后补收审批；C 离线时 A 回邀请、C 重启后补收，握手首次 peer_offline 留着私钥重试成功', async t => {
  const { net, a, c, group } = await trio(t);
  net.offline(a);
  await a.stop();
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await a.start();
  net.online(a);
  await advanceUntil(net, async () => (await pendingOf(a, group)).some(one => one.requestId === requestId), 'A 重启上线后补收申请');
  // 待审申请落盘：A 再重启一次仍在。
  await a.stop();
  await a.start();
  assert.deepEqual((await pendingOf(a, group)).map(one => one.requestId), [requestId]);

  net.offline(c);
  await c.stop();
  c.faults.handshake.push(fail('peer_offline', '对方暂时不在线'));
  await approve(a, group, requestId);
  assert.equal(await statusOf(a, group, c), 'invited');
  await c.start();
  net.online(c);
  await advanceUntil(net, () => c.handshakes.length === 1, 'C 重启上线后补收邀请并试握手');
  const kept = (await secretsOf(c)).outgoingRequests[requestId];
  assert.deepEqual([kept.status, kept.node, typeof kept.recipientPrivateKey], ['connecting', `link:${linkIdOf(a.root)}`, 'string'], '握手没成不销毁私钥');
  assert.equal(await statusOf(c, group, a), 'connecting');
  await advanceUntil(net, async () => await statusOf(c, group, a) === 'friend', '稍后重试握手成功', 10_000);
  await friends(a, c, group);
  assert.equal(c.accepts.length, 1, '已接入的通道不再 accept');
  assert.equal(c.handshakes.length, 2);
  assert.ok(!('recipientPrivateKey' in (await secretsOf(c)).outgoingRequests[requestId]));
});

test('双方同时申请：公钥字典序小者签发邀请、大者接入通道，只建一条 linkId，另一方私钥销毁', async t => {
  const { a, c, group } = await trio(t);
  const [fromA, fromC] = await Promise.all([a.engine.requestFriend(group, c.root), c.engine.requestFriend(group, a.root)]);
  assert.deepEqual([fromA.status, fromC.status], ['requested', 'requested']);
  const [small, big] = a.root < c.root ? [a, c] : [c, a];
  const bigRequest = big === a ? fromA : fromC, smallRequest = small === a ? fromA : fromC;
  await until(async () => (await pendingOf(small, group)).some(one => one.requestId === bigRequest.requestId), '签发方收到接入方的申请');
  await until(async () => (await secretsOf(small)).outgoingRequests[smallRequest.requestId].status === 'superseded', '签发方让出自己的申请');
  assert.ok(!('recipientPrivateKey' in (await secretsOf(small)).outgoingRequests[smallRequest.requestId]), '签发方的一次性私钥销毁');
  await until(async () => (await secretsOf(big)).incomingRequests[smallRequest.requestId]?.status === 'superseded', '接入方忽略对方的申请');
  assert.deepEqual(await pendingOf(big, group), []);
  // 摘要：被仲裁让出的入站记录不遮住接入方仍在途的出站申请。
  assert.equal(await statusOf(big, group, small), 'outgoing');
  assert.equal(await statusOf(small, group, big), 'incoming');
  // 签发方再点一次申请：提示对方的申请待自己同意，不另发。
  assert.deepEqual(await small.engine.requestFriend(group, big.root), { status: 'incoming_pending', requestId: bigRequest.requestId, group, expires: bigRequest.expires });

  await approve(small, group, bigRequest.requestId);
  await friends(a, c, group);
  assert.deepEqual(big.accepts.map(one => one.linkId), [linkIdOf(small.root)]);
  assert.deepEqual(small.accepts, []);
  // 接入方互认成功（对方已显示好友）后才落盘结案，等它写完。
  for (const node of [a, c]) {
    await until(async () => Object.values((await secretsOf(node)).outgoingRequests).every(one => !('recipientPrivateKey' in one)), `${node.name} 不留私钥`);
  }
});

test('过期重发与 conflict 保护：过期销毁私钥；重发新 requestId 复用同一 linkId；accept 撞上没认证 A 的通道不误判成功、不 remove', async t => {
  const { net, a, b, c, group } = await trio(t);
  const first = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  await net.clock.advance(DAY);
  await b.engine.sendText(group, '过了一天');
  await until(async () => (await secretsOf(c)).outgoingRequests[first.requestId].status === 'expired'
    && (await secretsOf(a)).incomingRequests[first.requestId].status === 'expired', '两端都按过期结案');
  assert.ok(!('recipientPrivateKey' in (await secretsOf(c)).outgoingRequests[first.requestId]), '过期即销毁私钥');
  assert.deepEqual([await statusOf(c, group, a), await statusOf(a, group, c)], ['expired', 'expired']);
  assert.deepEqual(await pendingOf(a, group), []);
  await assert.rejects(a.engine.prepareFriendApproval(group, first.requestId), error => error.code === 'invalid_state');

  // 重发：linkId 已被一条接到 B 的通道占着，accept 报 conflict。
  const linkId = linkIdOf(a.root);
  c.links.set(linkId, b);
  const second = await c.engine.requestFriend(group, a.root);
  assert.notEqual(second.requestId, first.requestId);
  await approve(a, group, second.requestId);
  await until(async () => await statusOf(c, group, a) === 'conflict', 'C 记下冲突');
  const conflicted = (await secretsOf(c)).outgoingRequests[second.requestId];
  assert.deepEqual([conflicted.status, 'recipientPrivateKey' in conflicted, typeof conflicted.error], ['conflict', false, 'string']);
  assert.deepEqual(c.calls, ['accept'], '没有握手，更没有 remove');
  assert.notEqual(await statusOf(a, group, c), 'friend');

  // 冲突的通道清掉后再发一次，同一 linkId 接成。
  c.links.delete(linkId);
  const third = await c.engine.requestFriend(group, a.root);
  await approve(a, group, third.requestId);
  await friends(a, c, group);
  assert.deepEqual(c.accepts.map(one => one.linkId), [linkId, linkId]);
  assert.deepEqual(c.calls, ['accept', 'accept', 'handshake']);
});

test('静默群里申请到期也按时结案：到期定时器触发对齐，两端磁盘上的私钥与待审都清掉', async t => {
  const { net, a, c, group } = await trio(t);
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  await net.clock.advance(DAY);
  await until(async () => (await secretsOf(c)).outgoingRequests[requestId].status === 'expired'
    && (await secretsOf(a)).incomingRequests[requestId].status === 'expired', '没有新消息也按时结案');
  assert.ok(!('recipientPrivateKey' in (await secretsOf(c)).outgoingRequests[requestId]), '磁盘上的私钥已销毁');
});

test('到期清理落盘失败后短退避重排：隔 30 秒再清一次成功，私钥销毁', async t => {
  const { net, a, c, group } = await trio(t);
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  const fault = failSecretWrite(t, c);
  await net.clock.advance(DAY);
  await until(() => fault.failed, 'C 的到期清理写盘失败');
  assert.equal(typeof (await secretsOf(c)).outgoingRequests[requestId].recipientPrivateKey, 'string', '这次没清掉');
  // 群里没有任何新动静，只靠重排的定时器再清一次。
  await advanceUntil(net, async () => (await secretsOf(c)).outgoingRequests[requestId].status === 'expired', '重排的清理结案', 5000);
  assert.ok(!('recipientPrivateKey' in (await secretsOf(c)).outgoingRequests[requestId]));
});

test('中断重启恢复：落盘了申请却没追加 friend-request 的关掉可重发；追加了 friend-invite 却仍待审的推进为 invited', async t => {
  const { net, a, c, group } = await trio(t);
  // C 在私钥落盘后、事件追加前中断。
  await c.stop();
  const orphan = randomUUID(), pair = generateX25519KeyPair();
  await createGroupStore(c.dir, c.root).saveOutgoingRequest({ requestId: orphan, group, targetAuthor: a.root, targetMachineKey: a.machine, recipientPublicKey: pair.publicKey,
    recipientPrivateKey: pair.privateKey, linkId: linkIdOf(a.root), expires: net.clock.now() + DAY - 60_000, status: 'pending' });
  await c.start();
  const closed = (await secretsOf(c)).outgoingRequests[orphan];
  assert.deepEqual([closed.status, 'recipientPrivateKey' in closed], ['failed', false]);
  const { status, requestId } = await c.engine.requestFriend(group, a.root);
  assert.deepEqual([status, requestId !== orphan], ['requested', true], '可以重新申请');

  // A 追加了 friend-invite、还没把申请记成 invited 就中断（C 离线，邀请还没送到）。
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  net.offline(c);
  await c.stop();
  await approve(a, group, requestId);
  await a.stop();
  await createGroupStore(a.dir, a.root).saveIncomingRequest({ requestId, status: 'pending' });
  await a.start();
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'invited');
  assert.deepEqual(await pendingOf(a, group), []);
  await assert.rejects(a.engine.prepareFriendApproval(group, requestId), error => error.code === 'invalid_state', '不重复审批');
});

test('仲裁先保住获胜方向：公钥大的一方改为自己申请时签发失败，对方那条申请仍可审批', async t => {
  const { a, c, group } = await trio(t);
  const [small, big] = a.root < c.root ? [a, c] : [c, a];
  const { requestId } = await small.engine.requestFriend(group, big.root);
  await until(async () => (await pendingOf(big, group)).some(one => one.requestId === requestId), '接入方收到申请');
  // 内层申请原件签得出，外层 friend-request 签不出。
  big.faults.sign.push(null, fail('unavailable', '签发暂时失败'));
  await assert.rejects(big.engine.requestFriend(group, small.root), error => error.code === 'unavailable');
  assert.equal((await secretsOf(big)).incomingRequests[requestId].status, 'pending');
  assert.deepEqual((await pendingOf(big, group)).map(one => one.requestId), [requestId]);
  await approve(big, group, requestId);
  await friends(a, c, group);
});

test('让出对方申请写盘失败：已发出的申请不回滚、私钥不销毁，下轮对齐补上让出', async t => {
  const { a, c, group } = await trio(t);
  const [small, big] = a.root < c.root ? [a, c] : [c, a];
  const { requestId: theirs } = await small.engine.requestFriend(group, big.root);
  await until(async () => (await pendingOf(big, group)).some(one => one.requestId === theirs), '接入方收到申请');
  // 第 1 次落盘（存出站申请与私钥）成功，第 2 次（把对方那条记为 superseded）失败。
  failSecretWrite(t, big, 2);
  const mine = await big.engine.requestFriend(group, small.root);
  assert.equal(mine.status, 'requested');
  const kept = (await secretsOf(big)).outgoingRequests[mine.requestId];
  assert.deepEqual([kept.status, typeof kept.recipientPrivateKey], ['pending', 'string'], '已发出的申请私钥还在');
  await settle(big);
  assert.equal((await secretsOf(big)).incomingRequests[theirs].status, 'superseded', '对齐补上仲裁收尾');
  assert.equal(typeof (await secretsOf(big)).outgoingRequests[mine.requestId].recipientPrivateKey, 'string');
  await approve(small, group, mine.requestId);
  await friends(a, c, group);
});

test('跨群仲裁只看仍共享的群：已退出的群 X 里的旧申请，不拦同在群 Y 里的申请', async t => {
  const { a, b, c, group: x } = await trio(t);
  const { group: y } = await a.engine.createGroup({ title: '另一个群' });
  await invite(a, b, y);
  await invite(b, c, y);
  await until(async () => await statusOf(c, y, a) === 'none' && await statusOf(a, y, c) === 'none', 'A、C 在 Y 里互相拿到收件公钥');
  const [small, big] = a.root < c.root ? [a, c] : [c, a];
  const old = await big.engine.requestFriend(x, small.root);
  await until(async () => (await pendingOf(small, x)).some(one => one.requestId === old.requestId), '签发方在 X 收到旧申请');
  await big.engine.leaveGroup(x);
  await until(async () => !(await small.engine.getGroup(x)).members.some(one => one.author === big.root), '看到对方退出 X');
  const fresh = await small.engine.requestFriend(y, big.root);
  assert.equal(fresh.status, 'requested', 'X 里的旧申请不再算待自己同意');
  // 对方在 X 里那条还没结的出站申请也不参与仲裁：Y 里这条待审。
  await approve(big, y, fresh.requestId);
  await friends(a, c, y);
});

test('直连按群里锁定的机器认：同一个人另一台机器的通道不算已直连；握手后通道绑的不是锁定的机器就不结案、留着私钥', async t => {
  const { net, a, c, group } = await trio(t);
  const laptop = `ed25519:${'ab'.repeat(32)}`;
  c.extraFriends.push({ node: 'link:a-laptop', mode: 'link', scope: SCOPE, author: a.root, bound: true, machine: laptop, certified: true });
  await settle(c);
  assert.equal(await statusOf(c, group, a), 'none');
  const { status, requestId } = await c.engine.requestFriend(group, a.root);
  assert.equal(status, 'requested');

  c.bindings.set('A', { machine: laptop });
  await approve(a, group, requestId);
  await until(() => c.handshakes.length === 1, 'C 握手');
  await settle(c);
  const kept = (await secretsOf(c)).outgoingRequests[requestId];
  assert.deepEqual([kept.status, typeof kept.recipientPrivateKey], ['connecting', 'string'], '绑的机器不对不结案');
  assert.equal(await statusOf(c, group, a), 'connecting');

  c.bindings.delete('A');
  net.touch(c);
  await advanceUntil(net, async () => (await secretsOf(c)).outgoingRequests[requestId].status === 'settled', '通道绑回锁定的机器后结案', 10_000);
  assert.ok(!('recipientPrivateKey' in (await secretsOf(c)).outgoingRequests[requestId]));
});

// C 在 t=0 申请，A 在 t=+12h 审批（邀请期限从审批起算 24h），C 接入后首次握手遇 A 离线，A 随即停机。
async function lateApproval(t) {
  const { net, a, b, c, group } = await trio(t);
  const sent = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  await net.clock.advance(12 * HOUR);
  c.faults.handshake.push(fail('peer_offline', '对方暂时不在线'));
  const { envelope } = await approve(a, group, sent.requestId);
  assert.equal(envelope.header.expires, net.clock.now() + DAY, '邀请期限从审批时刻起算');
  await until(() => c.handshakes.length === 1, 'C 接入后首次握手');
  net.offline(a);
  await a.stop();
  const kept = (await secretsOf(c)).outgoingRequests[sent.requestId];
  assert.deepEqual([kept.status, kept.inviteExpires], ['connecting', envelope.header.expires], '接入邀请即记下邀请期限');
  return { net, a, b, c, group, sent, inviteExpires: envelope.header.expires };
}

test('延迟审批后握手遇对端离线：过了申请期限、没过邀请期限仍 connecting、留着私钥、不放行重发，对端恢复后握手成功', async t => {
  const { net, a, c, group, sent, inviteExpires } = await lateApproval(t);
  await net.clock.advance(13 * HOUR);
  assert.ok(net.clock.now() > sent.expires && net.clock.now() < inviteExpires, '此刻 t=+25h：超申请期限、未超邀请期限');
  await settle(c);
  const kept = (await secretsOf(c)).outgoingRequests[sent.requestId];
  assert.deepEqual([kept.status, typeof kept.recipientPrivateKey], ['connecting', 'string'], '不清理、不销毁私钥');
  assert.equal(await statusOf(c, group, a), 'connecting');
  assert.deepEqual(await c.engine.requestFriend(group, a.root), { status: 'outgoing', requestId: sent.requestId, expires: inviteExpires }, '不放行重发');
  assert.deepEqual(Object.keys((await secretsOf(c)).outgoingRequests), [sent.requestId]);
  await a.start();
  net.online(a);
  await advanceUntil(net, async () => await statusOf(c, group, a) === 'friend', '对端恢复后握手成功', 10_000);
  await friends(a, c, group);
  assert.equal(c.accepts.length, 1, '同一条邀请只接入一次');
  await until(async () => (await secretsOf(c)).outgoingRequests[sent.requestId].status === 'settled', 'C 那条申请落盘结案');
  assert.ok(!('recipientPrivateKey' in (await secretsOf(c)).outgoingRequests[sent.requestId]));
});

test('邀请也过期后：按邀请期限结案、销毁私钥，可重新申请并接成', async t => {
  const { net, a, c, group, sent, inviteExpires } = await lateApproval(t);
  await net.clock.advance(25 * HOUR);
  assert.ok(net.clock.now() > inviteExpires);
  await advanceUntil(net, async () => (await secretsOf(c)).outgoingRequests[sent.requestId].status === 'expired', 'C 按邀请期限结案', 60_000);
  assert.ok(!('recipientPrivateKey' in (await secretsOf(c)).outgoingRequests[sent.requestId]), '私钥销毁');
  const again = await c.engine.requestFriend(group, a.root);
  assert.equal(again.status, 'requested');
  assert.notEqual(again.requestId, sent.requestId);
  await a.start();
  net.online(a);
  await advanceUntil(net, async () => (await pendingOf(a, group)).some(one => one.requestId === again.requestId), 'A 上线后收到新申请');
  await approve(a, group, again.requestId);
  await friends(a, c, group);
});

test('申请有效期受签发证书约束：只剩 1 小时的证书申请，1h+6m 后两端按过期结案，C 续证后可立即重发', async t => {
  const { net, a, c, group } = await trio(t, { certHours: { C: 1 } });
  const sent = await c.engine.requestFriend(group, a.root);
  assert.equal(sent.expires, c.cert.until, '有效期封顶到证书到期');
  await until(async () => (await pendingOf(a, group)).some(one => one.requestId === sent.requestId), 'A 收到申请');
  await net.clock.advance(HOUR + 6 * 60_000);
  await until(async () => (await secretsOf(c)).outgoingRequests[sent.requestId].status === 'expired'
    && (await secretsOf(a)).incomingRequests[sent.requestId].status === 'expired', '两端都按过期结案');
  assert.ok(!('recipientPrivateKey' in (await secretsOf(c)).outgoingRequests[sent.requestId]));
  assert.deepEqual(await pendingOf(a, group), []);
  await assert.rejects(a.engine.prepareFriendApproval(group, sent.requestId), error => error.code === 'invalid_state');
  await assert.rejects(c.engine.requestFriend(group, a.root), error => error.code === 'invalid_state', '证书失效时签不出申请');
  c.renew(48);
  const again = await c.engine.requestFriend(group, a.root);
  assert.equal(again.status, 'requested');
  assert.equal(again.expires, net.clock.now() + DAY - 30_000);
  await approve(a, group, again.requestId);
  await friends(a, c, group);
});

test('issuerMachine 核对 Coda 机器 ID：A 提交别台签发的封套被拒，C 收到 issuerMachine 不符的邀请不接入', async t => {
  const { a, b, c, group } = await trio(t);
  const pulled = await sync(b, a, { op: 'pull', group, limit: 100 });
  assert.equal(pulled.neighbors[a.root].body.machineId, a.machineId, '邻居快照带本机 Coda 机器 ID');
  const real = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  const { envelope, plaintext } = a.sealInvite(await a.engine.prepareFriendApproval(group, real.requestId));
  const wrong = sealFriendInviteEnvelope(plaintext, { ...envelope.header, issuerMachine: b.machineId });
  await assert.rejects(a.engine.submitFriendInvite(group, real.requestId, wrong), error => error.code === 'invalid_input');
  assert.equal(invitesSigned(a), 0, '没签 friend-invite');
  assert.equal((await secretsOf(a)).incomingRequests[real.requestId].status, 'pending');

  // A 绕过引擎直接签一条 issuerMachine 不符的邀请（口令是真的）：C 不接入。
  await forge(a, b, group, { type: 'friend-invite', to: c.root, requestId: real.requestId, expires: wrong.header.expires, envelope: wrong }, 301);
  await until(async () => (await c.engine.getGroup(group)).size >= (await a.engine.getGroup(group)).size, 'C 补齐这条邀请');
  await settle(c);
  assert.deepEqual(c.calls, [], '不触发 accept');
  assert.equal(await statusOf(c, group, a), 'outgoing');
  assert.equal(typeof (await secretsOf(c)).outgoingRequests[real.requestId].recipientPrivateKey, 'string');
});

test('邀请已发布、记 invited 时落盘失败：同一引擎上再审批被拒并补记 invited，再提交幂等，日志只有一条 friend-invite', async t => {
  const { a, b, c, group } = await trio(t);
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  const { envelope } = a.sealInvite(await a.engine.prepareFriendApproval(group, requestId));
  const fault = failSecretWrite(t, a);
  await assert.rejects(a.engine.submitFriendInvite(group, requestId, envelope), error => error.code === 'EIO');
  assert.ok(fault.failed);
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'pending', '这次没记上');
  assert.equal(invitesSigned(a), 1);
  await assert.rejects(a.engine.prepareFriendApproval(group, requestId), error => error.code === 'invalid_state', '不重复审批');
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'invited', '对照群日志补记');
  const again = await a.engine.submitFriendInvite(group, requestId, envelope);
  const invites = (await sync(b, a, { op: 'pull', group, limit: 100 })).events.filter(record => record.body.type === 'friend-invite');
  assert.equal(invites.length, 1, '只有一条 friend-invite');
  assert.deepEqual(again, { requestId, status: 'invited', hash: eventHash(invites[0]) }, '幂等给首次发布的结果');
  assert.equal(invitesSigned(a), 1, '没有再签');
  await friends(a, c, group);
});

test('收下申请时私密状态写盘临时失败：静默群里隔 SWEEP_RETRY 自动重试，申请出现在审批列表', async t => {
  const { net, a, c, group } = await trio(t);
  const fault = failSecretWrite(t, a);
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await until(() => fault.failed, 'A 收下申请时写盘失败');
  assert.deepEqual(await pendingOf(a, group), []);
  await advanceUntil(net, async () => (await pendingOf(a, group)).some(one => one.requestId === requestId), '自动重试后出现在审批列表', 5000);
  await approve(a, group, requestId);
  await friends(a, c, group);
});

test('已有直连好友的证书暂时过期（bound: false）：摘要仍是 friend，申请给 already_friend', async t => {
  const { a, b, group } = await trio(t);
  b.bindings.set('A', { bound: false });
  await settle(b);
  assert.equal(b.accord().status.friends.find(one => one.author === a.root).bound, false);
  assert.equal(await statusOf(b, group, a), 'friend');
  assert.deepEqual(await b.engine.requestFriend(group, a.root), { status: 'already_friend' });
  assert.equal(b.signs.filter(one => one.kind === REQUEST_KIND).length, 0, '没签申请');
});

test('同一对成员跨两个共享群：C 在 X 申请后 Y 的摘要显示 outgoing，在 Y 再申请复用同一 requestId，只建一次链', async t => {
  const { a, b, c, group: x } = await trio(t);
  const { group: y } = await a.engine.createGroup({ title: '另一个群' });
  await invite(a, b, y);
  await invite(b, c, y);
  await until(async () => await statusOf(c, y, a) === 'none' && await statusOf(a, y, c) === 'none', 'A、C 在 Y 里互相拿到收件公钥');
  const sent = await c.engine.requestFriend(x, a.root);
  assert.equal(await statusOf(c, y, a), 'outgoing');
  assert.deepEqual(await c.engine.requestFriend(y, a.root), { status: 'outgoing', requestId: sent.requestId, expires: sent.expires }, '复用 X 里的申请');
  assert.deepEqual(Object.keys((await secretsOf(c)).outgoingRequests), [sent.requestId], '没有第二份申请');
  await until(async () => (await pendingOf(a, x)).length === 1, 'A 在 X 收到申请');
  const projected = (await a.engine.getFriendAddSummary(y)).members.find(one => one.author === c.root);
  assert.deepEqual([projected.status, projected.requestId, projected.group], ['incoming', sent.requestId, x], 'Y 里投影 X 的申请并指明所在的群');
  assert.deepEqual(await pendingOf(a, y), [], 'Y 的待审列表不重复列出');
  await approve(a, x, sent.requestId);
  await friends(a, c, x);
  assert.equal(await statusOf(c, y, a), 'friend');
  assert.deepEqual([c.accepts.length, c.handshakes.length], [1, 1], '只建一次链');
  const requests = async group => (await sync(b, a, { op: 'pull', group, limit: 100 })).events.filter(record => record.body.type === 'friend-request').length;
  assert.deepEqual([await requests(x), await requests(y)], [1, 0]);
});

test('多端旧「忽略」不覆盖已同意：invited、settled 后再忽略不改状态，给实际状态', async t => {
  const { net, a, c, group } = await trio(t);
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  net.offline(c);
  await approve(a, group, requestId);
  assert.deepEqual(await a.engine.dismissFriendRequest(group, requestId), { requestId, status: 'invited', dismissed: false });
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'invited');
  net.online(c);
  await advanceUntil(net, async () => (await secretsOf(a)).incomingRequests[requestId].status === 'settled', 'C 上线后接成、A 结案');
  assert.deepEqual(await a.engine.dismissFriendRequest(group, requestId), { requestId, status: 'settled', dismissed: false });
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'settled');
  assert.equal(await statusOf(a, group, c), 'friend');
});

// 以 `node` 的个人身份直接签一条群内容事件（绕过引擎的核对），推给好友 `via`。
async function forge(node, via, group, fields, seq) {
  const { events } = await sync(node, via, { op: 'pull', group, limit: 100 });
  const join = events.findLast(record => record.author === node.root && ['create', 'join'].includes(record.body.type));
  const body = { v: 1, group, seq, termHash: eventHash(join), sentAt: Date.now(), ...fields };
  const { record } = await node.coda.call(REF, 'sign', { kind: GROUP_EVENT_KIND, id: `${group}/e/${join.body.seq}/${seq}`, body, expectAuthor: node.root });
  const { results } = await sync(node, via, { op: 'push', group, events: [record] });
  assert.deepEqual(results, ['accepted'], '外层事件本身合规');
  return record;
}
const signInner = async (node, id, body) => (await node.coda.call(REF, 'sign', { kind: REQUEST_KIND, id, body, expectAuthor: node.root })).record;

test('同一个人两台机器：X 里的 M1 与 Y 里的 M2 互不仲裁；换机重入后不显示旧机器的申请状态', async t => {
  const net = groupNetwork(t);
  const a = await net.node('A'), b = await net.node('B'), m1 = await net.node('M1'), m2 = await net.node('M2', { sameRoot: m1 });
  net.befriend(a, b);
  net.befriend(b, m1);
  net.befriend(b, m2);
  const { group: x } = await a.engine.createGroup({ title: 'X' });
  await invite(a, b, x);
  await invite(b, m1, x);
  const { group: y } = await a.engine.createGroup({ title: 'Y' });
  await invite(a, b, y);
  await invite(b, m2, y);
  await until(async () => await statusOf(a, x, m1) === 'none' && await statusOf(m2, y, a) === 'none', 'A 与 M1、M2 互相拿到收件公钥');
  // A 在 X 申请加 M1，同一个人在 Y 用 M2 申请加 A：两条针对的机器不同，不互相让出。
  const toM1 = await a.engine.requestFriend(x, m1.root);
  const fromM2 = await m2.engine.requestFriend(y, a.root);
  assert.deepEqual([toM1.status, fromM2.status], ['requested', 'requested']);
  await until(async () => (await pendingOf(a, y)).some(one => one.requestId === fromM2.requestId), 'A 在 Y 收到 M2 的申请');
  await settle(a);
  const secrets = await secretsOf(a);
  assert.equal(secrets.outgoingRequests[toM1.requestId].status, 'pending', '发给 M1 的申请没被让出');
  assert.equal(secrets.incomingRequests[fromM2.requestId].status, 'pending', 'M2 的申请没被让出');
  assert.deepEqual([await statusOf(a, x, m1), await statusOf(a, y, m2)], ['outgoing', 'incoming']);
  assert.deepEqual(await a.engine.requestFriend(x, m1.root), { status: 'outgoing', requestId: toM1.requestId, expires: toM1.expires }, '不把 M2 的申请当成 M1 的');

  // 换机重入：Y 里还留着这个人旧机器 M1 时的一条在途申请（写进 A 的私密状态），现在他在 Y 是 M2：摘要不显示旧机器那条。
  await a.stop();
  net.clock.pass(1000);
  const stale = randomUUID(), pair = generateX25519KeyPair();
  await createGroupStore(a.dir, a.root, { now: net.clock.now }).saveOutgoingRequest({ requestId: stale, group: y, targetAuthor: m1.root, targetMachineKey: m1.machine, recipientPublicKey: pair.publicKey,
    recipientPrivateKey: pair.privateKey, linkId: linkIdOf(m1.root), expires: net.clock.now() + DAY - 60_000, status: 'connecting' });
  await a.start();
  const shown = (await a.engine.getFriendAddSummary(y)).members.find(one => one.author === m2.root);
  assert.deepEqual([shown.status, shown.requestId], ['incoming', fromM2.requestId], '不显示旧机器的 connecting');
});

test('申请的代签证书刚过期 2 分钟内才送达：按 300 秒容差仍收下待审', async t => {
  const { net, a, b, c, group } = await trio(t, { certHours: { C: 1 } });
  const inboxA = (await secretsOf(a)).inboxKey.publicKey, requestId = randomUUID(), { publicKey } = generateX25519KeyPair();
  // 别的客户端签的申请：有效期长过签它的证书。
  const expires = net.clock.now() + 2 * HOUR;
  net.offline(a);
  await a.stop();
  const { events } = await sync(c, b, { op: 'pull', group, limit: 100 });
  const termC = eventHash(events.findLast(record => record.author === c.root && record.body.type === 'join'));
  const inner = await signInner(c, requestId, { v: 1, issuerAuthor: a.root, issuerMachineKey: a.machine, recipientPublicKey: publicKey, expires });
  const sealedRequest = sealFriendRequest(inner, { group, termHash: termC, requester: c.root, target: a.root, requestId, inboxPublicKey: inboxA });
  await forge(c, b, group, { type: 'friend-request', to: a.root, toMachineKey: a.machine, requestId, expires, sealedRequest }, 101);
  await net.clock.advance(HOUR + 60_000);
  assert.ok(net.clock.now() > c.cert.until, 'C 的证书已过期');
  net.online(a);
  await a.start();
  await advanceUntil(net, async () => (await pendingOf(a, group)).some(one => one.requestId === requestId), 'A 上线后收下这条申请', 500);
  assert.ok(net.clock.now() <= c.cert.until + 2 * 60_000, '送达时证书过期不到 2 分钟');
  assert.equal((await a.engine.prepareFriendApproval(group, requestId)).requestId, requestId, '仍可审批');
});

test('邀请已发布、记 invited 时落盘失败，之后本机证书过期：再提交不要求证书、幂等给首次结果', async t => {
  const { net, a, b, c, group } = await trio(t, { certHours: { A: 1 } });
  const { requestId } = await c.engine.requestFriend(group, a.root);
  await until(async () => (await pendingOf(a, group)).length === 1, 'A 收到申请');
  const { envelope } = a.sealInvite(await a.engine.prepareFriendApproval(group, requestId));
  // C 断网：不让它抢在断言前互认完，把这条推进到 settled。
  net.offline(c);
  failSecretWrite(t, a);
  await assert.rejects(a.engine.submitFriendInvite(group, requestId, envelope), error => error.code === 'EIO');
  await net.clock.advance(HOUR + 60_000);
  assert.equal(a.accord().status.certificate.active, false, 'A 的证书已过期');
  const again = await a.engine.submitFriendInvite(group, requestId, envelope);
  const invites = (await sync(b, a, { op: 'pull', group, limit: 100 })).events.filter(record => record.body.type === 'friend-invite');
  assert.equal(invites.length, 1);
  assert.deepEqual(again, { requestId, status: 'invited', hash: eventHash(invites[0]) });
  assert.equal(invitesSigned(a), 1, '没有再签');
  assert.equal((await secretsOf(a)).incomingRequests[requestId].status, 'invited');
});

test('安全反例：篡改的申请与伪造的邀请、拉黑与退群成员都被拒且零副作用；stop() 后删目录不报 ENOTEMPTY', async t => {
  const { net, a, b, c, group } = await trio(t);
  const inboxA = (await secretsOf(a)).inboxKey.publicKey, expires = net.clock.now() + DAY - 60_000;
  const { events } = await sync(c, b, { op: 'pull', group, limit: 100 });
  const termC = eventHash(events.findLast(record => record.author === c.root && record.body.type === 'join'));
  // C 的外层事件里封一条有毛病的内层原件。
  const tampered = async (seq, change = {}) => {
    const requestId = randomUUID(), { publicKey } = generateX25519KeyPair();
    const innerBody = { v: 1, issuerAuthor: a.root, issuerMachineKey: a.machine, recipientPublicKey: publicKey, expires, ...change.body };
    const inner = await signInner(change.signer ?? c, change.innerId ?? requestId, innerBody);
    const sealedRequest = sealFriendRequest(inner, { group, termHash: termC, requester: c.root, target: a.root, requestId, inboxPublicKey: inboxA });
    const outer = { type: 'friend-request', to: a.root, toMachineKey: change.toMachineKey ?? a.machine, requestId, expires: change.expires ?? expires, sealedRequest };
    return forge(c, b, group, outer, seq);
  };
  await tampered(101, { signer: b });                               // 内层作者不是外层作者
  await tampered(102, { innerId: randomUUID() });                   // 内层 requestId 不符
  await tampered(103, { toMachineKey: b.machine });                 // 不是发给 A 这台机器
  await tampered(104, { body: { issuerAuthor: b.root } });          // 内层签发人不是 A
  await tampered(105, { body: { issuerMachineKey: b.machine } });   // 内层签发机器不是 A 的
  await tampered(106, { expires: expires - 1 });                    // 内外 expires 不一致
  await until(async () => (await a.engine.getGroup(group)).size >= (await b.engine.getGroup(group)).size, 'A 补齐这些事件');
  await settle(a);
  assert.deepEqual(await pendingOf(a, group), []);
  assert.deepEqual((await secretsOf(a)).incomingRequests, {});

  // C 的真申请在途；伪造的邀请：B 冒充签发人、A 签但封给别的公钥。都不触发接入。
  const real = await c.engine.requestFriend(group, a.root);
  const pending = (await secretsOf(c)).outgoingRequests[real.requestId];
  const plaintext = { control: 'https://control.test', authKey: 'tskey-forged', scope: SCOPE, peerNode: 'peer-x', bindingToken: 'bt-forged' };
  const envelopeFor = (issuer, recipientPublicKey) => sealFriendInviteEnvelope(plaintext, { requestId: real.requestId, expectedAuthor: c.root, issuerAuthor: issuer.root,
    issuerMachine: 'node-x', scope: SCOPE, expires, recipientPublicKey });
  await forge(b, c, group, { type: 'friend-invite', to: c.root, requestId: real.requestId, expires, envelope: envelopeFor(b, pending.recipientPublicKey) }, 201);
  await forge(a, b, group, { type: 'friend-invite', to: c.root, requestId: real.requestId, expires, envelope: envelopeFor(a, generateX25519KeyPair().publicKey) }, 202);
  await until(async () => (await c.engine.getGroup(group)).size >= (await a.engine.getGroup(group)).size, 'C 补齐伪造的邀请');
  await settle(c);
  assert.deepEqual(c.calls, [], '伪造的邀请不触发 accept');
  assert.equal(await statusOf(c, group, a), 'outgoing');
  assert.equal(typeof (await secretsOf(c)).outgoingRequests[real.requestId].recipientPrivateKey, 'string');

  // A 提交与申请不符的封套：拒收，不签 friend-invite。
  // 同步流退避和申请扫尾都排在手动时钟上；只按真实时间等，到点的重连与补扫都不会跑。
  await advanceUntil(net, async () => (await pendingOf(a, group)).length === 1, 'A 收到真申请');
  const prepared = await a.engine.prepareFriendApproval(group, real.requestId);
  const good = a.sealInvite(prepared).envelope;
  const signedBefore = a.signs.length;
  const wrong = sealFriendInviteEnvelope(plaintext, { ...good.header, recipientPublicKey: generateX25519KeyPair().publicKey });
  for (const envelope of [wrong, { ...good, header: { ...good.header, requestId: randomUUID() } }, { ...good, header: { ...good.header, expectedAuthor: b.root } }, { header: good.header }]) {
    await assert.rejects(a.engine.submitFriendInvite(group, real.requestId, envelope), error => error.code === 'invalid_input');
  }
  assert.equal(a.signs.length, signedBefore, '一条都没签');
  assert.equal((await secretsOf(a)).incomingRequests[real.requestId].status, 'pending');

  // A 拉黑 C：不能再审批这条申请，也不能申请加 C；忽略后取消拉黑也不再浮现。
  await a.engine.blockAuthor(c.root);
  await assert.rejects(a.engine.prepareFriendApproval(group, real.requestId), error => error.code === 'invalid_state');
  await assert.rejects(a.engine.requestFriend(group, c.root), error => error.code === 'invalid_input');
  await a.engine.dismissFriendRequest(group, real.requestId);
  await a.engine.unblockAuthor(c.root);
  assert.deepEqual(await pendingOf(a, group), [], '忽略过的不再浮现');

  // C 退群：不能再向它申请。
  await c.engine.leaveGroup(group);
  await until(async () => !(await a.engine.getGroup(group)).members.some(one => one.author === c.root), 'A 看到 C 退群');
  await assert.rejects(a.engine.requestFriend(group, c.root), error => error.code === 'invalid_state');
  assert.equal(a.calls.length + c.calls.length, 0);

  // 停机屏障：停下后立即删目录，不留在写的文件。
  for (const node of [a, b, c]) {
    await node.stop();
    await rm(node.dir, { recursive: true });
  }
});
