// 统一资源授权投影（view/resource-model.mjs）：三类资源双向归到全空间好友、Agent 与红包去重、裸机器旧授权的撤权目标、离线区分与写的恢复状态机。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spaceFriends } from '../../../plugins/friends/lib/view-members.mjs';
import { open as openSession } from '../../../plugins/friends/view/session-adapter.mjs';
import { REQUEST_WINDOW_MS, canAutoRetryWrite, lookupOperation, lookupRequestOf, nextRecoveryStep, projectResources, proxyScope, reconcilePendingRequest, startPendingRequest }
  from '../../../plugins/friends/view/resource-model.mjs';

const KEY = c => `ed25519:${c.repeat(64)}`;
const ME = KEY('e'), PAL = KEY('1'), OLD = KEY('2'), PAL_A = KEY('3'), PAL_B = KEY('4'), OLD_M = KEY('5');
const MACHINE = 'remote-exec/machine@1', THREAD = 'coda/thread@1';
const channel = (node, author, machine, more = {}) => ({ node, scope: 'tailnet/x', author, machine, bound: true, certified: true, updatedAt: 1, ...more });
const member = (id, friends, more = {}) => ({ id, name: id.toUpperCase(), offline: false, entry: { spec: { author: ME } }, author: ME, friends, loaded: true, ...more });

// 三台：A、B 上都有个人好友 PAL 的已认证通道；B 上另有一位只以机器出现的 OLD（未认证）。
function space({ offline = {} } = {}) {
  const members = [
    member('mac-a', [channel('a1', PAL, PAL_A)], { offline: offline.a === true }),
    member('mac-b', [channel('b1', PAL, PAL_B), channel('b2', OLD, OLD_M, { certified: false })], { offline: offline.b === true }),
    member('mac-c', [], { offline: offline.c === true }),
  ];
  return { members, friends: spaceFriends(members) };
}
const execGrant = (grant, more = {}) => ({ grant, friend: PAL, granteePerson: true, target: { kind: MACHINE, id: 'rx-a', name: 'box', owner: 'mac-a' }, createdAt: 1, status: 'available', ...more });
const rowsOf = (model, key) => model.friends.find(f => f.key === key);

test('remote exec both ways: a grant B made of a target A holds belongs to the person friend, is revoked by B, and keeps A as the holder; a proxy A received is an incoming exec row', () => {
  const { members, friends } = space();
  const model = projectResources({ members, friends, reads: {
    'mac-b': { grants: { grants: [execGrant('g-1', { restrict: { dirs: [{ path: '/srv', access: 'rw' }] } })] } },
    'mac-a': { proxies: [{ key: 'px', grant: 'p-1', holder: PAL_A, name: 'their box', status: 'available' }] } } });
  const pal = rowsOf(model, `person:${PAL}`);
  const [out] = pal.out.exec, [incoming] = pal.in.exec;
  assert.deepEqual([out.type, out.direction, out.grantId, out.identityKind, out.subjectKey, out.status], ['exec', 'out', 'g-1', 'person', PAL, 'active']);
  assert.deepEqual([out.resource.holder, out.gatewayMachine, out.revokeTargetMachine], ['mac-a', 'mac-b', 'mac-b']);
  assert.match(out.scopeSummary, /仅限目录：\/srv/);
  assert.match(out.originNote, /网关正本/);
  assert.deepEqual(out.actions, ['revoke', 'restrict']);
  assert.deepEqual([incoming.direction, incoming.grantId, incoming.gatewayMachine, incoming.revokeTargetMachine, incoming.status], ['in', 'p-1', 'mac-a', null, 'active']);
  for (const key of ['key', 'type', 'direction', 'grantId', 'resource', 'gatewayMachine', 'revokeTargetMachine', 'identityKind', 'subjectKey', 'scopeSummary', 'status', 'originNote', 'actions', 'raw'])
    assert.ok(Object.hasOwn(out, key), key);
});

