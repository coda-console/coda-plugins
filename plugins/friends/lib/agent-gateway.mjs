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
// - 旧网关只接本机 Coda 自己（会话配置组件）的调用：宿主给的 `ctx.caller` 查询时恰为 `{ machine: 本机 ID, parent: 本网关记录 }`，开流时恰为
//   `{ machine: 本机 ID }`（Coda 组件以空调用方开流，宿主只补本机 ID；插件带 plugin，客户端带 local 或 device，好友带 friend，别台的 machine 不是本机），
//   本机 ID 取自宿主写回的网关记录的 owner。别的一律 forbidden。
// - 隔离网关还接 Core 57 验签后的同空间调用。按定向目录和好友绑定直达实际运行时，保留项目机的参与者、连接和执行签名。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { identityTitles } from '@coda-console/protocol/accord';
import { AGENT_GATEWAY_PROTOCOL } from '@coda-console/protocol/protocol';
import { pointProblem } from '@coda-console/protocol/validate';
import { BRIDGE, BRIDGE_STREAMS, RUNTIME, passHeaders, isClaudeAgent, isAntigravityAgent, isCodexAgent } from './agent-lending.mjs';
import { statusOf } from './friends.mjs';
import { KIND_AGENTS, KIND_AGENT_TARGETS, isAuthor, machineOf, signerOf, targetId, verifyAgents, verifyAgentTargets } from './rpc-format.mjs';
import { POLL_MS } from './rpc-holder.mjs';
export { targetId } from './rpc-format.mjs';

const ACCORD = { kind: 'coda/accord@1', id: 'local' };
export const GATEWAY = 'coda/agent-gateway@1', GATEWAY_KEY = 'local', MAX_TARGETS = 500;
export const RUNTIME_GATEWAY = 'coda/agent-runtime-gateway@1';
const RUNTIME_STREAMS = ['runtime-out', 'runtime-in', 'runtime-result'];
const CLAUDE_PROXY = 'magpie-friend-claude', ANTIGRAVITY_PROXY = 'magpie-friend-antigravity';

