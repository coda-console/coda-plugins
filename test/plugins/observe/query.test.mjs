// observe/query@1：清单、预置查询（P95、窗口计数）、自由表达式、涨幅排行、限制与 Observe 的接线。默认用假 VM 的 HTTP。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { definitionProblem, ownedProtocolsProblem } from '@coda-console/protocol/protocol';
import { manifestProblem, newAjv } from '@coda-console/protocol/validate';
import { Observe } from '../../../plugins/observe/main.mjs';
import { COMPLETE } from '../../../plugins/observe/lib/journal.mjs';
import { LATENCY_OFFSET_MS, LIMITS, Query } from '../../../plugins/observe/lib/query.mjs';
import { caller, MINUTE, report, rig } from './fake-vm.mjs';
import { COUNT_QUERY, P95_POINTS, P95_QUERY, T, cachingQueryRange, counter, hist, mixedWindows, samePoints } from './query-fixtures.mjs';
import { fakeSpawn, stateDir, until } from './fakes.mjs';

const MANIFEST = JSON.parse(readFileSync(new URL('../../../plugins/observe/package.json', import.meta.url), 'utf8'));
const QUERY = MANIFEST.contributes.protocols.find(p => p.name === 'observe/query@1');
const ajv = newAjv();
const valid = (operation, kind, value) => {
  const validate = ajv.compile(QUERY.operations[operation][kind]);
  assert.ok(validate(value), `${operation} ${kind}：${ajv.errorsText(validate.errors)}`);
  assert.ok(Buffer.byteLength(JSON.stringify(value)) < 2 ** 20);
};
const code = expected => error => { assert.equal(error.code, expected, error.message); return true; };

// clock：查询看到的「现在」；不给就是真的现在。
async function setup(t, { limits, clock } = {}) {
  const r = await rig(t, { dir: stateDir(t) });
  await r.engine.ready('clean');
  const query = new Query({ access: () => r.engine.access(), limits: { ...LIMITS, ...limits }, ...clock ? { clock } : {} });
  return { ...r, query };
}

test('the manifest defines observe/query@1 as safe read operations open to sessions, with root-object inputs and one local record', () => {
  assert.equal(manifestProblem(MANIFEST, new URL('../../../plugins/observe/', import.meta.url).pathname), null);
  assert.equal(ownedProtocolsProblem(MANIFEST), null);
  assert.equal(definitionProblem(QUERY, { namespace: 'observe', where: QUERY.name }), null);
  assert.deepEqual(Object.keys(QUERY.operations).sort(), ['range', 'status', 'top-growth']);
  assert.deepEqual(QUERY.capabilities.read, { title: QUERY.capabilities.read.title, read: true, operations: ['range', 'top-growth', 'status'], audiences: { plugin: { sessions: true } } });
  for (const [name, operation] of Object.entries(QUERY.operations)) {
    assert.equal(operation.safe, true, name);
    assert.ok(operation.description.length > 20 && !operation.description.includes('\n'), name);
    assert.equal(operation.input.type, 'object', name);
    for (const keyword of ['$ref', 'oneOf', 'anyOf', 'allOf']) assert.equal(operation.input[keyword], undefined, `${name} ${keyword}`);
    assert.ok(operation.result && !operation.run, name);
    // 宿主列给会话的工具：名字、说明、参数（宿主另加 target），单个不超过 6 KiB。
    const tool = JSON.stringify({ name: `observe_query_${name}`, description: operation.description, inputSchema: { ...operation.input, properties: { ...operation.input.properties, target: { type: 'string' } } } });
    assert.ok(Buffer.byteLength(tool) < 6144, `${name} ${Buffer.byteLength(tool)} B`);
  }
  assert.ok(MANIFEST.contributes.protocolImplementations.includes('observe/query@1'));
  const views = MANIFEST.contributes.views;
  assert.deepEqual(views.map(v => [v.in, v.entry]), [[['page'], 'view/index.html'], [['side'], 'view/index.html']]);
  // 工具说明要点明：PromQL 兼容、MetricsQL 求值，rate/increase 的差异，NaN，保留指标名，区间值求和与不要用 rate。
  const text = QUERY.operations.range.description;
  for (const needle of ['PromQL 兼容', 'MetricsQL 求值', 'rate', 'increase', '不外推', 'NaN', 'keep_metric_names', 'docs.victoriametrics.com/metricsql', 'sum_over_time', '不要用 rate()']) assert.ok(text.includes(needle), needle);
});

test('P95 uses only complete windows in a minute cell that also holds an incomplete one, reports the excluded count, and a complete zero-event window is undefined', async t => {
  const { query, inbox } = await setup(t);
  await mixedWindows(inbox);
  const result = await query.range(P95_QUERY);
  valid('range', 'result', result);
  assert.equal(result.status, 'ok');
  assert.equal(result.series.length, 1);
  samePoints(result.series[0].points, P95_POINTS);
  assert.equal(result.excludedWindows, 1);
  assert.deepEqual(Object.keys(result.reasons).sort(), ['missing', 'no_events']);
  // 终点截到最后一个完整窗口所在的格，而不是请求的 to。
  assert.equal(result.to, T + 4 * MINUTE);
  assert.equal(result.clamped, true);
});

