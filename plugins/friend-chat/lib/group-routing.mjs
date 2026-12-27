// 群内多跳隧道的纯路由（无 I/O）：按在籍的人各台机器的邻居快照建双向邻接图，确定性地求最短简单源路由（可排除断边与已试过的整条路径）。
// - 节点是一个人的一台机器 `{ author, machine }`，一人多台就是多个节点，各签各的快照；键是 `作者/机器`（nodeKey）；
// - 边只在双方的快照互相列出对方时才有（单边公布不建边）；
// - 本机出发的第一跳另须是本机 Accord 里实际绑定的直连好友（机器一致、无冲突、未拉黑；对方 24h 证书过期照样算）。
import { isAuthor } from '@coda-console/protocol/accord';
import { nodeKey, signerOf } from './group-events.mjs';

export const MAX_ROUTE_EDGES = 6;
// 换一条路可能就通的失败；其余（denied、blocked、endpoint_unavailable、invalid_opening、no_cert、aborted、forbidden 等）立即停止。
const REROUTABLE = new Set(['next_unavailable', 'opening_timeout', 'hop_error', 'busy']);

/** 无向边的键：两端节点键排序后用 `\0` 连接。 */
export const edgeKey = (a, b) => [a, b].sort().join('\0');

const blockedNode = (blocked, node) => blocked.has(node.author) || blocked.has(node.machine);

/**
 * `node` 是本机 Accord `status.friends` 里一条实际绑定的直连好友：绑定作者（`bindingAuthor`，没有时取 `author`）与机器一致、
 * 不冲突、个人公钥与机器钥匙都没拉黑。不看 24h 证书此刻是否有效。
 */
export const boundFriend = (friends, blocked, node) => !blockedNode(blocked, node) && friends.some(f => (f.bindingAuthor ?? f.author) === node.author
  && f.machine === node.machine && f.conflict !== true && !blocked.has(f.machine) && !(f.author && blocked.has(f.author)));

/**
 * 群的双向邻接图：`{ self, nodes: Map<节点键, { author, machine }>, adjacency: Map<节点键, 节点键[]（字典序）> }`。
 * `groupState`：`{ members: [{ author }], neighbors: 各台机器的邻居快照原件[] }`（已验签入账、都属于在籍的一期）；
 * `friends`：本机 Accord 的 `status.friends`；`blocked`：拉黑的公钥集合。
 */
export function buildGroupGraph({ groupState, selfAuthor, selfMachine, friends = [], blocked = new Set() }) {
  const nodes = new Map(), peers = new Map(), adjacency = new Map(), members = new Set((groupState?.members ?? []).map(one => one.author));
  const add = (node, list) => {
    if (!members.has(node.author) || !isAuthor(node.author) || !isAuthor(node.machine) || blockedNode(blocked, node)) return;
    nodes.set(nodeKey(node), node);
    peers.set(nodeKey(node), new Set(list));
  };
  if (selfAuthor && selfMachine) add({ author: selfAuthor, machine: selfMachine }, []);
  for (const record of groupState?.neighbors ?? []) add({ author: record.author, machine: signerOf(record) }, record.body.peers.map(nodeKey));
  const selfKey = selfAuthor && selfMachine ? nodeKey({ author: selfAuthor, machine: selfMachine }) : null, self = nodes.get(selfKey) ?? null;
  for (const key of nodes.keys()) adjacency.set(key, []);
  for (const [u, list] of peers) {
    for (const v of list) {
      if (u >= v || !nodes.has(v) || !peers.get(v).has(u)) continue;
      // 本机出发的边只连实际绑定的直连好友。
      const other = u === selfKey ? v : v === selfKey ? u : null;
      if (other !== null && !boundFriend(friends, blocked, nodes.get(other))) continue;
      adjacency.get(u).push(v);
      adjacency.get(v).push(u);
    }
  }
  for (const list of adjacency.values()) list.sort();
  return { self, nodes, adjacency };
}

/** 一条完整路径 `[self, hop1, ..., target]` 的签名：各节点键按序用 `\0` 连接。 */
export const routeKey = fullRoute => fullRoute.map(nodeKey).join('\0');

/**
 * 从本机到 `targetAuthor`（给了 `targetMachine` 就只到这一台，否则到他最近的一台）的确定性最短简单路径：边数最少者优先，同长按途经节点键逐个字典序比较取最小；
 * 至多 `maxEdges` 条边，不走 `excludedEdges`（edgeKey）里的边，跳过签名在 `excludedRoutes`（routeKey）里的整条路径。
 * 给 `{ route: [hop1, ..., target], fullRoute: [self, hop1, ..., target] }`（节点都是 `{ author, machine }`），不可达给 null。
 */
export function findShortestGroupRoute({ graph, targetAuthor, targetMachine, maxEdges = MAX_ROUTE_EDGES, excludedEdges = new Set(), excludedRoutes = new Set() }) {
  if (!graph.self || targetAuthor === graph.self.author) return null;
  const start = nodeKey(graph.self), targets = new Set([...graph.nodes].filter(([, node]) => node.author === targetAuthor && (targetMachine === undefined || node.machine === targetMachine)).map(([key]) => key));
  const usable = (u, v) => !excludedEdges.has(edgeKey(u, v));
  // 各节点到目标的边数（只走可用边），用来剪掉凑不够步数到达目标的分支。
  const distance = new Map([...targets].map(key => [key, 0]));
  for (let frontier = [...targets], depth = 1; depth <= maxEdges && frontier.length; depth++) {
    const next = [];
    for (const u of frontier) for (const v of graph.adjacency.get(u)) if (!distance.has(v) && usable(u, v)) { distance.set(v, depth); next.push(v); }
    frontier = next;
  }
  if (!distance.has(start)) return null;
  // 按边数从小到大逐层加深，邻居按字典序深搜，第一条不在 excludedRoutes 里的就是答案。
  const path = [start];
  const search = budget => {
    const u = path.at(-1);
    if (targets.has(u)) return !excludedRoutes.has(path.join('\0'));
    for (const v of graph.adjacency.get(u)) {
      if (path.includes(v) || !usable(u, v) || !(distance.get(v) <= budget - 1)) continue;
      path.push(v);
      if (search(budget - 1)) return true;
      path.pop();
    }
    return false;
  };
  for (let edges = distance.get(start); edges <= maxEdges; edges++) {
    if (search(edges)) {
      const fullRoute = path.map(key => graph.nodes.get(key));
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
