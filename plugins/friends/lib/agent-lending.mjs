// 把本机的 Agent 借给好友（coda#3130）的出借端：授权、定向目录、好友桥、撤权。借用端网关（coda/agent-gateway@1）与界面不在这里。
//
// - 授权：授权表（rpc-store 的 grants.json）里的 Agent 类行，把本机一条 coda/agent@1 记录借给一台好友机器（受授的是那台的机器钥匙，不是好友的作者）。
//   只借 Coda 自己提供的 Claude 与 Antigravity（条目的 plugin 是 coda，spec 的 plugin、agent 成对是 claude/claude-sdk 或 antigravity/antigravity），别的拒绝；好友桥没就绪（启动失败）时不授出。用 `coda self agents.list|agents.grant|agents.revoke` 读写。
// - 定向目录：每台受授机器一条 friends/rpc-agents，本机机器钥匙签，受众恰是那台的机器钥匙；列出授给它的 Agent（授权号与那条 Agent 记录的 spec），
//   并写明本机好友桥记录的 ID。授出、撤销与 Agent 记录变化时重发或撤回；发不出去的记下来，Accord 变化与定时兜底时再补。
//   Agent 记录没订阅上的，定时重试，订阅上后把有效授权的目录全核对一遍。
// - 好友桥：本插件持有一条 friends/agent-bridge@1（key local），对好友开放六条流 acp-out、acp-in、project-in、project-out、attachment-in、file-out。来访者只认宿主给的
//   `ctx.caller.friend.machine`；请求带的授权号须是授给这台机器、没撤、由本机此刻的机器钥匙授出的那份。通过后以本插件身份开那份授权指向的
//   coda/agent@1 记录的同名流（lend 权限组），查询串里 `grant` 填这份授权号，其余参数照转；请求体与响应体原样双向转，任一方走了另一方随之放手。
//   照转的头见 passHeaders：有请求体的带 content-type；file-out 另把请求的 Range 带过去，把应答的 Content-Range、Content-Length、Accept-Ranges 带回。
// - 撤权：先把授权持久标为已撤（之后的新连接读到就拒），再中止这份授权正在转的流，然后调 coda/agent@1 的 `forget({ grant })`（寻址这份授权指向的那条
//   Agent 记录，记录不在的 not_found 照收），最后重发或撤回定向目录。启动时对每份已撤的授权重放一次 forget。
//   好友表里原来有的机器不见了（移除了它的最后一条通道，或拉黑后通道不再带它的 machine）：授给它的每份授权照这样撤，判断同远程执行授权的失效。
// - 列出（好友页的 Agent 授权行读它）：每份授权的状态从此刻的桥与同步情况得出、不另存：桥上有这份授权的活连接（开着的 acp-out）是 `inUse`；
//   受授机器的目录还没跟上是 `catalog_pending` 带 `catalogError`；撤了而 forget 没做成的带 `cleanup: "incomplete"` 与 `cleanupError`，重放做成了就去掉。
import { isDeepStrictEqual } from 'node:util';
import { statusOf } from './friends.mjs';
import { MAX_BODY_BYTES } from './outbox.mjs';
import { KIND_AGENTS, agentsId, agentsRecord, isAuthor, machineOf } from './rpc-format.mjs';
import { POLL_MS } from './rpc-holder.mjs';

const ACCORD = { kind: 'coda/accord@1', id: 'local' };
import { TRANSFER } from './workspace-transfer.mjs';

export const AGENT = 'coda/agent@1', BRIDGE = 'friends/agent-bridge@1', BRIDGE_KEY = 'local';
// 能借出的 Agent（coda/agent@1 的 spec 里 plugin 与 agent 精确成对）：Claude 是 claude 插件的 claude-sdk，Antigravity 是 antigravity 插件的 antigravity。
// `platform` 限定只在那个系统的出借端借出（Antigravity 的沙箱只在 macOS 上）；不写的任何系统都可以。
export const LENDABLE = Object.freeze([Object.freeze({ plugin: 'claude', agent: 'claude-sdk' }), Object.freeze({ plugin: 'antigravity', agent: 'antigravity', platform: 'darwin' })]);
const LENDABLE_TEXT = 'Coda 提供的 Claude（claude-sdk）与 Antigravity（antigravity）';
const pairOf = entry => LENDABLE.find(one => one.plugin === entry?.spec?.plugin && one.agent === entry?.spec?.agent);
// 能借出的 Agent 记录：本机持有、Coda 自己写的（条目的 plugin 是持有它的插件，Coda 自己的为 coda；别的插件也能实现 coda/agent@1，spec 是它自报的）、spec 的 plugin 与 agent 成对在 LENDABLE 里、系统对得上。
// 同一个判断（`createLending` 闭包里的 lendable）覆盖列出、授出、目录与好友桥。
const lendableOn = (entry, platform) => entry?.local === true && entry.plugin === 'coda' && Boolean(pairOf(entry))
  && (pairOf(entry).platform === undefined || pairOf(entry).platform === platform);
