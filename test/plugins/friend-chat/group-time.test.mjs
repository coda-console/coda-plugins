// 群事件的签名时间（太早的扣下、到点入账，迟到的照收并打标，回复排在所回的后面）与旧版插件的识别，在多端测试宿主里整段跑。
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { eventHash, eventId, signerOf } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { groupNetwork, invite, until } from './group-network-host.mjs';

const MINUTE = 60_000;
const names = async (node, group) => (await node.engine.getGroup(group)).members.map(one => one.author).sort();
const keyOf = (node, group) => `${node.root}:${group}`;
/** `node` 以自己的钥匙签一条签名时间为 `version` 的群消息（绕过引擎的取时）。 */
async function forge(node, group, text, version) {
  const body = { v: 2, group, type: 'text', termHash: node.termHash, text }, event = { author: node.root, kind: 'friend-chat/group-event', version, body };
  return (await node.coda.call({ kind: 'coda/accord@1', id: 'local' }, 'sign', { kind: event.kind, id: eventId(event), body, version, expectAuthor: node.root })).record;
}
const push = (from, to, group, events) => from.open({ suffix: `/${[`link:${to.name}`, 'coda-tailnet/test', 'friend-chat/group-sync@1', to.syncRecordId].map(encodeURIComponent).join('/')}/streams/sync`,
  body: JSON.stringify({ op: 'push', group, events }) }).then(async response => (await response.json()).results);
async function pair(t) {
  const net = groupNetwork(t), a = await net.node('A', { sessions: true }), b = await net.node('B', { sessions: true });
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '群' });
  await invite(a, b, group);
  await b.engine.sendText(group, '先说一句');
  await until(async () => (await a.texts(group)).length === 1, 'A 收到');
  b.termHash = b.signs.findLast(one => one.body.type === 'text').body.termHash;
  return { net, a, b, group };
}

test('太早的（超前 5 分钟以上）先扣下：不显示、不转发也不拒收，重启还在，到点入账', async t => {
  const { net, a, b, group } = await pair(t), at = net.clock.now();
  const [near, far] = [await forge(b, group, '快 4 分钟', at + 4 * MINUTE), await forge(b, group, '快 30 分钟', at + 30 * MINUTE)];
  assert.deepEqual(await push(b, a, group, [far, near]), ['held', 'accepted']);
  assert.deepEqual(await a.texts(group), ['先说一句', '快 4 分钟']);
  await a.stop();
  await a.start();
  assert.deepEqual(await a.texts(group), ['先说一句', '快 4 分钟']);
  await net.clock.advance(24 * MINUTE);
  assert.equal((await a.texts(group)).length, 2, '还没到');
  await net.clock.advance(MINUTE);
  await until(async () => (await a.texts(group)).at(-1) === '快 30 分钟', '到点入账');
});

test('普通消息到点入账后不重投已被 400 拒收的邀请', async t => {
  const { net, a, b, group } = await pair(t), c = await net.node('C');
  net.befriend(a, c);
  c.gate = sent => (sent.stream === 'invite' ? Response.json({ error: '邀请不合法' }, { status: 400 }) : undefined);
  const { admitHash } = await a.engine.inviteFriend(group, a.friend(c));
  const invites = () => net.log.filter(one => one.stream === 'invite' && one.body?.admitHash === admitHash);
  await until(() => invites()[0]?.status === 400, 'C 拒收邀请');

  const text = '超前六分钟的消息', record = await forge(b, group, text, net.clock.now() + 6 * MINUTE);
  assert.deepEqual(await push(b, a, group, [record]), ['held']);
  assert.deepEqual(await a.texts(group), ['先说一句']);
  await net.clock.advance(MINUTE);
  await until(async () => (await a.texts(group)).includes(text), '普通消息到点入账');
  net.touch(a);
  await a.settled();
  assert.equal(invites().length, 1, '放出普通消息后仍只投过一次');
});