test('zero events is judged from the input windows, not from the engine value: a complete all-zero window is undefined, an incomplete one is a gap', async t => {
  const { query, inbox } = await setup(t);
  await inbox.report(hist(T, [0, 0, 0]), caller('producer-a'));
  await inbox.report(hist(T + MINUTE, [0, 0, 0], { manifest: false }), caller('producer-a'));
  await inbox.report(hist(T + 2 * MINUTE, [1, 0, 0]), caller('producer-a'));
  const result = await query.range({ ...P95_QUERY, from: T + MINUTE, to: T + 5 * MINUTE });
  samePoints(result.series[0].points, [
    { t: T + MINUTE, state: 'undefined', reason: 'no_events' },
    { t: T + 2 * MINUTE, state: 'gap', reason: 'incomplete', excluded: 1 },
    { t: T + 3 * MINUTE, state: 'value', v: 0.095 },
  ]);
});

test('histograms with different bucket bounds are not merged in a point: a gap that names the reason and the way out', async t => {
  const { query, inbox } = await setup(t);
  await inbox.report(hist(T, [1, 4, 0]), caller('producer-a'));
  await inbox.report(hist(T, [3, 0], { buckets: [0.5] }), caller('producer-c'));
  const merged = await query.range({ ...P95_QUERY, from: T + MINUTE });
  assert.deepEqual(merged.series[0].points.map(p => [p.state, p.reason]), [['gap', 'bucket_mismatch']]);
  assert.match(merged.warnings[0], /桶界不一致.*producer-a.*producer-c.*producer 参数分开求/);
  assert.ok(merged.reasons.bucket_mismatch);
  const alone = await query.range({ ...P95_QUERY, from: T + MINUTE, producer: 'producer-c' });
  assert.equal(alone.series[0].points[0].state, 'value');
  assert.ok(Math.abs(alone.series[0].points[0].v - 0.475) < 1e-9);
});

test('the window count preset sums complete windows per label group and never turns missing or incomplete into 0', async t => {
  const { query, inbox } = await setup(t);
  await inbox.report(counter(T, 3), caller('producer-a'));
  await inbox.report(counter(T, 100, 'list', { manifest: false }), caller('producer-b'));
  await inbox.report(counter(T + MINUTE, 0, 'read'), caller('producer-a'));
  await inbox.report(counter(T + 2 * MINUTE, 4), caller('producer-a'));
  const result = await query.range(COUNT_QUERY);
  valid('range', 'result', result);
  const byRoute = Object.fromEntries(result.series.map(s => [s.labels.route, s.points]));
  samePoints(byRoute.list, [{ t: T + MINUTE, state: 'value', v: 3, excluded: 1 }, { t: T + 2 * MINUTE, state: 'gap', reason: 'missing' }, { t: T + 3 * MINUTE, state: 'value', v: 4 }]);
  // 显式报的 0 是值；这一格里 list 没报，不推断。
  samePoints(byRoute.read, [{ t: T + MINUTE, state: 'gap', reason: 'missing', excluded: 1 }, { t: T + 2 * MINUTE, state: 'value', v: 0 }, { t: T + 3 * MINUTE, state: 'gap', reason: 'missing' }]);
  assert.equal(result.excludedWindows, 1);
});

test('a backfill that lands in an earlier, already queried range shows up on the next query, for presets and for expressions (nocache)', async t => {
  const { query, inbox, vm } = await setup(t);
  vm.queryRange = cachingQueryRange(vm);
  await inbox.report(counter(T + 3 * MINUTE, 7), caller('producer-a'));
  const preset = { ...COUNT_QUERY, by: [], from: T + MINUTE, to: T + 5 * MINUTE };
  const expr = { expr: 'sum_over_time(requests_total[1m])', from: T + MINUTE, to: T + 5 * MINUTE, stepMs: MINUTE };
  const values = result => result.series.flatMap(s => s.points.filter(p => p.state === 'value').map(p => [p.t, p.v]));
  assert.deepEqual(values(await query.range(preset)), [[T + 4 * MINUTE, 7]]);
  assert.deepEqual(values(await query.range(expr)), [[T + 4 * MINUTE, 7]]);
  // 对照：同一条查询不带 nocache 先问一次，假引擎（同真引擎一样）把结果记进缓存。
  const cached = new URLSearchParams({ ...vm.queries[0], nocache: '0' });
  assert.equal(vm.queryRange(cached).body.data.result[0].values.length, 1);
  await inbox.report(counter(T, 5), caller('producer-a'));
  assert.deepEqual(values(await query.range(preset)), [[T + MINUTE, 5], [T + 4 * MINUTE, 7]]);
  assert.deepEqual(values(await query.range(expr)), [[T + MINUTE, 5], [T + 4 * MINUTE, 7]]);
  assert.deepEqual(vm.queries.map(q => q.nocache), ['1', '1']);
  assert.equal(vm.queryRange(cached).body.data.result[0].values.length, 1, '不带 nocache 的老问法还是旧结果');
});

