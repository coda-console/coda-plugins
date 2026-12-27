// 观测存储（plugins/metrics）第一块：清单与两份协议的静态校验，本地 SQLite 分层时序存储的写入去重、gauge / counter / delta 语义、
// 先汇总后裁剪的降采样与崩溃续跑、来源停用后的过期清理、容量与序列数上限、range 的分辨率、缺口、覆盖率与 P95 口径、
// storage 的真实字节、保留期预演与应用、按来源清除，以及预览的 2048 字节硬上限。时钟由测试注入，库建在临时目录。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { BUILTIN_TYPES } from '@coda-console/protocol/address';
import { definitionProblem, ownedProtocolsProblem } from '@coda-console/protocol/protocol';
import { manifestProblem, pointProblem } from '@coda-console/protocol/validate';
import * as main from '../../plugins/metrics/main.mjs';
import { openDb } from '../../plugins/metrics/lib/db.mjs';
import { buildPreviews, compactValue, PREVIEW_MAX_BYTES, previewBytes } from '../../plugins/metrics/lib/preview.mjs';
import { decodeSeriesId, encodeSeriesId, isCanonicalObjectId, normalizeObjectId, objectKeys, openStore, RANGE_MAX_BYTES, RANGE_MAX_POINTS } from '../../plugins/metrics/lib/store.mjs';

const DIR = new URL('../../plugins/metrics/', import.meta.url);
const MANIFEST = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(new URL('package.json', DIR), 'utf8')));
const [SOURCE, SERIES] = MANIFEST.contributes.protocols;
const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 0, 1);
const oid = name => createHash('md5').update(name).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, 'coda://machines/$1-$2-$3-$4-$5');
const MAC = { sourceId: 'mac', objectId: oid('mac-studio'), name: 'Mac Studio', sourceType: 'machine', intervalSeconds: 10 };
const NAS = { sourceId: 'nas', objectId: oid('nas-1'), name: 'NAS', sourceType: 'nas', intervalSeconds: 10 };

const sample = (kind, seriesId, observedAt, value, extra = {}) => ({ seriesId, name: seriesId, unit: kind === 'gauge' ? '%' : 'B', kind, observedAt, value, quality: 'ok', ...extra });
const gauge = (...args) => sample('gauge', ...args);
const counter = (...args) => sample('counter', ...args);
const delta = (...args) => sample('delta', ...args);
const fileBytes = path => statSync(path).size + statSync(`${path}-wal`).size;
// 缩短保留期：先预览，再带预览令牌应用。
const shorten = (store, proposal) => store.applyRetention({ ...proposal, previewToken: store.previewRetention(proposal).previewToken });
const valid = (operation, value) => assert.equal(pointProblem(SERIES.operations[operation].result, value, operation), null);

function setup(t, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'metrics-store-'));
  const ctx = { dir, clock: { t: T0 } };
  ctx.open = () => (ctx.store = openStore({ stateDir: dir, config, now: () => ctx.clock.t }));
  ctx.reopen = () => { ctx.store.close(); return ctx.open(); };
  ctx.all = (sql, ...params) => ctx.store.db.prepare(sql).all(...params).map(row => ({ ...row }));
  ctx.get = (sql, ...params) => ({ ...ctx.store.db.prepare(sql).get(...params) });
  ctx.count = table => ctx.get(`SELECT COUNT(*) AS n FROM ${table}`).n;
  ctx.open();
  t.after(() => { ctx.store.close(); rmSync(dir, { recursive: true, force: true }); });
  return ctx;
}

// 从 from 到 to（不含）每 step 毫秒采一批，时钟跟着走；every 毫秒跑一次 maintain。
function feed(ctx, source, from, to, step, batch, every = 0) {
  for (let at = from; at < to; at += step) {
    ctx.clock.t = at;
    ctx.store.ingest(source, batch(at));
    if (every && (at - from) % every === 0) ctx.store.maintain();
  }
}

test('manifest and both protocols pass the protocol schema; permissions, uses, configuration and views are as specified', () => {
  assert.equal(manifestProblem(MANIFEST, DIR.pathname), null);
  assert.equal(ownedProtocolsProblem(MANIFEST), null);
  for (const definition of MANIFEST.contributes.protocols) assert.equal(definitionProblem(definition, { namespace: 'metrics', where: definition.name }), null);
  assert.equal(MANIFEST.id, 'metrics');
  assert.equal(MANIFEST.name, '@coda-console/metrics');
  assert.deepEqual(MANIFEST.files, ['main.mjs', 'lib', 'view', '!view/*.ts', '!view/*.tsx']);
  assert.equal(MANIFEST.dependencies, undefined);
  assert.deepEqual([SOURCE.name, SERIES.name], ['metrics/source@1', 'metrics/series@1']);
  assert.deepEqual(SOURCE.capabilities, { collect: { title: SOURCE.capabilities.collect.title, read: true, operations: ['sample'], audiences: { plugin: {} } } });
  assert.equal(SOURCE.operations.sample.safe, true);
  assert.deepEqual(SERIES.capabilities.read, { title: SERIES.capabilities.read.title, read: true, operations: ['describe', 'range', 'storage'], audiences: { plugin: { sessions: true } } });
  assert.deepEqual(SERIES.capabilities.admin.operations, ['preview-retention', 'apply-retention', 'purge-source']);
  assert.deepEqual(SERIES.capabilities.admin.audiences, { plugin: {} });
  for (const op of ['describe', 'range', 'storage', 'preview-retention']) assert.equal(SERIES.operations[op].safe, true, op);
  for (const op of ['apply-retention', 'purge-source']) assert.equal(SERIES.operations[op].idempotent, true, op);
  assert.deepEqual(SERIES.resource, { columns: ['name', 'machineName', 'sourceCount', 'seriesCount'], symbol: 'chart.xyaxis.line' });
  assert.equal(SERIES.title, '观测存储');
  assert.deepEqual(MANIFEST.contributes.protocolImplementations, ['metrics/series@1']);
  assert.deepEqual(MANIFEST.uses, { 'metrics/source@1': ['collect'], 'metrics/series@1': ['read', 'admin'], 'coda/machine@1': ['read'] });
  const defaults = Object.fromEntries(Object.entries(MANIFEST.contributes.configuration.properties).map(([key, setting]) => [key, setting.default]));
  assert.deepEqual(defaults, { 'metrics.rawRetentionHours': 2, 'metrics.m1RetentionHours': 48, 'metrics.m15RetentionDays': 30, 'metrics.maxStorageMB': 128, 'metrics.maxSeries': 500, 'metrics.sampleIntervalSeconds': 10 });
  const view = { title: '观测存储', entry: 'view/index.html', icon: 'internaldrive', frame: 'document' };
  assert.deepEqual(MANIFEST.contributes.views, [{ id: 'storage', ...view }, { id: 'side', ...view, in: ['side'] }]);
  assert.deepEqual(MANIFEST.contributes.settingsFloat, { view: 'storage' });
  assert.ok(MANIFEST.engines.coda >= 102);
  assert.equal(typeof main.activate, 'function');
  // 来源的 sample 结果：合法的一批通过，类型、质量、非数值被拒。
  const result = SOURCE.operations.sample.result;
  const ok = { samples: [gauge('cpu', T0, 12.5, { overview: true, group: 'cpu' }), counter('rx', T0, 1e9, { resetToken: 'boot-1', reset: false }), delta('req', T0, 3, { bucketStartMs: T0 - MIN, bucketEndMs: T0 }), gauge('temp', T0, null, { quality: 'unsupported', error: '没有传感器' })] };
  assert.equal(pointProblem(result, ok, 'sample'), null);
  for (const bad of [{ kind: 'histogram' }, { quality: 'bad' }, { value: 'x' }, { observedAt: -1 }, { resetToken: 7 }, { reset: 'yes' }]) assert.notEqual(pointProblem(result, { samples: [{ ...ok.samples[0], ...bad }] }, 'sample'), null, JSON.stringify(bad));
});

test('gauge: replays are idempotent, the average is duration-weighted, raw P95 is the exact sample P95 and gaps show where samples stop', t => {
  const ctx = setup(t);
  const batch = [gauge('cpu', T0 + 10 * SEC, 10), gauge('cpu', T0 + 20 * SEC, 20), gauge('cpu', T0 + 50 * SEC, 50)].map(s => [s]);
  for (const b of batch) assert.equal(ctx.store.ingest(MAC, b).accepted, 1);
  for (const b of batch) assert.deepEqual(ctx.store.ingest(MAC, b), { accepted: 0, duplicates: 1, skipped: 0, rejected: 0, late: 0, errors: [] });
  assert.equal(ctx.count('raw'), 3);
  ctx.clock.t = T0 + 55 * SEC;
  const range = ctx.store.range({ seriesIds: ['mac/cpu'], from: T0, to: T0 + 55 * SEC });
  valid('range', range);
  const [series] = range.series;
  assert.equal(series.resolution, 'raw');
  assert.deepEqual(series.points.map(p => [p.at - T0, p.value, p.coveredMs]), [[10 * SEC, 10, 10 * SEC], [20 * SEC, 20, 10 * SEC], [50 * SEC, 50, 20 * SEC]]);
  // 覆盖 [0,10) [10,20) [30,50)：(10·10 + 20·10 + 50·20) / 40 = 32.5，而样本均值是 26.67。
  assert.deepEqual(series.stats, { min: 10, max: 50, avg: 32.5, avgBasis: 'duration', sum: null, count: 3, p95: 50, p95Basis: 'raw_samples' });
  assert.deepEqual(series.gaps, [{ from: T0 + 20 * SEC, to: T0 + 30 * SEC, reason: 'no_data' }]);
  assert.equal(series.coverageRatio, 40 / 55);
  // 1..100 打乱写入，精确的最近秩 P95 是 95。
  const values = Array.from({ length: 100 }, (_, i) => ((i * 37) % 100) + 1);
  for (const [i, v] of values.entries()) ctx.store.ingest(MAC, [gauge('load', T0 + HOUR + i * 10 * SEC, v)]);
  ctx.clock.t = T0 + HOUR + 1000 * SEC;
  const exact = ctx.store.range({ seriesIds: ['mac/load'], from: T0 + HOUR, to: T0 + HOUR + 1000 * SEC }).series[0];
  assert.deepEqual([exact.resolution, exact.stats.p95, exact.stats.min, exact.stats.max, exact.stats.count], ['raw', 95, 1, 100, 100]);
});

test('counter: rates from adjacent samples; a counter going back, an error and an over-long interval start a new segment with a gap and never a spike; replays change nothing', t => {
  const ctx = setup(t);
  const run = [
    counter('rx', T0 + 10 * SEC, 1000), counter('rx', T0 + 20 * SEC, 2000), counter('rx', T0 + 30 * SEC, 3000),
    counter('rx', T0 + 40 * SEC, 500), // 设备重启：回退
    counter('rx', T0 + 50 * SEC, 1500),
    counter('rx', T0 + 60 * SEC, null, { quality: 'error', error: '超时' }),
    counter('rx', T0 + 70 * SEC, 2500), counter('rx', T0 + 80 * SEC, 3500),
    counter('rx', T0 + 480 * SEC, 999_999), // 400 秒没采到：超过 max(300 s, 5 × 10 s)
    counter('rx', T0 + 490 * SEC, 1_000_999),
  ];
  for (const s of run) {
    ctx.store.ingest(MAC, [s]);
    if (s.quality === 'error') assert.match(ctx.get('SELECT last_error FROM sources').last_error, /超时/);
  }
  const rows = () => ctx.all('SELECT at, value, dur FROM raw ORDER BY at').map(r => [(r.at - T0) / SEC, r.value, r.dur / SEC]);
  const first = rows();
  assert.deepEqual(first, [[20, 100, 10], [30, 100, 10], [50, 100, 10], [80, 100, 10], [490, 100, 10]]);
  for (const s of run) ctx.store.ingest(MAC, [s]);
  assert.deepEqual(rows(), first);
  assert.deepEqual(ctx.get('SELECT value, at FROM baselines'), { value: 1_000_999, at: T0 + 490 * SEC });
  ctx.clock.t = T0 + 495 * SEC;
  const [series] = ctx.store.range({ seriesIds: ['mac/rx'], from: T0, to: T0 + 500 * SEC }).series;
  assert.equal(series.unit, 'B/s');
  assert.deepEqual(series.gaps.map(g => [(g.from - T0) / SEC, (g.to - T0) / SEC, g.reason]), [[0, 10, 'no_data'], [30, 40, 'reset'], [50, 70, 'no_data'], [80, 480, 'no_data']]);
  assert.deepEqual([series.stats.min, series.stats.max, series.stats.avgBasis], [100, 100, 'duration']);
  assert.equal(ctx.store.describe().series[0].unit, 'B/s');
});

test('counter: a bad sample keeps the baseline as a watermark, so replayed older samples stay blocked and the next later sample starts a clean segment', t => {
  const ctx = setup(t);
  ctx.store.ingest(MAC, [counter('rx', T0 + 10 * SEC, 1000)]);
  ctx.store.ingest(MAC, [counter('rx', T0 + 20 * SEC, 2000)]);
  assert.equal(ctx.store.ingest(MAC, [counter('rx', T0 + 30 * SEC, null, { quality: 'error', error: '超时' })]).skipped, 1);
  assert.deepEqual(ctx.get('SELECT value, at, valid FROM baselines'), { value: 2000, at: T0 + 30 * SEC, valid: 0 });
  // 重放坏样本之前的样本与坏样本本身：都当重放拦下，基线不动。
  assert.equal(ctx.store.ingest(MAC, [counter('rx', T0 + 10 * SEC, 1000)]).duplicates, 1);
  assert.equal(ctx.store.ingest(MAC, [counter('rx', T0 + 30 * SEC, null, { quality: 'error' })]).duplicates, 1);
  assert.equal(ctx.store.ingest(MAC, [counter('rx', T0 + 25 * SEC, null, { quality: 'error' })]).duplicates, 1);
  assert.deepEqual(ctx.get('SELECT at, valid FROM baselines'), { at: T0 + 30 * SEC, valid: 0 });
  // 坏样本之后第一个有效样本只开新段（不出跨坏样本的速率），再下一个才出点，且带着中断标记。
  ctx.store.ingest(MAC, [counter('rx', T0 + 40 * SEC, 100_000)]);
  ctx.store.ingest(MAC, [counter('rx', T0 + 50 * SEC, 101_000)]);
  assert.deepEqual(ctx.all('SELECT at, value, flag FROM raw ORDER BY at').map(r => [(r.at - T0) / SEC, r.value, r.flag]), [[20, 100, 0], [50, 100, 1]]);
});

test('delta: an explicit bucket reported again is corrected in place, not added; buckets roll up by sum, and a correction after rollup recomputes the bucket', t => {
  const ctx = setup(t);
  const bucket = (start, value) => delta('req', start + MIN, value, { bucketStartMs: start, bucketEndMs: start + MIN });
  assert.equal(ctx.store.ingest(MAC, [bucket(T0, 5)]).accepted, 1);
  assert.equal(ctx.store.ingest(MAC, [bucket(T0, 7)]).accepted, 1);
  assert.equal(ctx.store.ingest(MAC, [bucket(T0, 7)]).duplicates, 1);
  ctx.store.ingest(MAC, [bucket(T0 + MIN, 3), delta('req', T0 + 130 * SEC, 1)]);
  assert.deepEqual(ctx.all('SELECT at, value, dur FROM raw ORDER BY at').map(r => [(r.at - T0) / SEC, r.value, r.dur / SEC]), [[0, 7, 60], [60, 3, 60], [120, 1, 10]]);
  ctx.clock.t = T0 + 130 * SEC;
  const raw = ctx.store.range({ seriesIds: ['mac/req'], from: T0, to: T0 + 130 * SEC }).series[0];
  assert.deepEqual([raw.stats.sum, raw.stats.avg, raw.stats.avgBasis], [11, 11 / 3, 'sample']);
  ctx.store.ingest(MAC, [delta('req', T0 + 180 * SEC, 0)]); // 第 4 个原始点：3 个点的上限下只能用 1m
  ctx.clock.t = T0 + 10 * MIN;
  ctx.store.maintain();
  const rolled = () => ctx.store.range({ seriesIds: ['mac/req'], from: T0, to: T0 + 3 * MIN, maxPoints: 3 }).series[0];
  assert.equal(rolled().resolution, '1m');
  assert.deepEqual(rolled().points.map(p => p.value), [7, 3, 1]);
  assert.equal(rolled().stats.sum, 11);
  assert.equal(ctx.store.ingest(MAC, [bucket(T0 + MIN, 4)]).accepted, 1);
  assert.deepEqual(rolled().points.map(p => p.value), [7, 4, 1]);
  assert.deepEqual(ctx.get('SELECT sum, count FROM m1 WHERE start = ?', T0 + MIN), { sum: 4, count: 1 });
});

