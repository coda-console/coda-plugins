// 好友页按成员读数据的纯逻辑：成员列表、按身份归组、按电脑分节。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyEntry, applyOffline, friendSections, identities, listMembers, memberOf, memberTitles, selectGatewayChannel, spaceFriends } from '../../../plugins/friends/lib/view-members.mjs';
import { XS_A, XS_B, titleOf } from '../../helpers/accord-keys.mjs';

const KEY = n => `ed25519:${String(n).repeat(64)}`;
const ME = KEY(1), OTHER_ME = KEY(2), PAL = KEY(3);
const member = (id, over = {}) => ({ id, name: id.toUpperCase(), offline: false, entry: { spec: { author: ME }, status: { certificate: { active: true } } }, author: ME,
  friends: [], loaded: true, ...over });

test('listMembers keeps the view order and drops duplicates and ids that are not strings; nobody is offline until the machine records say so', () => {
  const coda = { machines: [{ id: 'a', name: 'Mac' }, { id: 'a', name: 'dup' }, { name: 'no id' }, { id: 'b' }, { id: 'c', name: 'nas' }] };
  assert.deepEqual(listMembers(coda), [{ id: 'a', name: 'Mac', offline: false }, { id: 'b', name: 'b', offline: false }, { id: 'c', name: 'nas', offline: false }]);
  assert.deepEqual(listMembers({ machine: { id: 'solo', name: 'Solo' } }), [{ id: 'solo', name: 'Solo', offline: false }]);
});

test('a directory entry belongs to the member whose id is its owner, whatever the case; an owner outside the view or missing matches nobody', () => {
  const members = listMembers({ machines: [{ id: 'AbC-1', name: 'Mac' }, { id: 'd2', name: 'nas' }] });
  assert.equal(memberOf(members, 'abc-1'), members[0]);
  assert.equal(memberOf(members, 'D2'), members[1]);
  assert.equal(memberOf(members, 'zzz'), undefined);
  assert.equal(memberOf(members, undefined), undefined);
});

test('applyEntry reads the identity and friends of a record into its member, and a deleted record empties it again', () => {
  const [m] = listMembers({ machines: [{ id: 'a' }] });
  const entry = { owner: 'a', spec: { author: ME }, status: { friends: [{ node: 'n1', author: PAL, bound: true }], certificate: { active: true } } };
  applyEntry(m, entry);
  assert.deepEqual([m.loaded, m.author, m.friends.length, m.entry], [true, ME, 1, entry]);
  applyEntry(m, { owner: 'a', spec: {}, status: {} });
  assert.deepEqual([m.loaded, m.author, m.friends], [true, null, []], 'a record with no identity and no friends is still a record');
  applyEntry(m, null);
  assert.deepEqual([m.loaded, m.author, m.friends, m.entry], [false, null, [], null]);
});

test('applyOffline marks the members whose machine record says offline, says whether anything changed, and treats a machine with no record as online', () => {
  const members = listMembers({ machines: [{ id: 'a' }, { id: 'B' }, { id: 'c' }] });
  assert.equal(applyOffline(members, [{ id: 'a', status: { offline: false } }, { id: 'b', status: { offline: true } }]), true);
  assert.deepEqual(members.map(m => m.offline), [false, true, false]);
  assert.equal(applyOffline(members, [{ id: 'b', status: { offline: true } }]), false, 'nothing changed');
  assert.equal(applyOffline(members, []), true);
  assert.deepEqual(members.map(m => m.offline), [false, false, false]);
});

test('machines of one identity make one group, in view order, whichever machine read first', () => {
  const [one, ...more] = identities([member('a'), member('b')]);
  assert.equal(more.length, 0);
  assert.deepEqual([one.author, one.members.map(m => m.id)], [ME, ['a', 'b']]);
  assert.deepEqual(Object.keys(one).sort(), ['author', 'members', 'signer'], 'no card is merged any more');
  assert.deepEqual(identities([member('b'), member('a')])[0].members.map(m => m.id), ['b', 'a']);
});

test('machines of different identities make one group each, in the order they first appear', () => {
  const found = identities([member('a'), member('b', { author: OTHER_ME }), member('c')]);
  assert.deepEqual(found.map(i => [i.author, i.members.map(m => m.id)]), [[ME, ['a', 'c']], [OTHER_ME, ['b']]]);
});

