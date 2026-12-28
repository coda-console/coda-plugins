import { runtimeMetadata } from './runtime-metadata.mjs';
// Agent 授权保存在资源持有机。入口机用空间摘要发现路线，用宿主委托交付已认证的好友请求。
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { readQuotaSummary } from './agent-quota.mjs';
import { statusOf } from './friends.mjs';
import { packetCodeDigest } from './packet-code.mjs';
import { MAX_BODY_BYTES } from './outbox.mjs';
import { KIND_AGENTS, KIND_AGENT_TARGETS, agentLabelOk, agentSubject, agentSubjectOk, agentTargetsId, agentTargetsRecord,
  agentsId, agentsRecord, isAuthor, isUuid, machineNameOk, machineOf, matchesAgentSubject, targetId } from './rpc-format.mjs';
import { POLL_MS } from './rpc-holder.mjs';
import { LOOKUP_PENDING, createInFlight, lookupId, lookupOf, requestOf } from './request-log.mjs';
import { agentQuotaOk } from './rpc-store.mjs';
import { createSessionV2 } from './session-v2.mjs';
import { isNodeTag, transitSpec } from './transit-runtime.mjs';

const ACCORD = { kind: 'coda/accord@1', id: 'local' };
const localClaude = entry => entry?.local === true && entry.plugin === 'coda' && isClaudeAgent(entry.spec);
export const AGENT = 'coda/agent@1', BRIDGE = 'friends/agent-bridge@1', BRIDGE_KEY = 'local';
// 好友桥入口：本机机器钥匙直签、公开给互认好友的 { v: 1, holder, bridge }，好友不靠 Agent 授权目录也能找到本机的桥（如领红包）。
export const KIND_BRIDGE_ENTRY = 'friends/bridge-entry', BRIDGE_ENTRY_ID = 'entry';
export function isClaudeAgent(spec) {
  return spec?.plugin === 'claude' && spec.agent === 'claude-sdk';
}
export function isAntigravityAgent(spec) {
  return spec?.plugin === 'antigravity' && spec.agent === 'antigravity';
}
export function isCodexAgent(spec) {
  return spec?.plugin === 'codex' && spec.agent === 'codex';
}
const isLocalCodex = entry => entry?.local === true && entry.plugin === 'coda' && isCodexAgent(entry.spec);
const isLocalAntigravity = entry => entry?.local === true && entry.plugin === 'coda' && isAntigravityAgent(entry.spec);
// 普通授权一律让好友读出借方的全部套餐额度（历史落盘的 shareQuota: false 也不再屏蔽）；红包授权只看自己的余量，不给。
const quotaShared = row => row.kind !== 'packet';
// 设了轮次额度的与红包授权只走经 Core 预占（红包还要结算）的隔离运行时，不给旧的 ACP 直连。
const metered = row => Boolean(row?.quota) || row?.kind === 'packet';
// 红包授权此刻为什么不能开新轮：撤权（含没落账的撤权待办）、过期、还有没落账的调整、待核算暂停（答 usage_unavailable）、用尽；能用给 null。
export function packetDenial(packet, at) {
  if (packet.status === 'revoked' || packet.adjusting === 'revoke') return { code: 'revoked', message: '红包已被收回' };
  if (packet.status === 'expired' || at >= packet.expiresAt) return { code: 'expired', message: '红包已过期' };
  if (packet.adjusting) return { code: 'grant_adjusting', message: '红包正在调整扣款，落账后再开新轮' };
  if (packet.status === 'paused_audit') return { code: 'usage_unavailable', message: '红包有待核算的轮次，暂停开新轮' };
  if (packet.status === 'exhausted' || packet.budgetMicroUsd - packet.spentMicroUsd <= 0) return { code: 'exhausted', message: '红包额度已用完' };
  return null;
}
export const RUNTIME = 'coda/agent-runtime@1';
export const RUNTIME_STREAMS = ['runtime-out', 'runtime-in'];
const runtimeKind = plugin => `${plugin}/friend-runtime@1`;
// 桥的六条流；请求方带请求体的三条（write 形状）。
export const BRIDGE_STREAMS = Object.freeze(['acp-out', 'acp-in', 'project-in', 'project-out', 'attachment-in', 'file-out']);
export const WRITES = new Set(['acp-in', 'project-in', 'attachment-in', 'runtime-in', 'runtime-result']);
// 一条流照转的头（好友桥与借用端网关共用）：请求头带过去、应答头带回来，没有的不带。有请求体的带 content-type；
// file-out 认 Range：请求的 Range 带过去，应答的状态由调用方照抄，分段应答的头一并带回。
const REQUEST_HEADERS = { 'file-out': ['range'] }, RESPONSE_HEADERS = { 'file-out': ['content-type', 'content-range', 'content-length', 'accept-ranges'] };
export function passHeaders(name, direction, headers) {
  const names = direction === 'request' ? (WRITES.has(name) ? ['content-type'] : REQUEST_HEADERS[name] ?? []) : RESPONSE_HEADERS[name] ?? ['content-type'];
  return Object.fromEntries(names.flatMap(one => { const value = headers?.get(one); return value ? [[one, value]] : []; }));
}

const message = e => String(e?.message ?? e);

/**
 * `store`：rpc-store；`signRpc`、`retractRpc`、`onAccord`：网关的内部签名、撤回入口与 Accord 变化通知。
 * 定向目录或 forget 没做成用 `onError` 报出（默认写到 stderr），目录留待下次补；授予、撤销时没做成的也写进它们的返回。
 */
