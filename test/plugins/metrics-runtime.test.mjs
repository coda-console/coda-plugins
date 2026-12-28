// 观测存储（plugins/metrics）第二块：常驻运行时。用 test/helpers/mock-coda.mjs 的内存宿主跑激活与停下（执行 coda.onDispose 登记的清理）：
// 只拉本机 owner 的来源、单源防重入与超时与错误隔离、高频采样不高频发布而 purge-source / apply-retention 立即刷新预览、
// 0 来源与来源停用后维护照常裁剪、6 个协议处理器端到端、设置热更新不覆盖已持久化的保留策略、停下与激活失败时干净收尾，
// 以及第 1 块遗留的 #8（超长错误文案截断、超预算与回到预算内的双向核定）。时钟用 node:test 的 mock.timers，库建在临时目录。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock, test } from 'node:test';
import { load } from '../helpers/lifecycle.mjs';
import { createMockCoda, TEST_OWNER } from '../helpers/mock-coda.mjs';
import * as main from '../../plugins/metrics/main.mjs';
import { PREVIEW_MAX_BYTES, previewBytes } from '../../plugins/metrics/lib/preview.mjs';
import { Scheduler, SOURCE, SAMPLE_TIMEOUT_MS } from '../../plugins/metrics/lib/scheduler.mjs';
import { ERROR_MAX, openStore } from '../../plugins/metrics/lib/store.mjs';

const MANIFEST = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(new URL('../../plugins/metrics/package.json', import.meta.url), 'utf8')));
const PROTOCOLS = MANIFEST.contributes.protocols;
const SERIES = 'metrics/series@1', MACHINE = 'coda/machine@1';
const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 0, 1);

const oid = name => createHash('md5').update(name).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, 'coda://machines/$1-$2-$3-$4-$5');
const spec = id => ({ objectId: oid(id), name: `Source ${id}`, sourceType: 'machine', intervalSeconds: 10 });
const mine = id => ({ kind: SOURCE, id, owner: TEST_OWNER, plugin: 'collector', spec: spec(id) });
const theirs = id => ({ kind: SOURCE, id, owner: 'other-machine', plugin: 'collector', spec: spec(id) });
const machine = { kind: MACHINE, id: TEST_OWNER, owner: TEST_OWNER, plugin: 'coda', spec: { name: 'Mac Studio' } };
const gauge = (seriesId, value = 50, extra = {}) => ({ seriesId, name: seriesId, unit: '%', kind: 'gauge', observedAt: Date.now(), value, quality: 'ok', ...extra });
const sampled = async () => ({ samples: [gauge('cpu', 50, { overview: true })] });

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
const advance = async (ms, step = ms) => { for (let left = ms; left > 0; left -= step) { mock.timers.tick(Math.min(step, left)); await settle(); } };
const deferred = () => { const d = {}; d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject })); return d; };

// 内存宿主 + 假时钟 + 来源的 sample 行为：behaviors[id]() 返回这次 sample 的结果。calls 记每次 sample，peak 记同一来源同时在途的最大次数，
// replaces 记每次 coda.replace 的记录；leak 为真时 list 不看 scope（模拟宿主把别的机器的记录也交了过来）。
function world(t, { records = [], settings = {}, behaviors = {}, leak = false, uses = MANIFEST.uses } = {}) {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  const dir = mkdtempSync(join(tmpdir(), 'metrics-runtime-'));
  const host = createMockCoda({ plugin: { id: 'metrics', state: dir, protocols: PROTOCOLS }, settings, records });
  const w = { host, dir, calls: [], signals: [], peak: {}, active: {}, replaces: [], behaviors, handlers: [], lists: [], hidden: new Set() };
  const { list, watch, replace, handle } = host.coda;
  // 模块接口只能碰清单 uses 里声明过的协议（自己拥有的 metrics/series@1 除外）：没声明就是 forbidden，像真实宿主一样。
  const declared = kind => { if (kind !== SERIES && !(kind in uses)) throw Object.assign(new Error(`没有在 uses 里声明 ${kind}`), { code: 'forbidden' }); };
  host.coda.list = async (kind, filter) => { declared(kind); w.lists.push([kind, filter]); return (await list(kind, leak ? { ...filter, scope: 'available' } : filter)).filter(entry => !w.hidden.has(entry.id)); };
  host.coda.watch = async (kind, ...rest) => { declared(kind); return watch(kind, ...rest); };
  host.coda.replace = (kind, items) => {
    w.replaces.push(structuredClone(items));
    if (w.replaceFails) return Promise.reject(new Error(w.replaceFails));
    return w.gate ? w.gate.promise.then(() => replace(kind, items)) : replace(kind, items);
  };
  host.coda.handle = (kind, operation, fn) => { w.handlers.push([operation, fn]); return handle(kind, operation, fn); };
  host.coda.query = async (ref, operation, input, options) => {
    assert.deepEqual([ref.kind, operation, input], [SOURCE, 'sample', {}]);
    declared(ref.kind);
    assert.equal(options.timeout, SAMPLE_TIMEOUT_MS);
    assert.ok(options.signal instanceof AbortSignal);
    w.signals.push({ id: ref.id, signal: options.signal });
    w.calls.push({ id: ref.id, at: Date.now() });
    w.active[ref.id] = (w.active[ref.id] ?? 0) + 1;
    w.peak[ref.id] = Math.max(w.peak[ref.id] ?? 0, w.active[ref.id]);
    try { return await (w.behaviors[ref.id] ?? sampled)(); } finally { w.active[ref.id]--; }
  };
  w.count = id => w.calls.filter(call => call.id === id).length;
  w.ref = { kind: SERIES, id: 'metrics-record' };
  w.call = (operation, input) => host.call(w.ref, operation, input);
  // 缩短保留期：先预览，再带预览令牌应用。
  w.shorten = async input => w.call('apply-retention', { ...input, previewToken: (await w.call('preview-retention', input)).previewToken });
  w.record = async () => (await host.coda.list(SERIES, { scope: 'local' }))[0]?.spec;
  w.start = async () => { w.plugin = await load(main, host.coda); await settle(); };
  w.stop = async () => { await w.plugin?.stop(); };
  t.after(async () => { await w.stop(); host.close(); mock.timers.reset(); rmSync(dir, { recursive: true, force: true }); });
  return w;
}

test('only sources owned by this machine are pulled, even when the host leaks other machines\' records', async t => {
  const w = world(t, { records: [machine, mine('mac'), theirs('nas'), { ...mine('stranger'), owner: 'someone-else' }], leak: true });
  await w.start();
  await advance(1);
  await advance(10 * SEC, SEC);
  assert.deepEqual([...new Set(w.calls.map(call => call.id))], ['mac']);
  assert.ok(w.count('mac') >= 2);
  assert.deepEqual((await w.call('storage')).sources.map(source => source.sourceId), ['mac']);
  assert.ok(w.lists.filter(([kind]) => kind === SOURCE).every(([, filter]) => filter.scope === 'local'));
});

test('without a local machine record nothing is pulled, and a machine learned later starts the sampling', async t => {
  const w = world(t, { records: [mine('mac')] });
  await w.start();
  await advance(30 * SEC, 10 * SEC);
  assert.equal(w.calls.length, 0);
  // 本机 ID 一旦可知，下一次对账就开始采样（直接用调度器，ID 由测试给）。
  await w.stop();
  let self = null;
  const store = openStore({ stateDir: w.dir, now: () => Date.now() });
  const scheduler = new Scheduler({ coda: w.host.coda, store, self: () => self, intervalMs: 10 * SEC, notify() {} });
  t.after(() => { scheduler.stop(); store.close(); });
  await scheduler.start();
  await advance(1);
  assert.equal(w.calls.length, 0);
  self = TEST_OWNER;
  await scheduler.reconcile();
  await advance(1);
  assert.deepEqual(w.calls.map(call => call.id), ['mac']);
});

