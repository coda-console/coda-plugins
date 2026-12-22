// observe 自己的健康指标：用生产方辅助库、进程内传输，经同一套目录校验与账本写进（假的）引擎，再用 observe/query@1 查到。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Observe } from '../../../plugins/observe/main.mjs';
import { Query } from '../../../plugins/observe/lib/query.mjs';
import { CATALOG, resultOf, SelfMetrics } from '../../../plugins/observe/lib/self-metrics.mjs';
import { caller, MINUTE, report, rig } from './fake-vm.mjs';
import { cachingQueryRange } from './query-fixtures.mjs';
import { fakeClock, fakeSpawn, stateDir, until } from './fakes.mjs';

const V1 = JSON.parse(readFileSync(new URL('self-metrics-catalog-v1.json', import.meta.url), 'utf8')); // 版本 1 的完整目录，升级用例用
// 目录生效起点之后一百天的整分钟，再偏 25 秒。
const T = Math.floor((CATALOG.from + 100 * 86_400_000) / MINUTE) * MINUTE;
const RESOURCES = 'process_resident_memory_bytes 1234567\nprocess_cpu_seconds_total 8.5\nprocess_open_fds 12\n';

// 不起引擎的 Observe：账本、收件、假引擎与假 VM 用 rig 的，预算状态由测试给；ingest 与自身指标用 Observe 的真代码。
async function setup(t, fetch, at = T + 25_000) {
  const clock = fakeClock(at);
  const r = await rig(t, { dir: stateDir(t), clock });
  const budget = { paused: false, error: null };
  const observe = Object.assign(Object.create(Observe.prototype), { journal: r.journal, engine: r.engine, inbox: r.inbox, budget: { status: () => budget } });
  observe.metrics = new SelfMetrics(observe, { clock, fetch });
  t.after(() => observe.metrics.stop());
  const done = n => until(() => observe.metrics.stats().sent >= n, clock);
  const minute = async n => { clock.advance(MINUTE); await done(n); };
  return { ...r, clock, observe, budget, minute, metrics: observe.metrics };
}
const at = n => T - 10 * MINUTE + n * MINUTE;
const own = (vm, name, labels) => vm.find(name, { producer: 'observe', ...labels }).map(s => [s.ts, s.value]);

test('the catalog is the first batch of health metrics, and the window is taken as a complete one by the real inbox and journal', async t => {
  const { observe, vm, engine, minute, metrics } = await setup(t);
  await engine.ready('clean');
  metrics.start();
  await minute(1);
  assert.equal(metrics.stats().state, 'ready');
  assert.deepEqual(CATALOG.metrics.map(m => [m.name, m.type]), [
    ['observe_ingest_windows_total', 'counter'], ['observe_rejected_samples_total', 'counter'], ['observe_replay_windows_total', 'counter'],
    ['observe_conflicts_total', 'counter'], ['observe_engine_restarts_total', 'counter'], ['observe_budget_paused', 'gauge'],
    ['observe_journal_bytes', 'gauge'], ['observe_engine_resident_memory_bytes', 'gauge'], ['observe_engine_cpu_seconds', 'gauge'],
  ]);
  assert.deepEqual(vm.find('observe_window_complete', { producer: 'observe', node: 'n1' }).map(s => [s.ts, s.value]), [[T + MINUTE, 1]]);
  // 每个已绑定的计数器都写进清单，没发生的显式报 0。
  assert.deepEqual(own(vm, 'observe_replay_windows_total'), [[T + MINUTE, 0]]);
  assert.deepEqual(own(vm, 'observe_engine_restarts_total', { exit: 'abnormal' }), [[T + MINUTE, 0]]);
  assert.equal(vm.find('observe_rejected_samples_total', { producer: 'observe' }).length, CATALOG.metrics[1].labels.reason.length);
  assert.equal(observe.journal.catalogs.get('observe').get(CATALOG.version).metrics.length, 9);
});