test('machines that are unread, or have no identity, do not join the others', () => {
  const none = member('n', { author: null, entry: { spec: {}, status: { certificate: null } } });
  assert.deepEqual(identities([member('a', { loaded: false }), none]).map(i => [i.author, i.members.map(m => m.id)]), [[null, ['n']]]);
});

test('a member without a record gets no section and takes no part in the grouping or the titles', () => {
  const sections = friendSections([member('a', { loaded: false, entry: null, author: null }), member('b')]);
  assert.deepEqual(sections.map(s => [s.member.id, s.title]), [['b', 'B']], 'the title still follows the number of members in the view');
});

test('the signer is the first machine of the identity whose certificate can sign, else the first', () => {
  const stale = { spec: { author: ME }, status: { certificate: { active: false } } };
  const a = member('a', { entry: stale }), b = member('b'), c = member('c');
  assert.equal(identities([a, b, c])[0].signer.id, 'b');
  assert.equal(identities([c, b, a])[0].signer.id, 'c');
  assert.equal(identities([a, member('d', { entry: stale })])[0].signer.id, 'a');
});

test('each machine gets its own section, in view order, with its own friends; the same friend on two machines shows twice', () => {
  const friend = node => ({ node, author: PAL, bound: true });
  const a = member('a', { friends: [friend('n1')] });
  const b = member('b', { friends: [friend('n1'), { node: 'n2', author: KEY(4) }] });
  const lonely = member('c');
  const sections = friendSections([a, b, lonely]);
  assert.deepEqual(sections.map(s => s.title), ['A', 'B', 'C']);
  assert.deepEqual(sections[0].rows.map(r => r.node), ['n1']);
  assert.deepEqual(sections[1].rows.map(r => r.node).sort(), ['n1', 'n2']);
  assert.deepEqual(sections[2].rows, []);
  assert.equal(sections[0].member, a);
  assert.equal(sections[0].rows[0].title, titleOf(PAL, 'n1'), 'titled from the key');
});

test('titles are worked out once for every identity on the page: a friend of one machine collides with the self or a friend of another', () => {
  const a = member('a', { author: XS_A, friends: [{ node: 'n1', author: PAL, bound: true }] }), b = member('b', { author: ME, friends: [{ node: 'n2', author: XS_B, bound: true }] });
  assert.deepEqual(friendSections([a, b]).map(s => s.rows.map(r => r.title)), [[titleOf(PAL)], ['xs #14084']]);
  assert.deepEqual([...memberTitles([a, b])].map(([author, title]) => [author, title]).filter(([, title]) => title.startsWith('xs')), [[XS_A, 'xs #04084'], [XS_B, 'xs #14084']]);
  assert.deepEqual(friendSections([b]).map(s => s.rows.map(r => r.title)), [['xs #4084']], 'alone it needs no extra digits');
  const c = member('c', { author: ME, friends: [{ node: 'n3', author: XS_A, bound: true }, { node: 'n4', author: XS_B, bound: true }] });
  assert.deepEqual(friendSections([c, a])[0].rows.map(r => r.title).sort(), ['xs #04084', 'xs #14084']);
});

test('with a single member there is no section title', () => {
  assert.deepEqual(friendSections([member('a')]).map(s => s.title), [null]);
});

test('an offline member keeps its section with the friends it last wrote and is flagged; the others are not', () => {
  const down = member('b', { offline: true, friends: [{ node: 'x', author: PAL, bound: true }] });
  const sections = friendSections([member('a', { friends: [{ node: 'n1', author: PAL, bound: true }] }), down]);
  assert.deepEqual(sections.map(s => [s.title, s.offline, s.rows.length]), [['A', false, 1], ['B', true, 1]]);
});

test('channels of one author on a machine make one row there; the same friend on another machine is still its own row in its own section', () => {
  const two = [{ node: 'link:1', author: PAL, bound: true, updatedAt: 1 }, { node: 'node:p', author: PAL, bound: true, updatedAt: 2 }];
  const sections = friendSections([member('a', { friends: two }), member('b', { friends: [two[0]] })]);
  assert.deepEqual(sections.map(s => s.rows.map(r => [r.node, r.channels.map(c => c.node)])), [[['node:p', ['node:p', 'link:1']]], [['link:1', ['link:1']]]]);
});