test('a source is never sampled twice at once; a slow source is recorded as timed out but stays occupied until it returns, then backs off; a failing one is recorded; neither disturbs the others', async t => {
  let slowCalls = 0, release;
  const w = world(t, {
    records: [machine, mine('fast'), mine('slow'), mine('bad')],
    behaviors: {
      slow: () => (++slowCalls === 1 ? new Promise(resolve => { release = resolve; }) : sampled()),
      bad: async () => { throw new Error('boom'); },
    },
  });
  const store = openStore({ stateDir: w.dir, now: () => Date.now() });
  const scheduler = new Scheduler({ coda: w.host.coda, store, self: () => TEST_OWNER, intervalMs: 10 * SEC, notify() {} });
  t.after(() => { scheduler.stop(); store.close(); });
  await scheduler.start();
  await advance(1);
  assert.deepEqual([w.count('fast'), w.count('slow'), w.count('bad')], [1, 1, 1]);
  const state = id => scheduler.status().find(source => source.id === id);
  assert.equal(state('bad').state, 'error');
  assert.equal(state('bad').error, 'boom');
  // 慢来源还没返回：周期到了也不重叠发起；快的照常采。
  await advance(10 * SEC);
  assert.equal(w.count('slow'), 1);
  assert.equal(w.count('fast'), 2);
  // 超时只记账（错误、退避计数、signal），在途的占位不放开：超过超时加退避期也不会并发重入。
  await advance(5 * SEC + 200);
  assert.match(state('slow').error, /没有返回/);
  assert.equal(state('slow').state, 'error');
  assert.equal(w.signals.find(call => call.id === 'slow').signal.aborted, true);
  await advance(60 * SEC, 5 * SEC);
  assert.deepEqual([w.count('slow'), w.active.slow, w.peak.slow], [1, 1, 1]);
  // 原查询终于返回：晚到的结果不写库；占位这时才放开，按退避（20 秒）再试一次，这次成功，状态恢复。
  release({ samples: [gauge('late')] });
  await settle();
  assert.deepEqual(store.describe({ sourceId: 'slow' }).series, []);
  await advance(10 * SEC, SEC);
  assert.equal(w.count('slow'), 1);
  await advance(11 * SEC, SEC);
  assert.equal(w.count('slow'), 2);
  assert.equal(state('slow').state, 'ok');
  assert.equal(state('slow').error, undefined);
  assert.equal(state('fast').state, 'ok');
  assert.ok(w.count('fast') >= 8, String(w.count('fast')));
  assert.equal(state('bad').error, 'boom');
  assert.ok(w.count('bad') < w.count('fast'));
  assert.deepEqual(Object.values(w.peak), [1, 1, 1]);
  assert.deepEqual(store.describe({ sourceId: 'fast' }).series.map(series => series.sourceSeriesId), ['cpu']);
  assert.deepEqual(store.describe({ sourceId: 'slow' }).series.map(series => series.sourceSeriesId), ['cpu']);
  assert.deepEqual(store.describe({ sourceId: 'bad' }).series, []);
});

test('the manifest declares reading coda/machine@1, and without it no machine is known and nothing is pulled', async t => {
  assert.ok(MANIFEST.uses['coda/machine@1'].includes('read'));
  mock.method(console, 'error', () => {});
  const { 'coda/machine@1': removed, ...uses } = MANIFEST.uses;
  assert.ok(removed);
  const w = world(t, { records: [machine, mine('mac')], uses });
  await w.start();
  await advance(30 * SEC, 10 * SEC);
  assert.equal(w.calls.length, 0);
});

test('when the local identity becomes null or changes, old sources are withdrawn at once and in-flight results are dropped; a restored identity rebuilds them', async t => {
  let release;
  const w = world(t, { records: [mine('mac'), mine('hang')], behaviors: { hang: () => new Promise(resolve => { release = resolve; }) } });
  const store = openStore({ stateDir: w.dir, now: () => Date.now() });
  let self = TEST_OWNER;
  const scheduler = new Scheduler({ coda: w.host.coda, store, self: () => self, intervalMs: 10 * SEC, notify() {} });
  t.after(() => { scheduler.stop(); store.close(); });
  await scheduler.start();
  await advance(1);
  assert.deepEqual([w.count('mac'), w.count('hang')], [1, 1]);
  assert.equal(scheduler.status().length, 2);

  // 身份失效：不用等列表，当场撤掉；没有任何计时器再采；在途的结果回来也丢。
  self = null;
  scheduler.reconcile();
  assert.deepEqual(scheduler.status(), []);
  assert.equal(w.signals.find(call => call.id === 'hang').signal.aborted, true);
  await advance(60 * SEC, 10 * SEC);
  assert.deepEqual([w.count('mac'), w.count('hang')], [1, 1]);
  release({ samples: [gauge('stale')] });
  await settle();
  assert.deepEqual(store.describe({ sourceId: 'hang' }).series, []);
  const stored = store.describe({ sourceId: 'mac' }).series.length;

  // 换成别的身份：这些记录不归它，一个都不建；采样与写入照旧停着。
  self = 'another-machine';
  await scheduler.reconcile();
  assert.deepEqual(scheduler.status(), []);
  await advance(30 * SEC, 10 * SEC);
  assert.deepEqual([w.count('mac'), w.count('hang')], [1, 1]);

  // 身份恢复：重新对账建表，马上采样。
  self = TEST_OWNER;
  await scheduler.reconcile();
  assert.deepEqual(scheduler.status().map(source => source.id).sort(), ['hang', 'mac']);
  await advance(1);
  assert.equal(w.count('mac'), 2);
  assert.equal(store.describe({ sourceId: 'mac' }).series.length, stored);
  assert.equal(w.count('hang'), 2);
});

test('a source whose query is still in flight when the identity is withdrawn is not queried again after the identity returns until the old query has settled', async t => {
  let release;
  const w = world(t, { records: [mine('hang')], behaviors: { hang: () => new Promise(resolve => { release = resolve; }) } });
  const store = openStore({ stateDir: w.dir, now: () => Date.now() });
  let self = TEST_OWNER;
  const scheduler = new Scheduler({ coda: w.host.coda, store, self: () => self, intervalMs: 10 * SEC, notify() {} });
  t.after(() => { scheduler.stop(); store.close(); });
  await scheduler.start();
  await advance(1);
  assert.equal(w.count('hang'), 1);
  self = null;
  scheduler.reconcile();
  assert.deepEqual(scheduler.status(), []);
  self = TEST_OWNER;
  await scheduler.reconcile();
  assert.equal(scheduler.status().length, 1);
  // 身份已经恢复、新来源也建好了，但旧查询还没结束：不并发再发。
  await advance(120 * SEC, 10 * SEC);
  assert.deepEqual([w.count('hang'), w.active.hang, w.peak.hang], [1, 1, 1]);
  // 旧查询结束：它的（旧身份代际的）结果丢弃，新来源这才发第一次查询。
  release({ samples: [gauge('stale')] });
  await settle();
  assert.deepEqual(store.describe({ sourceId: 'hang' }).series, []);
  await advance(1);
  assert.equal(w.count('hang'), 2);
  assert.deepEqual([w.active.hang, w.peak.hang], [1, 1]);
});