test('rollup writes buckets and the watermark in one transaction; a crash before pruning resumes cleanly and re-running a rollup never double counts', t => {
  const ctx = setup(t);
  feed(ctx, MAC, T0, T0 + 3 * HOUR, 10 * SEC, at => [gauge('cpu', at, Math.floor((at - T0) / MIN) % 60)]);
  ctx.clock.t = T0 + 3 * HOUR;
  // 汇总事务半路崩溃：桶与水位一起回滚。
  const setMeta = ctx.store.setMeta;
  ctx.store.setMeta = () => { throw new Error('crash'); };
  assert.throws(() => ctx.store.rollup(), /crash/);
  ctx.store.setMeta = setMeta;
  assert.deepEqual([ctx.count('m1'), ctx.store.meta('w1', 0)], [0, 0]);
  // 汇总提交后、裁剪前崩溃：重开后原始点一条不少，水位在，续跑只裁已汇总且过期的。
  // 序列的第一点没有前一点，按期望间隔覆盖 [T0 − 10 s, T0)：覆盖按区间交集拆，落在 T0 之前那一分钟（与那个 15 分钟）的只有覆盖、没有样本的桶里。
  assert.deepEqual(ctx.store.rollup(), { m1Buckets: 180, m15Buckets: 12 });
  ctx.reopen();
  assert.equal(ctx.count('raw'), 1080);
  assert.deepEqual([ctx.store.meta('w1'), ctx.store.meta('w15')], [T0 + 3 * HOUR - MIN, T0 + 2 * HOUR + 45 * MIN]);
  const buckets = ctx.all('SELECT * FROM m1 ORDER BY series, start');
  assert.deepEqual(buckets[0], { series: buckets[0].series, start: T0 - MIN, min: null, max: null, sum: 0, count: 0, covered: 10 * SEC, wsum: 0, gaps: 0, resets: 0 });
  assert.ok(buckets.slice(1).every(b => b.count === 6 && b.covered === MIN && b.sum === 6 * b.min && b.min === b.max));
  const result = ctx.store.maintain();
  assert.deepEqual(result.pruned, { rawPoints: 360, m1Buckets: 0, m15Buckets: 0 });
  assert.equal(ctx.get('SELECT MIN(at) AS at FROM raw').at, T0 + HOUR);
  assert.deepEqual(ctx.all('SELECT * FROM m1 ORDER BY series, start'), buckets);
  // 水位丢了也只是按桶整体重算：值不变、不累加。
  ctx.store.setMeta('w1', 0);
  ctx.store.setMeta('w15', 0);
  const m15 = ctx.all('SELECT * FROM m15 ORDER BY series, start');
  ctx.store.rollup();
  assert.deepEqual(ctx.all('SELECT * FROM m1 ORDER BY series, start'), buckets);
  assert.deepEqual(ctx.all('SELECT * FROM m15 ORDER BY series, start'), m15);
  assert.deepEqual(m15.map(b => b.count), [0, ...Array(11).fill(90)]);
  // 晚到的样本落进已汇总的分钟：重算那个桶；落在已裁掉的时段：丢弃。
  const minute = T0 + 2 * HOUR + 30 * MIN;
  assert.equal(ctx.store.ingest(MAC, [gauge('cpu', minute + 5 * SEC, 30)]).accepted, 1);
  assert.deepEqual(ctx.get('SELECT count, max FROM m1 WHERE start = ?', minute), { count: 7, max: 30 });
  assert.equal(ctx.get('SELECT count FROM m15 WHERE start = ?', minute).count, 91);
  assert.equal(ctx.store.ingest(MAC, [gauge('cpu', T0 + 5 * SEC, 1)]).late, 1);
});

test('pruning cuts raw points at whole minutes and 1m buckets at whole 15 minutes, so a late point never rebuilds a bucket from a partly pruned finer level', t => {
  const ctx = setup(t);
  feed(ctx, MAC, T0, T0 + 3 * HOUR, 10 * SEC, at => [gauge('cpu', at, 1)], HOUR);
  // 现在不在整分钟上：保留期的截断落在 T0 + 1h + 30s，裁剪退到整分钟 T0 + 1h。
  ctx.clock.t = T0 + 3 * HOUR + 30 * SEC;
  ctx.store.maintain();
  assert.deepEqual([ctx.store.meta('rawFloor'), ctx.get('SELECT MIN(at) AS at FROM raw').at], [T0 + HOUR, T0 + HOUR]);
  assert.equal(ctx.get('SELECT COUNT(*) AS n FROM raw WHERE at >= ? AND at < ?', T0 + HOUR, T0 + HOUR + MIN).n, 6);
  const accepted = ctx.store.ingest(MAC, [gauge('cpu', T0 + HOUR + 45 * SEC, 9)]);
  assert.equal(accepted.accepted, 1);
  assert.deepEqual(ctx.get('SELECT count, max FROM m1 WHERE start = ?', T0 + HOUR), { count: 7, max: 9 });
  assert.equal(ctx.get('SELECT count FROM m15 WHERE start = ?', T0 + HOUR).count, 91);
  // 再早一分钟的原始点已裁掉：晚到的点不接收，完整的汇总桶不被残缺重算。
  assert.equal(ctx.store.ingest(MAC, [gauge('cpu', T0 + HOUR - 15 * SEC, 9)]).late, 1);
  assert.deepEqual(ctx.get('SELECT count, max FROM m1 WHERE start = ?', T0 + HOUR - MIN), { count: 6, max: 1 });

  // 1 分钟桶保留 1 小时：截断 T0 + 2h + 0m30s 退到整 15 分钟 T0 + 2h，留下的每个 15 分钟都有完整的 15 个 1 分钟桶。
  shorten(ctx.store, { rawRetentionHours: 1, m1RetentionHours: 1 });
  assert.deepEqual([ctx.store.meta('m1Floor'), ctx.get('SELECT MIN(start) AS start FROM m1').start], [T0 + 2 * HOUR, T0 + 2 * HOUR]);
  assert.equal(ctx.get('SELECT COUNT(*) AS n FROM m1 WHERE start >= ? AND start < ?', T0 + 2 * HOUR, T0 + 2 * HOUR + 15 * MIN).n, 15);
});

test('after a source stops, expired rows are still rolled up and pruned on schedule', t => {
  const ctx = setup(t);
  feed(ctx, MAC, T0, T0 + HOUR, 10 * SEC, at => [gauge('cpu', at, 1)], 10 * MIN);
  ctx.clock.t = T0 + HOUR;
  ctx.store.maintain();
  ctx.clock.t = T0 + 3 * DAY;
  ctx.store.maintain();
  // 序列的第一点没有前一点，按期望间隔覆盖 [T0 − 10 s, T0)：覆盖按区间交集拆，落在 T0 之前那一分钟（与那个 15 分钟）的只有覆盖、没有样本的桶里。
  assert.deepEqual([ctx.count('raw'), ctx.count('m1'), ctx.count('m15')], [0, 0, 5]);
  assert.equal(ctx.get('SELECT SUM(count) AS n FROM m15').n, 360);
  const describe = ctx.store.describe();
  assert.deepEqual(describe.series[0].resolutions, ['15m']);
  assert.deepEqual([describe.series[0].earliestAt, describe.series[0].latestAt], [T0 - 15 * MIN, T0 + HOUR]);
  ctx.clock.t = T0 + 32 * DAY;
  ctx.store.maintain();
  assert.equal(ctx.count('m15'), 0);
});

test('capacity: new series past maxSeries are refused and recorded; past maxBytes the oldest data goes first and overBudget is set', t => {
  const ctx = setup(t, { maxSeries: 2 });
  const batch = at => ['a', 'b', 'c'].map(id => gauge(id, at, 1));
  const first = ctx.store.ingest(MAC, batch(T0 + 10 * SEC));
  assert.deepEqual([first.accepted, first.rejected, first.errors], [2, 1, [{ seriesId: 'c', code: 'max_series' }]]);
  assert.equal(ctx.store.ingest(MAC, batch(T0 + 20 * SEC)).accepted, 2);
  const storage = ctx.store.storage();
  assert.deepEqual([storage.budget.seriesCount, storage.budget.maxSeries], [2, 2]);
  assert.match(storage.budget.lastError, /max_series/);
  assert.match(storage.sources[0].lastError, /max_series/);
  assert.equal(ctx.count('series'), 2);

  // 按主库加 WAL 的真实文件字节裁剪，并用 incremental_vacuum 真正缩小文件。
  const big = setup(t, { maxBytes: 256 * 1024 });
  const ids = Array.from({ length: 20 }, (_, i) => `s${i}`);
  feed(big, MAC, T0, T0 + 2 * HOUR, 10 * SEC, at => ids.map(id => gauge(id, at, at % 97)));
  big.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const before = big.store.storage(), path = before.path;
  assert.ok(fileBytes(path) > 256 * 1024);
  const { budget } = big.store.maintain();
  assert.deepEqual([budget.overBudget, budget.deleted > 0], [false, true]);
  // 报告的是写完状态、截断 WAL 之后的最终落盘字节。
  assert.deepEqual([budget.bytes, statSync(`${path}-wal`).size], [fileBytes(path), 0]);
  assert.ok(fileBytes(path) <= 256 * 1024, String(fileBytes(path)));
  assert.ok(statSync(path).size < before.dbBytes);
  const after = big.store.storage();
  assert.deepEqual([after.budget.overBudget, after.budget.maxBytes], [false, 256 * 1024]);
  assert.match(after.budget.lastError, /over_budget/);
  assert.ok(after.windows.raw.earliestAt > before.windows.raw.earliestAt);
  assert.equal(after.windows.raw.latestAt, before.windows.raw.latestAt);
  assert.equal(big.store.ingest(MAC, ids.map(id => gauge(id, T0 + 2 * HOUR, 1))).accepted, 20);

  // 历史删光了文件仍超预算：保持 overBudget，拒收新写入。
  const tiny = setup(t, { maxBytes: 4096 });
  tiny.store.ingest(MAC, [gauge('cpu', T0 + 10 * SEC, 1)]);
  assert.equal(tiny.store.maintain().budget.overBudget, true);
  assert.deepEqual([tiny.count('raw'), tiny.store.storage().budget.overBudget], [0, true]);
  assert.match(tiny.store.status.lastError, /仍超出预算，暂停写入/);
  assert.match(tiny.store.maintain().budget.overBudget && tiny.store.status.lastError, /已无可删的历史/);
  const refused = tiny.store.ingest(MAC, [gauge('cpu', T0 + 20 * SEC, 1)]);
  assert.deepEqual([refused.accepted, refused.errors], [0, [{ seriesId: 'cpu', code: 'over_budget' }]]);
  assert.equal(tiny.count('raw'), 0);
  // 超预算期间预览缓存也不扩。
  tiny.store.refreshPreviews();
  assert.equal(tiny.count('previews'), 0);
  const final = tiny.store.maintain().budget;
  assert.deepEqual([final.overBudget, final.bytes, tiny.store.status.overBudget], [true, fileBytes(tiny.store.path), true]);
});

test('status.updatedAt advances only when a status field actually changes, not on quiet maintenance ticks', t => {
  const ctx = setup(t);
  ctx.store.ingest(MAC, [gauge('cpu', T0 + 10 * SEC, 1)]);
  const record = () => ctx.store.record({ name: '观测存储', machineName: 'Mac Studio' });
  // 未超预算的多次维护：状态零变化，updatedAt 不推进，构造出的发现记录内容也不变。
  ctx.clock.t = T0 + MIN;
  const initial = [ctx.store.status, record()];
  for (let i = 1; i <= 3; i++) {
    ctx.clock.t = T0 + (i + 1) * MIN;
    ctx.store.maintain();
    assert.deepEqual([ctx.store.status, record()], initial);
  }
  // lastError 真正变化才推进时间；同样的值再写不推进。
  ctx.clock.t = T0 + 5 * MIN;
  ctx.store.setStatus({ lastError: 'max_series：超限' });
  assert.equal(ctx.store.status.updatedAt, T0 + 5 * MIN);
  const withError = ctx.store.status;
  ctx.clock.t = T0 + 6 * MIN;
  ctx.store.maintain();
  ctx.store.setStatus({ lastError: 'max_series：超限' });
  assert.deepEqual(ctx.store.status, withError);
  // 进入 overBudget 推进时间；之后状态不再变时维护不推进。
  ctx.clock.t = T0 + 7 * MIN;
  ctx.store.configure({ maxBytes: 4096 });
  assert.equal(ctx.store.maintain().budget.overBudget, true);
  assert.deepEqual([ctx.store.status.overBudget, ctx.store.status.updatedAt], [true, T0 + 7 * MIN]);
  ctx.clock.t = T0 + 8 * MIN;
  ctx.store.maintain();
  const steady = ctx.store.status;
  ctx.clock.t = T0 + 9 * MIN;
  ctx.store.maintain();
  assert.deepEqual(ctx.store.status, steady);
  // 退出 overBudget 也推进时间。
  ctx.store.configure({ maxBytes: 64 * 1024 * 1024 });
  ctx.clock.t = T0 + 10 * MIN;
  assert.equal(ctx.store.maintain().budget.overBudget, false);
  assert.deepEqual([ctx.store.status.overBudget, ctx.store.status.updatedAt], [false, T0 + 10 * MIN]);
});

test('range picks raw, 1m or 15m from the window and maxPoints, reports gaps and coverage, gives P95 only at raw precision, and bounds queries', t => {
  const ctx = setup(t);
  const SLOW = { ...MAC, intervalSeconds: 60 };
  const outage = [T0 + 30 * HOUR, T0 + 32 * HOUR];
  feed(ctx, SLOW, T0, T0 + 3 * DAY, MIN, at => (at >= outage[0] && at < outage[1] ? [] : [gauge('cpu', at, (at / MIN) % 10)]), HOUR);
  const now = ctx.clock.t = T0 + 3 * DAY;
  ctx.store.maintain();
  const query = (from, extra = {}) => ctx.store.range({ seriesIds: ['mac/cpu'], from, to: now, ...extra }).series[0];
  const hour = query(now - HOUR);
  assert.deepEqual([hour.resolution, hour.points.length, hour.stats.p95Basis, hour.stats.p95], ['raw', 60, 'raw_samples', 9]);
  const six = query(now - 6 * HOUR);
  assert.deepEqual([six.resolution, six.points.length, six.stats.p95, six.stats.p95Basis, six.stats.min, six.stats.max], ['1m', 360, null, 'unavailable_at_rollup', 0, 9]);
  // 每分钟整点采一次：now − 1 分钟那一点覆盖的是它之前那一分钟，最后一分钟 [now − 1 min, now) 还没有点覆盖。
  // 那一分钟有样本、没覆盖，按 no_data 报出来，与覆盖率一致。
  assert.equal(six.coverageRatio, 359 / 360);
  assert.deepEqual(six.gaps, [{ from: now - MIN, to: now, reason: 'no_data' }]);
  const all = query(T0);
  assert.deepEqual([all.resolution, all.stepMs, all.points.length], ['15m', 15 * MIN, 280]);
  // 恢复后的第一个 15 分钟桶里那个点记着前面的中断，桶内标记单独上报；那一点按 2 × 期望间隔向前覆盖 [恢复 − 2 min, 恢复)，
  // 落进中断末尾那个 15 分钟桶，所以那个桶不算 no_data。
  assert.deepEqual(all.gaps, [{ from: outage[0], to: outage[1] - 15 * MIN, reason: 'no_data' }, { from: outage[1], to: outage[1] + 15 * MIN, reason: 'interrupted' }]);
  assert.deepEqual([all.effectiveFrom, all.effectiveTo], [T0, now]);
  assert.ok(all.coverageRatio > 0.95 && all.coverageRatio < 0.99, String(all.coverageRatio));
  assert.deepEqual([all.stats.p95, all.stats.p95Basis, all.stats.avgBasis], [null, 'unavailable_at_rollup', 'duration']);
  assert.equal(query(now - HOUR, { maxPoints: 30 }).resolution, '15m');
  assert.equal(query(now - HOUR, { maxPoints: 60 }).resolution, 'raw');
  // 对齐后的桶数也不能超：[now − 6h − 30s, now − 30s) 对齐到分钟是 361 个桶。
  const shifted = (maxPoints) => ctx.store.range({ seriesIds: ['mac/cpu'], from: now - 6 * HOUR - 30 * SEC, to: now - 30 * SEC, maxPoints }).series[0];
  assert.deepEqual([shifted(360).resolution, shifted(360).points.length], ['15m', 25]);
  const minute = shifted(361);
  assert.deepEqual([minute.resolution, minute.points.length, minute.effectiveFrom, minute.effectiveTo], ['1m', 361, now - 6 * HOUR - MIN, now]);
  assert.equal(minute.coverageRatio, minute.points.reduce((sum, p) => sum + p.coveredMs, 0) / (minute.effectiveTo - minute.effectiveFrom));
  // 未汇总的最近几分钟由原始点现算，1m 结果一直接到现在。
  assert.equal(six.points.at(-1).at, now - MIN);
  const both = ctx.store.range({ seriesIds: ['mac/cpu', 'mac/nope'], from: now - HOUR, to: now });
  assert.deepEqual([both.series.length, both.missing], [1, ['mac/nope']]);
  valid('range', both);
  assert.throws(() => ctx.store.range({ seriesIds: ['mac/cpu'], from: now, to: now }), { code: 'invalid_input' });
  assert.throws(() => ctx.store.range({ seriesIds: ['mac/cpu'], from: now - 401 * DAY, to: now }), { code: 'invalid_input' });
  assert.throws(() => ctx.store.range({ seriesIds: Array.from({ length: 51 }, (_, i) => `x/${i}`), from: now - HOUR, to: now }), { code: 'invalid_input' });
  assert.throws(() => ctx.store.range({ seriesIds: ['mac/cpu'], from: now - 30 * DAY, to: now, maxPoints: 100 }), { code: 'too_many_points' });
});

