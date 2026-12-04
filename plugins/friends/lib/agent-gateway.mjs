// 借给好友的 Agent 的借用端（coda#3130）：本机一条 coda/agent-gateway@1 网关记录，把好友借给本机的 Agent 列成目标，六条流经好友通道转到持有机的好友桥。
// 出借端（授权、定向目录、好友桥）在 agent-lending.mjs。
//
// - 网关记录：本插件持有一条（key local，ID 由宿主按插件、种类、key 派生，重启不变），spec 为 {}；`status.catalogRevision` 是当前目录（目标列表）
//   的 sha256 前 32 位，目录变了才换，不含目录正文。
// - 目录：读 Accord 里的 friends/rpc-agents，只取验得过的（受众恰是本机机器钥匙、正文的 grantee 是本机、holder 是签它的作者，见 rpc-format verify），
//   且持有方是此刻已互认、没冲突的好友机器（拉黑的不再有机器钥匙）。每条的每个 agents[] 项一个目标：`id` 由「持有机钥匙 + 授权号」派生的小写 UUID，
//   `location` 是「好友 · 昵称 · Agent 名」（昵称同好友页的公钥展示名，Agent 名取 spec 里字符串类型的 title（空串不用）、没有则字符串的 agent，同出借端的行），
//   只用于展示：不带网络节点 ID（好友表的 node、peerNode 不进目录），超过协议的 200 个字符（按码点计）就截短并以「…」结尾；目标号、路由与借用调用都不依赖它。
//   `spec` 照目录原样（不改它的 title）。至多 500 个，超出的截掉、写日志。
//   每个目标先按 Coda 校验 catalog 结果的同一个 schema（协议包 coda/agent-gateway@1 的 catalog result）单独校验，不合规的跳过、写日志（哪位好友、哪份授权、错在哪），
//   免得一位好友发来的一项让整个目录被 Coda 拒掉。
//   没有 Accord 记录（not_found）才算没有目录；别的读取出错，这一轮作罢：保留上一份目录与去向，不换 revision，写日志，下一轮再算。
//   网关已有的 Accord 变化通知（好友互认、拉黑、移除）与每 15 秒的兜底时重算（Accord 记录的增删改由兜底跟上），目录变了先换内容再写 catalogRevision。
// - 六条流 acp-out、acp-in、project-in、project-out、attachment-in、file-out：按 `target` 在当前目录里找到持有机、授权号、桥记录与通道，找不到 not_found，什么也不开；
//   找到就经本机 Accord 的 friend 流开持有机那条桥记录的同名流，查询串照转、另填这份授权的 `grant`（调用方带不进 grant：参数表不收）；
//   请求体（流式，不整块读进来）、响应体与状态原样转，头照 agent-lending 的 passHeaders（file-out 的 Range 与分段应答的头）；
//   读的一方取消、调用方走了、对端断了，另一头随之放手。出借端的拒绝（如 conflict）原样抛回。
// - Coda 的网关只接本机 Coda 自己（会话配置组件）的调用：宿主给的 `ctx.caller` 查询时恰为 `{ machine: 本机 ID, parent: 本网关记录 }`，开流时恰为
//   `{ machine: 本机 ID }`（Coda 组件以空调用方开流，宿主只补本机 ID；插件带 plugin，客户端带 local 或 device，好友带 friend，别台的 machine 不是本机），
//   本机 ID 取自宿主写回的网关记录的 owner。别的一律 forbidden。
import { createHash } from 'node:crypto';
import { identityTitles } from '@coda-console/protocol/accord';
import { AGENT_GATEWAY_PROTOCOL } from '@coda-console/protocol/protocol';
import { pointProblem } from '@coda-console/protocol/validate';
import { BRIDGE, BRIDGE_STREAMS, WRITES, passHeaders, isClaudeAgent, isAntigravityAgent } from './agent-lending.mjs';
import { statusOf } from './friends.mjs';
import { KIND_AGENTS, isAuthor, machineOf, verifyAgents } from './rpc-format.mjs';
import { POLL_MS } from './rpc-holder.mjs';

const ACCORD = { kind: 'coda/accord@1', id: 'local' };
export const GATEWAY = 'coda/agent-gateway@1', GATEWAY_KEY = 'local', MAX_TARGETS = 500;
const CLAUDE_PROXY = 'magpie-friend-claude', ANTIGRAVITY_PROXY = 'magpie-friend-antigravity';

