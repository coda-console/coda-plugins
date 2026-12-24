// 红包授权的结算（持有机）：Core 对 requireSettlement 的授权每轮留一笔待结算（coda/usage@1 的 pending-settlements），
// 这里按块 1 的价表冻结扣款、写进红包正本，再 confirm-settlement 释放 Core 的占位。
// - 启动全量翻页扫一次；之后 watch coda/usage@1，status.settlementSeq 变了就再扫（同一时刻只扫一遍，扫的时候又变了扫完再来一遍）。
//   读 coda/usage@1 或订阅它临时失败（不是 Core 明确不支持）也走下面的退避：每次扫之前先补订阅，订阅上了马上补扫；发包也会促发一次补订阅。
//   扫描、复查、确认或调整有一样临时失败，或扫完还有没确认、没落账、待核算的，按 2s → 5s → 15s → 30s → 60s 封顶单飞退避重扫，不等新的 settlementSeq
//   （唯一一份授权 maxInflight 为 1，占位没释放就不会有新轮；待核算的要等 Core 刷出上游的执行事实）；一遍扫干净了就停。
// - 每轮：Core 证明没开轮（not_started）记零；有用量按价计费；缺用量先记 pending_recheck，带 refresh 复查这一轮：
//   查到用量照常计费，查到 not_started 记零，两样都没有才记 unresolved（累计到 2 笔暂停开新轮），都照样 confirm 释放占位。
//   之后的扫描再带 refresh 查 unresolved 的：有了用量排一笔迟到补账，Core 证明没开轮排一笔零元补账，都走下面的调整，了结后不够暂停的恢复。
// - 迟到补账、人工核销、撤权：先写进 pending_adjustments，再按授权单飞串行：先 advance-grant-revision 让 Core 封掉旧版本许可，
//   拿到新版本后在一个事务里落账、版本单调取大、删掉待办。重启后启动扫描接着做没做完的。
// 同一授权的结算与调整共用一条队，不会交错。
import { estimateTurnMicroUsd } from './prices.mjs';

export const USAGE = { kind: 'coda/usage@1', id: 'local' };
const PAGE = 200;
// 停下时等在途结算落账的上限：宿主给整个收尾 2 秒，后面还要关库、停网关。
export const STOP_WAIT_MS = 1_000;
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

export const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
const hasUsage = usage => usage !== null && typeof usage === 'object' && (Array.isArray(usage.breakdown) ? usage.breakdown.length > 0 : COUNTS.some(field => usage[field] !== undefined));
export const settleKey = (providerId, executionId) => `settle:${providerId}:${executionId}`;

/**
 * `store`：packet-store；`prices`：`{ current() }`（createPriceSource）；`onAdjusted(grantId, kind)`：一笔调整落了账（撤权时借出流程据此清理）；
 * `timers`：`{ setTimeout, clearTimeout }`，退避重扫与停下时等待上限的调度（测试注入）。
 */
