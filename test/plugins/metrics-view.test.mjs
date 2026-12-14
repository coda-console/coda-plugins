// 观测存储（plugins/metrics）管理页：用最小假 DOM 与假的 window.coda 驱动 view/app.mjs。
// 页面只许经 coda.list / coda.query / coda.call（带 machine）走公开协议 metrics/series@1；假的 coda 没有别的方法，用了就抛。
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { deferred, flush, openPage } from './view-dom.mjs';

process.env.TZ = 'UTC';
const SERIES = 'metrics/series@1';
const NOW = Date.UTC(2026, 5, 10, 12, 0, 0);
const HOUR = 3_600_000, DAY = 24 * HOUR;
const MACHINE = { id: 'm-1', name: 'Studio' };
const PATH = '/Users/someone/.coda/metrics/metrics.sqlite';
const oid = n => `coda://machines/00000000-0000-4000-8000-00000000000${n}`;

const tier = (retentionMs, earliestAt, latestAt) => ({ retentionMs, earliestAt, latestAt });
const storageOf = (over = {}) => ({
  path: PATH, dbBytes: 8 * 1024 * 1024, walBytes: 2 * 1024 * 1024, shmBytes: 32 * 1024, totalBytes: 10 * 1024 * 1024 + 32 * 1024,
  reclaimableBytes: 512 * 1024, usedBytes: 7.5 * 1024 * 1024,
  retention: { rawRetentionHours: 2, m1RetentionHours: 48, m15RetentionDays: 30 },
  windows: { raw: tier(2 * HOUR, NOW - HOUR, NOW), m1: tier(48 * HOUR, NOW - 2 * DAY, NOW), m15: tier(30 * DAY, null, null) },
  budget: { maxBytes: 128 * 1024 * 1024, maxSeries: 500, seriesCount: 3, overBudget: false, lastError: null },
  sources: [
    { sourceId: 's-a', sourceName: 'Mac mini', objectId: oid(1), seriesCount: 2, rawPoints: 1200, m1Buckets: 300, m15Buckets: 20, estimatedBytes: 4 * 1024 * 1024,
      earliestAt: NOW - 3 * DAY, latestAt: NOW - 1000, lastWriteAt: NOW - 1000, lastError: null },
    { sourceId: 's-b', sourceName: 'Router', objectId: oid(2), seriesCount: 1, rawPoints: 0, m1Buckets: 0, m15Buckets: 0, estimatedBytes: 0,
      earliestAt: null, latestAt: null, lastWriteAt: null, lastError: 'sample timeout' },
  ],
  ...over,
});
const catalog = [
  { seriesId: 's-a/cpu', sourceSeriesId: 'cpu', sourceId: 's-a', objectId: oid(1), name: 'CPU 占用', group: null, unit: '%', kind: 'gauge', overview: true, expectedIntervalMs: 10000, resolutions: ['raw', '1m'], earliestAt: NOW - 3 * DAY, latestAt: NOW },
  { seriesId: 's-a/net', sourceSeriesId: 'net', sourceId: 's-a', objectId: oid(1), name: '网络入站', group: null, unit: 'B/s', kind: 'counter', overview: false, expectedIntervalMs: 10000, resolutions: ['1m', '15m'], earliestAt: NOW - 3 * DAY, latestAt: NOW },
];
const counts = n => ({ rawPoints: n, m1Buckets: n * 2, m15Buckets: n * 3 });
const token = previewToken => ({ asOf: NOW, expiresAt: NOW + 600_000, previewToken });
const bytesOf = (total, reclaimable) => ({ dbBytes: total, walBytes: 0, shmBytes: 0, totalBytes: total, reclaimableBytes: reclaimable, usedBytes: total - reclaimable });

// 只有 list / query / call / on：别的方法不存在，页面用了会 TypeError。`handlers` 按操作名覆盖回答，`records` 是持有机上的存储记录。
function fakeCoda({ handlers = {}, records = [{ kind: SERIES, id: 'local', spec: { name: '观测存储', machineName: 'Studio' } }], storages = [storageOf()] } = {}) {
  const log = { lists: [], queries: [], calls: [], listeners: {} };
  let storageReads = 0;
  const answer = (operation, input, options) => {
    if (handlers[operation]) return handlers[operation](input, options);
    if (operation === 'storage') return storages[Math.min(storageReads++, storages.length - 1)];
    if (operation === 'describe') return { series: catalog, nextCursor: null };
    throw new Error(`没有准备 ${operation}`);
  };
  const coda = {
    machine: MACHINE,
    list: async (kind, filter, options) => { log.lists.push({ kind, filter, options }); if (handlers.list) return handlers.list(options); return records; },
    query: async (target, operation, input, options) => { log.queries.push({ target, operation, input, options }); return answer(operation, input, options); },
    call: async (target, operation, input, options) => { log.calls.push({ target, operation, input, options }); return answer(operation, input, options); },
    on: (name, fn) => { (log.listeners[name] ??= []).push(fn); },
  };
  return { coda, log };
}

async function open(t, options) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: NOW });
  t.after(() => mock.timers.reset());
  const host = fakeCoda(options);
  const page = await openPage(t, 'plugins/metrics/view/app.mjs', host.coda);
  await flush();
  return { ...host, page };
}
const input = (page, label) => page.all(n => n.tag === 'input' && n.attrs['aria-label'] === label)[0];
const type = (page, label, value) => { const node = input(page, label); node.value = value; node.fire('input'); };

test('只经 list / query / call 走公开协议并带上持有机；展示机器名、真实路径、占用、WAL 与可复用空间', async t => {
  const { page, log } = await open(t);
  assert.deepEqual(log.lists, [{ kind: SERIES, filter: { scope: 'local' }, options: { machine: 'm-1' } }]);
  assert.deepEqual(log.queries.map(q => q.operation), ['storage']);
  assert.deepEqual(log.queries[0].target, { kind: SERIES, id: 'local' });
  assert.deepEqual(log.queries[0].options, { machine: 'm-1' });
  const text = page.text();
  assert.match(text, /历史存于 Studio/);
  assert.match(text, new RegExp(PATH.replaceAll('.', '\\.')));
  assert.match(text, /10\.0 MB/);
  assert.match(text, /WAL2\.0 MB/);
  assert.match(text, /可复用空闲512 KB/);
  assert.match(text, /最后写入：2026-06-10 11:59:59/);
  assert.match(text, /Mac mini/);
  assert.match(text, /估算 4\.0 MB/);
  assert.match(text, /原始 1,200/);
  assert.ok(page.button('复制路径'));
  assert.doesNotMatch(text, /已超出容量预算/);
  assert.equal(page.all(n => n.tag === 'progress')[0].attrs.value, '8');
});

test('超预算与来源错误显示告警；没有样本的来源标出尚无样本', async t => {
  const over = storageOf({ budget: { maxBytes: 8 * 1024 * 1024, maxSeries: 500, seriesCount: 3, overBudget: true, lastError: 'disk full' } });
  const { page } = await open(t, { storages: [over] });
  const text = page.text();
  assert.match(text, /已超出容量预算（8\.0 MB）/);
  assert.match(text, /最近的存储错误：disk full/);
  assert.match(text, /来源错误：sample timeout/);
  assert.match(text, /尚无样本/);
  assert.equal(page.all(n => n.tag === 'progress')[0].attrs.class, 'bar over');
});

test('展开来源用 describe({ sourceId }) 展示单位、种类与可查窗口，收起后不再显示', async t => {
  const { page, log } = await open(t);
  page.button('展开序列').click();
  await flush();
  const describe = log.queries.find(q => q.operation === 'describe');
  assert.deepEqual(describe.input, { sourceId: 's-a', limit: 500 });
  assert.deepEqual(describe.options, { machine: 'm-1' });
  assert.match(page.text(), /CPU 占用gauge%/);
  assert.match(page.text(), /网络入站counterB\/s/);
  assert.match(page.text(), /可查窗口 2026-06-07 12:00:00 – 2026-06-10 12:00:00 · 精度 raw \/ 1m/);
  page.button('收起序列').click();
  assert.doesNotMatch(page.text(), /CPU 占用/);
});

test('序列目录只拉第一页，仍有 nextCursor 时显示「加载更多」，按游标接着拉直到读完，读取失败可重试', async t => {
  let failNext = false;
  const pages = { undefined: { series: [catalog[0]], nextCursor: 'c1' }, c1: { series: [catalog[1]], nextCursor: null } };
  const { page, log } = await open(t, { handlers: { describe: input => { if (failNext) { failNext = false; throw new Error('连不上'); } return pages[input.cursor]; } } });
  page.button('展开序列').click();
  await flush();
  assert.deepEqual(log.queries.filter(q => q.operation === 'describe').map(q => q.input.cursor), [undefined]);
  assert.match(page.text(), /CPU 占用/);
  assert.doesNotMatch(page.text(), /网络入站/);
  failNext = true;
  page.button('加载更多').click();
  await flush();
  assert.match(page.text(), /读取序列目录失败：连不上/);
  assert.match(page.text(), /CPU 占用/, 'the page already read stays');
  page.button('重试加载更多').click();
  await flush();
  assert.deepEqual(log.queries.filter(q => q.operation === 'describe').map(q => q.input.cursor), [undefined, 'c1', 'c1']);
  assert.match(page.text(), /网络入站/);
  assert.equal(page.button('加载更多'), undefined, 'no cursor, no button');
  const failing = await open(t, { handlers: { describe: () => { throw new Error('连不上'); } } });
  failing.page.button('展开序列').click();
  await flush();
  assert.match(failing.page.text(), /读取序列目录失败：连不上/);
});