test('a bare machine grant (granteePerson false or unproven null) keeps its single-machine home and is revoked only through its original gateway B, never the holder A, even for a person friend', () => {
  const { members, friends } = space();
  const model = projectResources({ members, friends, reads: { 'mac-b': { grants: { grants: [
    execGrant('legacy-false', { granteePerson: false }), execGrant('legacy-null', { granteePerson: null })] } } } });
  assert.equal(rowsOf(model, `person:${PAL}`).out.exec.length, 0, 'not merged into the person friend');
  const single = rowsOf(model, `mac-b:a:${PAL}`);
  assert.equal(single.friend, null, 'no space-friend entry of its own: it is kept apart');
  assert.deepEqual(single.out.exec.map(r => [r.grantId, r.identityKind, r.revokeTargetMachine, r.resource.holder]),
    [['legacy-false', 'machine', 'mac-b', 'mac-a'], ['legacy-null', 'machine', 'mac-b', 'mac-a']]);
  // B 离线时没法撤：网关不可达，不是持有机离线，也没有撤权动作。
  const down = space({ offline: { b: true } });
  const [row] = rowsOf(projectResources({ ...down, reads: { 'mac-b': { grants: { grants: [execGrant('legacy-false', { granteePerson: false })] } } } }), `mac-b:a:${PAL}`).out.exec;
  assert.deepEqual([row.status, row.revokeTargetMachine], ['gateway_unreachable', 'mac-b']);
});

test('holder offline and gateway unreachable are told apart', () => {
  const { members, friends } = space({ offline: { a: true } });
  const model = projectResources({ members, friends, reads: {
    'mac-b': { grants: { grants: [execGrant('g-1', { status: 'target_offline' }), execGrant('g-2', { status: 'target_unreachable' }), execGrant('g-3', { status: 'revoked', revokedAt: 5 })] },
      agents: { grants: [{ grant: 'ag-1', subject: { kind: 'rootAuthor', key: PAL }, agent: 'agent-a', holder: 'mac-a', status: 'available', createdAt: 1 }] } },
    'mac-a': { grants: new Error('离线') },
    'mac-c': { sessions: { error: Object.assign(new Error('没回'), { code: 'timeout' }) } } } });
  const pal = rowsOf(model, `person:${PAL}`);
  assert.deepEqual(pal.out.exec.map(r => r.status), ['holder_offline', 'target_unreachable', 'revoked']);
  assert.deepEqual(pal.out.agent.map(r => [r.status, r.revokeTargetMachine, r.gatewayMachine]), [['holder_offline', 'mac-a', 'mac-b']]);
  assert.deepEqual(model.problems.map(p => [p.memberId, p.source, p.code]), [['mac-a', 'grants', 'peer_offline'], ['mac-c', 'sessions', 'timeout']]);
});

test('remote exec: a target offline is 持有机离线, a target the gateway cannot read is its own target_unreachable, and a received grant this machine cannot sign for is sign_unavailable, never 网关不可达', () => {
  const { members, friends } = space();
  const model = projectResources({ members, friends, reads: {
    'mac-b': { grants: { grants: [execGrant('g-off', { status: 'target_offline' }), execGrant('g-unread', { status: 'target_unreachable' })] } },
    'mac-a': { proxies: [{ key: 'px-sign', grant: 'p-sign', holder: PAL_A, name: 'sign box', status: 'sign' }, { key: 'px-ch', grant: 'p-ch', holder: PAL_A, name: 'channel box', status: 'channel' }] } } });
  const pal = rowsOf(model, `person:${PAL}`);
  assert.deepEqual(pal.out.exec.map(r => [r.grantId, r.status]), [['g-off', 'holder_offline'], ['g-unread', 'target_unreachable']]);
  assert.deepEqual(pal.in.exec.map(r => [r.grantId, r.status]), [['p-sign', 'sign_unavailable'], ['p-ch', 'gateway_unreachable']]);
});