/** `packets`：红包正本（lib/packet-store.mjs），没有状态目录时不给；红包授权当作 kind 为 packet 的授权行并进各处。 */
/** `transit()`：转借（lib/transit-runtime.mjs），转发借入目标的红包授权（sourceKind 为 borrowed）的目录项与上游可用性由它答。 */
export function createLending(coda, { store, packets = null, transit = () => null, signRpc, retractRpc, onAccord, now = Date.now, timers = globalThis, pollMs = POLL_MS, onError = e => console.error(e.message), platform = process.platform, runtimeGateway = () => undefined } = {}) {
  const lendable = entry => (platform === 'darwin' || platform === 'linux') && isLocalAntigravity(entry);
  const lendsCodex = entry => platform === 'darwin' && isLocalCodex(entry);
  const native = entry => entry?.plugin === 'coda' && (isClaudeAgent(entry.spec) || isAntigravityAgent(entry.spec) || isCodexAgent(entry.spec));
  const matchesRuntime = (provider, record) => provider.owner === record.owner && provider.plugin === record.spec.plugin
    && provider.spec.agent === record.spec.agent && provider.spec.isolated === true && provider.spec.nativeAgent === record.id
    && (!isCodexAgent(record.spec) || provider.spec.platform === 'darwin');
  // `ready`：桥记录建好、六条流都登记上；`down`：没就绪的那个启动错误。`watched`：已订阅本机 Agent 记录的变化。`lastMachines`：上次看到的好友表里的机器。
  let stopped = false, bridgeId = null, owner = null, timer = null, chain = Promise.resolve(), ready = false, down = null, watched = false, lastMachines = null;
  let authorizationRevision = 0, entryPublished = null;
  const handles = [];
  const mcpLinks = new Map(), runtimeLinks = new Map();
  const active = new Map(); // 请求带的授权号 → 正在转的流各自的 AbortController
  const connected = new Map(); // 授权号 → 桥上开着的 acp-out 条数
  const dirty = new Map(); // 定向目录还没跟上的受授机器 → 没做成的那个错误
  const unclean = new Map(); // forget 没做成的授权号 → 那个错误
  const MAX_ROUTE_INDEX = 512;
  const routeIndex = new Map(); // target UUID → 实时复核索引（只记去哪儿查，不记是否有权限）
  let projection = Promise.resolve(), published;

  const fail = (code, text) => coda.error(code, text, { effects: 'none' });
  // 普通授权行并上红包授权行。
  const grantRows = async () => [...await store.listAgentGrants(), ...(packets?.agentRows() ?? [])];
  const grantRow = async id => (await store.getAgentGrant(id)) ?? packets?.agentRow(id) ?? null;

  // `strict`（route、execution-grant 复核路径用）：只有 not_found 算没有身份，别的读失败是答不上；按没有身份往下走会答 null，Core 就结束连接。
  async function identity({ strict = false } = {}) {
    let accord = null;
    try { accord = await coda.get(ACCORD); } catch (e) {
      if (strict && e?.code !== 'not_found') throw fail('service_unavailable', `Accord 暂时读不出来：${message(e)}`);
      /* 没有 Accord：没有身份 */
    }
    return identityOf(accord);
  }
  function identityOf(accord) {
    const friends = Array.isArray(accord?.status?.friends) ? accord.status.friends : [];
    const bound = friends.filter(friend => statusOf(friend) === 'bound');
    return { machine: machineOf(accord), bound: new Set(bound.map(friend => friend.machine).filter(isAuthor)),
      roots: new Set(bound.filter(friend => friend.certified === true).map(friend => friend.author).filter(isAuthor)), listed: machinesOf(accord) };
  }
  // 好友表里各通道带着的机器；好友表读不出时是 null，不拿它判撤权。
  function machinesOf(accord) {
    const friends = accord?.status?.friends;
    return Array.isArray(friends) ? new Set(friends.map(friend => friend?.machine).filter(isAuthor)) : null;
  }
  const getOptional = (kind, id) => coda.get({ kind, id }).catch(error => { if (error?.code === 'not_found') return null; throw error; });
  // 本机发布的、转借上游目标 `agent` 的中转运行时记录；没有给 null。
  async function transitRecord(id, agent) {
    const record = await coda.get({ kind: RUNTIME, id }).catch(error => { if (error?.code !== 'not_found') throw error; });
    return record?.local === true && record.plugin === 'friends' && record.spec?.transit?.upstreamTarget === agent ? record : null;
  }
  // 本机自己的那条 Agent 记录；没有（或不是本机的）给 null。
  async function agentRecord(id) {
    let record;
    try { record = await coda.get({ kind: AGENT, id }); } catch (e) { if (e?.code === 'not_found') return null; throw e; }
    return record?.local === true ? record : null;
  }

  // ---- 定向目录 ----

  const subjectKey = ({ kind, key }) => `${kind}/${key}`;
  const subjectsOf = rows => new Map(rows.map(row => {
    const subject = agentSubject(row);
    return [subjectKey(subject), subject];
  }));

  function syncCatalog(subject) {
    const key = subjectKey(subject), run = chain.then(() => syncCatalogNow(subject));
    chain = run.catch(() => {});
    return run.then(() => { dirty.delete(key); }, error => { dirty.set(key, { subject, error }); onError(error); });
  }

  async function publishCatalog(kind, id, machine, record) {
    if (!record) return retractRpc({ kind, id, author: machine });
    const [mine] = (await coda.query(ACCORD, 'records', { kind, author: machine, id, limit: 1 }))?.records ?? [];
    if (mine?.local === true && isDeepStrictEqual(mine.body, record.body)) return;
    try { await signRpc(record); } catch (e) {
      const bytes = Buffer.byteLength(JSON.stringify(record.body));
      if (e?.code === 'too_large' || bytes > MAX_BODY_BYTES) throw fail('too_large', `定向目录的正文 ${bytes} 字节，超过上限（${MAX_BODY_BYTES} 字节），重试也发不出去：${message(e)}`);
      throw e;
    }
  }

  async function lenderName(machine = owner) {
    const result = await coda.get({ kind: 'coda/machine@1', id: machine }).catch(error => {
      if (error?.code !== 'not_found') throw error;
    });
    const fallback = machine === owner ? hostname() : machine, name = result?.spec?.name;
    return machineNameOk(name) ? [...name].slice(0, 200).join('') : fallback;
  }

  async function syncCatalogNow(subject) {
    if (stopped) return;
    const { machine, roots } = await identity();
    if (stopped) return;
    if (!isAuthor(machine)) throw fail('invalid_state', '读不出本机的机器钥匙，借出 Agent 的目录没有发出');
    const rows = (await grantRows()).filter(row => row.revokedAt === undefined && row.holder.machine === machine
      && subjectKey(agentSubject(row)) === subjectKey(subject)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const legacy = [], agents = [], gateway = runtimeGateway();
    // 原生出借的 lineage 只有本机标记；转借的由 transit 接在上游后面。
    const lineage = packets ? { lineage: [packets.nodeTag()] } : {};
    for (const row of rows) {
      if (row.sourceKind === 'borrowed') {
        const entry = await transit()?.catalogEntry(row);
        if (entry) agents.push(entry);
        continue;
      }
      const record = await agentRecord(row.agent);
      if (!(row.friendMcp && localClaude(record) || lendable(record) || lendsCodex(record))) continue;
      const provider = await isolatedRuntime(record, { legacy: subject.kind === 'machine' });
      const codex = isLocalCodex(record);
      if (codex && !provider) continue;
      const spec = { ...record.spec, friendMcp: true };
      const delegated = provider?.spec.nativeAgent === record.id;
      const offer = provider && { v: 1, target: provider.id, ...runtimeSpec(provider, record) };
      if (!codex && subject.kind === 'machine' && !row.quota) {
        // 无原生绑定的旧运行时与由 v3 升级来的单机授权在 v1 目录保留原隔离目标，只读 v1 的旧借入端升级前后解析出同一目标；
        // 显式 v4 单机授权对原生绑定运行时只经 v2 网关，不在 v1 目录暴露第二个直连隔离目标。
        const isolatedRuntime = offer && (!delegated || !row.subject || row.legacyDirect === true) ? offer : undefined;
        legacy.push({ grant: row.id, spec: { ...spec, ...(isolatedRuntime ? { isolatedRuntime } : {}) } });
      }
      if (row.subject) agents.push({ grant: row.id, agent: row.agent, label: row.label,
        spec: { ...spec, ...(offer && (delegated || subject.kind === 'machine') ? { isolatedRuntime: offer, ...runtimeMetadata(provider.spec) } : {}),
          ...(delegated ? { delegatedRuntime: true } : {}), ...(metered(row) || codex ? { isolatedOnly: true } : {}), ...(quotaShared(row) ? { shareQuota: true } : {}),
          ...(row.kind === 'packet' ? { grantKind: 'packet', packetExpiresAt: row.packet.expiresAt } : {}), ...lineage } });
    }
    if (subject.kind === 'rootAuthor' && roots.has(subject.key)) {
      for (const { offer, record, provider, bridge } of await spaceOffers()) {
        if (offer.subject.key !== subject.key) continue;
        const lender = { author: bridge.spec.author, name: await lenderName(bridge.owner) };
        if (offer.transit) {
          // 同空间别台转借的：与持有机同一份目录规格（中转运行时、持有机算好的 lineage 与档位），另补出借方。
          agents.push({ grant: offer.grant, agent: offer.agent, label: offer.label,
            spec: { ...transitSpec(provider, { expiresAt: offer.expiresAt, lineage: offer.lineage, tiers: offer.tiers }), lender } });
          continue;
        }
        // 同空间别台原生出借的：lineage 记持有机的标签（旧版持有机没发标签时退回本机的，仍在同一空间）。
        agents.push({ grant: offer.grant, agent: offer.agent, label: offer.label,
          spec: { ...record.spec, friendMcp: true, isolatedOnly: true, delegatedRuntime: true, ...(offer.shareQuota ? { shareQuota: true } : {}),
            ...(offer.grantKind === 'packet' ? { grantKind: 'packet', packetExpiresAt: offer.expiresAt } : {}),
            lender, ...(isNodeTag(bridge.status.nodeTag) ? { lineage: [bridge.status.nodeTag] } : lineage),
            ...runtimeMetadata(provider.spec), isolatedRuntime: { v: 1, target: provider.id, ...runtimeSpec(provider, record) } } });
      }
    }
    if (subject.kind === 'machine') await publishCatalog(KIND_AGENTS, agentsId(subject.key), machine, legacy.length
      ? agentsRecord({ holder: machine, grantee: subject.key, bridge: bridgeId, agents: legacy }) : null);
    if (agents.length && !gateway) throw fail('service_unavailable', '隔离网关尚未就绪，目标目录待同步');
    await publishCatalog(KIND_AGENT_TARGETS, agentTargetsId(subject.kind, subject.key), machine, agents.length
      ? agentTargetsRecord({ holder: machine, subject, bridge: bridgeId, gateway, machineName: await lenderName(), agents }) : null);
  }

  const retry = () => { for (const { subject } of dirty.values()) syncCatalog(subject); };
  const syncGrantees = rows => { for (const subject of subjectsOf(rows.filter(row => row.revokedAt === undefined)).values()) syncCatalog(subject); };

  // 本机 Agent 记录变了（模型、名字）或没了：指向它的授权所在的目录重发。订阅不上的写日志，定时重试（见 tick）。
  async function watchAgents() {
    try {
      const handle = await coda.watch(AGENT, ({ id }) => { grantRows().then(all => syncGrantees(all.filter(row => row.agent === id)), onError); });
      if (stopped) return void handle?.dispose?.();
      handles.push(handle);
      watched = true;
    } catch (e) { onError(new Error(`没能订阅本机 Agent 记录的变化（${message(e)}），借出 Agent 的目录定时重试订阅`, { cause: e })); }
  }
  // 定时兜底：补没跟上的目录与没发出去的桥入口、重试 Agent 订阅，并核对隔离运行时的上下线。
  async function tick() {
    retry();
    publishEntry().catch(onError);
    if (!watched) await watchAgents();
    const rows = await grantRows();
    syncGrantees(rows);
    await syncSpace();
    for (const key of (await identity()).roots) syncCatalog({ kind: 'rootAuthor', key });
    for (const row of rows) if (unclean.has(row.id)) await forget(row);
    await drainPackets();
    await transit()?.sync();
  }

  // 本机 Accord 变了：补没跟上的目录；好友表里原来有的机器不见了，授给它的每份授权按撤销撤掉（落盘、断流、forget、撤回目录）。
  function onAccordChange({ type, entry } = {}) {
    authorizationRevision++;
    const { machine, bound, listed } = identityOf(type === 'DELETED' ? null : entry);
    if (type === 'DELETED' || entry) sessions.accord(machine, bound);
    if (listed && lastMachines) for (const gone of lastMachines) if (!listed.has(gone)) dropMachine(gone).catch(onError);
    if (listed) lastMachines = listed;
    retry();
    publishEntry().catch(onError);
    for (const friend of entry?.status?.friends ?? []) {
      if (friend.certified && isAuthor(friend.author)) syncCatalog({ kind: 'rootAuthor', key: friend.author });
    }
  }
  // 启动时与好友表变了时发桥入口；内容没变不重发。
  async function publishEntry() {
    const { machine } = await identity();
    const body = { v: 1, holder: machine, bridge: bridgeId }, text = JSON.stringify(body);
    if (stopped || !ready || !isAuthor(machine) || text === entryPublished) return;
    await coda.call(ACCORD, 'publish', { kind: KIND_BRIDGE_ENTRY, id: BRIDGE_ENTRY_ID, body, audience: ['public'], signer: 'machine', expectAuthor: machine });
    entryPublished = text;
  }
  async function dropMachine(machine) {
    for (const row of await store.listAgentGrants()) if (row.revokedAt === undefined && agentSubject(row).kind === 'machine' && agentSubject(row).key === machine) await revoke({ grant: row.id });
  }

  // ---- 授予、撤销与列出 ----

  function describe(row) {
    const subject = agentSubject(row), live = row.revokedAt === undefined;
    const pending = live && dirty.get(subjectKey(subject))?.error, cleanup = unclean.get(row.id);
    return { grant: row.id, subject, label: row.label ?? '', target: targetId(row.holder.machine, row.id),
      ...(subject.kind === 'machine' ? { machine: subject.key } : {}), agent: row.agent, createdAt: row.createdAt, ...(live ? {} : { revokedAt: row.revokedAt }),
      ...(row.quota ? { quota: row.quota } : {}), ...(quotaShared(row) ? { shareQuota: true } : {}), holder: owner,
      ...(row.kind === 'packet' ? { kind: 'packet', packet: row.packet } : {}),
      status: !live ? 'revoked' : pending ? 'catalog_pending' : 'available', ...(pending ? { catalogError: message(pending) } : {}),
      ...(live && (connected.get(row.id) || sessions.inUse(row.id)) ? { inUse: true } : {}), ...(cleanup ? { cleanup: 'incomplete', cleanupError: cleanup.message } : {}) };
  }

  function runtimeSpec(provider, record) {
    const { agent, title, models, defaultModel, efforts, isolated } = provider.spec;
    return { agent, title, models, defaultModel, efforts, isolated, ...(record.spec.tiers ? { tiers: record.spec.tiers } : {}) };
  }

  async function isolatedRuntime(record, { legacy = false } = {}) {
    if (isCodexAgent(record.spec) && !lendsCodex(record)) return;
    try {
      const providers = (await coda.list(RUNTIME, { scope: 'local' })).filter(provider => provider.local === true
        && provider.plugin === record.spec.plugin && provider.spec.agent === record.spec.agent && provider.spec.isolated === true);
      return providers.find(provider => matchesRuntime(provider, record))
        ?? (!isCodexAgent(record.spec) && legacy && providers.length === 1 && providers[0].spec.nativeAgent === undefined ? providers[0] : undefined);
    } catch (error) { if (error?.code !== 'not_found') throw error; }
  }

  async function runtime(plugin = 'claude') {
    try {
      return (await coda.list(runtimeKind(plugin), { scope: 'local' })).find(record => record.local === true && record.plugin === plugin);
    } catch (error) { if (error?.code !== 'not_found') throw error; }
  }

  function validateQuota(quota) {
    if (quota != null && !agentQuotaOk(quota))
      throw fail('invalid_input', '请填写有效的开始和结束时间（开始早于结束），轮次上限须为非负整数');
  }

  function rejectShareQuota(input) {
    if (input?.shareQuota !== undefined) throw fail('invalid_input', '普通授权一律公开剩余套餐，不再支持 shareQuota 参数');
  }

  async function requireQuotaRuntime(record) {
    if (!record || !await isolatedRuntime(record))
      throw fail('service_unavailable', '设置轮次额度需要本机 Agent 提供支持宿主委托的隔离运行时');
  }

  // 带 `requestId` 的写（经入口机转来的也带着，记在本机这个正本里）：同时到达的同号请求合流成一次（异参直接 conflict）；
  // 入口机替转发生成的授权号（`grant`）与 `holder` 不算参数。授权变更与一条 `pending` 意图同一次落盘，目录同步、断流、清理做完之后
  // 才 describe 定下回答（目录没发出去的 catalog_pending、清理没完成的 cleanup: incomplete 都照实留在回答里），换成完成记录；
  // 这期间（本进程还在做）的查回给 pending。意图里存着刚落盘的那一行（`grantSnapshot`）：同号重试遇到上次中途退出的意图，按它补做副作用再定回答；
  // 查回遇到不在本进程进行中的残留意图，按它只读地给 found，都不读此刻已被后来改名、撤权改过的授权。完成的同号重试给回首次的回答（`replayed: true`）。
  // 内部各写给 `{ value, replayed }`：好友桥据此告诉入口机这次是不是重放。
  const AGENT_REQUEST_IGNORE = ['grant', 'holder'];
  const flights = createInFlight();
  const AFTER = {
    'agents.grant': async row => { await syncCatalog(agentSubject(row)); await syncSpace(); },
    // 启用额度时断开旧 ACP 流，后续连接只能经宿主预占。
    'agents.edit': async (row, { quotaEnabled }) => {
      if (quotaEnabled) {
        authorizationRevision++;
        sessions.revoke(row.id);
        for (const controller of active.get(row.id) ?? []) if (controller.legacy) controller.abort(refused());
      }
      await syncCatalog(agentSubject(row));
      await syncSpace();
    },
    'agents.revoke': async row => {
      authorizationRevision++;
      sessions.revoke(row.id);
      for (const controller of active.get(row.id) ?? []) controller.abort(fail('revoked', '授权已撤销'));
      await forget(row);
      await syncCatalog(agentSubject(row));
      await syncSpace();
    },
  };
  // 副作用做完再定回答；带请求号的把回答记成完成记录。
  async function finish(operation, request, effects, row) {
    await AFTER[operation](row, effects);
    const value = describe(row);
    if (request) await store.completeRequest(request.requestId, value);
    return { value, replayed: false };
  }
  const fromRecord = async (request, record) => (record.status === 'pending'
    ? finish(request.operation, request, record, record.grantSnapshot) : { value: record.outcome, replayed: true });
  const recorded = async request => {
    const record = request && await store.findRequest(request);
    return record ? fromRecord(request, record) : null;
  };

  async function grant(input = {}, entrance) {
    rejectShareQuota(input);
    if (stopped) throw fail('interrupted', '好友网关已停止');
    const request = requestOf('agents.grant', input, AGENT_REQUEST_IGNORE);
    return flights.run(request, () => grantNow(input, entrance, request));
  }

  async function grantNow(input, entrance, request) {
    const { machine, subject, agent, label = '', quota, grant: id } = input;
    const prior = await recorded(request);
    if (prior) return prior;
    if (!ready) throw fail('service_unavailable', down ? `好友桥没能启动（${message(down)}），现在不能授出` : '好友桥还在启动，稍后再授');
    if (machine !== undefined || subject === undefined || subject?.kind === 'machine')
      throw fail('invalid_input', 'Agent 授权只能授给已认证的好友身份，不支持按单台机器授出');
    if (!agentSubjectOk(subject) || subject.kind !== 'rootAuthor')
      throw fail('invalid_input', 'subject 须是 { kind: "rootAuthor", key } 形式的好友根身份');
    if (!agentLabelOk(label)) throw fail('invalid_input', '展示名最多 120 个字符，且不能包含换行或控制字符');
    validateQuota(quota);
    if (!isUuid(agent)) throw fail('invalid_input', `agent 须是本机一条 ${AGENT} 记录的 UUID`);
    const record = await agentRecord(agent);
    if (!record) throw fail('not_found', `本机没有 Agent 记录 ${agent}`);
    const friendMcp = localClaude(record);
    if (lendable(record) && !await runtime('antigravity'))
      throw fail('service_unavailable', '请在出借机更新 Antigravity 插件并确认它已启动');
    if (friendMcp && !await runtime()) throw fail('service_unavailable', '请在出借机更新 Claude 插件并确认它已启动');
    if (isLocalCodex(record)) {
      if (!lendsCodex(record)) throw fail('invalid_input', 'Codex 只能在 macOS 的出借端借出');
    } else if (!friendMcp && !lendable(record)) {
      if (isLocalAntigravity(record)) throw fail('invalid_input', `Antigravity 只能在 macOS 或 Linux 的出借端借出，本机是 ${platform}`);
      throw fail('invalid_input', '好友 Agent 授权只支持本机的 Claude、Antigravity 和 Codex');
    }
    if (isLocalCodex(record) || quota || entrance) await requireQuotaRuntime(record);
    const me = await identity();
    if (!isAuthor(me.machine)) throw fail('invalid_state', '读不出本机的机器钥匙，不能授权');
    const bound = entrance
      ? (await coda.query({ kind: BRIDGE, id: entrance.id }, 'bound-root', { rootAuthor: subject.key })).bound
      : me.roots.has(subject.key);
    if (!bound)
      throw fail('invalid_input', '授权对象须是已互认的好友身份');
    const added = await store.addAgentGrant({ id, holder: { machine: me.machine },
      subject, label: label.trim(), agent, createdAt: now(), friendMcp, quota: quota ?? undefined }, { request, pending: {} });
    if (added.replayed) return fromRecord(request, added.record);
    return finish('agents.grant', request, {}, added.entry);
  }

  async function edit(input = {}) {
    rejectShareQuota(input);
    const request = requestOf('agents.edit', input, ['holder']);
    return flights.run(request, () => editNow(input, request));
  }

  async function editNow(input, request) {
    const { grant: id, agent, label, quota } = input;
    const prior = await recorded(request);
    if (prior) return prior;
    if (!isUuid(id) || label === undefined && quota === undefined || label !== undefined && !agentLabelOk(label))
      throw fail('invalid_input', '请提供授权号及要修改的展示名或额度，展示名最多 120 个字符且不能含换行或控制字符');
    validateQuota(quota);
    const previous = await store.getAgentGrant(id);
    if (!previous || previous.revokedAt !== undefined || agent !== undefined && agent !== previous.agent)
      throw fail('not_found', `没有有效的 Agent 授权 ${id}`);
    if (quota && !previous.quota) await requireQuotaRuntime(await agentRecord(previous.agent));
    const effects = { quotaEnabled: Boolean(quota && !previous.quota) };
    const done = await store.editAgentGrant(id, { label: label?.trim(), quota }, { request, pending: effects });
    if (!done) throw fail('not_found', `没有有效的 Agent 授权 ${id}`);
    if (done.replayed) return fromRecord(request, done.record);
    return finish('agents.edit', request, effects, done.entry);
  }

  async function revoke(input = {}) {
    const request = requestOf('agents.revoke', input, ['holder']);
    return flights.run(request, () => revokeNow(input, request));
  }

  async function revokeNow(input, request) {
    const { grant: id, agent } = input;
    const prior = await recorded(request);
    if (prior) return prior;
    if (!isUuid(id)) throw fail('invalid_input', 'grant 须是授权号');
    if (agent !== undefined && (await store.getAgentGrant(id))?.agent !== agent)
      throw fail('not_found', `没有 Agent 授权 ${id}`);
    // 先落盘：之后来的连接读到已撤就拒。
    const done = await store.revokeAgentGrant(id, undefined, { request, pending: {} });
    if (!done) throw fail('not_found', `没有 Agent 授权 ${id}`);
    if (done.replayed) return fromRecord(request, done.record);
    return finish('agents.revoke', request, {}, done.entry);
  }

  async function forgetLegacy(row) {
    try {
      if (row.friendMcp) {
        const target = await runtime();
        if (target) await coda.call({ kind: runtimeKind('claude'), id: target.id }, 'forget', { grant: row.id });
      } else {
        const record = await agentRecord(row.agent);
        if (isLocalCodex(record)) return;
        const target = (!record || isLocalAntigravity(record)) && await runtime('antigravity');
        if (target) await coda.call({ kind: runtimeKind('antigravity'), id: target.id }, 'forget', { grant: row.id });
      }
    } catch (error) { if (error.code !== 'not_found') throw error; }
  }

  async function forgetParticipant(row, entry) {
    if (entry.delegated) {
      const provider = await coda.get({ kind: RUNTIME, id: entry.target });
      // 本机发布的中转运行时：交给 Core 停流、叫上游 forget、清理映射。
      if (provider?.local && provider.plugin === 'friends' && provider.spec.transit) return coda.isolated.stop({ runtime: entry.target, participant: entry.participant });
      const target = provider?.local && await runtime(provider.plugin);
      if (!target) throw fail('not_found', '隔离运行时尚不可用');
      const peers = entry.isolation ? [entry.isolation] : await legacyIsolationPeers(row);
      for (const peer of peers) await coda.call({ kind: runtimeKind(provider.plugin), id: target.id }, 'forget-isolated',
        { runtime: entry.target, participant: entry.participant, peer });
      // 保留参与者与原授权的绑定，拒绝拿另一份授权接着使用。
    } else {
      await coda.call({ kind: RUNTIME, id: entry.target }, 'forget', { participant: entry.mapped });
      await store.removeAgentParticipant(entry);
    }
  }

  async function forget(row) {
    const legacy = forgetLegacy(row);
    const isolated = store.listAgentParticipants(row.id).then(async entries => {
      const results = await Promise.allSettled(entries.map(entry => forgetParticipant(row, entry)));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    });
    const results = await Promise.allSettled([legacy, isolated]);
    const failure = results.find(result => result.status === 'rejected')?.reason;
    if (failure) {
      const error = Object.assign(new Error(`Agent 授权 ${row.id} 的借出状态清理没完成（${message(failure)}），下次启动会重放 forget`), { code: 'forget_failed', cause: failure });
      unclean.set(row.id, error);
      onError(error);
      return;
    }
    unclean.delete(row.id);
  }

  async function legacyIsolationPeers(row) {
    const accord = await coda.get(ACCORD), subject = agentSubject(row);
    return accord.status.friends.filter(friend => subject.kind === 'machine' ? friend.machine === subject.key : friend.author === subject.key)
      .filter(friend => isAuthor(friend.machine)).map(friend => ({ machine: friend.machine,
        ...(friend.certified && isAuthor(friend.author) ? { rootAuthor: friend.author } : {}) }));
  }

  const localList = async () => ({ grants: (await grantRows()).map(describe) });

  async function bridges() {
    return (await coda.list(BRIDGE)).filter(bridge => bridge.plugin === 'friends' && isAuthor(bridge.spec.author));
  }

  // 同空间别的持有机此刻离线的：它的授权读不到，记进 `memberErrors`（`{ holder, code }`，有才带），页面据此不把读不到当成没有授权。
  // 页面给 `local: true`：逐台读各台自己的正本、自己聚合，所以只回本机持有的行，不向别的持有机查（也就不产生 `memberErrors`）；CLI 不带它，照旧跨机列。
  // 每一行的 `idempotentRequests`：经本机改这一行（agents.edit、agents.revoke）落盘的那份正本按 requestId 记账、同号重试只生效一次——
  // 本机持有的是 true；别台持有的只有那台在自己的好友桥记录上声明过才是 true（同 targets）。
  const list = async input => {
    const local = await localList(), memberErrors = [];
    if (input?.local === true) return { grants: local.grants.map(grant => ({ ...grant, idempotentRequests: true })) };
    const others = await Promise.all((await bridges()).filter(bridge => !bridge.local)
      .map(async ({ id, owner: holder, status }) => {
        try { return (await coda.query({ kind: BRIDGE, id }, 'list-grants', {})).grants.map(grant => ({ ...grant, idempotentRequests: status?.idempotentRequests === true })); }
        catch (error) { if (error.code !== 'peer_offline') throw error; memberErrors.push({ holder, code: error.code }); return []; }
      }));
    return { grants: [...local.grants.map(grant => ({ ...grant, idempotentRequests: true })), ...others.flat()], ...(memberErrors.length ? { memberErrors } : {}) };
  };

  // 本机正本里的查回：残留的意图（不在本进程进行中）按意图里的快照只读给 found。请求表与远程执行授权共用，grants.* 记下的按查无给。
  // 盘上还没有记录、而 agents.* 的这次写在读盘前后在本进程进行中（已受理、还在落盘前的校验里）给 pending；grants.* 的在途不算。
  async function localLookup(requestId) {
    const running = flights.has(requestId, AGENT_OPERATIONS), record = await store.lookupRequest(requestId);
    if (record && !AGENT_OPERATIONS.has(record.operation)) return { status: 'not-found' };
    if (!record && (running || flights.has(requestId, AGENT_OPERATIONS))) return LOOKUP_PENDING;
    return record?.status === 'pending' && !flights.has(requestId, AGENT_OPERATIONS) ? { status: 'found', operation: record.operation, outcome: describe(record.grantSnapshot) } : lookupOf(record);
  }

  // 只读查回写操作的请求号（不看重试窗口）：`holder` 是别的持有机就经它的好友桥问它的正本；正本还查无、而本机转给这台（不是别台）的这次写还在途，给 pending。
  async function lookup(input = {}) {
    const requestId = lookupId(input), { holder } = input;
    if (holder && holder !== owner) {
      const toHolder = request => request.holder === holder;
      const running = forwards.has(requestId, AGENT_OPERATIONS, toHolder), bridge = (await bridges()).find(one => one.owner === holder);
      if (!bridge) throw noBridge();
      const found = await coda.query({ kind: BRIDGE, id: bridge.id }, 'lookup-request', { requestId });
      return found?.status === 'not-found' && (running || forwards.has(requestId, AGENT_OPERATIONS, toHolder)) ? LOOKUP_PENDING : found;
    }
    return localLookup(requestId);
  }

  // 正本持有机：调用方给的 `holder` 优先，没给才按 Agent 记录此刻的 owner。带 `requestId` 的写必须给 `holder`（页面首次写时固定下来，
  // 重试照它投，不因记录的 owner 变了改投别台）。转给别台的：同号同时到达的在这里合流成一次，正本说是重放的（`requestReplayed`）不再同步本机入口目录。
  const MANAGED = { grant, 'edit-grant': edit, 'revoke-grant': revoke };
  const OPERATIONS = { grant: 'agents.grant', 'edit-grant': 'agents.edit', 'revoke-grant': 'agents.revoke' };
  const AGENT_OPERATIONS = new Set(Object.values(OPERATIONS));
  const forwards = createInFlight();
  async function manage(operation, input = {}) {
    if (operation !== 'revoke-grant') rejectShareQuota(input);
    const request = requestOf(OPERATIONS[operation], input, operation === 'grant' ? ['grant'] : []);
    if (request && !input.holder) throw fail('invalid_input', '带 requestId 的 Agent 授权写须给出正本持有机 holder');
    const record = !input.holder && input.agent && await coda.get({ kind: AGENT, id: input.agent }).catch(error => {
      if (error.code !== 'not_found') throw error;
    });
    const holder = input.holder ?? record?.owner;
    if (holder && holder !== owner) return forwards.run(request && { ...request, holder }, () => forward(operation, holder, input));
    return (await MANAGED[operation](input)).value;
  }

  // 本机（入口）找不到持有机的好友桥：还没转到正本就拒了，标 `routed: false`——不是正本的业务答复，页面不据此把结果不明的写结案为失败。
  // 持有机的桥没声明 `idempotentRequests`（旧版的 grant、edit-grant、revoke-grant 入参不收 requestId、且不许多余字段）：没带 requestId 的照旧转过去；
  // 带了的不转（同样 `routed: false`）——去掉它转过去，结果不明的重试就成了又一次授予或改动。
  const noBridge = () => Object.assign(fail('not_found', '持有机没有 Agent 授权管理入口'), { routed: false });
  async function forward(operation, holder, input) {
    const bridge = (await bridges()).find(one => one.owner === holder);
    if (!bridge) throw noBridge();
    const { holder: _holder, requestId, ...args } = input;
    if (requestId !== undefined) {
      if (bridge.status?.idempotentRequests !== true) throw Object.assign(fail('unsupported', '持有机此刻没有声明按请求号恢复，没有转发这次带请求号的写'), { routed: false });
      args.requestId = requestId;
    }
    if (operation === 'grant') args.grant ??= randomUUID();
    const { requestReplayed, ...result } = await coda.call({ kind: BRIDGE, id: bridge.id }, operation, args);
    if (!requestReplayed) await syncCatalog(agentSubject(result));
    return result;
  }
  // 好友桥上入口机转来的写：重放的回答带上 `requestReplayed: true`（入口机去掉它再给页面）。
  const bridged = ({ value, replayed }) => (replayed ? { ...value, requestReplayed: true } : value);

  function syncSpace() {
    const pass = projection.then(async () => {
      const { machine } = await identity();
      if (!isAuthor(machine) || stopped) return;
      const offers = [];
      for (const row of await grantRows()) {
        if (row.revokedAt !== undefined || row.subject?.kind !== 'rootAuthor') continue;
        if (row.transitRuntime) {
          // 转发借入目标的红包：本机中转运行时还在、上游 lineage 对本空间不成环才发（同 catalogEntry），lineage 已接上本机标签。
          const entry = await transit()?.catalogEntry(row);
          const tiers = entry?.spec.isolatedRuntime.tiers;
          if (entry) offers.push({ transit: true, agent: row.agent, grant: row.id, runtime: row.transitRuntime, subject: row.subject, label: row.label,
            grantKind: 'packet', expiresAt: row.packet.expiresAt, lineage: entry.spec.lineage, ...(tiers ? { tiers } : {}) });
          continue;
        }
        const record = await agentRecord(row.agent);
        const provider = native(record) && await isolatedRuntime(record);
        if (provider) offers.push({ agent: row.agent, grant: row.id, runtime: provider.id, subject: row.subject, label: row.label, ...(quotaShared(row) ? { shareQuota: true } : {}),
          ...(row.kind === 'packet' ? { grantKind: 'packet', expiresAt: row.packet.expiresAt } : {}) });
      }
      // idempotentRequests：本机这份正本按 requestId 记账（同号重试只生效一次），同空间的入口据此才给经它转来的授予标可自动重发。
      const next = { spec: { author: machine }, status: { offers, idempotentRequests: true, ...(packets ? { nodeTag: packets.nodeTag() } : {}) } };
      if (isDeepStrictEqual(next, published)) return;
      await coda.put({ kind: BRIDGE, key: BRIDGE_KEY }, next);
      published = next;
    }).catch(onError);
    projection = pass;
    return pass;
  }

  async function resources() {
    const [agents, providers] = await Promise.all([coda.list(AGENT), coda.list(RUNTIME).catch(error => {
      if (error.code !== 'not_found') throw error;
      return [];
    })]);
    return { agents: agents.filter(native), providers };
  }

  async function spaceOffers() {
    const [{ agents, providers }, entries] = await Promise.all([resources(), bridges()]);
    return entries.filter(bridge => !bridge.local).flatMap(bridge => (bridge.status.offers ?? []).flatMap(offer => {
      if (offer.transit === true) {
        // 转借的：持有机发布的中转运行时（上游目标不是原生 Agent，不在 agents 里）。
        const provider = providers.find(one => one.id === offer.runtime && one.owner === bridge.owner && one.plugin === 'friends'
          && one.spec?.transit?.upstreamTarget === offer.agent);
        return provider ? [{ offer, record: null, provider, bridge }] : [];
      }
      const record = agents.find(one => one.id === offer.agent && one.owner === bridge.owner);
      const provider = record && providers.find(one => one.id === offer.runtime && matchesRuntime(one, record));
      return provider ? [{ offer, record, provider, bridge }] : [];
    }));
  }

  // 本空间各台（本机与同空间别台的桥记录上发布的）不透明节点标记：转借防环按整个空间判。
  async function spaceTags() {
    const tags = new Set([packets.nodeTag()]);
    for (const bridge of await bridges()) if (isNodeTag(bridge.status?.nodeTag)) tags.add(bridge.status.nodeTag);
    return tags;
  }

  // `idempotentRequests`：这个 Agent 的 agents.grant 经本机入口落盘的那份正本按 requestId 记账、同号重试只生效一次。本机持有的落在本机这份正本，是 true；
  // 别台持有的转给那台落盘，只有那台在自己的好友桥记录上声明过才是 true（旧版持有机不声明，重发会在那边多出一份授权）。
  // 旧版入口整个不带这个字段；页面只对标了 true 的自动重发结果不明的授予。
  const targets = async () => {
    if (!ready) return [];
    const [{ agents, providers }, entries] = await Promise.all([resources(), bridges()]);
    const available = agents.filter(record => providers.some(provider => matchesRuntime(provider, record))
      && (record.local ? localClaude(record) || lendable(record) || lendsCodex(record) : entries.some(bridge => bridge.owner === record.owner)));
    return Promise.all(available.map(async entry => ({ id: entry.id, title: entry.spec.title || entry.spec.agent,
      ...(!entry.local ? { holder: entry.owner, machineName: await lenderName(entry.owner) } : {}),
      idempotentRequests: entry.local || entries.find(bridge => bridge.owner === entry.owner)?.status?.idempotentRequests === true })));
  };

  // ---- 好友桥 ----

  const refused = () => fail('forbidden', '来访身份没有这份 Agent 授权');
  const UNSETTLED = { code: 'unsupported', message: '出借方的 Agent 插件暂不支持红包结算' };

  function manageFrom(ctx) {
    const { caller } = ctx;
    if (ctx.record.id !== bridgeId || !caller?.machine || caller.plugin !== 'friends' || caller.friend || caller.delegatedFriend)
      throw refused();
    return caller.machine;
  }

  async function bindParticipant({ agent, grant, runtime, participant }, { record, caller, signal }) {
    if (record.id !== bridgeId || stopped || !caller?.delegatedFriend?.rootAuthor) throw refused();
    // 同空间入口发现的可能是红包授权：普通授权与红包正本都要查得到；撤了、过期的由下面的参与者核对拦下。
    const row = await grantRow(grant);
    const { machine } = await identity({ strict: true });
    if (row?.transitRuntime) {
      // 转借的红包授权：绑在发包时落盘的本机中转运行时上，上游目标不是本机原生 Agent。
      if (row.agent !== agent || row.transitRuntime !== runtime || row.holder.machine !== machine || agentSubject(row).kind !== 'rootAuthor'
        || !await transitRecord(runtime, agent)) throw refused();
    } else {
      const resource = row?.agent === agent && row.holder.machine === machine && await agentRecord(agent);
      const provider = native(resource) && await isolatedRuntime(resource);
      if (!provider || provider.id !== runtime || agentSubject(row).kind !== 'rootAuthor') throw refused();
    }
    signal.throwIfAborted();
    if (!await store.checkAgentParticipant({ grant, target: runtime, participant, caller, create: true })) throw refused();
    return {};
  }

  async function executionGrant({ target, participant, authorizationId, legacyMachine }, { caller }) {
    if (caller?.machine !== owner || !['claude', 'antigravity', 'codex'].includes(caller.plugin) || caller.friend || caller.delegatedFriend)
      throw refused();
    const provider = await coda.get({ kind: RUNTIME, id: target });
    if (provider?.local !== true || provider.plugin !== caller.plugin || !provider.spec.nativeAgent) return null;
    if (caller.plugin === 'codex') {
      const record = await agentRecord(provider.spec.nativeAgent);
      if (legacyMachine || !lendsCodex(record) || !matchesRuntime(provider, record)) return null;
    }
    const { machine: holder } = await identity({ strict: true });
    const policy = await store.agentExecutionGrant({ target, participant, authorizationId, agent: provider.spec.nativeAgent, holder, legacyMachine });
    if (!policy || caller.plugin === 'codex' && agentSubject(policy.row).kind !== 'rootAuthor') return null;
    // 红包授权：运行时此刻不再声明由好友插件结算（适配器降级）就不开新轮。
    return grantPolicy(policy, () => (provider.spec.settlementOwner === 'friends' ? null : UNSETTLED));
  }

  // 一份授权此刻的执行授权（纯只读）。红包授权：只读正本此刻的状态，不能用（本层，或 `upstream()` 说上游已知不可用）就给结构化的拒绝且 limit 为 0，
  // 能用就要求每轮结算、一次只跑一轮。
  function grantPolicy({ row, isolation }, upstream = () => null) {
    const head = { subject: agentSubject(row), id: row.id, ...(isolation ? { isolation } : {}) };
    if (row.kind === 'packet') {
      const denied = packetDenial(row.packet, now()) ?? upstream();
      return { ...head, from: 0, to: row.packet.expiresAt, ...(denied ? { limit: 0, denied }
        : { limit: Number.MAX_SAFE_INTEGER, maxInflight: 1, settlementRevision: row.packet.settledRevision, requireSettlement: true }) };
    }
    return { ...head, ...(row.quota ?? { from: 0, to: Number.MAX_SAFE_INTEGER, limit: Number.MAX_SAFE_INTEGER }) };
  }

  // 本机中转运行时 `target`（转借上游目标 `upstreamTarget`）上参与者的执行授权：只认绑在它上面、按好友根身份授出的转发红包授权。
  async function transitGrant({ target, upstreamTarget, participant, authorizationId, upstream }) {
    const { machine: holder } = await identity({ strict: true });
    const policy = await store.agentExecutionGrant({ target, participant, authorizationId, agent: upstreamTarget, holder });
    if (!policy || policy.row.sourceKind !== 'borrowed' || policy.row.transitRuntime !== target || agentSubject(policy.row).kind !== 'rootAuthor') return null;
    return grantPolicy(policy, upstream);
  }

  async function register(name, handler) {
    if (stopped) return;
    const handle = await coda.stream(BRIDGE, name, handler);
    if (stopped) handle?.dispose?.();
    else handles.push(handle);
  }

  const sessions = createSessionV2({
    now, timers, fail, occupied: id => [...mcpLinks.keys()].some(connection => connection.toLowerCase() === id),
    async authorize(friend, id, opening, signal) {
      // Read identity last. Accord notifications and revokes invalidate reads already in flight.
      for (;;) {
        signal.throwIfAborted();
        const revision = authorizationRevision;
        const row = isAuthor(friend) ? await store.getAgentGrant(id) : null;
        signal.throwIfAborted();
        const subject = row && agentSubject(row);
        const matches = subject?.kind === 'machine' && subject.key === friend;
        const record = matches && !row.quota && row.revokedAt === undefined ? await agentRecord(row.agent) : null;
        signal.throwIfAborted();
        const supported = record && (row.friendMcp ? localClaude(record) : lendable(record));
        const provider = opening && supported ? await runtime(record.spec.plugin) : null;
        signal.throwIfAborted();
        const me = await identity();
        signal.throwIfAborted();
        if (stopped) throw fail('stopped', '好友桥已停止');
        if (revision !== authorizationRevision) continue;
        const valid = () => revision === authorizationRevision && !stopped;
        if (!matches || row.holder.machine !== me.machine) return { valid, reason: 'forbidden' };
        if (!me.bound.has(friend)) return { valid, reason: 'friend_removed' };
        if (row.revokedAt !== undefined) return { valid, reason: 'revoked' };
        if (!supported) return { valid, reason: 'forbidden' };
        const plugin = record.spec.plugin;
        return { valid, ref: provider && { kind: runtimeKind(plugin), id: provider.id, plugin, machine: me.machine } };
      }
    },
    openRuntime({ kind, id }, params, signal, body) {
      return coda.openStream({ kind, id }, 'session', {
        search: '?' + new URLSearchParams(body === undefined ? { ...params, bridge: bridgeId } : params), signal,
        ...(body === undefined ? {} : { body, headers: { 'content-type': 'application/x-ndjson' } }),
      });
    },
  });

  // 一次来访：先登记中止的手柄、再读授权，撤权落盘之后来的读得到已撤，落盘之前登记的会被撤权中止。
  async function bridge(name, request, { input, caller, signal }) {
    const peer = caller?.delegatedFriend ?? caller?.friend, friend = peer?.machine;
    const controller = Object.assign(new AbortController(), { legacy: true }), held = active.get(input.grant) ?? new Set();
    active.set(input.grant, held.add(controller));
    let counted = false, mcpLink, runtimeKey;
    const release = () => {
      held.delete(controller);
      if (runtimeKey) {
        runtimeLinks.delete(runtimeKey);
        controller.abort();
      }
      if (mcpLink && mcpLinks.get(input.connection) === mcpLink) mcpLinks.delete(input.connection);
      if (!held.size && active.get(input.grant) === held) active.delete(input.grant);
      if (counted) { counted = false; const left = connected.get(input.grant) - 1; if (left) connected.set(input.grant, left); else connected.delete(input.grant); }
    };
    try {
      const row = isAuthor(friend) ? await grantRow(input.grant) : null;
      const both = AbortSignal.any([signal, controller.signal]);
      if (!metered(row) && row?.revokedAt === undefined && row?.subject?.kind === 'rootAuthor' && caller?.friend && !caller.friend.rootAuthor) {
        // 自身桥的普通好友入站不带 rootAuthor，由宿主重新验签后交给同一处理函数。
        const upstream = await coda.openStream({ kind: BRIDGE, id: bridgeId }, name, {
          search: new URL(request.url).search, signal: both, delegateFriend: owner,
          headers: passHeaders(name, 'request', request.headers), ...(request.body ? { body: request.body } : {}),
        });
        release();
        return upstream;
      }
      const record = row && !metered(row) && row.revokedAt === undefined && matchesAgentSubject(row, caller) ? await agentRecord(row.agent) : null;
      const me = record && await identity();
      const ok = row && record && row.holder.machine === me.machine && (row.friendMcp ? localClaude(record) : lendable(record));
      if (!ok || stopped || controller.signal.aborted) throw refused();
      const { grant, callback, ...rest } = input;
      const plugin = record.spec.plugin;
      let target, params, lifetime = both;
      if (RUNTIME_STREAMS.includes(name)) {
        if (row.subject?.kind === 'rootAuthor') throw refused();
        if (!caller.delegatedFriend && !me.bound.has(friend)) throw refused();
        const provider = await isolatedRuntime(record, { legacy: true });
        if (!provider || provider.id !== input.target) throw fail('not_found', '授权指向的隔离运行时已不可用');
        target = { kind: RUNTIME, id: provider.id };
        const key = JSON.stringify([grant, friend, provider.id, input.connection]);
        const link = runtimeLinks.get(key);
        if (name === 'runtime-out') {
          if (link) throw refused();
          both.throwIfAborted();
          runtimeKey = key;
          const connection = randomUUID();
          runtimeLinks.set(key, { connection, signal: both });
          const participant = await store.bindAgentParticipant({ grant, target: provider.id, participant: input.participant, caller });
          if (!participant) throw refused();
          params = { participant, connection };
        } else {
          if (!link || link.signal.aborted) throw refused();
          lifetime = AbortSignal.any([both, link.signal]);
          params = { connection: link.connection };
        }
      } else {
        if (!['acp-out', 'acp-in'].includes(name)) throw refused();
        const prior = mcpLinks.get(input.connection);
        if (name === 'acp-out') {
          if (!callback) throw fail('unsupported', '请在借用机更新 Friends 和 Magpie，再打开好友 Agent');
          if (prior || sessions.reserved(input.connection.toLowerCase())) throw refused();
          mcpLink = { grant: row.id, machine: friend, plugin, callback, channel: peer.channel, scope: peer.scope, signal: both };
          mcpLinks.set(input.connection, mcpLink);
        } else if (!prior || prior.grant !== row.id || prior.machine !== friend || prior.signal.aborted) throw refused();
        const provider = await runtime(plugin);
        if (!provider) throw fail('service_unavailable', `请在出借机更新并启用 ${row.friendMcp ? 'Claude' : 'Antigravity'} 插件`);
        target = { kind: runtimeKind(plugin), id: provider.id };
        params = { ...rest, grant: row.id, bridge: bridgeId };
      }
      lifetime.throwIfAborted();
      const upstream = await coda.openStream(target, target.kind === RUNTIME ? name : 'session', { search: `?${new URLSearchParams(params)}`, signal: lifetime,
        headers: passHeaders(name, 'request', request.headers), ...(WRITES.has(name) ? { body: request.body } : {}) });
      const init = { status: upstream.status, headers: passHeaders(name, 'response', upstream.headers) };
      if (!upstream.body) { release(); return new Response(null, init); }
      if (name === 'acp-out' || name === 'runtime-out') { counted = true; connected.set(input.grant, (connected.get(input.grant) ?? 0) + 1); }
      // 原样转：读的一方走了（取消）、上游断了、来访者走了或撤权，管道两头一起放手。
      const { readable, writable } = new TransformStream();
      upstream.body.pipeTo(writable, { signal: lifetime }).catch(() => {}).finally(release);
      return new Response(readable, init);
    } catch (e) { release(); throw e; }
  }

  // 好友读出借 Agent 的脱敏额度：只读持有机本地已有的缓存，不启动 Agent、不绑参与者、不占轮次。
  // 授权由实际持有机复验；同空间里不在本机的授权单跳交给持有机，身份与授权在那里重新核对。
  async function quotaSummary(request, { input, caller, signal }) {
    const friend = (caller?.delegatedFriend ?? caller?.friend)?.machine;
    if (stopped || !isAuthor(friend)) throw refused();
    const row = await grantRow(input.grant);
    const forward = (id, delegateFriend) => coda.openStream({ kind: BRIDGE, id }, 'quota-summary', { search: new URL(request.url).search, signal, delegateFriend });
    if (!row) {
      const remote = !caller.delegatedFriend && (await spaceOffers()).find(({ offer }) => offer.grant === input.grant);
      if (!remote) throw refused();
      return forward(remote.bridge.id, remote.bridge.owner);
    }
    // 自身桥的普通好友入站不带 rootAuthor，由宿主重新验签后交给同一处理函数。
    if (row.revokedAt === undefined && row.subject?.kind === 'rootAuthor' && caller.friend && !caller.friend.rootAuthor) return forward(bridgeId, owner);
    const record = row.revokedAt === undefined && quotaShared(row) && matchesAgentSubject(row, caller) ? await agentRecord(row.agent) : null;
    const me = record && await identity({ strict: true });
    if (!record || !native(record) || stopped || row.holder.machine !== me.machine
      || !caller.delegatedFriend && agentSubject(row).kind === 'machine' && !me.bound.has(friend)) throw refused();
    return new Response(JSON.stringify(await readQuotaSummary(coda, record.spec.plugin, now())), { headers: { 'content-type': 'application/json' } });
  }

  // ---- 红包 ----

  // 好友直连的入站不带 rootAuthor：经本机桥再委托一次，由宿主重新验签后带着根身份交回同一处理函数。
  const redelegate = (name, request, { caller, signal }) => caller.friend && !caller.friend.rootAuthor
    && coda.openStream({ kind: BRIDGE, id: bridgeId }, name, { search: new URL(request.url).search, signal, delegateFriend: owner });
  const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

  // 好友领一份红包：只认宿主核过、且已互认的好友根身份；同一根身份重复领给回原来那份。拒领（过期、领完、收回、身份已换）答 ok: false。
  // 同空间入口：issuer（签名体里的正本机）是同空间别台的，直接以原始好友入站单跳交给它的桥，由宿主在这一跳核根身份并带上
  // delegatedFriend；不先同机自委托（自委托之后宿主不再给二次委托）。正本机认这一跳（来访者只和入口互认），不再往下转。
  // 所有入口最终都在正本机同一笔事务里按 (红包, 根身份) 限领一次。
  async function packetClaim(request, ctx) {
    const { caller } = ctx, peer = caller?.delegatedFriend ?? caller?.friend;
    if (stopped || !packets || !isAuthor(peer?.machine)) throw refused();
    const { issuer } = ctx.input;
    if (caller.friend && isAuthor(issuer) && issuer !== (await identity({ strict: true })).machine) {
      const holder = (await bridges()).find(bridge => !bridge.local && bridge.spec.author === issuer);
      if (!holder) throw refused();
      return coda.openStream({ kind: BRIDGE, id: holder.id }, 'packet-claim', { search: new URL(request.url).search, signal: ctx.signal, delegateFriend: holder.owner });
    }
    const forwarded = redelegate('packet-claim', request, ctx);
    if (forwarded) return forwarded;
    const { machine, roots } = await identity({ strict: true });
    const packet = packets.packet(ctx.input.packet);
    const relayed = Boolean(caller.delegatedFriend) && caller.plugin === 'friends' && Boolean(caller.machine) && caller.machine !== owner;
    if (!isAuthor(peer.rootAuthor) || !relayed && !roots.has(peer.rootAuthor) || !packet || packet.issuerMachine !== machine) throw refused();
    // 领取方确认时选定的根身份（expectedRoot）与宿主认证的来访根身份对不上（开流前后换了身份）：查重、扣份之前就拒，不按请求体代领。
    const { expectedRoot } = ctx.input;
    if (expectedRoot !== undefined && expectedRoot !== peer.rootAuthor) {
      return json({ ok: false, code: 'conflict', message: '你这台电脑的个人身份已经变了，和确认领取时选的不一样：请重新打开红包确认后再领' });
    }
    // 领取方确认的分享码（codeDigest）与正本存的不是同一个：同样在查重、扣份之前就拒。
    if (ctx.input.codeDigest !== undefined && ctx.input.codeDigest !== packetCodeDigest(packet.code)) {
      return json({ ok: false, code: 'conflict', message: '你确认的分享码和发放方的红包对不上，没有领取' });
    }
    const answer = (grant, created) => json({ ok: true, created, grant: grant.grantId, agentName: packet.agentName, budgetMicroUsd: grant.budgetMicroUsd,
      expiresAt: grant.expiresAt, status: grant.status });
    // 已领过的（上次的应答丢了来重试）先按正本给回原来那份：运行时离线、红包到期都不挡。
    const prior = packets.claimOf(packet.packetId, peer.rootAuthor);
    if (prior) return answer(prior, false);
    // 转发借入目标的：领到的授权绑在发包时落盘的中转运行时上；上游已知不可用、或上游 lineage 后来对本空间成环（同空间标记晚到）就先不给领。
    const relay = packet.sourceKind === 'borrowed' && transit();
    const upstream = packet.sourceKind !== 'borrowed' ? null : relay ? await relay.relayDenial(packet.sourceId, packet.upstreamLineage) : { message: '转借暂不可用' };
    if (upstream) return json({ ok: false, code: 'service_unavailable', message: `${upstream.message}，稍后再领` });
    const provider = packet.sourceKind === 'borrowed' ? { id: packet.transitRuntimeId } : (await packetSource(packet.sourceId)).provider;
    if (!provider) return json({ ok: false, code: 'service_unavailable', message: '出借方的 Agent 暂时不可用，稍后再领' });
    // 原生的：隔离运行时此刻还要声明由好友插件结算（适配器降级后不再声明的先不给领，不扣份）。
    if (packet.sourceKind !== 'borrowed' && provider.spec?.settlementOwner !== 'friends') return json({ ok: false, ...UNSETTLED, message: `${UNSETTLED.message}，稍后再领` });
    let claimed;
    try { claimed = packets.claim({ packetId: packet.packetId, rootAuthor: peer.rootAuthor, granteeMachine: peer.machine, providerId: provider.id }); }
    catch (error) {
      if (!['revoked', 'expired', 'exhausted', 'not_found'].includes(error.code)) throw error;
      return json({ ok: false, code: error.code, message: error.message });
    }
    drainPackets();
    return answer(claimed.grant, claimed.created);
  }

  // 好友读自己那份红包的余额：只有这份的额度、已扣、剩余、过期时刻、状态与待核算，不碰出借方的套餐。
  // 同空间里不在本机的红包授权单跳交给正本机，身份与授权在那里重新核对（同 quota-summary）。
  async function packetBudget(request, ctx) {
    const peer = ctx.caller?.delegatedFriend ?? ctx.caller?.friend;
    if (stopped || !packets || !isAuthor(peer?.machine)) throw refused();
    const row = packets.agentRow(ctx.input.grant);
    if (!row) {
      const remote = !ctx.caller.delegatedFriend && (await spaceOffers()).find(({ offer }) => offer.grant === ctx.input.grant && offer.grantKind === 'packet');
      if (!remote) throw refused();
      return coda.openStream({ kind: BRIDGE, id: remote.bridge.id }, 'packet-budget', { search: new URL(request.url).search, signal: ctx.signal, delegateFriend: remote.bridge.owner });
    }
    const forwarded = redelegate('packet-budget', request, ctx);
    if (forwarded) return forwarded;
    const { machine } = await identity({ strict: true });
    if (row.holder.machine !== machine || !matchesAgentSubject(row, ctx.caller)) throw refused();
    const grant = packets.grant(row.id);
    // 转发的：本层能用但上游已知不可用或对本空间成环时如实说上游不可用，不带上游的余额与身份。
    const status = grant.status === 'active' && row.sourceKind === 'borrowed'
      && await transit()?.relayDenial(row.agent, packets.packet(row.packet.packetId)?.upstreamLineage) ? 'upstream_unavailable' : grant.status;
    return json({ kind: 'packet_budget', grant: grant.grantId, budgetMicroUsd: grant.budgetMicroUsd, spentMicroUsd: grant.spentMicroUsd,
      remainingMicroUsd: grant.remainingMicroUsd, expiresAt: grant.expiresAt, status, unpricedTokens: grant.unpricedTokens,
      pendingAudit: grant.unresolvedCount > 0 || grant.pendingRecheck > 0 });
  }

  // 红包的来源：本机可借出的原生 Agent 与它绑定的隔离运行时（发包门禁与领取都看它）。
  async function packetSource(agent) {
    const record = isUuid(agent) ? await agentRecord(agent) : null;
    const lendableRecord = record && (localClaude(record) || lendable(record) || lendsCodex(record));
    return { record: lendableRecord ? record : null, provider: lendableRecord ? await isolatedRuntime(record) : undefined, friendMcp: Boolean(record && localClaude(record)) };
  }

  // 撤掉的红包授权：断开在用的连接、清理隔离会话；清理没做完就抛出，outbox 留着这条下次再清。
  async function packetRevoked(row) {
    authorizationRevision++;
    sessions.revoke(row.id);
    for (const controller of active.get(row.id) ?? []) controller.abort(fail('revoked', '红包已收回'));
    await forget(row);
    if (unclean.has(row.id)) throw unclean.get(row.id);
  }

  // 领取、撤权后补的目录发布与清理：做成一条删一条，没做成的留着，下次（定时兜底、重启）再来。
  let packetDrain = null;
  function drainPackets() {
    if (!packets || !ready || stopped) return Promise.resolve();
    packetDrain ??= (async () => {
      for (const item of packets.outbox()) {
        if (stopped) return;
        try {
          const row = packets.agentRow(item.grantId), subject = { kind: 'rootAuthor', key: item.subjectRoot };
          // 清理失败也先把目录撤掉，再按失败留下这条：目录与隔离会话都做成了才删。
          const cleanup = item.kind === 'revoke' && row ? packetRevoked(row).then(() => null, error => error) : null;
          const run = chain.then(() => syncCatalogNow(subject));
          chain = run.catch(() => {});
          await run;
          dirty.delete(subjectKey(subject));
          const failed = await cleanup;
          if (failed) throw failed;
          packets.outboxDone(item.id);
        } catch (error) { packets.outboxFailed(item.id, error); onError(error); }
      }
      await syncSpace();
    })().finally(() => { packetDrain = null; });
    return packetDrain;
  }

  function rememberRoute(target, entry) {
    if (stopped || !isUuid(target)) return;
    routeIndex.delete(target);
    routeIndex.set(target, entry);
    if (routeIndex.size > MAX_ROUTE_INDEX) routeIndex.delete(routeIndex.keys().next().value);
  }
  function touchRoute(target) {
    const entry = routeIndex.get(target);
    if (!entry) return null;
    routeIndex.delete(target);
    routeIndex.set(target, entry);
    return entry;
  }
  const dropRoute = (target, entry) => { if (routeIndex.get(target) === entry) routeIndex.delete(target); };

  async function resolveIndexedRoute(target, entry, caller, rootAuthor, machine) {
    if (entry.kind === 'local') {
      if (entry.holder !== machine) {
        dropRoute(target, entry);
        return { status: 'miss' };
      }
      const row = await grantRow(entry.grant);
      if (!row || !row.subject || row.revokedAt !== undefined || row.holder.machine !== machine) {
        dropRoute(target, entry);
        return { status: 'denied' };
      }
      if (!matchesAgentSubject(row, caller)) return { status: 'denied' };
      if (row.sourceKind === 'borrowed') {
        if (row.transitRuntime === entry.runtime && target === targetId(machine, `${row.id}\0${row.transitRuntime}`))
          return { status: 'hit', local: { target, grant: row.id, runtime: row.transitRuntime } };
        dropRoute(target, entry);
        return { status: 'miss' };
      }
      const [record, provider] = await Promise.all([agentRecord(row.agent), getOptional(RUNTIME, entry.runtime)]);
      if (!record || !(row.friendMcp && localClaude(record) || lendable(record) || lendsCodex(record))) {
        dropRoute(target, entry);
        return { status: 'denied' };
      }
      if (provider?.local === true && matchesRuntime(provider, record) && target === targetId(machine, `${row.id}\0${provider.id}`))
        return { status: 'hit', local: { target, grant: row.id, runtime: provider.id } };
      dropRoute(target, entry);
      return { status: 'miss' };
    }

    if (!rootAuthor) return { status: 'denied' };
    const [bridge, provider, record] = await Promise.all([
      getOptional(BRIDGE, entry.bridgeId),
      getOptional(RUNTIME, entry.runtimeId),
      entry.transit ? null : getOptional(AGENT, entry.agentId),
    ]);
    if (!bridge || bridge.local || bridge.plugin !== 'friends' || bridge.spec?.author !== entry.author) {
      dropRoute(target, entry);
      return { status: 'miss' };
    }
    const offer = (bridge.status?.offers ?? []).find(one => one.grant === entry.grant && one.runtime === entry.runtimeId
      && target === targetId(bridge.spec.author, `${one.grant}\0${one.runtime}`));
    if (!offer) {
      dropRoute(target, entry);
      return { status: 'denied' };
    }
    if (offer.subject?.key !== rootAuthor) return { status: 'denied' };
    const valid = (offer.transit === true) === entry.transit && offer.agent === entry.agentId && Boolean(provider) && (entry.transit
      ? provider.id === offer.runtime && provider.owner === bridge.owner && provider.plugin === 'friends' && provider.spec?.transit?.upstreamTarget === offer.agent
      : Boolean(record) && native(record) && record.id === offer.agent && record.owner === bridge.owner && provider.id === offer.runtime && matchesRuntime(provider, record));
    if (valid) return { status: 'hit', remote: { offer, bridge } };
    dropRoute(target, entry);
    return { status: 'miss' };
  }

  // 目标 UUID 固定授权号和签回执的原生运行时记录。
  async function gatewayGrant(target, caller, machine) {
    for (const row of await grantRows()) {
      if (!row.subject || row.revokedAt !== undefined || row.holder.machine !== machine || !matchesAgentSubject(row, caller)) continue;
      if (row.sourceKind === 'borrowed') {
        if (target === targetId(machine, `${row.id}\0${row.transitRuntime}`)) return { target, grant: row.id, runtime: row.transitRuntime };
        continue;
      }
      const record = await agentRecord(row.agent);
      if (!(row.friendMcp && localClaude(record) || lendable(record) || lendsCodex(record))) continue;
      const provider = await isolatedRuntime(record);
      if (provider && target === targetId(machine, `${row.id}\0${provider.id}`))
        return { target, grant: row.id, runtime: provider.id };
    }
  }

  async function gatewayRoute({ stream, caller, input, renew }) {
    if (stopped || !caller?.friend || caller.delegatedFriend) return null;
    const { target, ...search } = input;
    const { rootAuthor } = caller.friend;
    const { machine } = await identity({ strict: true });

    let local = null, remote = null;
    const indexed = touchRoute(target);
    if (indexed) {
      const resolved = await resolveIndexedRoute(target, indexed, caller, rootAuthor, machine);
      if (resolved.status === 'denied') return null;
      if (resolved.status === 'hit') ({ local = null, remote = null } = resolved);
    }
    if (!local && !remote) {
      local = await gatewayGrant(target, caller, machine);
      if (local) {
        rememberRoute(target, { kind: 'local', holder: machine, grant: local.grant, runtime: local.runtime });
      } else {
        remote = rootAuthor && (await spaceOffers()).find(({ offer, bridge }) => offer.subject.key === rootAuthor
          && target === targetId(bridge.spec.author, `${offer.grant}\0${offer.runtime}`));
        if (remote) {
          rememberRoute(target, { kind: 'remote', author: remote.bridge.spec.author, bridgeId: remote.bridge.id,
            grant: remote.offer.grant, agentId: remote.offer.agent, runtimeId: remote.offer.runtime, transit: remote.offer.transit === true });
        }
      }
    }

    if (local) {
      if (search.participant && !await store.checkAgentParticipant({
        grant: local.grant, target: local.runtime, participant: search.participant, caller,
        create: stream === 'runtime-out' && !renew, allowUnbound: stream === 'runtime-result',
      })) return null;
      return { runtime: { id: local.runtime }, delegate: owner, search };
    }

    if (!remote) return null;
    const { offer, bridge } = remote;
    if (stream === 'runtime-out' && !renew) {
      try {
        await coda.call({ kind: BRIDGE, id: bridge.id }, 'bind-participant',
          { agent: offer.agent, grant: offer.grant, runtime: offer.runtime, participant: search.participant },
          { delegateFriend: bridge.owner });
      } catch (error) {
        if (error.code === 'forbidden') return null;
        throw error;
      }
    }
    // One lender can be reached through multiple ingress machines. Keep their upstream connection IDs distinct.
    if (search.connection) search.connection = targetId(machine, JSON.stringify([caller.friend.machine, search.connection]));
    return { runtime: { id: offer.runtime, owner: bridge.owner }, delegate: bridge.owner, search };
  }

  async function mcpLocal(request, { caller, signal }) {
    const connection = new URL(request.url).searchParams.get('connection');
    if (caller.delegatedFriend) throw refused();
    if (sessions.has(connection)) return sessions.localMcp(connection, request, { caller, signal });
    const linked = mcpLinks.get(connection);
    if (caller.plugin !== linked?.plugin || caller.friend || request.method !== 'POST' || !linked || linked.signal.aborted) throw refused();
    const suffix = `/${[linked.channel, linked.scope, BRIDGE, linked.callback].map(encodeURIComponent).join('/')}/streams/mcp`;
    return coda.openStream(ACCORD, 'friend', { suffix, search: '?' + new URLSearchParams({ connection }), body: request.body,
      signal: AbortSignal.any([signal, linked.signal]) });
  }

  return {
    id: () => bridgeId,
    gatewayRoute,
    transitGrant,
    packetSource,
    drainPackets,
    spaceTags,
    // 借入目标变了时由模块叫：桥启动之后才重发同空间 offer（启动时自己会发一次）。
    syncSpace: () => (ready ? syncSpace() : Promise.resolve()),
    // `coda self` 的处理函数。
    self: { 'agents.list': list, 'agents.targets': targets, 'agents.grant': input => manage('grant', input),
      'agents.edit': input => manage('edit-grant', input), 'agents.revoke': input => manage('revoke-grant', input), 'agents.lookup': lookup },
    // 测试与诊断用：此刻正在转的流有几条。
    streams: () => [...active.values()].reduce((sum, one) => sum + one.size, sessions.size()),
    async start() {
      try {
        // put 整份换掉 spec：入口机订阅着这条记录，换代重启时写进缺 author 的 spec 会让它把本机整个筛掉。
        // 先带上本机的机器钥匙（读不出时沿用记录上已有的），都没有才是空的。
        let { machine: author } = await identity();
        if (!isAuthor(author)) author = (await coda.list(BRIDGE, { scope: 'local' })).find(entry => entry.plugin === 'friends')?.spec.author;
        ({ id: bridgeId, owner } = await coda.put({ kind: BRIDGE, key: BRIDGE_KEY }, { spec: isAuthor(author) ? { author } : {} }));
        handles.push(await coda.handle(BRIDGE, 'execution-grant', executionGrant));
        handles.push(await coda.handle(BRIDGE, 'list-grants', (_, ctx) => { manageFrom(ctx); return localList(); }));
        handles.push(await coda.handle(BRIDGE, 'lookup-request', async (input, ctx) => { manageFrom(ctx); return localLookup(lookupId(input)); }));
        handles.push(await coda.handle(BRIDGE, 'bound-root', async ({ rootAuthor }, ctx) => {
          manageFrom(ctx);
          return { bound: (await identity()).roots.has(rootAuthor) };
        }));
        handles.push(await coda.handle(BRIDGE, 'grant', async (input, ctx) => {
          const entrance = (await bridges()).find(bridge => bridge.owner === manageFrom(ctx));
          if (!entrance) throw refused();
          return bridged(await grant(input, entrance));
        }));
        for (const [name, handler] of [['edit-grant', edit], ['revoke-grant', revoke]]) {
          handles.push(await coda.handle(BRIDGE, name, async (input, ctx) => { manageFrom(ctx); return bridged(await handler(input)); }));
        }
        handles.push(await coda.handle(BRIDGE, 'bind-participant', bindParticipant));
        for (const name of [...BRIDGE_STREAMS, ...RUNTIME_STREAMS]) await register(name, (request, ctx) => bridge(name, request, ctx));
        await register('quota-summary', quotaSummary);
        await register('packet-claim', packetClaim);
        await register('packet-budget', packetBudget);
        await register('mcp-local', mcpLocal);
        if (!stopped && onAccord) handles.push(onAccord(onAccordChange));
        await register('session-v2', sessions.incoming);
        // 历史 v3 纯 grantee 单机授权升级为 v4 单机授权（范围不变）；在 ready、目录同步与额度查询之前完成。
        await store.migrateLegacyAgentGrants();
      } catch (e) { down = e; throw e; }
      if (stopped) return;
      ready = true;
      publishEntry().catch(onError);
      await syncSpace();
      ({ listed: lastMachines } = await identity());
      const rows = await store.listAgentGrants();
      for (const row of rows) {
        if (stopped) return;
        if (row.revokedAt !== undefined) {
          await forget(row);
          continue;
        }
        try {
          const record = await agentRecord(row.agent);
          if (!row.friendMcp && localClaude(record)) await revoke({ grant: row.id });
        } catch (error) { onError(error); }
      }
      for (const subject of subjectsOf([...rows, ...(packets?.agentRows() ?? [])]).values()) await syncCatalog(subject);
      if (stopped) return;
      await drainPackets();
      const watchBridge = await coda.watch(BRIDGE, event => {
        if (event.entry?.local) return;
        identity().then(({ roots }) => {
          for (const key of roots) syncCatalog({ kind: 'rootAuthor', key });
        }).catch(onError);
      }, { scope: 'available' });
      if (stopped) return void watchBridge?.dispose?.();
      handles.push(watchBridge);
      // A holder may refresh its runtime without changing its native Agent or bridge.
      let seeding = true;
      const watchRuntime = await coda.watch(RUNTIME, event => {
        if (seeding && event.type === 'ADDED') return;
        if (event.entry?.local) return grantRows().then(syncGrantees, onError);
        identity().then(({ roots }) => {
          for (const key of roots) syncCatalog({ kind: 'rootAuthor', key });
        }).catch(onError);
      }, { scope: 'available' });
      seeding = false;
      if (stopped) return void watchRuntime?.dispose?.();
      handles.push(watchRuntime);
      await watchAgents();
      if (stopped) return;
      timer = timers.setInterval(() => { tick().catch(onError); }, pollMs);
      timer?.unref?.();
    },
    stop() {
      stopped = true;
      routeIndex.clear();
      sessions.stop();
      for (const held of active.values()) for (const controller of held) controller.abort();
      if (timer) timers.clearInterval(timer);
      timer = null;
      for (const one of handles.splice(0)) one?.dispose?.();
    },
  };
}
