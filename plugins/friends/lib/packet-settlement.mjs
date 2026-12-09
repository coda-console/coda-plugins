// 红包授权的结算（持有机）：Core 对 requireSettlement 的授权每轮留一笔待结算（coda/usage@1 的 pending-settlements），
// 这里按块 1 的价表冻结扣款、写进红包正本，再 confirm-settlement 释放 Core 的占位。
// - 启动全量翻页扫一次；之后 watch coda/usage@1，status.settlementSeq 变了就再扫（同一时刻只扫一遍，扫的时候又变了扫完再来一遍）。
// - 每轮：Core 证明没开轮（not_started）记零；有用量按价计费；缺用量先记 pending_recheck，带 refresh 复查这一轮：
//   查到用量照常计费，查到 not_started 记零，两样都没有才记 unresolved（累计到 2 笔暂停开新轮），都照样 confirm 释放占位。
// - 迟到补账、人工核销、撤权：先写进 pending_adjustments，再按授权单飞串行：先 advance-grant-revision 让 Core 封掉旧版本许可，
//   拿到新版本后在一个事务里落账、版本单调取大、删掉待办。重启后启动扫描接着做没做完的。
// 同一授权的结算与调整共用一条队，不会交错。
import { estimateTurnMicroUsd } from './prices.mjs';

export const USAGE = { kind: 'coda/usage@1', id: 'local' };
const PAGE = 200;
const COUNTS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);

/**
 * 一轮用量按型号计价：有 breakdown 的逐项（项里没写型号的用整轮的），没有的整轮一项。
 * 给 `{ microUsd, priceSource, priceVersion, rates, unpricedTokens }`：有一项走兜底费率就是 fallback，其次 alias，都精确命中是 exact；
 * `unpricedTokens` 是按兜底费率计的 Token 数。
 */
export function priceUsage(usage, priceTable) {
  const items = Array.isArray(usage?.breakdown) && usage.breakdown.length ? usage.breakdown : [usage];
  let microUsd = 0, unpricedTokens = 0;
  const sources = new Set(), versions = new Set(), rates = [];
  for (const item of items) {
    const counts = Object.fromEntries(COUNTS.map(field => [field, count(item?.[field])]));
    const named = item?.served || item?.asked || item?.model ? item : usage;
    const quote = estimateTurnMicroUsd(counts, { served: named.served, asked: named.asked, model: named.model }, priceTable);
    microUsd += quote.microUsd;
    sources.add(quote.priceSource);
    versions.add(quote.priceVersion);
    rates.push({ model: quote.resolvedModel ?? named.served ?? named.asked ?? named.model ?? null, rates: quote.rates });
    if (quote.priceSource === 'fallback') unpricedTokens += COUNTS.reduce((sum, field) => sum + counts[field], 0);
  }
  return { microUsd, priceSource: sources.has('fallback') ? 'fallback' : sources.has('alias') ? 'alias' : 'exact',
    priceVersion: [...versions].sort().join(','), rates, unpricedTokens };
}

const hasUsage = usage => usage !== null && typeof usage === 'object' && (Array.isArray(usage.breakdown) ? usage.breakdown.length > 0 : COUNTS.some(field => usage[field] !== undefined));
export const settleKey = (providerId, executionId) => `settle:${providerId}:${executionId}`;

/**
 * `store`：packet-store；`prices`：`{ current() }`（createPriceSource）；`onAdjusted(grantId, kind)`：一笔调整落了账（撤权时借出流程据此清理）。
 */