test('保留期两步：先 preview-retention 展示影响，改动输入后需重新预览，再 apply-retention 展示实际删除', async t => {
  const preview = { retention: { rawRetentionHours: 1, m1RetentionHours: 24, m15RetentionDays: 30 }, ...token('tok-1'), cutoffs: { raw: NOW - HOUR, m1: NOW - DAY, m15: NOW - 30 * DAY }, earliestKeptAt: NOW - DAY, affected: counts(10),
    sources: [{ sourceId: 's-a', sourceName: 'Mac mini', ...counts(10) }] };
  const applied = { retention: preview.retention, deleted: counts(10), before: bytesOf(10_000_000, 100_000), after: bytesOf(9_000_000, 1_100_000), previewSynced: true, previewError: null };
  const { page, log } = await open(t, { handlers: { 'preview-retention': () => preview, 'apply-retention': () => applied } });
  assert.match(page.text(), /当前 2 小时 · 实际可查 2026-06-10 11:00:00 – 2026-06-10 12:00:00（保留期 2 小时）/);
  assert.ok('disabled' in page.button('确认应用').attrs, 'nothing to confirm before a preview');
  type(page, '原始点保留（小时）', '1');
  type(page, '1 分钟桶保留（小时）', '24');
  page.button('预览影响').click();
  await flush();
  assert.deepEqual(log.queries.at(-1).input, { rawRetentionHours: 1, m1RetentionHours: 24, m15RetentionDays: 30 });
  assert.equal(log.calls.length, 0, 'preview changes nothing');
  assert.match(page.text(), /预计删除 60 行（原始 10 · 1 分钟 20 · 15 分钟 30）/);
  assert.match(page.text(), /截断时刻：原始 2026-06-10 11:00:00/);
  assert.ok(!('disabled' in page.button('确认应用').attrs));
  type(page, '原始点保留（小时）', '3');
  assert.doesNotMatch(page.text(), /预计删除/, 'an edit invalidates the preview');
  assert.ok('disabled' in page.button('确认应用').attrs);
  type(page, '原始点保留（小时）', '1');
  page.button('预览影响').click();
  await flush();
  page.button('确认应用').click();
  await flush();
  // 确认时原样带上预览发的令牌。
  assert.deepEqual(log.calls.map(c => [c.operation, c.input, c.options]), [['apply-retention', { rawRetentionHours: 1, m1RetentionHours: 24, m15RetentionDays: 30, previewToken: 'tok-1' }, { machine: 'm-1' }]]);
  assert.match(page.text(), /已应用，实际删除 60 行/);
  assert.match(page.text(), /文件体积：9\.5 MB → 8\.6 MB/);
  assert.match(page.text(), /预览与发现记录已同步/);
});

test('apply-retention 返回 previewSynced:false 时明确提示历史已生效、预览将自动重试', async t => {
  const preview = { retention: {}, cutoffs: { raw: NOW, m1: NOW, m15: NOW }, earliestKeptAt: NOW, affected: counts(0), sources: [] };
  const applied = { retention: {}, deleted: counts(1), before: bytesOf(5, 1), after: bytesOf(4, 1), previewSynced: false, previewError: '发布失败' };
  const { page } = await open(t, { handlers: { 'preview-retention': () => preview, 'apply-retention': () => applied } });
  page.button('预览影响').click();
  await flush();
  assert.match(page.text(), /按这组保留期不会删除任何数据/);
  page.button('确认应用').click();
  await flush();
  assert.match(page.text(), /历史改动已生效，但预览与发现记录尚未刷新（发布失败）；目录预览将在后续每分钟维护中自动重试/);
});

test('预览令牌失效（preview_required）时作废这份预览、提示重新预览；重新预览后带新令牌应用', async t => {
  let previews = 0, applies = 0;
  const preview = () => ({ retention: {}, ...token(`tok-${++previews}`), cutoffs: { raw: NOW, m1: NOW, m15: NOW }, earliestKeptAt: null, affected: counts(2), sources: [] });
  const apply = () => {
    if (++applies === 1) throw Object.assign(new Error('预览已过期（10 分钟内有效）：请重新预览后再应用'), { code: 'preview_required', effects: 'none' });
    return { retention: {}, deleted: counts(2), before: bytesOf(5, 1), after: bytesOf(4, 1), previewSynced: true, previewError: null };
  };
  const { page, log } = await open(t, { handlers: { 'preview-retention': preview, 'apply-retention': apply } });
  type(page, '原始点保留（小时）', '1');
  page.button('预览影响').click();
  await flush();
  // 应用后实际不会留下任何数据时如实说明。
  assert.match(page.text(), /清理后最早保留：无留存数据/);
  page.button('确认应用').click();
  await flush();
  assert.match(page.text(), /预览已失效，请重新点「预览影响」后再确认（预览已过期/);
  assert.doesNotMatch(page.text(), /预计删除/);
  assert.ok('disabled' in page.button('确认应用').attrs, 'the voided preview cannot be confirmed again');
  page.button('预览影响').click();
  await flush();
  page.button('确认应用').click();
  await flush();
  assert.deepEqual(log.calls.map(c => c.input.previewToken), ['tok-1', 'tok-2']);
  assert.match(page.text(), /已应用，实际删除 12 行/);
});

test('保留期填写不合法时不发请求；服务端拒绝时显示原因', async t => {
  const { page, log } = await open(t, { handlers: { 'preview-retention': () => { throw new Error('1 分钟桶保留期须不小于原始点保留期'); } } });
  type(page, '原始点保留（小时）', '');
  page.button('预览影响').click();
  await flush();
  assert.match(page.text(), /保留期须填正整数/);
  assert.equal(log.queries.filter(q => q.operation === 'preview-retention').length, 0);
  type(page, '原始点保留（小时）', '100');
  page.button('预览影响').click();
  await flush();
  assert.match(page.text(), /1 分钟桶保留期须不小于原始点保留期/);
});

test('清理来源：点范围后固定 beforeAt，确认才调 purge-source，随后重查 storage 展示点数、可复用与文件体积变化', async t => {
  const before = storageOf();
  const after = storageOf({ totalBytes: 6 * 1024 * 1024, reclaimableBytes: 3 * 1024 * 1024 });
  const result = { sourceId: 's-a', beforeAt: NOW - 7 * DAY, effectiveBeforeAt: NOW - 7 * DAY, deletedPoints: 111, deleted: { rawPoints: 100, m1Buckets: 10, m15Buckets: 1, baselines: 2, previews: 1, series: 0 },
    reclaimableBytes: 4 * 1024 * 1024, before: bytesOf(10 * 1024 * 1024, 512 * 1024), after: bytesOf(9 * 1024 * 1024, 4 * 1024 * 1024), previewSynced: true, previewError: null };
  const { page, log } = await open(t, { storages: [before, after], handlers: { 'purge-source': () => result } });
  page.button('清理 7 天前').click();
  assert.equal(log.calls.length, 0, 'choosing a range does not purge');
  assert.match(page.text(), /将清除 Studio 上「Mac mini」2026-06-03 12:00:00 之前的历史/);
  mock.timers.setTime(NOW + HOUR);
  page.button('确认清理').click();
  await flush();
  assert.deepEqual(log.calls.map(c => [c.operation, c.input, c.options]), [['purge-source', { sourceId: 's-a', beforeAt: NOW - 7 * DAY }, { machine: 'm-1' }]]);
  assert.equal(log.queries.filter(q => q.operation === 'storage').length, 2, 'storage is read again after the purge');
  const text = page.text();
  assert.match(text, /已清理 111 个点（原始 100 · 1 分钟 10 · 15 分钟 1）/);
  assert.match(text, /可复用空闲：512 KB → 3\.0 MB/);
  assert.match(text, /文件体积：10\.0 MB → 6\.0 MB/);
  assert.match(text, /预览与发现记录已同步/);
  assert.doesNotMatch(text, /将清除/, 'the confirmation is gone');
});

test('清理失败保留同一个固定 beforeAt，重试发出一模一样的请求；清空全部历史截止到点击那一刻', async t => {
  let attempts = 0;
  const result = { sourceId: 's-a', beforeAt: NOW, effectiveBeforeAt: NOW, deletedPoints: 0, deleted: { rawPoints: 0, m1Buckets: 0, m15Buckets: 0, baselines: 0, previews: 0, series: 0 }, reclaimableBytes: 0,
    before: bytesOf(5, 1), after: bytesOf(5, 1), previewSynced: false, previewError: '刷新失败' };
  const { page, log } = await open(t, { handlers: { 'purge-source': () => { if (!attempts++) throw new Error('超时'); return result; } } });
  page.button('清空全部历史').click();
  mock.timers.setTime(NOW + 5 * HOUR);
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), /清理结果不明（超时）：可能已清掉一部分或全部。请先核对.*要重试仍按同一截止时刻 2026-06-10 12:00:00 发送，不会多删/);
  page.button('确认清理').click();
  await flush();
  assert.deepEqual(log.calls.map(c => c.input), [{ sourceId: 's-a', beforeAt: NOW }, { sourceId: 's-a', beforeAt: NOW }]);
  assert.match(page.text(), /历史改动已生效，但预览与发现记录尚未刷新（刷新失败）/);
});

test('空态：没有采集源时给出提示', async t => {
  const { page } = await open(t, { storages: [storageOf({ sources: [], budget: { maxBytes: 1024, maxSeries: 5, seriesCount: 0, overBudget: false, lastError: null } })] });
  assert.match(page.text(), /尚无采集源/);
  assert.match(page.text(), /历史存于 Studio/);
});

