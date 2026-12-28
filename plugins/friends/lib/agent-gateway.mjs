import { runtimeMetadata } from './runtime-metadata.mjs';
// 从好友定向目录发现隔离 Agent，经认证的网关把流交给出借机。
import { createHash } from 'node:crypto';
import { identityTitles } from '@coda-console/protocol/accord';
import { pointProblem } from '@coda-console/protocol/validate';
import { RUNTIME, isClaudeAgent, isAntigravityAgent, isCodexAgent } from './agent-lending.mjs';
import { hasMachineBinding } from './friends.mjs';
import { KIND_AGENTS, KIND_AGENT_TARGETS, isAuthor, machineOf, signerOf, targetId, verifyAgents, verifyAgentTargets } from './rpc-format.mjs';
import { POLL_MS } from './rpc-holder.mjs';
import { lineageOf } from './transit-runtime.mjs';
export { targetId } from './rpc-format.mjs';

const ACCORD = { kind: 'coda/accord@1', id: 'local' };
const GATEWAY_KEY = 'local', MAX_TARGETS = 500;
export const RUNTIME_GATEWAY = 'coda/agent-runtime-gateway@1';

// 出借端的目录由接入机器签发。按人借入时，必须由借用端证明自己的个人身份。
const activeRootOf = accord => {
  const signer = signerOf(accord);
  return signer.person && signer.canSign ? signer.author : null;
};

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
function disambiguate(rows, versionedIds) {
  const counts = new Map();
  for (const row of rows) {
    const { title } = row;
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  for (const row of rows) {
    if (versionedIds.has(row.id) && counts.get(row.title) > 1) row.title = `${[...row.title].slice(0, 189).join('')} · ${row.id.slice(0, 8)}`;
  }
}
// Validate each isolated runtime in the signed v1 offer before exposing it to Core.
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const label = { type: 'string', minLength: 1, maxLength: 200 };
const uuid = { type: 'string', pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' };
const choices = { type: 'array', items: object({ id: label, name: label }, ['id']) };
const mode = { ...label, type: ['string', 'null'] };
const tiers = object({ manual: mode, auto: mode, full: mode, safe: { type: 'array', items: label },
  default: { enum: ['safe', 'manual', 'auto', 'full', null] } });
const offerSchema = object({ v: { const: 1 }, target: uuid, agent: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$' },
  title: label, models: { type: 'array', items: object({ id: label, name: label, efforts: choices }, ['id']) },
  defaultModel: { type: 'string', maxLength: 200 }, efforts: choices, isolated: { const: true }, tiers },
  ['v', 'target', 'agent', 'title', 'models', 'defaultModel', 'efforts', 'isolated']);
const keysAre = (value, keys) => value !== null && typeof value === 'object' && Object.keys(value).sort().join() === keys;
const nonEmpty = value => typeof value === 'string' && value.length > 0;
// core 只由宿主在同空间跨机验签后写进调用上下文。
const fromRemoteCore = (caller, keys) => keysAre(caller, keys) && caller.core === true && nonEmpty(caller.machine);

/** `pages`、`onAccord`：网关的翻页读取与 Accord 变化通知。 */
/** `onTargets`：目录换了内容后叫一次（借用对照 lib/lending-record.mjs 跟着它重写）。`onPoll`：每次定时巡检叫一次（借用额度的轮后刷新）。 */
export function createAgentGateway(coda, { pages, onAccord, timers = globalThis, pollMs = POLL_MS, lendRoute, onTargets = () => {}, onPoll = () => {}, log = text => console.error(text) } = {}) {
  let stopped = false, timer = null, chain = Promise.resolve(), runtimeId = null, runtimeOwner = null, runtimeWritten = null;
  let current = { runtimeTargets: [], runtimeRoutes: new Map(), borrowed: [], targets: [] };
  const handles = [];
  const fail = (code, text) => coda.error(code, text, { effects: 'none' });

  // 本机组件：查询带本网关记录作 parent，开流什么也不带；machine 都是本机。
  // 首份目录写入前 runtimeId / runtimeOwner 还是 null，宿主重启后本机 Core 拿着持久化的网关记录来查 catalog 时，先按本机 Core 固定查询形状与目标记录核对，再由未就绪分支答暂不可用。
  const fromCoda = {
    query: (caller, kind, id, machine) => keysAre(caller, 'machine,parent')
      && (machine === null ? nonEmpty(caller.machine) : caller.machine === machine)
      && keysAre(caller.parent, 'id,kind') && caller.parent.kind === kind
      && nonEmpty(caller.parent.id) && (id === null || caller.parent.id === id),
    stream: (caller, machine) => keysAre(caller, 'machine') && caller.machine === machine,
  };
  const refuseRuntime = () => fail('forbidden', '隔离网关需要宿主认证的 Core 调用');

  // 此刻的目录：目标与各自的去向（持有机、授权号、桥记录、通道）。
  async function compute() {
    let accord = null;
    try { accord = await coda.get(ACCORD); } catch (e) { if (e?.code !== 'not_found') throw e; /* 没有 Accord：没有身份，也没有好友 */ }
    const me = machineOf(accord);
    const friends = (Array.isArray(accord?.status?.friends) ? accord.status.friends : []).filter(friend => hasMachineBinding(friend, isAuthor));
    const versionedIds = new Set();
    // borrowed：每个目标的出借方运行时与授权号（借用执行记录的 providerId、authorizationId）归哪位好友（有根身份用根身份，没有用机器钥匙），给借用对照用。
    const runtimeTargets = [], runtimeRoutes = new Map(), borrowed = [], targets = [];
    if (isAuthor(me) && friends.length) {
      const nick = friend => (isAuthor(friend.author) ? friend.author : friend.machine);
      const titles = identityTitles(friends.map(nick));
      const [legacy, versioned] = await Promise.all([KIND_AGENTS, KIND_AGENT_TARGETS]
        .map(kind => pages({ kind, includeAudience: true }, Infinity)));
      const root = activeRootOf(accord);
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
          const machineName = lender ? lender.name : checked.body.machineName;
          const display = v2 ? [...(label.trim() || `${agentName(spec)} · ${machineName}`)].slice(0, 200).join('') : null;
          const location = v2 ? locationOf(machineName) : locationOf(name, agentName(spec));
          const codex = isCodexAgent(spec);
          if (codex && (!v2 || checked.body.subjectKind !== 'rootAuthor' || spec.delegatedRuntime !== true || spec.isolatedOnly !== true)) continue;
          if (!(codex || isClaudeAgent(spec) || isAntigravityAgent(spec)) || spec.friendMcp !== true) continue;
          if (spec.title !== undefined && typeof spec.title !== 'string') {
            log(`好友 ${name}（${record.author}）借给本机的 Agent 授权 ${grant} 不合目录的格式：Agent 标题不是字符串`);
            continue;
          }
          const offer = spec.isolatedRuntime;
          // 转借防环：v2 目录的 lineage（旧端不带是 []），不合规的不认。
          const lineage = v2 ? lineageOf(spec.lineage) : [];
          if (!lineage) continue;
          if (offer?.v !== 1 || pointProblem(offerSchema, offer, 'isolatedRuntime')
            || offer.agent !== spec.agent || runtimeTargets.length >= MAX_TARGETS) continue;
          // 目标 ID 同时固定授权和出借方运行时记录。
          const { v, target, ...catalogSpec } = offer;
          const metadata = v2 ? runtimeMetadata(spec) : {};
          const author = lender ? lender.author : friend.machine;
          const runtimeTarget = targetId(author, `${grant}\0${target}`);
          if (runtimeRoutes.has(runtimeTarget)) continue;
          if (v2) versionedIds.add(runtimeTarget);
          const where = v2 ? location : locationOf(name, catalogSpec.title);
          runtimeTargets.push({ ...catalogSpec, ...metadata, id: runtimeTarget, location: where,
            ...(v2 ? { title: display } : {}), runtime: { id: target, author } });
          borrowed.push({ providerId: target, authorizationId: grant, friend: nick(friend), agent: catalogSpec.agent, title: display ?? catalogSpec.title });
          // 借用额度只用这份：不进目录，额度读数变了也不动 catalogRevision。
          // `lender`：实际出借机（托管出借是目录里验过的 lender，否则就是这条通道对面那台）；`gateway`：本机经哪条好友通道、对面哪台接入。
          targets.push({ targetId: runtimeTarget, providerId: target, grant, bridge: checked.body.bridge, channel: friend.node, scope: friend.scope,
            lender: { machine: author, name: machineName }, gateway: { machine: friend.machine, channel: friend.node },
            friend: nick(friend), friendName: name, label: display ?? catalogSpec.title, agent: catalogSpec.agent, location: where, available: true,
            // 转借用：校验过的隔离运行时目标（旧目录、没声明 delegatedRuntime 的直连目标也算）都能当转借来源，带上目录规格与上游 lineage（旧端是 []），
            // 转借时沿用网关给它的直连或委托路由。
            lineage, catalog: { ...metadata, agent: catalogSpec.agent, title: catalogSpec.title, models: catalogSpec.models, defaultModel: catalogSpec.defaultModel,
              efforts: catalogSpec.efforts, isolated: catalogSpec.isolated, ...(catalogSpec.tiers ? { tiers: catalogSpec.tiers } : {}) },
            // 红包授权只读这份红包自己的余额（packet-budget），出借方写了 shareQuota 也不读套餐。
            ...(v2 && spec.grantKind === 'packet' ? { shareQuota: false, grantKind: 'packet',
              ...(Number.isSafeInteger(spec.packetExpiresAt) ? { expiresAt: spec.packetExpiresAt } : {}) } : { shareQuota: v2 && Boolean(spec?.shareQuota) }) });
          const gateway = v2 && spec.delegatedRuntime === true ? checked.body.gateway : undefined;
          runtimeRoutes.set(runtimeTarget, { target, author: friend.machine, channel: friend.node, scope: friend.scope,
            ...(gateway ? { gateway } : {}),
            ...(checked.body.subjectKind === 'rootAuthor' ? { root } : { granteeMachine: me }) });
        }
      }
    }
    disambiguate(runtimeTargets, versionedIds);
    return { runtimeTargets, runtimeRoutes, borrowed, targets };
  }

  // 重算；目录变了先换内容再写 catalogRevision（Coda 看到新的 revision 来读时读到的就是它），没写进去的下次再写。读不出来的保留上一份。
  function refresh() {
    const run = chain.then(async () => {
      if (stopped) return;
      let next;
      try { next = await compute(); } catch (e) { return log(`好友借给本机的 Agent 目录没读出来：${e?.message ?? e}`); }
      current = next;
      if (stopped) return;
      onTargets();
      const revision = revisionOf(next.runtimeTargets);
      if (revision !== runtimeWritten) {
        ({ id: runtimeId, owner: runtimeOwner } = await coda.put({ kind: RUNTIME_GATEWAY, key: GATEWAY_KEY }, { spec: {}, status: { catalogRevision: revision } }));
        runtimeWritten = revision;
      }
    });
    chain = run.catch(e => log(`好友借给本机的 Agent 网关记录没写进去：${e?.message ?? e}`));
    return chain;
  }

  async function route({ record, stream, caller, input, renew }) {
    // 首次目录没算完、网关记录没写进去时答不上：Core 把 null 当撤权结束连接，抛错才放行、下次再问。
    if (runtimeId === null) throw coda.error('service_unavailable', '好友隔离网关尚未就绪', { effects: 'none' });
    if (stopped || record.id !== runtimeId) return null;
    if (caller?.friend && lendRoute) return lendRoute({ stream, caller, input, renew });
    if (!(fromCoda.stream(caller, runtimeOwner) || fromRemoteCore(caller, 'core,machine'))) return null;
    const { target, ...params } = input;
    const next = current.runtimeRoutes.get(target);
    if (!next) return null;
    const accord = await coda.get(ACCORD);
    const bound = accord?.status.friends.some(friend => hasMachineBinding(friend, isAuthor) && friend.machine === next.author
      && friend.node === next.channel && friend.scope === next.scope);
    if (!bound || (next.root ? activeRootOf(accord) !== next.root : machineOf(accord) !== next.granteeMachine)) return null;
    return {
      friend: { channel: next.channel, scope: next.scope, kind: next.gateway ? RUNTIME_GATEWAY : RUNTIME,
        id: next.gateway ?? next.target },
      search: next.gateway ? input : params,
    };
  }

  // 本机借入某个目标的参与者绑定（中转运行时的 transit-route 答给 Core）：经本机网关、固定出借方的执行身份；目录里没有给 null。
  function binding(target) {
    const row = runtimeId && current.runtimeTargets.find(one => one.id === target);
    return row ? { provider: { kind: 'gateway', gateway: runtimeId, machine: runtimeOwner }, target, runtime: row.runtime } : null;
  }

  return {
    refresh, binding, runtimeId: () => runtimeId, borrowed: () => current.borrowed, targets: () => current.targets,
    async start() {
      const catalog = await coda.handle(RUNTIME_GATEWAY, 'catalog', (_input, { record, caller } = {}) => {
        const expectedId = runtimeId === null ? (record ? record.id : null) : runtimeId;
        const expectedOwner = runtimeId === null ? null : runtimeOwner;
        if (!(fromCoda.query(caller, RUNTIME_GATEWAY, expectedId, expectedOwner)
          || fromRemoteCore(caller, 'core,machine') || fromRemoteCore(caller, 'core,machine,parent')))
          throw refuseRuntime();
        // 与 route 同一就绪判断：首份目录没发布前答不上，免得 Core 把空表当成网关记录上旧 revision 的目录缓存。
        if (runtimeId === null) throw fail('service_unavailable', '好友隔离网关尚未就绪');
        return { targets: current.runtimeTargets };
      });
      if (stopped) return void catalog?.dispose?.();
      handles.push(catalog);
      handles.push(coda.protocols.register(RUNTIME_GATEWAY, 'route', route));
      if (onAccord) handles.push(onAccord(() => refresh()));
      await refresh();
      if (stopped) return;
      timer = timers.setInterval(() => { refresh(); onPoll(); }, pollMs);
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