test('ingest results, rejection reasons, conflicts, restarts, the budget and the journal size reach the engine and are read back through observe/query@1', async t => {
  const { observe, vm, engine, budget, journal, minute, metrics } = await setup(t);
  await engine.ready('clean');
  const as = caller('producer-a');
  await observe.ingest(report(at(0)), as); // 收下
  await observe.ingest(report(at(0)), as); // 重放
  await observe.ingest(report(at(0), { value: 99 }), as); // 同键异值：冲突，其余是重放，没有新样本被收下
  await observe.ingest(report(at(1), { manifest: false, samples: [{ metric: 'requests_total', labels: { route: 'bogus' }, value: 1 }, { metric: 'queue_depth', value: 2, observedAt: at(2) }] }), as); // 一条标签值不对
  await assert.rejects(observe.ingest({}, as), { code: 'invalid_input' });
  await assert.rejects(observe.ingest(report(at(3)), { machine: 'machine-b', plugin: 'producer-a' }), { code: 'forbidden' });
  budget.paused = true;
  const bytes = journal.bytes;
  metrics.start();
  await minute(1);

  const end = T + MINUTE;
  assert.deepEqual(own(vm, 'observe_ingest_windows_total', { result: 'accepted' }), [[end, 2]]);
  assert.deepEqual(own(vm, 'observe_ingest_windows_total', { result: 'replay' }), [[end, 1]]);
  assert.deepEqual(own(vm, 'observe_ingest_windows_total', { result: 'rejected' }), [[end, 3]]); // 全部冲突的那份、报文不合规、来历不对
  assert.deepEqual(['conflict', 'label_value', 'invalid_input', 'forbidden', 'metric'].map(reason => own(vm, 'observe_rejected_samples_total', { reason })[0][1]), [1, 1, 1, 1, 0]);
  assert.deepEqual(own(vm, 'observe_conflicts_total'), [[end, 1]]);
  assert.deepEqual(own(vm, 'observe_engine_restarts_total', { exit: 'clean' }), [[end, 1]]);
  assert.deepEqual(own(vm, 'observe_budget_paused'), [[end, 1]]);
  assert.deepEqual(own(vm, 'observe_journal_bytes'), [[end, bytes]]);
  assert.equal(vm.find('observe_window_complete', { producer: 'observe' })[0].value, 1);

  // 下一分钟：引擎异常重启，重放把账本里留着的窗口写回引擎；自己上一个窗口也算 accepted。
  budget.paused = false;
  engine.down();
  await engine.ready('abnormal');
  const replayed = journal.health.replayed;
  assert.ok(replayed >= 2);
  await minute(2);
  assert.deepEqual(own(vm, 'observe_replay_windows_total').at(-1), [T + 2 * MINUTE, replayed]);
  assert.deepEqual(own(vm, 'observe_engine_restarts_total', { exit: 'abnormal' }), [[end, 0], [T + 2 * MINUTE, 1]]);
  assert.deepEqual(own(vm, 'observe_budget_paused').at(-1), [T + 2 * MINUTE, 0]);
  assert.deepEqual(own(vm, 'observe_ingest_windows_total', { result: 'accepted' }).at(-1), [T + 2 * MINUTE, 1]);

  // 用 observe/query@1 的预置查询读回：计数按窗口，且窗口都是完整的。
  const now = () => T + 10 * MINUTE;
  vm.queryRange = cachingQueryRange(vm, now);
  const query = new Query({ access: () => engine.access(), clock: { now } });
  const count = await query.range({ preset: 'count', metric: 'observe_ingest_windows_total', by: ['result'], producer: 'observe', from: T + MINUTE, to: T + 2 * MINUTE, stepMs: MINUTE });
  const series = Object.fromEntries(count.series.map(s => [s.labels.result, s.points.map(p => [p.t, p.state, p.v])]));
  assert.deepEqual(series.accepted, [[T + MINUTE, 'value', 2], [T + 2 * MINUTE, 'value', 1]]);
  assert.deepEqual(series.rejected, [[T + MINUTE, 'value', 3], [T + 2 * MINUTE, 'value', 0]]);
  assert.equal(count.excludedWindows, 0);
  const expr = await query.range({ expr: 'sum_over_time(observe_journal_bytes[1m])', from: T + MINUTE, to: T + 2 * MINUTE, stepMs: MINUTE });
  assert.deepEqual(expr.series[0].labels.producer, 'observe');
  assert.equal(expr.series[0].points.find(p => p.t === end).v, bytes);
  // 状态里看得到自己的目录。
  const catalog = observe.journal.catalogs.get('observe').get(CATALOG.version);
  assert.deepEqual(catalog.from, CATALOG.from);
});

test('a window is counted by its receipt: new samples accepted, a pure replay replay, and nothing taken in (all conflicts) rejected', async t => {
  const { observe, vm, engine, minute, metrics } = await setup(t);
  await engine.ready('clean');
  const as = caller('producer-a');
  const only = value => report(at(0), { manifest: false, samples: [{ metric: 'requests_total', labels: { route: 'list' }, value }] });
  await observe.ingest(only(3), as);
  await observe.ingest(only(3), as);
  const conflict = await observe.ingest(only(4), as);
  assert.deepEqual([conflict.samples.accepted, conflict.samples.duplicates, conflict.rejected.map(r => r.reason)], [0, 0, ['conflict']]);
  metrics.start();
  await minute(1);
  const result = name => own(vm, 'observe_ingest_windows_total', { result: name });
  assert.deepEqual([result('accepted'), result('replay'), result('rejected')], [[[T + MINUTE, 1]], [[T + MINUTE, 1]], [[T + MINUTE, 1]]]);
  assert.deepEqual(own(vm, 'observe_conflicts_total'), [[T + MINUTE, 1]]);
  // 什么样本都没带的窗口（只有清单）不算被拒。
  assert.equal(resultOf({ samples: { received: 0, accepted: 0, duplicates: 0 }, rejected: [] }), 'accepted');
});

