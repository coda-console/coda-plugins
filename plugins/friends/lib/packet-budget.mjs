// 发红包弹层的纯逻辑：本机可分享的套餐剩余美元推算、滑杆上限（1-2-5 档位）与整美分每份金额对齐。不碰界面、不读宿主，数据由调用方读好传入。
// 金额的唯一整数单位是微美元（1 USD = 1_000_000）。

export const MICRO_USD = 1_000_000;
export const CENT_MICRO_USD = 10_000;
export const DEFAULT_BUDGET_MICRO_USD = 200 * MICRO_USD;
export const MIN_USED_FRACTION = 0.05;
const HOUR = 60 * 60 * 1000, DAY = 24 * HOUR, WEEK = 7 * DAY;
const HISTORY_WEEKS = 4;
// 结构化的窗口 ID → 周期；只认 Agent 上报的稳定 ID（Claude 的 five_hour、seven_day 等），不从展示文案猜。
// 按模型分的窗口（seven_day_opus 之类）只管一部分用量，不在这里：本机用量对不上它的归属。
const WINDOW_DURATIONS = { five_hour: 5 * HOUR, '5h': 5 * HOUR, seven_day: WEEK, weekly: WEEK };
const NOTE = '仅供参考';

const usd = microUsd => `$${(microUsd / MICRO_USD).toFixed(2)}`;
const durationOf = window => (Number.isSafeInteger(window?.windowDurationMs) && window.windowDurationMs > 0 ? window.windowDurationMs
  : Object.hasOwn(WINDOW_DURATIONS, window?.id) ? WINDOW_DURATIONS[window.id] : null);

// 一段时间里的支出（微美元）：本机 buckets 与出借 executions 的估算按事实 `key` 去重，同一事实只算一次。
function spentBetween(spend, from, to) {
  const seen = new Set();
  let total = 0;
  for (const entry of spend ?? []) {
    if (!(entry?.at >= from && entry.at < to) || !(entry.microUsd > 0)) continue;
    if (entry.key !== undefined) {
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
    }
    total += entry.microUsd;
  }
  return total;
}

// 比例公式的前提逐项核对：满足时给 { window, duration, used, spent }，不满足给 { reason }。
function proportional({ now, usageAccess, quota, spend }) {
  if (usageAccess !== 'granted') return { reason: 'usage_read_denied' };
  if (quota?.ambiguous) return { reason: 'ambiguous' };
  const candidates = (quota?.windows ?? []).map(window => ({ window, duration: durationOf(window), resetsAt: Date.parse(window?.resetsAt) }));
  if (!candidates.length) return { reason: 'no_window' };
  const timed = candidates.filter(one => one.duration !== null);
  if (!timed.length) return { reason: 'unknown_period' };
  const live = timed.filter(one => Number.isFinite(one.resetsAt) && one.resetsAt > now && one.resetsAt - one.duration <= now
    && typeof one.window.remainingFraction === 'number' && one.window.remainingFraction >= 0 && one.window.remainingFraction <= 1);
  if (!live.length) return { reason: 'no_reset' };
  const best = live.reduce((a, b) => (b.duration > a.duration ? b : a));
  const used = 1 - best.window.remainingFraction;
  if (used < MIN_USED_FRACTION) return { reason: 'low_usage' };
  const spent = spentBetween(spend, best.resetsAt - best.duration, now + 1);
  if (!(spent > 0)) return { reason: 'no_spend' };
  return { window: best.window, duration: best.duration, used, spent };
}

// 近 1–4 周本机每周支出（只算有正支出的周）的中位数；没有是 0。
function historyMedian(spend, now) {
  const weeks = [];
  for (let at = 0; at < HISTORY_WEEKS; at++) {
    const total = spentBetween(spend, now - (at + 1) * WEEK, now - at * WEEK + (at ? 0 : 1));
    if (total > 0) weeks.push(total);
  }
  if (!weeks.length) return { weeks: 0, microUsd: 0 };
  weeks.sort((a, b) => a - b);
  const middle = weeks.length >> 1;
  return { weeks: weeks.length, microUsd: Math.floor(weeks.length % 2 ? weeks[middle] : (weeks[middle - 1] + weeks[middle]) / 2) };
}