test('range never returns more than maxPoints: raw is counted for real, so samples denser than declared fall back to 1m', t => {
  const ctx = setup(t);
  const DECLARED = { ...MAC, intervalSeconds: 60 };
  feed(ctx, DECLARED, T0, T0 + HOUR, 10 * SEC, at => [gauge('cpu', at, 1)]);
  const now = ctx.clock.t = T0 + HOUR;
  const query = maxPoints => ctx.store.range({ seriesIds: ['mac/cpu'], from: now - HOUR, to: now, maxPoints }).series[0];
  assert.deepEqual([query(100).resolution, query(100).points.length], ['1m', 60]);
  assert.deepEqual([query(360).resolution, query(360).points.length], ['raw', 360]);
  for (const maxPoints of [4, 59, 60, 359, 360]) assert.ok(query(maxPoints).points.length <= maxPoints, String(maxPoints));
});

test('rolled-up buckets keep interruptions and counter resets inside them, and range reports them as gaps of the bucket', t => {
  const ctx = setup(t);
  for (let at = T0; at < T0 + 10 * MIN; at += 10 * SEC) {
    ctx.clock.t = at;
    const skip = at === T0 + 2 * MIN + 10 * SEC || at === T0 + 2 * MIN + 20 * SEC;
    const value = at < T0 + 5 * MIN + 20 * SEC ? (at - T0) / SEC : (at - T0) / SEC - 300; // 5:20 起计数回退
    ctx.store.ingest(MAC, [...(skip ? [] : [gauge('cpu', at, 1)]), counter('rx', at, value)]);
  }
  ctx.clock.t = T0 + 15 * MIN;
  const raw = ctx.store.range({ seriesIds: ['mac/cpu', 'mac/rx'], from: T0, to: T0 + 9 * MIN + 55 * SEC }).series;
  assert.deepEqual(raw[0].gaps, [{ from: T0 + 2 * MIN, to: T0 + 2 * MIN + 10 * SEC, reason: 'no_data' }]);
  assert.deepEqual(raw[1].gaps, [{ from: T0 + 5 * MIN + 10 * SEC, to: T0 + 5 * MIN + 20 * SEC, reason: 'reset' }]);
  ctx.store.maintain();
  assert.deepEqual(ctx.all('SELECT start, gaps, resets FROM m1 WHERE gaps > 0 OR resets > 0 ORDER BY start'), [{ start: T0 + 2 * MIN, gaps: 1, resets: 0 }, { start: T0 + 5 * MIN, gaps: 0, resets: 1 }]);
  const [cpu, rx] = ctx.store.range({ seriesIds: ['mac/cpu', 'mac/rx'], from: T0 + 30 * SEC, to: T0 + 15 * MIN, maxPoints: 15 }).series;
  assert.deepEqual([cpu.resolution, cpu.effectiveFrom, cpu.effectiveTo], ['1m', T0, T0 + 15 * MIN]);
  assert.deepEqual(cpu.gaps, [{ from: T0 + 2 * MIN, to: T0 + 3 * MIN, reason: 'interrupted' }, { from: T0 + 10 * MIN, to: T0 + 15 * MIN, reason: 'no_data' }]);
  assert.deepEqual(rx.gaps, [{ from: T0 + 5 * MIN, to: T0 + 6 * MIN, reason: 'reset' }, { from: T0 + 10 * MIN, to: T0 + 15 * MIN, reason: 'no_data' }]);
  assert.equal(cpu.coverageRatio, cpu.points.reduce((sum, p) => sum + p.coveredMs, 0) / (15 * MIN));
  // 再汇总进 15 分钟桶，标记不丢。
  ctx.clock.t = T0 + 30 * MIN;
  ctx.store.maintain();
  assert.deepEqual(ctx.all('SELECT gaps, resets FROM m15 WHERE count > 0 ORDER BY series'), [{ gaps: 1, resets: 0 }, { gaps: 0, resets: 1 }]);
  const coarse = ctx.store.range({ seriesIds: ['mac/rx'], from: T0, to: T0 + 15 * MIN, maxPoints: 1 }).series[0];
  assert.deepEqual([coarse.resolution, coarse.gaps], ['15m', [{ from: T0, to: T0 + 15 * MIN, reason: 'reset' }]]);
});

test('range only refuses when a series really has to fall back to 15m and that is still too many points', t => {
  const ctx = setup(t);
  const now = ctx.clock.t = T0 + 3 * HOUR;
  for (const ago of [80, 40, 10]) ctx.store.ingest(MAC, [gauge('cpu', now - ago * MIN, ago)]);
  // 90 分钟窗口对齐到 15 分钟是 6 个桶，超过 5；但原始点只有 3 个，用 raw 就够。
  const sparse = ctx.store.range({ seriesIds: ['mac/cpu'], from: now - 90 * MIN, to: now, maxPoints: 5 }).series[0];
  assert.deepEqual([sparse.resolution, sparse.points.map(p => p.value)], ['raw', [80, 40, 10]]);
  assert.throws(() => ctx.store.range({ seriesIds: ['mac/cpu'], from: now - 30 * DAY, to: now, maxPoints: 100 }), { code: 'too_many_points' });
});

test('bucket markers are reported even right after an empty bucket, and the open bucket is read only up to effectiveTo', t => {
  const ctx = setup(t);
  for (let at = T0; at < T0 + 5 * MIN + 30 * SEC; at += 10 * SEC) {
    ctx.clock.t = at;
    const batch = [gauge('cpu', at, 1)];
    if (at < T0 + 3 * MIN) batch.push(counter('rx', at, (at - T0) / SEC + 1000));
    else if (at >= T0 + 4 * MIN) batch.push(counter('rx', at, (at - T0) / SEC)); // 第 3 分钟没采到，回来时计数已回退
    ctx.store.ingest(MAC, batch);
  }
  ctx.clock.t = T0 + 5 * MIN + 30 * SEC;
  ctx.store.ingest(MAC, [gauge('cpu', T0 + 5 * MIN + 50 * SEC, 99)]); // 时钟偏快的来源：时间戳在现在之后
  ctx.store.maintain();
  const [cpu, rx] = ctx.store.range({ seriesIds: ['mac/cpu', 'mac/rx'], from: T0, to: T0 + 10 * MIN, maxPoints: 10 }).series;
  assert.deepEqual([rx.resolution, rx.gaps], ['1m', [{ from: T0 + 3 * MIN, to: T0 + 4 * MIN, reason: 'no_data' }, { from: T0 + 4 * MIN, to: T0 + 5 * MIN, reason: 'reset' }]]);
  assert.deepEqual([cpu.resolution, cpu.effectiveTo, cpu.points.at(-1).at, cpu.points.at(-1).count, cpu.points.at(-1).max, cpu.stats.count], ['1m', T0 + 5 * MIN + 30 * SEC, T0 + 5 * MIN, 3, 1, 33]);
});

test('global series IDs encode source and series reversibly, so slashes in either never collide', t => {
  const ctx = setup(t);
  ctx.store.ingest({ ...MAC, sourceId: 'a/b', objectId: oid('x') }, [gauge('c', T0 + 10 * SEC, 1)]);
  ctx.store.ingest({ ...MAC, sourceId: 'a', objectId: oid('y') }, [gauge('b/c', T0 + 10 * SEC, 2)]);
  const ids = ctx.store.describe().series.map(s => s.seriesId);
  assert.deepEqual(ids, ['a%2Fb/c', 'a/b%2Fc']);
  assert.deepEqual(ids.map(decodeSeriesId), [{ sourceId: 'a/b', seriesId: 'c' }, { sourceId: 'a', seriesId: 'b/c' }]);
  assert.equal(encodeSeriesId('100%/x', 'y%2F'), '100%25%2Fx/y%252F');
  assert.deepEqual(decodeSeriesId(encodeSeriesId('100%/x', 'y%2F')), { sourceId: '100%/x', seriesId: 'y%2F' });
  ctx.clock.t = T0 + 20 * SEC;
  const range = ctx.store.range({ seriesIds: [...ids, 'a/b/c', '%E0/x'], from: T0, to: T0 + 20 * SEC });
  assert.deepEqual(range.series.map(s => [s.seriesId, s.points[0].value]), [['a%2Fb/c', 1], ['a/b%2Fc', 2]]);
  assert.deepEqual(range.missing, ['a/b/c', '%E0/x']);
  ctx.store.refreshPreviews();
  assert.deepEqual(ctx.store.record({ name: 'x', machineName: 'm' }).previews.items.map(i => i.seriesId).sort(), ['a%2Fb/c', 'a/b%2Fc']);
});

test('describe pages through the catalog and filters by source and object', t => {
  const ctx = setup(t);
  ctx.store.ingest(MAC, ['a', 'b', 'c'].map(id => gauge(id, T0 + SEC, 1, { group: 'cpu', overview: id === 'a' })));
  ctx.store.ingest(NAS, [counter('disk', T0 + SEC, 5)]);
  const first = ctx.store.describe({ limit: 2 });
  valid('describe', first);
  assert.deepEqual(first.series.map(s => s.seriesId), ['mac/a', 'mac/b']);
  const second = ctx.store.describe({ limit: 2, cursor: first.nextCursor });
  assert.deepEqual([second.series.map(s => s.seriesId), second.nextCursor], [['mac/c', 'nas/disk'], null]);
  assert.deepEqual(ctx.store.describe({ objectId: oid('nas-1') }).series.map(s => [s.seriesId, s.kind, s.resolutions, s.earliestAt]), [['nas/disk', 'counter', [], null]]);
  assert.deepEqual(ctx.store.describe({ sourceId: 'mac' }).series.map(s => [s.overview, s.group, s.expectedIntervalMs]), [[true, 'cpu', 10 * SEC], [false, 'cpu', 10 * SEC], [false, 'cpu', 10 * SEC]]);
  assert.throws(() => ctx.store.describe({ cursor: 'x' }), { code: 'invalid_input' });
});

test('storage reports the real absolute path, file, WAL and SHM bytes, reclaimable freelist bytes, windows and per-source estimates', t => {
  const ctx = setup(t);
  feed(ctx, MAC, T0, T0 + 3 * HOUR, 10 * SEC, at => [gauge('cpu', at, 1), counter('rx', at, at)], HOUR);
  feed(ctx, NAS, T0 + 3 * HOUR, T0 + 3 * HOUR + 10 * MIN, 10 * SEC, at => [gauge('disk', at, 1)]);
  ctx.store.maintain();
  const storage = ctx.store.storage();
  valid('storage', storage);
  assert.ok(isAbsolute(storage.path));
  assert.equal(storage.path, join(ctx.dir, 'metrics.sqlite'));
  assert.equal(storage.dbBytes, statSync(storage.path).size);
  assert.equal(storage.walBytes, statSync(`${storage.path}-wal`).size);
  assert.equal(storage.shmBytes, statSync(`${storage.path}-shm`).size);
  assert.equal(storage.totalBytes, storage.dbBytes + storage.walBytes + storage.shmBytes);
  const pages = ctx.get('PRAGMA page_size').page_size, freelist = ctx.get('PRAGMA freelist_count').freelist_count;
  assert.equal(storage.reclaimableBytes, pages * freelist);
  assert.deepEqual(storage.retention, { rawRetentionHours: 2, m1RetentionHours: 48, m15RetentionDays: 30 });
  // 序列的第一点没有前一点，按期望间隔覆盖 [T0 − 10 s, T0)：覆盖按区间交集拆，落在 T0 之前那一分钟（与那个 15 分钟）的只有覆盖、没有样本的桶里。
  assert.deepEqual([storage.windows.raw.retentionMs, storage.windows.m1.earliestAt, storage.windows.m15.earliestAt], [2 * HOUR, T0 - MIN, T0 - 15 * MIN]);
  const [mac, nas] = storage.sources;
  assert.deepEqual([mac.sourceId, mac.sourceName, mac.seriesCount, mac.earliestAt, nas.sourceId, nas.rawPoints, nas.m1Buckets], ['mac', 'Mac Studio', 2, T0 - 15 * MIN, 'nas', 60, 9]);
  assert.equal(mac.rawPoints, ctx.get("SELECT COUNT(*) AS n FROM raw JOIN series s ON s.id = raw.series WHERE s.source_id = 'mac'").n);
  assert.ok(mac.estimatedBytes > nas.estimatedBytes && nas.estimatedBytes > 0);
  assert.ok(mac.estimatedBytes + nas.estimatedBytes <= storage.usedBytes);
  assert.deepEqual([mac.lastWriteAt, nas.lastWriteAt], [T0 + 3 * HOUR - 10 * SEC, T0 + 3 * HOUR + 10 * MIN - 10 * SEC]);
});

test('preview-retention counts exactly what apply-retention deletes; apply is idempotent and invalid retention is refused', t => {
  const ctx = setup(t);
  feed(ctx, MAC, T0, T0 + 3 * HOUR, 10 * SEC, at => [gauge('cpu', at, 1)], HOUR);
  ctx.clock.t = T0 + 3 * HOUR;
  ctx.store.maintain();
  const raw = ctx.count('raw');
  const preview = ctx.store.previewRetention({ rawRetentionHours: 1, m1RetentionHours: 2 });
  valid('preview-retention', preview);
  const now = ctx.clock.t;
  assert.deepEqual(preview.cutoffs, { raw: now - HOUR, m1: now - 2 * HOUR, m15: now - 30 * DAY });
  // 最早留存的是实际还在的数据（15 分钟桶从第一点覆盖到的 T0 − 15 分钟那个桶起都在），不是理论上的 now − 30 天。
  assert.equal(preview.earliestKeptAt, T0 - 15 * MIN);
  // 1 分钟桶多一个：第一点覆盖到的 T0 之前那一分钟。
  assert.deepEqual(preview.affected, { rawPoints: 360, m1Buckets: 61, m15Buckets: 0 });
  assert.deepEqual(preview.sources, [{ sourceId: 'mac', sourceName: 'Mac Studio', rawPoints: 360, m1Buckets: 61, m15Buckets: 0 }]);
  assert.equal(ctx.count('raw'), raw);
  const applied = ctx.store.applyRetention({ rawRetentionHours: 1, m1RetentionHours: 2, previewToken: preview.previewToken });
  valid('apply-retention', applied);
  assert.deepEqual(applied.deleted, preview.affected);
  assert.deepEqual(applied.retention, { rawRetentionHours: 1, m1RetentionHours: 2, m15RetentionDays: 30 });
  assert.equal(applied.after.walBytes, 0);
  assert.ok(applied.after.reclaimableBytes >= applied.before.reclaimableBytes);
  assert.deepEqual(ctx.store.applyRetention({ rawRetentionHours: 1, m1RetentionHours: 2 }).deleted, { rawPoints: 0, m1Buckets: 0, m15Buckets: 0 });
  assert.equal(ctx.store.storage().retention.rawRetentionHours, 1);
  assert.throws(() => ctx.store.previewRetention({ rawRetentionHours: 3 }), { code: 'invalid_input' });
  assert.throws(() => ctx.store.applyRetention({ m15RetentionDays: 0 }), { code: 'invalid_input' });
});

