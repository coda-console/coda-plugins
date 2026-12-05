// 把本机的 Agent 借给好友（coda#3130）的出借端：授权、定向目录、好友桥、撤权。借用端网关（coda/agent-gateway@1）与界面不在这里。
//
// - 授权：授权表（rpc-store 的 grants.json）里的 Agent 类行，把本机一条 coda/agent@1 记录借给一台好友机器（受授的是那台的机器钥匙，不是好友的作者）。
//   支持本机 Antigravity 和 Claude SDK；好友桥没就绪（启动失败）时不授出。用 `coda self agents.list|agents.grant|agents.revoke` 读写。
// - 定向目录：每台受授机器一条 friends/rpc-agents，本机机器钥匙签，受众恰是那台的机器钥匙；列出授给它的 Agent（授权号与那条 Agent 记录的 spec），
//   并写明本机好友桥记录的 ID。授出、撤销与 Agent 记录变化时重发或撤回；发不出去的记下来，Accord 变化与定时兜底时再补。
//   Agent 记录没订阅上的，定时重试，订阅上后把有效授权的目录全核对一遍。
// - 好友桥：本插件持有一条 friends/agent-bridge@1（key local），对好友开放 ACP、项目、附件、文件和 MCP 流。来访者只认宿主给的
//   `ctx.caller.friend.machine`；请求带的授权号须是授给这台机器、没撤、由本机此刻的机器钥匙授出的那份。通过后以本插件身份开那份授权指向的
//   插件的借用运行接口，只开 ACP 与本连接的 MCP 回调。任一方走了另一方随之放手。
//   照转的头见 passHeaders：有请求体的带 content-type；file-out 另把请求的 Range 带过去，把应答的 Content-Range、Content-Length、Accept-Ranges 带回。
// - 撤权：先把授权持久标为已撤（之后的新连接读到就拒），再中止这份授权正在转的流，然后调 coda/agent@1 的 `forget({ grant })`（寻址这份授权指向的那条
//   Agent 记录，记录不在的 not_found 照收），最后重发或撤回定向目录。启动时对每份已撤的授权重放一次 forget。
//   好友表里原来有的机器不见了（移除了它的最后一条通道，或拉黑后通道不再带它的 machine）：授给它的每份授权照这样撤，判断同远程执行授权的失效。
// - 列出（好友页的 Agent 授权行读它）：每份授权的状态从此刻的桥与同步情况得出、不另存：桥上有这份授权的活连接（开着的 acp-out）是 `inUse`；
//   受授机器的目录还没跟上是 `catalog_pending` 带 `catalogError`；撤了而 forget 没做成的带 `cleanup: "incomplete"` 与 `cleanupError`，重放做成了就去掉。
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { statusOf } from './friends.mjs';
import { MAX_BODY_BYTES } from './outbox.mjs';
import { KIND_AGENTS, agentsId, agentsRecord, isAuthor, machineOf } from './rpc-format.mjs';
import { POLL_MS } from './rpc-holder.mjs';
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
const isLocalAntigravity = entry => entry?.local === true && entry.plugin === 'coda' && isAntigravityAgent(entry.spec);
export const RUNTIME = 'coda/agent-runtime@1';
export const RUNTIME_STREAMS = ['runtime-out', 'runtime-in'];
const runtimeKind = plugin => `${plugin}/friend-runtime@1`;
// 桥的六条流；请求方带请求体的三条（write 形状）。
export const BRIDGE_STREAMS = Object.freeze(['acp-out', 'acp-in', 'project-in', 'project-out', 'attachment-in', 'file-out']);
export const WRITES = new Set(['acp-in', 'project-in', 'attachment-in', 'runtime-in']);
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
export function createLending(coda, { store, signRpc, retractRpc, onAccord, now = Date.now, timers = globalThis, pollMs = POLL_MS, onError = e => console.error(e.message), platform = process.platform, reverseMcp } = {}) {
  const lendable = entry => platform === 'darwin' && isLocalAntigravity(entry);
  // `ready`：桥记录建好、六条流都登记上；`down`：没就绪的那个启动错误。`watched`：已订阅本机 Agent 记录的变化。`lastMachines`：上次看到的好友表里的机器。
  let stopped = false, bridgeId = null, timer = null, chain = Promise.resolve(), ready = false, down = null, watched = false, lastMachines = null;
  let authorizationRevision = 0;
  const handles = [];
  const mcpLinks = new Map(), runtimeLinks = new Map();
  const active = new Map(); // 请求带的授权号 → 正在转的流各自的 AbortController
  const connected = new Map(); // 授权号 → 桥上开着的 acp-out 条数
  const dirty = new Map(); // 定向目录还没跟上的受授机器 → 没做成的那个错误
  const unclean = new Map(); // forget 没做成的授权号 → 那个错误

  const fail = (code, text) => coda.error(code, text, { effects: 'none' });

  async function identity() {
    let accord = null;
    try { accord = await coda.get(ACCORD); } catch { /* 没有 Accord：没有身份 */ }
    return { machine: machineOf(accord), bound: boundMachines(accord), listed: machinesOf(accord) };
  }
  function boundMachines(accord) {
    const friends = Array.isArray(accord?.status?.friends) ? accord.status.friends : [];
    return new Set(friends.filter(friend => statusOf(friend) === 'bound' && isAuthor(friend.machine)).map(friend => friend.machine));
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

  // 同一时刻只同步一台；没做成的记进 `dirty`，之后再补。给 null 是跟上了，否则给没做成的那个错误。
  function syncCatalog(grantee) {
    const run = chain.then(() => syncCatalogNow(grantee));
    chain = run.catch(() => {});
    return run.then(() => { dirty.delete(grantee); return null; }, e => { dirty.set(grantee, e); onError(e); return e; });
  }
  // 这台受授机器此刻该看到的：本机此刻的机器钥匙授出、没撤、Agent 记录还在的授权。一份也没有就撤回；有就与 Accord 里本机签出的那条比，不一样才签。
  async function syncCatalogNow(grantee) {
    const { machine } = await identity();
    if (!isAuthor(machine)) throw fail('invalid_state', '读不出本机的机器钥匙，借出 Agent 的目录没有发出');
    if (stopped) return;
    const rows = (await store.listAgentGrants()).filter(row => row.revokedAt === undefined && row.grantee === grantee && row.holder.machine === machine)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    const agents = [];
    for (const row of rows) {
      const record = await agentRecord(row.agent);
      if (!(row.friendMcp && localClaude(record) || lendable(record))) continue;
      const provider = await isolatedRuntime(record);
      const spec = { ...record.spec, friendMcp: true };
      if (provider) {
        const { agent, title, models, defaultModel, efforts, isolated } = provider.spec;
        spec.isolatedRuntime = { v: 1, target: provider.id, agent, title, models, defaultModel, efforts, isolated,
          ...(record.spec.tiers ? { tiers: record.spec.tiers } : {}) };
      }
      agents.push({ grant: row.id, spec });
    }
    const id = agentsId(grantee);
    if (!agents.length) { await retractRpc({ kind: KIND_AGENTS, id, author: machine }); return; }
    const record = agentsRecord({ holder: machine, grantee, bridge: bridgeId, agents });
    const [mine] = (await coda.query(ACCORD, 'records', { kind: KIND_AGENTS, author: machine, id, limit: 1 }))?.records ?? [];
    // 读完之后才撤的，撤权排在这之后的那次同步会撤掉它。
    if (mine?.local === true && isDeepStrictEqual(mine.body, record.body)) return;
    try { await signRpc(record); } catch (e) {
      // 正文超过网关或 Accord 的上限：重试也发不出去，原因里写明。
      const bytes = Buffer.byteLength(JSON.stringify(record.body));
      if (e?.code === 'too_large' || bytes > MAX_BODY_BYTES) throw fail('too_large', `定向目录的正文 ${bytes} 字节，超过上限（${MAX_BODY_BYTES} 字节），重试也发不出去：${message(e)}`);
      throw e;
    }
  }
  const retry = () => { for (const grantee of dirty.keys()) syncCatalog(grantee); };
  // 这些授权里有效的，所在的目录各同步一次。
  const syncGrantees = rows => { for (const grantee of new Set(rows.filter(row => row.revokedAt === undefined).map(row => row.grantee))) syncCatalog(grantee); };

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
    syncGrantees(await store.listAgentGrants());
  }

  // 本机 Accord 变了：补没跟上的目录；好友表里原来有的机器不见了，授给它的每份授权按撤销撤掉（落盘、断流、forget、撤回目录）。
  function onAccordChange({ type, entry } = {}) {
    authorizationRevision++;
    if (type === 'DELETED' || entry) {
      sessions.accord(machineOf(type === 'DELETED' ? null : entry), boundMachines(type === 'DELETED' ? null : entry));
    }
    const listed = machinesOf(type === 'DELETED' ? null : entry);
    if (listed && lastMachines) for (const gone of lastMachines) if (!listed.has(gone)) dropMachine(gone).catch(onError);
    if (listed) lastMachines = listed;
    retry();
  }
  async function dropMachine(machine) {
    for (const row of await store.listAgentGrants()) if (row.revokedAt === undefined && row.grantee === machine) await revoke({ grant: row.id });
  }

  // ---- 授予、撤销与列出 ----

  function describe(row) {
    const live = row.revokedAt === undefined, pending = live ? dirty.get(row.grantee) : undefined, cleanup = unclean.get(row.id);
    return { grant: row.id, machine: row.grantee, agent: row.agent, createdAt: row.createdAt, ...(live ? {} : { revokedAt: row.revokedAt }),
      status: !live ? 'revoked' : pending ? 'catalog_pending' : 'available', ...(pending ? { catalogError: message(pending) } : {}),
      ...(live && (connected.get(row.id) || sessions.inUse(row.id)) ? { inUse: true } : {}), ...(cleanup ? { cleanup: 'incomplete', cleanupError: cleanup.message } : {}) };
  }

  async function isolatedRuntime(record) {
    try {
      return (await coda.list(RUNTIME, { scope: 'local' })).find(provider => provider.local === true
        && provider.plugin === record.spec.plugin && provider.spec.agent === record.spec.agent && provider.spec.isolated === true);
    } catch (error) { if (error?.code !== 'not_found') throw error; }
  }

  async function runtime(plugin = 'claude') {
    try {
      return (await coda.list(runtimeKind(plugin), { scope: 'local' })).find(record => record.local === true && record.plugin === plugin);
    } catch (error) { if (error?.code !== 'not_found') throw error; }
  }

  async function grant({ machine, agent } = {}) {
    if (stopped) throw fail('interrupted', '好友网关已停止');
    if (!ready) throw fail('service_unavailable', down ? `好友桥没能启动（${message(down)}），现在不能授出` : '好友桥还在启动，稍后再授');
    if (!isAuthor(machine)) throw fail('invalid_input', 'machine 须是好友那台的机器钥匙（ed25519:…）');
    if (typeof agent !== 'string' || !agent) throw fail('invalid_input', `agent 须是本机一条 ${AGENT} 记录的 ID`);
    const record = await agentRecord(agent);
    if (!record) throw fail('not_found', `本机没有 Agent 记录 ${agent}`);
    const friendMcp = localClaude(record);
    if (lendable(record) && !await runtime('antigravity'))
      throw fail('service_unavailable', '请在出借机更新 Antigravity 插件并确认它已启动');
    if (friendMcp && !await runtime()) throw fail('service_unavailable', '请在出借机更新 Claude 插件并确认它已启动');
    if (!friendMcp && !lendable(record)) {
      if (isLocalAntigravity(record)) throw fail('invalid_input', `Antigravity 只能在 macOS 的出借端借出，本机是 ${platform}`);
      throw fail('invalid_input', '好友 Agent 授权只支持本机的 Claude 和 Antigravity');
    }
    const me = await identity();
    if (!isAuthor(me.machine)) throw fail('invalid_state', '读不出本机的机器钥匙，不能授权');
    if (!me.bound.has(machine)) throw fail('invalid_input', '这不是已互认的好友机器');
    const { entry } = await store.addAgentGrant({ holder: { machine: me.machine }, grantee: machine, agent, createdAt: now(), friendMcp });
    // 目录这次没发出去：授权已落盘、照常补发，返回如实说目录待同步。
    await syncCatalog(machine);
    return describe(entry);
  }

  async function revoke({ grant: id } = {}) {
    if (typeof id !== 'string' || !id) throw fail('invalid_input', 'grant 须是授权号');
    // 先落盘：之后来的连接读到已撤就拒。
    const row = await store.revokeAgentGrant(id);
    if (!row) throw fail('not_found', `没有 Agent 授权 ${id}`);
    authorizationRevision++;
    sessions.revoke(id);
    for (const controller of active.get(id) ?? []) controller.abort(fail('revoked', '授权已撤销'));
    await forget(row);
    await syncCatalog(row.grantee);
    return describe(row);
  }

  // 清这份授权的借出状态。旧入口沿用 not_found 语义；隔离运行时保留未清理的映射供下次启动重放。
  async function forget(row) {
    let failure;
    try {
      if (row.friendMcp) {
        const target = await runtime();
        if (target) await coda.call({ kind: runtimeKind('claude'), id: target.id }, 'forget', { grant: row.id });
      } else {
        const record = await agentRecord(row.agent);
        const target = (!record || isLocalAntigravity(record)) && await runtime('antigravity');
        if (target) await coda.call({ kind: runtimeKind('antigravity'), id: target.id }, 'forget', { grant: row.id });
        else await coda.call({ kind: AGENT, id: row.agent }, 'forget', { grant: row.id });
      }
    }
    catch (e) { if (e?.code !== 'not_found') failure = e; }
    try {
      for (const entry of await store.listAgentParticipants(row.id)) {
        try {
          await coda.call({ kind: RUNTIME, id: entry.target }, 'forget', { participant: entry.mapped });
          await store.removeAgentParticipant(entry);
        } catch (error) { failure ??= error; }
      }
    } catch (error) { failure ??= error; }
    if (failure) {
      const error = Object.assign(new Error(`Agent 授权 ${row.id} 的借出状态清理没完成（${message(failure)}），下次启动会重放 forget`), { code: 'forget_failed', cause: failure });
      unclean.set(row.id, error);
      onError(error);
      return;
    }
    unclean.delete(row.id);
  }

  const list = async () => ({ grants: (await store.listAgentGrants()).map(describe) });
  // 授出时能选的：本机能借出的 Agent 记录。
  const targets = async () => {
    const list = await coda.list(AGENT, { scope: 'local' });
    const hasClaude = ready && list.some(localClaude) && !!await runtime();
    const hasAntigravity = ready && list.some(lendable) && !!await runtime('antigravity');
    return list.filter(entry => hasAntigravity && lendable(entry) || hasClaude && localClaude(entry))
      .map(entry => ({ id: entry.id, title: entry.spec.title || entry.spec.agent }));
  };

  // ---- 好友桥 ----

  const refused = () => fail('forbidden', '没有这份 Agent 授权，或它不是给这台机器的');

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
        const record = row?.grantee === friend && row.revokedAt === undefined ? await agentRecord(row.agent) : null;
        signal.throwIfAborted();
        const supported = record && (row.friendMcp ? localClaude(record) : lendable(record));
        const provider = opening && supported ? await runtime(record.spec.plugin) : null;
        signal.throwIfAborted();
        const me = await identity();
        signal.throwIfAborted();
        if (stopped) throw fail('stopped', '好友桥已停止');
        if (revision !== authorizationRevision) continue;
        const valid = () => revision === authorizationRevision && !stopped;
        if (!row || row.grantee !== friend || row.holder.machine !== me.machine) return { valid, reason: 'forbidden' };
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
    const friend = caller?.friend?.machine, controller = new AbortController(), held = active.get(input.grant) ?? new Set();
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
      const record = row && row.revokedAt === undefined && row.grantee === friend ? await agentRecord(row.agent) : null;
      const me = record && await identity();
      const ok = row && record && row.holder.machine === me.machine && (row.friendMcp ? localClaude(record) : lendable(record));
      if (!ok || stopped || controller.signal.aborted) throw refused();
      const { grant, callback, ...rest } = input, both = AbortSignal.any([signal, controller.signal]);
      const plugin = record.spec.plugin;
      let target, params, lifetime = both;
      if (RUNTIME_STREAMS.includes(name)) {
        if (!me.bound.has(friend)) throw refused();
        const provider = await isolatedRuntime(record);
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
          const participant = await store.bindAgentParticipant({ grant, target: provider.id, participant: input.participant, friend });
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
          const peer = caller.friend;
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

  async function mcpLocal(request, { caller, signal }) {
    const connection = new URL(request.url).searchParams.get('connection');
    if (sessions.has(connection)) return sessions.localMcp(connection, request, { caller, signal });
    const linked = mcpLinks.get(connection);
    if (caller.plugin !== linked?.plugin || caller.friend || request.method !== 'POST' || !linked || linked.signal.aborted) throw refused();
    const suffix = `/${[linked.channel, linked.scope, BRIDGE, linked.callback].map(encodeURIComponent).join('/')}/streams/mcp`;
    return coda.openStream(ACCORD, 'friend', { suffix, search: '?' + new URLSearchParams({ connection }), body: request.body,
      signal: AbortSignal.any([signal, linked.signal]) });
  }

  return {
    id: () => bridgeId,
    // `coda self` 的处理函数。
    self: { 'agents.list': list, 'agents.grant': grant, 'agents.revoke': revoke, 'agents.targets': targets },
    // 测试与诊断用：此刻正在转的流有几条。
    streams: () => [...active.values()].reduce((sum, one) => sum + one.size, sessions.size()),
    async start() {
      try {
        ({ id: bridgeId } = await coda.put({ kind: BRIDGE, key: BRIDGE_KEY }, { spec: {} }));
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
      for (const grantee of new Set(rows.map(row => row.grantee))) await syncCatalog(grantee);
      if (stopped) return;
      await watchAgents();
      if (stopped) return;
      timer = timers.setInterval(() => { tick().catch(onError); }, pollMs);
      timer?.unref?.();
    },
    stop() {
      stopped = true;
      sessions.stop();
      for (const held of active.values()) for (const controller of held) controller.abort();
      if (timer) timers.clearInterval(timer);
      timer = null;
      for (const one of handles.splice(0)) one?.dispose?.();
    },
  };
}
