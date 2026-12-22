// 观测看板（plugins/observe/view）：用最小假 DOM 与假的 window.coda 驱动 view/app.mjs。
// 页面只许经 coda.list / coda.query 走公开协议 observe/query@1；假的 coda 没有别的方法，用了就抛。
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deferred, flush, openPage } from '../view-dom.mjs';

const KIND = 'observe/query@1';
const MACHINE = { id: 'm-1', name: 'Studio' };
const read = name => readFileSync(new URL(`../../../plugins/observe/view/${name}`, import.meta.url), 'utf8');
const NOW = Date.UTC(2026, 5, 10, 12, 0, 0), MIN = 60_000;

const status = (over = {}) => ({
  state: 'ready', reason: null, since: NOW - 5 * MIN,
  engine: { state: 'ready', version: '1.158.0', generation: 1 },
  budget: { paused: false, usedBytes: 120 * 2 ** 20, freeBytes: 2 ** 40, limits: { maxBytes: 2048 * 2 ** 20 } },
  journal: { windows: 12, retained: 4, pending: 1, failing: null, replaying: null },
  ingest: { ok: true }, health: {},
  catalog: [
    { producer: 'producer-a', version: 1, name: 'latency_seconds', type: 'histogram', unit: 'seconds', labels: {} },
    { producer: 'producer-a', version: 1, name: 'requests_total', type: 'counter', unit: '1', labels: { route: 2 } },
    { producer: 'producer-a', version: 1, name: 'queue_depth', type: 'gauge', unit: '1', labels: {} },
  ],
  ...over,
});
const item = (over = {}) => ({ producer: 'producer-a', metric: 'requests_total', labels: { route: 'list' }, kind: 'counter', current: 6, baseline: 2, delta: 4, ratio: 2, ...over });
const growth = (over = {}) => ({ end: NOW, windowMs: 60 * MIN, limit: 10, growth: [item()], zeroBaseline: [item({ labels: { route: 'read' }, baseline: 0, current: 5, delta: 5, ratio: undefined })],
  appeared: [item({ metric: 'latency_seconds', kind: 'histogram', labels: {}, baseline: null, current: 3, delta: 3, ratio: undefined })], totals: {},
  windows: { current: { complete: 55, excluded: 5 }, baseline: { complete: 60, excluded: 0 } }, unattributedIncompleteWindows: 2, warnings: [], ...over });
const points = (...states) => states.map((state, i) => ({ t: NOW - (states.length - i) * MIN, state, ...state === 'value' ? { v: i + 1 } : { reason: state === 'gap' ? 'missing' : 'no_events' } }));
const range = (over = {}) => ({ status: 'ok', mode: 'p95', from: NOW - 5 * MIN, to: NOW, stepMs: MIN, series: [{ labels: {}, points: points('value', 'value', 'gap', 'value', 'undefined') }],
  reasons: { missing: '缺报', no_events: '窗口内没有事件' }, excludedWindows: 2, unattributedIncompleteWindows: 1, clamped: true, ...over });

function fakeCoda({ handlers = {}, records = [{ kind: KIND, id: 'r1', spec: { name: '观测' } }] } = {}) {
  const log = { lists: [], queries: [] };
  const answer = (operation, input) => {
    if (handlers[operation]) return handlers[operation](input);
    if (operation === 'status') return status();
    if (operation === 'top-growth') return growth();
    if (operation === 'range') return range();
    throw new Error(`没有准备 ${operation}`);
  };
  const coda = {
    machine: MACHINE,
    list: async (kind, filter, options) => { log.lists.push({ kind, filter, options }); return records; },
    query: async (target, operation, input, options) => { log.queries.push({ target, operation, input, options }); return answer(operation, input); },
  };
  return { coda, log };
}
async function open(t, options) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: NOW });
  t.after(() => mock.timers.reset());
  const fetchCalls = [];
  const saved = globalThis.fetch;
  globalThis.fetch = (...args) => { fetchCalls.push(args); throw new Error('页面不该自己发请求'); };
  t.after(() => { globalThis.fetch = saved; });
  const host = options?.coda ? { coda: options.coda, log: {} } : fakeCoda(options);
  const page = await openPage(t, 'plugins/observe/view/app.mjs', host.coda);
  await flush();
  return { ...host, page, fetchCalls };
}
const control = (page, label) => page.all(n => ['select', 'input'].includes(n.tag) && n.attrs['aria-label'] === label)[0];
const shapes = (page, tag) => page.all(n => n.tag === tag);