test('agent grants are deduplicated across members by { holder, grant }, the holder\'s own read wins, packet grants dedupe with them by grantId, and packets stay in their own issuance list', () => {
  const { members, friends } = space();
  const lent = { grant: 'ag-1', subject: { kind: 'rootAuthor', key: PAL }, agent: 'agent-a', label: 'Claude', holder: 'mac-a', status: 'available', createdAt: 1 };
  const packetRow = { grant: 'pk-1', subject: { kind: 'rootAuthor', key: PAL }, agent: 'agent-b', holder: 'mac-b', kind: 'packet', packet: { packetId: 'P', status: 'active' }, status: 'available', createdAt: 2 };
  const packet = { packetId: 'P', agentName: 'Claude', sourceId: 'agent-b', shares: 3, remainingShares: 1, status: 'active', expiresAt: 9,
    grants: [{ grantId: 'pk-1', granteeRoot: PAL, status: 'active' }, { grantId: 'pk-2', granteeRoot: PAL, status: 'expired' }] };
  const model = projectResources({ members, friends, reads: {
    'mac-b': { agents: { grants: [lent, packetRow], memberErrors: [{ holder: 'mac-c', code: 'peer_offline' }] }, packets: { packets: [packet] } },
    'mac-a': { agents: { grants: [lent] } },
    'mac-c': { agents: { grants: [{ ...lent, holder: 'mac-c' }] } } } });
  const rows = rowsOf(model, `person:${PAL}`).out.agent;
  assert.deepEqual(rows.map(r => [r.resource.holder, r.grantId, r.gatewayMachine, r.status]),
    [['mac-a', 'ag-1', 'mac-a', 'active'], ['mac-b', 'pk-1', 'mac-b', 'active'], ['mac-c', 'ag-1', 'mac-c', 'active'], ['mac-b', 'pk-2', 'mac-b', 'expired']]);
  assert.deepEqual(model.issuances.map(i => [i.packetId, i.memberId, i.claimed, i.remainingShares]), [['P', 'mac-b', 2, 1]]);
  assert.deepEqual(model.problems, [{ memberId: 'mac-b', source: 'agents', holder: 'mac-c', code: 'peer_offline', message: '' }]);
});

test('sessions: granted rows are issued and revoked by their own machine; received rows find the sender through the receiving machine\'s bound channel, a person only when that channel is certified, and truncation is kept', () => {
  const { members, friends } = space();
  const target = { kind: THREAD, id: 't-1', operation: 'read', title: '讨论' };
  const model = projectResources({ members, friends, reads: {
    'mac-a': { sessions: { granted: [{ id: 's-1', to: PAL, target, state: 'active' }], received: [{ id: 's-2', from: PAL_A, target, channel: { node: 'a1', peerNode: null } }], truncated: false } },
    'mac-b': { sessions: { granted: [], received: [{ id: 's-3', from: OLD_M, target, channel: { node: 'b2', peerNode: null } }], truncated: true } } } });
  const pal = rowsOf(model, `person:${PAL}`);
  assert.deepEqual(pal.out.session.map(r => [r.grantId, r.resource.holder, r.revokeTargetMachine, r.identityKind]), [['s-1', 'mac-a', 'mac-a', 'person']]);
  assert.match(pal.out.session[0].originNote, /单机签发/);
  assert.deepEqual(pal.in.session.map(r => [r.grantId, r.gatewayMachine, r.actions]), [['s-2', 'mac-a', ['open']]]);
  const old = rowsOf(model, `mac-b:a:${OLD}`);
  assert.deepEqual(old.in.session.map(r => [r.grantId, r.identityKind, r.gatewayMachine]), [['s-3', 'machine', 'mac-b']]);
  assert.equal(model.truncated, true);
});

test('borrowed agents are incoming rows found through the receiving channel; an unavailable one means the lender is offline', () => {
  const { members, friends } = space();
  const model = projectResources({ members, friends, reads: { 'mac-a': { borrowed: { targets: [
    { targetId: 'tg', grant: 'bg-1', friend: PAL, channel: 'a1', label: 'Claude', available: false },
    { targetId: 'tp', grant: 'bg-2', friend: PAL, channel: 'a1', grantKind: 'packet', available: true, packet: { status: 'expired' } }] } } } });
  assert.deepEqual(rowsOf(model, `person:${PAL}`).in.agent.map(r => [r.grantId, r.status, r.revokeTargetMachine]), [['bg-1', 'holder_offline', null], ['bg-2', 'expired', null]]);
});

