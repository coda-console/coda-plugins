// 发红包弹层的纯逻辑：可分享剩余美元推算（比例公式的前提、回退链）、1-2-5 滑杆上限、整美分每份对齐。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_BUDGET_MICRO_USD, alignPacketBudget, budgetCeilingUsd, estimateShareableBudget, sliderCeilingUsd } from '../../../plugins/friends/lib/packet-budget.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR, WEEK = 7 * DAY, USD = 1_000_000;
const NOW = Date.UTC(2026, 11, 9, 12);
const iso = ms => new Date(ms).toISOString();
// 每周窗口三天后重置（开始于四天前），剩 60%；5 小时窗口剩 10%。
const weekly = (over = {}) => ({ id: 'seven_day', remainingFraction: 0.6, resetsAt: iso(NOW + 3 * DAY), ...over });
const fiveHour = (over = {}) => ({ id: 'five_hour', remainingFraction: 0.1, resetsAt: iso(NOW + 2 * HOUR), ...over });
const ready = (over = {}) => ({ now: NOW, usageAccess: 'granted', quota: { windows: [fiveHour(), weekly()] },
  spend: [{ at: NOW - DAY, microUsd: 30 * USD, key: 'b1' }, { at: NOW - 2 * DAY, microUsd: 10 * USD, key: 'e1' }], ...over });

test('the proportional estimate needs every premise and uses the longest window with a clear period', () => {
  const result = estimateShareableBudget(ready());
  // 每周窗口已用 40%、支出 $40 → 剩余约 $40 × 0.6 / 0.4 = $60。
  assert.equal(result.basis, 'proportional');
  assert.equal(result.reason, null);
  assert.equal(result.estimatedRemainingMicroUsd, 60 * USD);
  assert.match(result.hint, /仅供参考/);
  // 同一事实（key）在本机 buckets 与出借 executions 里各出现一次，只算一次。
  const doubled = ready({ spend: [...ready().spend, { at: NOW - 2 * DAY, microUsd: 10 * USD, key: 'e1' }] });
  assert.equal(estimateShareableBudget(doubled).estimatedRemainingMicroUsd, 60 * USD);
  // 窗口开始之前的支出不算。
  const older = ready({ spend: [...ready().spend, { at: NOW - 5 * DAY, microUsd: 500 * USD }] });
  assert.equal(estimateShareableBudget(older).estimatedRemainingMicroUsd, 60 * USD);
  // 显式的 windowDurationMs 与 ID 一样算结构化周期。
  const explicit = ready({ quota: { windows: [{ id: 'x', windowDurationMs: WEEK, remainingFraction: 0.6, resetsAt: iso(NOW + 3 * DAY) }] } });
  assert.equal(estimateShareableBudget(explicit).basis, 'proportional');
});

test('a denied usage read is not zero spending: it goes straight to the default with the permission hint, unlike a granted read with no history', () => {
  const denied = estimateShareableBudget(ready({ usageAccess: 'denied', spend: [] }));
  assert.deepEqual([denied.basis, denied.reason, denied.estimatedRemainingMicroUsd], ['default', 'usage_read_denied', DEFAULT_BUDGET_MICRO_USD]);
  assert.match(denied.hint, /未开启本机用量统计读取，使用默认上限，可手输/);
  assert.match(denied.hint, /仅供参考/);
  // 未获准时即便调用方塞了支出也不拿来推算。
  assert.equal(estimateShareableBudget(ready({ usageAccess: 'denied' })).basis, 'default');
  const empty = estimateShareableBudget(ready({ spend: [] }));
  assert.deepEqual([empty.basis, empty.reason, empty.estimatedRemainingMicroUsd], ['default', 'no_history', DEFAULT_BUDGET_MICRO_USD]);
  assert.doesNotMatch(empty.hint, /未开启/);
});

test('no period is guessed: a window without resetsAt, or with only a free-text label, falls back to the history median', () => {
  const spend = [{ at: NOW - DAY, microUsd: 40 * USD }, { at: NOW - WEEK - DAY, microUsd: 100 * USD }, { at: NOW - 2 * WEEK - DAY, microUsd: 70 * USD }];
  for (const [windows, reason] of [
    [[weekly({ resetsAt: undefined })], 'no_reset'],
    [[{ label: '每周', remainingFraction: 0.6, resetsAt: iso(NOW + 3 * DAY) }], 'unknown_period'],
    [[{ id: 'seven_day_opus', label: 'Opus · 7 天', remainingFraction: 0.6, resetsAt: iso(NOW + 3 * DAY) }], 'unknown_period'],
    [[weekly({ resetsAt: iso(NOW - HOUR) })], 'no_reset'],
    [[], 'no_window'],
  ]) {
    const result = estimateShareableBudget(ready({ quota: { windows }, spend }));
    // 三周各 $40、$100、$70 → 中位数 $70。
    assert.deepEqual([result.basis, result.reason, result.estimatedRemainingMicroUsd], ['history_median', reason, 70 * USD], reason);
    assert.match(result.hint, /近 3 周.*仅供参考/);
  }
});

