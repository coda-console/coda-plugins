// 群内多跳隧道的纯路由（lib/v2/group-routing.mjs）：节点是一个人的一台机器。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GROUP_NEIGHBORS_KIND, nodeKey } from '../../../plugins/friend-chat/lib/v2/group-events.mjs';
import { buildGroupGraph, edgeKey, findShortestGroupRoute, isReroutableTunnelError, routeKey } from '../../../plugins/friend-chat/lib/v2/group-routing.mjs';
import { GROUP, key } from './group-v2-fixtures.mjs';

const TERM = '1'.repeat(64);
// 名字 → 节点 { author, machine }；作者的字典序就是名字表里的顺序。
const NAMES = ['S', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'T'];
const N = Object.fromEntries(NAMES.map((name, i) => [name, { author: key(0x10 + i), machine: key(0x90 + i) }]));
const names = route => route?.map(node => NAMES.find(name => N[name].author === node.author)), keyOf = name => nodeKey(N[name]);

/** 群状态：`peers` 是 名字 → 它当前快照里列出的邻居名；`left` 是已不在籍的，`records` 覆写快照字段。 */
function groupState(peers, { left = [], records = {} } = {}) {
  const all = [...new Set([...Object.keys(peers), ...Object.values(peers).flat()])];
  return {
    members: all.filter(name => !left.includes(name)).map(name => ({ author: N[name].author })),
    neighbors: Object.entries(peers).map(([name, list]) => ({
      author: N[name].author, kind: GROUP_NEIGHBORS_KIND, id: `${GROUP}/neighbors/${N[name].machine}`, cert: { key: N[name].machine },
      body: { v: 2, group: GROUP, type: 'neighbors', termHash: TERM, peers: list.map(one => N[one]) }, ...records[name] })),
  };
}
const friend = (name, extra) => ({ node: `link:${name}`, author: N[name].author, machine: N[name].machine, bound: true, certified: true, ...extra });
const graphOf = (peers, { friends = ['A', 'B', 'C', 'T'].map(name => friend(name)), blocked = new Set(), ...options } = {}) =>
  buildGroupGraph({ groupState: groupState(peers, options), selfAuthor: N.S.author, selfMachine: N.S.machine, friends, blocked });
const edgesOf = graph => [...graph.adjacency].flatMap(([u, list]) => list.filter(v => u < v).map(v => names([graph.nodes.get(u), graph.nodes.get(v)]).join('-'))).sort();
const routeOf = (graph, target, options) => names(findShortestGroupRoute({ graph, targetAuthor: N[target].author, ...options })?.fullRoute);

