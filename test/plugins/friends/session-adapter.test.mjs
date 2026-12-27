// 会话共享的薄适配层（view/session-adapter.mjs）：多机聚合列举、接收通道认人、按指定持有机预填（不取第一台）、打开链接定位、截断标记保留；
// 跨机 v2 的四台角色——A 持有会话（没装好友插件）、B / B2 是己方的好友网关、C 是好友那边的接收网关、D 在 C 上打开——的授出、发现通知、列出、
// 直撤（网关全离线也行）与按 requestId 查回的三种结果。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spaceFriends } from '../../../plugins/friends/lib/view-members.mjs';
import { projectResources, reconcilePendingRequest, startPendingRequest, trackNotices } from '../../../plugins/friends/view/resource-model.mjs';
import * as sessions from '../../../plugins/friends/view/session-adapter.mjs';
import { createWrites, writeNote } from '../../../plugins/friends/view/share-form.mjs';

const KEY = c => `ed25519:${c.repeat(64)}`;
const ME = KEY('e'), PAL = KEY('1'), PAL_A = KEY('3'), PAL_B = KEY('4'), OLD = KEY('2');
const THREAD = 'coda/thread@1', RG = 'coda/resource-grant@1';
const channel = (node, author, machine, more = {}) => ({ node, scope: 'tailnet/x', author, machine, bound: true, certified: true, updatedAt: 1, ...more });
const member = (id, friends, more = {}) => ({ id, name: id.toUpperCase(), offline: false, entry: { spec: { author: ME } }, author: ME, friends, loaded: true, ...more });
const offlineMember = m => ({ ...m, offline: true });

// 页面的 window.coda 替身：resource-grant 的调用与查询按（持有机, 操作）答（函数收到 input；抛错是拒绝），目录按种类给条目。
// 没单独给 get 的，按授权号从那台的 list 里找，找不到就给那台调用（issue、revoke）最近答出的那一份。
function pageCoda({ calls = {}, queries = {}, directory = {} } = {}) {
  const log = { calls: [], queries: [], lists: [] }, answered = [];
  const answer = async (table, ref, op, input) => {
    const reply = table[`${ref.id} ${op}`] ?? table[op];
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(input) : reply;
  };
  const got = async (ref, { grantId }) => (await answer(queries, ref, 'list', {}))?.grants?.find(one => one.grantId === grantId)
    ?? answered.findLast(([id, one]) => id === ref.id && one?.grantId === grantId)?.[1];
  return { log,
    call: async (ref, op, input, options) => { log.calls.push([ref, op, input, options]); const reply = await answer(calls, ref, op, input); answered.push([ref.id, reply]); return reply; },
    query: async (ref, op, input) => {
      log.queries.push([ref, op, input]);
      if (op === 'get' && !(queries[`${ref.id} get`] ?? queries.get)) return got(ref, input);
      return (await answer(queries, ref, op, input)) ?? (op === 'list' ? { grants: [] } : undefined);
    },
    // `directory` 是各台实有的条目。指明机器、只要本机的，答那台自己的全部；不指明机器的是空间目录，同宿主的投影，不含子会话（测试里标 `parent`）。
    list: async (kind, filter, options) => {
      log.lists.push([kind, options?.machine ?? null]);
      const all = directory[`${options?.machine} ${kind}`] ?? directory[kind] ?? [];
      if (all instanceof Error) throw all;
      return options?.machine ? all.filter(entry => filter?.scope === 'local' && entry.owner?.toLowerCase() === options.machine.toLowerCase()) : all.filter(entry => entry.parent === undefined);
    } };
}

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
  const coda = pageCoda();
  const reads = await sessions.list(f.members, f.ask, coda);
  assert.deepEqual(f.asked.map(([id, type]) => [id, type]), [['mac-b', 'sessions.list']], 'the offline machine is not asked');
  assert.deepEqual(coda.log.queries.map(([ref, op]) => [ref, op]), [[{ kind: RG, id: 'mac-b' }, 'list']], 'nor is its grant book read');
  assert.equal(reads['mac-a'].sessions.error.code, 'peer_offline');
  assert.deepEqual([reads['mac-a'].resourceGrants.error.code, reads['mac-a'].resourceGrants.error.message], ['holder_offline', '持有机离线']);
  assert.equal(reads['mac-b'].sessions.truncated, true);
  const model = projectResources({ members: f.members, friends: f.friends, reads });
  const pal = model.friends.find(one => one.key === `person:${PAL}`);
  assert.deepEqual(pal.out.session.map(r => [r.grantId, r.revokeTargetMachine]), [['s-1', 'mac-b']]);
  assert.deepEqual(pal.in.session.map(r => [r.grantId, r.gatewayMachine, r.identityKind]), [['s-2', 'mac-b', 'person']]);
  assert.equal(model.truncated, true);
  assert.deepEqual(model.problems.map(p => [p.memberId, p.source, p.code]), [['mac-a', 'resourceGrants', 'holder_offline'], ['mac-a', 'sessions', 'peer_offline']]);
});

test('targets come from each machine itself, each tagged with its holder; an offline machine, or one whose sessions cannot be read, is reported, not dropped silently, and leaves the others listed', async () => {
  const directory = { [THREAD]: [{ id: 't-a', owner: 'mac-a' }, { id: 't-b', owner: 'mac-b', spec: { title: 'B 上的会话' } }] };
  const f = fixture({ offline: { a: true } });
  assert.deepEqual(await sessions.targets(f.members, pageCoda({ directory })),
    { targets: [{ kind: THREAD, id: 't-b', title: 'B 上的会话', memberId: 'mac-b' }], problems: [{ memberId: 'mac-a', message: 'MAC-A 离线' }] });
  assert.deepEqual(await sessions.targets(fixture().members, pageCoda({ directory: { ...directory, 'mac-a coda/session@1': new Error('读不出来') } })),
    { targets: [{ kind: THREAD, id: 't-b', title: 'B 上的会话', memberId: 'mac-b' }], problems: [{ memberId: 'mac-a', message: '读不出来' }] });
});

test('prefill locates the session on the machine it names, not the first member; a single member is the holder', async () => {
  const f = fixture();
  const located = await sessions.locate(f.members, { kind: THREAD, id: 't-b', title: 'B 上的会话', owner: 'MAC-B' });
  assert.equal(located.member.id, 'mac-b');
  assert.deepEqual(located.target, { kind: THREAD, id: 't-b', title: 'B 上的会话' });
  assert.equal((await sessions.locate(f.members, { kind: THREAD, id: 't-x' })).member, null, 'several members and no holder named: nobody is guessed');
  assert.equal((await sessions.locate([f.members[1]], { kind: THREAD, id: 't-x' })).member.id, 'mac-b', 'a single member is the holder');
});