/**
 * 可分享的剩余美元推算。入参：
 * - `now`：毫秒时刻；
 * - `upstream`：转借时上游授权，`{ kind: 'packet', remainingMicroUsd, pendingTurns }` 或 `{ kind: 'ordinary' }`；本机原生 Agent 不给；
 * - `usageAccess`：本机 `coda/usage@1` 的 `read`（buckets）是否获准，`'granted'` 或别的（未获准）；
 * - `quota`：本机这个 Agent 的套餐窗口 `{ ambiguous, windows: [{ id, windowDurationMs?, remainingFraction, resetsAt }] }`，`ambiguous` 是窗口归属
 *   （Agent / 模型 / 多账号）有歧义；
 * - `spend`：本机 buckets 与出借 executions 折成的支出 `[{ at, microUsd, key? }]`，同一事实的 `key` 相同（只算一次）；
 * - `spendComplete`：`spend` 是否读全了；为 false（用量桶持续截断、执行记录翻到上限还没读完）时既不套比例公式也不算中位数（转借按本机历史回退时同样），
 *   回退到默认上限（reason 为 usage_incomplete）；上游红包直读剩余的不看它。
 * - `spendMixed`：本机用量桶里可能混着本机会话借用好友同种 Agent 的支出（剥不开）；为 true 时同样既不套比例公式也不算中位数，
 *   回退到默认上限（reason 为 borrowed_mixed）。
 * 返回 `{ basis, reason, estimatedRemainingMicroUsd, hint }`：`basis` 是 upstream_packet、proportional、history_median 或 default；
 * `reason`：用了比例公式或上游红包是 null；回退到历史中位数时是比例公式没用上的原因；回退到默认上限时，未获准读取是 usage_read_denied，
 * 获准了但支出没读全是 usage_incomplete，混着借用好友的支出是 borrowed_mixed，读全了但没有正的历史支出是 no_history。
 */
export function estimateShareableBudget({ now = Date.now(), upstream, usageAccess, quota, spend, spendComplete = true, spendMixed = false } = {}) {
  if (upstream?.kind === 'packet' && !(upstream.pendingTurns > 0) && Number.isSafeInteger(upstream.remainingMicroUsd) && upstream.remainingMicroUsd >= 0) {
    return { basis: 'upstream_packet', reason: null, estimatedRemainingMicroUsd: upstream.remainingMicroUsd,
      hint: `上游红包剩余 ${usd(upstream.remainingMicroUsd)}（${NOTE}）` };
  }
  const check = upstream?.kind === 'packet' ? { reason: 'upstream_pending' } : upstream?.kind === 'ordinary' ? { reason: 'upstream_ordinary' }
    : spendComplete === false && usageAccess === 'granted' ? { reason: 'usage_incomplete' }
      : spendMixed && usageAccess === 'granted' ? { reason: 'borrowed_mixed' } : proportional({ now, usageAccess, quota, spend });
  if (!check.reason) {
    const estimated = Math.floor(Number((check.spent * check.window.remainingFraction / check.used).toPrecision(12)));
    return { basis: 'proportional', reason: null, estimatedRemainingMicroUsd: estimated,
      hint: `按本机当前套餐窗口已用 ${Math.round(check.used * 100)}%、支出 ${usd(check.spent)} 推算剩余约 ${usd(estimated)}（${NOTE}）` };
  }
  if (usageAccess !== 'granted') {
    return { basis: 'default', reason: check.reason, estimatedRemainingMicroUsd: DEFAULT_BUDGET_MICRO_USD,
      hint: `未开启本机用量统计读取，使用默认上限，可手输（${NOTE}）` };
  }
  if (spendComplete === false) {
    return { basis: 'default', reason: 'usage_incomplete', estimatedRemainingMicroUsd: DEFAULT_BUDGET_MICRO_USD,
      hint: `本机历史记录未读全，不按套餐比例或历史推算，使用默认上限 ${usd(DEFAULT_BUDGET_MICRO_USD)}，可手输（${NOTE}）` };
  }
  if (check.reason === 'borrowed_mixed') {
    return { basis: 'default', reason: 'borrowed_mixed', estimatedRemainingMicroUsd: DEFAULT_BUDGET_MICRO_USD,
      hint: `近 4 周这台电脑有借用好友同种 Agent 的会话，本机用量里混着好友承担的支出，不按套餐比例或历史推算，使用默认上限 ${usd(DEFAULT_BUDGET_MICRO_USD)}，可手输（${NOTE}）` };
  }
  const history = historyMedian(spend, now);
  if (history.microUsd > 0) {
    return { basis: 'history_median', reason: check.reason, estimatedRemainingMicroUsd: history.microUsd,
      hint: `按近 ${history.weeks} 周本机周消耗中位数估算约 ${usd(history.microUsd)}（${NOTE}）` };
  }
  return { basis: 'default', reason: 'no_history', estimatedRemainingMicroUsd: DEFAULT_BUDGET_MICRO_USD,
    hint: `本机暂无可用的历史用量，使用默认上限 ${usd(DEFAULT_BUDGET_MICRO_USD)}，可手输（${NOTE}）` };
}