test('the query end stays behind the engine latency offset so the tail replacement never applies, and a tail window is simply not part of the answer', async t => {
  // 查询的「现在」定在 T + 10 分 15 秒：最近的整分钟点 T + 10 分离它只有 15 秒，在延迟偏移之内。
  const now = T + 10 * MINUTE + 15_000, clock = { now: () => now };
  const { query, inbox, vm } = await setup(t, { clock });
  vm.queryRange = cachingQueryRange(vm, clock.now);
  const at = (start, value) => ({ ...counter(start, value), window: { start, end: start + 60_000 } });
  await inbox.report(at(now - 6 * MINUTE, 7), caller('producer-b'));
  await inbox.report(at(now - 130_000, 50), caller('producer-a'));
  // 终点离「现在」只有 10 秒的完整窗口（在延迟偏移之内）。
  await inbox.report(at(now - 70_000, 100), caller('producer-a'));
  const input = { expr: 'sum_over_time(requests_total[1m])', from: now - 10 * MINUTE, to: now, stepMs: MINUTE };
  const result = await query.range(input);
  assert.equal(result.to, T + 9 * MINUTE);
  assert.ok(result.to <= now - LATENCY_OFFSET_MS);
  assert.ok(Number(vm.queries[0].end) * 1000 <= now - LATENCY_OFFSET_MS);
  assert.equal(result.clamped, true);
  const seen = result.series.flatMap(s => s.points.filter(p => p.state === 'value').map(p => p.v));
  assert.deepEqual(seen, [7], '终点之后的窗口（50 与尾部的 100）都不在结果里');
  // 对照：不截终点直接问假引擎，最后一个点被换成上一个点的值，真值 100 看不到。
  const direct = vm.queryRange(new URLSearchParams({ query: input.expr, start: String((now - 60_000) / 1000), end: String(now / 1000), step: '60', nocache: '1' }));
  assert.deepEqual(direct.body.data.result.find(s => s.metric.producer === 'producer-a').values.map(v => v[1]), ['50', '50']);
  // 预置查询同样：终点离「现在」至少 30 秒，尾部窗口不参与；终点还要落在最后一个（读得到的）完整窗口所在的格：producer-b 的窗口终点在 T + 5 分 15 秒。
  const preset = await query.range({ ...COUNT_QUERY, by: [], from: now - 10 * MINUTE, to: now });
  assert.equal(preset.to, T + 5 * MINUTE);
  assert.ok(preset.series.every(s => s.points.every(p => p.v !== 100)));
  // 账本自己的写后读回也走 export，只看查询发的（带 __name__ 的选择器）。
  const queried = vm.exports.filter(e => e['match[]'].includes('__name__'));
  assert.ok(queried.length > 0 && queried.every(e => Number(e.end) * 1000 <= now - LATENCY_OFFSET_MS));
});

test('a free expression that returns nothing is empty; gaps are only filled for the series that came back, and errors from the engine are reported', async t => {
  const { query, vm } = await setup(t);
  const base = { from: T, to: T + 3 * MINUTE, stepMs: MINUTE };
  vm.queryRange = () => ({ body: { status: 'success', data: { resultType: 'matrix', result: [] } } });
  const empty = await query.range({ expr: '(-1)^0.5', ...base });
  valid('range', 'result', empty);
  assert.equal(empty.status, 'empty');
  assert.match(empty.reason, /引擎未返回任何序列/);
  assert.deepEqual(empty.series, []);
  vm.queryRange = () => ({ body: { status: 'success', data: { resultType: 'matrix', result: [{ metric: { __name__: 'up', job: 'a' }, values: [[(T) / 1000, '1'], [(T + 2 * MINUTE) / 1000, '+Inf']] }] } } });
  const ok = await query.range({ expr: 'up', ...base });
  valid('range', 'result', ok);
  assert.deepEqual(ok.series[0].labels, { __name__: 'up', job: 'a' });
  assert.deepEqual(ok.series[0].points.map(p => [p.t, p.state, p.v ?? p.reason]), [[T, 'value', 1], [T + MINUTE, 'gap', 'engine_unreturned'], [T + 2 * MINUTE, 'value', '+Inf'], [T + 3 * MINUTE, 'gap', 'engine_unreturned']]);
  vm.queryRange = () => ({ status: 422, body: { status: 'error', error: 'cannot parse "((("' } });
  await assert.rejects(query.range({ expr: '(((', ...base }), code('invalid_input'));
  vm.queryRange = () => ({ status: 503, body: { status: 'error', error: 'busy' } });
  await assert.rejects(query.range({ expr: 'up', ...base }), code('engine_error'));
});