// ---- 全空间好友读模型与选网关 ----

const SELF_B = KEY(5), PAL2 = KEY(6);
const cert = (node, over = {}) => ({ node, author: PAL, bound: true, certified: true, scope: 'full', peerNode: `peer-${node}`, machine: 'pm', updatedAt: 10, ...over });
const kindsOf = list => list.map(f => [f.identityKind, f.rootAuthor, f.memberId, f.connections.map(c => `${c.memberId}/${c.node}`)]);

test('healthy certified channels of one root author on several machines make one person, each channel keeping its own routing metadata', () => {
  const a = member('a', { friends: [cert('n1', { updatedAt: 5 })] });
  const b = member('b', { author: SELF_B, friends: [cert('n2', { scope: 'chat', updatedAt: 9 })] });
  const [pal, ...rest] = spaceFriends([a, b]);
  assert.equal(rest.length, 0);
  assert.deepEqual([pal.identityKind, pal.rootAuthor, pal.title, pal.online], ['person', PAL, titleOf(PAL), true]);
  assert.deepEqual(pal.connections, [
    { memberId: 'b', memberTitle: 'B', offline: false, selfAuthor: SELF_B, node: 'n2', scope: 'chat', peerNode: 'peer-n2', peerMachine: 'pm', renewalPending: false, status: 'bound', certified: true, updatedAt: 9, conflict: false },
    { memberId: 'a', memberTitle: 'A', offline: false, selfAuthor: ME, node: 'n1', scope: 'full', peerNode: 'peer-n1', peerMachine: 'pm', renewalPending: false, status: 'bound', certified: true, updatedAt: 5, conflict: false },
  ]);
  assert.deepEqual(pal.removal, [{ memberId: 'a', nodes: ['n1'] }, { memberId: 'b', nodes: ['n2'] }], 'per-machine removal list in view order');
});

test('a conflict of the root author on one machine is kept apart in the connections and never takes down its healthy channel on another', () => {
  const a = member('a', { friends: [cert('bad', { conflict: true, updatedAt: 99 })] }), b = member('b', { friends: [cert('good')] });
  const [pal, ...rest] = spaceFriends([a, b]);
  assert.equal(rest.length, 0);
  assert.deepEqual(pal.connections.map(c => [c.memberId, c.node, c.status, c.conflict]), [['b', 'good', 'bound', false], ['a', 'bad', 'conflict', true]]);
  assert.equal(pal.online, true);
  assert.deepEqual(pal.removal, [{ memberId: 'a', nodes: ['bad'] }, { memberId: 'b', nodes: ['good'] }]);
  const picked = selectGatewayChannel(pal, { recentSuccessMemberIds: ['a'] });
  assert.deepEqual([picked.channel.memberId, picked.channel.node, picked.fallbacks, picked.reason], ['b', 'good', [], null]);
});

test('a conflict that is not certified or not bound keeps to its own machine and stays out of the person and its removal list', () => {
  const a = member('a', { friends: [cert('good')] });
  const b = member('b', { friends: [cert('bare', { conflict: true, certified: false }), cert('wait', { conflict: true, bound: false })] });
  const list = spaceFriends([a, b]);
  assert.deepEqual(kindsOf(list), [['person', PAL, null, ['a/good']], ['machine', null, 'b', ['b/bare', 'b/wait']]]);
  assert.deepEqual(list[0].removal, [{ memberId: 'a', nodes: ['good'] }]);
  assert.deepEqual(list[1].removal, [{ memberId: 'b', nodes: ['bare', 'wait'] }]);
  assert.equal(selectGatewayChannel(list[1]).channel, null);
});

test('a conflict with no healthy channel of its author anywhere stays a single-machine entry', () => {
  assert.deepEqual(kindsOf(spaceFriends([member('a', { friends: [cert('bad', { conflict: true })] })])), [['machine', null, 'a', ['a/bad']]]);
});