export function createPacketSettlement(coda, { store, prices, onAdjusted = () => {}, log = message => console.error(message) }) {
  const lanes = new Map();
  let stopped = false, draining = null, again = false, lastSeq, watch = null;

  // 同一授权一条队：结算与调整依次做。
  function lane(grantId, work) {
    const run = (lanes.get(grantId) ?? Promise.resolve()).then(() => (stopped ? undefined : work()));
    const tail = run.catch(() => {});
    lanes.set(grantId, tail);
    tail.then(() => { if (lanes.get(grantId) === tail) lanes.delete(grantId); });
    return run;
  }

  async function confirm({ providerId, executionId, authorizationId }) {
    const { revision } = await coda.call(USAGE, 'confirm-settlement', { providerId, executionId, authorizationId, changeKey: settleKey(providerId, executionId) });
    store.confirmCharge({ grantId: authorizationId, providerId, executionId, revision });
  }

  // 价表一天至多拉一次，不等它：这一轮按手头最新的那份冻结。
  async function charge(base, usage) {
    prices.refresh().catch(() => {});
    const quote = priceUsage(usage, await prices.current());
    return store.recordCharge({ ...base, state: 'settled', ...quote, usage });
  }

  // 一笔待结算：本地已有终态的（上次落了账、没来得及确认）只补确认。
  async function settle(item) {
    const { providerId, executionId, authorizationId: grantId } = item;
    const base = { grantId, providerId, executionId };
    const prior = store.charge(grantId, providerId, executionId);
    if (!prior || prior.state === 'pending_recheck') {
      if (item.state === 'not_started') store.recordCharge({ ...base, state: 'zero_not_started' });
      else if (hasUsage(item.usage)) await charge(base, item.usage);
      else {
        store.recordCharge({ ...base, state: 'pending_recheck' });
        const { fact } = await coda.query(USAGE, 'execution', { providerId, executionId, refresh: true });
        if (hasUsage(fact?.usage)) await charge(base, fact.usage);
        else if (fact?.state === 'not_started') store.recordCharge({ ...base, state: 'zero_not_started' });
        else store.recordCharge({ ...base, state: 'unresolved' });
      }
    }
    await confirm(item);
  }

  async function drainNow() {
    let after = null;
    for (;;) {
      const page = await coda.query(USAGE, 'pending-settlements', { limit: PAGE, ...(after ? { after } : {}) });
      for (const item of page?.settlements ?? []) {
        if (stopped) return;
        if (!store.grant(item.authorizationId)) continue;
        await lane(item.authorizationId, () => settle(item)).catch(e => log(`红包授权 ${item.authorizationId} 的一轮没结算成：${e?.message ?? e}`));
      }
      if (!page?.more || !page.nextCursor) break;
      after = page.nextCursor;
    }
    await replayUnconfirmed();
    await recheckUnresolved();
    await resume();
  }

  // 单飞：扫的时候又被叫，扫完再来一遍。
  function drain() {
    if (stopped) return Promise.resolve();
    if (draining) { again = true; return draining; }
    draining = (async () => {
      do {
        again = false;
        try { await drainNow(); } catch (e) { log(`红包待结算没扫完：${e?.message ?? e}`); }
      } while (again && !stopped);
    })().finally(() => { draining = null; });
    return draining;
  }

  // 本地落了账、没收到确认回执的轮次（Core 可能已提交、已不在待结算里）：同一 changeKey 重发确认，Core 幂等给回版本，本地单调追平。
  async function replayUnconfirmed() {
    for (const one of store.unconfirmed()) {
      if (stopped) return;
      await lane(one.grantId, () => confirm({ providerId: one.providerId, executionId: one.executionId, authorizationId: one.grantId }))
        .catch(e => log(`红包授权 ${one.grantId} 的一轮没确认上：${e?.message ?? e}`));
    }
  }

  // 记成待核算的轮次：后来 Core 那里有了用量，就排一笔迟到补账。
  async function recheckUnresolved() {
    for (const one of store.unresolved()) {
      if (stopped) return;
      const fact = (await coda.query(USAGE, 'execution', { providerId: one.providerId, executionId: one.executionId }).catch(() => null))?.fact;
      if (!hasUsage(fact?.usage)) continue;
      const quote = priceUsage(fact.usage, await prices.current());
      store.addAdjustment({ grantId: one.grantId, changeKey: `late:${one.providerId}:${one.executionId}`, kind: 'late_charge',
        payload: { providerId: one.providerId, executionId: one.executionId, ...quote, usage: fact.usage } });
    }
  }

  // 一条授权的待办依次做：先封旧版本，再落账。
  function runAdjustments(grantId) {
    return lane(grantId, async () => {
      for (const { changeKey, kind } of store.adjustments(grantId)) {
        if (stopped) return;
        const grant = store.grant(grantId);
        const { revision } = await coda.call(USAGE, 'advance-grant-revision', { providerId: grant.providerId, authorizationId: grantId, changeKey });
        store.applyAdjustment({ grantId, changeKey, revision });
        onAdjusted(grantId, kind);
      }
    });
  }

  async function resume() {
    const grants = [...new Set(store.adjustments().map(one => one.grantId))];
    await Promise.all(grants.map(grantId => runAdjustments(grantId).catch(e => log(`红包授权 ${grantId} 的调整没落账：${e?.message ?? e}`))));
  }

  return {
    drain,
    settle: item => lane(item.authorizationId, () => settle(item)),
    /** 排一笔调整并执行：`kind` 是 late_charge、write_off 或 revoke，`changeKey` 同一授权内唯一。 */
    adjust(grantId, { kind, changeKey, payload }) {
      store.addAdjustment({ grantId, changeKey, kind, payload });
      return runAdjustments(grantId);
    },
    runAdjustments,
    resume,
    // Core 没声明 grantSettlement 就没有红包授权可结（发包门禁同样拦着），不扫也不订阅。
    async start() {
      let usage = null;
      try { usage = await coda.get(USAGE); } catch (e) { if (e?.code !== 'not_found') throw e; }
      if (usage?.spec?.capabilities?.grantSettlement !== true) return;
      lastSeq = usage.status?.settlementSeq;
      watch = await coda.watch(USAGE.kind, ({ entry }) => {
        const seq = entry?.status?.settlementSeq;
        if (seq === lastSeq) return;
        lastSeq = seq;
        drain();
      }, { scope: 'local' });
      if (stopped) watch?.dispose?.();
      await drain();
    },
    stop() {
      stopped = true;
      watch?.dispose?.();
      watch = null;
    },
  };
}