test('top-growth: new series, zero baselines and incomplete windows follow the fixed rules', async t => {
  const { query, inbox } = await setup(t);
  const E = T + 20 * MINUTE;
  const a = caller('producer-a'), b = caller('producer-b');
  // 基线 (E-10m, E-5m]：list 合计 2、read 显式 0；另有一个不完整窗口里 list 1000（不参与）。
  await inbox.report(counter(E - 9 * MINUTE, 1000, 'list', { manifest: false }), a);
  await inbox.report(report2(E - 7 * MINUTE, [['list', 2], ['read', 0]]), a);
  // 当前 (E-5m, E]：list 6（涨 200%）、read 5（基线为 0）、other 3（基线里没有）；producer-b 的 list 在基线缺窗口。
  await inbox.report(report2(E - 2 * MINUTE, [['list', 6], ['read', 5], ['other', 3]]), a);
  await inbox.report(counter(E - 2 * MINUTE, 9), b);
  const result = await query.topGrowth({ to: E, windowMinutes: 5, limit: 10 });
  valid('top-growth', 'result', result);
  const row = ({ producer, labels, baseline, current, delta, ratio }) => [producer, labels.route, baseline, current, delta, ratio];
  assert.deepEqual(result.growth.map(row), [['producer-a', 'list', 2, 6, 4, 2]]);
  assert.deepEqual(result.zeroBaseline.map(row), [['producer-a', 'read', 0, 5, 5, undefined]]);
  assert.deepEqual(result.appeared.map(row), [['producer-b', 'list', null, 9, 9, undefined], ['producer-a', 'other', null, 3, 3, undefined]]);
  assert.deepEqual(result.windows, { current: { complete: 2, excluded: 0 }, baseline: { complete: 1, excluded: 1 } });
  assert.deepEqual(result.totals, { growth: 1, zeroBaseline: 1, appeared: 2 });
  assert.equal(result.clamped, false);
  const top1 = await query.topGrowth({ to: E, windowMinutes: 5, limit: 1 });
  assert.equal(top1.appeared.length, 1);
  assert.equal(top1.totals.appeared, 2);
});

test('top-growth with no complete baseline window lists everything as new and says so', async t => {
  const { query, inbox } = await setup(t);
  const E = T + 20 * MINUTE;
  await inbox.report(counter(E - 2 * MINUTE, 4), caller('producer-a'));
  const result = await query.topGrowth({ to: E, windowMinutes: 5 });
  assert.equal(result.appeared.length, 1);
  assert.match(result.warnings[0], /基线窗口里没有完整窗口/);
  const none = await query.topGrowth({ to: E - 30 * MINUTE, windowMinutes: 5 });
  assert.match(none.warnings[0], /当前窗口里没有完整窗口/);
});

// 一个窗口里多条 requests_total（不同 route），清单全列。
function report2(start, routes) {
  return report(start, { samples: routes.map(([route, value]) => ({ metric: 'requests_total', labels: { route }, value })) });
}

test('limits: window, step, points, series, result size, concurrency, timeout and engine state each fail with a clear error', async t => {
  const { query, vm, engine } = await setup(t, { limits: { timeoutMs: 300 } });
  const ok = { preset: 'count', metric: 'requests_total', from: T, to: T + 10 * MINUTE, stepMs: MINUTE };
  await assert.rejects(query.range({ ...ok, to: T + 8 * 24 * 3_600_000 }), error => { code('invalid_input')(error); assert.match(error.message, /至多 7 天/); return true; });
  await assert.rejects(query.range({ ...ok, stepMs: 59_999 }), code('invalid_input'));
  await assert.rejects(query.range({ ...ok, stepMs: 86_400_001 }), code('invalid_input'));
  await assert.rejects(query.range({ ...ok, from: T - 6 * 24 * 3_600_000, to: T, stepMs: MINUTE }), error => { code('invalid_input')(error); assert.match(error.message, /1500/); return true; });
  await assert.rejects(query.range({ ...ok, to: T }), code('invalid_input'));
  await assert.rejects(query.range({ from: T }), code('invalid_input'));
  await assert.rejects(query.range({ ...ok, expr: 'up' }), code('invalid_input'));
  await assert.rejects(query.range({ expr: 'up', metric: 'x', from: T, to: T + 5 * MINUTE }), code('invalid_input'));
  await assert.rejects(query.range({ ...ok, metric: 'latency_seconds' }), code('invalid_input'));
  await assert.rejects(query.range({ ...ok, preset: 'p95', metric: 'latency_seconds_bucket' }), code('invalid_input'));
  await assert.rejects(query.range({ ...ok, by: ['a', 'b', 'c', 'd', 'e'] }), code('invalid_input'));
  await assert.rejects(query.range({ ...ok, match: { le: '1' } }), code('invalid_input'));
  await assert.rejects(query.range({ expr: 'x'.repeat(2001), from: T, to: T + 5 * MINUTE }), code('invalid_input'));
  await assert.rejects(query.topGrowth({ windowMinutes: 4 }), code('invalid_input'));
  await assert.rejects(query.topGrowth({ limit: 51 }), code('invalid_input'));
  // 序列数与结果大小：假引擎一次回 101 条序列。
  const many = n => ({ body: { status: 'success', data: { resultType: 'matrix', result: Array.from({ length: n }, (_, i) => ({ metric: { i: String(i) }, values: [[T / 1000, '1']] })) } } });
  vm.queryRange = () => many(101);
  await assert.rejects(query.range({ expr: 'up', from: T, to: T + 5 * MINUTE }), error => { code('too_large')(error); assert.match(error.message, /聚合收窄/); return true; });
  vm.queryRange = () => many(100);
  const small = new Query({ access: () => engine.access(), limits: { ...LIMITS, maxResultBytes: 2_000 } });
  await assert.rejects(small.range({ expr: 'up', from: T, to: T + 5 * MINUTE }), code('too_large'));
  // 并发：引擎挂着不回，第 5 个查询被拒；挂满之后超时，状态恢复。
  vm.queryRange = () => new Promise(() => {});
  const before = vm.requests.length;
  const slow = Array.from({ length: 4 }, () => query.range({ expr: 'up', from: T, to: T + 5 * MINUTE }).then(() => 'ok', error => error.code));
  await until(() => vm.requests.length >= before + 4, null);
  await assert.rejects(query.range({ expr: 'up', from: T, to: T + 5 * MINUTE }), error => { code('service_unavailable')(error); assert.equal(error.retryAfterMs, 1000); return true; });
  assert.deepEqual(await Promise.all(slow), ['timeout', 'timeout', 'timeout', 'timeout']);
  vm.queryRange = () => many(1);
  assert.equal((await query.range({ expr: 'up', from: T, to: T + 5 * MINUTE })).status, 'ok');
  // 引擎不在就绪状态。
  engine.down();
  await assert.rejects(query.range({ expr: 'up', from: T, to: T + 5 * MINUTE }), code('service_unavailable'));
  await assert.rejects(query.topGrowth({}), code('service_unavailable'));
});