test('preview-retention also counts buckets apply-retention rolls up and deletes at once; the applied policy is persisted only on commit and survives a restart', t => {
  const ctx = setup(t);
  // 一直没跑过维护：应用时先从原始点汇总出 1 分钟桶，其中早于新保留期的随即被删，预演须一并算上。
  feed(ctx, MAC, T0, T0 + 3 * HOUR, 10 * SEC, at => [gauge('cpu', at, 1)]);
  ctx.clock.t = T0 + 3 * HOUR;
  const proposal = { rawRetentionHours: 1, m1RetentionHours: 2 };
  const preview = ctx.store.previewRetention(proposal);
  // 1 分钟桶多一个：第一点覆盖到的 T0 之前那一分钟。
  assert.deepEqual(preview.affected, { rawPoints: 720, m1Buckets: 61, m15Buckets: 0 });
  assert.deepEqual([ctx.count('m1'), ctx.store.meta('w1', 0)], [0, 0]);
  // 事务半路失败：策略表、数据与内存里的策略都不变。
  const setMeta = ctx.store.setMeta;
  ctx.store.setMeta = () => { throw new Error('crash'); };
  assert.throws(() => ctx.store.applyRetention({ ...proposal, previewToken: preview.previewToken }), /crash/);
  ctx.store.setMeta = setMeta;
  assert.deepEqual([ctx.count('retention_policy'), ctx.count('raw'), ctx.count('m1'), ctx.store.storage().retention.rawRetentionHours], [0, 1080, 0, 2]);
  const applied = ctx.store.applyRetention({ ...proposal, previewToken: preview.previewToken });
  assert.deepEqual(applied.deleted, preview.affected);
  // 重开（配置给的是默认值）：以持久化的策略为准。
  ctx.store.close();
  const reopened = openStore({ stateDir: ctx.dir, config: { rawRetentionHours: 2, m1RetentionHours: 48, m15RetentionDays: 30 }, now: () => ctx.clock.t });
  ctx.store = reopened;
  assert.deepEqual(reopened.storage().retention, { rawRetentionHours: 1, m1RetentionHours: 2, m15RetentionDays: 30 });
  assert.deepEqual(reopened.previewRetention({}).affected, { rawPoints: 0, m1Buckets: 0, m15Buckets: 0 });
});

test('purge-source clears raw points, whole expired buckets, baselines and preview cache before a fixed cutoff, is idempotent and keeps other sources', t => {
  const ctx = setup(t);
  feed(ctx, MAC, T0, T0 + 3 * HOUR, 10 * SEC, at => [gauge('cpu', at, 1, { overview: true }), counter('rx', at, at / 1000)], HOUR);
  feed(ctx, NAS, T0, T0 + 10 * MIN, 10 * SEC, at => [gauge('disk', at, 2)]);
  ctx.clock.t = T0 + 3 * HOUR;
  ctx.store.maintain();
  ctx.store.refreshPreviews();
  const nasBefore = ctx.all("SELECT * FROM raw JOIN series s ON s.id = raw.series WHERE s.source_id = 'nas'").length;
  const beforeAt = ctx.clock.t - HOUR - 30 * SEC;
  const keptRaw = ctx.get("SELECT COUNT(*) AS n FROM raw WHERE series IN (SELECT id FROM series WHERE source_id = 'mac') AND at >= ?", beforeAt).n;
  const result = ctx.store.purgeSource({ sourceId: 'mac', beforeAt });
  valid('purge-source', result);
  const mac = "series IN (SELECT id FROM series WHERE source_id = 'mac')";
  assert.equal(ctx.get(`SELECT COUNT(*) AS n FROM raw WHERE ${mac} AND at < ?`, beforeAt).n, 0);
  assert.equal(ctx.get(`SELECT COUNT(*) AS n FROM m1 WHERE ${mac} AND start < ?`, beforeAt - 30 * SEC).n, 0);
  // 跨截止时刻的 1 分钟桶与 15 分钟桶整桶保留、不重算；它们之前的数据各档都已清除。
  assert.deepEqual(ctx.all(`SELECT count FROM m1 WHERE ${mac} AND start = ?`, beforeAt - 30 * SEC).map(r => r.count), [6, 6]);
  const effective = beforeAt - 14 * MIN - 30 * SEC;
  assert.equal(result.effectiveBeforeAt, effective);
  assert.deepEqual(ctx.all(`SELECT start, count FROM m15 WHERE ${mac} AND start < ?`, beforeAt), [{ start: effective, count: 90 }, { start: effective, count: 90 }]);
  for (const [table, column] of [['raw', 'at'], ['m1', 'start'], ['m15', 'start']]) assert.equal(ctx.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${mac} AND ${column} < ?`, effective).n, 0, table);
  assert.equal(ctx.get(`SELECT COUNT(*) AS n FROM raw WHERE ${mac} AND at >= ?`, beforeAt).n, keptRaw);
  assert.equal(result.deleted.previews, 1);
  assert.deepEqual(ctx.all('SELECT source_id FROM previews').map(r => r.source_id), ['nas']);
  assert.equal(result.deletedPoints, result.deleted.rawPoints + result.deleted.m1Buckets + result.deleted.m15Buckets);
  assert.ok(result.deleted.rawPoints > 0 && result.deleted.m15Buckets > 0 && result.deleted.baselines === 0);
  assert.equal(result.reclaimableBytes, result.after.reclaimableBytes);
  assert.ok(result.after.reclaimableBytes > result.before.reclaimableBytes);
  assert.equal(ctx.all("SELECT * FROM raw JOIN series s ON s.id = raw.series WHERE s.source_id = 'nas'").length, nasBefore);
  const again = ctx.store.purgeSource({ sourceId: 'mac', beforeAt });
  assert.deepEqual(again.deleted, { rawPoints: 0, m1Buckets: 0, m15Buckets: 0, baselines: 0, previews: 0, series: 0 });
  // 截止之前迟到的样本不再写入，之后的照常。
  const late = ctx.store.ingest(MAC, [gauge('cpu', beforeAt - 10 * SEC, 9)]);
  assert.deepEqual([late.rejected, late.errors[0].code], [1, 'purged']);
  assert.equal(ctx.store.ingest(MAC, [gauge('cpu', ctx.clock.t + 10 * SEC, 9)]).accepted, 1);
  // 清到现在：基线随之删除，没有数据的序列移出目录。
  ctx.clock.t += 20 * SEC;
  const all = ctx.store.purgeSource({ sourceId: 'mac', beforeAt: ctx.clock.t });
  assert.deepEqual([all.deleted.baselines, all.deleted.series], [1, 2]);
  assert.deepEqual(ctx.store.describe({ sourceId: 'mac' }).series, []);
  assert.throws(() => ctx.store.purgeSource({ sourceId: 'mac', beforeAt: ctx.clock.t + 1 }), { code: 'invalid_input' });
  assert.throws(() => ctx.store.purgeSource({ sourceId: 'ghost', beforeAt: T0 }), { code: 'not_found' });
});

test('after purge-source, late points into a minute or 15 minutes whose finer level that source no longer has in full do not rebuild the kept boundary buckets', t => {
  const ctx = setup(t);
  feed(ctx, MAC, T0, T0 + 3 * HOUR, 10 * SEC, at => [gauge('cpu', at, 1)], HOUR);
  ctx.clock.t = T0 + 3 * HOUR;
  ctx.store.maintain();
  const beforeAt = T0 + HOUR + 46 * MIN + 30 * SEC;
  ctx.store.purgeSource({ sourceId: 'mac', beforeAt });
  const m1 = start => ctx.get('SELECT count, max FROM m1 WHERE start = ?', start), m15 = start => ctx.get('SELECT count, max FROM m15 WHERE start = ?', start);
  assert.deepEqual([m1(T0 + HOUR + 46 * MIN), m15(T0 + HOUR + 45 * MIN)], [{ count: 6, max: 1 }, { count: 90, max: 1 }]);
  // 跨界的那一分钟原始点已不完整；跨界的那 15 分钟里 1 分钟桶已不完整：落进去的晚到点都不收。
  assert.equal(ctx.store.ingest(MAC, [gauge('cpu', beforeAt + 5 * SEC, 9)]).late, 1);
  assert.equal(ctx.store.ingest(MAC, [gauge('cpu', T0 + HOUR + 50 * MIN + 5 * SEC, 9)]).late, 1);
  assert.deepEqual([m1(T0 + HOUR + 46 * MIN), m1(T0 + HOUR + 50 * MIN), m15(T0 + HOUR + 45 * MIN)], [{ count: 6, max: 1 }, { count: 6, max: 1 }, { count: 90, max: 1 }]);
  // 跨界的 15 分钟之后细档完整，照常重算。
  assert.equal(ctx.store.ingest(MAC, [gauge('cpu', T0 + 2 * HOUR + 5 * SEC, 9)]).accepted, 1);
  assert.deepEqual([m1(T0 + 2 * HOUR), m15(T0 + 2 * HOUR)], [{ count: 7, max: 9 }, { count: 91, max: 9 }]);
});

test('purge-source never rebuilds a boundary bucket from an already pruned finer level, so observations at or after beforeAt survive', t => {
  const ctx = setup(t);
  feed(ctx, { ...MAC, intervalSeconds: 60 }, T0, T0 + HOUR, MIN, at => [gauge('cpu', at, 1)]);
  ctx.clock.t = T0 + 3 * DAY;
  ctx.store.maintain();
  // 第一点按期望间隔 60 s 覆盖 [T0 − 60 s, T0)，落在 T0 之前那个 15 分钟的只有覆盖的桶里；清除时它整桶在截止之前，一并删掉。
  assert.deepEqual([ctx.count('raw'), ctx.count('m1'), ctx.count('m15')], [0, 0, 5]);
  const beforeAt = T0 + 5 * MIN + 30 * SEC;
  const result = ctx.store.purgeSource({ sourceId: 'mac', beforeAt });
  assert.deepEqual([result.deletedPoints, result.effectiveBeforeAt], [1, T0]);
  assert.deepEqual(ctx.all('SELECT start, count FROM m15 ORDER BY start').map(r => [r.start - T0, r.count]), [[0, 15], [15 * MIN, 15], [30 * MIN, 15], [45 * MIN, 15]]);
  assert.equal(ctx.store.range({ seriesIds: ['mac/cpu'], from: T0, to: T0 + HOUR }).series[0].stats.count, 60);
});

test('previews: up to two preferred series per object with 24 rounded values, degrading step by step and never over 2048 bytes', t => {
  const object = (objectId, n, name = 'x') => ({ objectId, series: Array.from({ length: n }, (_, i) => ({
    sourceId: `src-${objectId}`, seriesId: `${objectId}/s${i}`, name: `${name}${i}`, unit: '%', overview: i === n - 1, start: T0, stepMs: MIN,
    values: Array.from({ length: 24 }, (_, k) => (k === 3 ? null : 12.345678 + k)),
  })) });
  const small = buildPreviews([object('b', 3), object('a', 3)]);
  assert.equal(small.level, 'full');
  assert.deepEqual(small.items.map(i => i.seriesId), ['a/s2', 'a/s0', 'b/s2', 'b/s0']);
  assert.deepEqual(small.items.map(i => i.sourceId), ['src-a', 'src-a', 'src-b', 'src-b']);
  assert.deepEqual(small.items[0].values.slice(0, 5), [12.35, 13.35, 14.35, null, 16.35]);
  assert.deepEqual([small.items[0].start, small.items[0].stepMs, small.items[0].values.length], [T0, MIN, 24]);
  assert.deepEqual([compactValue(123456.7), compactValue(-0.0000123456), compactValue(Number.NaN), Object.is(compactValue(-0), 0)], [123500, -0.00001235, null, true]);
  const trimmed = buildPreviews(Array.from({ length: 5 }, (_, i) => object(`o${i}`, 2)));
  assert.equal(trimmed.level, 'secondary_trimmed');
  assert.equal(trimmed.items.length, 5);
  const reduced = buildPreviews(Array.from({ length: 9 }, (_, i) => object(`o${i}`, 2)));
  assert.equal(reduced.level, 'points_reduced');
  assert.equal(reduced.items[0].start, T0 + (24 - reduced.items[0].values.length) * MIN);
  const many = buildPreviews(Array.from({ length: 300 }, (_, i) => object(`object-${i}`, 3, '很长的指标名称'.repeat(4))));
  assert.equal(many.level, 'reference_only');
  assert.ok(many.omittedObjects > 0 && many.items.length + many.omittedObjects === 300);
  assert.equal(many.items[0].values, undefined);
  for (let n = 0; n <= 300; n += 7) assert.ok(previewBytes(buildPreviews(Array.from({ length: n }, (_, i) => object(`o-${i}`, 3, '名'.repeat(40))))) <= PREVIEW_MAX_BYTES, String(n));

  // 存储侧：预览缓存按来源取首选序列最近 24 分钟，记录 spec 合乎协议。
  const ctx = setup(t);
  feed(ctx, MAC, T0, T0 + HOUR, 10 * SEC, at => [gauge('cpu', at, 50, { overview: true }), gauge('mem', at, 70), gauge('swap', at, 1)]);
  for (let i = 0; i < 60; i++) ctx.store.ingest({ ...NAS, sourceId: `nas-${i}`, objectId: oid(`nas-${i}`) }, [gauge('disk', T0 + HOUR - 10 * SEC, i)]);
  ctx.clock.t = T0 + HOUR;
  ctx.store.refreshPreviews();
  const record = ctx.store.record({ name: '观测存储', machineName: 'Mac Studio' });
  assert.equal(pointProblem(SERIES.spec, record, 'spec'), null);
  assert.deepEqual([record.sourceCount, record.seriesCount], [61, 63]);
  assert.ok(previewBytes(record.previews) <= PREVIEW_MAX_BYTES);
  const one = ctx.store.record({ name: '观测存储', machineName: 'Mac Studio' });
  assert.deepEqual(one, record);
  ctx.store.purgeSource({ sourceId: 'mac', beforeAt: T0 });
  const cached = ctx.all('SELECT source_id FROM previews').map(r => r.source_id);
  assert.ok(!cached.includes('mac') && cached.length === 60);
});

test('a store reopened on the same directory keeps data, watermarks and status', t => {
  const ctx = setup(t, { maxSeries: 1 });
  feed(ctx, MAC, T0, T0 + 10 * MIN, 10 * SEC, at => [gauge('cpu', at, 1), gauge('mem', at, 2)]);
  ctx.store.maintain();
  const snapshot = [ctx.count('raw'), ctx.count('m1'), ctx.store.meta('w1'), ctx.store.status.lastError];
  ctx.reopen();
  assert.deepEqual([ctx.count('raw'), ctx.count('m1'), ctx.store.meta('w1'), ctx.store.status.lastError], snapshot);
  assert.match(snapshot[3], /max_series/);
  assert.equal(ctx.get('PRAGMA journal_mode').journal_mode, 'wal');
});

test('objectId is a canonical Coda object address: UUID case is normalized, everything else is refused', t => {
  const id = 'coda://machines/0A1B2C3D-4e5f-4a6b-8c7d-9E0F1A2B3C4D', canonical = id.toLowerCase();
  assert.equal(normalizeObjectId(id), canonical);
  assert.equal(normalizeObjectId(canonical), canonical);
  assert.equal(normalizeObjectId('coda://openwrt-1router-21/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'), 'coda://openwrt-1router-21/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d');
  assert.deepEqual([isCanonicalObjectId(canonical), isCanonicalObjectId(id), isCanonicalObjectId(null), isCanonicalObjectId(undefined)], [true, false, false, false]);
  for (const bad of [
    'mac-studio', '', null, undefined, 7, {}, 'machines/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
    'coda+space://machines/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', 'http://machines/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
    `${canonical}?x=1`, `${canonical}#f`, `${canonical}/extra`, `${canonical}/`, ` ${canonical}`, `${canonical}\n`,
    'coda://machines/not-a-uuid', 'coda://machines/0a1b2c3d4e5f4a6b8c7d9e0f1a2b3c4d', 'coda://machines/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4',
    'coda://Machines/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', 'coda://1machines/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', 'coda:///0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  ]) assert.equal(normalizeObjectId(bad), null, String(bad));
  const ctx = setup(t);
  assert.throws(() => ctx.store.ingest({ ...MAC, objectId: 'mac-studio' }, [gauge('cpu', T0 + 10 * SEC, 1)]), { code: 'invalid_input' });
  assert.equal(ctx.count('sources'), 0);
  assert.throws(() => ctx.store.describe({ objectId: 'mac-studio' }), { code: 'invalid_input' });
  ctx.store.ingest({ ...MAC, objectId: id }, [gauge('cpu', T0 + 10 * SEC, 1)]);
  assert.equal(ctx.get('SELECT object_id FROM sources').object_id, canonical);
  assert.deepEqual([id, canonical].map(objectId => ctx.store.describe({ objectId }).series.map(row => row.objectId)), [[canonical], [canonical]]);
  assert.deepEqual(ctx.store.storage().sources.map(source => source.objectId), [canonical]);
  valid('describe', ctx.store.describe());
  valid('storage', ctx.store.storage());
  const spec = { objectId: id, name: 'n', sourceType: 'machine', intervalSeconds: 10 };
  assert.equal(pointProblem(SOURCE.spec, spec, 'spec'), null);
  for (const objectId of ['mac-studio', `${canonical}?x=1`, `${canonical}#f`, 'coda+space://machines/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d']) assert.notEqual(pointProblem(SOURCE.spec, { ...spec, objectId }, 'spec'), null, objectId);
  assert.notEqual(pointProblem(SERIES.operations.describe.input, { objectId: 'mac-studio' }, 'describe'), null);
  assert.equal(pointProblem(SERIES.operations.describe.input, { objectId: id }, 'describe'), null);
});

test('a source stored under an escaped protocol name keeps that key and its history when it switches to the new address or any other name of the same object', t => {
  const uuid = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', stored = `coda://coda-1control-21/${uuid}`, modern = `coda://coda.machine/machine/${uuid}`;
  // Every name the protocol has for a built-in type is one object; a kind it does not know is only itself.
  const escaped = protocol => protocol.replace(/[-/@]/g, mark => ({ '-': '-0', '/': '-1', '@': '-2' })[mark]);
  for (const { module, type, traits, aliases } of BUILTIN_TYPES) {
    const kinds = [...new Set([...aliases.map(alias => alias.kind), ...[...aliases, ...traits].map(one => escaped(one.protocol))])];
    for (const address of [`coda://coda.${module}/${type}/${uuid}`, ...kinds.map(kind => `coda://${kind}/${uuid}`)])
      assert.deepEqual(objectKeys(address).sort(), kinds.map(kind => `coda://${kind}/${uuid}`).sort(), address);
  }
  assert.deepEqual(objectKeys(`coda://openwrt-1router-21/${uuid}`), [`coda://openwrt-1router-21/${uuid}`]);
  const ctx = setup(t), names = [modern, 'machines', 'coda-1machine-21', 'coda-1macos-21', 'coda-1control-21'].map(name => (name === modern ? name : `coda://${name}/${uuid}`));
  ctx.store.ingest({ ...MAC, objectId: stored }, [gauge('cpu', T0 + 10 * SEC, 1)]);
  names.forEach((objectId, i) => assert.equal(ctx.store.ingest({ ...MAC, objectId }, [gauge('cpu', T0 + (20 + 10 * i) * SEC, i)]).accepted, 1, objectId));
  assert.deepEqual(ctx.all('SELECT object_id FROM sources').map(row => row.object_id), [stored]);
  assert.deepEqual([ctx.count('series'), ctx.count('raw')], [1, 1 + names.length]);
  for (const objectId of names) assert.deepEqual(ctx.store.describe({ objectId }).series.map(row => [row.sourceId, row.objectId]), [['mac', stored]], objectId);
  valid('describe', ctx.store.describe({ objectId: modern }));
  const other = '1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  for (const objectId of [`coda://coda.machine/machine/${other}`, `coda://coda.machine/inbox/${uuid}`, `coda://projects/${uuid}`]) {
    assert.equal(ctx.store.describe({ objectId }).series.length, 0, objectId);
    assert.throws(() => ctx.store.ingest({ ...MAC, objectId }, [gauge('cpu', T0 + 90 * SEC, 1)]), { code: 'conflict' }, objectId);
  }
});