test('recovery: inside the window only the same path and requestId may be rewritten automatically; past it only a lookup; found ends it, not-found is unconfirmed and stops, a transport error stays pending with the same id', () => {
  const start = 1_000_000;
  const pending = startPendingRequest({ requestId: 'r-1', operation: 'grants.grant', member: 'mac-b', input: { friend: PAL }, type: 'exec', friendKey: `person:${PAL}` }, start);
  assert.deepEqual([pending.state, pending.input.requestId], ['pending', 'r-1']);
  const attempt = { member: 'mac-b', operation: 'grants.grant', requestId: 'r-1' };
  assert.equal(canAutoRetryWrite(pending, attempt, start + 1), true);
  assert.equal(canAutoRetryWrite(pending, { ...attempt, requestId: 'r-2' }, start + 1), false, 'never a new requestId');
  assert.equal(canAutoRetryWrite(pending, { ...attempt, member: 'mac-a' }, start + 1), false, 'never another path');
  assert.equal(canAutoRetryWrite(pending, attempt, start + REQUEST_WINDOW_MS), false, 'not past the window');
  assert.deepEqual([nextRecoveryStep(pending, start + 1), nextRecoveryStep(pending, start + REQUEST_WINDOW_MS)], ['retry-write', 'lookup']);
  assert.equal(lookupOperation(pending.operation), 'grants.lookup');
  assert.deepEqual(['agents.revoke', 'sessions.grant', 'packets.issue'].map(lookupOperation), ['agents.lookup', 'sessions.lookup', 'packets.lookup']);

  const offline = reconcilePendingRequest(pending, { kind: 'lookup', error: Object.assign(new Error('离线'), { code: 'peer_offline' }) });
  assert.deepEqual([offline.state, offline.requestId], ['pending', 'r-1'], 'stays pending and keeps its requestId');
  const unknown = reconcilePendingRequest(offline, { kind: 'lookup', result: { status: 'not-found' } });
  assert.equal(unknown.state, 'unconfirmed');
  assert.equal(nextRecoveryStep(unknown, start + 1), 'none', 'no more automatic resend');
  assert.equal(canAutoRetryWrite(unknown, attempt, start + 1), false);
  const found = reconcilePendingRequest(pending, { kind: 'lookup', result: { status: 'found', operation: 'grants.grant', outcome: { grant: 'g-9' } } });
  assert.deepEqual([found.state, found.outcome], ['done', { grant: 'g-9' }]);
  assert.equal(reconcilePendingRequest(pending, { kind: 'write', error: Object.assign(new Error('拒'), { refused: true }) }).state, 'failed');
  assert.equal(reconcilePendingRequest(pending, { kind: 'write', error: new Error('超时') }).state, 'pending');

  // 还没落到终态的写在它的好友下占一行：pending 可查回，unconfirmed 什么也不做。
  const { members, friends } = space();
  const model = projectResources({ members, friends, requests: [pending, unknown, found] });
  assert.deepEqual(rowsOf(model, `person:${PAL}`).out.exec.map(r => [r.status, r.originNote, r.actions]), [['pending', '结果待确认', ['lookup']], ['unconfirmed', '结果无法确认', []]]);
});

test('recovery: a retry the writing end answers request_expired (effects none) is not a refusal — the first send may have landed: it stays pending with its requestId, stops rewriting even inside the window, and only looks up', () => {
  const start = 1_000_000;
  const pending = startPendingRequest({ requestId: 'r-1', operation: 'grants.grant', member: 'mac-b', input: { friend: PAL }, type: 'exec', friendKey: `person:${PAL}` }, start);
  const expired = reconcilePendingRequest(pending, { kind: 'write', error: Object.assign(new Error('请求号 r-1 已超出重试窗口'), { code: 'request_expired', effects: 'none', refused: true }) });
  assert.deepEqual([expired.state, expired.requestId, expired.expired], ['pending', 'r-1', true]);
  assert.equal(nextRecoveryStep(expired, start + 1), 'lookup', 'no more rewrites, even inside the window');
  const found = reconcilePendingRequest(expired, { kind: 'lookup', result: { status: 'found', operation: 'grants.grant', outcome: { grant: 'g-9' } } });
  assert.deepEqual([found.state, found.outcome], ['done', { grant: 'g-9' }]);
  assert.equal(reconcilePendingRequest(expired, { kind: 'lookup', result: { status: 'not-found' } }).state, 'unconfirmed');
  assert.equal(reconcilePendingRequest(expired, { kind: 'lookup', error: new Error('离线') }).state, 'pending');
});