test('Observe wires status, range and top-growth to the protocol, publishes the query record and never exposes the engine address or credentials', async t => {
  const dir = stateDir(t), bin = join(dir, 'victoria-metrics'), fake = fakeSpawn();
  writeFileSync(bin, '');
  chmodSync(bin, 0o755);
  const handlers = new Map(), records = [];
  const coda = {
    plugin: { state: dir }, spawn: fake.spawn,
    settings: { get: async () => ({}), onChange: () => ({ dispose() {} }) },
    handle: (kind, operation, fn) => { handlers.set(`${kind} ${operation}`, fn); return { dispose() {} }; },
    delete: async () => {},
    put: async (ref, body) => { records.push([ref, body]); return { owner: 'machine-a', id: 'r1' }; },
    error: (code, message, extra) => Object.assign(new Error(message), { code, ...extra }),
  };
  const observe = new Observe(coda, { binary: bin });
  t.after(() => observe.stop());
  await observe.start();
  assert.deepEqual(records.find(([ref]) => ref.kind === 'observe/query@1'), [{ kind: 'observe/query@1', key: 'local' }, { spec: { name: '观测' } }]);
  await until(() => observe.engine.status().state === 'ready');
  const status = await handlers.get('observe/query@1 status')({}, {});
  valid('status', 'result', status);
  assert.equal(status.engine.state, 'ready');
  assert.ok(status.budget && status.journal && status.health);
  const port = fake.children[0].port, password = fake.children[0].password;
  const text = JSON.stringify(status);
  assert.ok(!text.includes(String(port)) && !text.includes(password) && !text.includes('127.0.0.1'));
  assert.deepEqual(status.catalog, []);
  // 输入不合规：ObserveError 转成宿主错误，带原来的码。
  await assert.rejects(handlers.get('observe/query@1 range')({ from: 1 }, {}), error => error.code === 'invalid_input');
  await assert.rejects(handlers.get('observe/query@1 top-growth')({ limit: 0 }, {}), error => error.code === 'invalid_input');
});

test('status lists a summary of every producer catalog (no enum values) and the reason when ingest is blocked', async t => {
  const { inbox, journal } = await setup(t);
  await inbox.report(hist(T, [1, 4, 0]), caller('producer-a'));
  await inbox.report(counter(T, 3), caller('producer-b'));
  const report = statusOf(journal);
  valid('status', 'result', report);
  assert.deepEqual(report.catalog.find(m => m.name === 'latency_seconds'), { producer: 'producer-a', version: 1, name: 'latency_seconds', type: 'histogram', unit: 'seconds', labels: {} });
  assert.deepEqual(report.catalog.find(m => m.name === 'requests_total' && m.producer === 'producer-b').labels, { route: 3 });
  assert.deepEqual(report.ingest, { ok: false, reason: '已暂停入库：测试' });
  assert.equal(report.truncated, false);
});

// 不带引擎和预算的 Observe：只测 status 的拼装。
function statusOf(journal) {
  const observe = Object.create(Observe.prototype);
  Object.assign(observe, { journal, outage: { current: null }, status: () => ({ state: 'paused', reason: '已暂停入库：测试', since: 1, engine: { state: 'ready', version: '1.158.0' }, budget: { paused: true, reason: '状态目录触顶' } }), gate: () => ({ ok: false, reason: '已暂停入库：测试' }), health: () => ({}) });
  return observe.report();
}

test('status stays under 256 KiB with a huge catalog: enum values are counted not listed, the entries that do not fit are cut and flagged, engine, budget and reason are kept', () => {
  // 3000 个指标、每个 50000 个枚举值：完整目录有上百 MB。
  const values = Array.from({ length: 50_000 }, (_, i) => `value-${i}`);
  const metrics = Array.from({ length: 3_000 }, (_, i) => ({ name: `m${i}_total`, type: 'counter', unit: '1', help: 'x'.repeat(200), labels: { a: values, b: ['x', 'y'] } }));
  const journal = { catalogs: new Map([['producer-a', new Map([[1, { producer: 'producer-a', version: 1, metrics }]])]]), status: () => ({ windows: 1 }) };
  const report = statusOf(journal);
  valid('status', 'result', report);
  assert.ok(Buffer.byteLength(JSON.stringify(report)) <= 256 * 1024);
  assert.equal(report.truncated, true);
  assert.ok(report.catalog.length > 100 && report.catalog.length < 3_000);
  assert.deepEqual(report.catalog[0].labels, { a: 50_000, b: 2 });
  assert.deepEqual([report.state, report.reason, report.engine.version, report.budget.reason, report.ingest.ok], ['paused', '已暂停入库：测试', '1.158.0', '状态目录触顶', false]);
});

