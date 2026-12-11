// 会话共享的薄适配层（view/session-adapter.mjs）：多机聚合列举、接收通道认人、按指定持有机预填与签发（不取第一台）、打开链接定位、截断标记保留。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spaceFriends } from '../../../plugins/friends/lib/view-members.mjs';
import { projectResources } from '../../../plugins/friends/view/resource-model.mjs';
import * as sessions from '../../../plugins/friends/view/session-adapter.mjs';

const KEY = c => `ed25519:${c.repeat(64)}`;
const ME = KEY('e'), PAL = KEY('1'), PAL_A = KEY('3'), PAL_B = KEY('4'), STRANGER = KEY('9');
const THREAD = 'coda/thread@1';
const channel = (node, author, machine, more = {}) => ({ node, scope: 'tailnet/x', author, machine, bound: true, certified: true, updatedAt: 1, ...more });
const member = (id, friends, more = {}) => ({ id, name: id.toUpperCase(), offline: false, entry: { spec: { author: ME } }, author: ME, friends, loaded: true, ...more });

function fixture({ replies = {}, offline = {} } = {}) {
  const members = [member('mac-a', [channel('a1', PAL, PAL_A)], { offline: offline.a === true }), member('mac-b', [channel('b1', PAL, PAL_B)])];
  const asked = [];
  const ask = async (m, type, input) => {
    asked.push([m.id, type, input]);
    const reply = replies[`${m.id} ${type}`];
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(input) : reply;
  };
  return { members, friends: spaceFriends(members), ask, asked };
}

const target = { kind: THREAD, id: 't-b', operation: 'read', title: 'B 上的会话' };

test('list asks every machine, skips the offline ones, keeps truncated, and feeds resource-model directly: a received share is found through the receiving machine\'s channel', async () => {
  const f = fixture({ offline: { a: true }, replies: {
    'mac-b sessions.list': { granted: [{ id: 's-1', to: PAL, target, state: 'active' }], received: [{ id: 's-2', from: PAL_B, target, channel: { node: 'b1', peerNode: null } }], truncated: true } } });
  const reads = await sessions.list(f.members, f.ask);
  assert.deepEqual(f.asked.map(([id, type]) => [id, type]), [['mac-b', 'sessions.list']], 'the offline machine is not asked');
  assert.equal(reads['mac-a'].sessions.error.code, 'peer_offline');
  assert.equal(reads['mac-b'].sessions.truncated, true);
  const model = projectResources({ members: f.members, friends: f.friends, reads });
  const pal = model.friends.find(one => one.key === `person:${PAL}`);
  assert.deepEqual(pal.out.session.map(r => [r.grantId, r.revokeTargetMachine]), [['s-1', 'mac-b']]);
  assert.deepEqual(pal.in.session.map(r => [r.grantId, r.gatewayMachine, r.identityKind]), [['s-2', 'mac-b', 'person']]);
  assert.equal(model.truncated, true);
  assert.deepEqual(model.problems.map(p => [p.memberId, p.code]), [['mac-a', 'peer_offline']]);
});

test('targets come from every machine, each tagged with its holder; a machine that fails is reported, not dropped silently', async () => {
  const f = fixture({ replies: { 'mac-a sessions.targets': new Error('没回'), 'mac-b sessions.targets': [{ kind: THREAD, id: 't-b', title: 'B 上的会话' }] } });
  const { targets, problems } = await sessions.targets(f.members, f.ask);
  assert.deepEqual(targets, [{ kind: THREAD, id: 't-b', title: 'B 上的会话', memberId: 'mac-b' }]);
  assert.deepEqual(problems, [{ memberId: 'mac-a', message: '没回' }]);
});

test('prefill locates the session on the machine it names, not the first member; grant goes to that holder with the friend\'s author bound there and the requestId', async () => {
  const f = fixture({ replies: { 'mac-b sessions.grant': input => ({ id: 's-9', state: 'active', to: input.friend, target }) } });
  const located = sessions.locate(f.members, { kind: THREAD, id: 't-b', title: 'B 上的会话', owner: 'MAC-B' });
  assert.equal(located.member.id, 'mac-b');
  assert.deepEqual(located.target, { kind: THREAD, id: 't-b', title: 'B 上的会话' });
  assert.equal(sessions.locate(f.members, { kind: THREAD, id: 't-x' }).member, null, 'several members and no holder named: nobody is guessed');
  assert.equal(sessions.locate([f.members[1]], { kind: THREAD, id: 't-x' }).member.id, 'mac-b', 'a single member is the holder');
  const pal = f.friends.find(one => one.key === `person:${PAL}`);
  const made = await sessions.grant({ member: 'mac-b', members: f.members, friend: pal, target: located.target, requestId: 'req-1' }, f.ask);
  assert.deepEqual(f.asked, [['mac-b', 'sessions.grant', { friend: PAL, target: { kind: THREAD, id: 't-b' }, requestId: 'req-1' }]]);
  assert.equal(made.id, 's-9');
  await assert.rejects(sessions.grant({ member: f.members[1], friend: STRANGER, target: located.target }, f.ask), { code: 'invalid_input' });
  await assert.rejects(sessions.grant({ member: 'nowhere', members: f.members, friend: PAL, target: located.target }, f.ask), { code: 'not_found' });
  assert.equal(f.asked.length, 1, 'nothing sent for a refusal');
});

test('revoke and lookup go to the machine that wrote the share', async () => {
  const f = fixture({ replies: { 'mac-b sessions.revoke': { id: 's-1', state: 'revoked' }, 'mac-b sessions.lookup': { status: 'not-found' } } });
  assert.equal((await sessions.revoke({ member: 'mac-b', members: f.members, id: 's-1', requestId: 'req-2' }, f.ask)).state, 'revoked');
  assert.deepEqual(await sessions.lookup({ member: f.members[1], requestId: 'req-2' }, f.ask), { status: 'not-found' });
  assert.deepEqual(f.asked.map(([id, type, input]) => [id, type, input]), [['mac-b', 'sessions.revoke', { id: 's-1', requestId: 'req-2' }], ['mac-b', 'sessions.lookup', { requestId: 'req-2' }]]);
});

test('open builds the shared-session locator with the issuer and opens it on the receiving machine, from a resource row or a raw received entry', async () => {
  const f = fixture({ replies: { 'mac-b sessions.list': { granted: [], received: [{ id: 's-2', from: PAL_B, target, channel: { node: 'b1' } }], truncated: false } } });
  const model = projectResources({ members: f.members, friends: f.friends, reads: await sessions.list(f.members, f.ask) });
  const [row] = model.friends.find(one => one.key === `person:${PAL}`).in.session;
  const opened = [];
  sessions.open(row, (url, memberId) => opened.push([url, memberId]));
  sessions.open({ id: 's-2', from: PAL_B, memberId: 'mac-b' }, (url, memberId) => opened.push([url, memberId]));
  const url = `coda://shared-sessions/s-2?author=${encodeURIComponent(PAL_B)}`;
  assert.deepEqual(opened, [[url, 'mac-b'], [url, 'mac-b']]);
});
