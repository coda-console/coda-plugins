// 预置查询与涨幅排行的计算：只吃从引擎导出的原始逐窗样本和完整性标记，不经 PromQL。
// 计数器与直方图桶是窗口区间值，时间戳是窗口终点；一个点 t 管终点落在 (t − 步长, t] 里的窗口。
// 一个窗口完整与否只看 observe_window_complete 标记（producer、node、窗口终点）：标记为 1 才参与，为 0 或没有标记的一律不参与。
import { COMPLETE, ObserveError } from './journal.mjs';

export const REASONS = {
  missing: '缺报：这个点没有收到完整窗口里的样本，不当 0',
  incomplete: '窗口不完整或还没核对完：不参与计算，不当 0',
  bucket_mismatch: '这个点里的直方图桶界不一致，不能合并；请用 producer 参数分开求',
  engine_unreturned: '引擎未返回：可能没有数据，也可能是 NaN 被去掉',
  no_events: '输入窗口都完整，但窗口内一个事件也没有，这个值没有定义',
  no_finite_bucket: '直方图没有有限桶界，求不出分位',
};

const windowKey = (producer, node, ts) => `${producer}\u0000${node}\u0000${ts}`;
const sorted = object => Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

// 导出的 JSON Lines → { samples: [{ name, labels, ts, value }], markers: Map(窗口键 → { producer, node, ts, complete }) }。
// 样本超过 maxSamples 就报 too_large，不截断。
export function readExport(text, maxSamples) {
  const samples = [], markers = new Map();
  let count = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { throw new ObserveError('engine_error', '引擎导出的数据读不懂'); }
    count += row.values.length;
    if (count > maxSamples) throw new ObserveError('too_large', `要读的样本超过 ${maxSamples} 条，请缩小时间窗或加 producer、match 过滤`);
    const { __name__: name, ...labels } = row.metric;
    row.values.forEach((value, i) => {
      const ts = row.timestamps[i];
      if (name !== COMPLETE) return samples.push({ name, labels, ts, value });
      const key = windowKey(labels.producer, labels.node, ts), old = markers.get(key);
      markers.set(key, { producer: labels.producer, node: labels.node, ts, complete: value === 1 || old?.complete === true });
    });
  }
  return { samples, markers };
}

const slotOf = (ts, step) => Math.ceil(ts / step) * step;
const completeAt = (markers, sample) => markers.get(windowKey(sample.labels.producer, sample.labels.node, sample.ts))?.complete === true;

// 每个点上的窗口：完整的、不完整的（标记为 0，或有样本却没有标记），数量都按（producer、node、实际终点）去重。范围外的不管。
function slotsOf(markers, samples, { first, last, step }) {
  const slots = new Map(), unmarked = new Set(), sampled = new Set(samples.map(x => windowKey(x.labels.producer, x.labels.node, x.ts)));
  for (let t = first; t <= last; t += step) slots.set(t, { complete: 0, incomplete: 0, markOnly: [] });
  for (const m of markers.values()) {
    const slot = slots.get(slotOf(m.ts, step));
    if (!slot) continue;
    slot[m.complete ? 'complete' : 'incomplete']++;
    // 只有标记 0、这个指标没有样本的窗口：只能按 producer、node 归组。
    if (!m.complete && !sampled.has(windowKey(m.producer, m.node, m.ts))) slot.markOnly.push(m);
  }
  for (const sample of samples) {
    const key = windowKey(sample.labels.producer, sample.labels.node, sample.ts), slot = slots.get(slotOf(sample.ts, step));
    if (!slot || markers.has(key) || unmarked.has(key)) continue;
    unmarked.add(key);
    slot.incomplete++;
  }
  return slots;
}

// 最后一个完整窗口的终点（没有就是 null）。
export function lastComplete(markers) {
  let last = null;
  for (const m of markers.values()) if (m.complete && (last === null || m.ts > last)) last = m.ts;
  return last;
}

const group = (labels, by) => {
  const picked = Object.fromEntries(by.map(key => [key, labels[key] ?? '']));
  return { key: JSON.stringify(picked), labels: picked };
};