test('a remote exec grant that lapsed because this machine\'s key or the friend\'s identity changed is not shown as active and cannot be re-scoped; an expired packet grant is expired, not revoked, even with a revokedAt', () => {
  const { members, friends } = space();
  const model = projectResources({ members, friends, reads: { 'mac-b': {
    grants: { grants: [execGrant('g-m', { status: 'machine_changed' }), execGrant('g-g', { status: 'grantee_changed' })] },
    agents: { grants: [{ grant: 'pk-x', subject: { kind: 'rootAuthor', key: PAL }, agent: 'agent-b', holder: 'mac-b', kind: 'packet', revokedAt: 7,
      packet: { packetId: 'P', status: 'expired' }, status: 'revoked', createdAt: 1 }] } } } });
  const pal = rowsOf(model, `person:${PAL}`);
  assert.deepEqual(pal.out.exec.map(r => [r.grantId, r.status, r.actions]), [['g-m', 'revoked', []], ['g-g', 'revoked', []]]);
  assert.deepEqual(pal.out.agent.map(r => [r.grantId, r.status]), [['pk-x', 'expired']]);
});

test('a borrowed agent hosted by a friend for another lender keeps the real lender as the holder and the friend channel as how it comes in, never the friend as the holder', () => {
  const { members, friends } = space();
  const LENDER = KEY('7');
  const model = projectResources({ members, friends, reads: { 'mac-a': { borrowed: { targets: [
    { targetId: 'tg', grant: 'bg-1', friend: PAL, channel: 'a1', lender: { machine: LENDER, name: '书房' }, gateway: { machine: PAL_A, channel: 'a1' }, available: true },
    { targetId: 'old', grant: 'bg-2', friend: PAL, channel: 'a1', available: true }] } } } });
  const [hosted, legacy] = rowsOf(model, `person:${PAL}`).in.agent;
  assert.deepEqual([hosted.resource.holder, hosted.resource.via, hosted.gatewayMachine, hosted.identityKind], [LENDER, PAL_A, 'mac-a', 'person']);
  assert.notEqual(hosted.resource.holder, PAL);
  assert.equal(legacy.resource.holder, null, 'an older directory without lender says nothing rather than naming the friend');
});

test('the same session, proxy and borrowed agent received on two machines are one row each with both receive routes; keys are unique and open picks a machine that is online', () => {
  const { members, friends } = space({ offline: { a: true } });
  const target = { kind: THREAD, id: 't-1', operation: 'read', title: '讨论' };
  const LENDER = KEY('7');
  const both = member => ({
    sessions: { granted: [], received: [{ id: 's-1', from: PAL_A, target, channel: { node: member === 'mac-a' ? 'a1' : 'b1' } }], truncated: false },
    proxies: [{ key: 'px', grant: 'p-1', holder: PAL_A, name: 'box', status: 'available' }],
    borrowed: { targets: [{ targetId: 'tg', grant: 'bg-1', friend: PAL, channel: member === 'mac-a' ? 'a1' : 'b1', lender: { machine: LENDER, name: '书房' }, available: true }] } });
  const model = projectResources({ members, friends, reads: { 'mac-a': both('mac-a'), 'mac-b': both('mac-b') } });
  const pal = rowsOf(model, `person:${PAL}`);
  for (const type of ['session', 'exec', 'agent']) {
    assert.equal(pal.in[type].length, 1, type);
    const [one] = pal.in[type];
    assert.deepEqual(one.gatewayMachines, ['mac-a', 'mac-b'], type);
    assert.deepEqual(one.receiveRoutes.map(r => [r.memberId, r.offline]), [['mac-a', true], ['mac-b', false]], type);
    assert.equal(one.gatewayMachine, 'mac-b', `${type}: the online machine`);
    assert.notEqual(one.status, 'gateway_unreachable', type);
  }
  assert.deepEqual(pal.in.session[0].actions, ['open']);
  const keys = model.friends.flatMap(f => ['out', 'in'].flatMap(d => ['session', 'agent', 'exec'].flatMap(t => f[d][t].map(r => r.key))));
  assert.equal(new Set(keys).size, keys.length, 'every key once');
  const opened = [];
  openSession(pal.in.session[0], (url, memberId) => opened.push(memberId));
  assert.deepEqual(opened, ['mac-b']);
});

