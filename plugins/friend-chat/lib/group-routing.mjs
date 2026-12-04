// 群内多跳隧道的纯路由（无 I/O）：按各活跃成员当前任期的邻居快照建双向邻接图，确定性地求最短简单源路由（可排除断边与已试过的整条路径）。
// - 节点是钉死的 `{ author, machine }`：同一作者换了机器，旧边不认；
// - 边只在双方的快照互相列出对方时才有（单边公布不建边）；
// - 本机出发的第一跳另须是本机 Accord 里实际绑定的直连好友（机器一致、无冲突、未拉黑；对方 24h 证书过期照样算）。
import { isAuthor } from '@coda-console/protocol/accord';
import { signerOf } from './group-events.mjs';

export const MAX_ROUTE_EDGES = 6;
// 换一条路可能就通的失败；其余（denied、blocked、endpoint_unavailable、invalid_opening、no_cert、aborted、forbidden 等）立即停止。
const REROUTABLE = new Set(['next_unavailable', 'opening_timeout', 'hop_error', 'busy']);

/** 无向边的键：两端作者排序后用 `\0` 连接。 */
export const edgeKey = (a, b) => [a, b].sort().join('\0');

const blockedNode = (blocked, node) => blocked.has(node.author) || blocked.has(node.machine);

/**
 * `node` 是本机 Accord `status.friends` 里一条实际绑定的直连好友：绑定作者（`bindingAuthor`，没有时取 `author`）与机器一致、
 * 不冲突、个人公钥与机器钥匙都没拉黑。不看 24h 证书此刻是否有效。
 */
export const boundFriend = (friends, blocked, node) => !blockedNode(blocked, node) && friends.some(f => (f.bindingAuthor ?? f.author) === node.author
  && f.machine === node.machine && f.conflict !== true && !blocked.has(f.machine) && !(f.author && blocked.has(f.author)));

/**
 * 群的双向邻接图：`{ self, nodes: Map<author, { author, machine }>, adjacency: Map<author, author[]（字典序）> }`。
 * `groupState`：`{ members: [{ author, machine, active, termHash }], neighbors: { [author]: 邻居快照原件 } }`（已验签入账的）；
 * `friends`：本机 Accord 的 `status.friends`；`blocked`：拉黑的公钥集合。
 */
export function buildGroupGraph({ groupState, selfAuthor, selfMachine, friends = [], blocked = new Set() }) {
  const nodes = new Map(), peers = new Map(), adjacency = new Map();
  for (const one of groupState?.members ?? []) {
    if (one?.active !== true || !isAuthor(one.author) || !isAuthor(one.machine) || blockedNode(blocked, one) || nodes.has(one.author)) continue;
    nodes.set(one.author, { author: one.author, machine: one.machine });
    const record = groupState.neighbors?.[one.author];
    const current = record?.author === one.author && signerOf(record) === one.machine && record.body?.termHash === one.termHash && Array.isArray(record.body.peers);
    peers.set(one.author, new Set(current ? record.body.peers : []));
  }
  const self = nodes.get(selfAuthor)?.machine === selfMachine ? nodes.get(selfAuthor) : null;
  for (const author of nodes.keys()) adjacency.set(author, []);
  for (const [u, list] of peers) {
    for (const v of list) {
      if (u >= v || !nodes.has(v) || !peers.get(v).has(u)) continue;
      // 本机出发的边只连实际绑定的直连好友。
      const other = u === selfAuthor ? v : v === selfAuthor ? u : null;
      if (other !== null && (!self || !boundFriend(friends, blocked, nodes.get(other)))) continue;
      adjacency.get(u).push(v);
      adjacency.get(v).push(u);
    }
  }
  for (const list of adjacency.values()) list.sort();
  return { self, nodes, adjacency };
}

/** 一条完整路径 `[self, hop1, ..., target]` 的签名：各节点作者按序用 `\0` 连接。 */
export const routeKey = fullRoute => fullRoute.map(node => node.author).join('\0');

/**
 * 从本机到 `targetAuthor` 的确定性最短简单路径：边数最少者优先，同长按途经作者逐个字典序比较取最小（与按字典序遍历邻居的 BFS 结果一致）；
 * 至多 `maxEdges` 条边，不走 `excludedEdges`（edgeKey）里的边，跳过签名在 `excludedRoutes`（routeKey）里的整条路径。
 * 给 `{ route: [hop1, ..., target], fullRoute: [self, hop1, ..., target] }`（节点都是 `{ author, machine }`），不可达给 null。
 */
export function findShortestGroupRoute({ graph, selfAuthor, targetAuthor, maxEdges = MAX_ROUTE_EDGES, excludedEdges = new Set(), excludedRoutes = new Set() }) {
  if (!graph.self || graph.self.author !== selfAuthor || !graph.nodes.has(targetAuthor) || targetAuthor === selfAuthor) return null;
  const usable = (u, v) => !excludedEdges.has(edgeKey(u, v));
  // 各节点到目标的边数（只走可用边），用来剪掉凑不够步数到达目标的分支。
  const distance = new Map([[targetAuthor, 0]]);
  for (let frontier = [targetAuthor], depth = 1; depth <= maxEdges && frontier.length; depth++) {
    const next = [];
    for (const u of frontier) for (const v of graph.adjacency.get(u)) if (!distance.has(v) && usable(u, v)) { distance.set(v, depth); next.push(v); }
    frontier = next;
  }
  if (!distance.has(selfAuthor)) return null;
  // 按边数从小到大逐层加深，邻居按字典序深搜，第一条不在 excludedRoutes 里的就是答案。
  const path = [selfAuthor];
  const search = budget => {
    const u = path.at(-1);
    if (u === targetAuthor) return !excludedRoutes.has(path.join('\0'));
    for (const v of graph.adjacency.get(u)) {
      if (path.includes(v) || !usable(u, v) || !(distance.get(v) <= budget - 1)) continue;
      path.push(v);
      if (search(budget - 1)) return true;
      path.pop();
    }
    return false;
  };
  for (let edges = distance.get(selfAuthor); edges <= maxEdges; edges++) {
    if (search(edges)) {
      const fullRoute = path.map(author => graph.nodes.get(author));
      return { route: fullRoute.slice(1), fullRoute };
    }
  }
  return null;
}

/**
 * 隧道拨号失败换一条路可能就通（`next_unavailable`、`opening_timeout`、`hop_error`、`busy`），且宿主明确标了 `effects: 'none'`
 * （目标端点没被触发）；`unknown`、`some` 或没标的一律不换路，免得重复触发目标的 handle。
 */
export const isReroutableTunnelError = error => error?.effects === 'none' && REROUTABLE.has(error.code);