// 逐点出结果：有完整窗口里的样本就是 value（附被剔除的不完整窗口数），否则 gap，写明原因。
function points(slots, groups, valueOf) {
  const series = [...groups.values()].sort((a, b) => (a.key < b.key ? -1 : 1)).map(g => ({
    labels: g.labels,
    points: [...slots].map(([t, info]) => {
      const cell = g.cells.get(t), excluded = info.incomplete ? { excluded: info.incomplete } : {};
      // 这个分组自己的不完整输入：它的样本落在被剔除的窗口里，或有只有标记 0 的窗口能按 producer、node 归给它。
      const own = g.unconfirmed.has(t) || info.markOnly.some(m => Object.entries(g.labels).every(([key, value]) => (key !== 'producer' && key !== 'node') || m[key] === value));
      if (cell) return { t, ...valueOf(cell, g, own), ...excluded };
      return { t, state: 'gap', reason: own ? 'incomplete' : 'missing', ...excluded };
    }),
  }));
  return series;
}
const newGroup = ({ key, labels }) => ({ key, labels, cells: new Map(), unconfirmed: new Set() });
// 分组一出现就核对上限：序列数、序列数 × 点数超了立刻报 too_large，不先构造点数组。
const groupOf = (groups, labels, by, slots, limits) => {
  const g = group(labels, by);
  if (!groups.has(g.key)) {
    groups.set(g.key, newGroup(g));
    if (groups.size > limits.maxSeries) throw new ObserveError('too_large', `分组超过上限 ${limits.maxSeries} 个，请用 match 或更少的 by`);
    if (groups.size * slots.size > limits.maxTotalPoints) throw new ObserveError('too_large', `序列数乘点数超过上限 ${limits.maxTotalPoints}，请加大 stepMs 或收窄`);
  }
  return groups.get(g.key);
};
const excludedIn = slots => [...slots.values()].reduce((n, s) => n + s.incomplete, 0);
// 区间里被剔除的窗口数（不论有没有完整窗口）：查询落空时也要报。
export const excludedCount = (markers, samples, grid) => excludedIn(slotsOf(markers, samples, grid));

// 某计数器按 by 标签分组的窗口计数：每个点是终点落在这一格里的完整窗口的增量之和。
export function countPreset({ samples, markers, first, last, step, by, limits }) {
  const slots = slotsOf(markers, samples, { first, last, step }), groups = new Map();
  for (const sample of samples) {
    const t = slotOf(sample.ts, step);
    if (!slots.has(t)) continue;
    const g = groupOf(groups, sample.labels, by, slots, limits);
    if (!completeAt(markers, sample)) { g.unconfirmed.add(t); continue; }
    g.cells.set(t, { sum: (g.cells.get(t)?.sum ?? 0) + sample.value });
  }
  return { series: points(slots, groups, cell => ({ state: 'value', v: cell.sum })), excludedWindows: excludedIn(slots), warnings: [] };
}

const boundOf = le => (le === '+Inf' ? Infinity : Number(le));

// 与 histogram_quantile 同口径：在累计桶里按桶内线性插值求分位。bounds 升序、末项是 +Inf，cumulative 同序。
export function quantile(q, bounds, cumulative) {
  const total = cumulative.at(-1), rank = q * total;
  let b = cumulative.findIndex(count => count >= rank);
  if (b === bounds.length - 1) return bounds.length > 1 ? bounds[bounds.length - 2] : null;
  if (b === 0 && bounds[0] <= 0) return bounds[0];
  const lower = b === 0 ? 0 : bounds[b - 1], below = b === 0 ? 0 : cumulative[b - 1];
  return lower + (bounds[b] - lower) * ((rank - below) / (cumulative[b] - below));
}

// 某直方图的 P95：每个点把这一格里完整窗口的同组直方图按桶合起来（桶界必须完全一致）再求分位；合出来总数是 0 就是 undefined。
export function p95Preset({ samples, markers, first, last, step, by, limits }) {
  const slots = slotsOf(markers, samples, { first, last, step }), groups = new Map(), warnings = [];
  for (const sample of samples) {
    const t = slotOf(sample.ts, step);
    if (!slots.has(t)) continue;
    const g = groupOf(groups, sample.labels, by, slots, limits);
    if (!completeAt(markers, sample)) { g.unconfirmed.add(t); continue; }
    const { le, ...rest } = sample.labels, histograms = g.cells.get(t) ?? new Map();
    g.cells.set(t, histograms);
    const key = windowKey(rest.producer, rest.node, sample.ts) + JSON.stringify(sorted(rest));
    histograms.set(key, [...histograms.get(key) ?? [], { le, bound: boundOf(le), count: sample.value, producer: rest.producer }]);
  }
  const series = points(slots, groups, (histograms, g, own) => {
    const shapes = [...histograms.values()].map(buckets => buckets.map(b => b.le).sort((a, b) => boundOf(a) - boundOf(b)).join(','));
    if (new Set(shapes).size > 1 || !shapes[0].split(',').includes('+Inf')) {
      const producers = [...new Set([...histograms.values()].flat().map(b => b.producer))].join('、');
      if (warnings.length < 3) warnings.push(`桶界不一致，不能合并（生产方 ${producers}；${[...new Set(shapes)].map(s => `[${s}]`).join(' 与 ')}）：请用 producer 参数分开求`);
      return { state: 'gap', reason: 'bucket_mismatch' };
    }
    const merged = new Map();
    for (const buckets of histograms.values()) for (const b of buckets) merged.set(b.le, (merged.get(b.le) ?? 0) + b.count);
    const ordered = [...merged].sort(([a], [b]) => boundOf(a) - boundOf(b));
    const cumulative = ordered.map(([, count]) => count), total = cumulative.at(-1);
    // 零事件只在这个分组自己的输入窗口都完整时才成立：它在这一格里有被剔除的窗口（含只有标记 0 的），那里面有没有事件不知道，不能说「没有事件」。
    if (total === 0) return own ? { state: 'gap', reason: 'incomplete' } : { state: 'undefined', reason: 'no_events' };
    const v = quantile(0.95, ordered.map(([le]) => boundOf(le)), cumulative);
    return v === null ? { state: 'undefined', reason: 'no_finite_bucket' } : { state: 'value', v: Number(v.toPrecision(12)) };
  });
  return { series, excludedWindows: excludedIn(slots), warnings };
}