test('reads only through list and query with the machine, shows the status card, the growth groups and the preset chart', async t => {
  const { page, log, fetchCalls } = await open(t);
  assert.deepEqual(log.lists, [{ kind: KIND, filter: { scope: 'local' }, options: { machine: 'm-1' } }]);
  assert.deepEqual(log.queries.map(q => q.operation), ['status', 'top-growth', 'range']);
  for (const q of log.queries) { assert.deepEqual(q.target, { kind: KIND, id: 'r1' }); assert.deepEqual(q.options, { machine: 'm-1' }); }
  assert.deepEqual(log.queries[2].input, { preset: 'p95', metric: 'latency_seconds', producer: 'producer-a', from: NOW - 3_600_000, to: NOW });
  assert.equal(fetchCalls.length, 0);
  const text = page.text();
  assert.match(text, /运行中/);
  assert.match(text, /1\.158\.0/);
  assert.match(text, /已用 120 MB \/ 2048 MB/);
  assert.match(text, /12 个窗口，1 个没核对过/);
  assert.match(text, /涨幅排行/);
  assert.match(text, /\+200%（2 → 6）/);
  assert.match(text, /基线为 0/);
  assert.match(text, /新出现/);
  assert.match(text, /完整窗口 55 \/ 60，剔除不完整 5 \/ 0/);
  assert.match(text, /已剔除 2 个不完整窗口/);
  assert.match(text, /其中 1 个只有完整性标记 0、归不到任何分组/);
  assert.match(text, /其中 2 个只有完整性标记 0、生产方没有任何序列/);
  assert.match(text, /终点截到/);
});

test('the chart draws values as lines, gaps as shaded cells and undefined as hollow circles — never as zero', async t => {
  const { page } = await open(t);
  const svg = shapes(page, 'svg')[0];
  assert.equal(svg.attrs.viewBox, '0 0 340 170');
  const polylines = shapes(page, 'polyline'), circles = shapes(page, 'circle'), cells = shapes(page, 'rect');
  assert.equal(polylines.length, 1, '前两个 value 连成一条线');
  assert.equal(polylines[0].attrs.points.split(' ').length, 2);
  assert.equal(cells.length, 1, '一个缺口一条浅色竖条');
  assert.match(cells[0].children[0].textContent, /缺口：缺报/);
  assert.equal(circles.filter(c => c.attrs.fill === 'none').length, 1, 'undefined 是空心圆');
  assert.match(circles.find(c => c.attrs.fill === 'none').children[0].textContent, /没有定义：窗口内没有事件/);
});

test('the status card says since when the engine has been down, and not once it is ready again', async t => {
  const records = [{ kind: KIND, id: 'r1', spec: { name: '观测', problem: '引擎等待重启', since: new Date(NOW - 42 * MIN).toISOString() } }];
  const down = await open(t, { records, handlers: { status: () => status({ state: 'backoff', reason: '-version 5 秒内没有结束', engine: { state: 'backoff' } }) } });
  assert.match(down.page.text(), /等待重启/);
  assert.match(down.page.text(), /起一直不可用，已 42 分钟/);
  const back = await open(t, { records });
  assert.doesNotMatch(back.page.text(), /一直不可用/);
});

test('the status card shows why ingest is paused', async t => {
  const reason = '已暂停入库：状态目录 1900 MB，达到预算的高水位 1843 MB';
  const { page } = await open(t, { handlers: { status: () => status({ state: 'paused', reason }) } });
  assert.match(page.text(), /已暂停入库/);
  assert.match(page.text(), /状态目录 1900 MB，达到预算的高水位/);
  const blocked = await open(t, { handlers: { status: () => status({ ingest: { ok: false, reason: '已暂停入库：磁盘剩余不足' } }) } });
  assert.match(blocked.page.text(), /磁盘剩余不足/);
  // 没核对成的窗口不影响入库，但写明个数与最近一条原因。
  const failing = await open(t, { handlers: { status: () => status({ journal: { windows: 12, retained: 4, pending: 3, failing: { windows: 2, reason: 'producer-a/n1：读回核对不符' }, replaying: null } }) } });
  assert.match(failing.page.text(), /12 个窗口，3 个没核对过/);
  assert.match(failing.page.text(), /2 个窗口没核对成.*最近一条：producer-a\/n1：读回核对不符/);
  // 在等上一个进程停手：照原因显示。
  const waiting = await open(t, { handlers: { status: () => status({ state: 'starting', reason: '等上一个 observe 进程停手' }) } });
  assert.match(waiting.page.text(), /启动.*等上一个 observe 进程停手/);
});