test('an agent write through gateway B is locked to its holder A: retries never switch holder, the lookup asks B for A, and A unreachable keeps it pending', () => {
  const pending = startPendingRequest({ requestId: 'r-a', operation: 'agents.grant', member: 'mac-b', input: { agent: 'agent-a' }, type: 'agent', holderMachine: 'mac-a' }, 0);
  assert.deepEqual(pending.input, { agent: 'agent-a', requestId: 'r-a', holder: 'mac-a' });
  const attempt = { member: 'mac-b', operation: 'agents.grant', requestId: 'r-a', holderMachine: 'mac-a' };
  assert.equal(canAutoRetryWrite(pending, attempt, 1), true);
  assert.equal(canAutoRetryWrite(pending, { ...attempt, holderMachine: 'mac-c' }, 1), false, 'never re-routed to another holder');
  assert.deepEqual(lookupRequestOf(pending), { member: 'mac-b', operation: 'agents.lookup', input: { requestId: 'r-a', holder: 'mac-a' } });
  const unreachable = reconcilePendingRequest(pending, { kind: 'lookup', error: Object.assign(new Error('A 离线'), { code: 'peer_offline' }) });
  assert.deepEqual([unreachable.state, unreachable.holderMachine, unreachable.requestId], ['pending', 'mac-a', 'r-a']);
  assert.equal(reconcilePendingRequest(pending, { kind: 'lookup', result: { status: 'pending' } }).state, 'pending', 'an intent not yet in effect stays pending');
  const found = reconcilePendingRequest(unreachable, { kind: 'lookup', result: { status: 'found', operation: 'agents.grant', outcome: { grant: 'g', holder: 'mac-a' } } });
  assert.equal(found.state, 'done');
  const { members, friends } = space();
  const [row] = rowsOf(projectResources({ members, friends, requests: [{ ...pending, friendKey: `person:${PAL}` }] }), `person:${PAL}`).out.agent;
  assert.deepEqual([row.resource.holder, row.revokeTargetMachine, row.gatewayMachine], ['mac-a', 'mac-a', 'mac-b']);
});

test('startPendingRequest locks the holder from input.holder when no holderMachine is given, so retries and the lookup keep going to that holder', () => {
  const pending = startPendingRequest({ requestId: 'r-h', operation: 'agents.revoke', member: 'mac-b', input: { grant: 'g', holder: 'mac-a' }, type: 'agent' }, 0);
  assert.equal(pending.holderMachine, 'mac-a');
  assert.equal(canAutoRetryWrite(pending, { member: 'mac-b', operation: 'agents.revoke', requestId: 'r-h', holderMachine: 'mac-a' }, 1), true);
  assert.equal(canAutoRetryWrite(pending, { member: 'mac-b', operation: 'agents.revoke', requestId: 'r-h' }, 1), false);
  assert.deepEqual(lookupRequestOf(pending).input, { requestId: 'r-h', holder: 'mac-a' });
});

test('merged receive rows pick the most usable route whatever the order: active over pending over holder offline over gateway unreachable over revoked, with status, actions, gateway machine and note from it', () => {
  const { members, friends } = space();
  const proxy = status => [{ key: 'px', grant: 'p-1', holder: PAL_A, name: 'box', status }];
  for (const [a, b] of [['off', 'available'], ['available', 'off']]) {
    const model = projectResources({ members, friends, reads: { 'mac-a': { proxies: proxy(a) }, 'mac-b': { proxies: proxy(b) } } });
    const [row] = rowsOf(model, `person:${PAL}`).in.exec;
    const main = a === 'available' ? 'mac-a' : 'mac-b';
    assert.deepEqual([row.status, row.gatewayMachine, row.originNote, row.raw.status], ['active', main, `好友授给 ${main.toUpperCase()}`, 'available'], `${a} then ${b}`);
    assert.deepEqual(row.receiveRoutes.map(r => r.status).sort(), ['active', 'unavailable'], 'TA 那边没开远程执行是停用，不是持有机离线');
  }
  const ranked = projectResources({ members, friends, reads: { 'mac-a': { proxies: proxy('missing') }, 'mac-b': { proxies: proxy('channel') } } });
  assert.equal(rowsOf(ranked, `person:${PAL}`).in.exec[0].status, 'gateway_unreachable', 'unreachable still beats revoked');
});

