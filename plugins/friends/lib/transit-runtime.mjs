import { runtimeMetadata } from './runtime-metadata.mjs';
// 转借（借入的 Agent 再发红包给好友，任意多跳 A→B→C→D）：本机把借入的上游目标发布成一条中转 coda/agent-runtime@1
// （spec.transit.upstreamTarget，没有 nativeAgent），由 Core 托管分段中转；好友插件只回答这三样：
// - transit-route：Core 首次为下游参与者建上游链时问，答本机借入上游目标的参与者绑定 `{ route }`（经本机好友网关）；
// - execution-grant：同原生运行时的纯只读准入（红包一次一轮、要结算），上游已知不可用时答 upstream_unavailable 且 limit 为 0；
// - forget：交给宿主 stopIsolated，Core 停流、叫上游 forget 并清理映射。
// 防环：每个节点在状态目录里有个随机不透明的 nodeTag，并发布在本机好友桥记录上，同空间各台的合成本空间的标记集合；
// 定向目录的 lineage 原生出借发 [持有机]，转借发 [...上游, 本机]；上游 lineage 含本空间任一标记（成环）或加上本机超过 MAX_HOPS 一律拒绝。
// 上游旧端不带 lineage 视为 []。
import { isDeepStrictEqual } from 'node:util';

export const RUNTIME = 'coda/agent-runtime@1';
export const MAX_HOPS = 16;
const TAG = /^[0-9a-f]{32}$/;
const PLUGINS = { 'claude-sdk': 'claude', antigravity: 'antigravity', codex: 'codex' };
export const UPSTREAM_UNAVAILABLE = Object.freeze({ code: 'upstream_unavailable', message: '上游额度或授权当前不可用' });
// 上游红包的这几种状态已经不能再开轮（本层有余额也一样）。
const UPSTREAM_DEAD = new Set(['revoked', 'expired', 'exhausted', 'paused_audit', 'upstream_unavailable']);

export const isNodeTag = tag => typeof tag === 'string' && TAG.test(tag);

/** 目录 spec 里的 lineage：没有是 []（旧端），合规的标记数组原样给回，不合规给 null（这一项不认）。 */
export function lineageOf(value) {
  if (value === undefined) return [];
  return Array.isArray(value) && value.length <= MAX_HOPS && value.every(isNodeTag) ? value : null;
}

/** 本机能不能接在上游 `lineage` 后面转借（`tags` 是本空间各台的标记集合）：能给 null，否则给 `{ code, message }`。 */
export function lineageDenial(lineage, tags) {
  if (lineage.some(tag => tags.has(tag))) return { code: 'lineage_loop', message: '这个借入的 Agent 经过转借又回到了这台电脑，不能再转借（会成环）' };
  if (lineage.length + 1 > MAX_HOPS) return { code: 'lineage_too_deep', message: `这个借入的 Agent 已经转借了 ${lineage.length} 层，超过上限 ${MAX_HOPS} 层` };
  return null;
}

/**
 * 转借红包对外的目录规格（持有机的定向目录与同空间入口机转发的同一份）：镜像中转运行时 `runtime` 的规格，只走隔离运行时、经宿主委托，
 * 带红包到期时刻、`lineage` 与可选的档位 `tiers`；永远不带 shareQuota。入口机另补 lender。
 */
export function transitSpec(runtime, { expiresAt, lineage, tiers }) {
  const { agent, title, models, defaultModel, efforts, isolated } = runtime.spec;
  return { ...runtimeMetadata(runtime.spec), plugin: PLUGINS[agent], agent, title, friendMcp: true, isolatedOnly: true, delegatedRuntime: true, grantKind: 'packet', packetExpiresAt: expiresAt, lineage,
    isolatedRuntime: { v: 1, target: runtime.id, agent, title, models, defaultModel, efforts, isolated, ...(tiers ? { tiers } : {}) } };
}