test('a built-in object\'s new address is the same object as its older one: one stored key, no rebinding, one history', t => {
  const uuid = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', legacy = `coda://machines/${uuid}`, modern = `coda://coda.machine/machine/${uuid}`;
  // The table is the protocol's: by its alias, or by the escaped name of its protocol; a model source has neither.
  const escaped = protocol => protocol.replace(/[-/@]/g, mark => ({ '-': '-0', '/': '-1', '@': '-2' })[mark]);
  for (const { module, type, traits, aliases } of BUILTIN_TYPES) {
    const kind = aliases[0]?.kind ?? (traits[0] && escaped(traits[0].protocol));
    assert.equal(normalizeObjectId(`coda://coda.${module}/${type}/${uuid}`), kind ? `coda://${kind}/${uuid}` : null, `${module}/${type}`);
  }
  assert.equal(isCanonicalObjectId(modern), false);
  const bad = [`${modern}?x=1`, `${modern}?`, `${modern}#f`, `${modern}/x`, modern.toUpperCase(), `coda://coda.machine/machine/${uuid.toUpperCase()}`, `coda://coda.machine/thread/${uuid}`, `coda://coda.model/source/${uuid}`,
    `coda://coda.constructor/x/${uuid}`, `coda://alice.machine/machine/${uuid}`, 'coda://coda.machine/machine/local', `coda+space://coda.machine/machine/${uuid}`];
  for (const value of bad) assert.equal(normalizeObjectId(value), null, value);
  const ctx = setup(t);
  ctx.store.ingest({ ...MAC, objectId: legacy }, [gauge('cpu', T0 + 10 * SEC, 1)]);
  assert.equal(ctx.store.ingest({ ...MAC, objectId: modern }, [gauge('cpu', T0 + 20 * SEC, 2)]).accepted, 1);
  ctx.store.ingest({ ...NAS, objectId: modern }, [gauge('disk', T0 + 10 * SEC, 1)]);
  assert.equal(ctx.store.ingest({ ...NAS, objectId: legacy }, [gauge('disk', T0 + 20 * SEC, 2)]).accepted, 1);
  assert.deepEqual(ctx.all('SELECT object_id FROM sources').map(row => row.object_id), [legacy, legacy]);
  assert.equal(ctx.count('series'), 2);
  for (const objectId of [legacy, modern]) assert.deepEqual(ctx.store.describe({ objectId }).series.map(row => [row.sourceId, row.objectId]), [['mac', legacy], ['nas', legacy]]);
  valid('describe', ctx.store.describe({ objectId: modern }));
  for (const objectId of bad) {
    assert.throws(() => ctx.store.describe({ objectId }), { code: 'invalid_input' }, objectId);
    assert.throws(() => ctx.store.ingest({ ...MAC, objectId }, [gauge('cpu', T0 + 30 * SEC, 1)]), { code: 'invalid_input' }, objectId);
  }
  assert.throws(() => ctx.store.ingest({ ...MAC, objectId: `coda://coda.agent/instance/${uuid}` }, []), { code: 'conflict' });
  const spec = { objectId: modern, name: 'n', sourceType: 'machine', intervalSeconds: 10 };
  assert.equal(pointProblem(SOURCE.spec, spec, 'spec'), null);
  assert.equal(pointProblem(SERIES.operations.describe.input, { objectId: modern }, 'describe'), null);
  for (const objectId of [`${modern}?x=1`, `${modern}#f`, `coda://alice.machine/machine/${uuid}`, 'coda://coda.machine/machine/local']) {
    assert.notEqual(pointProblem(SOURCE.spec, { ...spec, objectId }, 'spec'), null, objectId);
    assert.notEqual(pointProblem(SERIES.operations.describe.input, { objectId }, 'describe'), null, objectId);
  }
});

test('two sources of one object with same-named metrics are stored side by side and both come back by objectId', t => {
  const ctx = setup(t);
  const object = oid('router'), a = { ...MAC, sourceId: 'router-a', objectId: object }, b = { ...MAC, sourceId: 'router-b', objectId: object };
  for (let i = 1; i <= 3; i++) {
    ctx.clock.t = T0 + i * 10 * SEC;
    ctx.store.ingest(a, [gauge('cpu', T0 + i * 10 * SEC, 10 + i)]);
    ctx.store.ingest(b, [gauge('cpu', T0 + i * 10 * SEC, 20 + i)]);
  }
  const series = ctx.store.describe({ objectId: object }).series;
  assert.deepEqual(series.map(row => [row.seriesId, row.sourceId, row.objectId]), [['router-a/cpu', 'router-a', object], ['router-b/cpu', 'router-b', object]]);
  ctx.clock.t = T0 + MIN;
  const range = ctx.store.range({ seriesIds: series.map(row => row.seriesId), from: T0, to: T0 + MIN });
  assert.deepEqual(range.series.map(row => row.points.map(point => point.value)), [[11, 12, 13], [21, 22, 23]]);
  assert.deepEqual(ctx.store.describe({ objectId: oid('other') }).series, []);
});

test('a source record never moves to another object: the store refuses and keeps the old binding and history, while name, group and period still update', t => {
  const ctx = setup(t);
  ctx.store.ingest(MAC, [gauge('cpu', T0 + 10 * SEC, 1)]);
  const before = { sources: ctx.all('SELECT * FROM sources'), raw: ctx.all('SELECT * FROM raw'), series: ctx.all('SELECT * FROM series') };
  assert.throws(() => ctx.store.ingest({ ...MAC, objectId: oid('someone-else') }, [gauge('cpu', T0 + 20 * SEC, 2), gauge('mem', T0 + 20 * SEC, 3)]), { code: 'conflict', message: /不能改绑/ });
  assert.deepEqual({ sources: ctx.all('SELECT * FROM sources'), raw: ctx.all('SELECT * FROM raw'), series: ctx.all('SELECT * FROM series') }, before);
  assert.deepEqual(ctx.store.describe({ objectId: oid('someone-else') }).series, []);
  assert.deepEqual(ctx.store.describe({ objectId: MAC.objectId }).series.map(row => row.seriesId), ['mac/cpu']);
  // 同一对象下改名称、分组、采样周期照常。
  ctx.store.ingest({ ...MAC, objectId: MAC.objectId.toUpperCase().replace('CODA://MACHINES/', 'coda://machines/'), name: 'Renamed', group: 'lab', intervalSeconds: 30 }, [gauge('cpu', T0 + 30 * SEC, 2)]);
  assert.deepEqual(ctx.get('SELECT object_id, name, grp, interval_ms FROM sources'), { object_id: MAC.objectId, name: 'Renamed', grp: 'lab', interval_ms: 30_000 });
  // 换目标要发布新的来源记录：新来源 ID 下是另一条历史。
  ctx.store.ingest({ ...MAC, sourceId: 'mac-2', objectId: oid('someone-else') }, [gauge('cpu', T0 + 30 * SEC, 9)]);
  assert.deepEqual(ctx.store.describe({ objectId: oid('someone-else') }).series.map(row => row.seriesId), ['mac-2/cpu']);
});

test('a registered series keeps its kind and unit: a changed unit is refused without touching the old one, while name, group and overview still update', t => {
  const ctx = setup(t);
  ctx.store.ingest(MAC, [gauge('cpu', T0 + 10 * SEC, 1)]);
  const bad = ctx.store.ingest(MAC, [gauge('cpu', T0 + 20 * SEC, 2, { unit: 'B' }), gauge('cpu', T0 + 30 * SEC, 3, { unit: 'B' }), gauge('mem', T0 + 20 * SEC, 4)]);
  assert.deepEqual([bad.accepted, bad.rejected, bad.errors], [1, 2, [{ seriesId: 'cpu', code: 'unit_mismatch' }, { seriesId: 'cpu', code: 'unit_mismatch' }]]);
  assert.match(ctx.get('SELECT last_error FROM sources').last_error, /unit_mismatch：cpu/);
  assert.deepEqual(ctx.store.describe().series.map(row => [row.seriesId, row.unit]), [['mac/cpu', '%'], ['mac/mem', '%']]);
  ctx.clock.t = T0 + MIN;
  assert.deepEqual(ctx.store.range({ seriesIds: ['mac/cpu'], from: T0, to: T0 + MIN }).series[0].points.map(point => [point.value]), [[1]]);
  const renamed = ctx.store.ingest(MAC, [gauge('cpu', T0 + 40 * SEC, 5, { name: 'CPU load', group: 'cpu', overview: true })]);
  assert.equal(renamed.accepted, 1);
  assert.deepEqual(ctx.store.describe().series.map(row => [row.name, row.group, row.unit, row.overview]).slice(0, 1), [['CPU load', 'cpu', '%', true]]);
  assert.equal(ctx.store.ingest(MAC, [counter('cpu', T0 + 50 * SEC, 5)]).errors[0].code, 'kind_mismatch');
});

test('previews carry the sourceId, stay within 2048 bytes and cover only the active sources; a deactivated source keeps its history in storage and can still be purged', t => {
  const ctx = setup(t);
  const object = oid('router'), one = { ...NAS, sourceId: 'router-a', objectId: object }, two = { ...NAS, sourceId: 'router-b', objectId: object };
  for (const source of [MAC, one, two]) ctx.store.ingest(source, [gauge('cpu', T0 + 10 * SEC, 1, { overview: true }), gauge('mem', T0 + 10 * SEC, 2)]);
  ctx.clock.t = T0 + 5 * MIN;
  ctx.store.refreshPreviews(['mac', 'router-a']);
  const record = ctx.store.record({ name: 'x', machineName: 'm', activeSourceIds: ['mac', 'router-a'] });
  assert.ok(previewBytes(record.previews) <= PREVIEW_MAX_BYTES);
  assert.deepEqual(record.previews.items.map(item => [item.objectId, item.sourceId, item.seriesId]).sort(), [[MAC.objectId, 'mac', 'mac/cpu'], [MAC.objectId, 'mac', 'mac/mem'], [object, 'router-a', 'router-a/cpu'], [object, 'router-a', 'router-a/mem']].sort());
  assert.equal(pointProblem(SERIES.spec, record, 'spec'), null);
  assert.deepEqual(ctx.all('SELECT source_id FROM previews ORDER BY source_id').map(row => row.source_id), ['mac', 'router-a']);
  // 来源停用：现行预览撤下，库里的历史照旧可查、可清。
  ctx.store.refreshPreviews(['mac']);
  const after = ctx.store.record({ name: 'x', machineName: 'm', activeSourceIds: ['mac'] });
  assert.deepEqual([...new Set(after.previews.items.map(item => item.sourceId))], ['mac']);
  assert.equal(ctx.store.record({ name: 'x', machineName: 'm', activeSourceIds: [] }).previews.items.length, 0);
  assert.deepEqual(ctx.store.storage().sources.map(source => source.sourceId), ['mac', 'router-a', 'router-b']);
  assert.deepEqual(ctx.store.describe({ sourceId: 'router-b' }).series.map(row => row.seriesId), ['router-b/cpu', 'router-b/mem']);
  assert.equal(ctx.store.range({ seriesIds: ['router-b/cpu'], from: T0, to: T0 + MIN }).series[0].points.length, 1);
  assert.equal(ctx.store.purgeSource({ sourceId: 'router-b', beforeAt: T0 + MIN }).deleted.rawPoints, 2);
  // 不给 activeSourceIds 就是库里全部来源；已清空的 router-b 没有序列，自然没有预览。
  ctx.store.refreshPreviews();
  assert.deepEqual([...new Set(ctx.store.record({ name: 'x', machineName: 'm' }).previews.items.map(item => item.sourceId))].sort(), ['mac', 'router-a']);
});