test('a proxy received on two machines, one only read back from its record (scope unsynced) and one with the grant synced as the whole machine, shows the whole machine in the row and the details whatever the member order', () => {
  const proxy = more => ({ key: 'px', grant: 'p-1', holder: PAL_A, name: 'box', ...more });
  const reads = { 'mac-a': { proxies: [proxy({ status: 'channel', scope: 'unsynced' })] }, 'mac-b': { proxies: [proxy({ status: 'available' })] } };
  for (const order of [['mac-a', 'mac-b'], ['mac-b', 'mac-a']]) {
    const base = space(), members = order.map(id => base.members.find(m => m.id === id));
    const [row] = rowsOf(projectResources({ members, friends: spaceFriends(members), reads }), `person:${PAL}`).in.exec;
    assert.deepEqual([row.gatewayMachine, row.scopeSummary, proxyScope(row.raw)], ['mac-b', '整台机器', '整台机器'], order.join(','));
  }
});

test('stopped is not usable: remote exec whose target is off, gone or has no identity, and a received one TA turned off, are unavailable (keeping their revoke); used-up and audit-paused packet grants say so; an Agent grant waiting for its catalog keeps revoke and edit', () => {
  const { members, friends } = space();
  const packet = status => ({ grant: `pk-${status}`, subject: { kind: 'rootAuthor', key: PAL }, agent: 'agent-b', holder: 'mac-b', kind: 'packet', packet: { packetId: 'P', status }, status: 'available', createdAt: 2 });
  const model = projectResources({ members, friends, reads: {
    'mac-b': { grants: { grants: ['target_off', 'target_missing', 'no_identity'].map(status => execGrant(`g-${status}`, { status })) },
      agents: { grants: [{ grant: 'cp', subject: { kind: 'rootAuthor', key: PAL }, agent: 'agent-a', holder: 'mac-b', status: 'catalog_pending', catalogError: '发布失败', createdAt: 1 },
        packet('exhausted'), packet('paused_audit')] } },
    'mac-a': { proxies: [{ key: 'px', grant: 'p-1', holder: PAL_A, name: 'box', status: 'off' }] } } });
  const pal = rowsOf(model, `person:${PAL}`);
  assert.deepEqual(pal.out.exec.map(r => [r.grantId, r.status, r.actions]),
    [['g-target_off', 'unavailable', ['revoke', 'restrict']], ['g-target_missing', 'unavailable', ['revoke', 'restrict']], ['g-no_identity', 'unavailable', ['revoke', 'restrict']]]);
  assert.deepEqual(pal.in.exec.map(r => r.status), ['unavailable']);
  assert.deepEqual(pal.out.agent.map(r => [r.grantId, r.status, r.actions]), [['cp', 'catalog_pending', ['revoke', 'edit']], ['pk-exhausted', 'exhausted', []], ['pk-paused_audit', 'paused_audit', []]]);
});

test('a corrupt grants table is that machine\'s read problem with the file, not an empty list; a pending directories-only grant keeps the scope of its locked input', () => {
  const { members, friends } = space();
  const request = startPendingRequest({ requestId: 'r-d', operation: 'grants.grant', member: 'mac-b', type: 'exec', friendKey: `person:${PAL}`,
    input: { friend: PAL, target: { kind: MACHINE, id: 'rx-a' }, restrict: { dirs: [{ path: '/srv', access: 'rw' }] } } }, 0);
  const model = projectResources({ members, friends, reads: { 'mac-a': { grants: { corrupt: 'grants.json', grants: [] } } }, requests: [request] });
  assert.deepEqual(model.problems.map(p => [p.memberId, p.source, p.code, p.file]), [['mac-a', 'grants', 'corrupt', 'grants.json']]);
  assert.match(model.problems[0].message, /grants\.json 损坏/);
  const [pending] = rowsOf(model, `person:${PAL}`).out.exec;
  assert.deepEqual([pending.status, pending.scopeSummary], ['pending', '仅限目录：/srv']);
});