test('picking a counter and a group label asks for the window count preset by that label', async t => {
  const { page, log } = await open(t);
  const metric = control(page, '指标');
  metric.value = 'producer-a/requests_total';
  metric.fire('change');
  await flush();
  const by = control(page, '分组标签');
  assert.deepEqual(by.children.map(o => o.attrs.value), ['', 'route']);
  by.value = 'route';
  by.fire('change');
  await flush();
  const asked = log.queries.filter(q => q.operation === 'range').map(q => q.input);
  assert.deepEqual(asked.at(-1), { preset: 'count', metric: 'requests_total', producer: 'producer-a', by: ['route'], from: NOW - 3_600_000, to: NOW });
  const range24 = control(page, '时间范围');
  range24.value = String(24 * 3_600_000);
  range24.fire('change');
  await flush();
  assert.equal(log.queries.filter(q => q.operation === 'range').at(-1).input.from, NOW - 24 * 3_600_000);
  // 指标列表里没有读数（gauge）。
  assert.deepEqual(metric.children.map(o => o.attrs.value), ['producer-a/latency_seconds', 'producer-a/requests_total']);
});

test('a free expression is run over the chosen range and its answer or its error is shown', async t => {
  const { page, log } = await open(t, { handlers: { range: input => {
    if (input.expr) { if (input.expr.includes('bad')) throw Object.assign(new Error('引擎不接受这个查询：cannot parse'), { code: 'invalid_input' }); return range({ mode: 'expr', status: 'empty', reason: '引擎未返回任何序列', series: [], reasons: {} }); }
    return range();
  } } });
  const input = control(page, '表达式');
  input.value = 'sum_over_time(requests_total[5m])';
  input.fire('input');
  page.button('运行').click();
  await flush();
  const asked = log.queries.filter(q => q.operation === 'range').at(-1).input;
  assert.deepEqual(asked, { expr: 'sum_over_time(requests_total[5m])', from: NOW - 3_600_000, to: NOW });
  assert.match(page.text(), /引擎未返回任何序列/);
  input.value = 'bad(';
  input.fire('input');
  page.button('运行').click();
  await flush();
  assert.match(page.text(), /引擎不接受这个查询：cannot parse/);
});

test('an empty preset result keeps the note on excluded windows, so the reason for the emptiness is visible', async t => {
  const { page } = await open(t, { handlers: { range: () => range({ status: 'empty', reason: '这段时间里没有完整的窗口', series: [], reasons: {}, excludedWindows: 1, unattributedIncompleteWindows: 1 }) } });
  const text = page.text();
  assert.match(text, /这段时间里没有完整的窗口/);
  assert.match(text, /已剔除 1 个不完整窗口/);
  assert.match(text, /其中 1 个只有完整性标记 0、归不到任何分组/);
});

test('a missing record or a failing status reads as a plain message, not a blank page', async t => {
  const none = await open(t, { records: [] });
  assert.match(none.page.text(), /还没有观测记录/);
  const failing = await open(t, { handlers: { status: () => { throw new Error('peer_offline'); } } });
  assert.match(failing.page.text(), /peer_offline/);
  const partial = await open(t, { handlers: { 'top-growth': () => { throw new Error('查询超过 20 秒'); } } });
  assert.match(partial.page.text(), /查询超过 20 秒/);
  assert.match(partial.page.text(), /运行中/);
});