test('v1 revoke and lookup go to the machine that wrote the share', async () => {
  const f = fixture({ replies: { 'mac-b sessions.revoke': { id: 's-1', state: 'revoked' }, 'mac-b sessions.lookup': { status: 'not-found' } } });
  assert.equal((await sessions.revoke({ member: 'mac-b', members: f.members, id: 's-1', requestId: 'req-2' }, f.ask)).state, 'revoked');
  assert.deepEqual(await sessions.lookup({ member: f.members[1], requestId: 'req-2' }, f.ask), { status: 'not-found' });
  assert.deepEqual(f.asked.map(([id, type, input]) => [id, type, input]), [['mac-b', 'sessions.revoke', { id: 's-1', requestId: 'req-2' }], ['mac-b', 'sessions.lookup', { requestId: 'req-2' }]]);
});

test('open builds the v1 shared-session locator with the issuer and opens it on the receiving machine, from a resource row or a raw received entry', async () => {
  const f = fixture({ replies: { 'mac-b sessions.list': { granted: [], received: [{ id: 's-2', from: PAL_B, target, channel: { node: 'b1' } }], truncated: false } } });
  const model = projectResources({ members: f.members, friends: f.friends, reads: await sessions.list(f.members, f.ask, pageCoda()) });
  const [row] = model.friends.find(one => one.key === `person:${PAL}`).in.session;
  const opened = [];
  sessions.open(row, (url, memberId) => opened.push([url, memberId]));
  sessions.open({ id: 's-2', from: PAL_B, memberId: 'mac-b' }, (url, memberId) => opened.push([url, memberId]));
  const url = `coda://shared-sessions/s-2?author=${encodeURIComponent(PAL_B)}`;
  assert.deepEqual(opened, [[url, 'mac-b'], [url, 'mac-b']]);
});

// ---- v2：四台 ----
// 本方：A（mac-a）持有会话、没装好友插件（loaded: false，没有好友表）；B（mac-b）、B2（mac-b2）装了好友插件，都有个人好友 PAL 的已认证通道（B 的较新），
// B2 上另有一位只以机器绑定的 OLD。
const HOLDER = 'mac-a', GRANT = 'g-1';
function four({ replies = {}, offline = [], calls = {}, queries = {}, directory = {} } = {}) {
  const members = [
    { id: 'mac-a', name: 'A', offline: offline.includes('mac-a'), entry: null, author: null, friends: [], loaded: false },
    member('mac-b', [channel('b1', PAL, PAL_A, { updatedAt: 5 })], { offline: offline.includes('mac-b') }),
    member('mac-b2', [channel('b2', PAL, PAL_B, { updatedAt: 2 }), channel('b3', OLD, KEY('5'), { certified: false })], { offline: offline.includes('mac-b2') }),
  ];
  const asked = [];
  const ask = async (m, type, input) => {
    asked.push([m.id, type, input]);
    const reply = replies[`${m.id} ${type}`];
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(input) : reply;
  };
  const friends = spaceFriends(members);
  return { members, friends, pal: friends.find(one => one.key === `person:${PAL}`), old: friends.find(one => one.identityKind === 'machine'), ask, asked,
    coda: pageCoda({ calls, queries, directory }) };
}
const grantOf = (more = {}) => ({ grantId: GRANT, resource: { kind: THREAD, id: 't-a', holder: HOLDER }, subject: { kind: 'rootAuthor', key: PAL }, capability: 'session-read',
  state: 'active', createdAt: 1, updatedAt: 1, ...more });
const refused = (code, message) => Object.assign(new Error(message), { code, effects: 'none' });

test('v2 grant: issued on holder A (no friends plugin there) to the person\'s rootAuthor with the requestId as the call id, then announced through an online gateway B; B unreachable falls to B2', async () => {
  const f = four({ calls: { 'mac-a issue': () => grantOf() }, replies: { 'mac-b sessions.announce': refused('peer_offline', '连不上'), 'mac-b2 sessions.announce': { grantId: GRANT, state: 'announced' } } });
  const made = await sessions.grant({ member: 'mac-a', members: f.members, friend: f.pal, target: { kind: THREAD, id: 't-a', title: 'A 上的会话' }, requestId: 'req-1' }, f.ask, f.coda);
  assert.deepEqual(f.coda.log.calls, [[{ kind: RG, id: 'mac-a' }, 'issue',
    { resource: { kind: THREAD, id: 't-a', holder: 'mac-a' }, subject: { kind: 'rootAuthor', key: PAL }, capability: 'session-read' }, { id: 'req-1' }]]);
  const announce = { grantId: GRANT, holder: HOLDER, friend: PAL, target: { kind: THREAD, id: 't-a', title: 'A 上的会话' } };
  assert.deepEqual(f.asked, [['mac-b', 'sessions.announce', announce], ['mac-b2', 'sessions.announce', announce]], 'the newer channel\'s gateway first, then the next');
  assert.deepEqual([made.grantId, made.state, made.announcedBy], [GRANT, 'active', 'mac-b2']);
});

test('v2 grant: with every gateway offline or failing the grant still stands on A and says nothing was announced (发现同步待补); the projection marks it so and keeps revoke', async () => {
  const f = four({ offline: ['mac-b', 'mac-b2'], calls: { 'mac-a issue': () => grantOf() } });
  const made = await sessions.grant({ member: 'mac-a', members: f.members, friend: f.pal, target: { kind: THREAD, id: 't-a' }, requestId: 'req-1' }, f.ask, f.coda);
  assert.deepEqual([made.grantId, made.announcedBy], [GRANT, null]);
  assert.deepEqual(f.asked, [], 'no gateway online: nobody asked');
  // 网关都回来了、各台的通知读得全，却没有一台发过：发现同步待补，照样能撤、能补发。
  const back = four();
  const model = projectResources({ members: back.members, friends: back.friends, reads: { 'mac-a': { resourceGrants: { grants: [grantOf()] } },
    'mac-b': { sessions: { granted: [], announced: [], received: [] } }, 'mac-b2': { sessions: { granted: [], announced: [], received: [] } } } });
  const [row] = model.friends.find(one => one.key === `person:${PAL}`).out.session;
  assert.deepEqual([row.status, row.actions, row.revokeTargetMachine], ['catalog_pending', ['revoke', 'announce'], 'mac-a']);
  assert.match(row.originNote, /正本在持有机 A，发现通知待补发/);
});