const sha256 = text => createHash('sha256').update(text).digest('hex');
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
// Core 57 的目录只接受既有 title/location 字段。v2 的重名按稳定目标 UUID 补短标识。
function disambiguate(rows, specOf, versionedIds) {
  const counts = new Map();
  for (const row of rows) {
    const { title } = specOf(row);
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  for (const row of rows) {
    const spec = specOf(row);
    if (versionedIds.has(row.id) && counts.get(spec.title) > 1) spec.title = `${[...spec.title].slice(0, 189).join('')} · ${row.id.slice(0, 8)}`;
  }
}
// 一个目标合不合 catalog 结果的 schema：单独放进一份结果里校验；合规是 null，否则是错在哪。
const targetProblem = target => pointProblem(AGENT_GATEWAY_PROTOCOL.operations.catalog.result, { targets: [target] }, 'catalog');
// Validate each isolated runtime in the signed v1 offer before exposing it to Core.
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const label = { type: 'string', minLength: 1, maxLength: 200 };
const uuid = { type: 'string', pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' };
const choices = { type: 'array', items: object({ id: label, name: label }, ['id']) };
const mode = { ...label, type: ['string', 'null'] };
const tiers = object({ manual: mode, auto: mode, full: mode, safe: { type: 'array', items: label },
  default: { enum: ['safe', 'manual', 'auto', 'full', null] } });
const offerSchema = object({ v: { const: 1 }, target: uuid, agent: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$' },
  title: label, models: choices, defaultModel: { type: 'string', maxLength: 200 }, efforts: choices, isolated: { const: true }, tiers },
  ['v', 'target', 'agent', 'title', 'models', 'defaultModel', 'efforts', 'isolated']);
const keysAre = (value, keys) => value !== null && typeof value === 'object' && Object.keys(value).sort().join() === keys;
// core 只由宿主在同空间跨机验签后写进调用上下文。
const fromRemoteCore = (caller, keys) => keysAre(caller, keys) && caller.core === true
  && typeof caller.machine === 'string' && caller.machine.length > 0;

/** `pages`、`onAccord`：网关的翻页读取与 Accord 变化通知。 */
export function createAgentGateway(coda, { pages, onAccord, timers = globalThis, pollMs = POLL_MS, lendRuntime, log = text => console.error(text) } = {}) {
  let stopped = false, timer = null, chain = Promise.resolve(), gatewayId = null, owner = null, runtimeId = null, runtimeOwner = null, written = null, runtimeWritten = null;
  let current = { targets: [], routes: new Map(), proxies: new Map(), runtimeTargets: [], runtimeRoutes: new Map(), revision: revisionOf([]) };
  const handles = [];
  const runtimeLinks = new Map();
  const fail = (code, text) => coda.error(code, text, { effects: 'none' });

  // 本机组件：查询带本网关记录作 parent，开流什么也不带；machine 都是本机。
  const fromCoda = {
    query: (caller, kind, id, machine) => keysAre(caller, 'machine,parent') && caller.machine === machine && keysAre(caller.parent, 'id,kind')
      && caller.parent.kind === kind && caller.parent.id === id,
    stream: (caller, machine) => keysAre(caller, 'machine') && caller.machine === machine,
  };
  const refuse = () => fail('forbidden', '借来的 Agent 只给本机 Coda 用');
  const refuseRuntime = () => fail('forbidden', '隔离网关需要宿主认证的 Core 调用');

  // 此刻的目录：目标与各自的去向（持有机、授权号、桥记录、通道）。
  async function compute() {
    let accord = null;
    try { accord = await coda.get(ACCORD); } catch (e) { if (e?.code !== 'not_found') throw e; /* 没有 Accord：没有身份，也没有好友 */ }
    const me = machineOf(accord);
    const friends = (Array.isArray(accord?.status?.friends) ? accord.status.friends : []).filter(friend => statusOf(friend) === 'bound' && isAuthor(friend.machine));
    const versionedIds = new Set();
    const found = [], routes = new Map(), proxies = new Map(), runtimeTargets = [], runtimeRoutes = new Map();
    if (isAuthor(me) && friends.length) {
      const nick = friend => (isAuthor(friend.author) ? friend.author : friend.machine);
      const titles = identityTitles(friends.map(nick));
      const [legacy, versioned] = await Promise.all([KIND_AGENTS, KIND_AGENT_TARGETS]
        .map(kind => pages({ kind, includeAudience: true }, Infinity)));
      const signer = signerOf(accord), root = signer.person && signer.canSign ? signer.author : null;
      const records = [...versioned.records, ...legacy.records];
      for (const record of records.filter(one => one?.local !== true).sort((a, b) => (a.author < b.author ? -1 : a.author > b.author ? 1 : 0))) {
        const friend = friends.find(one => one.machine === record.author);
        if (!friend) continue;
        const v2 = record.kind === KIND_AGENT_TARGETS;
        const checked = v2 ? verifyAgentTargets(record, { self: record.body?.subjectKind === 'rootAuthor' ? root : me, peer: record.author })
          : verifyAgents(record, { self: me, peer: record.author });
        if (!checked?.ok) continue;
        const name = titles.get(nick(friend));
        for (const { grant, spec, label } of checked.body.agents) {
          const lender = v2 && spec.lender;
          if (lender && (!isAuthor(lender.author) || typeof lender.name !== 'string'
            || checked.body.subjectKind !== 'rootAuthor' || spec.delegatedRuntime !== true || spec.isolatedOnly !== true)) continue;
          const id = targetId(record.author, grant);
          const machineName = lender ? lender.name : checked.body.machineName;
          const display = v2 ? [...(label.trim() || `${agentName(spec)} · ${machineName}`)].slice(0, 200).join('') : null;
          const location = v2 ? locationOf(machineName) : locationOf(name, agentName(spec));
          const codex = isCodexAgent(spec);
          if (codex && (!v2 || checked.body.subjectKind !== 'rootAuthor' || spec.delegatedRuntime !== true || spec.isolatedOnly !== true)) continue;
          if (codex || isClaudeAgent(spec) || isAntigravityAgent(spec)) {
            const agy = isAntigravityAgent(spec);
            if (spec.friendMcp === true && spec.title !== undefined && typeof spec.title !== 'string') {
              log(`好友 ${name}（${record.author}）借给本机的 Agent 授权 ${grant} 不合目录的格式：Agent 标题不是字符串`);
              continue;
            }
            if (spec.friendMcp === true) {
              const offer = spec.isolatedRuntime;
              if (offer?.v === 1 && !pointProblem(offerSchema, offer, 'isolatedRuntime') && offer.agent === spec.agent && runtimeTargets.length < MAX_TARGETS) {
                // 目标 ID 同时固定授权和出借方运行时记录。
                const { v, target, ...catalogSpec } = offer;
                const author = lender ? lender.author : friend.machine;
                const runtimeTarget = targetId(author, `${grant}\0${target}`);
                if (!runtimeRoutes.has(runtimeTarget)) {
                  if (v2) versionedIds.add(runtimeTarget);
                  runtimeTargets.push({ ...catalogSpec, id: runtimeTarget, location: v2 ? location : locationOf(name, catalogSpec.title),
                    ...(v2 ? { title: display } : {}), runtime: { id: target, author } });
                  const gateway = v2 && spec.delegatedRuntime === true ? checked.body.gateway : undefined;
                  runtimeRoutes.set(runtimeTarget, { target, author: friend.machine, channel: friend.node, scope: friend.scope,
                    ...(gateway ? { gateway } : {}),
                    ...(checked.body.subjectKind === 'rootAuthor' ? { root } : {}) });
                }
              }
              if (spec.isolatedOnly === true) continue;
              if (routes.has(id) || proxies.has(id)) continue;
              if (v2) versionedIds.add(id);
              proxies.set(id, { id, location, ...(agy ? { agent: 'antigravity' } : {}), grant, bridge: checked.body.bridge, channel: friend.node, scope: friend.scope, machine: record.author,
                ...(checked.body.subjectKind === 'rootAuthor' ? { root } : {}) });
              found.push({ id, location: v2 ? location : locationOf(name), spec: { agent: agy ? ANTIGRAVITY_PROXY : CLAUDE_PROXY, title: display ?? (agy ? 'Antigravity' : 'Claude'), plugin: 'magpie',
                defaultModel: '', models: [], modes: [] } });
            }
            continue;
          }
          if (routes.has(id) || proxies.has(id) || [CLAUDE_PROXY, ANTIGRAVITY_PROXY].includes(spec.agent)) continue;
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
    disambiguate(runtimeTargets, row => row, versionedIds);
    disambiguate(found.filter(row => proxies.has(row.id)), row => row.spec, versionedIds);
    for (const row of found) if (versionedIds.has(row.id) && proxies.has(row.id)) proxies.get(row.id).location = row.spec.title;
    return { targets: found, routes, proxies, runtimeTargets, runtimeRoutes, revision: revisionOf(found) };
  }

  // 重算；目录变了先换内容再写 catalogRevision（Coda 看到新的 revision 来读时读到的就是它），没写进去的下次再写。读不出来的保留上一份。
  function refresh() {
    const run = chain.then(async () => {
      if (stopped) return;
      let next;
      try { next = await compute(); } catch (e) { return log(`好友借给本机的 Agent 目录没读出来：${e?.message ?? e}`); }
      current = next;
      if (stopped) return;
      if (next.revision !== written) {
        ({ id: gatewayId, owner } = await coda.put({ kind: GATEWAY, key: GATEWAY_KEY }, { spec: {}, status: { catalogRevision: next.revision } }));
        written = next.revision;
      }
      const revision = revisionOf(next.runtimeTargets);
      if (revision !== runtimeWritten) {
        ({ id: runtimeId, owner: runtimeOwner } = await coda.put({ kind: RUNTIME_GATEWAY, key: GATEWAY_KEY }, { spec: {}, status: { catalogRevision: revision } }));
        runtimeWritten = revision;
      }
    });
    chain = run.catch(e => log(`好友借给本机的 Agent 网关记录没写进去：${e?.message ?? e}`));
    return chain;
  }

  function catalog(_input, { caller }) {
    if (!fromCoda.query(caller, GATEWAY, gatewayId, owner)) throw refuse();
    return { targets: current.targets };
  }

  async function forward(name, request, params, { channel, scope }, kind, id, signal) {
    const suffix = `/${[channel, scope, kind, id].map(encodeURIComponent).join('/')}/streams/${name}`;
    const search = `?${new URLSearchParams(params)}`;
    const headers = passHeaders(name, 'request', request.headers);
    const upstream = await coda.openStream(ACCORD, 'friend', { suffix, search, signal, method: request.method, headers,
      ...(request.body ? { body: request.body } : {}) });
    return new Response(upstream.body, { status: upstream.status, headers: passHeaders(name, 'response', upstream.headers) });
  }

  async function relay(name, request, { input, caller, signal }) {
    if (!fromCoda.stream(caller, owner)) throw refuse();
    const { target, ...rest } = input, route = current.routes.get(target);
    if (!route) throw fail('not_found', `好友借给本机的 Agent 里没有目标 ${target}`);
    return forward(name, request, { ...rest, grant: route.grant }, route, BRIDGE, route.bridge, signal);
  }

  async function runtimeRelay(name, request, ctx) {
    const { input, caller, signal } = ctx;
    if (!stopped && caller?.friend && lendRuntime) return lendRuntime(name, request, ctx);
    if (stopped || !(fromCoda.stream(caller, runtimeOwner) || fromRemoteCore(caller, 'core,machine')))
      throw refuseRuntime();
    const { target, ...params } = input, { connection } = params, machine = caller.machine;
    const link = runtimeLinks.get(connection), route = current.runtimeRoutes.get(target);
    if (name === 'runtime-in' && (!link || link.machine !== machine || link.target !== target
      || link.signal.aborted || !isDeepStrictEqual(link.route, route))) throw refuse();
    if (!route) throw fail('not_found', `好友借给本机的 Agent 里没有目标 ${target}`);
    const accord = await coda.get(ACCORD);
    const bound = accord.status.friends.some(friend => statusOf(friend) === 'bound' && friend.machine === route.author
      && friend.node === route.channel && friend.scope === route.scope);
    const signer = signerOf(accord);
    if (!bound || route.root && !(signer.person && signer.canSign && signer.author === route.root)) throw refuse();
    // 实际出借方复查授权并核验执行凭证。回查按原绑定寻址，不依赖活连接。
    const open = lifetime => route.gateway
      ? forward(name, request, { target, ...params }, route, RUNTIME_GATEWAY, route.gateway, lifetime)
      : forward(name, request, params, route, RUNTIME, route.target, lifetime);
    signal.throwIfAborted();
    if (name === 'runtime-result') return open(signal);

    if (name === 'runtime-in') {
      const lifetime = AbortSignal.any([signal, link.signal]);
      lifetime.throwIfAborted();
      return open(lifetime);
    }
    if (stopped || runtimeLinks.has(connection)) throw refuse();
    const stop = new AbortController(), lifetime = AbortSignal.any([signal, stop.signal]);
    runtimeLinks.set(connection, { machine, target, route, stop, signal: lifetime });
    const release = () => { runtimeLinks.delete(connection); stop.abort(); };
    try {
      const response = await open(lifetime);
      if (!response.body || response.status !== 200) { release(); return response; }
      const { readable, writable } = new TransformStream();
      response.body.pipeTo(writable, { signal: lifetime }).catch(() => {}).finally(release);
      return new Response(readable, response);
    } catch (error) { release(); throw error; }
  }

  return {
    // 测试与诊断用：此刻的目录与网关记录 ID。
    catalog: () => current, proxies: () => current.proxies, id: () => gatewayId,
    refresh, runtimeId: () => runtimeId,
    async start() {
      handles.push(await coda.handle(GATEWAY, 'catalog', catalog));
      for (const name of BRIDGE_STREAMS) handles.push(await coda.stream(GATEWAY, name, (request, ctx) => relay(name, request, ctx)));
      handles.push(await coda.handle(RUNTIME_GATEWAY, 'catalog', (_input, { caller }) => {
        if (!(fromCoda.query(caller, RUNTIME_GATEWAY, runtimeId, runtimeOwner)
          || fromRemoteCore(caller, 'core,machine') || fromRemoteCore(caller, 'core,machine,parent')))
          throw refuseRuntime();
        return { targets: current.runtimeTargets };
      }));
      for (const name of RUNTIME_STREAMS) handles.push(await coda.stream(RUNTIME_GATEWAY, name, (request, ctx) => runtimeRelay(name, request, ctx)));
      if (onAccord) handles.push(onAccord(() => refresh()));
      await refresh();
      timer = timers.setInterval(refresh, pollMs);
      timer?.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) timers.clearInterval(timer);
      timer = null;
      for (const { stop } of runtimeLinks.values()) stop.abort();
      for (const one of handles.splice(0)) one?.dispose?.();
    },
  };
}