const STEPS = [10, 20, 50, 100, 200, 300, 500];

/** 滑杆上限（美元）：推算值乘 1.15 的裕量后，向上取到 10、20、50、100、200、300、500、1000、2000、5000、10000……这一列档位。 */
export function sliderCeilingUsd(estimatedUsd) {
  if (!Number.isFinite(estimatedUsd) || estimatedUsd < 0) throw new RangeError('推算值须是非负有限数');
  const target = estimatedUsd * 1.15;
  for (const step of STEPS) if (step >= target) return step;
  for (let scale = 1000; ; scale *= 10) for (const step of [1, 2, 5]) if (step * scale >= target) return step * scale;
}

/** 推算结果的滑杆上限（美元）：有效推算值（上游红包、比例公式、历史中位数）按 sliderCeilingUsd 加裕量进档；回退到默认上限的就是默认上限本身（$200），与提示一致。 */
export function budgetCeilingUsd(result) {
  return result.basis === 'default' ? DEFAULT_BUDGET_MICRO_USD / MICRO_USD : sliderCeilingUsd(result.estimatedRemainingMicroUsd / MICRO_USD);
}

/**
 * 每份金额按整美分对齐：取最接近 `totalMicroUsd / shares` 的整美分（至少 $0.01）。
 * 返回 `{ perShareMicroUsd, shares, actualTotalMicroUsd, adjusted }`；`$1.00 / 3` 是每份 330_000、合计 990_000。
 */
export function alignPacketBudget({ totalMicroUsd, shares } = {}) {
  if (!Number.isSafeInteger(shares) || shares < 1) throw new RangeError('份数须是正整数');
  if (!Number.isFinite(totalMicroUsd) || totalMicroUsd <= 0) throw new RangeError('总额须是正数');
  const perShareMicroUsd = Math.max(1, Math.round(totalMicroUsd / shares / CENT_MICRO_USD)) * CENT_MICRO_USD;
  const actualTotalMicroUsd = perShareMicroUsd * shares;
  if (!Number.isSafeInteger(actualTotalMicroUsd)) throw new RangeError('总额超出可表示的范围');
  return { perShareMicroUsd, shares, actualTotalMicroUsd, adjusted: actualTotalMicroUsd !== totalMicroUsd };
}