test('v2 grant is refused for a bare machine binding (no rootAuthor) or a bare key, and nothing is issued: the machine key is never taken for a rootAuthor', async () => {
  const f = four({ calls: { issue: () => grantOf() } });
  for (const friend of [f.old, OLD, { ...f.pal, identityKind: 'machine' }]) {
    await assert.rejects(sessions.grant({ member: 'mac-a', members: f.members, friend, target: { kind: THREAD, id: 't-a' }, requestId: 'req-1' }, f.ask, f.coda),
      error => error.code === 'invalid_input' && error.refused === true && error.message.includes('个人证书'));
  }
  await assert.rejects(sessions.grant({ member: 'nowhere', members: f.members, friend: f.pal, target: { kind: THREAD, id: 't-a' } }, f.ask, f.coda), { code: 'not_found' });
  assert.deepEqual([f.coda.log.calls, f.asked], [[], []]);
  // A 明确什么也没写（effects none）的拒绝是正本的拒绝：写管线据此结案为失败。
  const g = four({ calls: { 'mac-a issue': refused('invalid_input', 'coda/thread@1 没有声明好友共享能力 session-read') } });
  await assert.rejects(sessions.grant({ member: 'mac-a', members: g.members, friend: g.pal, target: { kind: THREAD, id: 't-a' }, requestId: 'req-1' }, g.ask, g.coda),
    error => error.refused === true && error.remote === true && error.code === 'invalid_input');
});

test('v2 list: every online member\'s grant book is read (A without friends too), paged, only session-read grants of sessions, with revoked and expired kept; a gateway\'s announced notice marks the grant announced', async () => {
  const pages = { undefined: { grants: [grantOf(), { ...grantOf({ grantId: 'x-1' }), capability: 'restricted-exec', resource: { kind: 'demo/exec@1', id: 'm', holder: HOLDER } }], nextCursor: 'c2' },
    c2: { grants: [grantOf({ grantId: 'g-2', state: 'revoked', revokedAt: 3 }), grantOf({ grantId: 'g-3', state: 'expired', expiresAt: 2 })] } };
  const f = four({ queries: { 'mac-a list': input => pages[input.cursor] },
    replies: { 'mac-b sessions.list': { granted: [], announced: [{ grantId: GRANT, holder: HOLDER, to: PAL, target: { kind: THREAD, id: 't-a', operation: 'read', title: 'A 上的会话' } }], received: [] },
      'mac-b2 sessions.list': { granted: [], announced: [], received: [] } } });
  const reads = await sessions.list(f.members, f.ask, f.coda);
  assert.deepEqual(f.coda.log.queries.filter(([ref]) => ref.id === 'mac-a').map(([, op, input]) => [op, input]), [['list', { limit: 100 }], ['list', { limit: 100, cursor: 'c2' }]]);
  assert.deepEqual(reads['mac-a'].resourceGrants.grants.map(g => [g.grantId, g.state]), [[GRANT, 'active'], ['g-2', 'revoked'], ['g-3', 'expired']]);
  assert.equal(reads['mac-a'].sessions, undefined, 'A has no friends plugin: it is not asked');
  const model = projectResources({ members: f.members, friends: f.friends, reads });
  const rows = model.friends.find(one => one.key === `person:${PAL}`).out.session;
  assert.deepEqual(rows.map(r => [r.grantId, r.status, r.revokeTargetMachine, r.gatewayMachine, r.resource.holder, r.actions]),
    [[GRANT, 'active', 'mac-a', 'mac-b', 'mac-a', ['revoke']], ['g-2', 'revoked', 'mac-a', 'mac-a', 'mac-a', []], ['g-3', 'expired', 'mac-a', 'mac-a', 'mac-a', []]]);
  assert.deepEqual([rows[0].resource.name, rows[0].identityKind, rows[0].raw.noticeGateways], ['A 上的会话', 'person', ['mac-b']]);
  assert.match(rows[0].originNote, /正本在持有机 A，经 MAC-B 通知 TA/);
});

test('v2 revoke goes straight to holder A with the requestId and stands once A says revoked, even with every gateway offline, asking no gateway itself; retract then asks the gateway that announced it to take the notice back only when online, and its failure changes nothing', async () => {
  const revoked = grantOf({ state: 'revoked', revokedAt: 9 });
  const f = four({ offline: ['mac-b', 'mac-b2'], calls: { 'mac-a revoke': () => revoked } });
  const raw = { ...grantOf(), v: 2, noticeGateways: ['mac-b'] };
  assert.deepEqual(await sessions.revoke({ member: 'mac-a', members: f.members, grant: raw, requestId: 'req-3' }, f.ask, f.coda), revoked);
  assert.deepEqual(f.coda.log.calls, [[{ kind: RG, id: 'mac-a' }, 'revoke', { grantId: GRANT }, { id: 'req-3' }]]);
  sessions.retract({ members: f.members, grant: raw }, f.ask);
  assert.deepEqual(f.asked, [], 'no gateway online: nothing else is asked, the revoke stands');
  const g = four({ calls: { 'mac-a revoke': () => revoked }, replies: { 'mac-b sessions.unannounce': refused('invalid_state', '读不出机器钥匙') } });
  assert.deepEqual(await sessions.revoke({ member: 'mac-a', members: g.members, grant: raw, requestId: 'req-3' }, g.ask, g.coda), revoked);
  assert.deepEqual(g.asked, [], 'the revoke itself asks no gateway');
  sessions.retract({ members: g.members, grant: raw }, g.ask);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(g.asked, [['mac-b', 'sessions.unannounce', { grantId: GRANT }]]);
  // A 离线：调用本身失败，什么也没撤成。
  const h = four({ offline: ['mac-a'], calls: { 'mac-a revoke': refused('peer_offline', 'A 离线') } });
  await assert.rejects(sessions.revoke({ member: 'mac-a', members: h.members, grant: raw, requestId: 'req-4' }, h.ask, h.coda), { code: 'peer_offline' });
});