// 涨幅排行：当前窗口 (end − W, end] 与基线窗口 (end − 2W, end − W] 里完整窗口的计数器增量（直方图取事件总数）按序列求和比较。
//   涨幅 ratio = (当前 − 基线) / 基线，只列当前 > 基线的序列。
//   基线里有这条序列但合计为 0：不算涨幅，另列 zeroBaseline，按绝对增量（= 当前）从大到小。
//   基线里没有这条序列（没有完整窗口给它样本）：另列 appeared（新出现），按当前值从大到小。
//   不完整的窗口（标记为 0 或没有标记）不进任何一边。序列 = 生产方 + 指标名 + 标签（不含 node，各节点相加）。
export function growth({ samples, markers, end, windowMs, limit }) {
  const mid = end - windowMs, start = end - 2 * windowMs, series = new Map();
  const side = { current: { complete: 0, excluded: 0 }, baseline: { complete: 0, excluded: 0 } };
  for (const m of markers.values()) {
    if (m.ts <= start || m.ts > end) continue;
    side[m.ts > mid ? 'current' : 'baseline'][m.complete ? 'complete' : 'excluded']++;
  }
  const unmarked = new Set();
  for (const sample of samples) {
    if (sample.ts <= start || sample.ts > end) continue;
    const histogram = sample.name.endsWith('_bucket');
    if (histogram && sample.labels.le !== '+Inf') continue;
    const window = windowKey(sample.labels.producer, sample.labels.node, sample.ts);
    // 有样本却没有标记的窗口也算被剔除（按窗口去重）。
    if (!markers.has(window) && !unmarked.has(window)) { unmarked.add(window); side[sample.ts > mid ? 'current' : 'baseline'].excluded++; }
    if (!completeAt(markers, sample)) continue;
    const { producer, node, le, ...labels } = sample.labels, metric = histogram ? sample.name.slice(0, -7) : sample.name;
    const key = JSON.stringify([producer, metric, sorted(labels)]);
    const s = series.get(key) ?? { producer, metric, labels: sorted(labels), kind: histogram ? 'histogram' : 'counter', current: null, baseline: null };
    const part = sample.ts > mid ? 'current' : 'baseline';
    s[part] = (s[part] ?? 0) + sample.value;
    series.set(key, s);
  }
  const items = { growth: [], zeroBaseline: [], appeared: [] };
  for (const s of series.values()) {
    if (!(s.current > 0)) continue;
    if (s.baseline === null) items.appeared.push({ ...s, delta: s.current });
    else if (s.baseline === 0) items.zeroBaseline.push({ ...s, delta: s.current });
    else if (s.current > s.baseline) items.growth.push({ ...s, delta: s.current - s.baseline, ratio: (s.current - s.baseline) / s.baseline });
  }
  const name = s => JSON.stringify([s.producer, s.metric, s.labels]);
  const by = (a, b, ...fields) => { for (const f of fields) if (a[f] !== b[f]) return b[f] - a[f]; return name(a) < name(b) ? -1 : 1; };
  items.growth.sort((a, b) => by(a, b, 'ratio', 'delta'));
  items.zeroBaseline.sort((a, b) => by(a, b, 'delta'));
  items.appeared.sort((a, b) => by(a, b, 'delta'));
  const totals = Object.fromEntries(Object.entries(items).map(([key, list]) => [key, list.length]));
  const warnings = [];
  if (!side.current.complete) warnings.push('当前窗口里没有完整窗口，没有可比的数据');
  else if (!side.baseline.complete) warnings.push('基线窗口里没有完整窗口：所有序列都按「新出现」列出');
  return { ...Object.fromEntries(Object.entries(items).map(([key, list]) => [key, list.slice(0, limit)])), totals, windows: side, warnings };
}