// —— 整体评审（PR #592）的 9 项回归 ——

test('#1 after the default maintenance prunes raw, extending the raw retention never makes range read the emptied raw level: it falls back to the complete 1m buckets', t => {
  const ctx = setup(t);
  feed(ctx, MAC, T0, T0 + 5 * HOUR, 10 * SEC, at => [gauge('cpu', at, 1)], HOUR);
  const now = ctx.clock.t = T0 + 5 * HOUR;
  ctx.store.maintain();
  assert.deepEqual([ctx.store.meta('rawFloor'), ctx.get('SELECT MIN(at) AS at FROM raw').at], [now - 2 * HOUR, now - 2 * HOUR]);
  // 只延长、不删数据：不用预览令牌。
  ctx.store.applyRetention({ rawRetentionHours: 4 });
  const window = ctx.store.range({ seriesIds: ['mac/cpu'], from: now - 3 * HOUR, to: now - 2.5 * HOUR }).series[0];
  assert.deepEqual([window.resolution, window.points.length, window.stats.count, window.coverageRatio, window.gaps], ['1m', 30, 180, 1, []]);
  assert.equal(ctx.store.range({ seriesIds: ['mac/cpu'], from: now - 2 * HOUR, to: now - HOUR }).series[0].resolution, 'raw');
  // 按源清除过的时段同理：起点早于这个来源细档完整留存的下界就不读细档。
  ctx.store.purgeSource({ sourceId: 'mac', beforeAt: now - HOUR - 30 * SEC });
  const query = from => ctx.store.range({ seriesIds: ['mac/cpu'], from, to: now - 30 * MIN }).series[0].resolution;
  assert.deepEqual([query(now - HOUR - 10 * SEC), query(now - HOUR)], ['15m', 'raw']);
});

test('#3 shortening a retention needs a fresh preview token bound to the same policy; apply cuts as of the preview, the same token is idempotent, a restart voids it, extending needs none', t => {
  const ctx = setup(t);
  feed(ctx, MAC, T0, T0 + 3 * HOUR, 10 * SEC, at => [gauge('cpu', at, 1)], HOUR);
  ctx.clock.t = T0 + 3 * HOUR;
  ctx.store.maintain();
  const proposal = { rawRetentionHours: 1, m1RetentionHours: 2 }, raw = ctx.count('raw');
  assert.throws(() => ctx.store.applyRetention(proposal), { code: 'preview_required' });
  const preview = ctx.store.previewRetention(proposal);
  assert.deepEqual([preview.asOf, preview.expiresAt], [ctx.clock.t, ctx.clock.t + 10 * MIN]);
  // 令牌与策略、截止时刻绑定：换一组保留期、改掉截止时刻、乱填都不认，什么都不删。
  for (const input of [{ rawRetentionHours: 1, m1RetentionHours: 3, previewToken: preview.previewToken }, { ...proposal, previewToken: preview.previewToken.replace(/^\d+/, String(ctx.clock.t + MIN)) }, { ...proposal, previewToken: 'nope' }]) {
    assert.throws(() => ctx.store.applyRetention(input), { code: 'preview_required', message: /重新预览/ });
  }
  assert.deepEqual([ctx.count('raw'), ctx.count('retention_policy')], [raw, 0]);
  // 预览后过了 5 分钟才确认：仍按预览那一刻截断，删的正是预览数出来的；同一枚令牌重发不多删。
  ctx.clock.t += 5 * MIN;
  const applied = ctx.store.applyRetention({ ...proposal, previewToken: preview.previewToken });
  assert.deepEqual(applied.deleted, preview.affected);
  assert.equal(ctx.get('SELECT MIN(at) AS at FROM raw').at, preview.cutoffs.raw);
  assert.deepEqual(ctx.store.applyRetention({ ...proposal, previewToken: preview.previewToken }).deleted, { rawPoints: 0, m1Buckets: 0, m15Buckets: 0 });
  // 过期的、重启前签的令牌都不认。
  const tighter = { rawRetentionHours: 1, m1RetentionHours: 1 };
  const late = ctx.store.previewRetention(tighter);
  ctx.clock.t += 10 * MIN + 1;
  assert.throws(() => ctx.store.applyRetention({ ...tighter, previewToken: late.previewToken }), { code: 'preview_required', message: /过期/ });
  const before = ctx.store.previewRetention(tighter);
  ctx.reopen();
  assert.throws(() => ctx.store.applyRetention({ ...tighter, previewToken: before.previewToken }), { code: 'preview_required' });
  assert.deepEqual(ctx.store.storage().retention, { rawRetentionHours: 1, m1RetentionHours: 2, m15RetentionDays: 30 });
  // 延长不删数据：不带令牌即可。
  assert.deepEqual(ctx.store.applyRetention({ rawRetentionHours: 3, m1RetentionHours: 3 }).retention, { rawRetentionHours: 3, m1RetentionHours: 3, m15RetentionDays: 30 });
});

test('#3 the initial retention is persisted once, on a fresh database, and later calls never change it', t => {
  const ctx = setup(t);
  ctx.store.initRetention({ rawRetentionHours: 3, m1RetentionHours: 50 });
  assert.deepEqual(ctx.get('SELECT raw_hours, m1_hours, m15_days FROM retention_policy'), { raw_hours: 3, m1_hours: 50, m15_days: 30 });
  ctx.store.initRetention({ rawRetentionHours: 1, m1RetentionHours: 1, m15RetentionDays: 1 });
  assert.deepEqual(ctx.store.storage().retention, { rawRetentionHours: 3, m1RetentionHours: 50, m15RetentionDays: 30 });
  assert.throws(() => setup(t).store.initRetention({ rawRetentionHours: 5, m1RetentionHours: 1 }), { code: 'invalid_input' });
});

test('#4 a late gauge or delta point re-links its direct successor, so writing 0, 20, 10 ends exactly like 0, 10, 20 in raw, in rolled-up buckets and in range', t => {
  const ctx = setup(t);
  const B = T0 + 40 * SEC, at = [B, B + 10 * SEC, B + 20 * SEC], values = [0, 10, 20];
  const write = (kind, id, order) => { for (const i of order) ctx.store.ingest(MAC, [kind === 'delta' ? delta(id, at[i] + 10 * SEC, values[i], { bucketStartMs: at[i], bucketEndMs: at[i] + 10 * SEC }) : gauge(id, at[i], values[i])]); };
  ctx.clock.t = B + 30 * SEC;
  for (const kind of ['gauge', 'delta']) { write(kind, `${kind}-in-order`, [0, 1, 2]); write(kind, `${kind}-late`, [0, 2]); }
  // 后两点跨了分钟；先汇总，再补那个晚到的中间点：后继点所在的已汇总桶也要重算。
  ctx.clock.t = T0 + 5 * MIN;
  ctx.store.maintain();
  for (const kind of ['gauge', 'delta']) write(kind, `${kind}-late`, [1]);
  const of = id => "series = (SELECT id FROM series WHERE series_key = '" + id + "')";
  const raw = id => ctx.all(`SELECT at, value, dur, flag FROM raw WHERE ${of(id)} ORDER BY at`).map(r => [(r.at - B) / SEC, r.value, r.dur / SEC, r.flag]);
  const m1 = id => ctx.all(`SELECT start, min, max, sum, count, covered, wsum, gaps, resets FROM m1 WHERE ${of(id)} ORDER BY start`);
  assert.deepEqual(raw('gauge-late'), [[0, 0, 10, 0], [10, 10, 10, 0], [20, 20, 10, 0]]);
  assert.deepEqual(raw('delta-late'), [[0, 0, 10, 0], [10, 10, 10, 0], [20, 20, 10, 0]]);
  for (const kind of ['gauge', 'delta']) {
    assert.deepEqual(raw(`${kind}-late`), raw(`${kind}-in-order`), kind);
    assert.deepEqual(m1(`${kind}-late`), m1(`${kind}-in-order`), kind);
    for (const maxPoints of [1000, 2]) {
      const [inOrder, late] = ctx.store.range({ seriesIds: [`mac/${kind}-in-order`, `mac/${kind}-late`], from: T0, to: T0 + 2 * MIN, maxPoints }).series;
      assert.equal(late.resolution, maxPoints === 2 ? '1m' : 'raw');
      assert.deepEqual([late.stats, late.gaps, late.coverageRatio, late.points], [inOrder.stats, inOrder.gaps, inOrder.coverageRatio, inOrder.points], `${kind} ${maxPoints}`);
    }
  }
});

test('#5 coverage counts observation spans that cross the window start or bucket edges: a [0s, 60s) delta covers all of [30s, 60s), and back-to-back 5-minute deltas leave no false holes at 1m or 15m', t => {
  const ctx = setup(t);
  ctx.store.ingest(MAC, [delta('req', T0 + MIN, 6, { bucketStartMs: T0, bucketEndMs: T0 + MIN })]);
  ctx.clock.t = T0 + MIN;
  const half = ctx.store.range({ seriesIds: ['mac/req'], from: T0 + 30 * SEC, to: T0 + MIN }).series[0];
  assert.deepEqual([half.resolution, half.coverageRatio, half.gaps, half.points], ['raw', 1, [], []]);

  const FIVE = { ...NAS, intervalSeconds: 300 };
  for (let k = 0; k < 6; k++) {
    const start = T0 + k * 5 * MIN;
    ctx.clock.t = start + 5 * MIN;
    ctx.store.ingest(FIVE, [delta('req', start + 5 * MIN, 5, { bucketStartMs: start, bucketEndMs: start + 5 * MIN })]);
    ctx.store.maintain();
  }
  const query = maxPoints => ctx.store.range({ seriesIds: ['nas/req'], from: T0, to: T0 + 30 * MIN, maxPoints }).series[0];
  // 最后一分钟还没汇总：15 分钟档由 1 分钟桶与现算的原始点拼出来，现算的部分同样按交集拆覆盖。
  const live = query(2);
  assert.deepEqual([live.resolution, live.coverageRatio, live.gaps, live.stats.sum, live.stats.count], ['15m', 1, [], 30, 6]);
  ctx.clock.t = T0 + 3 * HOUR;
  ctx.store.maintain();
  assert.equal(ctx.count('raw'), 0);
  const rows = ctx.all("SELECT count, covered, sum FROM m1 WHERE series = (SELECT id FROM series WHERE source_id = 'nas') ORDER BY start");
  assert.deepEqual(rows, Array.from({ length: 30 }, (_, i) => (i % 5 ? { count: 0, covered: MIN, sum: 0 } : { count: 1, covered: MIN, sum: 5 })));
  const minute = query(1000);
  valid('range', { series: [minute], missing: [] });
  assert.deepEqual([minute.resolution, minute.coverageRatio, minute.gaps, minute.points.map(p => [(p.at - T0) / MIN, p.value]), minute.stats.sum, minute.stats.count, minute.stats.min],
    ['1m', 1, [], [[0, 5], [5, 5], [10, 5], [15, 5], [20, 5], [25, 5]], 30, 6, 5]);
  const coarse = query(2);
  assert.deepEqual([coarse.resolution, coarse.coverageRatio, coarse.gaps, coarse.points.map(p => p.value), coarse.stats.sum], ['15m', 1, [], [15, 15], 30]);
});

test('#6 a counter whose resetToken changes or that says reset: true only starts a new baseline, even when the new total is higher, and never yields a cross-generation spike', t => {
  const ctx = setup(t);
  const run = [
    counter('rx', T0 + 10 * SEC, 1000, { resetToken: 'boot-1' }), counter('rx', T0 + 20 * SEC, 2000, { resetToken: 'boot-1' }),
    counter('rx', T0 + 30 * SEC, 900_000, { resetToken: 'boot-2' }), // 重启后累计值反而更大
    counter('rx', T0 + 40 * SEC, 901_000, { resetToken: 'boot-2' }),
    counter('rx', T0 + 50 * SEC, 5_000_000, { resetToken: 'boot-2', reset: true }), // 换口：显式断段
    counter('rx', T0 + 60 * SEC, 5_001_000, { resetToken: 'boot-2' }),
  ];
  for (const s of run) ctx.store.ingest(MAC, [s]);
  assert.deepEqual(ctx.all('SELECT at, value, flag FROM raw ORDER BY at').map(r => [(r.at - T0) / SEC, r.value, r.flag]), [[20, 100, 0], [40, 100, 2], [60, 100, 2]]);
  assert.deepEqual(ctx.get('SELECT value, reset_token FROM baselines'), { value: 5_001_000, reset_token: 'boot-2' });
  ctx.clock.t = T0 + MIN + 5 * SEC;
  const [series] = ctx.store.range({ seriesIds: ['mac/rx'], from: T0 + 10 * SEC, to: T0 + MIN }).series;
  assert.deepEqual([series.stats.max, series.gaps.map(g => [(g.from - T0) / SEC, (g.to - T0) / SEC, g.reason])], [100, [[20, 30, 'reset'], [40, 50, 'reset']]]);
});

test('#7 after a purge, replayed samples from before the cutoff (bad counters included) neither take a series slot nor write a baseline, and the cleared series keep their kind and unit', t => {
  const ctx = setup(t, { maxSeries: 2 });
  for (const at of [T0 + 10 * SEC, T0 + 20 * SEC]) ctx.store.ingest(MAC, [gauge('cpu', at, 1), counter('rx', at, at / 1000)]);
  ctx.clock.t = T0 + MIN;
  assert.equal(ctx.store.purgeSource({ sourceId: 'mac', beforeAt: ctx.clock.t }).deleted.series, 2);
  const state = () => [ctx.store.storage().budget.seriesCount, ctx.count('baselines'), ctx.store.describe().series.length];
  assert.deepEqual(state(), [0, 0, 0]);
  const replay = ctx.store.ingest(MAC, [gauge('cpu', T0 + 10 * SEC, 1), counter('rx', T0 + 30 * SEC, null, { quality: 'error', error: '超时' }), counter('rx', T0 + 40 * SEC, 1e6), gauge('new', T0 + 30 * SEC, 1)]);
  assert.deepEqual([replay.accepted, replay.skipped, replay.errors.map(e => e.code)], [0, 0, ['purged', 'purged', 'purged', 'purged']]);
  assert.deepEqual(state(), [0, 0, 0]);
  assert.equal(ctx.get("SELECT COUNT(*) AS n FROM series WHERE series_key = 'new'").n, 0);
  // 两个名额都空出来了：新序列照常登记；已清空的序列身份还在，同一序列 ID 改报单位或类型仍被拒绝。
  assert.equal(ctx.store.ingest(MAC, [gauge('a', T0 + 70 * SEC, 1), gauge('b', T0 + 70 * SEC, 1)]).accepted, 2);
  const changed = ctx.store.ingest(MAC, [gauge('cpu', T0 + 80 * SEC, 1, { unit: 'B' }), gauge('rx', T0 + 80 * SEC, 1, { unit: 'B' })]);
  assert.deepEqual(changed.errors.map(e => e.code), ['unit_mismatch', 'kind_mismatch']);
  // 原样再报要重新占名额：满了就不收；腾出名额后接着用原来的序列。
  assert.equal(ctx.store.ingest(MAC, [gauge('cpu', T0 + 90 * SEC, 1)]).errors[0].code, 'max_series');
  ctx.clock.t = T0 + 100 * SEC;
  ctx.store.purgeSource({ sourceId: 'mac', beforeAt: ctx.clock.t });
  const id = ctx.get("SELECT id FROM series WHERE series_key = 'cpu'").id;
  assert.equal(ctx.store.ingest(MAC, [gauge('cpu', T0 + 110 * SEC, 1)]).accepted, 1);
  assert.deepEqual([ctx.get("SELECT id, active FROM series WHERE series_key = 'cpu'"), ctx.store.describe().series.map(s => s.seriesId)], [{ id, active: 1 }, ['mac/cpu']]);
});