test('v2 lookup asks holder A by the original requestId: found ends the write (a refusal A kept fails it), not-found is 结果无法确认, A unreachable stays 结果待确认', async () => {
  const pending = startPendingRequest({ requestId: 'req-5', operation: 'sessions.grant', member: 'mac-a', input: {}, type: 'session', friendKey: `person:${PAL}` }, 0);
  const look = async queries => {
    const f = four({ queries: { 'mac-a lookup-request': queries } });
    try { return { result: await sessions.lookup({ member: 'mac-a', members: f.members, requestId: 'req-5', v2: true }, f.ask, f.coda), log: f.coda.log.queries }; }
    catch (error) { return { error }; }
  };
  const found = await look({ status: 'found', operation: 'issue', outcome: { result: grantOf() } });
  assert.deepEqual(found.log, [[{ kind: RG, id: 'mac-a' }, 'lookup-request', { requestId: 'req-5' }]]);
  assert.deepEqual(found.result, { status: 'found', operation: 'issue', outcome: grantOf() });
  assert.deepEqual([reconcilePendingRequest(pending, { kind: 'lookup', result: found.result }).state, reconcilePendingRequest(pending, { kind: 'lookup', result: found.result }).outcome.grantId], ['done', GRANT]);
  const failed = await look({ status: 'found', operation: 'issue', outcome: { error: { code: 'invalid_input', message: '没有声明好友共享能力' } } });
  assert.deepEqual(reconcilePendingRequest(pending, { kind: 'lookup', result: failed.result }), { ...pending, state: 'failed', error: '没有声明好友共享能力' });
  const none = await look({ status: 'not-found' });
  assert.equal(reconcilePendingRequest(pending, { kind: 'lookup', result: none.result }).state, 'unconfirmed');
  const away = await look(refused('peer_offline', 'A 离线'));
  assert.equal(away.error.code, 'peer_offline');
  const still = reconcilePendingRequest(pending, { kind: 'lookup', error: away.error });
  assert.deepEqual([still.state, still.requestId], ['pending', 'req-5'], 'the same requestId is kept to ask again');
});

test('targets keep the child sessions another machine holds: the space directory leaves them out, so a holder with the friends plugin is asked for its own sessions; one without it is read from the directory', async () => {
  const f = four({ directory: { [THREAD]: [{ id: 't-b', owner: 'mac-b' }, { id: 't-b-child', owner: 'mac-b', parent: 't-b' }, { id: 't-a', owner: 'mac-a' }] } });
  const { targets, problems } = await sessions.targets(f.members, f.coda);
  assert.deepEqual([targets.map(t => [t.memberId, t.id]), problems], [[['mac-a', 't-a'], ['mac-b', 't-b'], ['mac-b', 't-b-child']], []]);
  assert.deepEqual(f.coda.log.lists.filter(([kind]) => kind === THREAD).map(([, machine]) => machine), [null, 'mac-b', 'mac-b2']);
});

test('targets list a Coda session once though both kinds have it, those not archived first and the newest first; one whose family is archived counts as archived', async () => {
  // 条目照宿主给页面的样子（不带创建时间）：coda/thread@1 按 ID 列，coda/session@1 按创建先后列、外部会话在 Coda 的之后。
  const entry = (id, status = {}) => ({ owner: 'mac-b', location: 'B', id, plugin: 'coda', local: true, spec: {}, status, labels: undefined, version: `${id}:1` });
  const f = four({ directory: { [THREAD]: [entry('t-a-old', { archived: false }), entry('t-b-family', { archived: false, familyArchived: true }), entry('t-c-new', { archived: false }), entry('t-d-gone', { archived: true }), entry('t-e-mid', { archived: false })],
    'coda/session@1': [entry('t-a-old'), entry('t-e-mid'), entry('t-d-gone'), entry('t-b-family'), entry('t-c-new'), entry('s-old'), entry('s-new')] } });
  const { targets } = await sessions.targets(f.members, f.coda);
  assert.deepEqual(targets.map(t => [t.kind, t.id, t.archived]), [[THREAD, 't-c-new', undefined], [THREAD, 't-e-mid', undefined], [THREAD, 't-a-old', undefined],
    ['coda/session@1', 's-new', undefined], ['coda/session@1', 's-old', undefined], [THREAD, 't-b-family', true], [THREAD, 't-d-gone', true]]);
});

test('v2 targets: holder A without the friends plugin lists its sessions from the space directory; a holder whose grant book cannot be read is left out and said so', async () => {
  const f = four({
    queries: { 'mac-b2 list': refused('not_found', '没有这个协议类型的 provider：coda/resource-grant@1') },
    directory: { [THREAD]: [{ id: 't-a', owner: 'MAC-A', spec: { title: 'A 上的会话' } }, { id: 't-b', owner: 'mac-b', spec: { title: 'B 上的会话' } },
      { id: 't-b2', owner: 'mac-b2' }, { id: 't-x', owner: 'elsewhere' }], 'coda/session@1': [{ id: 's-a', owner: 'mac-a', status: { title: '外部会话' } }] } });
  const { targets, problems } = await sessions.targets(f.members, f.coda);
  assert.deepEqual(targets, [{ kind: THREAD, id: 't-a', title: 'A 上的会话', memberId: 'mac-a' }, { kind: 'coda/session@1', id: 's-a', title: '外部会话', memberId: 'mac-a' },
    { kind: THREAD, id: 't-b', title: 'B 上的会话', memberId: 'mac-b' }]);
  assert.deepEqual(problems, [{ memberId: 'mac-b2', message: '不能经它授出跨机会话：没有这个协议类型的 provider：coda/resource-grant@1' }]);
  // A 离线：不列它的会话。
  const g = four({ offline: ['mac-a'], directory: { [THREAD]: [{ id: 't-a', owner: 'mac-a' }] } });
  assert.deepEqual((await sessions.targets(g.members, g.coda)).targets, []);
});

test('v2 received on two of the friend\'s gateways C is one row keyed by (issuerRoot, grantId) with A as the holder; open sends the v2 locator through an online C', () => {
  // 这回反过来：本方是接收端，C1（mac-b）离线、C2（mac-b2）在线，签发人是 PAL（根身份），授权正本在 TA 的持有机 HOLDER_A 上。
  const f = four({ offline: ['mac-b'] });
  const HOLDER_A = '9f0c0a9e-6d0b-4a4c-9a36-0c4b8ae7e0d1';
  const got = node => ({ v: 2, id: GRANT, from: PAL, holder: HOLDER_A, target: { kind: THREAD, id: 't-a', operation: 'read', title: 'TA 的会话' }, channel: { node } });
  const model = projectResources({ members: f.members, friends: f.friends, reads: {
    'mac-b': { sessions: { granted: [], received: [got('b1')] } }, 'mac-b2': { sessions: { granted: [], received: [got('b2')] } } } });
  const [row] = model.friends.find(one => one.key === `person:${PAL}`).in.session;
  assert.deepEqual([row.key, row.resource.holder, row.gatewayMachines, row.gatewayMachine, row.status, row.actions],
    [`session:in:${PAL}:${GRANT}`, HOLDER_A, ['mac-b', 'mac-b2'], 'mac-b2', 'active', ['open']]);
  const opened = [];
  sessions.open(row, (url, memberId) => opened.push([url, memberId]));
  assert.deepEqual(opened, [[`coda://shared-sessions/${GRANT}?author=${encodeURIComponent(PAL)}&holder=${HOLDER_A}&kind=${encodeURIComponent(THREAD)}&session=t-a`, 'mac-b2']]);
  assert.equal(sessions.grantLocator({ grantId: 'g 1', issuerRoot: PAL, holder: 'h/1', kind: 'coda/session@1', session: 's?1' }),
    `coda://shared-sessions/g%201?author=${encodeURIComponent(PAL)}&holder=h%2F1&kind=coda%2Fsession%401&session=s%3F1`);
});