test('bare machine bindings, pending, lapsed or missing certificates and channels without a key never join a person; each stays with the machine it came in on', () => {
  const a = member('a', { friends: [cert('ok'), cert('bare', { certified: null }), cert('lapsed', { certified: false }), cert('wait', { bound: false })] });
  const b = member('b', { friends: [cert('bare', { certified: false }), { node: 'x', bound: true, certified: true }, { node: 'y', author: 'not-a-key', bound: true, certified: true }] });
  const list = spaceFriends([a, b]);
  assert.deepEqual(kindsOf(list), [
    ['person', PAL, null, ['a/ok']],
    ['machine', null, 'a', ['a/bare', 'a/lapsed', 'a/wait']],
    ['machine', null, 'b', ['b/bare']],
    ['machine', null, 'b', ['b/x']],
    ['machine', null, 'b', ['b/y']],
  ]);
  assert.deepEqual(list.slice(1).map(f => f.online), [false, false, false, false], 'no single-machine entry is a gateway');
  const pending = spaceFriends([member('a', { friends: [{ node: 'p', author: PAL2 }, { node: 'q' }] })]);
  assert.deepEqual(pending.map(f => [f.identityKind, f.author, f.memberId, f.title]), [['pending', PAL2, 'a', titleOf(PAL2)], ['pending', null, 'a', 'q']]);
  for (const entry of list.slice(1)) assert.deepEqual(selectGatewayChannel(entry), { channel: null, fallbacks: [], reason: 'no_usable_channel' }, entry.key);
});

test('the same node on two machines does not merge across them, and unread members take no part', () => {
  const bare = { node: 'same', author: PAL2, bound: true };
  const list = spaceFriends([member('a', { friends: [bare] }), member('b', { friends: [bare] }), member('c', { loaded: false, friends: [cert('n')] })]);
  assert.deepEqual(kindsOf(list), [['machine', null, 'a', ['a/same']], ['machine', null, 'b', ['b/same']]]);
});

test('an offline machine keeps its last snapshot but is no gateway; with every gateway offline there is no online gateway', () => {
  const a = member('a', { offline: true, friends: [cert('n1', { updatedAt: 50 })] }), b = member('b', { friends: [cert('n2', { updatedAt: 1 })] });
  const [pal] = spaceFriends([a, b]);
  assert.deepEqual(pal.connections.map(c => [c.memberId, c.offline]), [['a', true], ['b', false]], 'the offline snapshot is still shown');
  assert.equal(selectGatewayChannel(pal, { recentSuccessMemberIds: ['a'] }).channel.memberId, 'b');
  b.offline = true;
  const [down] = spaceFriends([a, b]);
  assert.equal(down.online, false);
  assert.deepEqual(selectGatewayChannel(down), { channel: null, fallbacks: [], reason: 'no_online_gateway' });
});

test('gateway choice goes recent success, then preferred machine, then freshness, then a stable machine order, and can be held to one self identity', () => {
  const friends = [member('c', { friends: [cert('n3', { updatedAt: 5 })] }), member('a', { friends: [cert('n1', { updatedAt: 5 })] }),
    member('b', { author: SELF_B, friends: [cert('n2', { updatedAt: 9 })] })];
  const [pal] = spaceFriends(friends);
  const order = options => { const { channel, fallbacks } = selectGatewayChannel(pal, options); return [channel, ...fallbacks].map(c => c.memberId); };
  assert.deepEqual(order(), ['b', 'a', 'c'], 'freshest first, ties by machine id');
  assert.deepEqual(order({ recentSuccessMemberIds: ['c', 'a'] }), ['c', 'a', 'b']);
  assert.deepEqual(order({ preferMemberId: 'c' }), ['c', 'b', 'a']);
  assert.deepEqual(order({ recentSuccessMemberIds: ['a'], preferMemberId: 'c' }), ['a', 'c', 'b']);
  assert.deepEqual(order({ selfAuthor: ME }), ['a', 'c']);
  assert.deepEqual(selectGatewayChannel(pal, { selfAuthor: KEY(7) }).reason, 'no_usable_channel');
});

test('a retained machine key cannot route as a person while the personal certificate is inactive', () => {
  const [expired, active] = spaceFriends([
    member('a', { friends: [cert('expired', { bound: false, machine: PAL2 })] }),
    member('b', { friends: [cert('active', { machine: KEY(7) })] }),
  ]);
  assert.equal(expired.rootAuthor, null);
  assert.equal(expired.connections[0].peerMachine, PAL2);
  assert.equal(selectGatewayChannel(expired).reason, 'no_usable_channel');
  assert.deepEqual(active.connections.map(c => c.node), ['active']);
  assert.equal(selectGatewayChannel(active).channel.memberId, 'b');
});
