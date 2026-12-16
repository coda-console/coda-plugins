// 查询语义样例的输入与预期，假 VM（query.test.mjs）与真实引擎（query-real.test.mjs）共用同一份：两边都要得到同样的结果。
import assert from 'node:assert/strict';
import { caller, manifestOf, MINUTE, report } from './fake-vm.mjs';

// 半小时前的整分钟：补报期限（24 小时）之内，也远早于当前时间减延迟偏移。
export const T = Math.floor(Date.now() / MINUTE) * MINUTE - 30 * MINUTE;

// 只有一个直方图的窗口 [start, start + 1 分钟)；manifest 为 false 就不带完整性清单（窗口不完整）。
export const hist = (start, counts, { manifest = true, buckets = [0.1, 1], version = 1 } = {}) => {
  const samples = [{ metric: 'latency_seconds', buckets, counts }];
  return {
    catalog: { version, from: 0, metrics: [{ name: 'latency_seconds', type: 'histogram', unit: 'seconds', help: '耗时', labels: {}, buckets }] },
    window: { start, end: start + MINUTE }, samples, ...manifest ? { manifest: manifestOf(samples) } : {},
  };
};

// as(插件 ID)：上报用的调用方，默认是假引擎那一套的本机。
// 同一分钟格里既有完整窗口（producer-a）也有不完整窗口（producer-b），再加完整的零事件窗口、一个缺报的分钟。
//   T+1m 格：a 完整 [1,4,0]（P95 = 0.94375）；b 不完整 [0,0,50]（算进去会得 1）
//   T+2m 格：a 完整但零事件 [0,0,0]
//   T+3m 格：没有任何窗口
//   T+4m 格：a 完整 [2,2,0]（P95 = 0.91）
export async function mixedWindows(inbox, as = caller) {
  await inbox.report(hist(T, [1, 4, 0]), as('producer-a'));
  await inbox.report(hist(T, [0, 0, 50], { manifest: false }), as('producer-b'));
  await inbox.report(hist(T + MINUTE, [0, 0, 0]), as('producer-a'));
  await inbox.report(hist(T + 3 * MINUTE, [2, 2, 0]), as('producer-a'));
}
export const P95_QUERY = { preset: 'p95', metric: 'latency_seconds', from: T + MINUTE, to: T + 10 * MINUTE, stepMs: MINUTE };
export const P95_POINTS = [
  { t: T + MINUTE, state: 'value', v: 0.94375, excluded: 1 },
  { t: T + 2 * MINUTE, state: 'undefined', reason: 'no_events' },
  { t: T + 3 * MINUTE, state: 'gap', reason: 'missing' },
  { t: T + 4 * MINUTE, state: 'value', v: 0.91 },
];

export const COUNT_QUERY = { preset: 'count', metric: 'requests_total', by: ['route'], from: T + MINUTE, to: T + 10 * MINUTE, stepMs: MINUTE };
// 计数器窗口：只有 requests_total（route=list）一条样本。
export const counter = (start, value, route = 'list', { manifest = true } = {}) => {
  const samples = [{ metric: 'requests_total', labels: { route }, value }];
  return report(start, { samples, manifest });
};

// 点的比较：状态、原因、剔除数逐项相等，值允许浮点误差。
export function samePoints(actual, expected) {
  assert.equal(actual.length, expected.length, JSON.stringify(actual));
  actual.forEach((point, i) => {
    const { v, ...rest } = point, { v: want, ...wanted } = expected[i];
    assert.deepEqual(rest, wanted);
    if (want !== undefined) assert.ok(Math.abs(v - want) < 1e-9, `${v} ≠ ${want}`);
  });
}

// 假 VM 上的 /api/v1/query_range：照真引擎的两条行为写。只认 sum_over_time(<指标>[1m]) 这一种表达式。
//   1. 结果缓存：同样的（表达式、起点、终点、步长）第二次直接回缓存，补报写进较早的区间后也不重算；带 nocache=1 才绕开。
//   2. 尾点替换：时间戳晚于「现在 − 30 秒」的点，换成上一个点的值（真引擎的 -search.latencyOffset 默认 30 秒）。
export function cachingQueryRange(vm, now = Date.now) {
  const cache = new Map();
  const handler = params => {
    const key = ['query', 'start', 'end', 'step'].map(k => params.get(k)).join('|');
    if (params.get('nocache') !== '1' && cache.has(key)) return cache.get(key);
    const [, name] = /^sum_over_time\((\w+)\[1m\]\)$/.exec(params.get('query')) ?? [];
    if (!name) return { status: 422, body: { status: 'error', errorType: 'bad_data', error: `不认识的表达式 ${params.get('query')}` } };
    const start = Math.round(params.get('start') * 1000), end = Math.round(params.get('end') * 1000), step = Math.round(params.get('step') * 1000);
    const groups = new Map();
    for (let t = start; t <= end; t += step) {
      for (const s of vm.samples().filter(s => s.metric.__name__ === name && s.ts > t - MINUTE && s.ts <= t)) {
        const { __name__, ...labels } = s.metric, id = JSON.stringify(labels);
        const g = groups.get(id) ?? { metric: labels, points: new Map() };
        g.points.set(t, (g.points.get(t) ?? 0) + s.value);
        groups.set(id, g);
      }
    }
    const result = [...groups.values()].map(({ metric, points }) => {
      const values = [...points].sort((a, b) => a[0] - b[0]).map(([t, v], i, all) => [t / 1000, String(t > now() - 30_000 && i > 0 ? all[i - 1][1] : v)]);
      return { metric, values };
    });
    const response = { body: { status: 'success', data: { resultType: 'matrix', result } } };
    if (params.get('nocache') !== '1') cache.set(key, response);
    return response;
  };
  return handler;
}