// A 的授权簿替身：issue 记下一份新授权，revoke 把它撤了，list 按资源、被授权人与状态筛（同协议的 list 筛选）。
function bookOf(holder, start = []) {
  const grants = [...start];
  let n = 0;
  const issued = () => grants.filter(g => g.grantId.startsWith('g-new-')).length;
  return { grants, issued,
    calls: {
      [`${holder} issue`]: input => { const one = grantOf({ grantId: `g-new-${++n}`, resource: input.resource, subject: input.subject }); grants.push(one); return { ...one }; },
      [`${holder} revoke`]: input => { const one = grants.find(g => g.grantId === input.grantId); Object.assign(one, { state: 'revoked', revokedAt: 9 }); return { ...one }; } },
    queries: {
      [`${holder} list`]: input => ({ grants: grants.filter(g => (!input.resource || (g.resource.kind === input.resource.kind && g.resource.id === input.resource.id))
        && (!input.subject || g.subject.key === input.subject.key) && (!input.state || g.state === input.state)).map(g => ({ ...g })) }) } };
}
const lists = announced => ({ 'mac-b sessions.list': { granted: [], received: [], announced }, 'mac-b2 sessions.list': { granted: [], received: [], announced: [] } });

test('v2 grant of a session TA already holds on A reuses that grant: nothing is issued, the gateway that announced it is named, and a notice is sent only when no online gateway has one', async () => {
  const book = bookOf(HOLDER, [grantOf()]);
  const f = four({ calls: book.calls, queries: book.queries, replies: lists([{ grantId: GRANT, holder: HOLDER, to: PAL, target: { kind: THREAD, id: 't-a', operation: 'read', title: 'A 上的会话' } }]) });
  const again = await sessions.grant({ member: 'mac-a', members: f.members, friend: f.pal, target: { kind: THREAD, id: 't-a', title: 'A 上的会话' }, requestId: 'req-2' }, f.ask, f.coda);
  assert.deepEqual([again.grantId, again.reused, again.announcedBy], [GRANT, true, 'mac-b']);
  assert.deepEqual(f.coda.log.queries.filter(([ref]) => ref.id === HOLDER).map(([, op, input]) => [op, input]),
    [['list', { resource: { kind: THREAD, id: 't-a' }, subject: { kind: 'rootAuthor', key: PAL }, state: 'active', limit: 100 }]], 'A is asked for this friend\'s live grant of this session first');
  assert.deepEqual([f.coda.log.calls, f.asked.filter(([, type]) => type === 'sessions.announce')], [[], []], 'nothing issued, nothing announced');
  // 在线网关都没有它的通知：只补发通知，仍不签第二份。
  const g = four({ calls: book.calls, queries: book.queries, replies: { ...lists([]), 'mac-b sessions.announce': { grantId: GRANT, state: 'announced' } } });
  const healed = await sessions.grant({ member: 'mac-a', members: g.members, friend: g.pal, target: { kind: THREAD, id: 't-a', title: 'A 上的会话' }, requestId: 'req-3' }, g.ask, g.coda);
  assert.deepEqual([healed.grantId, healed.reused, healed.announcedBy], [GRANT, true, 'mac-b']);
  assert.deepEqual([g.coda.log.calls, g.asked.filter(([, type]) => type === 'sessions.announce').map(([id]) => id)], [[], ['mac-b']]);
  assert.equal(book.grants.length, 1);
});

test('v2 grants of the same session to the same friend submitted at once are queued: one grant is issued, the other reuses it', async () => {
  const book = bookOf(HOLDER);
  const f = four({ calls: book.calls, queries: book.queries, replies: { ...lists([]), 'mac-b sessions.announce': { state: 'announced' } } });
  const one = requestId => sessions.grant({ member: 'mac-a', members: f.members, friend: f.pal, target: { kind: THREAD, id: 't-a' }, requestId }, f.ask, f.coda);
  const [first, second] = await Promise.all([one('req-a'), one('req-b')]);
  assert.equal(book.issued(), 1, 'one grant on A');
  assert.deepEqual([first.grantId, second.grantId, second.reused], ['g-new-1', 'g-new-1', true]);
  assert.deepEqual(f.coda.log.calls.map(([, op, , options]) => [op, options.id]), [['issue', 'req-a']]);
});

test('v2 a revoked grant is never reused: after a revoke the next grant of the same session issues a new one, and only that one is live; A unreadable before issuing is a refusal with nothing written', async () => {
  const book = bookOf(HOLDER);
  const f = four({ calls: book.calls, queries: book.queries, replies: { ...lists([]), 'mac-b sessions.announce': { state: 'announced' } } });
  const grant = requestId => sessions.grant({ member: 'mac-a', members: f.members, friend: f.pal, target: { kind: THREAD, id: 't-a' }, requestId }, f.ask, f.coda);
  const made = await grant('req-1');
  await sessions.revoke({ member: 'mac-a', members: f.members, grant: { ...made, v: 2 }, requestId: 'req-2' }, f.ask, f.coda);
  const fresh = await grant('req-3');
  assert.deepEqual([made.grantId, fresh.grantId, fresh.reused], ['g-new-1', 'g-new-2', undefined]);
  assert.deepEqual(book.grants.map(g => [g.grantId, g.state]), [['g-new-1', 'revoked'], ['g-new-2', 'active']]);
  const away = four({ queries: { 'mac-a list': refused('peer_offline', 'A 离线') } });
  await assert.rejects(sessions.grant({ member: 'mac-a', members: away.members, friend: away.pal, target: { kind: THREAD, id: 't-a' }, requestId: 'req-4' }, away.ask, away.coda),
    error => error.code === 'peer_offline' && error.refused === true);
  assert.deepEqual(away.coda.log.calls, []);
});