test('加载态、没有存储记录与读取失败：显示原因并可重试；上下文变化与刷新会重读', async t => {
  const gate = deferred();
  const loading = await open(t, { handlers: { storage: () => gate.promise } });
  assert.match(loading.page.text(), /正在读取观测存储/);
  gate.resolve(storageOf());
  await flush();
  assert.match(loading.page.text(), /Mac mini/);

  const none = await open(t, { records: [] });
  assert.match(none.page.text(), /读不到观测存储：这台机器上还没有观测存储记录/);
  assert.equal(none.log.queries.length, 0);

  let fail = true;
  const down = await open(t, { handlers: { storage: () => { if (fail) throw new Error('机器离线'); return storageOf(); } } });
  assert.match(down.page.text(), /读不到观测存储：机器离线/);
  fail = false;
  down.page.button('重试').click();
  await flush();
  assert.match(down.page.text(), /Mac mini/);

  const again = await open(t);
  again.page.button('刷新').click();
  await flush();
  again.log.listeners.context[0]({});
  await flush();
  assert.equal(again.log.queries.filter(q => q.operation === 'storage').length, 3);
  assert.equal(again.log.listeners.context.length, 1);
});

test('刷新失败时保留上一次读到的内容并提示', async t => {
  let fail = false;
  const { page } = await open(t, { handlers: { storage: () => { if (fail) throw new Error('超时'); return storageOf(); } } });
  fail = true;
  page.button('刷新').click();
  await flush();
  assert.match(page.text(), /刷新失败：超时（下面是上一次读到的内容）/);
  assert.match(page.text(), /Mac mini/);
});

test('预算进度只按主库 + WAL 对比预算，SHM 只在合计里出现，界面标明口径', async t => {
  const MB = 1024 * 1024;
  const { page } = await open(t, { storages: [storageOf({ dbBytes: 8 * MB, walBytes: 2 * MB, shmBytes: MB, totalBytes: 11 * MB, budget: { maxBytes: 12 * MB, maxSeries: 500, seriesCount: 3, overBudget: false, lastError: null } })] });
  assert.equal(page.all(n => n.tag === 'progress')[0].attrs.value, '83', '10/12, not 11/12');
  assert.match(page.text(), /11\.0 MB三个文件合计（主库 \+ WAL \+ SHM）/);
  assert.match(page.text(), /容量预算 83%：主库 \+ WAL 10\.0 MB \/ 12\.0 MB（SHM 不计入预算）/);
});

test('预览在飞行中草稿被改：回来的旧预览丢弃，不能确认应用', async t => {
  const gate = deferred();
  const { page, log } = await open(t, { handlers: { 'preview-retention': () => gate.promise } });
  type(page, '原始点保留（小时）', '1');
  page.button('预览影响').click();
  await flush();
  type(page, '原始点保留（小时）', '3');
  gate.resolve({ retention: {}, cutoffs: { raw: NOW, m1: NOW, m15: NOW }, earliestKeptAt: NOW, affected: counts(5), sources: [] });
  await flush();
  assert.doesNotMatch(page.text(), /预计删除|不会删除/);
  assert.ok('disabled' in page.button('确认应用').attrs);
  page.button('确认应用').click();
  await flush();
  assert.equal(log.calls.length, 0, 'a stale preview is never applied');
});

test('应用在飞行中草稿被改：应用的是预览时的值，新草稿不被覆盖也不被当成已保存', async t => {
  const gate = deferred();
  const preview = { retention: {}, ...token('tok-2'), cutoffs: { raw: NOW, m1: NOW, m15: NOW }, earliestKeptAt: NOW, affected: counts(1), sources: [] };
  const { page, log } = await open(t, { handlers: { 'preview-retention': () => preview, 'apply-retention': () => gate.promise } });
  type(page, '原始点保留（小时）', '1');
  page.button('预览影响').click();
  await flush();
  page.button('确认应用').click();
  await flush();
  type(page, '原始点保留（小时）', '5');
  gate.resolve({ retention: {}, deleted: counts(1), before: bytesOf(5, 1), after: bytesOf(4, 1), previewSynced: true, previewError: null });
  await flush();
  assert.deepEqual(log.calls[0].input, { rawRetentionHours: 1, m1RetentionHours: 48, m15RetentionDays: 30, previewToken: 'tok-2' });
  assert.equal(input(page, '原始点保留（小时）').value, '5', 'the newer draft survives the refresh');
  assert.ok('disabled' in page.button('确认应用').attrs);
});

// 切机竞态：在旧机上发出的操作（gate 挂住）在切到另一台之后才回包；回包不许改界面、不许再读、不许发新请求。
const OTHER = { id: 'm-2', name: 'Other' };
const PREVIEW = { retention: {}, cutoffs: { raw: NOW, m1: NOW, m15: NOW }, earliestKeptAt: NOW, affected: counts(9), sources: [] };
const PURGED = { sourceId: 's-a', beforeAt: NOW, effectiveBeforeAt: NOW, deletedPoints: 7, deleted: { rawPoints: 7, m1Buckets: 0, m15Buckets: 0, baselines: 0, previews: 0, series: 0 }, reclaimableBytes: 0, before: bytesOf(5, 1), after: bytesOf(4, 1), previewSynced: true, previewError: null };
async function racing(t, handlers, start, settle) {
  const gate = deferred();
  const named = name => storageOf({ sources: [{ ...storageOf().sources[0], sourceName: name }] });
  const host = await open(t, { handlers: { storage: (_, options) => named(options.machine === 'm-1' ? 'OldSource' : 'NewSource'), ...handlers(gate) } });
  await start(host.page);
  await flush();
  const calls = host.log.calls.length;
  host.coda.machine = OTHER;
  host.log.listeners.context[0]({});
  await flush();
  assert.match(host.page.text(), /NewSource/);
  assert.doesNotMatch(host.page.text(), /OldSource/);
  const reads = host.log.queries.length;
  await settle(gate);
  await flush();
  assert.equal(host.log.queries.length, reads, 'nothing is read again because of the old machine');
  assert.equal(host.log.calls.length, calls);
  assert.ok(host.log.queries.slice(reads).every(q => q.options.machine === 'm-2'));
  assert.ok(!('disabled' in host.page.button('预览影响').attrs), 'the new machine is not left busy');
  return host.page;
}

test('切机竞态：旧机的 describe 与预览回包被忽略', async t => {
  const page = await racing(t, gate => ({ describe: (_, options) => (options.machine === 'm-1' ? gate.promise : { series: [], nextCursor: null }), 'preview-retention': () => gate.promise }),
    async page => { page.button('展开序列').click(); await flush(); type(page, '原始点保留（小时）', '1'); page.button('预览影响').click(); },
    async gate => gate.resolve({ ...PREVIEW, series: [catalog[0]], nextCursor: "more" }));
  assert.doesNotMatch(page.text(), /CPU 占用|加载更多|预计删除/);
});

test('切机竞态：旧机的应用回包被忽略，不会在新机上重读', async t => {
  const page = await racing(t, gate => ({ 'preview-retention': () => PREVIEW, 'apply-retention': () => gate.promise }),
    async page => { page.button('预览影响').click(); await flush(); page.button('确认应用').click(); },
    async gate => gate.resolve({ retention: {}, deleted: counts(1), before: bytesOf(5, 1), after: bytesOf(4, 1), previewSynced: true, previewError: null }));
  assert.doesNotMatch(page.text(), /已应用/);
});

test('切机竞态：旧机的清理回包被忽略，不会在新机上重读', async t => {
  const page = await racing(t, gate => ({ 'purge-source': () => gate.promise }),
    async page => { page.button('清理 24 小时前').click(); page.button('确认清理').click(); },
    async gate => gate.resolve(PURGED));
  assert.doesNotMatch(page.text(), /已清理/);
});

test('清理后重读 storage 失败：体积变化用 purge-source 自己返回的 after，不拿旧缓存冒充，并保留刷新失败提示', async t => {
  const result = { sourceId: 's-a', beforeAt: NOW, effectiveBeforeAt: NOW, deletedPoints: 5, deleted: { rawPoints: 5, m1Buckets: 0, m15Buckets: 0, baselines: 0, previews: 0, series: 0 }, reclaimableBytes: 0,
    before: bytesOf(10 * 1024 * 1024, 512 * 1024), after: bytesOf(9 * 1024 * 1024, 2 * 1024 * 1024), previewSynced: true, previewError: null };
  let reads = 0;
  const { page } = await open(t, { handlers: { storage: () => { if (reads++) throw new Error('读超时'); return storageOf(); }, 'purge-source': () => result } });
  page.button('清空全部历史').click();
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), /文件体积：10\.0 MB → 9\.0 MB/);
  assert.match(page.text(), /可复用空闲：512 KB → 2\.0 MB/);
  assert.match(page.text(), /刷新失败：读超时/);
});

test('第二次清理失败后的刷新只更新总览，不改写上一次成功清理的体积报告', async t => {
  const MB = 1024 * 1024;
  let purges = 0;
  const result = { sourceId: 's-a', beforeAt: NOW, effectiveBeforeAt: NOW, deletedPoints: 5, deleted: { rawPoints: 5, m1Buckets: 0, m15Buckets: 0, baselines: 0, previews: 0, series: 0 }, reclaimableBytes: 0,
    before: bytesOf(10 * MB, 512 * 1024), after: bytesOf(7 * MB, MB), previewSynced: true, previewError: null };
  const { page } = await open(t, { storages: [storageOf(), storageOf({ totalBytes: 6 * MB }), storageOf({ totalBytes: 5 * MB })],
    handlers: { 'purge-source': () => { if (purges++) throw new Error('超时'); return result; } } });
  page.button('清空全部历史').click();
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), /文件体积：10\.0 MB → 6\.0 MB/);
  page.button('清空全部历史').click();
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), /清理结果不明（超时）/);
  assert.match(page.text(), /文件体积：10\.0 MB → 6\.0 MB/, 'the earlier report keeps its own after');
  assert.match(page.text(), /磁盘占用与预算5\.0 MB/, 'the overview shows the newest read');
});

