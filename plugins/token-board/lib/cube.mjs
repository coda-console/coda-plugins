// 查询只依赖桶起点、事实行、成员与设备字典和价格表，不读取目录或协议记录。
import { costOf } from './prices.mjs';
import { unreported } from './usage.mjs';

export const TOKEN_PARTS = ['input', 'output', 'cacheRead', 'cacheWrite'];
export const DRILL_ORDER = ['person', 'model', 'agent', 'machine', 'tokenPart'];
export const DIMENSIONS = {
  person: { label: '成员', drillable: true },
  model: { label: '模型', drillable: true },
  agent: { label: '应用', drillable: true },
  machine: { label: '设备', drillable: true },
  tokenPart: { label: '构成', drillable: false },
};
const parts = { input: '输入', output: '输出', cacheRead: '缓存读', cacheWrite: '缓存写' };
const keyOf = (f, dim) => dim === 'machine' ? f.machine ?? '__mirrored__' : f[dim];
export function dimensionLabel(cube, dim, key) {
  if (dim === 'person') return cube.members.get(key).label;
  if (dim === 'machine') return key === '__mirrored__' ? '其他设备' : cube.machines.get(key);
  if (dim === 'agent') return key || '普通会话';
  if (dim === 'tokenPart') return parts[key];
  return key === 'unknown' ? '未知型号' : key;
}

const empty = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, reportedTurns: 0, totalTokens: 0, cost: 0, unpricedTokens: 0 });
const partOf = (f, part) => ({ ...f, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, reportedTurns: 0, [part]: f[part] });
export function sliceFacts(cube, filters) {
  let facts = cube.facts;
  for (const { dim, value } of filters) {
    if (dim === 'tokenPart') facts = facts.filter(f => f[value] > 0).map(f => partOf(f, value));
    else facts = facts.filter(f => keyOf(f, dim) === value && (dim !== 'machine' || cube.members.get(f.person).self));
  }
  return facts;
}

function available(cube, facts, filters) {
  const dims = { person: true, model: true, agent: true, machine: facts.some(f => f.machine != null) && facts.every(f => cube.members.get(f.person).self), tokenPart: true };
  for (const { dim } of filters) dims[dim] = false;
  return dims;
}

// 点了 `filters` 最后那一项之后的下一层：跳过只有一个值的维度；点的是人，就总是先到 TA 的型号，哪怕只有一个。
function nextDim(cube, facts, filters) {
  const dims = available(cube, facts, filters);
  if (filters.at(-1).dim === 'person' && dims.model) return 'model';
  return DRILL_ORDER.find(dim => dims[dim] && facts.some(f => keyOf(f, dim) !== keyOf(facts[0], dim))) ?? 'tokenPart';
}

export function nextGroupBy(cube, filters, dim, value) {
  const child = [...filters, { dim, value }];
  return nextDim(cube, sliceFacts(cube, child), child);
}

export function removeFilter(cube, filters, dim, currentGroupBy) {
  const rest = filters.filter(f => f.dim !== dim);
  const dims = available(cube, sliceFacts(cube, rest), rest);
  let groupBy = currentGroupBy;
  if (!rest.length) groupBy = 'person';
  else if (!dims[groupBy] || groupBy === 'tokenPart') groupBy = dims[dim] ? dim : DRILL_ORDER.find(d => dims[d]);
  return { filters: rest, groupBy };
}

// 接着实时的机器里，满足这些条件的会话按型号各有几个在跑：`Map<型号名, 个数>`；没有一台接着实时，或条件里有会话分不开的维度（应用、构成），就是 null。
const SESSION_DIMS = ['person', 'model', 'machine'];
function runningIn(cube, filters) {
  if (!filters.every(({ dim }) => SESSION_DIMS.includes(dim))) return null;
  const fits = one => filters.every(({ dim, value }) => dim === 'model' || keyOf(one, dim) === value), live = cube.running.filter(fits), counts = new Map();
  for (const { models } of live) for (const [model, n] of Object.entries(models)) if (filters.every(({ dim, value }) => dim !== 'model' || value === model)) counts.set(model, (counts.get(model) ?? 0) + n);
  return live.length ? counts : null;
}

const valueOf = (row, metric) => metric === 'tokens' ? row.totalTokens : row[metric];
const compare = (a, b) => b.val - a.val || b.totalTokens - a.totalTokens || b.turns - a.turns || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
// 各桶的结束时刻；最后一个桶止于窗口的末端或此刻（`cube.end`）。
const endsOf = ({ starts, end }) => starts.map((_, i) => starts[i + 1] ?? end);
// 这些用量所属的人（本机的用量看设备）里最近一次更新记录的时刻。
const freshest = (cube, facts) => facts.reduce((at, f) => Math.max(at, (f.machine == null ? cube.members.get(f.person).updatedAt : cube.updatedAt.get(f.machine)) ?? 0), 0) || null;
// 一条线画到哪儿：数据最后更新的时刻，不晚于窗口末端。更新时刻早于窗口的，窗口里没有用量就没有线，有用量（时刻不可信）就画到最后有用量的桶末。
function untilOf(ends, from, { inc, updatedAt }) {
  if (updatedAt === null || updatedAt > from) return Math.min(ends.at(-1), updatedAt ?? Infinity);
  return ends[inc.findLastIndex(v => v > 0)] ?? null;
}
// 累计曲线的点 `[时刻, 值]`：窗口起点的 0，各桶结束时刻的累计值，最后一点在 `until`、等于这一行的总数。
// 有会话在跑、最后这个不满的桶里还没有用量（刚跨过半小时）：不画它起点上的那一点，免得末段是平的。
export function curvePoints({ starts, ends }, { until, inc, cum, val, running }) {
  if (until === null) return [];
  const bare = running > 0 && starts.length > 1 && until > starts.at(-1) && !inc.at(-1) ? starts.at(-1) : null;
  return [[starts[0], 0], ...ends.map((at, i) => [at, cum[i]]).filter(([at]) => at < until && at !== bare), [until, val]];
}
const cumulative = inc => { let sum = 0; return inc.map(v => sum += v); };