test('#9 preview-retention reports the earliest data actually kept: null for an empty or emptied store, the real first timestamp for data written today', t => {
  const ctx = setup(t);
  const empty = ctx.store.previewRetention({});
  valid('preview-retention', empty);
  assert.equal(empty.earliestKeptAt, null);
  ctx.clock.t = T0 + 5 * MIN + 30 * SEC;
  ctx.store.ingest(MAC, [gauge('cpu', T0 + 5 * MIN + 20 * SEC, 1)]);
  assert.equal(ctx.store.previewRetention({}).earliestKeptAt, T0 + 5 * MIN + 20 * SEC);
  feed(ctx, MAC, T0 + 6 * MIN, T0 + 20 * MIN, 10 * SEC, at => [gauge('cpu', at, 1)]);
  ctx.store.maintain();
  // 汇总之后最早留着的是那个样本所在的 15 分钟桶。
  assert.equal(ctx.store.previewRetention({ rawRetentionHours: 1, m1RetentionHours: 1, m15RetentionDays: 1 }).earliestKeptAt, T0);
  ctx.clock.t += 10 * SEC;
  ctx.store.purgeSource({ sourceId: 'mac', beforeAt: ctx.clock.t });
  assert.deepEqual([ctx.count('raw'), ctx.count('m1'), ctx.count('m15'), ctx.store.previewRetention({}).earliestKeptAt], [0, 0, 0, null]);
});

// —— 第二轮评审：跨桶与覆盖率 ——

test('r2 #2 pruning raw keeps a long delta whose span still runs past the cut, so the last minute of a 3-hour delta that just ended stays fully covered; preview counts the same rows', t => {
  const ctx = setup(t);
  const end = T0 + 3 * HOUR;
  ctx.clock.t = end;
  ctx.store.ingest(MAC, [delta('req', end, 180, { bucketStartMs: T0, bucketEndMs: end })]);
  // 截断落在 T0 + 1 h：这一行的起点早于它，但区间到 T0 + 3 h 才结束、尾部还没汇总，留着。
  assert.equal(ctx.store.previewRetention({}).affected.rawPoints, 0);
  assert.deepEqual(ctx.store.maintain().pruned.rawPoints, 0);
  assert.equal(ctx.count('raw'), 1);
  const last = ctx.store.range({ seriesIds: ['mac/req'], from: end - MIN, to: end }).series[0];
  assert.deepEqual([last.resolution, last.coverageRatio, last.gaps], ['raw', 1, []]);
  // 汇总越过区间终点、截断也越过它之后才删；末分钟的覆盖已经在 1 分钟桶里。
  ctx.clock.t = end + 2 * HOUR + MIN;
  assert.equal(ctx.store.previewRetention({}).affected.rawPoints, 1);
  assert.equal(ctx.store.maintain().pruned.rawPoints, 1);
  assert.deepEqual(ctx.get('SELECT count, covered FROM m1 WHERE start = ?', end - MIN), { count: 0, covered: MIN });
  const minute = ctx.store.range({ seriesIds: ['mac/req'], from: end - 10 * MIN, to: end }).series[0];
  assert.deepEqual([minute.resolution, minute.coverageRatio, minute.gaps], ['1m', 1, []]);
});

test('r2 #3 gauge and counter spans [at − dur, at) are split by their overlap with each bucket: on-the-minute samples credit the minute they cover, across 1m and 15m edges', t => {
  const ctx = setup(t);
  // 每分钟整点一次，T0 + 10 min 到 T0 + 20 min，跨过 T0 + 15 min 的 15 分钟边界；gauge 值是分钟数，counter 每秒涨 10。
  feed(ctx, { ...MAC, intervalSeconds: 60 }, T0 + 10 * MIN, T0 + 20 * MIN + 1, MIN, at => [gauge('cpu', at, (at - T0) / MIN), counter('rx', at, (at - T0) / SEC * 10)]);
  ctx.clock.t = T0 + 40 * MIN;
  ctx.store.maintain();
  const rows = (table, id) => ctx.all(`SELECT start, count, covered, wsum FROM ${table} WHERE series = (SELECT id FROM series WHERE series_key = ?) ORDER BY start`, id)
    .map(r => [(r.start - T0) / MIN, r.count, r.covered / SEC, r.wsum / (60 * SEC)]);
  // T0 + k 那一点覆盖的是 [k − 1, k) 那一分钟：第 9 分钟只有覆盖，第 20 分钟只有样本、还没被覆盖；wsum 是覆盖它的那一点的值 × 60 s。
  assert.deepEqual(rows('m1', 'cpu'), [[9, 0, 60, 10], ...Array.from({ length: 10 }, (_, i) => [10 + i, 1, 60, 11 + i]), [20, 1, 0, 0]]);
  // counter 第一点只建基线；T0 + 11 起每点覆盖前一分钟。
  assert.deepEqual(rows('m1', 'rx'), [[10, 0, 60, 10], ...Array.from({ length: 9 }, (_, i) => [11 + i, 1, 60, 10]), [20, 1, 0, 0]]);
  // 15 分钟边界：T0 + 15 那一点覆盖第 14 分钟，算进 [T0, T0 + 15)。
  assert.deepEqual(rows('m15', 'cpu'), [[0, 5, 360, 10 + 11 + 12 + 13 + 14 + 15], [15, 6, 300, 16 + 17 + 18 + 19 + 20]]);
  assert.deepEqual(rows('m15', 'rx'), [[0, 4, 300, 50], [15, 6, 300, 50]]);
  // 原始点裁掉后从 1 分钟桶读：第 9 分钟 100% 覆盖，第 20 分钟 0%。
  ctx.clock.t = T0 + 3 * HOUR;
  ctx.store.maintain();
  const minute = from => ctx.store.range({ seriesIds: ['mac/cpu', 'mac/rx'], from, to: from + MIN }).series.map(s => [s.resolution, s.coverageRatio]);
  assert.deepEqual([minute(T0 + 9 * MIN), minute(T0 + 20 * MIN)], [[['1m', 1], ['1m', 0]], [['1m', 0], ['1m', 0]]]);
  const [cpu] = ctx.store.range({ seriesIds: ['mac/cpu'], from: T0 + 9 * MIN, to: T0 + 20 * MIN }).series;
  // 第 9 到 19 分钟各由值 10 到 20 的那一点覆盖整分钟，按时长加权的均值是 15。
  assert.deepEqual([cpu.coverageRatio, cpu.gaps, cpu.stats.avg], [1, [], 15]);
  const [quarter] = ctx.store.range({ seriesIds: ['mac/cpu'], from: T0, to: T0 + 30 * MIN, maxPoints: 2 }).series;
  assert.deepEqual([quarter.resolution, quarter.points.map(p => p.coveredMs / MIN), quarter.coverageRatio], ['15m', [6, 5], 11 / 30]);
});

test('r2 #4 every span meeting a window or bucket is taken and overlapping spans count once: [0, 5) + [1, 2) queried at [3, 4), and two overlapping deltas inside one minute', t => {
  const ctx = setup(t);
  const span = (source, from, to, value) => ctx.store.ingest(source, [delta('req', to, value, { bucketStartMs: from, bucketEndMs: to })]);
  span(MAC, T0, T0 + 5 * MIN, 5);
  span(MAC, T0 + MIN, T0 + 2 * MIN, 1);
  span(NAS, T0 + 10 * MIN, T0 + 10 * MIN + 30 * SEC, 3);
  span(NAS, T0 + 10 * MIN + 10 * SEC, T0 + 10 * MIN + 20 * SEC, 1);
  ctx.clock.t = T0 + 12 * MIN;
  const raw = (id, from, to) => ctx.store.range({ seriesIds: [id], from, to }).series[0];
  const mid = raw('mac/req', T0 + 3 * MIN, T0 + 4 * MIN);
  assert.deepEqual([mid.resolution, mid.coverageRatio, mid.gaps, mid.points], ['raw', 1, [], []]);
  const overlap = raw('nas/req', T0 + 10 * MIN, T0 + 11 * MIN);
  assert.deepEqual([overlap.coverageRatio, overlap.stats.sum], [0.5, 4]);
  ctx.store.maintain();
  const rows = source => ctx.all(`SELECT start, count, covered FROM m1 WHERE series = (SELECT id FROM series WHERE source_id = ?) ORDER BY start`, source).map(r => [(r.start - T0) / MIN, r.count, r.covered / SEC]);
  assert.deepEqual(rows('mac'), [[0, 1, 60], [1, 1, 60], [2, 0, 60], [3, 0, 60], [4, 0, 60]]);
  assert.deepEqual(rows('nas'), [[10, 2, 30]]);
  // 原始点裁掉后从 1 分钟桶读，结果一样。
  ctx.clock.t = T0 + 3 * HOUR;
  ctx.store.maintain();
  const minute = (id, from, to) => ctx.store.range({ seriesIds: [id], from, to }).series[0];
  const whole = minute('mac/req', T0, T0 + 5 * MIN);
  assert.deepEqual([whole.resolution, whole.coverageRatio, whole.gaps, whole.stats.sum], ['1m', 1, [], 6]);
  const half = minute('nas/req', T0 + 10 * MIN, T0 + 11 * MIN);
  assert.deepEqual([half.resolution, half.coverageRatio, half.points.map(p => p.coveredMs)], ['1m', 0.5, [30 * SEC]]);
});

// —— 第三轮评审 ——

test('r3 #5 after purge-source, a kept gauge projects its coverage back no earlier than the cutoff, so the purged span is not counted as covered again', t => {
  const ctx = setup(t);
  const SLOW = { ...MAC, intervalSeconds: 60 };
  feed(ctx, SLOW, T0 + MIN, T0 + 10 * MIN + 1, MIN, at => [gauge('cpu', at, 1)]);
  // 截止落在第 5 分钟中间：T0 + 6 min 那一点留着，它向前覆盖的 [5:00, 6:00) 只能从 5:30 算起。
  ctx.store.purgeSource({ sourceId: 'mac', beforeAt: T0 + 5 * MIN + 30 * SEC });
  ctx.store.maintain();
  assert.deepEqual(ctx.get('SELECT count, covered FROM m1 WHERE start = ?', T0 + 5 * MIN), { count: 0, covered: 30 * SEC });
  const [quarter] = ctx.store.range({ seriesIds: ['mac/cpu'], from: T0, to: T0 + 15 * MIN }).series;
  assert.deepEqual([quarter.resolution, quarter.effectiveTo, quarter.coverageRatio], ['15m', T0 + 10 * MIN, (30 + 4 * 60) / 600]);
});

test('r3 #6 a bucket with samples but no coverage is reported as no_data, next to its own interrupted marker, so coverage and gaps agree', t => {
  const ctx = setup(t);
  const SLOW = { ...MAC, intervalSeconds: 60 };
  // T0 + 5 一点（覆盖第 4 分钟），断 5 分钟后 T0 + 10 一点（带中断标记，按 2 × 期望间隔覆盖第 8、9 分钟）。
  for (const at of [T0 + 5 * MIN, T0 + 10 * MIN]) { ctx.clock.t = at; ctx.store.ingest(SLOW, [gauge('cpu', at, 1)]); }
  ctx.clock.t = T0 + 3 * HOUR;
  ctx.store.maintain();
  const [cpu] = ctx.store.range({ seriesIds: ['mac/cpu'], from: T0 + 5 * MIN, to: T0 + 11 * MIN }).series;
  assert.deepEqual([cpu.resolution, cpu.coverageRatio, cpu.points.map(p => [(p.at - T0) / MIN, p.count, p.coveredMs])], ['1m', 2 / 6, [[5, 1, 0], [10, 1, 0]]]);
  assert.deepEqual(cpu.gaps.map(g => [(g.from - T0) / MIN, (g.to - T0) / MIN, g.reason]), [[5, 8, 'no_data'], [10, 11, 'no_data'], [10, 11, 'interrupted']]);
});

test('r3 #7 preview-retention over hundreds of thousands of buckets still to roll up finds the earliest kept time without blowing the call stack', t => {
  const ctx = setup(t);
  const ids = Array.from({ length: 100 }, (_, i) => `s${i}`);
  ctx.store.ingest(MAC, ids.map(id => gauge(id, T0, 1)));
  // 直接往原始点里铺 100 条序列 × 2000 分钟（每分钟一点），一直没汇总过：预演要看 20 万个待汇总的桶。
  ctx.store.db.prepare(`WITH RECURSIVE m(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM m WHERE k < 2000)
    INSERT INTO raw (series, at, value, dur, flag) SELECT s.id, ? + k * ${MIN}, 1, ${MIN}, 0 FROM series s, m`).run(T0);
  ctx.clock.t = T0 + 2001 * MIN;
  const preview = ctx.store.previewRetention({});
  // 最早的是 T0 那一点按期望间隔向前覆盖到的 T0 之前那个 15 分钟桶。
  assert.deepEqual([preview.earliestKeptAt, preview.affected.m1Buckets], [T0 - 15 * MIN, 0]);
  assert.ok(preview.affected.rawPoints > 0);
});

// —— 整体评审第二轮的 8 项回归 ——

test('o2 #1 a capacity cut past now raises the complete-retention floors only to closed minute and quarter edges, so a sample in the open minute still rolls up into 1m after its raw point expires', t => {
  const ctx = setup(t, { maxBytes: 256 * 1024 });
  const NOON = T0 + 12 * HOUR;
  ctx.clock.t = NOON;
  ctx.store.ingest(MAC, Array.from({ length: 100 }, (_, i) => gauge(`s${i}`, NOON, 1)));
  // 12:00–12:05 每秒一点，撑过预算；12:05 维护时容量裁剪的截断向上对齐到 12:15，越过了现在。
  ctx.store.db.prepare(`WITH RECURSIVE m(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM m WHERE k < 299)
    INSERT INTO raw (series, at, value, dur, flag) SELECT s.id, ? + k * ${SEC}, 1, ${SEC}, 0 FROM series s, m`).run(NOON);
  ctx.clock.t = NOON + 5 * MIN;
  const { budget } = ctx.store.maintain();
  assert.deepEqual([budget.overBudget, budget.deleted > 0, ctx.count('raw')], [false, true, 0]);
  assert.deepEqual([ctx.store.meta('rawFloor'), ctx.store.meta('m1Floor')], [NOON + 5 * MIN, NOON]);
  assert.equal(ctx.store.ingest(MAC, [gauge('cpu', NOON + 5 * MIN + 10 * SEC, 42)]).accepted, 1);
  ctx.clock.t = NOON + 3 * HOUR;
  ctx.store.maintain();
  assert.equal(ctx.count('raw'), 0);
  const [cpu] = ctx.store.range({ seriesIds: ['mac/cpu'], from: NOON + 5 * MIN, to: NOON + 6 * MIN }).series;
  assert.deepEqual([cpu.resolution, cpu.points.map(p => [p.at, p.value, p.coveredMs])], ['1m', [[NOON + 5 * MIN, 42, 10 * SEC]]]);
});

test('o2 #2 purge-source keeps a delta that runs past the cutoff: the span after the cutoff stays covered, the purged part is not covered or sampled again, and the series stays listed', t => {
  const ctx = setup(t);
  const NOON = T0 + 12 * HOUR;
  ctx.clock.t = NOON + 5 * MIN;
  ctx.store.ingest(MAC, [delta('req', NOON + 5 * MIN, 5, { bucketStartMs: NOON, bucketEndMs: NOON + 5 * MIN })]);
  const purged = ctx.store.purgeSource({ sourceId: 'mac', beforeAt: NOON + 2 * MIN });
  assert.deepEqual([purged.deleted.rawPoints, purged.deleted.series, ctx.count('raw')], [0, 0, 1]);
  assert.deepEqual(ctx.store.describe().series.map(s => s.seriesId), ['mac/req']);
  const [kept] = ctx.store.range({ seriesIds: ['mac/req'], from: NOON + 3 * MIN, to: NOON + 5 * MIN }).series;
  assert.deepEqual([kept.resolution, kept.coverageRatio, kept.gaps], ['raw', 1, []]);
  // 汇总后：[12:00, 12:02) 没有覆盖、也没有把样本归回 12:00 的桶；[12:02, 12:05) 整分钟覆盖。
  ctx.clock.t = NOON + 10 * MIN;
  ctx.store.maintain();
  assert.deepEqual(ctx.all('SELECT start, count, covered FROM m1 ORDER BY start').map(r => [(r.start - NOON) / MIN, r.count, r.covered / SEC]), [[2, 0, 60], [3, 0, 60], [4, 0, 60]]);
});