test('the sample period is max(global, source) and follows a changed global period', async t => {
  const w = world(t, { records: [machine, { ...mine('slowpoke'), spec: { ...spec('slowpoke'), intervalSeconds: 30 } }, mine('mac')], settings: { 'metrics.sampleIntervalSeconds': 20 } });
  await w.start();
  await advance(1);
  await advance(35 * SEC, SEC);
  assert.deepEqual([w.count('mac'), w.count('slowpoke')], [2, 2]);
  await w.host.setSettings({ 'metrics.sampleIntervalSeconds': 40 });
  await advance(30 * SEC, SEC);
  assert.deepEqual([w.count('mac'), w.count('slowpoke')], [3, 2]);
  await advance(30 * SEC, SEC);
  assert.deepEqual([w.count('mac'), w.count('slowpoke')], [3, 3]);
});

test('sampling does not republish the discovery record; start, a changed series set, purge-source and apply-retention do, while a quiet minute tick does not', async t => {
  const w = world(t, { records: [machine, mine('mac')] });
  await w.start();
  // 启动就绪一次；第一批写入带来新来源与新序列，再一次。
  assert.equal(w.replaces.length, 1);
  await advance(1);
  assert.equal(w.replaces.length, 2);
  await advance(50 * SEC, 10 * SEC);
  assert.ok(w.count('mac') >= 5);
  assert.equal(w.replaces.length, 2);
  // 60 秒维护 tick 刷新预览缓存但不发布发现记录：距上次发布未满 5 分钟。
  await advance(10 * SEC, 10 * SEC);
  assert.equal(w.replaces.length, 2);
  const record = await w.record();
  assert.deepEqual([record.name, record.machineName, record.sourceCount, record.seriesCount], ['观测存储', 'Mac Studio', 1, 1]);
  assert.ok(previewBytes(record.previews) <= PREVIEW_MAX_BYTES);
  assert.deepEqual((await w.host.coda.list(SERIES, { scope: 'local' })).map(entry => entry.key), ['local']);

  await advance(5 * SEC);
  await w.shorten({ rawRetentionHours: 1, m1RetentionHours: 24, m15RetentionDays: 7 });
  assert.equal(w.replaces.length, 3);
  // 清除后立刻不再残留在目录预览里，不用等下一个周期。
  await w.call('purge-source', { sourceId: 'mac', beforeAt: Date.now() });
  assert.equal(w.replaces.length, 4);
  assert.deepEqual(w.replaces.at(-1)[0].spec.previews.items, []);
  assert.equal(w.replaces.at(-1)[0].spec.seriesCount, 0);
  assert.equal((await w.record()).seriesCount, 0);
  // 之后的采样让序列重新出现：集合变了，再发布一次。
  await advance(10 * SEC, 10 * SEC);
  assert.equal(w.replaces.length, 5);
  assert.equal((await w.record()).seriesCount, 1);
});

test('a quiet minute tick refreshes previews without publishing; periodic publishing is throttled to 5 minutes, and explicit changes publish at once', async t => {
  const w = world(t, { records: [machine, mine('mac')], behaviors: { mac: async () => ({ samples: [gauge('cpu', 50, { overview: true })] }) } });
  await w.start();
  assert.equal(w.replaces.length, 1);
  await advance(1);
  assert.equal(w.replaces.length, 2);
  // 60 秒安静维护 tick：不新增 replace。
  await advance(60 * SEC, SEC);
  assert.equal(w.replaces.length, 2);
  // 推进满 5 分钟：最多在节流点因内容确有差异新增 1 次发布。
  await advance(5 * MIN, SEC);
  assert.equal(w.replaces.length, 3);
  // apply-retention 与 purge-source 完成后立即发布，不等节流。
  const applied = await w.call('apply-retention', { rawRetentionHours: 5 });
  assert.equal(applied.previewSynced, true);
  assert.equal(w.replaces.length, 4);
  const purged = await w.call('purge-source', { sourceId: 'mac', beforeAt: Date.now() });
  assert.equal(purged.previewSynced, true);
  assert.equal(w.replaces.length, 5);
});

test('a failed discovery publish stays dirty and is retried on the very next 60-second tick without waiting for the 5-minute throttle', async t => {
  mock.method(console, 'error', () => {});
  let send = true;
  const w = world(t, { records: [machine, mine('mac')], behaviors: { mac: async () => ({ samples: send ? [gauge('cpu', 50)] : [] }) } });
  await w.start();
  await advance(1);
  send = false;
  assert.equal(w.replaces.length, 2);
  w.replaceFails = 'EIO: 磁盘满了';
  const applied = await w.call('apply-retention', { rawRetentionHours: 5 });
  assert.equal(applied.previewSynced, false);
  assert.match(applied.previewError, /^发布发现记录失败：EIO/);
  assert.equal(w.replaces.length, 3);
  w.replaceFails = null;
  // 未到下一轮维护 tick 前不补发。
  await advance(30 * SEC, SEC);
  assert.equal(w.replaces.length, 3);
  // 下一个 60 秒维护 tick 立即补发，不等 5 分钟节流。
  await advance(31 * SEC, SEC);
  assert.equal(w.replaces.length, 4);
});

test('a changed active source set publishes the discovery record at once, without waiting for the 5-minute throttle', async t => {
  const w = world(t, { records: [machine, mine('mac'), mine('nas')] });
  await w.start();
  await advance(1);
  const published = w.replaces.length;
  w.hidden.add('nas');
  await advance(60 * SEC, 10 * SEC);
  assert.equal(w.replaces.length, published + 1);
  assert.deepEqual((await w.record()).previews.items.map(item => item.sourceId), ['mac']);
});

test('when a preview refresh is skipped for being over budget, status and source-set changes still publish at once, quiet over-budget ticks do not republish, and restoring budget publishes the refreshed preview', async t => {
  // 容量压到 2KB，让维护轮把文件核定成超预算（真实设置以 MB 计，这里用分数触发跳过刷新）。
  const w = world(t, { records: [machine, mine('mac'), mine('nas')], settings: { 'metrics.maxStorageMB': 2048 / (1024 * 1024) } });
  await w.start();
  await advance(1);
  assert.deepEqual((await w.record()).previews.items.map(item => item.sourceId).sort(), ['mac', 'nas']);
  const published = w.replaces.length;
  const status = async () => (await w.host.coda.list(SERIES, { scope: 'local' }))[0]?.status;
  // 60 秒维护核定超预算：预览刷新被跳过，但状态变成 overBudget: true，仍基于当前 item 立即发布，不等 5 分钟。
  await advance(60 * SEC, SEC);
  assert.equal((await status()).overBudget, true);
  assert.equal(w.replaces.length, published + 1);
  // 下一轮维护把 lastError 从“裁剪了 …”变成“已无可删的历史”，这是真实状态变化，仍立即发布一次。
  await advance(MIN, SEC);
  assert.equal(w.replaces.length, published + 2);
  // 此后连续无变化的超预算 tick：跳过刷新、内容也没变，不重复用同一份内容 replace。
  await advance(3 * MIN, SEC);
  assert.equal(w.replaces.length, published + 2);
  // 超预算期间来源集合变化，仍立即发布当前 item。
  w.hidden.add('nas');
  await advance(MIN, SEC);
  assert.equal(w.replaces.length, published + 3);
  assert.deepEqual((await w.record()).previews.items.map(item => item.sourceId), ['mac']);
  // 恢复预算后下一次维护刷新成功，立即发布刷新后的预览，而不是等 5 分钟节流。
  await w.host.setSettings({ 'metrics.maxStorageMB': 128 });
  await advance(MIN, SEC);
  assert.equal((await status()).overBudget, false);
  assert.equal(w.replaces.length, published + 4);
  const recovered = await w.record();
  assert.deepEqual(recovered.previews.items.map(item => item.sourceId), ['mac']);
  assert.ok(recovered.previews.items[0].values.every(value => value === null));
});