// 有样本却没有完整性标记的窗口：样本直接放进假引擎，不经账本。
const unmarked = (vm, name, labels, ts, value) => vm.disk.set(`raw|${name}|${JSON.stringify(labels)}|${ts}`, { metric: { __name__: name, ...labels }, value, ts });

test('windows excluded are counted once per (producer, node, window end), marked 0 or carrying samples without a marker; a zero-event window next to an unverified one is not "no events"', async t => {
  const { query, inbox, vm } = await setup(t);
  // P95：T+1m 格里一个完整的零事件窗口，再加 producer-b 一个有事件、没有标记的窗口。
  await inbox.report(hist(T, [0, 0, 0]), caller('producer-a'));
  for (const [le, value] of [['0.1', 2], ['1', 5], ['+Inf', 5]]) unmarked(vm, 'latency_seconds_bucket', { le, producer: 'producer-b', node: 'n1' }, T + MINUTE, value);
  const p95 = await query.range({ ...P95_QUERY, from: T + MINUTE, to: T + 3 * MINUTE });
  samePoints(p95.series[0].points, [{ t: T + MINUTE, state: 'gap', reason: 'incomplete', excluded: 1 }]);
  assert.equal(p95.excludedWindows, 1);
  // count：同一格里一个完整窗口、一个标记为 0 的窗口、一个没有标记的窗口（两条序列，同一个窗口只算一次）。
  await inbox.report(counter(T, 3), caller('producer-c'));
  await inbox.report(counter(T, 100, 'list', { manifest: false }), caller('producer-d'));
  for (const route of ['list', 'read']) unmarked(vm, 'requests_total', { route, producer: 'producer-e', node: 'n1' }, T + MINUTE, 50);
  const count = await query.range({ ...COUNT_QUERY, by: [], from: T + MINUTE, to: T + 3 * MINUTE });
  samePoints(count.series[0].points, [{ t: T + MINUTE, state: 'value', v: 3, excluded: 2 }]);
  assert.equal(count.excludedWindows, 2);
  // top-growth：基线里一个标记为 0 的窗口加一个没有标记的窗口（两条序列），当前一个完整窗口。
  const E = T + 20 * MINUTE;
  await inbox.report(counter(E - 9 * MINUTE, 1000, 'list', { manifest: false }), caller('producer-c'));
  for (const route of ['list', 'read']) unmarked(vm, 'requests_total', { route, producer: 'producer-e', node: 'n1' }, E - 6 * MINUTE, 7);
  await inbox.report(counter(E - 2 * MINUTE, 6), caller('producer-c'));
  const growth = await query.topGrowth({ to: E, windowMinutes: 5 });
  assert.deepEqual(growth.windows, { current: { complete: 1, excluded: 0 }, baseline: { complete: 0, excluded: 2 } });
});

test('whether a group has a gap or zero events is judged from that group\'s own windows, while excludedWindows still counts each window once', async t => {
  const { query, inbox, vm } = await setup(t);
  // producer-a：完整的零事件窗口；producer-b：有事件、没有标记的窗口。同一个时间格，按 producer 分组。
  await inbox.report(hist(T, [0, 0, 0]), caller('producer-a'));
  for (const [le, value] of [['0.1', 2], ['1', 5], ['+Inf', 5]]) unmarked(vm, 'latency_seconds_bucket', { le, producer: 'producer-b', node: 'n1' }, T + MINUTE, value);
  const result = await query.range({ ...P95_QUERY, by: ['producer'], from: T + MINUTE, to: T + 3 * MINUTE });
  const byProducer = Object.fromEntries(result.series.map(s => [s.labels.producer, s.points.map(p => [p.state, p.reason])]));
  assert.deepEqual(byProducer, { 'producer-a': [['undefined', 'no_events']], 'producer-b': [['gap', 'incomplete']] });
  assert.equal(result.excludedWindows, 1);
});

// 只有完整性标记 0、没有样本的窗口（清单与样本都为空）。
const markOnly = report => { const { manifest, ...rest } = report; return { ...rest, samples: [] }; };

test('a window with only a marker of 0 counts as incomplete for the group it belongs to by producer and node: P95 is a gap, not zero events', async t => {
  const { query, inbox } = await setup(t);
  // 同一个分组（不按标签分）同一格里：producer-a 完整的零事件窗口，producer-b 只有标记 0 的窗口。
  await inbox.report(hist(T, [0, 0, 0]), caller('producer-a'));
  await inbox.report(markOnly(hist(T, [0, 0, 0])), caller('producer-b'));
  const result = await query.range({ ...P95_QUERY, from: T + MINUTE, to: T + 3 * MINUTE });
  samePoints(result.series[0].points, [{ t: T + MINUTE, state: 'gap', reason: 'incomplete', excluded: 1 }]);
  assert.equal(result.excludedWindows, 1);
});