test('o2 #3 after maintenance raised rawFloor, a 3-hour delta that just ended is accepted: only its tail past the floor is credited and the latest minute stays covered; one ending before the floor is late', t => {
  const ctx = setup(t);
  const end = T0 + 3 * HOUR;
  ctx.clock.t = end;
  ctx.store.maintain();
  assert.equal(ctx.store.meta('rawFloor'), T0 + HOUR);
  const written = ctx.store.ingest(MAC, [delta('req', end, 180, { bucketStartMs: T0, bucketEndMs: end })]);
  assert.deepEqual([written.accepted, written.late], [1, 0]);
  const last = ctx.store.range({ seriesIds: ['mac/req'], from: end - MIN, to: end }).series[0];
  assert.deepEqual([last.resolution, last.coverageRatio, last.gaps], ['raw', 1, []]);
  // 早于 rawFloor 的已汇总分钟不动；rawFloor 之后已汇总的分钟按尾部重算出整分钟覆盖。
  const m1 = ctx.all('SELECT start, count, covered FROM m1 ORDER BY start');
  assert.deepEqual([m1.length, m1[0].start, m1.at(-1).start], [119, T0 + HOUR, end - 2 * MIN]);
  assert.ok(m1.every(r => r.count === 0 && r.covered === MIN));
  assert.equal(ctx.store.ingest(MAC, [delta('req', T0 + HOUR, 1, { bucketStartMs: T0, bucketEndMs: T0 + HOUR })]).late, 1);
});

test('o2 #4 a late gauge that stretches its successor widens spanMax and recomputes the buckets of the old and new spans together', t => {
  const ctx = setup(t);
  // 期望周期 10 秒：先写第 25 秒（覆盖 [15, 25)），汇总后再写第 5 秒，第 25 秒那一点的覆盖拉长成 [5, 25)。
  ctx.store.ingest(MAC, [gauge('cpu', T0 + 25 * SEC, 1)]);
  ctx.clock.t = T0 + 2 * MIN;
  ctx.store.maintain();
  ctx.store.ingest(MAC, [gauge('cpu', T0 + 5 * SEC, 1)]);
  const [stretched] = ctx.store.range({ seriesIds: ['mac/cpu'], from: T0 + 6 * SEC, to: T0 + 12 * SEC }).series;
  assert.deepEqual([stretched.resolution, stretched.coverageRatio, stretched.gaps], ['raw', 1, []]);
  const rows = source => ctx.all('SELECT start, count, covered FROM m1 WHERE series = (SELECT id FROM series WHERE source_id = ?) ORDER BY start', source).map(r => [(r.start - T0) / SEC, r.count, r.covered / SEC]);
  assert.deepEqual(rows('mac'), [[-60, 0, 5], [0, 2, 25]]);
  // 期望周期 60 秒：第 3 分钟那一点先到并已汇总（覆盖第 2 分钟），第 30 秒晚到，把它拉长到第 1、2 分钟：新拉进来的第 1 分钟也要重算。
  const SLOW = { ...NAS, intervalSeconds: 60 };
  ctx.store.ingest(SLOW, [gauge('cpu', T0 + 3 * MIN, 1)]);
  ctx.clock.t = T0 + 5 * MIN;
  ctx.store.maintain();
  ctx.store.ingest(SLOW, [gauge('cpu', T0 + 30 * SEC, 1)]);
  assert.deepEqual(rows('nas'), [[-60, 0, 30], [0, 1, 30], [60, 0, 60], [120, 0, 60], [180, 1, 0]]);
});

test('o2 #5 raw and 1m agree on the duration-weighted average: every span is weighted by its overlap with the window', t => {
  const ctx = setup(t);
  for (let s = 0; s <= 60; s += 10) ctx.store.ingest(MAC, [gauge('cpu', T0 + s * SEC, s ? 0 : 100)]);
  ctx.clock.t = T0 + 2 * MIN;
  const query = maxPoints => ctx.store.range({ seriesIds: ['mac/cpu'], from: T0, to: T0 + MIN, maxPoints }).series[0];
  // 第 0 秒那一点覆盖 [−10 s, 0)，与窗口不相交；第 10 到 60 秒的 0 覆盖整个窗口。
  const raw = query(10), minute = query(5);
  assert.deepEqual([raw.resolution, raw.stats.avg, raw.stats.count, raw.stats.p95], ['raw', 0, 6, 100]);
  assert.deepEqual([minute.resolution, minute.stats.avg], ['1m', 0]);
});

test('o2 #6 describe and storage give a delta series its span end as latestAt', t => {
  const ctx = setup(t);
  const NOON = T0 + 12 * HOUR;
  ctx.clock.t = NOON + 5 * MIN;
  ctx.store.ingest(MAC, [delta('req', NOON + 5 * MIN, 5, { bucketStartMs: NOON, bucketEndMs: NOON + 5 * MIN })]);
  const [described] = ctx.store.describe().series, storage = ctx.store.storage();
  assert.deepEqual([described.earliestAt, described.latestAt], [NOON, NOON + 5 * MIN]);
  assert.deepEqual([storage.sources[0].earliestAt, storage.sources[0].latestAt], [NOON, NOON + 5 * MIN]);
  assert.deepEqual([storage.windows.raw.earliestAt, storage.windows.raw.latestAt], [NOON, NOON + 5 * MIN]);
});

test('o2 #7 a range over many series stays under the host result limit: 16 series × maxPoints 1000 fall back to 15m together', t => {
  const ctx = setup(t);
  const SLOW = { ...MAC, intervalSeconds: 60 };
  const ids = Array.from({ length: 16 }, (_, i) => `s${i}`);
  feed(ctx, SLOW, T0, T0 + 1000 * MIN, MIN, at => ids.map((id, i) => gauge(id, at, (((at - T0) / MIN) % 97 + i) / 7)));
  ctx.clock.t = T0 + 1001 * MIN;
  ctx.store.maintain();
  const seriesIds = ids.map(id => `mac/${id}`), window = { from: T0, to: T0 + 1000 * MIN };
  // 单条序列 1000 个 1 分钟桶不超 maxPoints，仍给 1m。
  assert.equal(ctx.store.range({ ...window, seriesIds: seriesIds.slice(0, 1) }).series[0].resolution, '1m');
  const range = ctx.store.range({ ...window, seriesIds });
  valid('range', range);
  assert.ok(RANGE_MAX_BYTES < 1_048_576);
  assert.ok(Buffer.byteLength(JSON.stringify(range)) <= RANGE_MAX_BYTES);
  assert.deepEqual([range.series.length, [...new Set(range.series.map(s => s.resolution))]], [16, ['15m']]);
});

test('o2 #8 observedAt 0 is a valid timestamp: it passes the protocol schema and is written', t => {
  const ctx = setup(t);
  const zero = gauge('cpu', 0, 1);
  assert.equal(pointProblem(SOURCE.operations.sample.result, { samples: [zero] }, 'sample'), null);
  assert.deepEqual(ctx.store.ingest(MAC, [zero]), { accepted: 1, duplicates: 0, skipped: 0, rejected: 0, late: 0, errors: [] });
  assert.deepEqual(ctx.all('SELECT at, value FROM raw'), [{ at: 0, value: 1 }]);
});

// —— 整体评审第三轮的 4 项回归 ——

// 12:05 维护时容量裁剪把数据删光、截断越过现在：w1 停在 12:04，rawFloor 推到 12:05（w1 < rawFloor）。
function cutPastNow(t) {
  const ctx = setup(t, { maxBytes: 256 * 1024 }), NOON = T0 + 12 * HOUR;
  ctx.clock.t = NOON;
  ctx.store.ingest(MAC, Array.from({ length: 100 }, (_, i) => gauge(`s${i}`, NOON, 1)));
  ctx.store.db.prepare(`WITH RECURSIVE m(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM m WHERE k < 299)
    INSERT INTO raw (series, at, value, dur, flag) SELECT s.id, ? + k * ${SEC}, 1, ${SEC}, 0 FROM series s, m`).run(NOON);
  ctx.clock.t = NOON + 5 * MIN;
  assert.equal(ctx.store.maintain().budget.overBudget, false);
  assert.deepEqual([ctx.store.meta('w1'), ctx.store.meta('rawFloor'), ctx.count('raw'), ctx.count('m1')], [NOON + 4 * MIN, NOON + 5 * MIN, 0, 0]);
  return { ctx, NOON };
}

test('o3 #1 with w1 behind rawFloor, a delta ending exactly at rawFloor is late', t => {
  const { ctx, NOON } = cutPastNow(t);
  const written = ctx.store.ingest(MAC, [delta('req', NOON + 5 * MIN, 2, { bucketStartMs: NOON + 3 * MIN, bucketEndMs: NOON + 5 * MIN })]);
  assert.deepEqual([written.accepted, written.late, ctx.count('raw')], [0, 1, 0]);
});

test('o3 #1 with w1 behind rawFloor, a delta ending past rawFloor is accepted, and live 1m and 15m buckets only count its tail from rawFloor', t => {
  const { ctx, NOON } = cutPastNow(t);
  ctx.clock.t = NOON + 5 * MIN + 30 * SEC;
  assert.equal(ctx.store.ingest(MAC, [delta('req', NOON + 5 * MIN + 30 * SEC, 3, { bucketStartMs: NOON + 3 * MIN, bucketEndMs: NOON + 5 * MIN + 30 * SEC })]).accepted, 1);
  const pick = maxPoints => ctx.store.range({ seriesIds: ['mac/req'], from: NOON + 4 * MIN, to: NOON + 6 * MIN, maxPoints }).series[0];
  // 只有 [12:05, 12:05:30) 算覆盖：[12:04, 12:05) 在 rawFloor 之前，已被容量裁剪删掉。
  const minute = pick(10), quarter = pick(1);
  assert.deepEqual([minute.resolution, minute.effectiveFrom, minute.effectiveTo, minute.coverageRatio], ['1m', NOON + 4 * MIN, NOON + 5 * MIN + 30 * SEC, 30 / 90]);
  assert.deepEqual([quarter.resolution, quarter.effectiveFrom, quarter.coverageRatio], ['15m', NOON, (30 * SEC) / (5 * MIN + 30 * SEC)]);
});

test('o3 #2 gauge and counter averages are duration-weighted whenever spans meet the window, even without a sample in it; with no span time they fall back to the sample mean marked as such', t => {
  const ctx = setup(t);
  // 期望 10 秒：第 60 秒 7（覆盖 [50, 60)），第 120 秒 3（覆盖 [100, 120)）。
  ctx.store.ingest(MAC, [gauge('cpu', T0 + 60 * SEC, 7)]);
  ctx.store.ingest(MAC, [gauge('cpu', T0 + 120 * SEC, 3)]);
  // 期望 60 秒：第 1 分钟 7，第 3 分钟 3（覆盖第 1、2 分钟）。
  const SLOW = { ...NAS, intervalSeconds: 60 };
  ctx.store.ingest(SLOW, [gauge('cpu', T0 + MIN, 7)]);
  ctx.store.ingest(SLOW, [gauge('cpu', T0 + 3 * MIN, 3)]);
  const stats = (id, from, to) => { const [s] = ctx.store.range({ seriesIds: [id], from, to }).series; return [s.resolution, s.stats.count, s.stats.avg, s.stats.avgBasis, s.stats.p95]; };
  ctx.clock.t = T0 + 3 * MIN;
  assert.deepEqual(stats('mac/cpu', T0 + 100 * SEC, T0 + 110 * SEC), ['raw', 0, 3, 'duration', null]);
  assert.deepEqual(stats('mac/cpu', T0 + 60 * SEC, T0 + 61 * SEC), ['raw', 1, 7, 'sample', 7]);
  // 原始点仍在、但窗口已出了原始点保留期：从 1 分钟桶现算。
  ctx.clock.t = T0 + 3 * HOUR;
  assert.deepEqual(stats('nas/cpu', T0 + 2 * MIN, T0 + 3 * MIN), ['1m', 0, 3, 'duration', null]);
  assert.deepEqual(stats('nas/cpu', T0 + 3 * MIN, T0 + 4 * MIN), ['1m', 1, 3, 'sample', null]);
});

test('o3 #3 describe and storage merge the largest endpoint of every level, and start a kept cross-cutoff delta at the purge cutoff', t => {
  const ctx = setup(t);
  const NOON = T0 + 12 * HOUR;
  ctx.clock.t = NOON + 5 * MIN;
  ctx.store.ingest(MAC, [delta('req', NOON + 5 * MIN, 5, { bucketStartMs: NOON, bucketEndMs: NOON + 5 * MIN })]);
  ctx.store.purgeSource({ sourceId: 'mac', beforeAt: NOON + 2 * MIN });
  const window = () => { const [d] = ctx.store.describe({ sourceId: 'mac' }).series, st = ctx.store.storage(); return [[d.earliestAt, d.latestAt], [st.sources[0].earliestAt, st.sources[0].latestAt], [st.windows.raw.earliestAt, st.windows.raw.latestAt]]; };
  assert.deepEqual(window(), Array(3).fill([NOON + 2 * MIN, NOON + 5 * MIN]));
  // 原始点止于 12:00:50，汇总后 1 分钟桶止于 12:01、15 分钟桶止于 12:15：取最大的。
  for (let s = 10; s <= 50; s += 10) ctx.store.ingest(NAS, [gauge('cpu', NOON + s * SEC, 1)]);
  ctx.clock.t = NOON + 20 * MIN;
  ctx.store.maintain();
  const [nas] = ctx.store.describe({ sourceId: 'nas' }).series;
  assert.deepEqual([nas.latestAt, ctx.store.storage().sources.find(s => s.sourceId === 'nas').latestAt], [NOON + 15 * MIN, NOON + 15 * MIN]);
});

test('o3 #4 range picks resolutions against a total point quota before building any points: 16 series × 720 raw points with maxPoints 10000 go to 1m without building raw', t => {
  const ctx = setup(t);
  const ids = Array.from({ length: 16 }, (_, i) => `s${i}`);
  feed(ctx, MAC, T0, T0 + 2 * HOUR, 10 * SEC, at => ids.map(id => gauge(id, at, 1)));
  ctx.clock.t = T0 + 2 * HOUR;
  let built = 0;
  const rawRange = ctx.store.rawRange;
  ctx.store.rawRange = function (...args) { built++; return rawRange.apply(this, args); };
  const window = { from: T0, to: T0 + 2 * HOUR, maxPoints: 10000 };
  assert.ok(16 * 720 > Math.max(RANGE_MAX_POINTS, window.maxPoints));
  const range = ctx.store.range({ ...window, seriesIds: ids.map(id => `mac/${id}`) });
  assert.deepEqual([built, [...new Set(range.series.map(s => s.resolution))], range.series[0].points.length], [0, ['1m'], 120]);
  // 一条序列不超配额，照样按 maxPoints 给 raw。
  const [one] = ctx.store.range({ ...window, seriesIds: ['mac/s0'] }).series;
  assert.deepEqual([built, one.resolution, one.points.length], [1, 'raw', 720]);
});

test('a failure after the database was opened closes the connection and throws that failure, even when closing fails too', t => {
  const dir = mkdtempSync(join(tmpdir(), 'metrics-open-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const opened = [], boom = new Error('建表失败'), { exec, close } = DatabaseSync.prototype;
  let failing = false;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql.includes('CREATE TABLE')) { opened.push(this); if (failing) throw boom; }
    return exec.call(this, sql);
  });
  // 打开之后校验配置不过。
  assert.throws(() => openStore({ stateDir: dir, config: { maxSeries: 0 } }), /须为正整数/);
  failing = true;
  assert.throws(() => openDb(dir), error => error === boom);
  t.mock.method(DatabaseSync.prototype, 'close', function () { close.call(this); throw new Error('关不掉'); });
  assert.throws(() => openDb(dir), error => error === boom);
  assert.deepEqual(opened.map(db => db.isOpen), [false, false, false]);
});