// ——— 表单的按钮、取消、回车与在途、未决 ———
const off = button => 'disabled' in button.attrs;
const rowOf = (page, label) => page.all(n => n.tag === 'div' && n.children.includes(page.button(label)))[0];
const labels = row => row.children.filter(c => c.tag === 'button').map(c => c.textContent);
const retentionCancel = page => rowOf(page, '确认应用').children.find(c => c.textContent === '取消');
const PREVIEWED = previewToken => ({ retention: {}, ...token(previewToken), cutoffs: { raw: NOW, m1: NOW, m15: NOW }, earliestKeptAt: NOW, affected: counts(3), sources: [] });
const APPLIED = { retention: {}, deleted: counts(1), before: bytesOf(5, 1), after: bytesOf(4, 1), previewSynced: true, previewError: null };
const TIERS = ['原始点保留（小时）', '1 分钟桶保留（小时）', '15 分钟桶保留（天）'];

test('按钮顺序：「预览影响」单独一行，底栏左「取消」右「确认应用」；清理确认左「取消」右「确认清理」；没有表单，文本框回车什么也不触发', async t => {
  const { page, log } = await open(t, { handlers: { 'preview-retention': () => PREVIEWED('tok-a'), 'apply-retention': () => APPLIED, 'purge-source': () => PURGED } });
  assert.deepEqual(labels(rowOf(page, '预览影响')), ['预览影响']);
  assert.deepEqual(labels(rowOf(page, '确认应用')), ['取消', '确认应用']);
  assert.ok(off(retentionCancel(page)), 'nothing to cancel before an edit');
  page.button('清理 7 天前').click();
  assert.deepEqual(labels(rowOf(page, '确认清理')), ['取消', '确认清理']);
  assert.equal(page.all(n => n.tag === 'form').length, 0);
  type(page, '原始点保留（小时）', '1');
  page.button('预览影响').click();
  await flush();
  for (const label of TIERS) input(page, label).fire('keydown', { key: 'Enter' });
  await flush();
  assert.equal(log.calls.length, 0, 'Enter neither applies nor purges');
  assert.match(page.text(), /预计删除/);
  assert.match(page.text(), /将清除/);
});

test('保留期「取消」：还原成这台机器上已存的值，丢掉预览（连同令牌）与错误；之后不能确认应用，再预览发的是已存值', async t => {
  let fail = true;
  const { page, log } = await open(t, { handlers: { 'preview-retention': () => { if (fail) { fail = false; throw new Error('1 分钟桶保留期须不小于原始点保留期'); } return PREVIEWED('tok-c'); } } });
  type(page, '原始点保留（小时）', '50');
  assert.ok(!off(retentionCancel(page)), 'an edit can be cancelled');
  page.button('预览影响').click();
  await flush();
  assert.match(page.text(), /须不小于/);
  retentionCancel(page).click();
  assert.deepEqual(TIERS.map(label => input(page, label).value), ['2', '48', '30']);
  assert.doesNotMatch(page.text(), /须不小于/);
  type(page, '原始点保留（小时）', '1');
  page.button('预览影响').click();
  await flush();
  assert.match(page.text(), /预计删除/);
  retentionCancel(page).click();
  assert.deepEqual(TIERS.map(label => input(page, label).value), ['2', '48', '30']);
  assert.doesNotMatch(page.text(), /预计删除/);
  assert.ok(off(page.button('确认应用')));
  assert.ok(off(retentionCancel(page)));
  page.button('确认应用').click();
  await flush();
  assert.equal(log.calls.length, 0, 'the voided token is never sent');
  page.button('预览影响').click();
  await flush();
  assert.deepEqual(log.queries.filter(q => q.operation === 'preview-retention').at(-1).input, { rawRetentionHours: 2, m1RetentionHours: 48, m15RetentionDays: 30 });
});

for (const edited of [false, true]) {
  for (const outcome of ['成功', '报错']) {
    test(`预览在途时点「取消」：${edited ? '改值后预览' : '未改值直接预览'}，迟到的${outcome}回包丢弃，不能确认应用`, async t => {
      const gate = deferred();
      const { page, log } = await open(t, { handlers: { 'preview-retention': () => gate.promise } });
      if (edited) type(page, '原始点保留（小时）', '1');
      page.button('预览影响').click();
      await flush();
      const cancel = retentionCancel(page);
      assert.ok(!off(cancel), '预览在途时应能取消');
      cancel.click();
      if (outcome === '成功') gate.resolve(PREVIEWED('late'));
      else gate.reject(new Error('迟到的预览错误'));
      await flush();
      assert.deepEqual(TIERS.map(label => input(page, label).value), ['2', '48', '30']);
      assert.doesNotMatch(page.text(), /预计删除|迟到的预览错误/);
      assert.ok(off(retentionCancel(page)));
      assert.ok(off(page.button('确认应用')));
      page.button('确认应用').click();
      await flush();
      assert.equal(log.calls.length, 0);
    });
  }
}

test('应用在途：「取消」与重复点「确认应用」都不收，只发一次写', async t => {
  const gate = deferred();
  const { page, log } = await open(t, { handlers: { 'preview-retention': () => PREVIEWED('tok-d'), 'apply-retention': () => gate.promise } });
  type(page, '原始点保留（小时）', '1');
  page.button('预览影响').click();
  await flush();
  page.button('确认应用').click();
  assert.ok(off(page.button('应用中…')));
  page.button('应用中…').click();
  await flush();
  assert.ok(off(rowOf(page, '应用中…').children.find(c => c.textContent === '取消')));
  rowOf(page, '应用中…').children.find(c => c.textContent === '取消').click();
  assert.equal(input(page, '原始点保留（小时）').value, '1', 'not cancelled while applying');
  gate.resolve(APPLIED);
  await flush();
  assert.equal(log.calls.length, 1);
  assert.match(page.text(), /已应用，实际删除 6 行/);
});

test('应用被明确拒绝（effects: none）：草稿留着、原因写在原处；结果不明：不报成败、作废预览不盲重发，引导先核对持有机上的保留期', async t => {
  let answer;
  const { page, log } = await open(t, { handlers: { 'preview-retention': () => PREVIEWED('tok-e'), 'apply-retention': () => { throw answer; } } });
  type(page, '原始点保留（小时）', '1');
  page.button('预览影响').click();
  await flush();
  answer = Object.assign(new Error('写入失败'), { code: 'write_failed', effects: 'none' });
  page.button('确认应用').click();
  await flush();
  assert.match(page.text(), /没有应用：写入失败。草稿已保留/);
  assert.doesNotMatch(page.text(), /已应用|结果不明/);
  assert.equal(input(page, '原始点保留（小时）').value, '1');
  answer = new Error('超时');
  page.button('确认应用').click();
  await flush();
  assert.match(page.text(), /应用结果不明（超时）：可能已生效，也可能没有。请先核对上方各档的「当前」保留期与实际可查窗口/);
  assert.doesNotMatch(page.text(), /已应用|没有应用|预计删除/);
  assert.ok(off(page.button('确认应用')), 'the token is not sent again blindly');
  assert.equal(input(page, '原始点保留（小时）').value, '1', 'the draft stays');
  assert.deepEqual(log.calls.map(c => c.input.previewToken), ['tok-e', 'tok-e']);
  assert.equal(log.queries.filter(q => q.operation === 'storage').length, 3, 'storage is read again after each attempt');
});

test('没改过的草稿随刷新换成持有机的新值时，手里的预览作废', async t => {
  const changed = storageOf({ retention: { rawRetentionHours: 6, m1RetentionHours: 48, m15RetentionDays: 30 } });
  const { page } = await open(t, { storages: [storageOf(), changed], handlers: { 'preview-retention': () => PREVIEWED('tok-f') } });
  page.button('预览影响').click();
  await flush();
  assert.match(page.text(), /预计删除/);
  page.button('刷新').click();
  await flush();
  assert.equal(input(page, '原始点保留（小时）').value, '6');
  assert.doesNotMatch(page.text(), /预计删除/);
  assert.ok(off(page.button('确认应用')));
});

test('按来源清理：确认绑定持有机、来源与固定截止；开着时不能换范围，时间过去、拒绝或未决后重试都不往后挪；在途不收取消与重复点击', async t => {
  const gate = deferred();
  let answer = () => gate.promise;
  const { page, log } = await open(t, { handlers: { 'purge-source': () => answer() } });
  page.button('清理 7 天前').click();
  mock.timers.setTime(NOW + DAY);
  for (const label of ['清理 24 小时前', '清空全部历史', '清理 7 天前']) { assert.ok(off(page.button(label))); page.button(label).click(); }
  assert.match(page.text(), /将清除 Studio 上「Mac mini」2026-06-03 12:00:00 之前的历史/);
  page.button('确认清理').click();
  assert.ok(off(page.button('清理中…')) && off(page.button('取消')));
  page.button('清理中…').click();
  page.button('取消').click();
  await flush();
  assert.equal(log.calls.length, 1, 'one purge in flight');
  assert.match(page.text(), /将清除/, 'not cancelled while purging');
  gate.reject(Object.assign(new Error('来源不存在'), { code: 'not_found', effects: 'none' }));
  await flush();
  assert.match(page.text(), /没有清理：来源不存在。截止时刻仍是 2026-06-03 12:00:00/);
  answer = () => { throw new Error('断线'); };
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), /清理结果不明（断线）：可能已清掉一部分或全部/);
  assert.doesNotMatch(page.text(), /已清理|没有清理/);
  assert.deepEqual(log.calls.map(c => [c.input, c.options]), Array(2).fill([{ sourceId: 's-a', beforeAt: NOW - 7 * DAY }, { machine: 'm-1' }]));
  page.button('取消').click();
  assert.doesNotMatch(page.text(), /将清除|结果不明/);
  assert.ok(!off(page.button('清空全部历史')));
});