export function createPacketSettlement(coda, { store, prices, onAdjusted = () => {}, log = message => console.error(message), timers = globalThis }) {
  const lanes = new Map();
  // `enabled`：Core 支不支持红包结算，读到 coda/usage@1 之前是 null；`started`：start() 调过了。
  let stopped = false, draining = null, again = false, failed = false, lastSeq, watch = null, retry = null, attempt = 0, enabled = null, started = false;
  // `abandoned`：停下时等到上限还没完的不再等，正本随后就关：迟到的回执不落账、不记错，下次启动补。
  let abandoned = false;
  // 因停下而没做的不算出错，不记。
  const note = what => e => { failed = true; if (!abandoned && !(stopped && e?.code === 'interrupted')) log(`${what}：${e?.message ?? e}`); };
  const interrupted = effects => Object.assign(new Error('好友插件已停下，这一笔没有做完'), { code: 'interrupted', effects });
  const live = () => { if (abandoned) throw interrupted('unknown'); };

  // 退避重扫单飞：已排着的不再排；一遍扫干净了 settled() 清掉并把退避归零。
  function retryLater() {
    if (stopped || retry) return;
    const delay = RETRY_DELAYS_MS[Math.min(attempt++, RETRY_DELAYS_MS.length - 1)];
    retry = timers.setTimeout(() => { retry = null; drain(); }, delay);
    retry?.unref?.();
  }
  function settled() {
    if (retry) timers.clearTimeout(retry);
    retry = null;
    attempt = 0;
  }

  // 同一授权一条队：结算与调整依次做。轮到时 `ended()` 为真（缺省是已停下）的不做，以 interrupted 结束。
  function lane(grantId, work, ended = () => stopped) {
    const run = (lanes.get(grantId) ?? Promise.resolve()).then(() => { if (ended()) throw interrupted('none'); return work(); });
    const tail = run.catch(() => {});
    lanes.set(grantId, tail);
    tail.then(() => { if (lanes.get(grantId) === tail) lanes.delete(grantId); });
    return run;
  }

  async function confirm({ providerId, executionId, authorizationId }) {
    const { revision } = await coda.call(USAGE, 'confirm-settlement', { providerId, executionId, authorizationId, changeKey: settleKey(providerId, executionId) });
    live();
    store.confirmCharge({ grantId: authorizationId, providerId, executionId, revision });
  }

  // 价表一天至多拉一次，不等它：这一轮按手头最新的那份冻结。
  async function charge(base, usage) {
    prices.refresh().catch(() => {});
    const quote = priceUsage(usage, await prices.current());
    live();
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
        live();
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
        await lane(item.authorizationId, () => settle(item)).catch(note(`红包授权 ${item.authorizationId} 的一轮没结算成`));
      }
      if (!page?.more || !page.nextCursor) break;
      after = page.nextCursor;
    }
    for (const work of [replayUnconfirmed, recheckUnresolved, resume]) {
      if (stopped) return;
      await work();
    }
  }

  // 读 coda/usage@1 并订阅它：Core 明确不支持（没有记录或没声明 grantSettlement）记下不再订阅；读或订阅失败抛出，由调用方排退避。
  async function subscribe() {
    let usage = null;
    try { usage = await coda.get(USAGE); } catch (e) { if (e?.code !== 'not_found') throw e; }
    enabled = usage?.spec?.capabilities?.grantSettlement === true;
    if (!enabled) return;
    lastSeq = usage.status?.settlementSeq;
    const handle = await coda.watch(USAGE.kind, ({ entry }) => {
      const seq = entry?.status?.settlementSeq;
      if (seq === lastSeq) return;
      lastSeq = seq;
      drain();
    }, { scope: 'local' });
    if (stopped) handle?.dispose?.();
    else watch = handle;
  }

  // 单飞：扫的时候又被叫，扫完再来一遍。还没订阅上的先补订阅，补不上排退避再来；Core 明确不支持就什么也不做。
  function drain() {
    if (stopped || enabled === false) return Promise.resolve();
    if (draining) { again = true; return draining; }
    draining = (async () => {
      if (!watch) {
        try { await subscribe(); } catch (e) {
          log(`红包结算没订阅上 Core 的待结算：${e?.message ?? e}`);
          retryLater();
          return;
        }
        if (!watch) return;
      }
      do {
        again = false;
        failed = false;
        await drainNow().catch(note('红包待结算没扫完'));
      } while (again && !stopped);
      if (stopped) return;
      if (failed || store.unconfirmed().length || store.adjustments().length || store.unresolved().length) retryLater();
      else settled();
    })().finally(() => { draining = null; });
    return draining;
  }

  // 本地落了账、没收到确认回执的轮次（Core 可能已提交、已不在待结算里）：同一 changeKey 重发确认，Core 幂等给回版本，本地单调追平。
  async function replayUnconfirmed() {
    for (const one of store.unconfirmed()) {
      if (stopped) return;
      await lane(one.grantId, () => confirm({ providerId: one.providerId, executionId: one.executionId, authorizationId: one.grantId }))
        .catch(note(`红包授权 ${one.grantId} 的一轮没确认上`));
    }
  }

  // 记成待核算的轮次：后来 Core 那里有了用量，就排一笔迟到补账；Core 证明这一轮没开（not_started），排一笔零元补账。
  // 查 Core 不占授权的队；入队在队里做，正本再核对这一轮还待核算（等回执期间被人工核销结清的就不排）。
  async function recheckUnresolved() {
    for (const one of store.unresolved()) {
      if (stopped) return;
      const read = await coda.query(USAGE, 'execution', { providerId: one.providerId, executionId: one.executionId, refresh: true })
        .catch(note(`红包授权 ${one.grantId} 待核算的一轮没复查上`));
      const fact = read?.fact, target = { providerId: one.providerId, executionId: one.executionId };
      const payload = hasUsage(fact?.usage) ? { ...target, ...priceUsage(fact.usage, await prices.current()), usage: fact.usage }
        : fact?.state === 'not_started' ? { ...target, microUsd: 0, priceSource: 'not_started' } : null;
      if (payload) await lane(one.grantId, () => store.addAdjustment({ grantId: one.grantId, changeKey: `late:${one.providerId}:${one.executionId}`, kind: 'late_charge', payload }));
    }
  }

  // 一条授权的待办依次做：先封旧版本，再落账。没做完的排退避重扫接着做；停下时还有没做的以 interrupted 结束，下次启动接着做。
  function runAdjustments(grantId) {
    return lane(grantId, async () => {
      for (const { changeKey, kind } of store.adjustments(grantId)) {
        if (stopped) throw interrupted('some');
        // 宿主按（调用插件, authorizationId）推进版本，不带 providerId：运行时已卸载或回收的照样能收回。
        const { revision } = await coda.call(USAGE, 'advance-grant-revision', { authorizationId: grantId, changeKey });
        live();
        store.applyAdjustment({ grantId, changeKey, revision });
        onAdjusted(grantId, kind);
      }
    }).catch(e => { retryLater(); throw e; });
  }

  /**
   * 在授权的队里排一笔调整，给是否排上：`kind` 是 late_charge、write_off 或 revoke，`changeKey` 同一授权内唯一；
   * 这一轮已不待核算或已有别的待办就没排上（见 packet-store 的 addAdjustment）。
   * 只写本机正本：停下后、stop() 等到上限前轮到的仍写下，下次启动接着做。
   */
  const enqueue = (grantId, { kind, changeKey, payload }) =>
    lane(grantId, () => store.addAdjustment({ grantId, changeKey, kind, payload }), () => abandoned);

  async function resume() {
    const grants = [...new Set(store.adjustments().map(one => one.grantId))];
    await Promise.all(grants.map(grantId => runAdjustments(grantId).catch(note(`红包授权 ${grantId} 的调整没落账`))));
  }

  return {
    drain,
    settle: item => lane(item.authorizationId, () => settle(item)),
    enqueue,
    /** 排一笔调整，排上了再执行这条授权的待办；给是否排上，没排上不碰别的待办。 */
    async adjust(grantId, adjustment) {
      if (!await enqueue(grantId, adjustment)) return false;
      await runAdjustments(grantId);
      return true;
    },
    runAdjustments,
    resume,
    // Core 没声明 grantSettlement 就没有红包授权可结（发包门禁同样拦着），不扫也不订阅；读或订阅临时失败的由退避补上。
    async start() {
      started = true;
      await drain();
    },
    /** 启动时没订阅上的（还在退避里）此刻就补一次；已订阅、还没启动或 Core 不支持的什么也不做。 */
    recover() {
      if (started && !watch) drain();
    },
    /** 当场停下，不再接新的；给出的 Promise 等在途的几笔（正等 Core 回执的）落账，至多 STOP_WAIT_MS，之后才能关正本。 */
    async stop() {
      stopped = true;
      settled();
      const subscription = watch, running = [...lanes.values()];
      watch = null;
      try { subscription?.dispose?.(); } finally {
        if (running.length) {
          let limit;
          const overdue = new Promise(resolve => { limit = timers.setTimeout(() => { abandoned = true; resolve(); }, STOP_WAIT_MS); });
          await Promise.race([Promise.all(running), overdue]);
          timers.clearTimeout(limit);
        }
      }
    },
  };
}