// 与榜单一致，先按完整型号汇总再计价，按型号排名顺序相加，避免逐槽舍入差。
export function totals(cube, facts) {
  const sum = empty(), models = new Map();
  for (const f of facts) {
    if (!models.has(f.model)) models.set(f.model, { key: f.model, val: 0, ...empty() });
    const m = models.get(f.model);
    for (const part of TOKEN_PARTS) { m[part] += f[part]; m.totalTokens += f[part]; }
    m.turns += f.turns;
    m.reportedTurns += f.reportedTurns;
  }
  const unpricedModels = [];
  for (const m of [...models.values()].sort(compare)) {
    if (Object.hasOwn(cube.prices, m.key)) m.cost = costOf(m, cube.prices[m.key]);
    else if (m.totalTokens) { m.unpricedTokens = m.totalTokens; unpricedModels.push(m.key); }
    for (const field of Object.keys(sum)) sum[field] += m[field];
  }
  return { ...sum, unpricedModels };
}

// 没报用量的回合在哪些应用里：`[[名字, 回合数]]`，多的在前。
function unreportedApps(cube, facts) {
  const counts = new Map();
  for (const f of facts) if (unreported(f)) counts.set(f.agent, (counts.get(f.agent) ?? 0) + unreported(f));
  return [...counts].map(([key, n]) => [dimensionLabel(cube, 'agent', key), n]).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

function measure(cube, f, metric) {
  if (metric === 'tokens') return f.input + f.output + f.cacheRead + f.cacheWrite;
  if (metric === 'turns') return f.turns;
  return Object.hasOwn(cube.prices, f.model) ? costOf(f, cube.prices[f.model]) : 0;
}

export function queryCube(cube, { filters = [], groupBy = 'person', metric = 'tokens', topN = 5, pinned = [] } = {}) {
  const { starts } = cube, ends = endsOf(cube), facts = sliceFacts(cube, filters);
  const availableDims = available(cube, facts, filters);
  const effGroupBy = availableDims[groupBy] ? groupBy : DRILL_ORDER.find(dim => availableDims[dim]) ?? 'tokenPart';
  const canDrill = DIMENSIONS[effGroupBy].drillable, metricUnsupported = !canDrill && metric === 'turns';
  const groups = canDrill ? Map.groupBy(facts, f => keyOf(f, effGroupBy))
    : new Map(TOKEN_PARTS.map(part => [part, facts.filter(f => f[part]).map(f => partOf(f, part))]));
  // 顶层保留已分享但窗口内为零的成员，空行不参与设备可见性判定。
  if (!filters.length && effGroupBy === 'person') for (const key of cube.members.keys()) if (!groups.has(key)) groups.set(key, []);
  // 有会话在跑、窗口里还没有用量的型号也列一栏，没有下一层可点。
  const idle = new Set(effGroupBy === 'model' ? [...runningIn(cube, filters)?.keys() ?? []].filter(name => !groups.has(name)) : []);
  for (const name of idle) groups.set(name, []);
  const rows = [];
  for (const [key, group] of groups) {
    const member = effGroupBy === 'person' && cube.members.get(key);
    const total = totals(cube, group), inc = starts.map(() => 0);
    const next = canDrill && !idle.has(key) ? nextDim(cube, group, [...filters, { dim: effGroupBy }]) : null;
    const sub = new Map();
    for (const f of group) {
      const v = measure(cube, f, metric);
      inc[f.bucket] += v;
      if (next && next !== 'tokenPart') {
        const k = keyOf(f, next);
        sub.set(k, (sub.get(k) ?? 0) + v);
      }
    }
    const first = [...sub].sort((a, b) => b[1] - a[1])[0];
    const updatedAt = !filters.length && member ? member.updatedAt ?? null : freshest(cube, group);
    const running = runningIn(cube, [...filters, { dim: effGroupBy, value: key }]);
    rows.push({ key, label: dimensionLabel(cube, effGroupBy, key), author: member?.author ?? null, self: member?.self ?? false,
      updatedAt, until: idle.has(key) ? null : untilOf(ends, starts[0], { inc, updatedAt }), running: running && [...running.values()].reduce((sum, n) => sum + n, 0), ...total, val: valueOf(total, metric), inc, cum: cumulative(inc), nextDim: next,
      topSub: first ? { key: first[0], label: dimensionLabel(cube, next, first[0]), val: first[1] } : null });
  }
  if (canDrill) rows.sort(compare);
  const series = [], tail = [];
  rows.forEach((row, i) => (!canDrill || i < topN || pinned.includes(row.key) ? series : tail).push(row));
  if (tail.length) {
    const inc = starts.map((_, i) => tail.reduce((sum, row) => sum + row.inc[i], 0)), cum = cumulative(inc);
    const untils = tail.map(row => row.until).filter(Boolean);
    series.push({ key: '__other__', label: '其他', otherCount: tail.length, dashed: true, inc, cum, val: tail.reduce((sum, row) => sum + row.val, 0), until: untils.length ? Math.max(...untils) : null, running: tail.reduce((sum, row) => sum + row.running, 0) });
  }
  return { starts, ends, summary: totals(cube, facts), unreported: unreportedApps(cube, facts), effGroupBy, availableDims, canDrill, metricUnsupported, rows, series };
}