test('a group cell that only has a marker of 0 from its producer is incomplete, not missing', async t => {
  const { query, inbox } = await setup(t);
  const a = caller('producer-a');
  await inbox.report(counter(T, 3), a);
  await inbox.report(markOnly(counter(T + MINUTE, 0)), a);
  await inbox.report(counter(T + 2 * MINUTE, 4), a);
  const result = await query.range({ ...COUNT_QUERY, by: ['producer'] });
  assert.deepEqual(result.series.map(s => s.labels), [{ producer: 'producer-a' }]);
  samePoints(result.series[0].points, [
    { t: T + MINUTE, state: 'value', v: 3 },
    { t: T + 2 * MINUTE, state: 'gap', reason: 'incomplete', excluded: 1 },
    { t: T + 3 * MINUTE, state: 'value', v: 4 },
  ]);
});

test('grouped by business labels only, a marker-only 0 that no group can claim by producer and node leaves group A with its own state and is counted only at query level, for count, P95 and top-growth', async t => {
  // count：同一格里 producer-a 完整（route=list 3），producer-b 只有标记 0（标记上没有 route，哪组都归不上）。
  const c = await setup(t);
  await c.inbox.report(counter(T, 3), caller('producer-a'));
  await c.inbox.report(markOnly(counter(T, 0)), caller('producer-b'));
  const count = await c.query.range({ ...COUNT_QUERY, to: T + 3 * MINUTE });
  valid('range', 'result', count);
  assert.deepEqual(count.series.map(s => s.labels), [{ route: 'list' }]);
  samePoints(count.series[0].points, [{ t: T + MINUTE, state: 'value', v: 3 }]);
  assert.deepEqual([count.excludedWindows, count.unattributedIncompleteWindows], [1, 1]);
  // P95：A 组完整的零事件窗口仍是 no_events，不因别家的标记 0 变成缺口。
  const p = await setup(t);
  await p.inbox.report(hist(T, [0, 0, 0]), caller('producer-a'));
  await p.inbox.report(markOnly(hist(T, [0, 0, 0])), caller('producer-b'));
  const p95 = await p.query.range({ ...P95_QUERY, by: ['route'], to: T + 3 * MINUTE });
  valid('range', 'result', p95);
  samePoints(p95.series[0].points, [{ t: T + MINUTE, state: 'undefined', reason: 'no_events' }]);
  assert.deepEqual([p95.excludedWindows, p95.unattributedIncompleteWindows], [1, 1]);
  // top-growth：当前一侧 producer-b 只有标记 0、没有任何序列，归属不明；基线 producer-a 的标记 0 归得上它自己的序列。
  const E = T + 20 * MINUTE;
  await c.inbox.report(markOnly(counter(E - 7 * MINUTE, 0)), caller('producer-a'));
  await c.inbox.report(counter(E - 2 * MINUTE, 6), caller('producer-a'));
  await c.inbox.report(markOnly(counter(E - 2 * MINUTE, 0)), caller('producer-b'));
  const growth = await c.query.topGrowth({ to: E, windowMinutes: 5 });
  valid('top-growth', 'result', growth);
  assert.deepEqual(growth.windows, { current: { complete: 1, excluded: 1 }, baseline: { complete: 0, excluded: 1 } });
  assert.equal(growth.unattributedIncompleteWindows, 1);
});

test('grouped by business labels only, a marker-only 0 goes to the groups whose samples come from the same producer and node, and only to them', async t => {
  const { query, inbox } = await setup(t);
  const a = caller('producer-a');
  await inbox.report(counter(T, 3), a);
  await inbox.report(counter(T, 2, 'read'), caller('producer-c'));
  await inbox.report(markOnly(counter(T + MINUTE, 0)), a);
  await inbox.report(counter(T + 2 * MINUTE, 4), a);
  const result = await query.range({ ...COUNT_QUERY, to: T + 4 * MINUTE });
  const byRoute = Object.fromEntries(result.series.map(s => [s.labels.route, s.points]));
  samePoints(byRoute.list, [
    { t: T + MINUTE, state: 'value', v: 3 },
    { t: T + 2 * MINUTE, state: 'gap', reason: 'incomplete', excluded: 1 },
    { t: T + 3 * MINUTE, state: 'value', v: 4 },
  ]);
  // read 组的样本只来自 producer-c：producer-a 的标记 0 不归它，这一格仍是缺报。
  assert.deepEqual(byRoute.read.map(p => [p.state, p.reason ?? p.v]), [['value', 2], ['gap', 'missing'], ['gap', 'missing']]);
  assert.deepEqual([result.excludedWindows, result.unattributedIncompleteWindows], [1, 0]);
});

