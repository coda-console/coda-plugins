import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nodeKey } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { buildGroupGraph, edgeKey, findShortestGroupRoute, isReroutableTunnelError, routeKey } from '../../../plugins/friend-chat/lib/group-routing.mjs';
import { key } from './group-fixtures.mjs';

const N = Object.fromEntries([...'SABCDEFGT'].map((name, i) => [name, { author: key(0x10 + i), machine: key(0x90 + i) }]));
const keyOf = name => nodeKey(N[name]);
const friend = (name, extra) => ({ node: `link:${name}`, author: N[name].author, machine: N[name].machine, bound: true, certified: true, ...extra });
const named = new Map(Object.entries(N).map(([name, node]) => [nodeKey(node), name]));

function graphOf(peers, { left = [], blocked = [], friends = [...'ABCT'].map(name => friend(name)) } = {}) {
  return buildGroupGraph({
    groupState: {
      members: Object.keys(peers).filter(name => !left.includes(name)).map(name => ({ author: N[name].author })),
      neighbors: Object.entries(peers).map(([name, others]) => ({
        author: N[name].author, cert: { key: N[name].machine }, body: { peers: [...others].map(one => N[one]) },
      })),
    },
    selfAuthor: N.S.author, selfMachine: N.S.machine, friends, blocked: new Set(blocked),
  });
}

const peers = { S: 'A', A: 'ST', T: 'A' };
const diamond = { S: 'BA', A: 'ST', B: 'ST', T: 'AB' };
const line = { S: 'A', A: 'SB', B: 'AC', C: 'BD', D: 'CE', E: 'DF', F: 'EG', G: 'F' };
const shared = { S: 'AC', A: 'SB', C: 'SB', B: 'ACT', T: 'B' };
const route = (graph, targetAuthor, options) => findShortestGroupRoute({ graph, targetAuthor, ...options })?.fullRoute;
for (const [name, graph, target, expected, options] of [
  ['只认双向声明', graphOf({ ...peers, T: '' }), 'T', null],
  ['中继须在籍', graphOf(peers, { left: ['A'] }), 'T', null],
  ['不经过被拉黑的机器', graphOf(peers, { blocked: [N.A.machine] }), 'T', null],
  ['首跳必须是绑定的好友机器', graphOf(peers, { friends: [friend('A', { machine: N.B.machine })] }), 'T', null],
  ['绑定冲突不能作首跳', graphOf(peers, { friends: [friend('A', { conflict: true })] }), 'T', null],
  ['首跳证书过期后有效绑定仍可中继', graphOf(peers, { friends: [friend('A', { author: null, bindingAuthor: N.A.author, bound: false })] }), 'T', 'SAT'],
  ['最短路优先', graphOf({ S: 'AB', A: 'SC', B: 'ST', C: 'AT', T: 'BC' }), 'T', 'SBT'],
  ['等长路径按公钥决定', graphOf(diamond), 'T', 'SAT'],
  ['最多六跳', graphOf(line), 'F', 'SABCDEF'],
  ['七跳不可达', graphOf(line), 'G', null],
  ['排除断边后走其他路', graphOf(diamond), 'T', 'SBT', { excludedEdges: new Set([edgeKey(keyOf('A'), keyOf('T'))]) }],
  ['排除整条路时保留共享的好边', graphOf(shared), 'T', 'SCBT', { excludedRoutes: new Set([routeKey([N.S, N.A, N.B, N.T])]) }],
]) {
  test(`选路：${name}`, () => {
    const found = route(graph, N[target].author, options);
    assert.equal(found?.map(node => named.get(nodeKey(node))).join('') ?? null, expected);
  });
}

test('附件可选本人最近的机器，指定签发机器时只去那一台', () => {
  const old = N.T, other = { author: old.author, machine: key(0xee) };
  const state = {
    members: [N.S, N.A, N.B, old],
    neighbors: [[N.S, [N.A, other]], [N.A, [N.S, old]], [old, [N.A]], [other, [N.S]]]
      .map(([one, peers]) => ({ author: one.author, cert: { key: one.machine }, body: { peers } })),
  };
  const graph = buildGroupGraph({ groupState: state, selfAuthor: N.S.author, selfMachine: N.S.machine, friends: [friend('A'), friend('T', { machine: other.machine })] });
  assert.deepEqual(route(graph, old.author), [N.S, other]);
  assert.deepEqual(route(graph, old.author, { targetMachine: old.machine }), [N.S, N.A, old]);
  assert.deepEqual(route(graph, old.author, { targetMachine: other.machine }), [N.S, other]);
  assert.equal(route(graph, old.author, { targetMachine: N.S.machine }), undefined);
});

for (const [error, retry] of [
  [{ code: 'next_unavailable', effects: 'none' }, true],
  [{ code: 'busy', effects: 'none' }, true],
  [{ code: 'denied', effects: 'none' }, false],
  [{ code: 'hop_error', effects: 'unknown' }, false],
  [{ code: 'opening_timeout' }, false],
]) {
  test(`换路：${error.code} / ${error.effects ?? '无回执'}`, () => assert.equal(isReroutableTunnelError(error), retry));
}