// 桥的六条流；请求方带请求体的三条（write 形状）。
export const BRIDGE_STREAMS = Object.freeze(['acp-out', 'acp-in', 'project-in', 'project-out', 'attachment-in', 'file-out']);
export const WRITES = new Set(['acp-in', 'project-in', 'attachment-in']);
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
export function createLending(coda, { store, signRpc, retractRpc, onAccord, now = Date.now, timers = globalThis, pollMs = POLL_MS, onError = e => console.error(e.message), platform = process.platform, workspace = null } = {}) {
  const lendable = entry => lendableOn(entry, platform);
  // `ready`：桥记录建好、六条流都登记上；`down`：没就绪的那个启动错误。`watched`：已订阅本机 Agent 记录的变化。`lastMachines`：上次看到的好友表里的机器。
  let stopped = false, bridgeId = null, timer = null, chain = Promise.resolve(), ready = false, down = null, watched = false, lastMachines = null;
  const handles = [];
  const active = new Map(); // 请求带的授权号 → 正在转的流各自的 AbortController
  const connected = new Map(); // 授权号 → 桥上开着的 acp-out 条数
  const dirty = new Map(); // 定向目录还没跟上的受授机器 → 没做成的那个错误
  const unclean = new Map(); // forget 没做成的授权号 → 那个错误

  const fail = (code, text) => coda.error(code, text, { effects: 'none' });

  async function identity() {
    let accord = null;
    try { accord = await coda.get(ACCORD); } catch { /* 没有 Accord：没有身份 */ }
    const friends = Array.isArray(accord?.status?.friends) ? accord.status.friends : [];
    return { machine: machineOf(accord), bound: new Set(friends.filter(friend => statusOf(friend) === 'bound' && isAuthor(friend.machine)).map(friend => friend.machine)),
      listed: machinesOf(accord) };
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
      if (lendable(record)) agents.push({ grant: row.id, spec: record.spec });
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
  // 定时兜底：补没跟上的目录；没订阅上 Agent 记录的再试，订阅上了把所有有效授权的目录核对一遍（内容没变的不重发）。
  async function tick() {
    retry();
    try { workspace?.cache.maintain(); } catch { onError(new Error('好友目录中转：缓存回收失败')); }
    if (watched) return;
    await watchAgents();
    if (watched) syncGrantees(await store.listAgentGrants());
  }

  // 本机 Accord 变了：补没跟上的目录；好友表里原来有的机器不见了，授给它的每份授权按撤销撤掉（落盘、断流、forget、撤回目录）。
  function onAccordChange({ type, entry } = {}) {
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
      ...(live && connected.get(row.id) ? { inUse: true } : {}), ...(cleanup ? { cleanup: 'incomplete', cleanupError: cleanup.message } : {}) };
  }

  async function grant({ machine, agent } = {}) {
    if (stopped) throw fail('interrupted', '好友网关已停止');
    if (!ready) throw fail('service_unavailable', down ? `好友桥没能启动（${message(down)}），现在不能授出` : '好友桥还在启动，稍后再授');
    if (!isAuthor(machine)) throw fail('invalid_input', 'machine 须是好友那台的机器钥匙（ed25519:…）');
    if (typeof agent !== 'string' || !agent) throw fail('invalid_input', `agent 须是本机一条 ${AGENT} 记录的 ID`);
    const record = await agentRecord(agent);
    if (!record) throw fail('not_found', `本机没有 Agent 记录 ${agent}`);
    if (!lendable(record)) {
      const only = pairOf(record)?.platform;
      if (only && record.local === true && record.plugin === 'coda') throw fail('invalid_input', `${record.spec.title ?? record.spec.agent} 只能在 ${only === 'darwin' ? 'macOS' : only} 的出借端借出，本机是 ${platform}`);
      throw fail('invalid_input', `现在只能借出${LENDABLE_TEXT}，这条是 ${record.plugin} 提供的 ${record.spec?.plugin ?? '未知插件'} 的 ${record.spec?.agent ?? '未知 Agent'}`);
    }
    const me = await identity();
    if (!isAuthor(me.machine)) throw fail('invalid_state', '读不出本机的机器钥匙，不能授权');
    if (!me.bound.has(machine)) throw fail('invalid_input', '这不是已互认的好友机器');
    const { entry } = await store.addAgentGrant({ holder: { machine: me.machine }, grantee: machine, agent, createdAt: now() });
    // 目录这次没发出去：授权已落盘、照常补发，返回如实说目录待同步。
    await syncCatalog(machine);
    return describe(entry);
  }

  async function revoke({ grant: id } = {}) {
    if (typeof id !== 'string' || !id) throw fail('invalid_input', 'grant 须是授权号');
    // 先落盘：之后来的连接读到已撤就拒。
    const row = await store.revokeAgentGrant(id);
    if (!row) throw fail('not_found', `没有 Agent 授权 ${id}`);
    for (const controller of active.get(id) ?? []) controller.abort(fail('revoked', '授权已撤销'));
    await forget(row);
    await syncCatalog(row.grantee);
    return describe(row);
  }

  // 清这份授权在本机的借出状态；Agent 记录不在的 not_found 照收。没做成的报出并记下（列出与撤销的返回都带上），下次启动重放。
  async function forget(row) {
    let failure;
    try { workspace?.cache.forget(row.id); } catch { failure = new Error('好友目录中转：撤权缓存清理失败'); }
    try { await coda.call({ kind: AGENT, id: row.agent }, 'forget', { grant: row.id }); }
    catch (e) { if (e?.code !== 'not_found') failure ??= e; }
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
  const targets = async () => (await coda.list(AGENT, { scope: 'local' })).filter(lendable)
    .map(entry => ({ id: entry.id, title: entry.spec.title || entry.spec.agent }));

  // ---- 好友桥 ----

  const refused = () => fail('forbidden', '没有这份 Agent 授权，或它不是给这台机器的');

  // 一次来访：先登记中止的手柄、再读授权，撤权落盘之后来的读得到已撤，落盘之前登记的会被撤权中止。
  async function bridge(name, request, { input, caller, signal }) {
    const friend = caller?.friend?.machine, controller = new AbortController(), held = active.get(input.grant) ?? new Set();
    active.set(input.grant, held.add(controller));
    let counted = false;
    const release = () => {
      held.delete(controller);
      if (!held.size && active.get(input.grant) === held) active.delete(input.grant);
      if (counted) { counted = false; const left = connected.get(input.grant) - 1; if (left) connected.set(input.grant, left); else connected.delete(input.grant); }
    };
    try {
      const row = isAuthor(friend) ? await store.getAgentGrant(input.grant) : null;
      const record = row && row.revokedAt === undefined && row.grantee === friend ? await agentRecord(row.agent) : null;
      const ok = row && record && row.holder.machine === (await identity()).machine && lendable(record);
      if (!ok || stopped || controller.signal.aborted) throw refused();
      const { grant, ...rest } = input, both = AbortSignal.any([signal, controller.signal]);
      if (name === TRANSFER) {
        if (!workspace || record.spec.agent !== 'claude-sdk') throw refused();
        const send = (body, stop) => coda.openStream({ kind: AGENT, id: row.agent }, 'acp-in', {
          search: `?${new URLSearchParams({ connection: rest.connection, grant: row.id })}`, signal: stop, body,
          headers: { 'content-type': 'application/x-ndjson' },
        });
        const response = await workspace.receive({ request, grant: row.id, connection: rest.connection, signal: both, send });
        release();
        return response;
      }
      const upstream = await coda.openStream({ kind: AGENT, id: row.agent }, name, { search: `?${new URLSearchParams({ ...rest, grant: row.id })}`, signal: both,
        headers: passHeaders(name, 'request', request.headers), ...(WRITES.has(name) ? { body: request.body } : {}) });
      const init = { status: upstream.status, headers: passHeaders(name, 'response', upstream.headers) };
      if (!upstream.body) { release(); return new Response(null, init); }
      if (name === 'acp-out') { counted = true; connected.set(input.grant, (connected.get(input.grant) ?? 0) + 1); }
      if (workspace && name === 'acp-out' && upstream.ok && record.spec.agent === 'claude-sdk') {
        return new Response(workspace.observe({ grant: row.id, connection: rest.connection, signal: both, body: upstream.body, release }), init);
      }
      // 原样转：读的一方走了（取消）、上游断了、来访者走了或撤权，管道两头一起放手。
      const { readable, writable } = new TransformStream();
      upstream.body.pipeTo(writable, { signal: both }).catch(() => {}).finally(release);
      return new Response(readable, init);
    } catch (e) { release(); throw e; }
  }

  return {
    // `coda self` 的处理函数。
    self: { 'agents.list': list, 'agents.grant': grant, 'agents.revoke': revoke, 'agents.targets': targets },
    // 测试与诊断用：此刻正在转的流有几条。
    streams: () => [...active.values()].reduce((sum, one) => sum + one.size, 0),
    async start() {
      try {
        ({ id: bridgeId } = await coda.put({ kind: BRIDGE, key: BRIDGE_KEY }, { spec: {} }));
        for (const name of BRIDGE_STREAMS) handles.push(await coda.stream(BRIDGE, name, (request, ctx) => bridge(name, request, ctx)));
        if (workspace) handles.push(await coda.stream(BRIDGE, TRANSFER, (request, ctx) => bridge(TRANSFER, request, ctx)));
      } catch (e) { down = e; throw e; }
      ready = true;
      if (stopped) return;
      ({ listed: lastMachines } = await identity());
      const rows = await store.listAgentGrants();
      for (const row of rows) if (row.revokedAt !== undefined) await forget(row);
      for (const grantee of new Set(rows.map(row => row.grantee))) await syncCatalog(grantee);
      if (onAccord) handles.push(onAccord(onAccordChange));
      await watchAgents();
      timer = timers.setInterval(() => { tick().catch(onError); }, pollMs);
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