test('v2 session grants: read from holder A\'s grant book (A need not have the friends plugin), revoked only at A; a v1 row of the same key yields to it; without a seen notice it is never usable: missing while every gateway\'s list was read or the page knows it went unannounced, unknown otherwise; a cached read of an offline A is holder offline', () => {
  const { members, friends } = space();
  const holderA = { id: 'mac-h', name: 'H', offline: false, entry: null, author: null, friends: [], loaded: false };
  const grant = (grantId, more = {}) => ({ grantId, resource: { kind: THREAD, id: 't-h', holder: 'mac-h' }, subject: { kind: 'rootAuthor', key: PAL }, capability: 'session-read',
    state: 'active', createdAt: 1, updatedAt: 1, display: { resourceTitle: '持有机上的会话' }, ...more });
  const STRANGER_ROOT = KEY('8');
  const lists = { 'mac-a': { sessions: { granted: [], announced: [{ grantId: 'g-1', holder: 'mac-h', to: PAL, target: { kind: THREAD, id: 't-h', title: '通知里的标题' } }], received: [] } },
    'mac-b': { sessions: { granted: [], announced: [], received: [] } }, 'mac-c': { sessions: { granted: [], announced: [], received: [] } } };
  const all = [...members, holderA];
  const model = projectResources({ members: all, friends, reads: { ...lists,
    'mac-h': { resourceGrants: { grants: [grant('g-1'), grant('g-2'), grant('g-3', { subject: { kind: 'rootAuthor', key: STRANGER_ROOT } })] } } } });
  const pal = rowsOf(model, `person:${PAL}`);
  assert.deepEqual(pal.out.session.map(r => [r.grantId, r.status, r.revokeTargetMachine, r.gatewayMachine, r.resource.name]),
    [['g-1', 'active', 'mac-h', 'mac-a', '持有机上的会话'], ['g-2', 'catalog_pending', 'mac-h', 'mac-h', '持有机上的会话']]);
  assert.deepEqual(pal.out.session[1].actions, ['revoke', 'announce'], 'still revocable, and the notice can be sent again');
  assert.deepEqual(pal.out.session.map(r => r.raw.discovery), [undefined, 'missing']);
  const stranger = rowsOf(model, `person:${STRANGER_ROOT}`);
  assert.deepEqual([stranger.friend, stranger.out.session.map(r => [r.grantId, r.identityKind])], [null, [['g-3', 'person']]], 'a root not among the friends still gets its person row');
  // 有一台装了好友插件的读不到：看不到通知的照样不算可用，标「确认不了」（unknown）；这一页明确没发出去的（unannounced）仍是确实没发（missing），补发、撤销都在。
  const down = { ...lists, 'mac-c': { sessions: { error: Object.assign(new Error('没回'), { code: 'timeout' }) } }, 'mac-h': { resourceGrants: { grants: [grant('g-1'), grant('g-2'), grant('g-4')] } } };
  const unsure = projectResources({ members: all, friends, reads: down, unannounced: new Set(['mac-h\u0000g-4']) });
  assert.deepEqual(rowsOf(unsure, `person:${PAL}`).out.session.map(r => [r.grantId, r.status, r.raw.discovery, r.actions, r.revokeTargetMachine]),
    [['g-1', 'active', undefined, ['revoke'], 'mac-h'], ['g-2', 'catalog_pending', 'unknown', ['revoke', 'announce'], 'mac-h'], ['g-4', 'catalog_pending', 'missing', ['revoke', 'announce'], 'mac-h']]);
  assert.match(rowsOf(unsure, `person:${PAL}`).out.session[1].originNote, /发现通知是否已发出未确认/);
  // 持有机就是装了好友插件的 mac-a，v1 的旧列表里混着同号的一条：只留 v2。
  const same = projectResources({ members, friends, reads: { ...lists,
    'mac-a': { sessions: { ...lists['mac-a'].sessions, granted: [{ id: 'g-9', to: PAL, target: { kind: THREAD, id: 't-a', title: '旧' }, state: 'active' }] },
      resourceGrants: { grants: [{ ...grant('g-9'), resource: { kind: THREAD, id: 't-a', holder: 'mac-a' } }] } } } });
  assert.deepEqual(rowsOf(same, `person:${PAL}`).out.session.map(r => [r.grantId, r.raw.v, r.originNote.startsWith('正本在持有机')]), [['g-9', 2, true]]);
  // 读到之后持有机离线了：持有机离线，撤权仍只发给它。
  const away = projectResources({ members: [...members, { ...holderA, offline: true }], friends, reads: { ...lists, 'mac-h': { resourceGrants: { grants: [grant('g-1')] } } } });
  assert.deepEqual(rowsOf(away, `person:${PAL}`).out.session.map(r => [r.status, r.revokeTargetMachine, r.actions]), [['holder_offline', 'mac-h', ['revoke']]]);
  assert.deepEqual(model.problems, []);
});