// ---- 单网关页面：成员只有 B，持有机 A 没装好友插件、不在成员里 ----
test('prefill with only gateway B as a member and holder A named outside it: A is found in the space machine directory holding that session and given as a member without the friends plugin; a holder the directory does not have, or that does not hold the session, is not guessed', async () => {
  const b = member('mac-b', [channel('b1', PAL, PAL_A)]);
  const coda = pageCoda({ directory: { 'coda/machine@1': [{ id: 'MAC-A', spec: { name: '书房 A' }, status: { offline: false } }], [THREAD]: [{ id: 't-a', owner: 'mac-a', spec: { title: 'A 上的会话' } }] } });
  const located = await sessions.locate([b], { kind: THREAD, id: 't-a', title: 'A 上的会话', owner: 'mac-a' }, coda);
  assert.deepEqual(located, { member: { id: 'MAC-A', name: '书房 A', offline: false, loaded: false }, target: { kind: THREAD, id: 't-a', title: 'A 上的会话' } });
  for (const share of [{ kind: THREAD, id: 't-a', owner: 'mac-z' }, { kind: THREAD, id: 't-none', owner: 'mac-a' }, { kind: 'coda/agent@1', id: 't-a', owner: 'mac-a' }])
    assert.equal((await sessions.locate([b], share, coda)).member, null, JSON.stringify(share));
  // 页面照成员的样子补进来后：选择器列出 A 上的会话，授出直写 A、经 B 发通知，列表读 A 的授权簿。
  const book = bookOf('MAC-A'), a = { ...located.member, entry: null, author: null, friends: [] }, members = [b, a];
  const asked = [], ask = async (m, type, input) => { asked.push([m.id, type]); return type === 'sessions.list' ? { granted: [], received: [], announced: [] } : { state: 'announced' }; };
  const page = pageCoda({ calls: book.calls, queries: book.queries, directory: { [THREAD]: [{ id: 't-a', owner: 'mac-a', spec: { title: 'A 上的会话' } }] } });
  assert.deepEqual((await sessions.targets(members, page)).targets, [{ kind: THREAD, id: 't-a', title: 'A 上的会话', memberId: 'MAC-A' }]);
  const pal = spaceFriends(members).find(one => one.key === `person:${PAL}`);
  const made = await sessions.grant({ member: a, members, friend: pal, target: { kind: THREAD, id: 't-a', title: 'A 上的会话' }, requestId: 'req-p' }, ask, page);
  assert.deepEqual([made.grantId, made.announcedBy, page.log.calls.map(([ref, op]) => [ref.id, op])], ['g-new-1', 'mac-b', [['MAC-A', 'issue']]]);
  assert.deepEqual((await sessions.list(members, ask, page))['MAC-A'].resourceGrants.grants.map(g => g.grantId), ['g-new-1']);
  assert.ok(!asked.some(([id]) => id === 'MAC-A'), 'A is never asked: it has no friends plugin');
});

// ---- 多网关发布的通知、截断的通知列表 ----
const noticeOf = (grantId = GRANT) => ({ grantId, holder: HOLDER, to: PAL, target: { kind: THREAD, id: 't-a', operation: 'read', title: 'A 上的会话' } });
test('v2 a grant announced on both B1 and B2 keeps both gateways; retracting it after the revoke asks each online one to take its notice back', async () => {
  const f = four({ calls: { 'mac-a revoke': () => grantOf({ state: 'revoked', revokedAt: 9 }) }, replies: {
    'mac-b sessions.list': { granted: [], received: [], announced: [noticeOf()] }, 'mac-b2 sessions.list': { granted: [], received: [], announced: [noticeOf()] } } });
  f.coda.list = async () => [];
  const model = projectResources({ members: f.members, friends: f.friends, reads: { ...await sessions.list(f.members, f.ask, f.coda), 'mac-a': { resourceGrants: { grants: [grantOf()] } } } });
  const [row] = model.friends.find(one => one.key === `person:${PAL}`).out.session;
  assert.deepEqual([row.status, row.raw.noticeGateways, row.gatewayMachine], ['active', ['mac-b', 'mac-b2'], 'mac-b']);
  assert.match(row.originNote, /经 MAC-B、MAC-B2 通知 TA/);
  await sessions.revoke({ member: 'mac-a', members: f.members, grant: row.raw, requestId: 'req-r' }, f.ask, f.coda);
  sessions.retract({ members: f.members, grant: row.raw }, f.ask);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.asked.filter(([, type]) => type === 'sessions.unannounce'), [['mac-b', 'sessions.unannounce', { grantId: GRANT }], ['mac-b2', 'sessions.unannounce', { grantId: GRANT }]]);
  // B2 此刻离线：只撤在线的那台。
  const g = four({ offline: ['mac-b2'], calls: { 'mac-a revoke': () => grantOf({ state: 'revoked' }) } });
  await sessions.revoke({ member: 'mac-a', members: g.members, grant: row.raw, requestId: 'req-s' }, g.ask, g.coda);
  sessions.retract({ members: g.members, grant: row.raw }, g.ask);
  assert.deepEqual(g.asked.map(([id, type]) => [id, type]), [['mac-b', 'sessions.unannounce']]);
});

test('v2 an online gateway whose sessions.list comes back truncated leaves the notices unknown: a grant not on that page is 发现同步未确认 (discovery unknown), never 发现同步待补', async () => {
  const f = four();
  const reads = { 'mac-a': { resourceGrants: { grants: [grantOf(), grantOf({ grantId: 'g-2', resource: { kind: THREAD, id: 't-a2', holder: HOLDER } })] } },
    'mac-b': { sessions: { granted: [], received: [], announced: [noticeOf()], truncated: true } }, 'mac-b2': { sessions: { granted: [], received: [], announced: [] } } };
  const rows = projectResources({ members: f.members, friends: f.friends, reads }).friends.find(one => one.key === `person:${PAL}`).out.session;
  assert.deepEqual(rows.map(r => [r.grantId, r.status, r.raw.discovery]), [[GRANT, 'active', undefined], ['g-2', 'catalog_pending', 'unknown']]);
  assert.match(rows[1].originNote, /发现通知是否已发出未确认/);
  reads['mac-b'].sessions.truncated = false;
  assert.equal(projectResources({ members: f.members, friends: f.friends, reads }).friends.find(one => one.key === `person:${PAL}`).out.session[1].raw.discovery, 'missing', 'read in full: really missing');
});