test('建图：只认双向邻居；单边公布不建边；拉黑、不在籍、机器公钥不合法的不进图；一人多台就是多个节点', () => {
  const graph = graphOf({ S: ['A', 'B'], A: ['S', 'B', 'C'], B: ['S'], C: ['A', 'D'], D: ['C', 'E'], E: ['D'] });
  // A 列了 B、B 没列 A：不建边。
  assert.deepEqual(edgesOf(graph), ['A-C', 'C-D', 'D-E', 'S-A', 'S-B']);
  assert.deepEqual(graph.self, N.S);
  // C 被拉黑个人公钥、D 被拉黑机器钥匙、E 不在籍、F 的机器公钥不合法：都不进图，连带的边也没有。
  const peers = { S: ['A'], A: ['S', 'C', 'D', 'E', 'F'], C: ['A'], D: ['A'], E: ['A'], F: ['A'] };
  const pruned = graphOf(peers, { blocked: new Set([N.C.author, N.D.machine]), left: ['E'], records: { F: { cert: { key: 'nope' } } } });
  assert.deepEqual(names([...pruned.nodes.values()]).sort(), ['A', 'S']);
  assert.deepEqual(edgesOf(pruned), ['S-A']);
  // 本人不在籍：没有 self，到不了任何人。本机还没签出快照时只有自己这个节点。
  assert.equal(graphOf({ S: ['A'], A: ['S'] }, { left: ['S'] }).self, null);
  const bare = buildGroupGraph({ groupState: groupState({ S: ['A'], A: ['S'] }), selfAuthor: N.S.author, selfMachine: key(0xfe), friends: [friend('A')] });
  assert.deepEqual([bare.self.machine, bare.adjacency.get(nodeKey(bare.self))], [key(0xfe), []]);

  // T 另有一台 T2 只和 B 相连：到 T 取最近的一台，指明机器就只到那台。
  const T2 = { author: N.T.author, machine: key(0xee) }, state = groupState({ S: ['A', 'B'], A: ['S', 'C'], B: ['S'], C: ['A', 'T'], T: ['C'] });
  state.neighbors.find(one => one.author === N.B.author).body.peers.push(T2);
  state.neighbors.push({ ...state.neighbors.at(-1), author: T2.author, cert: { key: T2.machine }, body: { peers: [N.B] } });
  const two = buildGroupGraph({ groupState: state, selfAuthor: N.S.author, selfMachine: N.S.machine, friends: [friend('A'), friend('B')] });
  assert.deepEqual(findShortestGroupRoute({ graph: two, targetAuthor: N.T.author }).route, [N.B, T2]);
  assert.deepEqual(findShortestGroupRoute({ graph: two, targetAuthor: N.T.author, targetMachine: N.T.machine }).route, [N.A, N.C, N.T]);
  assert.equal(findShortestGroupRoute({ graph: two, targetAuthor: N.T.author, targetMachine: key(0xef) }), null);
});

test('第一跳：须是实际绑定的直连好友；对方 24h 证书过期照样能当中继，冲突、换了机器、拉黑或不是好友的不行', () => {
  const peers = { S: ['A', 'B', 'C', 'D'], A: ['S'], B: ['S'], C: ['S'], D: ['S'] };
  const friends = [
    // A：证书过期（bound: false），绑定作者照给。
    friend('A', { bound: false }),
    // B：绑定冲突。
    friend('B', { conflict: true }),
    // C：好友表里是另一台机器。
    friend('C', { machine: key(0xfd) }),
    // D：只给 bindingAuthor。
    { node: 'link:D', bindingAuthor: N.D.author, author: null, machine: N.D.machine, bound: false },
  ];
  assert.deepEqual(edgesOf(graphOf(peers, { friends })), ['S-A', 'S-D']);
  // 好友条目的机器钥匙被拉黑：不当第一跳。
  assert.deepEqual(edgesOf(graphOf(peers, { friends, blocked: new Set([key(0xfd), N.D.machine]) })), ['S-A']);
  // 不是好友：互为邻居也不连。
  assert.deepEqual(edgesOf(graphOf(peers, { friends: [] })), []);
  // 非本机的边不看本机好友表。
  assert.deepEqual(edgesOf(graphOf({ S: ['A'], A: ['S', 'E'], E: ['A'] }, { friends: [friend('A')] })), ['A-E', 'S-A']);
});