test('预览报错的回包与成功的一样核对草稿代次：取消还原或再编辑之后，旧错误不重现，也不清掉新的状态', async t => {
  const gates = [];
  const { page } = await open(t, { handlers: { 'preview-retention': () => { const gate = deferred(); gates.push(gate); return gate.promise; } } });
  type(page, '原始点保留（小时）', '1');
  page.button('预览影响').click();
  await flush();
  retentionCancel(page).click();
  gates[0].reject(new Error('旧的错误一'));
  await flush();
  assert.doesNotMatch(page.text(), /旧的错误一/);
  assert.deepEqual(TIERS.map(label => input(page, label).value), ['2', '48', '30'], 'the cancelled draft stays restored');
  assert.ok(!off(page.button('预览影响')), 'not left busy');
  type(page, '原始点保留（小时）', '1');
  page.button('预览影响').click();
  await flush();
  type(page, '原始点保留（小时）', '3');
  gates[1].reject(new Error('旧的错误二'));
  await flush();
  assert.doesNotMatch(page.text(), /旧的错误二/);
  assert.equal(input(page, '原始点保留（小时）').value, '3');
  assert.ok(!off(retentionCancel(page)), 'the newer edit is still there to cancel');
  page.button('预览影响').click();
  await flush();
  gates[2].reject(new Error('当前这一代的错误'));
  await flush();
  assert.match(page.text(), /当前这一代的错误/, 'an error of the current draft is shown');
});

test('切机竞态：旧机的预览报错回包被忽略，新机不显示错误也不被标为忙', async t => {
  const page = await racing(t, gate => ({ 'preview-retention': () => gate.promise }),
    async page => { type(page, '原始点保留（小时）', '1'); page.button('预览影响').click(); },
    async gate => gate.reject(new Error('旧机的错误')));
  assert.doesNotMatch(page.text(), /旧机的错误/);
});

// 应用成功后紧接着重读失败：已存值以回执为准，窗口与占用仍是应用前读到的并标明尚未刷新；取消与之后的预览都按回执的已存值。
const SHORTER = { rawRetentionHours: 1, m1RetentionHours: 24, m15RetentionDays: 30 };
const RECEIPT = { retention: SHORTER, deleted: counts(1), before: bytesOf(5, 1), after: bytesOf(4, 1), previewSynced: true, previewError: null };
const STALE = /各档「当前」已按应用回执更新；实际可查窗口与上方占用仍是应用前读到的，尚未刷新/;
const tierLine = (page, name) => page.all(n => n.tag === 'div' && n.attrs.class === 'tier' && n.textContent.startsWith(name))[0].children[1].textContent;

test('应用成功但随后重读失败：「当前」、取消还原值与再预览的入参都按回执的已存值，窗口标明尚未刷新，只应用一次', async t => {
  let reads = 0;
  const { page, log } = await open(t, { handlers: { storage: () => { if (reads++) throw new Error('读超时'); return storageOf(); }, 'preview-retention': () => PREVIEWED('tok-r'), 'apply-retention': () => RECEIPT } });
  type(page, '原始点保留（小时）', '1');
  type(page, '1 分钟桶保留（小时）', '24');
  page.button('预览影响').click();
  await flush();
  page.button('确认应用').click();
  await flush();
  assert.match(page.text(), /刷新失败：读超时（下面是上一次读到的内容）/);
  assert.match(page.text(), STALE);
  assert.equal(tierLine(page, '原始点'), '当前 1 小时 · 实际可查 2026-06-10 11:00:00 – 2026-06-10 12:00:00（保留期 2 小时；应用前读取，尚未刷新）');
  assert.equal(tierLine(page, '1 分钟桶'), '当前 24 小时 · 实际可查 2026-06-08 12:00:00 – 2026-06-10 12:00:00（保留期 2 天；应用前读取，尚未刷新）');
  assert.equal(tierLine(page, '15 分钟桶'), '当前 30 天 · 实际可查 暂无数据（保留期 30 天；应用前读取，尚未刷新）');
  assert.deepEqual(TIERS.map(label => input(page, label).value), ['1', '24', '30']);
  assert.ok(!off(retentionCancel(page)), 'the receipt result can still be dismissed');
  type(page, '原始点保留（小时）', '5');
  type(page, '15 分钟桶保留（天）', '9');
  retentionCancel(page).click();
  assert.deepEqual(TIERS.map(label => input(page, label).value), ['1', '24', '30'], 'cancel restores the stored policy, not the stale read');
  page.button('预览影响').click();
  await flush();
  assert.deepEqual(log.queries.filter(q => q.operation === 'preview-retention').at(-1).input, SHORTER);
  assert.equal(log.calls.length, 1, 'cancel, re-read and preview never write');
  assert.match(page.text(), /刷新失败：读超时/);
});

test('应用期间又改了输入：成功回执与重读都不覆盖新输入；随后成功刷新更新窗口与已存值，取消还原成已存值', async t => {
  const gate = deferred();
  let reads = 0;
  const refreshed = storageOf({ retention: SHORTER, windows: { raw: tier(HOUR, NOW - HOUR / 2, NOW), m1: tier(DAY, NOW - DAY, NOW), m15: tier(30 * DAY, null, null) } });
  const { page, log } = await open(t, { handlers: {
    storage: () => { reads++; if (reads === 2) throw new Error('读超时'); return reads === 1 ? storageOf() : refreshed; },
    'preview-retention': () => PREVIEWED('tok-s'), 'apply-retention': () => gate.promise } });
  type(page, '原始点保留（小时）', '1');
  type(page, '1 分钟桶保留（小时）', '24');
  page.button('预览影响').click();
  await flush();
  page.button('确认应用').click();
  await flush();
  type(page, '原始点保留（小时）', '5');
  gate.resolve(RECEIPT);
  await flush();
  assert.match(page.text(), /刷新失败：读超时/);
  assert.equal(input(page, '原始点保留（小时）').value, '5', 'the newer edit survives the receipt');
  assert.ok(!off(retentionCancel(page)), 'the newer edit is not taken as saved');
  assert.ok(off(page.button('确认应用')));
  assert.match(tierLine(page, '原始点'), /^当前 1 小时 · .*尚未刷新）$/);
  page.button('刷新').click();
  await flush();
  assert.doesNotMatch(page.text(), /刷新失败|尚未刷新/);
  assert.equal(tierLine(page, '原始点'), '当前 1 小时 · 实际可查 2026-06-10 11:30:00 – 2026-06-10 12:00:00（保留期 1 小时）');
  assert.equal(input(page, '原始点保留（小时）').value, '5', 'a refresh does not overwrite the edit either');
  retentionCancel(page).click();
  assert.deepEqual(TIERS.map(label => input(page, label).value), ['1', '24', '30']);
  page.button('预览影响').click();
  await flush();
  assert.deepEqual(log.queries.filter(q => q.operation === 'preview-retention').at(-1).input, SHORTER);
  assert.equal(log.calls.length, 1);
});

test('应用期间先前的刷新带回别的值：那不是用户编辑，成功回执到达时输入跟回执同步，不经取消直接预览发的就是已存值', async t => {
  const refreshGate = deferred(), applyGate = deferred();
  let reads = 0;
  const { page, log } = await open(t, { handlers: {
    storage: () => { reads++; if (reads === 1) return storageOf(); if (reads === 2) return refreshGate.promise; throw new Error('读超时'); },
    'preview-retention': () => PREVIEWED('tok-u'), 'apply-retention': () => applyGate.promise } });
  page.button('刷新').click();
  await flush();
  page.button('预览影响').click();
  await flush();
  page.button('确认应用').click();
  await flush();
  refreshGate.resolve(storageOf({ retention: SHORTER }));
  await flush();
  applyGate.resolve({ ...RECEIPT, retention: { rawRetentionHours: 2, m1RetentionHours: 48, m15RetentionDays: 30 } });
  await flush();
  assert.match(page.text(), /刷新失败：读超时/);
  assert.match(tierLine(page, '原始点'), /^当前 2 小时 · /);
  assert.match(tierLine(page, '1 分钟桶'), /^当前 2 天 · /);
  assert.match(tierLine(page, '15 分钟桶'), /^当前 30 天 · /);
  assert.deepEqual(TIERS.map(label => input(page, label).value), ['2', '48', '30'], 'inputs follow the receipt, the refresh was not an edit');
  page.button('预览影响').click();
  await flush();
  assert.deepEqual(log.queries.filter(q => q.operation === 'preview-retention').map(q => q.input), Array(2).fill({ rawRetentionHours: 2, m1RetentionHours: 48, m15RetentionDays: 30 }));
  assert.deepEqual(log.calls.map(c => c.input), [{ rawRetentionHours: 2, m1RetentionHours: 48, m15RetentionDays: 30, previewToken: 'tok-u' }]);
});

// ——— 清理确认遇上来源撤下：零样本来源（Router）的记录撤下后，下一次有效重读就不再列出它 ———
const ONLY_A = () => storageOf({ sources: [storageOf().sources[0]] });
const cardOf = (page, name) => page.all(n => n.tag === 'li' && n.textContent.startsWith(name))[0];
const buttonIn = (page, node, label) => page.all(n => n.tag === 'button' && n.textContent === label, node)[0];
const ORPHAN = /「Router」（s-b）已不在 Studio 的来源列表里；这不代表清理成功，也不代表被拒绝/;