test('a query with no complete window still reports the windows it excluded, once per (producer, node, window end)', async t => {
  const { query, inbox, vm } = await setup(t);
  await inbox.report(hist(T, [1, 0, 0], { manifest: false }), caller('producer-a'));
  await inbox.report(hist(T, [1, 0, 0], { manifest: false }), caller('producer-b'));
  await inbox.report(counter(T, 5, 'list', { manifest: false }), caller('producer-d'));
  for (const [le, value] of [['0.1', 1], ['1', 1], ['+Inf', 1]]) unmarked(vm, 'latency_seconds_bucket', { le, producer: 'producer-c', node: 'n1' }, T + 2 * MINUTE, value);
  for (const route of ['list', 'read']) unmarked(vm, 'requests_total', { route, producer: 'producer-e', node: 'n1' }, T + 2 * MINUTE, 3);
  const range = { from: T + MINUTE, to: T + 5 * MINUTE, stepMs: MINUTE };
  // 标记为 0 的窗口是 a、b、d 三个，加上各自指标里一个没有标记的窗口（p95 是 c，count 是 e，两条序列只算一次）。
  const p95 = await query.range({ preset: 'p95', metric: 'latency_seconds', ...range });
  assert.deepEqual([p95.status, p95.excludedWindows], ['empty', 4]);
  const count = await query.range({ preset: 'count', metric: 'requests_total', ...range });
  assert.deepEqual([count.status, count.excludedWindows], ['empty', 4]);
});

test('an empty preset result still counts a marker-only 0 that no group can claim, for count and P95', async t => {
  const { query, inbox } = await setup(t);
  // 范围里只有 producer-b 一个只有标记 0 的窗口，没有任何样本。
  await inbox.report(markOnly(counter(T, 0)), caller('producer-b'));
  const range = { from: T + MINUTE, to: T + 5 * MINUTE, stepMs: MINUTE };
  for (const input of [{ ...COUNT_QUERY, ...range }, { ...P95_QUERY, ...range }]) {
    const result = await query.range(input);
    valid('range', 'result', result);
    assert.deepEqual([result.status, result.excludedWindows, result.unattributedIncompleteWindows], ['empty', 1, 1], input.preset);
  }
});

// 假引擎里放 n 条 requests_total 序列（各一个样本，终点 T）和 T 处的完整性标记。
function seed(vm, n) {
  vm.disk.set('marker', { metric: { __name__: COMPLETE, producer: 'producer-a', node: 'n1' }, value: 1, ts: T });
  for (let i = 0; i < n; i++) vm.disk.set(`series-${i}`, { metric: { __name__: 'requests_total', route: `r${i}`, producer: 'producer-a', node: 'n1' }, value: 1, ts: T });
}

test('more than 100 series is too_large as soon as the 101st group shows up, even over a few cells', async t => {
  const { query, vm } = await setup(t);
  seed(vm, 10_000);
  await assert.rejects(query.range({ preset: 'count', metric: 'requests_total', by: ['route'], from: T - 4 * MINUTE, to: T, stepMs: MINUTE }),
    error => { code('too_large')(error); assert.match(error.message, /分组超过上限 100 个/); return true; });
});

test('more than 10,000 points (groups × cells) is too_large before any point is built, with few series over 1,500 cells', async t => {
  const { query, vm } = await setup(t);
  seed(vm, 7);
  await assert.rejects(query.range({ preset: 'count', metric: 'requests_total', by: ['route'], from: T - 1_499 * MINUTE, to: T, stepMs: MINUTE }),
    error => { code('too_large')(error); assert.match(error.message, /序列数乘点数超过上限 10000/); return true; });
});

test('attribution at review scale: 20,000 business-label groups and 20,000 unattributed marker-only 0s finish well within the query timeout, and the empty path keeps the group limits', { timeout: LIMITS.timeoutMs }, async t => {
  const N = 20_000, { query, vm } = await setup(t);
  // T 处 producer-a 一个没有标记的窗口里 N 条 route 各不相同的样本（N 个分组），另有 N 个别家生产方只有标记 0 的窗口。
  for (let i = 0; i < N; i++) {
    vm.disk.set(`series-${i}`, { metric: { __name__: 'requests_total', route: `r${i}`, producer: 'producer-a', node: 'n1' }, value: 1, ts: T });
    vm.disk.set(`marker-${i}`, { metric: { __name__: COMPLETE, producer: `q${i}`, node: 'n1' }, value: 0, ts: T });
  }
  const input = { preset: 'count', metric: 'requests_total', by: ['route'], from: T - MINUTE, to: T + MINUTE, stepMs: MINUTE };
  // 默认上限下，空结果路径同样在第 101 个分组处报 too_large。
  await assert.rejects(query.range(input), error => { code('too_large')(error); assert.match(error.message, /分组超过上限 100 个/); return true; });
  // 上限放到刚好装得下（N 个分组 × 3 个点）：没有完整窗口，结果为空，剔除 1 + N 个窗口，其中 N 个归属不明。
  const wide = new Query({ access: () => query.access(), limits: { ...LIMITS, maxSeries: N, maxTotalPoints: 3 * N } });
  const started = performance.now(), result = await wide.range(input), took = performance.now() - started;
  assert.deepEqual([result.status, result.excludedWindows, result.unattributedIncompleteWindows], ['empty', 1 + N, N]);
  await assert.rejects(new Query({ access: () => query.access(), limits: { ...LIMITS, maxSeries: N, maxTotalPoints: 3 * N - 1 } }).range(input), code('too_large'));
  // 宽松上界：比查询超时短得多（逐个标记扫全部分组是 N × N 次核对，远超这个时间）。
  assert.ok(took < LIMITS.timeoutMs / 4, `${Math.round(took)} ms`);
});