test('确定性 BFS：最短路优先、直连优先、同长按作者字典序；至多 6 条边，7 条边不可达', () => {
  const diamond = graphOf({ S: ['B', 'A'], A: ['S', 'T'], B: ['S', 'T'], T: ['A', 'B'] });
  assert.deepEqual(routeOf(diamond, 'T'), ['S', 'A', 'T']);
  const found = findShortestGroupRoute({ graph: diamond, targetAuthor: N.T.author });
  assert.deepEqual(found.route, [N.A, N.T]);
  assert.deepEqual(found.fullRoute, [N.S, N.A, N.T]);
  // 直连 1 跳优先于经 A。
  assert.deepEqual(routeOf(graphOf({ S: ['A', 'T'], A: ['S', 'T'], T: ['A', 'S'] }), 'T'), ['S', 'T']);
  // 短路优先于字典序小的长路：S-A-C-T 与 S-B-T。
  assert.deepEqual(routeOf(graphOf({ S: ['A', 'B'], A: ['S', 'C'], C: ['A', 'T'], B: ['S', 'T'], T: ['B', 'C'] }), 'T'), ['S', 'B', 'T']);

  // 一条链 S-A-B-C-D-E-F-G：到 F 是 6 条边，到 G 是 7 条边。
  const line = ['S', 'A', 'B', 'C', 'D', 'E', 'F', 'G'];
  const chain = graphOf(Object.fromEntries(line.map((name, i) => [name, [line[i - 1], line[i + 1]].filter(Boolean)])));
  assert.deepEqual(routeOf(chain, 'F'), ['S', 'A', 'B', 'C', 'D', 'E', 'F']);
  assert.equal(routeOf(chain, 'G'), undefined);
  assert.equal(routeOf(chain, 'C', { maxEdges: 2 }), undefined);
  // 到自己、到不在图里的：null。
  assert.equal(findShortestGroupRoute({ graph: chain, targetAuthor: N.S.author }), null);
  assert.equal(findShortestGroupRoute({ graph: chain, targetAuthor: N.H.author }), null);
});

test('排除断边后重选下一条路；可换路与不可换路的错误', () => {
  const graph = graphOf({ S: ['A', 'B'], A: ['S', 'T'], B: ['S', 'T'], T: ['A', 'B'] });
  assert.deepEqual(routeOf(graph, 'T', { excludedEdges: new Set([edgeKey(keyOf('T'), keyOf('A'))]) }), ['S', 'B', 'T']);
  assert.equal(routeOf(graph, 'T', { excludedEdges: new Set([edgeKey(keyOf('A'), keyOf('T')), edgeKey(keyOf('S'), keyOf('B'))]) }), undefined);
  // 排除整条已试过的路径：S-A-B-T 与 S-C-B-T 共用健康边 B-T，跳过前者就选后者；两条都跳过且没有更长的路就不可达。
  const shared = graphOf({ S: ['A', 'C'], A: ['S', 'B'], C: ['S', 'B'], B: ['A', 'C', 'T'], T: ['B'] }, { friends: ['A', 'C'].map(name => friend(name)) });
  const first = findShortestGroupRoute({ graph: shared, targetAuthor: N.T.author });
  assert.deepEqual(names(first.fullRoute), ['S', 'A', 'B', 'T']);
  assert.deepEqual(routeOf(shared, 'T', { excludedRoutes: new Set([routeKey(first.fullRoute)]) }), ['S', 'C', 'B', 'T']);
  const both = new Set([routeKey(first.fullRoute), routeKey([N.S, N.C, N.B, N.T])]);
  assert.equal(routeOf(shared, 'T', { excludedRoutes: both }), undefined);
  // 跳过最短的那条后，更长的简单路径也照样按长度、字典序选出（至多 6 条边）。
  const longer = graphOf({ S: ['A', 'C'], A: ['S', 'T', 'D'], D: ['A', 'C'], C: ['S', 'D'], T: ['A'] }, { friends: ['A', 'C'].map(name => friend(name)) });
  assert.deepEqual(routeOf(longer, 'T', { excludedRoutes: new Set([routeKey([N.S, N.A, N.T])]) }), ['S', 'C', 'D', 'A', 'T']);
  for (const code of ['next_unavailable', 'opening_timeout', 'hop_error', 'busy']) {
    assert.equal(isReroutableTunnelError({ code, effects: 'none' }), true, code);
    // 没明确 effects: 'none'（目标可能已被触发）的一律不换路。
    for (const effects of ['unknown', 'some', undefined]) assert.equal(isReroutableTunnelError({ code, effects }), false, `${code} ${effects}`);
  }
  for (const code of ['denied', 'blocked', 'endpoint_unavailable', 'invalid_opening', 'no_cert', 'aborted', 'forbidden', undefined]) assert.equal(isReroutableTunnelError({ code, effects: 'none' }), false, code);
  assert.equal(isReroutableTunnelError(null), false);
});