test('未提交的清理确认：所选零样本来源在有效重读里撤下即撤销，另一来源可清理；旧范围、确认与取消按钮都不再生效', async t => {
  let current = storageOf();
  const { page, log } = await open(t, { handlers: { storage: () => current, 'purge-source': () => PURGED } });
  const staleRange = buttonIn(page, cardOf(page, 'Router'), '清理 24 小时前');
  staleRange.click();
  assert.match(page.text(), /将清除 Studio 上「Router」/);
  const oldCancel = page.button('取消'), oldConfirm = page.button('确认清理');
  assert.ok(off(buttonIn(page, cardOf(page, 'Mac mini'), '清理 7 天前')));
  current = ONLY_A();
  page.button('刷新').click();
  await flush();
  assert.doesNotMatch(page.text(), /将清除|Router/);
  assert.ok(!off(buttonIn(page, cardOf(page, 'Mac mini'), '清理 7 天前')), 'the other source can be purged again');
  staleRange.click();
  oldConfirm.click();
  await flush();
  assert.doesNotMatch(page.text(), /将清除/, 'an old range button does not rebuild the revoked confirmation');
  assert.equal(log.calls.length, 0);
  buttonIn(page, cardOf(page, 'Mac mini'), '清理 7 天前').click();
  oldCancel.click();
  oldConfirm.click();
  await flush();
  assert.match(page.text(), /将清除 Studio 上「Mac mini」2026-06-03 12:00:00 之前的历史/, 'old callbacks neither cancel nor submit the new confirmation');
  assert.equal(log.calls.length, 0);
  page.button('确认清理').click();
  await flush();
  assert.deepEqual(log.calls.map(c => [c.operation, c.input, c.options]), [['purge-source', { sourceId: 's-a', beforeAt: NOW - 7 * DAY }, { machine: 'm-1' }]]);
});

test('未提交的清理确认：刷新失败或过时的重读回包都不算来源撤下', async t => {
  let current = storageOf(), mode = 'ok';
  const gate = deferred();
  const { page, log } = await open(t, { handlers: { storage: () => { if (mode === 'fail') throw new Error('读超时'); return mode === 'gate' ? gate.promise : current; }, 'purge-source': () => PURGED } });
  buttonIn(page, cardOf(page, 'Router'), '清理 24 小时前').click();
  mode = 'fail';
  page.button('刷新').click();
  await flush();
  assert.match(page.text(), /刷新失败：读超时/);
  assert.match(page.text(), /将清除 Studio 上「Router」2026-06-09 12:00:00 之前的历史/);
  mode = 'gate';
  page.button('刷新').click();
  await flush();
  mode = 'ok';
  log.listeners.context[0]({});
  await flush();
  gate.resolve(ONLY_A());
  await flush();
  assert.match(page.text(), /将清除 Studio 上「Router」2026-06-09 12:00:00 之前的历史/, 'the superseded read is ignored');
  assert.ok(off(buttonIn(page, cardOf(page, 'Mac mini'), '清理 7 天前')));
  page.button('确认清理').click();
  await flush();
  assert.deepEqual(log.calls.map(c => c.input), [{ sourceId: 's-b', beforeAt: NOW - DAY }]);
});

test('清理在途或结果不明时来源撤下（含空列表）：列表外仍写明原机、来源与截止，可核对（只读）与取消；明确拒绝保留原因，取消后其余来源恢复', async t => {
  const gate = deferred();
  let current = storageOf();
  const { page, log } = await open(t, { handlers: { storage: () => current, 'purge-source': () => gate.promise } });
  const reads = () => log.queries.filter(q => q.operation === 'storage').length;
  buttonIn(page, cardOf(page, 'Router'), '清理 7 天前').click();
  page.button('确认清理').click();
  current = storageOf({ sources: [] });
  log.listeners.context[0]({});
  await flush();
  assert.match(page.text(), /尚无采集源/);
  assert.match(page.text(), ORPHAN);
  assert.match(page.text(), /将清除 Studio 上「Router」2026-06-03 12:00:00 之前的历史/);
  assert.ok(off(page.button('清理中…')) && off(page.button('取消')) && off(page.button('核对')), 'in flight: no cancel, no resubmit');
  page.button('清理中…').click();
  page.button('取消').click();
  await flush();
  assert.equal(log.calls.length, 1);
  gate.reject(new Error('断线'));
  await flush();
  assert.match(page.text(), ORPHAN);
  assert.match(page.text(), /清理结果不明（断线）：可能已清掉一部分或全部。这个来源已不在列表里.*可点「核对」重新读取（只读，不会重发）.*同一截止时刻 2026-06-03 12:00:00/);
  assert.doesNotMatch(page.text(), /已清理|没有清理/);
  const before = reads();
  const check = deferred();
  current = check.promise;
  page.button('核对').click();
  await flush();
  assert.match(page.text(), /清理结果不明（断线）.*正在重新读取.*可能仍是旧快照/);
  check.reject(new Error('读超时'));
  await flush();
  assert.match(page.text(), /清理结果不明（断线）.*重新读取失败.*可能仍是旧快照.*「刷新」或「核对」/);
  assert.equal(reads(), before + 1, 'check re-reads storage');
  assert.equal(log.calls.length, 1, 'check never resends');
  assert.match(page.text(), /清理结果不明（断线）/);
  page.button('取消').click();
  assert.doesNotMatch(page.text(), /将清除|结果不明|已不在/);
  assert.equal(log.calls.length, 1);

  let other = storageOf();
  const refusing = await open(t, { handlers: { storage: () => other, 'purge-source': () => { throw Object.assign(new Error('来源不存在'), { code: 'not_found', effects: 'none' }); } } });
  buttonIn(refusing.page, cardOf(refusing.page, 'Router'), '清空全部历史').click();
  other = ONLY_A();
  refusing.page.button('确认清理').click();
  await flush();
  assert.match(refusing.page.text(), ORPHAN);
  assert.match(refusing.page.text(), /没有清理：来源不存在。截止时刻仍是 2026-06-10 12:00:00/);
  assert.ok(off(buttonIn(refusing.page, cardOf(refusing.page, 'Mac mini'), '清理 7 天前')));
  refusing.page.button('取消').click();
  assert.doesNotMatch(refusing.page.text(), /将清除|没有清理/);
  assert.ok(!off(buttonIn(refusing.page, cardOf(refusing.page, 'Mac mini'), '清理 7 天前')), 'the other source is usable again');
  assert.deepEqual(refusing.log.calls.map(c => c.input), [{ sourceId: 's-b', beforeAt: NOW }]);
});

test('结果不明后来源恢复：确认回到来源卡片只显示一次，不自动重发；用户再确认的重试仍是原机、原来源与原截止', async t => {
  let current = storageOf(), purges = 0;
  const { page, log } = await open(t, { handlers: { storage: () => current, 'purge-source': () => { if (!purges++) throw new Error('超时'); return { ...PURGED, sourceId: 's-b' }; } } });
  buttonIn(page, cardOf(page, 'Router'), '清理 24 小时前').click();
  current = ONLY_A();
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), ORPHAN);
  mock.timers.setTime(NOW + 2 * DAY);
  current = storageOf();
  page.button('核对').click();
  await flush();
  assert.equal(page.text().match(/将清除 Studio 上「Router」2026-06-09 12:00:00 之前的历史/g).length, 1, 'shown once, inside the restored card');
  assert.ok(cardOf(page, 'Router').textContent.includes('清理结果不明（超时）'));
  assert.doesNotMatch(page.text(), /已不在/);
  assert.equal(page.button('核对'), undefined);
  assert.equal(log.calls.length, 1, 'nothing is resent by itself');
  page.button('确认清理').click();
  await flush();
  assert.deepEqual(log.calls.map(c => [c.input, c.options]), Array(2).fill([{ sourceId: 's-b', beforeAt: NOW - DAY }, { machine: 'm-1' }]));
  assert.match(page.text(), /本次清理 7 个点.*此前一次清理结果不明（超时）/);
});

test('撤下前的旧范围按钮：同一 sourceId 恢复后也不再生效；恢复后的新按钮照常确认，只在用户确认时按新选择发一次', async t => {
  let current = storageOf();
  const { page, log } = await open(t, { handlers: { storage: () => current, 'purge-source': () => ({ ...PURGED, sourceId: 's-b' }) } });
  const staleRange = buttonIn(page, cardOf(page, 'Router'), '清理 24 小时前');
  staleRange.click();
  assert.match(page.text(), /将清除 Studio 上「Router」/);
  current = ONLY_A();
  page.button('刷新').click();
  await flush();
  assert.doesNotMatch(page.text(), /将清除|Router/);
  const back = storageOf();
  back.sources[1] = { ...back.sources[1], sourceName: 'Router 新记录' };
  current = back;
  page.button('刷新').click();
  await flush();
  assert.match(page.text(), /Router 新记录/);
  staleRange.click();
  await flush();
  assert.doesNotMatch(page.text(), /将清除/, 'the old button does not rebuild a confirmation');
  assert.ok(!off(buttonIn(page, cardOf(page, 'Mac mini'), '清理 7 天前')), 'the other source stays usable');
  assert.equal(log.calls.length, 0);
  mock.timers.setTime(NOW + DAY);
  buttonIn(page, cardOf(page, 'Router'), '清理 7 天前').click();
  await flush();
  assert.match(page.text(), /将清除 Studio 上「Router 新记录」2026-06-04 12:00:00 之前的历史/);
  assert.equal(log.calls.length, 0, 'choosing a range does not purge');
  page.button('确认清理').click();
  await flush();
  assert.deepEqual(log.calls.map(c => [c.operation, c.input, c.options]), [['purge-source', { sourceId: 's-b', beforeAt: NOW - 6 * DAY }, { machine: 'm-1' }]]);
});