test('upgrading the catalog version: a ledger that already bound version 1 takes the version 2 self metrics', async t => {
  // 假时钟停在新目录生效起点之后一点；账本里已有版本 1 的窗口，终点早于新目录的 from。
  const { observe, vm, engine, journal, minute, metrics } = await setup(t, undefined, CATALOG.from + 5 * MINUTE + 25_000);
  await engine.ready('clean');
  const old = { catalog: V1, window: { start: CATALOG.from - 11 * MINUTE, end: CATALOG.from - 10 * MINUTE }, samples: [{ metric: 'observe_replay_windows_total', value: 0 }], manifest: [{ metric: 'observe_replay_windows_total', value: 0 }] };
  const receipt = await observe.ingest(old, { machine: 'machine-a', plugin: 'observe' });
  assert.deepEqual([receipt.state, receipt.complete], ['written', true]);
  assert.deepEqual([...journal.catalogs.get('observe').keys()], [1]);
  // 同一个版本号、换了内容，旧账本会拒收：这就是改目录必须升版本的原因。
  const sameVersion = { ...old, catalog: { ...CATALOG, version: 1 }, window: { start: CATALOG.from + 5 * MINUTE, end: CATALOG.from + 6 * MINUTE } };
  await assert.rejects(observe.ingest(sameVersion, { machine: 'machine-a', plugin: 'observe' }), { code: 'conflict' });

  metrics.start();
  await minute(1);
  assert.equal(metrics.stats().diagnostic, null);
  assert.deepEqual([...journal.catalogs.get('observe').keys()].sort(), [1, 2]);
  const end = CATALOG.from + 6 * MINUTE;
  assert.deepEqual(vm.find('observe_window_complete', { producer: 'observe' }).map(s => [s.ts, s.value]), [[CATALOG.from - 10 * MINUTE, 1], [end, 1]]);
  assert.deepEqual(own(vm, 'observe_replay_windows_total'), [[CATALOG.from - 10 * MINUTE, 0], [end, 0]]);
  assert.equal(own(vm, 'observe_ingest_windows_total', { result: 'replay' }).length, 1);
});

test('the engine memory and CPU come from the engine /metrics with credentials, once a minute, and a read that fails leaves a gap rather than a zero', async t => {
  const reads = [];
  const fetch = async (url, init) => {
    reads.push([url, init.headers.authorization]);
    if (reads.length > 2) throw new Error('引擎不回答');
    return { ok: true, text: async () => RESOURCES };
  };
  const { vm, engine, minute, metrics } = await setup(t, fetch);
  await engine.ready('clean');
  metrics.start();
  await minute(1); // 封窗时才发起第一次读取：这个窗口还没有读数
  assert.deepEqual(own(vm, 'observe_engine_resident_memory_bytes'), []);
  await minute(2);
  await minute(3);
  await minute(4);
  assert.equal(reads.length, 4);
  assert.ok(reads.every(([url, auth]) => url === `${engine.access().url}/metrics` && auth === engine.access().headers.authorization));
  assert.deepEqual(own(vm, 'observe_engine_resident_memory_bytes'), [[T + 2 * MINUTE, 1234567], [T + 3 * MINUTE, 1234567]]);
  assert.deepEqual(own(vm, 'observe_engine_cpu_seconds'), [[T + 2 * MINUTE, 8.5], [T + 3 * MINUTE, 8.5]]);
  assert.equal(vm.find('observe_window_complete', { producer: 'observe' }).length, 4);
});

test('Observe wires the self metrics: reports in the engine through the in-process transport, counts the host handler, and stops with the module', async t => {
  const dir = stateDir(t), bin = join(dir, 'victoria-metrics'), fake = fakeSpawn();
  writeFileSync(bin, '');
  chmodSync(bin, 0o755);
  const handlers = new Map();
  const coda = {
    plugin: { state: dir }, spawn: fake.spawn,
    settings: { get: async () => ({}), onChange: () => ({ dispose() {} }) },
    handle: (kind, operation, fn) => { handlers.set(`${kind} ${operation}`, fn); return { dispose() {} }; },
    delete: async () => {},
    put: async () => ({ owner: 'machine-a', id: 'r1' }),
    error: (code, message, extra) => Object.assign(new Error(message), { code, ...extra }),
  };
  const observe = new Observe(coda, { binary: bin });
  t.after(() => observe.stop());
  await observe.start();
  await until(() => observe.metrics.producer.state === 'ready' && observe.engine.status().state === 'ready');
  await assert.rejects(handlers.get('observe/inbox@1 report')({}, { caller: { machine: 'machine-a', plugin: 'producer-a' } }), { code: 'invalid_input' });
  await assert.rejects(handlers.get('observe/inbox@1 report')({}, { caller: { machine: 'machine-b', plugin: 'producer-a' } }), { code: 'forbidden' });
  assert.equal(observe.metrics.windows.rejected.value, 2);
  assert.equal(observe.metrics.restarts.unknown.value, 1, 'the first ready of the engine is counted, no stop record before it');
  await observe.stop();
  assert.equal(observe.metrics.producer.stopped, true);
});