test('apply-retention and purge-source keep the committed change when publishing fails, say so with a sanitized error, and the next maintenance retries', async t => {
  mock.method(console, 'error', () => {});
  const w = world(t, { records: [machine, mine('mac')] });
  await w.start();
  await advance(1);
  await advance(50 * SEC, 10 * SEC);
  assert.equal((await w.call('apply-retention', { rawRetentionHours: 5 })).previewSynced, true);
  assert.equal((await w.call('apply-retention', { rawRetentionHours: 5 })).previewError, null);

  w.replaceFails = `EACCES: permission denied, open '${w.dir}/directory.json'`;
  const applied = await w.shorten({ rawRetentionHours: 1, m1RetentionHours: 24, m15RetentionDays: 7 });
  assert.equal(applied.previewSynced, false);
  assert.match(applied.previewError, /^发布发现记录失败：EACCES/);
  assert.ok(!applied.previewError.includes(w.dir) && applied.previewError.length <= 200, applied.previewError);
  assert.equal((await w.call('storage')).retention.rawRetentionHours, 1);
  await advance(5 * SEC);
  const purged = await w.call('purge-source', { sourceId: 'mac', beforeAt: Date.now() });
  assert.deepEqual([purged.previewSynced, purged.deletedPoints > 0], [false, true]);
  assert.equal((await w.call('describe', {})).series.length, 0);
  assert.notEqual((await w.record()).seriesCount, 0);

  // 恢复之后不用再操作：下一轮维护自动补发，目录里的记录跟上已提交的清除；之后的操作报告同步。
  w.replaceFails = null;
  await advance(MIN, 10 * SEC);
  assert.equal((await w.record()).seriesCount, 1);
  const again = await w.call('apply-retention', { rawRetentionHours: 1 });
  assert.deepEqual([again.previewSynced, again.previewError], [true, null]);
});

test('a failed preview recompute after apply-retention is reported, not swallowed, and recovers on the next maintenance', async t => {
  mock.method(console, 'error', () => {});
  const w = world(t, { records: [machine, mine('mac')] });
  await w.start();
  await advance(1);
  await advance(20 * SEC, 10 * SEC);
  const other = new DatabaseSync(join(w.dir, 'metrics.sqlite'));
  t.after(() => other.close());
  other.exec('ALTER TABLE previews RENAME TO previews_away');
  const applied = await w.shorten({ rawRetentionHours: 1, m1RetentionHours: 24, m15RetentionDays: 7 });
  assert.equal(applied.previewSynced, false);
  assert.match(applied.previewError, /^刷新预览失败：/);
  assert.equal((await w.call('storage')).retention.rawRetentionHours, 1);
  other.exec('ALTER TABLE previews_away RENAME TO previews');
  await advance(MIN, 10 * SEC);
  const synced = await w.call('apply-retention', {});
  assert.deepEqual([synced.previewSynced, synced.previewError], [true, null]);
});