// ——— 结果不明之后的重试：拒绝只说明那一次没执行，成功的回执只统计那一次；此前的不确定性记在这份确认上，直到取消 ———
const REFUSED = () => Object.assign(new Error('观测存储尚未就绪或已停用'), { code: 'unavailable', effects: 'none' });
const PRIOR = /此前一次清理结果不明（超时），可能已清掉一部分或全部/;
const zeroPurge = sourceId => ({ ...PURGED, sourceId, deletedPoints: 0, deleted: { rawPoints: 0, m1Buckets: 0, m15Buckets: 0, baselines: 0, previews: 0, series: 0 } });

function snapshot(mb, hours, points) {
  const data = storageOf({ totalBytes: mb * 1024 * 1024 });
  data.retention.rawRetentionHours = hours;
  data.windows.raw = tier(hours * HOUR, NOW - hours * HOUR, NOW);
  data.sources[0].rawPoints = points;
  data.sources[0].earliestAt = NOW - hours * HOUR;
  data.sources[0].latestAt = NOW;
  return data;
}

function checkSnapshot(page, mb, hours, points, start) {
  assert.equal(page.all(n => n.attrs.class === 'big')[0].textContent, `${mb}.0 MB`);
  const interval = `2026-06-10 ${start}:00:00 – 2026-06-10 12:00:00`;
  assert.equal(tierLine(page, '原始点'), `当前 ${hours} 小时 · 实际可查 ${interval}（保留期 ${hours} 小时）`);
  const source = cardOf(page, 'Mac mini');
  assert.equal(page.all(n => n.attrs.class === 'tag' && n.textContent.startsWith('原始 '), source)[0].textContent, `原始 ${points}`);
  assert.ok(source.textContent.includes(`可查区间${interval}`));
}

for (const action of ['应用', '清理']) {
  for (const fails of [false, true]) {
    test(`${action}超时后重读${fails ? '失败再刷新' : '正常返回'}：提示跟随显示的快照，写入结果仍不明`, async t => {
      const gate = deferred();
      const { page, log } = await open(t, {
        storages: [snapshot(10, 2, 1200), gate.promise, ...(fails ? [snapshot(12, 3, 900)] : []), snapshot(13, 4, 800)],
        handlers: {
          'preview-retention': () => PREVIEWED('tok-timeout'),
          [action === '应用' ? 'apply-retention' : 'purge-source']: () => { throw new Error('超时'); },
        },
      });
      if (action === '应用') {
        type(page, '原始点保留（小时）', '3');
        page.button('预览影响').click();
        await flush();
      } else page.button('清理 7 天前').click();
      page.button(`确认${action}`).click();
      await flush();
      const notice = () => page.all(n => n.attrs.role === 'alert' && n.textContent.includes(`${action}结果不明（超时）`))[0].textContent;
      checkSnapshot(page, 10, 2, '1,200', '10');
      if (fails) {
        gate.reject(new Error('读超时'));
        await flush();
        checkSnapshot(page, 10, 2, '1,200', '10');
        assert.doesNotMatch(notice(), /已重新读取/);
        assert.match(notice(), /重新读取失败.*可能仍是旧快照.*「刷新」/);
        page.button('刷新').click();
        assert.match(notice(), /正在重新读取/);
      } else {
        assert.doesNotMatch(notice(), /已重新读取/);
        assert.match(notice(), /正在重新读取.*可能仍是旧快照/);
        gate.resolve(snapshot(12, 3, 900));
      }
      await flush();
      checkSnapshot(page, 12, 3, '900', '09');
      assert.match(notice(), /已重新读取/);
      assert.doesNotMatch(page.text(), /已应用|没有应用|已清理|没有清理|预计删除|旧快照/);
      page.button('刷新').click();
      await flush();
      checkSnapshot(page, 13, 4, '800', '08');
      assert.match(notice(), /已重新读取/);
      assert.doesNotMatch(page.text(), /已应用|没有应用|已清理|没有清理/);
      assert.equal(log.calls.length, 1);
    });
  }
}

test('切机后旧机的清理超时重读才返回，不改新机的数值和提示', async t => {
  const gate = deferred();
  const { page, log, coda } = await open(t, {
    storages: [storageOf(), gate.promise, snapshot(12, 3, 900)],
    handlers: { 'purge-source': () => { throw new Error('超时'); } },
  });
  page.button('清理 7 天前').click();
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), /清理结果不明（超时）.*正在重新读取/);
  coda.machine = OTHER;
  await log.listeners.context[0]({});
  gate.resolve(snapshot(13, 4, 800));
  await flush();
  checkSnapshot(page, 12, 3, '900', '09');
  assert.doesNotMatch(page.text(), /清理结果不明|已重新读取|将清除/);
  assert.equal(log.calls.length, 1);
});

test('清理超时再被拒绝：过期的重读成功不覆盖失败提示，刷新后仍分开说明两次结果', async t => {
  const gate = deferred(), retry = deferred();
  let attempts = 0;
  const { page, log } = await open(t, {
    storages: [snapshot(10, 2, 1200), gate.promise, retry.promise, snapshot(12, 3, 900)],
    handlers: { 'purge-source': () => { throw attempts++ ? REFUSED() : new Error('超时'); } },
  });
  page.button('清理 7 天前').click();
  page.button('确认清理').click();
  await flush();
  mock.timers.setTime(NOW + DAY);
  page.button('确认清理').click();
  await flush();
  const card = () => cardOf(page, 'Mac mini').textContent;
  assert.match(card(), /本次请求被拒绝、没有执行.*此前一次清理结果不明（超时）.*正在重新读取.*可能仍是旧快照/);
  retry.reject(new Error('读超时'));
  await flush();
  gate.resolve(snapshot(13, 4, 800));
  await flush();
  checkSnapshot(page, 10, 2, '1,200', '10');
  assert.match(card(), /本次请求被拒绝、没有执行.*此前一次清理结果不明（超时）.*重新读取失败.*可能仍是旧快照.*「刷新」/);
  assert.doesNotMatch(card(), /已重新读取/);
  page.button('刷新').click();
  await flush();
  checkSnapshot(page, 12, 3, '900', '09');
  assert.match(card(), /本次请求被拒绝、没有执行.*此前一次清理结果不明（超时）.*已重新读取/);
  assert.deepEqual(log.calls.map(c => [c.operation, c.input, c.options]), Array(2).fill(['purge-source', { sourceId: 's-a', beforeAt: NOW - 7 * DAY }, { machine: 'm-1' }]));
});

test('清理结果不明且错误消息为空：同一确认被拒后再成功，零点回执仍保留首次未决提示', async t => {
  const answers = [
    () => { throw Object.assign(new Error(), { effects: 'unknown' }); },
    () => { throw REFUSED(); },
    () => zeroPurge('s-a'),
  ];
  const { page, log } = await open(t, { handlers: { 'purge-source': () => answers.shift()() } });
  page.button('清空全部历史').click();
  const attempt = async n => {
    mock.timers.setTime(NOW + n * HOUR);
    page.button('确认清理').click();
    await flush();
    assert.deepEqual(log.calls, Array(n).fill({
      target: { kind: SERIES, id: 'local' }, operation: 'purge-source',
      input: { sourceId: 's-a', beforeAt: NOW }, options: { machine: 'm-1' },
    }));
    return cardOf(page, 'Mac mini').textContent;
  };
  const first = await attempt(1);
  assert.match(first, /Studio 上「Mac mini」截止 2026-06-10 12:00:00/);
  assert.match(first, /清理结果不明（未提供错误详情）/);
  assert.match(first, /请先核对/);
  const rejected = await attempt(2);
  assert.match(rejected, /本次请求被拒绝、没有执行/);
  assert.match(rejected, /此前一次清理结果不明/);
  assert.match(rejected, /可能已清掉/);
  const report = await attempt(3);
  assert.match(report, /本次清理 0 个点/);
  assert.match(report, /此前一次清理结果不明/);
  assert.match(report, /删除量无法确认，未计入/);
  assert.doesNotMatch(report, /已清理/);
});

test('结果不明后同一确认重试被明确拒绝：写明本次没执行与原因，也保留此前可能已清理；刷新与连续重试不抹掉，取消后新确认不继承', async t => {
  const answers = [() => { throw new Error('超时'); }, () => { throw REFUSED(); }, () => { throw REFUSED(); }, () => { throw REFUSED(); }];
  const { page, log } = await open(t, { handlers: { 'purge-source': () => answers.shift()() } });
  page.button('清理 7 天前').click();
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), /清理结果不明（超时）/);
  mock.timers.setTime(NOW + DAY);
  page.button('确认清理').click();
  await flush();
  const refusedText = /没有清理：观测存储尚未就绪或已停用。这只说明本次请求被拒绝、没有执行；此前一次清理结果不明（超时），可能已清掉一部分或全部。请先核对上面这个来源的点数与可查区间.*要重试仍按同一截止时刻 2026-06-03 12:00:00 发送，不会多删；点「取消」只是结束等待，不撤销可能已发生的清理/;
  assert.match(page.text(), refusedText);
  assert.doesNotMatch(page.text(), /截止时刻仍是/, 'not the plain refusal that implies nothing happened');
  page.button('刷新').click();
  await flush();
  assert.match(page.text(), refusedText, 'a refresh keeps it');
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), refusedText, 'another refused retry keeps it');
  assert.deepEqual(log.calls.map(c => [c.operation, c.input, c.options]), Array(3).fill(['purge-source', { sourceId: 's-a', beforeAt: NOW - 7 * DAY }, { machine: 'm-1' }]));
  page.button('取消').click();
  assert.doesNotMatch(page.text(), /将清除|结果不明|没有清理/);
  assert.equal(log.calls.length, 3, 'cancel and refresh never write');
  page.button('清理 7 天前').click();
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), /没有清理：观测存储尚未就绪或已停用。截止时刻仍是 2026-06-04 12:00:00，可点「确认清理」重试，或取消。/);
  assert.doesNotMatch(page.text(), /结果不明|此前/, 'a new confirmation does not inherit the old uncertainty');
  assert.deepEqual(log.calls.at(-1).input, { sourceId: 's-a', beforeAt: NOW + DAY - 7 * DAY });
  assert.equal(log.calls.length, 4);
});