test('page and side share one entry, the page carries no engine address or credentials, and fits a 360 pt phone', () => {
  const manifest = JSON.parse(read('../package.json'));
  assert.deepEqual(manifest.contributes.views.map(v => v.entry), ['view/index.html', 'view/index.html']);
  const files = ['index.html', 'app.mjs', 'chart.mjs', 'style.css'].map(read).join('\n');
  assert.doesNotMatch(files, /127\.0\.0\.1|localhost|authorization|password|httpAuth|victoria/i);
  assert.doesNotMatch(files, /innerHTML|outerHTML|fetch\(/);
  assert.match(read('index.html'), /name="viewport" content="width=device-width/);
  const css = read('style.css');
  assert.doesNotMatch(css, /(?<!max-)width: *\d{3,}px/);
  assert.match(css, /\.chart \{[^}]*width: 100%/);
  assert.match(css, /grid-template-columns: minmax\(0, 1fr\) auto/);
});

// 两台机器的假桥：每台有自己的记录与状态；slow 里的操作（"机器 ID 操作名"）回一个调用方手动兑现的 Promise。
function twoMachines(slow = {}) {
  const M2 = { id: 'm-2', name: 'Mini' }, log = [];
  const coda = {
    machine: MACHINE, machines: [MACHINE, M2],
    list: async (kind, filter, options) => { log.push(`list ${options.machine}`); return [{ kind, id: `r-${options.machine}` }]; },
    query: async (target, operation, input, options) => {
      const id = options.machine;
      log.push(`${operation} ${id} ${target.id}`);
      const key = `${id} ${input.expr ? 'expr' : operation}`;
      if (slow[key]) return slow[key].promise;
      if (operation === 'status') return status({ engine: { state: 'ready', version: id === 'm-1' ? '1.1.1' : '2.2.2' } });
      if (operation === 'top-growth') return growth();
      return input.expr ? range({ mode: 'expr', series: [{ labels: { who: `from-${id}` }, points: points('value', 'value') }], reasons: {} }) : range();
    },
  };
  return { coda, log };
}
const switchTo = (page, id) => { const picker = control(page, '选择机器'); picker.value = id; picker.fire('change'); };

test('switching machines clears the old machine, lists the new one, and a late expression answer from the old one is dropped', async t => {
  // 只让 m-1 的表达式慢：预置图的 range 照常回，表达式那次等 expr。
  const expr = deferred(), { coda, log } = twoMachines({ 'm-1 expr': expr });
  const { page } = await open(t, { coda });
  assert.match(page.text(), /1\.1\.1/);
  control(page, '表达式').value = 'up';
  control(page, '表达式').fire('input');
  page.button('运行').click();
  await flush();
  switchTo(page, 'm-2');
  // 切换的瞬间：上一台的状态和结果都不在了。
  assert.doesNotMatch(page.text(), /1\.1\.1|涨幅排行/);
  assert.match(page.text(), /正在读取/);
  await flush();
  assert.deepEqual(log.filter(l => l.includes('m-2')).slice(0, 2), ['list m-2', 'status m-2 r-m-2']);
  assert.match(page.text(), /2\.2\.2/);
  expr.resolve(range({ mode: 'expr', series: [{ labels: { who: 'from-m-1' }, points: points('value', 'value') }], reasons: {} }));
  await flush();
  assert.doesNotMatch(page.text(), /from-m-1/);
  assert.match(page.text(), /2\.2\.2/);
  assert.equal(page.button('刷新')?.disabled, false);
  // 新机器上跑表达式照常。
  page.button('运行').click();
  await flush();
  assert.match(page.text(), /from-m-2/);
});

test('a status answer that arrives late from the previous machine does not overwrite the new machine', async t => {
  const slow = deferred(), { coda, log } = twoMachines({ 'm-1 status': slow });
  const { page } = await open(t, { coda });
  assert.match(page.text(), /正在读取/);
  switchTo(page, 'm-2');
  await flush();
  assert.match(page.text(), /2\.2\.2/);
  slow.resolve(status({ engine: { state: 'ready', version: 'OLD' } }));
  await flush();
  assert.doesNotMatch(page.text(), /OLD/);
  assert.match(page.text(), /2\.2\.2/);
  assert.ok(log.includes('list m-2'));
});

test('after A → B → A the first expression request, answered late, cannot overwrite the page and the page stays usable', async t => {
  const first = deferred(), { coda } = twoMachines({ 'm-1 expr': first });
  const { page } = await open(t, { coda });
  control(page, '表达式').value = 'up';
  control(page, '表达式').fire('input');
  page.button('运行').click();
  await flush();
  switchTo(page, 'm-2');
  await flush();
  switchTo(page, 'm-1');
  await flush();
  assert.match(page.text(), /1\.1\.1/);
  first.resolve(range({ mode: 'expr', series: [{ labels: { who: 'LATE' }, points: points('value', 'value') }], reasons: {} }));
  await flush();
  assert.doesNotMatch(page.text(), /LATE/);
  assert.equal(page.button('刷新')?.disabled, false);
});