const sha256 = text => createHash('sha256').update(text).digest('hex');
/** 目标号：sha256("friends/agent-target\0" + 持有机钥匙 + "\0" + 授权号) 排成小写 UUID（版本位 4、变体位 a）。 */
export function targetId(holder, grant) {
  const hex = sha256(`friends/agent-target\0${holder}\0${grant}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
// 协议 location 的上限：200 个字符，按码点计（Ajv 的 maxLength 也是这样算）。
const LOCATION_MAX = 200;
/** Agent 的展示名：title 是字符串且非空就用它，否则 agent 是字符串就用它，都不是就是空串（spec 校验会逐项拒掉这一项）。不抛错。 */
const agentName = spec => [spec?.title, spec?.agent].find(one => typeof one === 'string' && one !== '') ?? '';
/** 「好友 · 昵称 · Agent 名」，超出上限时截短 Agent 名、末尾加「…」；前缀本身超出时整体截到上限。 */
function locationOf(name, agent = '') {
  const head = [...`好友 · ${name}${agent ? ' · ' : ''}`], rest = [...agent], room = LOCATION_MAX - head.length;
  if (room <= 0) return head.slice(0, LOCATION_MAX).join('');
  return rest.length <= room ? `${head.join('')}${agent}` : `${head.join('')}${rest.slice(0, room - 1).join('')}…`;
}
const revisionOf = targets => sha256(JSON.stringify(targets)).slice(0, 32);
// 一个目标合不合 catalog 结果的 schema：单独放进一份结果里校验；合规是 null，否则是错在哪。
const targetProblem = target => pointProblem(AGENT_GATEWAY_PROTOCOL.operations.catalog.result, { targets: [target] }, 'catalog');
const keysAre = (value, keys) => value !== null && typeof value === 'object' && Object.keys(value).sort().join() === keys;

/** `pages`、`onAccord`：网关的翻页读取与 Accord 变化通知。 */
export function createAgentGateway(coda, { pages, onAccord, timers = globalThis, pollMs = POLL_MS, log = text => console.error(text) } = {}) {
  let stopped = false, timer = null, chain = Promise.resolve(), gatewayId = null, owner = null, written = null;
  let current = { targets: [], routes: new Map(), proxies: new Map(), revision: revisionOf([]) };
  const handles = [];
  const fail = (code, text) => coda.error(code, text, { effects: 'none' });

  // 本机组件：查询带本网关记录作 parent，开流什么也不带；machine 都是本机。
  const fromCoda = {
    query: caller => keysAre(caller, 'machine,parent') && caller.machine === owner && keysAre(caller.parent, 'id,kind')
      && caller.parent.kind === GATEWAY && caller.parent.id === gatewayId,
    stream: caller => keysAre(caller, 'machine') && caller.machine === owner,
  };
  const refuse = () => fail('forbidden', '借来的 Agent 只给本机 Coda 用');

  // 此刻的目录：目标与各自的去向（持有机、授权号、桥记录、通道）。
  async function compute() {
    let accord = null;
    try { accord = await coda.get(ACCORD); } catch (e) { if (e?.code !== 'not_found') throw e; /* 没有 Accord：没有身份，也没有好友 */ }
    const me = machineOf(accord);
    const friends = (Array.isArray(accord?.status?.friends) ? accord.status.friends : []).filter(friend => statusOf(friend) === 'bound' && isAuthor(friend.machine));
    const found = [], routes = new Map(), proxies = new Map();
    if (isAuthor(me) && friends.length) {
      const nick = friend => (isAuthor(friend.author) ? friend.author : friend.machine);
      const titles = identityTitles(friends.map(nick));
      const { records } = await pages({ kind: KIND_AGENTS, includeAudience: true }, Infinity);
      for (const record of records.filter(one => one?.local !== true).sort((a, b) => (a.author < b.author ? -1 : a.author > b.author ? 1 : 0))) {
        const friend = friends.find(one => one.machine === record.author), checked = friend ? verifyAgents(record, { self: me, peer: record.author }) : null;
        if (!checked?.ok) continue;
        const name = titles.get(nick(friend));
        for (const { grant, spec } of checked.body.agents) {
          const id = targetId(record.author, grant), location = locationOf(name, agentName(spec));
          if (routes.has(id) || proxies.has(id)) continue;
          if (isClaudeAgent(spec) || isAntigravityAgent(spec)) {
            const agy = isAntigravityAgent(spec);
            if (spec.friendMcp === true && spec.title !== undefined && typeof spec.title !== 'string') {
              log(`好友 ${name}（${record.author}）借给本机的 Agent 授权 ${grant} 不合目录的格式：Agent 标题不是字符串`);
              continue;
            }
            if (spec.friendMcp === true) {
              proxies.set(id, { id, location, ...(agy ? { agent: 'antigravity' } : {}), grant, bridge: checked.body.bridge, channel: friend.node, scope: friend.scope, machine: record.author });
              found.push({ id, location: locationOf(name), spec: { agent: agy ? ANTIGRAVITY_PROXY : CLAUDE_PROXY, title: agy ? 'Antigravity' : 'Claude', plugin: 'magpie',
                defaultModel: '', models: [], modes: [] } });
            }
            if (!agy || spec.friendMcp === true) continue;
          }
          if ([CLAUDE_PROXY, ANTIGRAVITY_PROXY].includes(spec.agent)) continue;
          const target = { id, location, spec }, problem = targetProblem(target);
          if (problem) { log(`好友 ${name}（${record.author}）借给本机的 Agent 授权 ${grant} 不合目录的格式，没有列出：${problem}`); continue; }
          routes.set(id, { grant, bridge: checked.body.bridge, channel: friend.node, scope: friend.scope });
          found.push(target);
        }
      }
    }
    if (found.length > MAX_TARGETS) {
      log(`好友借给本机的 Agent 有 ${found.length} 个，超过上限 ${MAX_TARGETS}，后 ${found.length - MAX_TARGETS} 个没有列出`);
      for (const { id } of found.splice(MAX_TARGETS)) { routes.delete(id); proxies.delete(id); }
    }
    return { targets: found, routes, proxies, revision: revisionOf(found) };
  }

  // 重算；目录变了先换内容再写 catalogRevision（Coda 看到新的 revision 来读时读到的就是它），没写进去的下次再写。读不出来的保留上一份。
  function refresh() {
    const run = chain.then(async () => {
      if (stopped) return;
      let next;
      try { next = await compute(); } catch (e) { return log(`好友借给本机的 Agent 目录没读出来：${e?.message ?? e}`); }
      current = next;
      if (stopped || next.revision === written) return;
      ({ id: gatewayId, owner } = await coda.put({ kind: GATEWAY, key: GATEWAY_KEY }, { spec: {}, status: { catalogRevision: next.revision } }));
      written = next.revision;
    });
    chain = run.catch(e => log(`好友借给本机的 Agent 网关记录没写进去：${e?.message ?? e}`));
    return chain;
  }

  function catalog(_input, { caller }) {
    if (!fromCoda.query(caller)) throw refuse();
    return { targets: current.targets };
  }

  async function relay(name, request, { input, caller, signal }) {
    if (!fromCoda.stream(caller)) throw refuse();
    const { target, ...rest } = input, route = current.routes.get(target);
    if (!route) throw fail('not_found', `好友借给本机的 Agent 里没有目标 ${target}`);
    const prefix = `/${[route.channel, route.scope, BRIDGE, route.bridge].map(encodeURIComponent).join('/')}/streams/`;
    const search = `?${new URLSearchParams({ ...rest, grant: route.grant })}`;
    const headers = passHeaders(name, 'request', request.headers);
    const upstream = await coda.openStream(ACCORD, 'friend', { suffix: prefix + name, search, signal,
      headers, ...(WRITES.has(name) ? { body: request.body } : {}) });
    return new Response(upstream.body, { status: upstream.status, headers: passHeaders(name, 'response', upstream.headers) });
  }

  return {
    // 测试与诊断用：此刻的目录与网关记录 ID。
    catalog: () => current, proxies: () => current.proxies, id: () => gatewayId,
    refresh,
    async start() {
      handles.push(await coda.handle(GATEWAY, 'catalog', catalog));
      for (const name of BRIDGE_STREAMS) handles.push(await coda.stream(GATEWAY, name, (request, ctx) => relay(name, request, ctx)));
      if (onAccord) handles.push(onAccord(() => refresh()));
      await refresh();
      timer = timers.setInterval(refresh, pollMs);
      timer?.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) timers.clearInterval(timer);
      timer = null;
      for (const one of handles.splice(0)) one?.dispose?.();
    },
  };
}