test('结果不明后重试成功：报告只算本次（含 0 的情况），另写明此前那次的删除量无法确认；直接成功的报告不变', async t => {
  for (const [label, result, deletedText] of [['0 点', zeroPurge('s-a'), /本次清理 0 个点（原始 0 · 1 分钟 0 · 15 分钟 0）/], ['7 点', PURGED, /本次清理 7 个点（原始 7 · 1 分钟 0 · 15 分钟 0）/]]) {
    const gate = deferred();
    const answers = [() => { throw new Error('超时'); }, () => gate.promise];
    const { page, log } = await open(t, { handlers: { 'purge-source': () => answers.shift()() } });
    page.button('清空全部历史').click();
    page.button('确认清理').click();
    await flush();
    mock.timers.setTime(NOW + HOUR);
    page.button('确认清理').click();
    await flush();
    assert.match(page.text(), PRIOR, `${label}: still uncertain while the retry is in flight`);
    gate.resolve(result);
    await flush();
    const text = page.text();
    assert.match(text, deletedText, label);
    assert.doesNotMatch(text, /已清理/, label);
    assert.match(text, /上面的点数、分档与移除序列只统计本次重试.*此前一次清理结果不明（超时），它可能已清掉一部分或全部，删除量无法确认，未计入/, label);
    if (!result.deletedPoints) assert.match(text, /本次为 0 不代表从未清理/, label);
    else assert.doesNotMatch(text, /本次为 0/, label);
    assert.doesNotMatch(text, /将清除/, `${label}: the confirmation is done`);
    assert.deepEqual(log.calls.map(c => c.input), Array(2).fill({ sourceId: 's-a', beforeAt: NOW }), label);
    assert.equal(log.queries.filter(q => q.operation === 'storage').length, 3, `${label}: re-read after each attempt`);
  }
  const { page } = await open(t, { handlers: { 'purge-source': () => PURGED } });
  page.button('清空全部历史').click();
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), /已清理 7 个点/);
  assert.doesNotMatch(page.text(), /本次|结果不明/);
});

test('结果不明后来源消失再恢复：拒绝提示在列表外与回到卡片后都保留此前的不确定性，重试成功的报告仍分开写明', async t => {
  let current = storageOf();
  const answers = [() => { throw new Error('超时'); }, () => { throw REFUSED(); }, () => zeroPurge('s-b')];
  const { page, log } = await open(t, { handlers: { storage: () => current, 'purge-source': () => answers.shift()() } });
  buttonIn(page, cardOf(page, 'Router'), '清理 24 小时前').click();
  page.button('确认清理').click();
  await flush();
  current = ONLY_A();
  page.button('刷新').click();
  await flush();
  assert.match(page.text(), ORPHAN);
  mock.timers.setTime(NOW + 2 * DAY);
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), ORPHAN);
  assert.match(page.text(), /没有清理：观测存储尚未就绪或已停用。这只说明本次请求被拒绝、没有执行；此前一次清理结果不明（超时），可能已清掉一部分或全部。这个来源已不在列表里，无法按它的点数核对；可点「核对」重新读取（只读，不会重发）。要重试仍按同一截止时刻 2026-06-09 12:00:00 发送/);
  current = storageOf();
  page.button('核对').click();
  await flush();
  assert.doesNotMatch(page.text(), /已不在/);
  assert.match(cardOf(page, 'Router').textContent, /没有清理：观测存储尚未就绪或已停用。这只说明本次请求被拒绝、没有执行；此前一次清理结果不明（超时）.*请先核对上面这个来源的点数与可查区间/);
  assert.equal(log.calls.length, 2, 'checking and restoring never resend');
  page.button('确认清理').click();
  await flush();
  assert.match(cardOf(page, 'Router').textContent, /本次清理 0 个点.*本次为 0 不代表从未清理.*此前一次清理结果不明（超时）/);
  assert.deepEqual(log.calls.map(c => [c.input, c.options]), Array(3).fill([{ sourceId: 's-b', beforeAt: NOW - DAY }, { machine: 'm-1' }]));
});

test('列表外重试清理成功后刷新失败：报告保留到来源恢复，只在原机对应卡片显示一次', async t => {
  const refresh = deferred();
  const receipt = { ...PURGED, sourceId: 's-b', beforeAt: NOW - DAY, effectiveBeforeAt: NOW - DAY, previewSynced: false, previewError: '同步超时' };
  const answers = [() => { throw new Error('超时'); }, () => receipt];
  const { page, log, coda } = await open(t, {
    storages: [storageOf(), ONLY_A(), refresh.promise, ONLY_A(), storageOf()],
    handlers: { 'purge-source': () => answers.shift()() },
  });
  buttonIn(page, cardOf(page, 'Router'), '清理 24 小时前').click();
  page.button('确认清理').click();
  await flush();
  assert.match(page.text(), ORPHAN);
  assert.equal(log.calls.length, 1);
  mock.timers.setTime(NOW + 2 * DAY);
  page.button('确认清理').click();
  await flush();
  const pending = page.text();
  refresh.reject(new Error('读超时'));
  await flush();

  const outside = /Studio 上「Router」（s-b）.*请求截止 2026-06-09 12:00:00/;
  const checkReport = text => {
    for (const message of ['本次清理 7 个点（原始 7 · 1 分钟 0 · 15 分钟 0）', '此前一次清理结果不明（超时）', '历史改动已生效，但预览与发现记录尚未刷新（同步超时）']) {
      assert.equal(text.split(message).length - 1, 1, message);
    }
    assert.match(text, /只统计本次重试.*删除量无法确认，未计入.*取自本次回执/);
    assert.doesNotMatch(text, /将清除|确认清理|没有清理|已清理/);
  };
  assert.match(page.text(), /刷新失败：读超时/);
  checkReport(page.text());
  assert.match(page.text(), outside);
  assert.match(pending, /读取中…/);
  assert.doesNotMatch(pending, /刷新失败/);
  checkReport(pending);
  assert.match(pending, outside);
  assert.doesNotMatch(cardOf(page, 'Mac mini').textContent, /本次清理/);

  page.button('刷新').click();
  await flush();
  assert.doesNotMatch(page.text(), /刷新失败/);
  checkReport(page.text());
  assert.match(page.text(), outside);
  page.button('刷新').click();
  await flush();
  checkReport(page.text());
  checkReport(cardOf(page, 'Router').textContent);
  assert.doesNotMatch(page.text(), outside);

  coda.machine = OTHER;
  await log.listeners.context[0]({});
  assert.ok(cardOf(page, 'Router'));
  assert.doesNotMatch(page.text(), /本次清理|此前一次清理|同步超时/);
  assert.deepEqual(log.calls, Array(2).fill({ target: { kind: SERIES, id: 'local' }, operation: 'purge-source',
    input: { sourceId: 's-b', beforeAt: NOW - DAY }, options: { machine: 'm-1' } }));
});

test('结果不明后重试删除 0 点：计数只归本次，体积与空闲按实际取值说明是整库快照——刷新成功用刷新值，刷新失败用回执', async t => {
  const MB = 1024 * 1024;
  const receipt = { ...zeroPurge('s-a'), before: bytesOf(10 * MB, 512 * 1024), after: bytesOf(10 * MB, 512 * 1024) };
  for (const refreshOk of [true, false]) {
    const label = refreshOk ? 'refresh ok' : 'refresh failed';
    let reads = 0;
    const answers = [() => { throw new Error('超时'); }, () => receipt];
    const { page, log } = await open(t, { handlers: {
      storage: () => { if (++reads === 3 && !refreshOk) throw new Error('读超时'); return reads === 3 ? storageOf({ totalBytes: 12 * MB, reclaimableBytes: 3 * MB }) : storageOf(); },
      'purge-source': () => answers.shift()() } });
    page.button('清空全部历史').click();
    page.button('确认清理').click();
    await flush();
    page.button('确认清理').click();
    await flush();
    const text = page.text();
    assert.match(text, /本次清理 0 个点（原始 0 · 1 分钟 0 · 15 分钟 0）实际生效截止 2026-06-10 12:00:00；序列移除 0/, label);
    assert.match(text, /上面的点数、分档与移除序列只统计本次重试（本次为 0 不代表从未清理：可能此前那次已经清掉）；此前一次清理结果不明（超时），它可能已清掉一部分或全部，删除量无法确认，未计入。/, label);
    assert.doesNotMatch(text, /体积变化只统计本次/, label);
    if (refreshOk) {
      assert.match(text, /下面的可复用空闲与文件体积是整库数据，比较的是本次操作前与随后刷新时的整库快照，可能包含其他变化。可复用空闲：512 KB → 3\.0 MB文件体积：10\.0 MB → 12\.0 MB/, label);
      assert.doesNotMatch(text, /取自本次回执/, label);
    } else {
      assert.match(text, /下面的可复用空闲与文件体积是整库数据，取自本次回执里本次操作前后的整库快照。可复用空闲：512 KB → 512 KB文件体积：10\.0 MB → 10\.0 MB/, label);
      assert.match(text, /刷新失败：读超时/, label);
      assert.doesNotMatch(text, /随后刷新时/, label);
    }
    assert.deepEqual(log.calls.map(c => [c.operation, c.input, c.options]), Array(2).fill(['purge-source', { sourceId: 's-a', beforeAt: NOW }, { machine: 'm-1' }]), label);
  }
});