// ---- 网关离线时的会话标题与可区分标识 ----
test('v2 list fills the title of a grant without display.resourceTitle from holder A\'s own session record; with the gateways offline, two untitled grants of one friend on A are told apart by the session id tail, and two grants of the same session by the grant id tail too', async () => {
  const f = four({ offline: ['mac-b', 'mac-b2'], queries: { 'mac-a list': { grants: [grantOf(), grantOf({ grantId: 'g-2', resource: { kind: THREAD, id: 't-a2', holder: HOLDER } })] } },
    directory: { [THREAD]: [{ id: 't-a', owner: 'MAC-A', spec: { title: 'A 上的会话' } }, { id: 't-a', owner: 'elsewhere', spec: { title: '别处的同 ID 会话' } }] } });
  const reads = await sessions.list(f.members, f.ask, f.coda);
  assert.deepEqual(reads['mac-a'].resourceGrants.titles, { [`${THREAD}\u0000t-a`]: 'A 上的会话' });
  const rows = projectResources({ members: f.members, friends: f.friends, reads }).friends.find(one => one.key === `person:${PAL}`).out.session;
  assert.deepEqual(rows.map(r => [r.grantId, r.resource.name, r.tag, r.revokeTargetMachine, r.actions.includes('revoke')]),
    [[GRANT, 'A 上的会话', undefined, 'mac-a', true], ['g-2', null, '会话 t-a2', 'mac-a', true]], 'an ID shorter than the tail is shown whole');
  // 两份都没有标题：各带会话 ID 尾号；同一会话的两份独立授权（#3 并发多页）各自成行、各带授权号尾号，都能各自撤销。
  const bare = projectResources({ members: f.members, friends: f.friends, reads: { 'mac-a': { resourceGrants: { grants: [
    grantOf({ grantId: 'grant-000001', resource: { kind: THREAD, id: 'thread-aaaaaa', holder: HOLDER } }), grantOf({ grantId: 'grant-000002', resource: { kind: THREAD, id: 'thread-bbbbbb', holder: HOLDER } }),
    grantOf({ grantId: 'grant-000003', resource: { kind: THREAD, id: 'thread-bbbbbb', holder: HOLDER } })] } } } }).friends.find(one => one.key === `person:${PAL}`).out.session;
  assert.deepEqual(bare.map(r => [r.grantId, r.tag, r.actions]), [['grant-000001', '会话 …aaaaaa', ['revoke', 'announce']],
    ['grant-000002', '会话 …bbbbbb · 授权 …000002', ['revoke', 'announce']], ['grant-000003', '会话 …bbbbbb · 授权 …000003', ['revoke', 'announce']]]);
  // 重名的也带尾号；有名、不重名的不带。
  const named = projectResources({ members: f.members, friends: f.friends, reads: { 'mac-a': { resourceGrants: { grants: [
    grantOf({ grantId: 'x1', display: { resourceTitle: '同名' }, resource: { kind: THREAD, id: 'one-111111', holder: HOLDER } }),
    grantOf({ grantId: 'x2', display: { resourceTitle: '同名' }, resource: { kind: THREAD, id: 'two-222222', holder: HOLDER } }),
    grantOf({ grantId: 'x3', display: { resourceTitle: '独一个' }, resource: { kind: THREAD, id: 'three-333333', holder: HOLDER } })] } } } }).friends.find(one => one.key === `person:${PAL}`).out.session;
  assert.deepEqual(named.map(r => r.tag), ['会话 …111111', '会话 …222222', undefined]);
});

// ---- 持有机原子复用已有授权（#3） ----
test('v2 grant whose issue is answered by A with an existing grantId (another page raced it past the pre-check) takes that grant as it is: one grant on A, the notice is sent for that same grantId, and the projection shows it once', async () => {
  const existing = grantOf({ grantId: 'g-old' });
  const f = four({ calls: { 'mac-a issue': () => ({ ...existing }) }, queries: { 'mac-a list': input => (input.subject ? { grants: [] } : { grants: [existing] }) },
    replies: { 'mac-b sessions.announce': input => ({ grantId: input.grantId, state: 'announced' }) } });
  const made = await sessions.grant({ member: 'mac-a', members: f.members, friend: f.pal, target: { kind: THREAD, id: 't-a', title: 'A 上的会话' }, requestId: 'req-race' }, f.ask, f.coda);
  assert.deepEqual([made.grantId, made.announcedBy], ['g-old', 'mac-b']);
  assert.deepEqual(f.asked.filter(([, type]) => type === 'sessions.announce').map(([id, , input]) => [id, input.grantId]), [['mac-b', 'g-old']]);
  const rows = projectResources({ members: f.members, friends: f.friends, reads: { 'mac-a': { resourceGrants: { grants: [existing] } } } }).friends.find(one => one.key === `person:${PAL}`).out.session;
  assert.deepEqual(rows.map(r => r.grantId), ['g-old']);
});

// ---- 回执丢了、其间被撤：重试不补发通知（#1） ----
test('v2 grant whose first issue landed on A but lost its receipt, then revoked from another page, is retried with the original requestId: A replays the first grant, it is checked to be revoked now, and no notice is sent', async () => {
  const book = bookOf(HOLDER);
  let first;
  const issue = input => {
    if (first) return { ...first };
    first = book.calls[`${HOLDER} issue`](input);
    throw Object.assign(new Error('模块没有回应'), { code: 'timeout' });
  };
  const f = four({ calls: { ...book.calls, [`${HOLDER} issue`]: issue }, queries: book.queries, replies: { ...lists([]), 'mac-b sessions.announce': { state: 'announced' } } });
  const grant = () => sessions.grant({ member: 'mac-a', members: f.members, friend: f.pal, target: { kind: THREAD, id: 't-a' }, requestId: 'req-lost' }, f.ask, f.coda);
  await assert.rejects(grant(), { code: 'timeout' });
  await sessions.revoke({ member: 'mac-a', members: f.members, grant: { ...first, v: 2 }, requestId: 'req-other' }, f.ask, f.coda);
  const again = await grant();
  assert.deepEqual([again.grantId, again.state, again.announcedBy], ['g-new-1', 'revoked', null]);
  assert.equal(book.issued(), 1, 'one grant on A');
  assert.deepEqual(f.coda.log.calls.map(([, op, , options]) => [op, options.id]), [['issue', 'req-lost'], ['revoke', 'req-other'], ['issue', 'req-lost']]);
  assert.deepEqual(f.asked.filter(([, type]) => type === 'sessions.announce'), [], 'no notice for a revoked grant');
});

test('v2 grant whose state cannot be read back from A after issuing (get times out or fails) sends no notice and leaves discovery unconfirmed', async () => {
  for (const reply of [Object.assign(new Error('模块没有回应'), { code: 'timeout' }), refused('peer_offline', 'A 离线')]) {
    const f = four({ calls: { 'mac-a issue': () => grantOf() }, queries: { 'mac-a get': reply }, replies: { 'mac-b sessions.announce': { grantId: GRANT, state: 'announced' } } });
    const made = await sessions.grant({ member: 'mac-a', members: f.members, friend: f.pal, target: { kind: THREAD, id: 't-a' }, requestId: 'req-g' }, f.ask, f.coda);
    assert.deepEqual([made.grantId, made.state, 'announcedBy' in made, made.announcedBy], [GRANT, 'active', true, undefined], reply.code);
    assert.deepEqual(f.coda.log.queries.filter(([, op]) => op === 'get').map(([ref, , input]) => [ref.id, input]), [['mac-a', { grantId: GRANT }]], reply.code);
    assert.deepEqual(f.asked.filter(([, type]) => type === 'sessions.announce'), [], reply.code);
  }
});