test('an ambiguous attribution, less than 5% used or nothing spent in the window falls back as well', () => {
  const spend = [{ at: NOW - DAY, microUsd: 40 * USD }, { at: NOW - WEEK - DAY, microUsd: 80 * USD }];
  const ambiguous = estimateShareableBudget(ready({ quota: { ambiguous: true, windows: [weekly()] }, spend }));
  assert.deepEqual([ambiguous.basis, ambiguous.reason, ambiguous.estimatedRemainingMicroUsd], ['history_median', 'ambiguous', 60 * USD]);
  const low = estimateShareableBudget(ready({ quota: { windows: [weekly({ remainingFraction: 0.96 })] }, spend }));
  assert.deepEqual([low.basis, low.reason], ['history_median', 'low_usage']);
  assert.equal(estimateShareableBudget(ready({ quota: { windows: [weekly({ remainingFraction: 0.95 })] }, spend })).basis, 'proportional', '正好 5% 可用');
  const idle = estimateShareableBudget(ready({ spend: [{ at: NOW - 2 * WEEK, microUsd: 90 * USD }] }));
  assert.deepEqual([idle.basis, idle.reason, idle.estimatedRemainingMicroUsd], ['history_median', 'no_spend', 90 * USD]);
});

test('an upstream packet with nothing pending is read directly; a pending packet or an ordinary upstream does not use the local ratio', () => {
  const direct = estimateShareableBudget(ready({ upstream: { kind: 'packet', remainingMicroUsd: 12_340_000, pendingTurns: 0 } }));
  assert.deepEqual([direct.basis, direct.reason, direct.estimatedRemainingMicroUsd], ['upstream_packet', null, 12_340_000]);
  assert.match(direct.hint, /\$12\.34.*仅供参考/);
  const pending = estimateShareableBudget(ready({ upstream: { kind: 'packet', remainingMicroUsd: 12_340_000, pendingTurns: 2 } }));
  assert.deepEqual([pending.basis, pending.reason], ['history_median', 'upstream_pending']);
  const ordinary = estimateShareableBudget(ready({ upstream: { kind: 'ordinary' }, spend: [] }));
  assert.deepEqual([ordinary.basis, ordinary.reason, ordinary.estimatedRemainingMicroUsd], ['default', 'no_history', DEFAULT_BUDGET_MICRO_USD]);
  assert.equal(estimateShareableBudget(ready({ upstream: { kind: 'ordinary' } })).basis, 'history_median');
});

test('the slider ceiling adds 15% and rounds up to the 1-2-5 steps', () => {
  for (const [estimate, ceiling] of [[80, 100], [300, 500], [800, 1000], [0, 10], [8, 10], [9, 20], [170, 200], [200, 300], [260, 300], [440, 1000], [1000, 2000],
    [1800, 5000], [4400, 10000], [9000, 20000], [40000, 50000], [50000, 100000]]) {
    assert.equal(sliderCeilingUsd(estimate), ceiling, String(estimate));
  }
  for (const bad of [-1, NaN, Infinity]) assert.throws(() => sliderCeilingUsd(bad), RangeError);
});

test('each share is aligned to whole cents and the actual total follows', () => {
  assert.deepEqual(alignPacketBudget({ totalMicroUsd: USD, shares: 3 }), { perShareMicroUsd: 330_000, shares: 3, actualTotalMicroUsd: 990_000, adjusted: true });
  assert.deepEqual(alignPacketBudget({ totalMicroUsd: 2 * USD, shares: 3 }), { perShareMicroUsd: 670_000, shares: 3, actualTotalMicroUsd: 2_010_000, adjusted: true });
  assert.deepEqual(alignPacketBudget({ totalMicroUsd: 10 * USD, shares: 4 }), { perShareMicroUsd: 2_500_000, shares: 4, actualTotalMicroUsd: 10 * USD, adjusted: false });
  assert.deepEqual(alignPacketBudget({ totalMicroUsd: 10_000, shares: 5 }), { perShareMicroUsd: 10_000, shares: 5, actualTotalMicroUsd: 50_000, adjusted: true }, '至少 $0.01 一份');
  for (const bad of [{ totalMicroUsd: USD, shares: 0 }, { totalMicroUsd: USD, shares: 1.5 }, { totalMicroUsd: 0, shares: 1 }, { totalMicroUsd: -1, shares: 1 },
    { totalMicroUsd: Number.MAX_SAFE_INTEGER, shares: 2 ** 40 }]) {
    assert.throws(() => alignPacketBudget(bad), RangeError, JSON.stringify(bad));
  }
});

test('the slider ceiling of a default fallback is the default $200 itself; only real estimates get the 15% margin and the step', () => {
  for (const input of [{ usageAccess: 'denied' }, { usageAccess: 'granted', spend: [] }, { usageAccess: 'granted', spendComplete: false }, { usageAccess: 'granted', upstream: { kind: 'ordinary' } }]) {
    const result = estimateShareableBudget({ now: 0, ...input });
    assert.equal(result.basis, 'default', JSON.stringify(input));
    assert.equal(budgetCeilingUsd(result), 200, JSON.stringify(input));
    assert.equal(sliderCeilingUsd(DEFAULT_BUDGET_MICRO_USD / 1_000_000), 300, '同样的 $200 当推算值是会进到 $300 的');
  }
  assert.equal(budgetCeilingUsd(estimateShareableBudget({ now: 0, upstream: { kind: 'packet', remainingMicroUsd: 12_340_000 } })), 20);
  assert.equal(budgetCeilingUsd({ basis: 'history_median', estimatedRemainingMicroUsd: 200_000_000 }), 300);
});