test('a preview refresh skipped for being over budget is reported by apply-retention and purge-source, publishes nothing stale, and recovers once back within budget', async t => {
  const w = world(t, { records: [machine, mine('mac')] });
  await w.start();
  await advance(1);
  await advance(20 * SEC, 10 * SEC);
  const other = new DatabaseSync(join(w.dir, 'metrics.sqlite'));
  t.after(() => other.close());
  other.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('status', '{"overBudget":true,"lastError":"over_budget：测试","updatedAt":1}')`);
  const published = w.replaces.length;
  const applied = await w.shorten({ rawRetentionHours: 1, m1RetentionHours: 24, m15RetentionDays: 7 });
  assert.deepEqual([applied.previewSynced, applied.previewError], [false, '预览没有刷新：超出容量预算，暂停写入']);
  assert.equal((await w.call('storage')).retention.rawRetentionHours, 1);
  await advance(5 * SEC);
  const purged = await w.call('purge-source', { sourceId: 'mac', beforeAt: Date.now() });
  assert.deepEqual([purged.previewSynced, purged.deletedPoints > 0], [false, true]);
  assert.equal(w.replaces.length, published);
  // 维护把状态核回预算内之后，下一次刷新补发，操作也报告同步。
  await advance(MIN, 10 * SEC);
  assert.ok(w.replaces.length > published);
  const synced = await w.call('apply-retention', {});
  assert.deepEqual([synced.previewSynced, synced.previewError], [true, null]);
});

test('maintenance keeps pruning with zero sources, and after the only source is withdrawn', async t => {
  const w = world(t, { records: [machine, mine('mac')], settings: { 'metrics.rawRetentionHours': 1, 'metrics.m1RetentionHours': 2, 'metrics.m15RetentionDays': 1 } });
  await w.start();
  await advance(1);
  await advance(30 * SEC, 10 * SEC);
  const stored = async () => (await w.call('storage')).sources[0];
  assert.ok((await stored()).rawPoints >= 3);
  w.hidden.add('mac');
  // 来源撤掉后，下一轮维护对账时发现，之后不再采；原始点过期后汇总进 1 分钟桶再删，1 分钟桶再过期汇总进 15 分钟桶。
  await advance(MIN + 1, 10 * SEC);
  const queried = w.calls.length;
  await advance(90 * MIN, MIN);
  assert.equal(w.calls.length, queried);
  const mid = await stored();
  assert.deepEqual([mid.rawPoints, mid.m1Buckets > 0], [0, true]);
  await advance(3 * HOUR, MIN);
  const late = await stored();
  assert.deepEqual([late.rawPoints, late.m1Buckets, late.m15Buckets > 0], [0, 0, true]);
  assert.equal(w.calls.length, queried);
});

test('maintenance prunes data an earlier run left behind even when there are no sources at all', async t => {
  const w = world(t, { records: [machine], settings: { 'metrics.rawRetentionHours': 1 } });
  const old = openStore({ stateDir: w.dir, now: () => Date.now() });
  old.ingest({ sourceId: 'gone', objectId: oid('gone'), name: 'Gone', sourceType: 'machine', intervalSeconds: 10 }, [gauge('cpu', 1, { observedAt: T0 - 90 * MIN })]);
  old.close();
  await w.start();
  const stored = async () => (await w.call('storage')).sources[0];
  assert.equal((await stored()).rawPoints, 1);
  await advance(2 * MIN, MIN);
  // 1 分钟桶两个：那一点所在的分钟，加上它按期望间隔向前覆盖到的前一分钟。
  assert.deepEqual([(await stored()).rawPoints, (await stored()).m1Buckets], [0, 2]);
  assert.equal(w.calls.length, 0);
});

test('all six series operations work end to end with the declared result shapes; failures carry a code and nothing breaks before ready', async t => {
  let received = 0, bytes = 0;
  const w = world(t, {
    records: [machine, mine('mac')],
    behaviors: {
      mac: async () => ({
        samples: [
          gauge('cpu', 40 + (received % 7), { overview: true, group: 'cpu' }),
          { seriesId: 'rx', name: 'rx', unit: 'B', kind: 'counter', observedAt: Date.now(), value: (bytes += 1000 * ++received), quality: 'ok' },
          { seriesId: 'req', name: 'req', unit: 'req', kind: 'delta', observedAt: Date.now(), value: 3, quality: 'ok', bucketStartMs: Date.now() - 10 * SEC, bucketEndMs: Date.now() },
        ],
      }),
    },
  });
  // 还没就绪（本机机器记录还没读回来）时到达的调用：明确的 unavailable，不崩。
  const gate = deferred(), list = w.host.coda.list;
  w.host.coda.list = (kind, filter) => (kind === MACHINE ? gate.promise.then(() => list(kind, filter)) : list(kind, filter));
  const activation = main.activate(w.host.coda);
  await settle();
  await assert.rejects(w.call('storage'), { code: 'unavailable' });
  gate.resolve();
  await activation;
  await settle();
  await advance(1);
  await advance(60 * SEC, 10 * SEC);
  await advance(5 * SEC);

  const first = await w.call('describe', { limit: 2 });
  assert.equal(first.series.length, 2);
  assert.notEqual(first.nextCursor, null);
  const rest = await w.call('describe', { limit: 2, cursor: first.nextCursor });
  assert.equal(rest.nextCursor, null);
  const all = (await w.call('describe', { objectId: oid('mac') })).series;
  assert.deepEqual(all.map(series => series.seriesId).sort(), ['mac/cpu', 'mac/req', 'mac/rx']);
  assert.deepEqual((await w.call('describe', { sourceId: 'nope' })).series, []);

  const range = await w.call('range', { seriesIds: [...all.map(series => series.seriesId), 'mac/none'], from: T0, to: Date.now() + 1 });
  assert.deepEqual(range.missing, ['mac/none']);
  assert.deepEqual(range.series.map(series => series.resolution), ['raw', 'raw', 'raw']);
  assert.ok(range.series.every(series => series.points.length >= 3));
  assert.equal(range.series.find(series => series.seriesId === 'mac/rx').unit, 'B/s');
  assert.equal(range.series.find(series => series.seriesId === 'mac/req').stats.sum > 0, true);

  const storage = await w.call('storage');
  assert.equal(storage.path, join(w.dir, 'metrics.sqlite'));
  assert.deepEqual([storage.sources.length, storage.budget.seriesCount, storage.retention.rawRetentionHours], [1, 3, 2]);
  assert.ok(storage.totalBytes > 0);

  const preview = await w.call('preview-retention', { rawRetentionHours: 1 });
  assert.equal(preview.retention.rawRetentionHours, 1);
  await assert.rejects(w.call('apply-retention', { rawRetentionHours: 1 }), { code: 'preview_required' });
  const applied = await w.call('apply-retention', { rawRetentionHours: 1, previewToken: preview.previewToken });
  assert.equal(applied.retention.rawRetentionHours, 1);
  assert.equal((await w.call('storage')).retention.rawRetentionHours, 1);
  const purged = await w.call('purge-source', { sourceId: 'mac', beforeAt: Date.now() });
  assert.equal(purged.sourceId, 'mac');
  assert.ok(purged.deletedPoints > 0);
  assert.equal((await w.call('describe', {})).series.length, 0);

  await assert.rejects(w.call('range', { seriesIds: ['mac/cpu'], from: 10, to: 5 }), { code: 'invalid_input' });
  await assert.rejects(w.call('apply-retention', { rawRetentionHours: 100 }), { code: 'invalid_input' });
  await assert.rejects(w.call('purge-source', { sourceId: 'nope', beforeAt: 0 }), { code: 'not_found' });
  assert.equal((await w.call('storage')).retention.rawRetentionHours, 1);
});

test('the retention in settings only founds the policy of a new database; later settings changes hot-update capacity but never touch retention, and a restart keeps the stored policy', async t => {
  mock.method(console, 'error', () => {});
  const w = world(t, { records: [machine, mine('mac')], settings: { 'metrics.rawRetentionHours': 3, 'metrics.m1RetentionHours': 50, 'metrics.m15RetentionDays': 40 } });
  await w.start();
  await advance(1);
  const founded = { rawRetentionHours: 3, m1RetentionHours: 50, m15RetentionDays: 40 };
  assert.deepEqual((await w.call('storage')).retention, founded);
  // 建库时就持久化了初始策略。
  const other = new DatabaseSync(join(w.dir, 'metrics.sqlite'));
  t.after(() => other.close());
  const policy = () => ({ ...other.prepare('SELECT raw_hours, m1_hours, m15_days FROM retention_policy').get() });
  assert.deepEqual(policy(), { raw_hours: 3, m1_hours: 50, m15_days: 40 });
  // 之后改设置：容量照常热更新，保留期（含缩短）一律不动，没有经过预览就不会删数据。
  await w.host.setSettings({ 'metrics.maxStorageMB': 64, 'metrics.maxSeries': 7, 'metrics.rawRetentionHours': 1, 'metrics.m1RetentionHours': 24, 'metrics.m15RetentionDays': 7 });
  let storage = await w.call('storage');
  assert.deepEqual([storage.budget.maxBytes, storage.budget.maxSeries, storage.retention], [64 * 1024 * 1024, 7, founded]);
  assert.deepEqual(policy(), { raw_hours: 3, m1_hours: 50, m15_days: 40 });
  await w.host.setSettings({ 'metrics.maxSeries': 9, 'metrics.rawRetentionHours': 100, 'metrics.m1RetentionHours': 50 });
  storage = await w.call('storage');
  assert.deepEqual([storage.budget.maxSeries, storage.retention], [9, founded]);

  // 只延长不删数据：不带令牌也能应用；改了之后设置照旧不覆盖它。
  await w.call('apply-retention', { rawRetentionHours: 4, m1RetentionHours: 60, m15RetentionDays: 40 });
  await w.host.setSettings({ 'metrics.maxSeries': 11, 'metrics.rawRetentionHours': 5, 'metrics.m1RetentionHours': 60, 'metrics.m15RetentionDays': 90 });
  storage = await w.call('storage');
  assert.deepEqual([storage.budget.maxSeries, storage.retention], [11, { rawRetentionHours: 4, m1RetentionHours: 60, m15RetentionDays: 40 }]);

  // 重启后也一样：库里的策略优先于设置。
  await w.stop();
  await w.host.setSettings({ 'metrics.rawRetentionHours': 1, 'metrics.m1RetentionHours': 1 });
  await w.start();
  assert.deepEqual((await w.call('storage')).retention, { rawRetentionHours: 4, m1RetentionHours: 60, m15RetentionDays: 40 });
});

test('stopping the plugin takes effect at once: no timers, samples, writes or publishes afterwards, in-flight results are dropped, the database is closed', async t => {
  const hang = deferred();
  const w = world(t, { records: [machine, mine('mac'), mine('hang')], behaviors: { hang: () => hang.promise } });
  await w.start();
  await advance(1);
  await advance(20 * SEC, 10 * SEC);
  // 发布进行到一半时停机。
  w.gate = deferred();
  await advance(MIN - 20 * SEC - 1, 10 * SEC);
  await advance(10 * SEC);
  const [calls, replaces] = [w.calls.length, w.replaces.length];
  const points = (await w.call('storage')).sources.find(source => source.sourceId === 'mac').rawPoints;
  assert.ok(points >= 5);
  const started = process.hrtime.bigint();
  await w.stop();
  assert.ok(process.hrtime.bigint() - started < 2_000_000_000n);

  w.gate.resolve();
  hang.resolve({ samples: [gauge('late')] });
  await advance(5 * MIN, MIN);
  assert.deepEqual([w.calls.length, w.replaces.length], [calls, replaces]);
  await assert.rejects(w.call('storage'), { code: 'not_found' });
  const stale = w.handlers.find(([operation]) => operation === 'apply-retention')[1];
  await assert.rejects(stale({}), { code: 'unavailable' });
  const path = join(w.dir, 'metrics.sqlite');
  assert.ok(!existsSync(`${path}-wal`) || statSync(`${path}-wal`).size === 0);
  const reopened = openStore({ stateDir: w.dir, now: () => Date.now() });
  t.after(() => reopened.close());
  assert.equal(reopened.storage().sources.find(source => source.sourceId === 'mac').rawPoints, points);
  assert.deepEqual(reopened.describe({ sourceId: 'hang' }).series, []);
});

// 记下每一个建过表结构的连接。
const connections = t => {
  const opened = [], { exec } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) { if (sql.includes('CREATE TABLE')) opened.push(this); return exec.call(this, sql); });
  return opened;
};

test('activation failing to read the settings closes the database, and the next activation works', async t => {
  const opened = connections(t);
  const w = world(t, { records: [machine, mine('mac')] });
  const { get } = w.host.coda.settings;
  w.host.coda.settings.get = async () => { throw new Error('读不到设置'); };
  await assert.rejects(w.start(), /读不到设置/);
  assert.deepEqual(opened.map(db => db.isOpen), [false]);
  w.host.coda.settings.get = get;
  await w.start();
  await advance(1);
  assert.equal(w.count('mac'), 1);
  assert.deepEqual(opened.map(db => db.isOpen), [false, true]);
});

test('activation failing after the scheduler started stops the sampling and closes the database', async t => {
  const opened = connections(t), { prepare } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.startsWith('SELECT (SELECT COUNT(*) FROM sources)')) throw new Error('统计不了来源');
    return prepare.call(this, sql);
  });
  const w = world(t, { records: [machine, mine('mac')] });
  await assert.rejects(w.start(), /统计不了来源/);
  await advance(2 * MIN, 10 * SEC);
  assert.equal(w.calls.length, 0);
  assert.deepEqual(opened.map(db => db.isOpen), [false]);
});

// —— #8：第 1 块留下的两处边界 ——

const MAC = { sourceId: 'mac', objectId: oid('mac'), name: 'Mac', sourceType: 'machine', intervalSeconds: 10 };

function store(t, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'metrics-runtime-store-'));
  const opened = openStore({ stateDir: dir, config, now: () => T0 });
  t.after(() => { opened.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store: opened, dir };
}

test('#8: error texts persisted into the status tables are clipped', t => {
  const { store: s } = store(t, { maxSeries: 1 });
  const long = 'x'.repeat(5000);
  s.ingest(MAC, [gauge('a', 1, { observedAt: T0 }), gauge(long, 1, { observedAt: T0 })]);
  let storage = s.storage();
  for (const text of [storage.budget.lastError, storage.sources[0].lastError]) assert.equal(text.length, ERROR_MAX);
  assert.match(storage.budget.lastError, /^max_series：x+…$/);
  s.ingest(MAC, [gauge('a', null, { observedAt: T0 + 10 * SEC, quality: 'error', error: 'e'.repeat(5000) })]);
  storage = s.storage();
  assert.equal(storage.sources[0].lastError.length, ERROR_MAX);
  assert.match(storage.sources[0].lastError, /^a：e+…$/);
  s.setStatus({ lastError: '短' });
  assert.equal(s.status.lastError, '短');
  s.setStatus({ lastError: null });
  assert.equal(s.status.lastError, null);
});

// store.path 在这里被换成一个按调用次数返回不同文件的取值器：enforceBudget 每量一次字节读一次，借此精确地安排前后两次量到的大小。
function sizes(s, dir, ...files) {
  const real = s.path;
  let reads = 0;
  Object.defineProperty(s, 'path', { configurable: true, get: () => (files[reads++] ?? files.at(-1)) === 'real' ? real : join(dir, 'fake.sqlite') });
  writeFileSync(join(dir, 'fake.sqlite'), Buffer.alloc(1024 * 1024));
  return () => Object.defineProperty(s, 'path', { configurable: true, writable: true, value: real });
}

test('#8: a store that measures over budget and then back within it ends within budget, persisted and gate included', t => {
  const { store: s, dir } = store(t, { maxBytes: 512 * 1024 });
  const done = sizes(s, dir, 'fake', 'real');
  const budget = s.maintain().budget;
  done();
  assert.ok(statSync(s.path).size < 512 * 1024);
  assert.deepEqual([budget.overBudget, budget.bytes <= 512 * 1024], [false, true]);
  assert.equal(s.status.overBudget, false);
  assert.equal(s.storage().budget.overBudget, false);
  assert.equal(s.ingest(MAC, [gauge('cpu', 1, { observedAt: T0 })]).accepted, 1);
});

test('#8: a store that is within budget when measured but pushed over by writing its own status ends over budget and refuses writes', t => {
  const { store: s, dir } = store(t, { maxBytes: 512 * 1024 });
  const done = sizes(s, dir, 'real', 'fake');
  const budget = s.maintain().budget;
  done();
  assert.deepEqual([budget.overBudget, budget.bytes > 512 * 1024], [true, true]);
  assert.equal(s.status.overBudget, true);
  assert.match(s.status.lastError, /over_budget/);
  assert.deepEqual(s.ingest(MAC, [gauge('cpu', 1, { observedAt: T0 })]).errors, [{ seriesId: 'cpu', code: 'over_budget' }]);
});

test('#8: once the budget is raised, the next maintenance clears overBudget and reopens the write gate', t => {
  const { store: s } = store(t, { maxBytes: 4096 });
  s.ingest(MAC, [gauge('cpu', 1, { observedAt: T0 })]);
  assert.equal(s.maintain().budget.overBudget, true);
  assert.equal(s.ingest(MAC, [gauge('cpu', 2, { observedAt: T0 + 10 * SEC })]).accepted, 0);
  s.configure({ maxBytes: 64 * 1024 * 1024 });
  const budget = s.maintain().budget;
  assert.deepEqual([budget.overBudget, s.status.overBudget, s.storage().budget.overBudget], [false, false, false]);
  assert.equal(s.ingest(MAC, [gauge('cpu', 3, { observedAt: T0 + 20 * SEC })]).accepted, 1);
});

test('refreshPreviews says whether it refreshed: skipped while over budget, done once back within it', t => {
  const { store: s } = store(t, { maxBytes: 4096 });
  s.ingest(MAC, [gauge('cpu', 1, { observedAt: T0 })]);
  assert.deepEqual(s.refreshPreviews(), { refreshed: true });
  assert.equal(s.maintain().budget.overBudget, true);
  assert.deepEqual(s.refreshPreviews(), { refreshed: false, reason: 'over_budget' });
  s.configure({ maxBytes: 64 * 1024 * 1024 });
  s.maintain();
  assert.deepEqual(s.refreshPreviews(), { refreshed: true });
});

test('a source rebound to another object mid-flight has that result dropped with a clear error; an illegal objectId is never sampled; a later rebind is refused by the store', async t => {
  const first = deferred();
  const w = world(t, { records: [machine, mine('mac'), { ...mine('bad'), spec: { ...spec('bad'), objectId: 'bad-object' } }], behaviors: { mac: () => first.promise } });
  let rebound = null;
  const list = w.host.coda.list;
  w.host.coda.list = async (kind, filter) => (await list(kind, filter)).map(entry => (rebound && entry.id === 'mac' ? { ...entry, spec: { ...entry.spec, objectId: rebound } } : entry));
  const store = openStore({ stateDir: w.dir, now: () => Date.now() });
  const scheduler = new Scheduler({ coda: w.host.coda, store, self: () => TEST_OWNER, intervalMs: 10 * SEC, notify() {} });
  t.after(() => { scheduler.stop(); store.close(); });
  await scheduler.start();
  await advance(1);
  assert.deepEqual([w.count('mac'), w.count('bad')], [1, 0]);
  const state = id => scheduler.status().find(source => source.id === id);
  assert.match(state('bad').error, /不是规范 Coda 对象地址/);
  // 在途时来源被改绑：这次结果丢弃，不入库。
  rebound = oid('elsewhere');
  await scheduler.reconcile();
  first.resolve({ samples: [gauge('cpu', 50)] });
  await advance(1);
  assert.equal(state('mac').state, 'error');
  assert.match(state('mac').error, /objectId 在采样期间由 .* 改成了 .*丢弃这次结果/);
  assert.equal(store.storage().sources.length, 0);
  // 之后的一轮锁定新的 objectId 采样，库里原先若已绑定别的对象就由 store 拒收。
  store.ingest({ sourceId: 'mac', objectId: oid('mac'), name: 'Source mac', sourceType: 'machine', intervalSeconds: 10 }, [gauge('cpu', 40)]);
  w.behaviors.mac = async () => ({ samples: [gauge('cpu', 51)] });
  await advance(60 * SEC, 10 * SEC);
  assert.match(state('mac').error, /不能改绑/);
  assert.deepEqual(store.storage().sources.map(source => [source.sourceId, source.objectId]), [['mac', oid('mac')]]);
  assert.equal(store.storage().sources[0].rawPoints, 1);
});

test('the discovery record previews only current sources, with their sourceId, and takes a deactivated source off at once while its history stays in storage and can be purged', async t => {
  const w = world(t, { records: [machine, mine('mac'), mine('nas')] });
  await w.start();
  await advance(1);
  const items = async () => (await w.record()).previews.items;
  assert.deepEqual((await items()).map(item => [item.objectId, item.sourceId, item.seriesId]).sort(), [[oid('mac'), 'mac', 'mac/cpu'], [oid('nas'), 'nas', 'nas/cpu']]);
  assert.ok(previewBytes((await w.record()).previews) <= PREVIEW_MAX_BYTES);
  const published = w.replaces.length;
  // 来源撤销：不等维护周期，对账一发现就撤下它的预览并重新发布。
  w.hidden.add('nas');
  await advance(60 * SEC, 10 * SEC);
  assert.ok(w.replaces.length > published);
  assert.deepEqual((await items()).map(item => item.sourceId), ['mac']);
  assert.deepEqual((await w.call('storage')).sources.map(source => [source.sourceId, source.objectId]), [['mac', oid('mac')], ['nas', oid('nas')]]);
  assert.deepEqual((await w.call('describe', { objectId: oid('nas') })).series.map(row => row.seriesId), ['nas/cpu']);
  assert.equal((await w.call('purge-source', { sourceId: 'nas', beforeAt: Date.now() })).deleted.series, 1);
  assert.deepEqual((await items()).map(item => item.sourceId), ['mac']);
  // 来源回来，预览随之回来。
  w.hidden.delete('nas');
  await advance(80 * SEC, 10 * SEC);
  assert.deepEqual((await items()).map(item => item.sourceId).sort(), ['mac', 'nas']);
});

// 一个来源的在途 sample 由测试放行；来源记录的 objectId 可由 retarget 改写，撤销用 w.hidden。
async function inflightWorld(t) {
  const first = deferred();
  const w = world(t, { records: [machine, mine('mac')], behaviors: { mac: () => first.promise } });
  w.target = null;
  const list = w.host.coda.list;
  w.host.coda.list = async (kind, filter) => (await list(kind, filter)).map(entry => (w.target && entry.id === 'mac' ? { ...entry, spec: { ...entry.spec, objectId: w.target } } : entry));
  w.store = openStore({ stateDir: w.dir, now: () => Date.now() });
  w.scheduler = new Scheduler({ coda: w.host.coda, store: w.store, self: () => TEST_OWNER, intervalMs: 10 * SEC, notify() {} });
  t.after(() => { w.scheduler.stop(); w.store.close(); });
  await w.scheduler.start();
  await advance(1);
  assert.equal(w.count('mac'), 1);
  w.first = first;
  w.state = () => w.scheduler.status().find(source => source.id === 'mac');
  return w;
}

test('a source withdrawn and restored under the same ID while a sample is in flight does not let the old reply through; the next round samples normally', async t => {
  const w = await inflightWorld(t);
  w.hidden.add('mac');
  await w.scheduler.reconcile();
  assert.equal(w.state(), undefined);
  w.hidden.delete('mac');
  await w.scheduler.reconcile();
  assert.equal(w.state().state, 'idle');
  w.first.resolve({ samples: [gauge('cpu', 1)] });
  await advance(1);
  assert.equal(w.store.storage().sources.length, 0);
  assert.deepEqual([w.state().state, w.state().lastSampleAt], ['idle', null]);
  assert.equal(w.count('mac'), 1);
  w.behaviors.mac = async () => ({ samples: [gauge('cpu', 2)] });
  await advance(10 * SEC, SEC);
  assert.equal(w.count('mac'), 2);
  assert.deepEqual([w.state().state, w.store.storage().sources[0].rawPoints], ['ok', 1]);
});

test('a target moved A to B and back to A while a sample is in flight has the old reply dropped with an error; the next round samples normally', async t => {
  const w = await inflightWorld(t);
  w.target = oid('elsewhere');
  await w.scheduler.reconcile();
  w.target = null;
  await w.scheduler.reconcile();
  w.first.resolve({ samples: [gauge('cpu', 1)] });
  await advance(1);
  assert.equal(w.store.storage().sources.length, 0);
  assert.equal(w.state().state, 'error');
  assert.match(w.state().error, /objectId 在采样期间由 .* 改成了 .*丢弃这次结果/);
  w.behaviors.mac = async () => ({ samples: [gauge('cpu', 2)] });
  await advance(25 * SEC, SEC);
  assert.deepEqual([w.state().state, w.store.storage().sources.map(source => [source.sourceId, source.objectId, source.rawPoints])], ['ok', [['mac', oid('mac'), 1]]]);
});

test('a source that writes the same object by its new address while a sample is in flight is not rebound: the reply is kept, under the older address', async t => {
  const w = await inflightWorld(t), modern = oid('mac').replace('coda://machines/', 'coda://coda.machine/machine/');
  w.target = modern;
  await w.scheduler.reconcile();
  w.first.resolve({ samples: [gauge('cpu', 1)] });
  await advance(1);
  assert.deepEqual([w.state().state, w.store.storage().sources.map(source => [source.sourceId, source.objectId, source.rawPoints])], ['ok', [['mac', oid('mac'), 1]]]);
  assert.deepEqual(w.scheduler.activeIds(), ['mac']);
  w.behaviors.mac = async () => ({ samples: [gauge('cpu', 2)] });
  await advance(10 * SEC, SEC);
  assert.deepEqual([w.state().state, w.store.storage().sources.map(source => [source.objectId, source.rawPoints])], ['ok', [[oid('mac'), 2]]]);
});

test('a source first stored under coda-1control-21 that switches to the new address, even while a sample is in flight, keeps sampling into the same history', async t => {
  const w = await inflightWorld(t), stored = oid('mac').replace('machines', 'coda-1control-21');
  w.target = stored;
  await w.scheduler.reconcile();
  w.first.resolve({ samples: [gauge('cpu', 1)] });
  await advance(1);
  w.store.db.prepare('UPDATE sources SET object_id = ?').run(stored);
  const second = Promise.withResolvers();
  w.behaviors.mac = () => second.promise;
  await advance(10 * SEC, SEC);
  w.target = oid('mac').replace('coda://machines/', 'coda://coda.machine/machine/');
  await w.scheduler.reconcile();
  second.resolve({ samples: [gauge('cpu', 2)] });
  await advance(1);
  assert.deepEqual([w.state().state, w.store.storage().sources.map(source => [source.objectId, source.rawPoints])], ['ok', [[stored, 2]]]);
  assert.deepEqual(w.scheduler.activeIds(), ['mac']);
});

test('a source whose objectId was rebound is refused by the store and drops out of the previews at once, while its history stays in storage', async t => {
  const w = world(t, { records: [machine, mine('mac'), mine('nas')] });
  let target = null;
  const list = w.host.coda.list;
  w.host.coda.list = async (kind, filter) => (await list(kind, filter)).map(entry => (target && entry.id === 'mac' ? { ...entry, spec: { ...entry.spec, objectId: target } } : entry));
  await w.start();
  await advance(1);
  const items = async () => (await w.record()).previews.items.map(item => [item.sourceId, item.objectId]).sort();
  assert.deepEqual(await items(), [['mac', oid('mac')], ['nas', oid('nas')]]);
  const published = w.replaces.length;
  target = oid('elsewhere');
  await advance(60 * SEC, 10 * SEC);
  assert.ok(w.replaces.length > published);
  assert.deepEqual(await items(), [['nas', oid('nas')]]);
  assert.deepEqual((await w.call('storage')).sources.map(source => [source.sourceId, source.objectId]), [['mac', oid('mac')], ['nas', oid('nas')]]);
  assert.deepEqual((await w.call('describe', { objectId: oid('mac') })).series.map(row => row.seriesId), ['mac/cpu']);
  assert.equal((await w.call('describe', { objectId: oid('elsewhere') })).series.length, 0);
  // 改回原对象，资格随之恢复。
  target = null;
  await advance(60 * SEC, 10 * SEC);
  assert.deepEqual(await items(), [['mac', oid('mac')], ['nas', oid('nas')]]);
});

// —— 整体评审（PR #592）的 9 项回归：调度相关的 #2、#8 ——

test('#2 the store judges gaps and counter breaks by the period actually scheduled: a 10 s source under a 600 s global period gets counter rates and continuous gauge coverage, and a changed global period re-times the catalog', async t => {
  let n = 0;
  const w = world(t, {
    records: [machine, mine('mac')], settings: { 'metrics.sampleIntervalSeconds': 600 },
    behaviors: { mac: async () => ({ samples: [gauge('cpu', 50), { seriesId: 'rx', name: 'rx', unit: 'B', kind: 'counter', observedAt: Date.now(), value: 6000 * ++n, quality: 'ok' }] }) },
  });
  await w.start();
  await advance(1);
  await advance(600 * SEC, 10 * SEC);
  const [s1, s2] = w.calls.map(call => call.at);
  assert.deepEqual([w.calls.length, s2 - s1], [2, 600 * SEC]);
  const [cpu] = (await w.call('range', { seriesIds: ['mac/cpu'], from: s1, to: s2 })).series;
  assert.deepEqual([cpu.gaps, cpu.coverageRatio], [[], 1]);
  await advance(1);
  const [rx] = (await w.call('range', { seriesIds: ['mac/rx'], from: s1, to: s2 + 1 })).series;
  assert.deepEqual(rx.points.map(point => [point.at, point.value]), [[s2, 10]]);
  assert.deepEqual((await w.call('describe', {})).series.map(series => series.expectedIntervalMs), [600 * SEC, 600 * SEC]);
  await w.host.setSettings({ 'metrics.sampleIntervalSeconds': 300 });
  assert.deepEqual((await w.call('describe', {})).series.map(series => series.expectedIntervalMs), [300 * SEC, 300 * SEC]);
});

test('#8 a source that times out on its very first sample is listed by storage with its error and no write yet', async t => {
  const w = world(t, { records: [machine, mine('mac'), mine('hang')], behaviors: { hang: () => new Promise(() => {}) } });
  await w.start();
  await advance(1);
  // 刚发现、首轮还在途：已经列出，还没有错误。
  assert.deepEqual((await w.call('storage')).sources.map(source => [source.sourceId, source.lastError]), [['hang', null], ['mac', null]]);
  await advance(SAMPLE_TIMEOUT_MS, SEC);
  const storage = await w.call('storage');
  const hang = storage.sources.find(source => source.sourceId === 'hang');
  assert.deepEqual([hang.sourceName, hang.objectId, hang.seriesCount, hang.rawPoints, hang.earliestAt, hang.lastWriteAt], ['Source hang', oid('hang'), 0, 0, null, null]);
  assert.match(hang.lastError, /没有返回/);
  assert.ok(storage.sources.find(source => source.sourceId === 'mac').lastWriteAt > 0);
});

test('#8 a source with history that later times out or has a whole batch refused shows the new error and keeps its last successful write time', async t => {
  let mode = 'ok', release;
  const w = world(t, { records: [machine, mine('mac')], behaviors: { mac: () => (mode === 'hang' ? new Promise(resolve => { release = resolve; }) : sampled()) } });
  const store = openStore({ stateDir: w.dir, now: () => Date.now() });
  const scheduler = new Scheduler({ coda: w.host.coda, store, self: () => TEST_OWNER, intervalMs: 10 * SEC, notify() {} });
  t.after(() => { scheduler.stop(); store.close(); });
  await scheduler.start();
  await advance(1);
  const mac = () => scheduler.annotate(store.storage()).sources.find(source => source.sourceId === 'mac');
  const first = mac().lastWriteAt;
  assert.ok(first > 0);
  assert.equal(mac().lastError, null);
  mode = 'hang';
  await advance(10 * SEC);
  await advance(SAMPLE_TIMEOUT_MS, SEC);
  assert.match(mac().lastError, /没有返回/);
  assert.equal(mac().lastWriteAt, first);
  // 慢查询返回后按退避重试成功，状态恢复。
  mode = 'ok';
  release({ samples: [] });
  await advance(25 * SEC, SEC);
  const second = mac().lastWriteAt;
  assert.ok(second > first);
  assert.deepEqual([scheduler.status()[0].state, mac().lastError], ['ok', null]);
  // 超出容量预算：整批拒收，不算成功。
  store.setStatus({ overBudget: true });
  await advance(10 * SEC, SEC);
  assert.equal(scheduler.status()[0].state, 'error');
  assert.match(mac().lastError, /整批拒收：over_budget/);
  assert.equal(mac().lastWriteAt, second);
});

// —— 整体评审第二轮：调度相关的 #3 ——

test('o2 #3 a batch that writes nothing because every sample is late is recorded as an error, not as a success', async t => {
  let stale = false;
  const w = world(t, { records: [machine, mine('mac')], behaviors: { mac: async () => ({ samples: [gauge('cpu', 50, stale ? { observedAt: Date.now() - 3 * HOUR } : {})] }) } });
  const store = openStore({ stateDir: w.dir, now: () => Date.now() });
  const scheduler = new Scheduler({ coda: w.host.coda, store, self: () => TEST_OWNER, intervalMs: 10 * SEC, notify() {} });
  t.after(() => { scheduler.stop(); store.close(); });
  await scheduler.start();
  await advance(1);
  assert.equal(scheduler.status()[0].state, 'ok');
  // 维护推进了 rawFloor：3 小时前的样本落在细档已裁剪的时段，整批迟到、一条没写。
  store.maintain();
  stale = true;
  await advance(10 * SEC, SEC);
  assert.equal(scheduler.status()[0].state, 'error');
  assert.match(scheduler.annotate(store.storage()).sources[0].lastError, /整批拒收：late ×1/);
});