// ---- 尾号撞了就加长 ----
const outRows = grants => projectResources({ members: four().members, friends: four().friends, reads: { 'mac-a': { resourceGrants: { grants } } } })
  .friends.find(one => one.key === `person:${PAL}`).out.session;
const untitled = (grantId, id) => grantOf({ grantId, resource: { kind: THREAD, id, holder: HOLDER } });
test('v2 untitled sessions whose 6-character tails collide (first-123456, second-123456) get a longer tail until they differ; grants of one session whose grant id tails collide likewise; where needed the whole ID is shown', () => {
  assert.deepEqual(outRows([untitled('g-1', 'first-123456'), untitled('g-2', 'second-123456')]).map(r => r.tag), ['会话 …t-123456', '会话 …d-123456']);
  const twins = outRows([untitled('grant-a-000001', 'thread-777777'), untitled('grant-b-000001', 'thread-777777'), untitled('grant-c-999999', 'thread-777777')]);
  assert.deepEqual(twins.map(r => r.tag), ['会话 …777777 · 授权 …a-000001', '会话 …777777 · 授权 …b-000001', '会话 …777777 · 授权 …c-999999']);
  assert.equal(new Set(twins.map(r => r.tag)).size, 3);
  assert.deepEqual(outRows([untitled('g-1', '123456'), untitled('g-2', 'x123456')]).map(r => r.tag), ['会话 123456', '会话 x123456'], 'one ID is the other\'s tail: both are shown whole');
  // 重名的两行尾号撞了也加长；没撞的照旧 6 位。
  const named = (grantId, id) => grantOf({ grantId, display: { resourceTitle: '同名' }, resource: { kind: THREAD, id, holder: HOLDER } });
  assert.deepEqual(outRows([named('x1', 'aa-123456'), named('x2', 'bb-123456')]).map(r => r.tag), ['会话 …a-123456', '会话 …b-123456']);
  assert.deepEqual(outRows([named('x1', 'one-111111'), named('x2', 'two-222222')]).map(r => r.tag), ['会话 …111111', '会话 …222222']);
});

// ---- 已确认发过通知的网关跨刷新留着 ----
test('trackNotices keeps a gateway that once listed a notice while its later sessions.list times out, fails or comes back truncated; a full list without it, and only that, drops it; a member without the friends plugin is ignored', () => {
  const f = four(), key = `${HOLDER}\u0000${GRANT}`, known = new Map();
  const read = (b, b2) => ({ 'mac-a': { resourceGrants: { grants: [] } }, 'mac-b': { sessions: b }, 'mac-b2': { sessions: b2 } });
  const listing = (more = {}) => ({ granted: [], received: [], announced: [noticeOf()], ...more }), none = (more = {}) => ({ granted: [], received: [], announced: [], ...more });
  assert.equal(trackNotices(known, f.members, read(listing(), listing())), known);
  assert.deepEqual([...known.get(key)], ['mac-b', 'mac-b2']);
  trackNotices(known, f.members, read(listing(), none({ truncated: true })));
  assert.deepEqual([...known.get(key)], ['mac-b', 'mac-b2'], 'truncated: kept');
  trackNotices(known, f.members, read(listing(), { error: refused('peer_offline', '模块没有回应') }));
  assert.deepEqual([...known.get(key)], ['mac-b', 'mac-b2'], 'timed out or failed: kept');
  trackNotices(known, f.members, read(listing(), undefined));
  assert.deepEqual([...known.get(key)], ['mac-b', 'mac-b2'], 'not read: kept');
  trackNotices(known, f.members, read(listing(), none()));
  assert.deepEqual([...known.get(key)], ['mac-b'], 'read in full without it: dropped');
  // 投影把留着的网关都交给撤权，哪怕 B2 这次没读全。
  const [row] = projectResources({ members: f.members, friends: f.friends, reads: { ...read(listing(), none({ truncated: true })), 'mac-a': { resourceGrants: { grants: [grantOf()] } } },
    noticeGateways: new Map([[key, new Set(['mac-b', 'mac-b2'])]]) }).friends.find(one => one.key === `person:${PAL}`).out.session;
  assert.deepEqual([row.status, row.raw.noticeGateways], ['active', ['mac-b', 'mac-b2']]);
});

test('v2 retract reports each gateway whose notice was taken back (onRetracted), not one that failed', async () => {
  const f = four({ replies: { 'mac-b sessions.unannounce': { grantId: GRANT, state: 'retracted' }, 'mac-b2 sessions.unannounce': refused('service_unavailable', '发不出去') } });
  const retracted = [];
  sessions.retract({ members: f.members, grant: { ...grantOf(), v: 2, noticeGateways: ['mac-b', 'mac-b2'] }, onRetracted: id => retracted.push(id) }, f.ask);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([f.asked.filter(([, type]) => type === 'sessions.unannounce').map(([id]) => id), retracted], [['mac-b', 'mac-b2'], ['mac-b']]);
});

test('the write behind the form: a refusal (effects none) from the holder fails it with the reason so the form can show it and keep the draft; no answer keeps it 结果待确认 on its own requestId, never told as failed', async () => {
  const sent = [], replies = [Object.assign(new Error('持有机拒绝：这个会话已归档'), { refused: true, remote: true, code: 'invalid_state' }), new Error('模块没有回应')];
  const writes = createWrites({ members: [{ id: 'mac-a' }], onChange() {},
    ask: async (m, operation, input) => { sent.push({ machine: m.id, operation, input }); throw replies.shift(); } });
  const refused = await writes.submit({ operation: 'sessions.grant', member: { id: 'mac-a' }, input: { subject: { kind: 'rootAuthor', key: PAL } }, autoRetry: true });
  assert.deepEqual([refused.pending.state, refused.pending.error], ['failed', '持有机拒绝：这个会话已归档']);
  const unknown = await writes.submit({ operation: 'sessions.grant', member: { id: 'mac-a' }, input: { subject: { kind: 'rootAuthor', key: PAL } }, autoRetry: true });
  assert.equal(unknown.pending.state, 'pending');
  assert.equal(sent[1].input.requestId, unknown.pending.requestId, 'the original requestId is kept for retry and lookup');
  assert.notEqual(sent[0].input.requestId, sent[1].input.requestId);
  assert.match(writeNote(unknown), /^结果待确认/);
  assert.deepEqual(writes.all().map(one => one.pending.requestId), [unknown.pending.requestId], 'only the unknown one is still tracked');
});