/** 中转运行时记录的 key：由上游目标 UUID 派生，宿主按 key 派生出稳定的记录 ID。 */
export const transitKey = upstreamTarget => `transit/${upstreamTarget}`;

/**
 * `store`：红包正本（nodeTag、transitSources）；`gateway`：好友借给本机的网关（targets、binding）；`quota`：借用额度（list，上游红包的已知读数）；
 * `lending`：Agent 出借（transitGrant，复用纯只读准入；spaceTags，本空间各台的标记集合）。
 */
export function createTransitRuntimes(coda, { store, gateway, quota, lending, platform = process.platform, now = Date.now, onError = e => console.error(e.message) }) {
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const handles = [];
  const upstreamOf = id => gateway.targets().find(one => one.targetId === id) ?? null;

  // 上游此刻是不是已知不可用：目标不在网关目录里（撤权、好友解除）、上游红包的已知读数已不能开轮，或按此刻的时钟已过了已知的到期时刻
  // （目录摘要的、余额读数的，哪个都算）。读不到读数不算不可用。
  function upstreamDenial(id) {
    const target = upstreamOf(id);
    if (!target) return UPSTREAM_UNAVAILABLE;
    if (target.grantKind !== 'packet') return null;
    const known = quota.list().find(one => one.targetId === id)?.packet, at = now();
    if (known?.state === 'denied' || UPSTREAM_DEAD.has(known?.status) || known?.remainingMicroUsd === 0
      || [target.expiresAt, known?.expiresAt].some(expiresAt => Number.isFinite(expiresAt) && at >= expiresAt)) return UPSTREAM_UNAVAILABLE;
    return null;
  }

  /**
   * 已发出的转借红包此刻能不能再领、余额能不能算可用：上游 lineage（目录里此刻的，不在目录里用发包时落盘的 `recorded`）对本空间成环、太深，
   * 或上游已知不可用，给 `{ code, message }`；能用给 null。
   */
  async function relayDenial(id, recorded = []) {
    return lineageDenial(upstreamOf(id)?.lineage ?? recorded, await lending.spaceTags()) ?? upstreamDenial(id);
  }

  // 借入目标当作转借来源的问题（不可用、对本空间成环、太深），能转给 null。
  function sourceDenial(target, tags) {
    const loop = target.lineage && lineageDenial(target.lineage, tags);
    return loop ?? upstreamDenial(target.targetId);
  }

  const specOf = target => {
    const { agent, title, models, defaultModel, efforts } = target.catalog;
    return { ...runtimeMetadata(target.catalog), settlementOwner: 'friends', agent, title, models, defaultModel, efforts, isolated: true, platform, transit: { upstreamTarget: target.targetId } };
  };

  async function putRuntime(target) {
    const resource = { kind: RUNTIME, key: transitKey(target.targetId) };
    const complete = specOf(target);
    const { capabilities, readiness, ...settled } = complete;
    const { settlementOwner, ...base } = settled;
    for (const spec of [complete, settled, base]) {
      try { return await coda.put(resource, { spec }); }
      catch (error) { if (error?.code !== 'invalid_input' || spec === base) throw error; }
    }
  }

  /** 发转发红包前：核对上游目标、防环与上游可用，不写任何东西。给借入目标（网关 targets() 的一项）。 */
  async function check(id) {
    const target = upstreamOf(id);
    if (!target || !target.catalog) throw fail('not_found', '这台电脑没有借入这个 Agent，或它已不可用');
    const denied = sourceDenial(target, await lending.spaceTags());
    if (denied) throw fail(denied.code, denied.message);
    return target;
  }

  // 同一个上游的「发布中转运行时 + 红包落盘」与 sync 的回收删除按上游目标串行，删除前在队列里重读正本。
  const queues = new Map();
  function serial(upstream, work) {
    const run = (queues.get(upstream) ?? Promise.resolve()).then(work);
    const tail = run.catch(() => {});
    queues.set(upstream, tail);
    tail.then(() => { if (queues.get(upstream) === tail) queues.delete(upstream); });
    return run;
  }

  /** 发包的校验与签名都过了：在这个上游的队列里发布（或刷新）它的中转运行时，再交给 `persist(记录 ID)` 落盘，给回它的结果。 */
  function publish(target, persist) {
    return serial(target.targetId, async () => persist((await putRuntime(target)).id));
  }

  // 在队列里按最新的正本删：`keep(rows)` 说还有引用就不删。
  const reclaim = (upstream, keep) => serial(upstream, async () => {
    if (!keep(store.transitSources())) await coda.delete({ kind: RUNTIME, key: transitKey(upstream) });
  });

  /** 发红包弹层的来源：本机借入且可用的目标，标出借给本机的好友；不能转的带 `problem`。 */
  async function candidates() {
    const tags = await lending.spaceTags();
    return gateway.targets().filter(target => target.available && target.catalog).map(target => {
      const denied = sourceDenial(target, tags);
      return { kind: 'borrowed', id: target.targetId, title: target.label, friendName: target.friendName, agent: target.agent,
        ...(target.grantKind === 'packet' ? { grantKind: 'packet' } : {}), ...(denied ? { problem: denied.message } : {}) };
    });
  }

  /** 上游红包的已知余额，给发红包推算用：不是红包给 `{ kind: 'ordinary' }`。 */
  function upstreamBudget(id) {
    const target = upstreamOf(id);
    if (target?.grantKind !== 'packet') return { kind: 'ordinary' };
    const known = quota.list().find(one => one.targetId === id)?.packet;
    return { kind: 'packet', remainingMicroUsd: known?.remainingMicroUsd, pendingTurns: known?.pendingAudit ? 1 : 0 };
  }

  /**
   * 一份转发红包授权在定向目录里的那一项：上游 lineage 后接本机标记，镜像中转运行时的目录规格，永远不带 shareQuota。
   * 中转运行时记录没了、此刻的上游 lineage 成环或太深的，不发（给 null）。上游暂时不在目录里的照发，好友那边读余额时看到上游不可用。
   */
  async function catalogEntry(row) {
    const record = await coda.get({ kind: RUNTIME, id: row.transitRuntime }).catch(error => { if (error?.code !== 'not_found') throw error; });
    if (record?.local !== true || record.plugin !== 'friends' || record.spec?.transit?.upstreamTarget !== row.agent) return null;
    const current = upstreamOf(row.agent)?.lineage ?? store.packet(row.packet.packetId)?.upstreamLineage ?? [];
    if (lineageDenial(current, await lending.spaceTags())) return null;
    // 档位不进 Core 的运行时记录（schema 没有它），只随定向目录转给下游：取上游目录此刻声明的。
    return { grant: row.id, agent: row.agent, label: row.label,
      spec: transitSpec(record, { expiresAt: row.packet.expiresAt, lineage: [...current, store.nodeTag()], tiers: upstreamOf(row.agent)?.catalog.tiers }) };
  }

  // 本机发布的中转运行时；不是给 null。
  async function held(id) {
    const record = await coda.get({ kind: RUNTIME, id }).catch(error => { if (error?.code !== 'not_found') throw error; });
    return record?.local === true && record.plugin === 'friends' && record.spec?.transit ? record : null;
  }

  // 上游目录还在、还没成环时刷新中转运行时的目录规格；不再有引用也没有待结算、待清理的撤掉。
  // 再对账本机已发布的中转运行时：正本里没有红包引用它的（发包落盘没成、中途崩溃留下的）也撤掉。
  async function sync() {
    const sources = store.transitSources();
    let tags;
    for (const { sourceId, transitRuntimeId, live } of sources) {
      try {
        const target = upstreamOf(sourceId);
        if (!live) await reclaim(sourceId, rows => rows.some(one => one.sourceId === sourceId && one.live));
        else if (target?.catalog && !(target.lineage && lineageDenial(target.lineage, tags ??= await lending.spaceTags()))
          && !isDeepStrictEqual((await held(transitRuntimeId))?.spec, specOf(target))) await putRuntime(target);
      } catch (error) { onError(error); }
    }
    try {
      const referenced = new Set(sources.map(one => one.transitRuntimeId));
      const published = (await coda.list(RUNTIME, { scope: 'local' })).filter(record => record.local && record.plugin === 'friends' && record.spec?.transit);
      for (const orphan of published.filter(record => !referenced.has(record.id)))
        await reclaim(orphan.spec.transit.upstreamTarget, rows => rows.some(one => one.transitRuntimeId === orphan.id));
    } catch (error) { onError(error); }
  }

  async function executionGrant({ record, caller, principal, participant, authorizationId }) {
    const runtime = await held(record.id);
    const peer = caller?.delegatedFriend ?? caller?.friend;
    if (!runtime || !peer || principal?.[0] !== 'friend' || principal[1] !== (peer.rootAuthor ?? null)) return null;
    // 已建链的新轮 Core 复用持久路由、不再调 transit-route：这里同样按 lineage 查同空间成环（标记晚到也拒开新轮）。
    const upstream = runtime.spec.transit.upstreamTarget, denied = await relayDenial(upstream);
    const policy = await lending.transitGrant({ target: runtime.id, upstreamTarget: upstream, participant, authorizationId, upstream: () => denied });
    if (!policy || peer[policy.subject.kind] !== policy.subject.key) return null;
    const { subject: _subject, isolation: _isolation, ...grant } = policy;
    return grant;
  }

  async function transitRoute({ record, participant }) {
    const runtime = await held(record.id);
    if (!runtime) throw fail('forbidden', '不是这台电脑发布的中转运行时');
    const upstream = runtime.spec.transit.upstreamTarget;
    const policy = await lending.transitGrant({ target: runtime.id, upstreamTarget: upstream, participant, authorizationId: null, upstream: () => upstreamDenial(upstream) });
    if (!policy) throw fail('forbidden', '这个参与者没有转借给它的授权');
    if (policy.denied) throw fail(policy.denied.code, policy.denied.message);
    const target = upstreamOf(upstream);
    const loop = target?.lineage && lineageDenial(target.lineage, await lending.spaceTags());
    if (loop) throw fail(loop.code, loop.message);
    const route = gateway.binding(upstream);
    if (!route) throw fail(UPSTREAM_UNAVAILABLE.code, UPSTREAM_UNAVAILABLE.message);
    return { route };
  }

  // 来清理的：持有这个参与者转借授权的好友（撤了的也算），或本机 Core（不带插件来源或以 coda 发起）与本插件。
  async function forget({ participant }, { record, caller }) {
    const runtime = await held(record.id), peer = caller?.delegatedFriend ?? caller?.friend;
    if (!runtime) throw fail('forbidden', '不是这台电脑发布的中转运行时');
    if (peer) {
      const policy = await lending.transitGrant({ target: runtime.id, upstreamTarget: runtime.spec.transit.upstreamTarget, participant, authorizationId: null });
      if (!policy || peer[policy.subject.kind] !== policy.subject.key) throw fail('forbidden', '好友没有这份转借授权');
    } else if (caller?.role === 'client' || caller?.plugin && !['coda', 'friends'].includes(caller.plugin)) throw fail('forbidden', '中转运行时调用方无权清理');
    await coda.isolated.stop({ runtime: record.id, participant });
    return {};
  }

  return {
    check, publish, candidates, upstreamBudget, upstreamDenial, relayDenial, upstreamOf, catalogEntry, sync,
    async start() {
      handles.push(coda.protocols.register(RUNTIME, 'execution-grant', executionGrant));
      handles.push(coda.protocols.register(RUNTIME, 'transit-route', transitRoute));
      handles.push(await coda.handle(RUNTIME, 'forget', forget));
      await sync();
    },
    stop() { for (const one of handles.splice(0)) one?.dispose?.(); },
  };
}