test('扣留消息到点写盘失败，60 秒后自动重试入账', async t => {
  const { net, a, b, group } = await pair(t);
  const record = await forge(b, group, '等磁盘恢复的消息', net.clock.now() + 6 * MINUTE);
  assert.deepEqual(await push(b, a, group, [record]), ['held']);
  const append = fsp.appendFile;
  let failed = false;
  const fault = t.mock.method(fsp, 'appendFile', (file, data, options) => {
    if (!failed && file.startsWith(`${a.dir}/`) && data.includes(record.id)) {
      failed = true;
      throw Object.assign(new Error('磁盘满'), { code: 'ENOSPC' });
    }
    return append(file, data, options);
  });
  syncBuiltinESMExports();
  try {
    await net.clock.advance(MINUTE);
    await until(() => failed, '到点追加日志失败一次');
    await until(() => [...net.clock.timers.values()].some(one => one.at === net.clock.now() + MINUTE), '排好 60 秒后重试');
    assert.deepEqual(await a.texts(group), ['先说一句']);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  await net.clock.advance(MINUTE - 1);
  assert.deepEqual(await a.texts(group), ['先说一句']);
  await net.clock.advance(1);
  await until(async () => (await a.texts(group)).includes('等磁盘恢复的消息'), '重试后消息入账');
});

test('太早的每人至多扣 20 条，先丢最超前的', async t => {
  const { net, a, b, group } = await pair(t), at = net.clock.now(), records = [];
  for (let i = 0; i < 25; i++) records.push(await forge(b, group, `第 ${i} 条`, at + 10 * MINUTE + i));
  assert.deepEqual(new Set(await push(b, a, group, records)), new Set(['held']));
  await net.clock.advance(6 * MINUTE);
  await until(async () => (await a.texts(group)).length === 21, '放出 20 条');
  assert.deepEqual((await a.texts(group)).slice(1), Array.from({ length: 20 }, (_, i) => `第 ${i} 条`));
});

test('回复排在它所回的后面：本机钟慢 3 分钟时，签名时间取已见最新的 + 1 毫秒', async t => {
  const { net, a, b, group } = await pair(t), at = net.clock.now(), ahead = await forge(b, group, '钟快的人说', at + 3 * MINUTE);
  await push(b, a, group, [ahead]);
  await a.engine.sendText(group, '回他');
  assert.equal(a.signs.at(-1).version, ahead.version + 1);
});

test('迟到的照收：标成迟到、照推进 head（算未读）；同一批补来的按签名时间排', async t => {
  const { net, a, b, group } = await pair(t), head = async () => (await a.sessions())[keyOf(a, group)].status.head, at = net.clock.now();
  await until(async () => await head() === '1', '第一条已发布');
  const early = [await forge(b, group, '丙', at + 3), await forge(b, group, '甲', at + 1), await forge(b, group, '乙', at + 2)];
  await net.clock.advance(60 * MINUTE);
  await a.engine.sendText(group, '一小时后');
  assert.deepEqual(await push(b, a, group, early), ['accepted', 'accepted', 'accepted']);
  const { messages } = await a.engine.readMessages(group);
  assert.deepEqual(messages.map(one => [one.text, one.late === true]), [['先说一句', false], ['一小时后', false], ['甲', true], ['乙', true], ['丙', true]]);
  await until(async () => await head() === '5', 'head 照推进');
  assert.deepEqual((await a.read(keyOf(a, group))).messages.filter(one => 'late' in one), [], '会话协议没有这个字段，不带出去');
});

test('签名时间早于入群或远早于现在的不拒收；晚于本人退群的不收', async t => {
  const { a, b, group } = await pair(t);
  const term = b.termHash;
  await b.engine.leaveGroup(group);
  await until(async () => (await names(a, group)).length === 1, 'A 看到退群');
  const left = b.signs.at(-1).version;
  b.termHash = term;
  assert.deepEqual([signerOf(await forge(b, group, 'x', left)), eventHash(await forge(b, group, 'x', left)).length], [b.machine, 64]);
  // 退群后本人推不进内容，由在籍的人补来的才看时间。
  const late = await forge(b, group, '退群后补的', left + 1);
  const answer = await push(b, a, group, [late]);
  assert.equal(answer, undefined, '非成员夹带正文整批 403');
});

test('对方的钟快 5 分钟以上：同意邀请时说明要校准时间，邀请留着，过后照常能同意', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '群' });
  const ahead = net.clock.now() + 10 * MINUTE;
  const body = { v: 2, group, type: 'admit', invitee: b.root }, event = { author: a.root, kind: 'friend-chat/group-event', version: ahead, body };
  const { record } = await a.coda.call({ kind: 'coda/accord@1', id: 'local' }, 'sign', { kind: event.kind, id: eventId(event), body, version: ahead, expectAuthor: a.root });
  const [first] = (await createGroupStore(a.dir, a.root).exportEvents(group, { limit: 10 })).events;
  const response = await a.open({ suffix: `/${['link:B', 'coda-tailnet/test', 'friend-chat/group-sync@1', b.syncRecordId].map(encodeURIComponent).join('/')}/streams/invite`,
    body: JSON.stringify({ group, events: [first, record], admitHash: eventHash(record) }) });
  assert.equal(response.status, 200);
  await assert.rejects(b.engine.acceptInvite(group), /校准时间/);
  assert.equal((await b.engine.listPendingInvites()).length, 1);
  await net.clock.advance(6 * MINUTE);
  await b.engine.acceptInvite(group);
  assert.equal((await b.engine.getGroup(group)).active, true);
});

test('对方是旧版插件：名片没有版本标记，邀请直接说明要升级，不签发；升级后照常', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B'), { group } = await a.engine.createGroup({ title: '群' });
  const card = net.cards.get('B'), { groups, ...old } = card.body;
  assert.equal(groups, 2);
  card.body = old;
  net.befriend(a, b);
  await a.settled();
  await until(() => a.engine.listInvitees()[0].outdated, '认出旧版');
  const before = a.signs.length;
  await assert.rejects(a.engine.inviteFriend(group, { author: b.root }), error => error.code === 'invalid_state' && /升级/.test(error.message));
  assert.equal(a.signs.length, before);
  card.body = { ...old, groups };
  net.touch(a);
  await a.settled();
  await invite(a, b, group);
});
