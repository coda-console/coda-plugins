// Agent 授权保存在资源持有机。入口机用空间摘要发现路线，用宿主委托交付已认证的好友请求。
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { statusOf } from './friends.mjs';
import { MAX_BODY_BYTES } from './outbox.mjs';
import { KIND_AGENTS, KIND_AGENT_TARGETS, agentLabelOk, agentSubject, agentSubjectOk, agentTargetsId, agentTargetsRecord,
  agentsId, agentsRecord, isAuthor, isUuid, machineNameOk, machineOf, matchesAgentSubject, targetId } from './rpc-format.mjs';
import { POLL_MS } from './rpc-holder.mjs';
import { agentQuotaOk } from './rpc-store.mjs';
import { createSessionV2 } from './session-v2.mjs';

const ACCORD = { kind: 'coda/accord@1', id: 'local' };
const localClaude = entry => entry?.local === true && entry.plugin === 'coda' && isClaudeAgent(entry.spec);
export const AGENT = 'coda/agent@1', BRIDGE = 'friends/agent-bridge@1', BRIDGE_KEY = 'local';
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
export function createLending(coda, { store, signRpc, retractRpc, onAccord, now = Date.now, timers = globalThis, pollMs = POLL_MS, onError = e => console.error(e.message), platform = process.platform, reverseMcp, runtimeGateway = () => undefined } = {}) {
  const lendable = entry => platform === 'darwin' && isLocalAntigravity(entry);
  const lendsCodex = entry => platform === 'darwin' && isLocalCodex(entry);
  const native = entry => entry?.plugin === 'coda' && (isClaudeAgent(entry.spec) || isAntigravityAgent(entry.spec) || isCodexAgent(entry.spec));
  const matchesRuntime = (provider, record) => provider.owner === record.owner && provider.plugin === record.spec.plugin
    && provider.spec.agent === record.spec.agent && provider.spec.isolated === true && provider.spec.nativeAgent === record.id
    && (!isCodexAgent(record.spec) || provider.spec.platform === 'darwin');
  // `ready`：桥记录建好、六条流都登记上；`down`：没就绪的那个启动错误。`watched`：已订阅本机 Agent 记录的变化。`lastMachines`：上次看到的好友表里的机器。
  let stopped = false, bridgeId = null, owner = null, timer = null, chain = Promise.resolve(), ready = false, down = null, watched = false, lastMachines = null;
  let authorizationRevision = 0;
  const handles = [];
  const mcpLinks = new Map(), runtimeLinks = new Map();
  const gatewayLinks = new Map();
  const active = new Map(); // 请求带的授权号 → 正在转的流各自的 AbortController
  const connected = new Map(); // 授权号 → 桥上开着的 acp-out 条数
  const dirty = new Map(); // 定向目录还没跟上的受授机器 → 没做成的那个错误
  const unclean = new Map(); // forget 没做成的授权号 → 那个错误
  let projection = Promise.resolve(), published;

  const fail = (code, text) => coda.error(code, text, { effects: 'none' });

  async function identity() {
    let accord = null;
    try { accord = await coda.get(ACCORD); } catch { /* 没有 Accord：没有身份 */ }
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
    const rows = (await store.listAgentGrants()).filter(row => row.revokedAt === undefined && row.holder.machine === machine
      && subjectKey(agentSubject(row)) === subjectKey(subject)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const legacy = [], agents = [], gateway = runtimeGateway();
    for (const row of rows) {
      const record = await agentRecord(row.agent);
      if (!(row.friendMcp && localClaude(record) || lendable(record) || lendsCodex(record))) continue;
      const provider = await isolatedRuntime(record, { legacy: subject.kind === 'machine' });
      const codex = isLocalCodex(record);
      if (codex && !provider) continue;
      const spec = { ...record.spec, friendMcp: true };
      const delegated = provider?.spec.nativeAgent === record.id;
      const offer = provider && { v: 1, target: provider.id, ...runtimeSpec(provider, record) };
      if (!codex && subject.kind === 'machine' && !row.quota) {
        // 无原生绑定的旧运行时保留原有转发；新原生目标仅经已授权的 v2 网关入口。
        const isolatedRuntime = offer && (!delegated || !row.subject) ? offer : undefined;
        legacy.push({ grant: row.id, spec: { ...spec, ...(isolatedRuntime ? { isolatedRuntime } : {}) } });
      }
      if (row.subject) agents.push({ grant: row.id, agent: row.agent, label: row.label,
        spec: { ...spec, ...(offer && (delegated || subject.kind === 'machine') ? { isolatedRuntime: offer } : {}),
          ...(delegated ? { delegatedRuntime: true } : {}), ...(row.quota || codex ? { isolatedOnly: true } : {}) } });
    }
    if (subject.kind === 'rootAuthor' && roots.has(subject.key)) {
      for (const { offer, record, provider, bridge } of await spaceOffers()) {
        if (offer.subject.key !== subject.key) continue;
        agents.push({ grant: offer.grant, agent: offer.agent, label: offer.label,
          spec: { ...record.spec, friendMcp: true, isolatedOnly: true, delegatedRuntime: true,
            lender: { author: bridge.spec.author, name: await lenderName(bridge.owner) },
            isolatedRuntime: { v: 1, target: provider.id, ...runtimeSpec(provider, record) } } });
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
      const handle = await coda.watch(AGENT, ({ id }) => { store.listAgentGrants().then(all => syncGrantees(all.filter(row => row.agent === id)), onError); });
      if (stopped) return void handle?.dispose?.();
      handles.push(handle);
      watched = true;
    } catch (e) { onError(new Error(`没能订阅本机 Agent 记录的变化（${message(e)}），借出 Agent 的目录定时重试订阅`, { cause: e })); }
  }
  // 定时兜底：补没跟上的目录、重试 Agent 订阅，并核对隔离运行时的上下线。
  async function tick() {
    retry();
    if (!watched) await watchAgents();
    const rows = await store.listAgentGrants();
    syncGrantees(rows);
    await syncSpace();
    for (const key of (await identity()).roots) syncCatalog({ kind: 'rootAuthor', key });
    for (const row of rows) if (unclean.has(row.id)) await forget(row);
  }

  // 本机 Accord 变了：补没跟上的目录；好友表里原来有的机器不见了，授给它的每份授权按撤销撤掉（落盘、断流、forget、撤回目录）。
  function onAccordChange({ type, entry } = {}) {
    authorizationRevision++;
    const { machine, bound, listed } = identityOf(type === 'DELETED' ? null : entry);
    if (type === 'DELETED' || entry) sessions.accord(machine, bound);
    if (listed && lastMachines) for (const gone of lastMachines) if (!listed.has(gone)) dropMachine(gone).catch(onError);
    if (listed) lastMachines = listed;
    retry();
    for (const friend of entry?.status?.friends ?? []) {
      if (friend.certified && isAuthor(friend.author)) syncCatalog({ kind: 'rootAuthor', key: friend.author });
    }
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
      ...(row.quota ? { quota: row.quota } : {}), holder: owner,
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

  async function requireQuotaRuntime(record) {
    if (!record || !await isolatedRuntime(record))
      throw fail('service_unavailable', '设置轮次额度需要本机 Agent 提供支持宿主委托的隔离运行时');
  }

  async function grant({ machine, subject, agent, label = '', quota, grant: id } = {}, entrance) {
    if (stopped) throw fail('interrupted', '好友网关已停止');
    if (!ready) throw fail('service_unavailable', down ? `好友桥没能启动（${message(down)}），现在不能授出` : '好友桥还在启动，稍后再授');
    const recipient = subject === undefined ? { kind: 'machine', key: machine } : subject;
    if (!agentSubjectOk(recipient) || subject !== undefined && machine !== undefined)
      throw fail('invalid_input', '请选择好友根身份或一台好友机器');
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
      if (recipient.kind !== 'rootAuthor') throw fail('invalid_input', 'Codex 隔离运行时需要已互认的好友根身份');
    } else if (!friendMcp && !lendable(record)) {
      if (isLocalAntigravity(record)) throw fail('invalid_input', `Antigravity 只能在 macOS 的出借端借出，本机是 ${platform}`);
      throw fail('invalid_input', '好友 Agent 授权只支持本机的 Claude、Antigravity 和 Codex');
    }
    if (isLocalCodex(record) || quota || entrance) await requireQuotaRuntime(record);
    const me = await identity();
    if (!isAuthor(me.machine)) throw fail('invalid_state', '读不出本机的机器钥匙，不能授权');
    const bound = entrance
      ? recipient.kind === 'rootAuthor' && (await coda.query({ kind: BRIDGE, id: entrance.id }, 'bound-root', { rootAuthor: recipient.key })).bound
      : (recipient.kind === 'machine' ? me.bound : me.roots).has(recipient.key);
    if (!bound)
      throw fail('invalid_input', '授权对象须是已互认的好友身份');
    const { entry } = await store.addAgentGrant({ id, holder: { machine: me.machine },
      ...(subject === undefined && !label.trim() && !quota ? { grantee: machine } : { subject: recipient, label: label.trim() }),
      agent, createdAt: now(), friendMcp, quota: quota ?? undefined });
    await syncCatalog(recipient);
    await syncSpace();
    return describe(entry);
  }

  async function edit({ grant: id, agent, label, quota } = {}) {
    if (!isUuid(id) || label === undefined && quota === undefined || label !== undefined && !agentLabelOk(label))
      throw fail('invalid_input', '请提供授权号及要修改的展示名或额度，展示名最多 120 个字符且不能含换行或控制字符');
    validateQuota(quota);
    const previous = await store.getAgentGrant(id);
    if (!previous || previous.revokedAt !== undefined || agent !== undefined && agent !== previous.agent)
      throw fail('not_found', `没有有效的 Agent 授权 ${id}`);
    if (quota && !previous.quota) await requireQuotaRuntime(await agentRecord(previous.agent));
    const row = await store.editAgentGrant(id, { label: label?.trim(), quota });
    if (!row) throw fail('not_found', `没有有效的 Agent 授权 ${id}`);
    // 启用额度时断开旧 ACP 流，后续连接只能经宿主预占。
    if (row.quota && !previous.quota) {
      authorizationRevision++;
      sessions.revoke(id);
      for (const controller of active.get(id) ?? []) if (controller.legacy) controller.abort(refused());
    }
    await syncCatalog(agentSubject(row));
    await syncSpace();
    return describe(row);
  }

  async function revoke({ grant: id, agent } = {}) {
    if (!isUuid(id)) throw fail('invalid_input', 'grant 须是授权号');
    if (agent !== undefined && (await store.getAgentGrant(id))?.agent !== agent)
      throw fail('not_found', `没有 Agent 授权 ${id}`);
    // 先落盘：之后来的连接读到已撤就拒。
    const row = await store.revokeAgentGrant(id);
    if (!row) throw fail('not_found', `没有 Agent 授权 ${id}`);
    authorizationRevision++;
    sessions.revoke(id);
    for (const controller of active.get(id) ?? []) controller.abort(fail('revoked', '授权已撤销'));
    await forget(row);
    await syncCatalog(agentSubject(row));
    await syncSpace();
    return describe(row);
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
        else await coda.call({ kind: AGENT, id: row.agent }, 'forget', { grant: row.id });
      }
    } catch (error) { if (error.code !== 'not_found') throw error; }
  }

  async function forgetParticipant(row, entry) {
    if (entry.delegated) {
      const provider = await coda.get({ kind: RUNTIME, id: entry.target });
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

  const localList = async () => ({ grants: (await store.listAgentGrants()).map(describe) });

  async function bridges() {
    return (await coda.list(BRIDGE)).filter(bridge => bridge.plugin === 'friends' && isAuthor(bridge.spec.author));
  }

  const list = async () => {
    const local = await localList();
    const others = await Promise.all((await bridges()).filter(bridge => !bridge.local)
      .map(async ({ id }) => {
        try { return (await coda.query({ kind: BRIDGE, id }, 'list-grants', {})).grants; }
        catch (error) { if (error.code !== 'peer_offline') throw error; return []; }
      }));
    return { grants: [...local.grants, ...others.flat()] };
  };

  async function manage(operation, input = {}) {
    const record = input.agent && await coda.get({ kind: AGENT, id: input.agent }).catch(error => {
      if (error.code !== 'not_found') throw error;
    });
    const holder = record?.owner ?? input.holder;
    if (holder && holder !== owner) {
      const bridge = (await bridges()).find(one => one.owner === holder);
      if (!bridge) throw fail('not_found', '持有机没有 Agent 授权管理入口');
      const { holder: _holder, ...args } = input;
      if (operation === 'grant') args.grant ??= randomUUID();
      const result = await coda.call({ kind: BRIDGE, id: bridge.id }, operation, args);
      await syncCatalog(agentSubject(result));
      return result;
    }
    return { grant, 'edit-grant': edit, 'revoke-grant': revoke }[operation](input);
  }

  function syncSpace() {
    const pass = projection.then(async () => {
      const { machine } = await identity();
      if (!isAuthor(machine) || stopped) return;
      const offers = [];
      for (const row of await store.listAgentGrants()) {
        if (row.revokedAt !== undefined || row.subject?.kind !== 'rootAuthor') continue;
        const record = await agentRecord(row.agent);
        const provider = native(record) && await isolatedRuntime(record);
        if (provider) offers.push({ agent: row.agent, grant: row.id, runtime: provider.id, subject: row.subject, label: row.label });
      }
      const next = { spec: { author: machine }, status: { offers } };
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
      const record = agents.find(one => one.id === offer.agent && one.owner === bridge.owner);
      const provider = record && providers.find(one => one.id === offer.runtime && matchesRuntime(one, record));
      return provider ? [{ offer, record, provider, bridge }] : [];
    }));
  }

  const targets = async () => {
    if (!ready) return [];
    const [{ agents, providers }, entries] = await Promise.all([resources(), bridges()]);
    const available = agents.filter(record => providers.some(provider => matchesRuntime(provider, record))
      && (record.local ? localClaude(record) || lendable(record) || lendsCodex(record) : entries.some(bridge => bridge.owner === record.owner)));
    return Promise.all(available.map(async entry => ({ id: entry.id, title: entry.spec.title || entry.spec.agent,
      ...(!entry.local ? { holder: entry.owner, machineName: await lenderName(entry.owner) } : {}) })));
  };

  // ---- 好友桥 ----

  const refused = () => fail('forbidden', '来访身份没有这份 Agent 授权');

  function manageFrom(ctx) {
    const { caller } = ctx;
    if (ctx.record.id !== bridgeId || !caller?.machine || caller.plugin !== 'friends' || caller.friend || caller.delegatedFriend)
      throw refused();
    return caller.machine;
  }

  async function bindParticipant({ agent, grant, runtime, participant }, { record, caller, signal }) {
    if (record.id !== bridgeId || stopped || !caller?.delegatedFriend?.rootAuthor) throw refused();
    const row = await store.getAgentGrant(grant);
    const { machine } = await identity();
    const resource = row?.agent === agent && row.holder.machine === machine && await agentRecord(agent);
    const provider = native(resource) && await isolatedRuntime(resource);
    if (!provider || provider.id !== runtime || agentSubject(row).kind !== 'rootAuthor') throw refused();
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
    const { machine: holder } = await identity();
    const policy = await store.agentExecutionGrant({ target, participant, authorizationId, agent: provider.spec.nativeAgent, holder, legacyMachine });
    if (!policy || caller.plugin === 'codex' && agentSubject(policy.row).kind !== 'rootAuthor') return null;
    const { row, isolation } = policy;
    return { subject: agentSubject(row), id: row.id, ...(isolation ? { isolation } : {}),
      ...(row.quota ?? { from: 0, to: Number.MAX_SAFE_INTEGER, limit: Number.MAX_SAFE_INTEGER }) };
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
      const row = isAuthor(friend) ? await store.getAgentGrant(input.grant) : null;
      const both = AbortSignal.any([signal, controller.signal]);
      if (!row?.quota && row?.revokedAt === undefined && row?.subject?.kind === 'rootAuthor' && caller?.friend && !caller.friend.rootAuthor) {
        // 自身桥的普通好友入站不带 rootAuthor，由宿主重新验签后交给同一处理函数。
        const upstream = await coda.openStream({ kind: BRIDGE, id: bridgeId }, name, {
          search: new URL(request.url).search, signal: both, delegateFriend: owner,
          headers: passHeaders(name, 'request', request.headers), ...(request.body ? { body: request.body } : {}),
        });
        release();
        return upstream;
      }
      const record = row && !row.quota && row.revokedAt === undefined && matchesAgentSubject(row, caller) ? await agentRecord(row.agent) : null;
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

  // 目标 UUID 固定授权号和签回执的原生运行时记录。
  async function gatewayGrant(target, caller, machine) {
    for (const row of await store.listAgentGrants()) {
      if (!row.subject || row.revokedAt !== undefined || row.holder.machine !== machine || !matchesAgentSubject(row, caller)) continue;
      const record = await agentRecord(row.agent);
      if (!(row.friendMcp && localClaude(record) || lendable(record) || lendsCodex(record))) continue;
      const provider = await isolatedRuntime(record);
      if (provider && target === targetId(machine, `${row.id}\0${provider.id}`))
        return { target, grant: row.id, runtime: provider.id };
    }
  }

  async function gatewayStream(name, request, { caller, input, signal }) {
    if (!caller?.friend || caller.delegatedFriend) throw refused();
    const { target, ...params } = input, { machine: friend, rootAuthor } = caller.friend;
    const { machine } = await identity();
    const key = JSON.stringify([friend, rootAuthor, params.connection]);
    const writing = name === 'runtime-in';
    const route = writing ? gatewayLinks.get(key) : await gatewayGrant(target, caller, machine) ??
      (rootAuthor && (await spaceOffers()).find(({ offer, bridge }) => offer.subject.key === rootAuthor
        && target === targetId(bridge.spec.author, `${offer.grant}\0${offer.runtime}`)));
    if (route?.bridge) return forwardSpace(name, request, { target, params, route, key, signal });
    if (route?.target !== target || route.signal?.aborted) throw refused();

    const { grant, runtime } = route;
    const controller = new AbortController(), held = active.get(grant) ?? new Set();
    active.set(grant, held.add(controller));
    let counted = false;
    const release = () => {
      held.delete(controller);
      if (!held.size) active.delete(grant);
      if (gatewayLinks.get(key)?.controller === controller) gatewayLinks.delete(key);
      if (counted) {
        const left = connected.get(grant) - 1;
        if (left) connected.set(grant, left);
        else connected.delete(grant);
      }
    };
    try {
      const row = await store.getAgentGrant(grant);
      if (stopped || !row || row.revokedAt !== undefined || row.holder.machine !== machine || !matchesAgentSubject(row, caller)) throw refused();
      const lifetime = AbortSignal.any([signal, controller.signal, ...(writing ? [route.signal] : [])]);
      if (name === 'runtime-out') {
        if (gatewayLinks.has(key)) throw refused();
        gatewayLinks.set(key, { ...route, controller, signal: lifetime });
      }
      if (params.participant && !await store.checkAgentParticipant({
        grant, target: runtime, participant: params.participant, caller, create: name === 'runtime-out',
      })) throw refused();
      lifetime.throwIfAborted();
      const upstream = await coda.openStream({ kind: RUNTIME, id: runtime }, name, {
        search: '?' + new URLSearchParams(params), signal: lifetime, delegateFriend: owner,
        headers: passHeaders(name, 'request', request.headers), ...(request.body ? { body: request.body } : {}),
      });
      if (!upstream.body) { release(); return upstream; }
      if (name === 'runtime-out' && upstream.ok) {
        counted = true;
        connected.set(grant, (connected.get(grant) ?? 0) + 1);
      }
      const { readable, writable } = new TransformStream();
      upstream.body.pipeTo(writable, { signal: lifetime }).catch(() => {}).finally(release);
      return new Response(readable, upstream);
    } catch (error) { release(); throw error; }
  }

  async function forwardSpace(name, request, { target, params, route, key, signal }) {
    const { offer, bridge } = route;
    const opening = name === 'runtime-out', writing = name === 'runtime-in';
    if (writing && (route.target !== target || route.signal.aborted) || opening && gatewayLinks.has(key)) throw refused();
    const stop = opening ? new AbortController() : null;
    const lifetime = writing ? AbortSignal.any([signal, route.signal]) : opening ? AbortSignal.any([signal, stop.signal]) : signal;
    const connection = writing ? route.connection : opening ? randomUUID() : undefined;
    const release = () => { gatewayLinks.delete(key); stop.abort(); };
    if (opening) gatewayLinks.set(key, { ...route, target, connection, controller: stop, signal: lifetime });
    try {
      if (opening) await coda.call({ kind: BRIDGE, id: bridge.id }, 'bind-participant',
        { agent: offer.agent, grant: offer.grant, runtime: offer.runtime, participant: params.participant },
        { signal: lifetime, delegateFriend: bridge.owner });
      lifetime.throwIfAborted();
      const response = await coda.openStream({ kind: RUNTIME, id: offer.runtime }, name, {
        search: '?' + new URLSearchParams({ ...params, ...(connection ? { connection } : {}) }),
        signal: lifetime, delegateFriend: bridge.owner,
        headers: passHeaders(name, 'request', request.headers), ...(request.body ? { body: request.body } : {}),
      });
      if (!opening) return response;
      if (!response.ok || !response.body) { release(); return response; }
      const { readable, writable } = new TransformStream();
      response.body.pipeTo(writable, { signal: lifetime }).catch(() => {}).finally(release);
      return new Response(readable, response);
    } catch (error) { if (opening) release(); throw error; }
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
    gatewayStream,
    // `coda self` 的处理函数。
    self: { 'agents.list': list, 'agents.targets': targets, 'agents.grant': input => manage('grant', input),
      'agents.edit': input => manage('edit-grant', input), 'agents.revoke': input => manage('revoke-grant', input) },
    // 测试与诊断用：此刻正在转的流有几条。
    streams: () => [...active.values()].reduce((sum, one) => sum + one.size, sessions.size()),
    async start() {
      try {
        ({ id: bridgeId, owner } = await coda.put({ kind: BRIDGE, key: BRIDGE_KEY }, { spec: {} }));
        handles.push(await coda.handle(BRIDGE, 'execution-grant', executionGrant));
        handles.push(await coda.handle(BRIDGE, 'list-grants', (_, ctx) => { manageFrom(ctx); return localList(); }));
        handles.push(await coda.handle(BRIDGE, 'bound-root', async ({ rootAuthor }, ctx) => {
          manageFrom(ctx);
          return { bound: (await identity()).roots.has(rootAuthor) };
        }));
        handles.push(await coda.handle(BRIDGE, 'grant', async (input, ctx) => {
          const entrance = (await bridges()).find(bridge => bridge.owner === manageFrom(ctx));
          if (!entrance) throw refused();
          return grant(input, entrance);
        }));
        for (const [name, handler] of [['edit-grant', edit], ['revoke-grant', revoke]]) {
          handles.push(await coda.handle(BRIDGE, name, (input, ctx) => { manageFrom(ctx); return handler(input); }));
        }
        handles.push(await coda.handle(BRIDGE, 'bind-participant', bindParticipant));
        for (const name of [...BRIDGE_STREAMS, ...RUNTIME_STREAMS]) await register(name, (request, ctx) => bridge(name, request, ctx));
        await register('mcp', (request, ctx) => {
          if (!reverseMcp) throw refused();
          return reverseMcp(request, ctx);
        });
        await register('mcp-local', mcpLocal);
        if (!stopped && onAccord) handles.push(onAccord(onAccordChange));
        await register('session-v2', sessions.incoming);
      } catch (e) { down = e; throw e; }
      if (stopped) return;
      ready = true;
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
      for (const subject of subjectsOf(rows).values()) await syncCatalog(subject);
      if (stopped) return;
      const watchBridge = await coda.watch(BRIDGE, event => {
        if (event.entry?.local) return;
        identity().then(({ roots }) => {
          for (const key of roots) syncCatalog({ kind: 'rootAuthor', key });
        }).catch(onError);
      }, { scope: 'available' });
      if (stopped) return void watchBridge?.dispose?.();
      handles.push(watchBridge);
      await watchAgents();
      if (stopped) return;
      timer = timers.setInterval(() => { tick().catch(onError); }, pollMs);
      timer?.unref?.();
    },
    stop() {
      stopped = true;
      sessions.stop();
      for (const held of active.values()) for (const controller of held) controller.abort();
      for (const { controller } of gatewayLinks.values()) controller.abort();
      if (timer) timers.clearInterval(timer);
      timer = null;
      for (const one of handles.splice(0)) one?.dispose?.();
    },
  };
}
