// 两个写者重叠（新旧宿主交接时）留下的账本：一个窗口到过 written（样本与标记都核对过）之后，不知道它的另一个写者又把同一窗口追加了一遍，
// 带自己的窗口元数据、清单、样本与进度，其中有同键异值。引擎同一毫秒留最大值、降不下来，读回时同键异值也取较大的，否则重放永远对不上。
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { COMPLETE, RETAIN_MS, seriesKey } from '../../../plugins/observe/lib/journal.mjs';
import { Observe } from '../../../plugins/observe/main.mjs';
import { caller, fakeEngine, fakeVm, LOCAL, manifestOf, MINUTE, report, rig } from './fake-vm.mjs';
import { fakeClock, stateDir } from './fakes.mjs';

const ROUTES = Array.from({ length: 32 }, (_, i) => `r${String(i).padStart(2, '0')}`);
const JUNK = 'x'.repeat(200_000) + '\n'; // 读不懂的一行，读回时算死字节，够多就会压缩
const file = dir => join(dir, 'journal.jsonl');
const events = dir => readFileSync(file(dir), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const metricOf = route => ({ __name__: 'hits_total', route, producer: 'producer-a', node: LOCAL.node });
const body = (start, samples) => {
  const r = report(start, { samples });
  r.catalog.metrics.push({ name: 'hits_total', type: 'counter', unit: '1', help: '命中', labels: { route: ROUTES } });
  return r;
};
const hit = (route, value) => ({ metric: 'hits_total', labels: { route }, value });
// 首批：32 条，r00 是 3，其余是 0。
const FIRST = ROUTES.map((route, i) => hit(route, i ? 0 : 3));

// 截下这一轮的日志。
function logs(t) {
  const lines = [];
  t.mock.method(console, 'error', text => lines.push(text));
  return lines;
}

// 一个写者对一个窗口依次记下的进度：收下、样本已核对、准备发标记 1、标记已核对。
const STEPS = [['accepted', null, null], ['verified', null, null], ['verified', null, 1], ['written', 1, null]];

// 一套账本目录，窗口 at(0) 已写入并核对过（steps 小于 4 时账本只记到第几步，标记还没发的引擎里也没有）；
// append 照另一个写者的样子把 [[route, 值]] 追加进同一窗口，它自己也走了 steps 步。needs：清单里另外要求、却没有样本的 route。
async function overlapped(t, { first = FIRST, needs = [], released = false, steps = STEPS.length } = {}) {
  const dir = stateDir(t), clock = fakeClock(), vm = await fakeVm(t), engine = fakeEngine(vm);
  const T0 = clock.now() - 10 * MINUTE, at = n => T0 + n * MINUTE, options = { dir, clock, vm, engine };
  let r = await rig(t, options);
  await engine.ready('clean');
  assert.equal((await r.inbox.report({ ...body(at(0), first), manifest: manifestOf([...first, ...needs.map(route => hit(route, 0))]) }, caller())).state, 'written');
  await r.close();
  if (released) {
    // 过了保留期并压缩过：账本里只剩键值（index），不再有整行样本。
    appendFileSync(file(dir), JUNK);
    r = await rig(t, options);
    await engine.ready('clean');
    clock.advance(RETAIN_MS);
    await r.journal.tick();
    assert.deepEqual([r.journal.status().retained, events(dir).filter(e => e.t === 'lines').length], [0, 0]);
    await r.close();
  }
  vm.persist();
  engine.down();
  if (steps < STEPS.length) {
    let n = 0;
    writeFileSync(file(dir), events(dir).filter(e => e.t !== 'state' || n++ < steps).map(e => JSON.stringify(e) + '\n').join(''));
    if (steps < 3) for (const [key, sample] of vm.disk) if (sample.metric.__name__ === COMPLETE) vm.disk.delete(key);
  }
  return { dir, clock, vm, engine, at, options, open: () => rig(t, options) };
}
// again：先前那个写者接着写，不再带窗口元数据与清单。from：从第几步的进度记起。
function append(dir, start, values, steps = 1, { needs = [], again = false, from = 0 } = {}) {
  const who = { producer: 'producer-a', node: LOCAL.node, start }, end = start + MINUTE;
  const known = new Map(events(dir).filter(e => e.t === 'series').map(e => [e.key, e.id]));
  const lines = values.map(([route, value]) => ({ metric: metricOf(route), values: [value], timestamps: [end] }));
  const wanted = [...lines.map(l => [seriesKey(l.metric), l.values[0]]), ...needs.map(route => [seriesKey(metricOf(route)), 0])];
  const fresh = lines.map(l => seriesKey(l.metric)).filter(key => !known.has(key)).map((key, i) => ({ t: 'series', id: known.size + i, key }));
  for (const { id, key } of fresh) known.set(key, id);
  const out = [...fresh, ...again ? [] : [{ t: 'window', ...who, end, version: 1, rejected: false, released: false },
    { t: 'manifest', ...who, manifest: wanted.map(([key, value]) => [known.get(key) ?? key, 0, value]) }],
    ...lines.length ? [{ t: 'lines', ...who, lines }] : [], ...STEPS.slice(from, steps).map(([state, published, intent]) => ({ t: 'state', ...who, state, published, intent }))];
  appendFileSync(file(dir), out.map(e => JSON.stringify(e) + '\n').join(''));
}
// 后批：31 条，少 r31，r00 的值成了 0。
const later = value => ROUTES.slice(0, 31).map((route, i) => [route, i ? 0 : value]);
const LATER = later(0);
const hits = (vm, ts) => Object.fromEntries(vm.find('hits_total').filter(s => s.ts === ts).map(s => [s.metric.route, s.value]));
const FIRST_VALUES = Object.fromEntries(ROUTES.map((route, i) => [route, i ? 0 : 3]));
const only = journal => [...journal.windows.values()][0];
// 窗口在内存里的样子：索引、要重放的行、清单。
async function shape(journal) {
  const w = only(journal), end = w.end;
  const lines = w.lines && Object.fromEntries([...w.lines.values()].map(l => [l.metric.route, l.values[0]]).sort());
  return { n: w.n, index: Object.fromEntries(ROUTES.map(route => [route, journal.valueOf(w, seriesKey(metricOf(route)), end)])), lines,
    manifest: (await journal.manifestOf(w)).map(([key, ts, value]) => [key, ts, value]), published: w.published };
}

test('a verified window appended again by an overlapping writer keeps the larger values: the replay after a restart passes by itself and new windows are taken', async t => {
  const out = logs(t), { dir, vm, engine, at, clock, open } = await overlapped(t);
  append(dir, at(0), LATER);
  const { journal, inbox } = await open();
  await engine.ready('clean');
  for (let i = 0; i < 3 && journal.status().replaying; i++) { clock.advance(5_000); await journal.tick(); }
  assert.deepEqual(journal.status().replaying, null, out.at(-1));
  assert.equal(journal.status().pending, 0);
  assert.deepEqual(hits(vm, at(1)), FIRST_VALUES);
  assert.deepEqual(vm.find(COMPLETE).map(s => [s.ts, s.value]), [[at(1), 1]]);
  const next = await inbox.report(body(at(1), FIRST), caller());
  assert.deepEqual([next.state, next.complete], ['written', true]);
  // 丢掉的那个值记一条日志：窗口、序列、时间戳与两个值。
  assert.equal(out.length, 1, out.join('\n'));
  for (const part of ['producer-a/n1', new Date(at(0)).toISOString(), new Date(at(1)).toISOString(), 'hits_total', 'r00', String(at(1)), '保留 3', '丢掉 0']) assert.ok(out[0].includes(part), `${part} 不在：${out[0]}`);
  // 先收的那份原样重报仍是重放，后来那份仍是冲突。
  assert.equal((await inbox.report(body(at(0), FIRST), caller())).replay, true);
  const again = await inbox.report(body(at(0), LATER.map(([route, value]) => hit(route, value))), caller());
  assert.deepEqual([again.rejected.map(r => r.reason), again.complete], [['manifest_conflict', 'conflict'], true]);
});

for (const released of [false, true]) {
  test(`compaction writes what was read back (samples ${released ? 'released' : 'retained'} before the overlap): reopening the compacted journal gives the same window`, async t => {
    const out = logs(t), { dir, vm, engine, at, clock, open } = await overlapped(t, { released });
    append(dir, at(0), LATER);
    // 够多的死字节，让下一次检查压缩；引擎没起来，压缩发生在重放之前。
    appendFileSync(file(dir), JUNK);
    const first = await open(), before = await shape(first.journal);
    assert.deepEqual([before.n, before.index, before.published], [32, FIRST_VALUES, 1]);
    assert.equal(before.manifest.length, 32);
    assert.equal(before.lines.r00, released ? undefined : 3);
    clock.advance(5_000);
    await first.journal.tick();
    assert.equal(first.journal.status().deadBytes, 0);
    assert.deepEqual(await shape(first.journal), before);
    await first.close();
    // 压缩后的账本里每个键只有一处。
    const values = events(dir).flatMap(e => e.t === 'lines' ? e.lines.map(l => l.metric.route) : e.t === 'index' ? e.values.map(([id]) => id) : []);
    assert.equal(values.length, 32);
    assert.equal(events(dir).filter(e => e.t === 'manifest').length, 1);
    const logged = out.length, second = await open();
    assert.deepEqual(await shape(second.journal), before);
    assert.equal(out.length, logged, '压缩后没有异值了，不再记');
    await engine.ready('clean');
    assert.equal(second.journal.status().replaying, null);
    assert.deepEqual(hits(vm, at(1)), FIRST_VALUES);
  });
}

test('the same values appended again change nothing and log nothing', async t => {
  const out = logs(t), { dir, engine, vm, at, open } = await overlapped(t);
  append(dir, at(0), Object.entries(FIRST_VALUES));
  const { journal } = await open();
  const { n, index } = await shape(journal);
  assert.deepEqual([n, index], [32, FIRST_VALUES]);
  await engine.ready('clean');
  assert.equal(journal.status().replaying, null);
  assert.deepEqual(hits(vm, at(1)), FIRST_VALUES);
  assert.deepEqual(out, []);
});

test('a new key that arrives after the window was verified is merged and written, next to an ignored conflicting one', async t => {
  const out = logs(t), { dir, engine, vm, at, open } = await overlapped(t, { first: FIRST.slice(0, 31) });
  append(dir, at(0), [['r00', 0], ['r01', 0], ['r31', 7]]);
  const { journal } = await open();
  await engine.ready('clean');
  assert.equal(journal.status().replaying, null);
  assert.deepEqual(hits(vm, at(1)), { ...FIRST_VALUES, r31: 7 });
  assert.equal(only(journal).n, 32);
  assert.equal(out.length, 1);
});

// first、second：两个写者各走到第几步；value：后批里 r00 的值（首批是 3）；engine：引擎里 r00 的值。
for (const { name, first = 4, second = 1, value, engine: stored, kept } of [
  { name: 'the later value is larger and was verified too', second: 4, value: 5, engine: 5, kept: 5 },
  { name: 'the later value is larger and reached the engine without being verified', value: 5, engine: 5, kept: 5 },
  { name: 'the later value is larger and never reached the engine', value: 5, engine: 3, kept: 5 },
  { name: 'the first batch stopped at accepted, and the later value is smaller', first: 1, value: 0, engine: 3, kept: 3 },
  { name: 'the first batch stopped at verified, and the later value is smaller', first: 2, value: 0, engine: 3, kept: 3 },
  { name: 'the first batch may have sent marker 1 without recording it as written, and the later value is smaller', first: 3, value: 0, engine: 3, kept: 3 },
  { name: 'the first batch may have sent marker 1 without recording it as written, and the later value is larger', first: 3, value: 5, engine: 5, kept: 5 },
  { name: 'the first batch stopped at accepted, and the later value is larger', first: 1, value: 5, engine: 5, kept: 5 },
]) {
  test(`an overlap resolves to the larger value, the one the engine keeps: ${name}`, async t => {
    const out = logs(t), { dir, vm, engine, at, clock, open } = await overlapped(t, { steps: first });
    append(dir, at(0), later(value), second);
    [...vm.disk.values()].find(s => s.metric.route === 'r00').value = stored;
    const marked = vm.find(COMPLETE)[0]?.value ?? 0;
    // 先压缩一次再读回：结果相同，不靠原来的先后顺序。
    appendFileSync(file(dir), JUNK);
    const compacted = await open(), before = await shape(compacted.journal);
    clock.advance(5_000);
    await compacted.journal.tick();
    assert.equal(compacted.journal.status().deadBytes, 0);
    await compacted.close();
    const { journal, inbox } = await open(), after = await shape(journal), logged = [...out];
    await engine.ready('clean');
    assert.equal(journal.status().replaying, null, out.at(-1));
    assert.equal(journal.status().pending, 0);
    assert.deepEqual(hits(vm, at(1)), { ...FIRST_VALUES, r00: kept });
    // 标记不从 1 退回 0，账本里发布的值与引擎里的一致。
    const [marker] = vm.find(COMPLETE);
    assert.ok(marker.value >= marked);
    assert.equal(only(journal).published, marker.value);
    assert.deepEqual([before.n, before.index, before.lines], [32, { ...FIRST_VALUES, r00: kept }, { ...FIRST_VALUES, r00: kept }]);
    assert.deepEqual(after, before);
    assert.equal(logged.length, 1, logged.join('\n'));
    assert.ok(logged[0].includes(`保留 ${kept}、丢掉 ${3 + value - kept}`), logged[0]);
    assert.equal((await inbox.report(body(at(1), FIRST), caller())).state, 'written');
  });
}

// 两个写者的清单不同：标记 1 只对发布它的那个写者的清单成立，留下的清单须是样本齐全的那份。each：重叠的各段依次追加；marker：最终的标记。
const some = (from, to) => FIRST.slice(from, to), pairs = list => list.map(({ labels, value }) => [labels.route, value]);
for (const { name, released, first, needs, steps, each, marker } of [
  { name: 'the first is incomplete (marker 0), the second is complete and sends marker 1', first: some(0, 20), needs: ['r31'], marker: 1,
    each: add => add(pairs(some(0, 25)), 4) },
  { name: 'the same with the samples of the first already released', released: true, first: some(0, 20), needs: ['r31'], marker: 1,
    each: add => add(pairs(some(0, 25)), 4) },
  { name: 'the first sent marker 1, the second is incomplete', first: some(0, 20), marker: 1,
    each: add => add(pairs(some(0, 25)), 1, { needs: ['r31'] }) },
  { name: 'the second, incomplete, comes in between the samples and the marker 1 of the first', first: some(0, 20), steps: 2, marker: 1,
    each: add => { add(pairs(some(0, 25)), 1, { needs: ['r31'] }); add([], 4, { again: true, from: 2 }); } },
  { name: 'the first fills its gap and sends marker 1 after an incomplete second', first: some(0, 20), needs: ['r31'], marker: 1,
    each: add => { add(pairs(some(0, 25)), 1, { needs: ['r30'] }); add([['r31', 0]], 4, { again: true }); } },
  { name: 'the second is cut off right after its manifest and nobody sent marker 1', first: some(0, 20), steps: 2, marker: 0,
    each: add => add([], 0, { needs: ['r31'] }) },
]) {
  test(`marker 1 is only kept next to a manifest whose samples are all in the engine: ${name}`, async t => {
    const out = logs(t), { dir, vm, engine, at, clock, open } = await overlapped(t, { first, needs, released, steps });
    each((...args) => append(dir, at(0), ...args));
    const metric = { __name__: COMPLETE, producer: 'producer-a', node: LOCAL.node };
    if (marker) vm.disk.set(`${seriesKey(metric)}@${at(1)}`, { metric, value: 1, ts: at(1) });
    appendFileSync(file(dir), JUNK);
    const compacted = await open(), before = await shape(compacted.journal);
    clock.advance(5_000);
    await compacted.journal.tick();
    assert.equal(compacted.journal.status().deadBytes, 0);
    await compacted.close();
    const { journal } = await open();
    assert.deepEqual(await shape(journal), before);
    await engine.ready('clean');
    assert.equal(journal.status().replaying, null, out.at(-1));
    assert.equal(only(journal).published, marker);
    assert.equal(Math.max(...vm.find(COMPLETE).map(s => s.value)), marker);
    if (!marker) return;
    const stored = new Set(vm.samples().map(s => `${seriesKey(s.metric)}@${s.ts}`));
    assert.deepEqual((await journal.manifestOf(only(journal))).filter(([key, ts]) => !stored.has(`${key}@${ts}`)), [], '标记 1 旁边的清单里有引擎没有的样本');
  });
}

test('a key repeated within one batch is resolved by the same rule', async t => {
  const out = logs(t), { dir, vm, engine, at, open } = await overlapped(t);
  append(dir, at(0), [['r00', 1], ['r00', 4], ['r00', 2], ['r01', 0]]);
  const { journal } = await open(), { n, index, lines } = await shape(journal);
  assert.deepEqual([n, index.r00, lines.r00], [32, 4, 4]);
  assert.deepEqual(out.map(text => /保留 .*$/.exec(text)?.[0]), ['保留 3、丢掉 1', '保留 4、丢掉 3', '保留 4、丢掉 2']);
  await engine.ready('clean');
  assert.equal(journal.status().replaying, null);
  assert.equal(hits(vm, at(1)).r00, 4);
});

test('status says ingest is closed until every window has been tried once, with the number left; a window that failed does not keep it closed', async t => {
  logs(t);
  const { vm, engine, at, clock, open } = await overlapped(t);
  const { journal } = await open();
  const observe = Object.assign(Object.create(Observe.prototype), { journal, engine, outage: { current: null }, budget: { status: () => ({ paused: false, error: null }), canIngest: () => true } });
  // 引擎还没就绪：照旧先说引擎的原因。
  assert.match(observe.report().ingest.reason, /引擎不在就绪状态/);
  vm.drop = line => line.metric.route === 'r05';
  vm.disk.clear();
  let release;
  vm.hold = new Promise(resolve => { release = resolve; });
  const replay = engine.ready('clean'), { ok, reason } = observe.report().ingest;
  assert.equal(ok, false);
  assert.match(reason, /正在把账本重放进引擎，还剩 1 个窗口/);
  assert.equal(observe.report().state, 'ready');
  vm.hold = null;
  release();
  await replay;
  assert.deepEqual(observe.report().ingest, { ok: true });
  assert.deepEqual([observe.report().journal.pending, observe.report().journal.failing.windows], [1, 1]);
  vm.drop = null;
  clock.advance(5_000);
  await journal.tick();
  assert.deepEqual([observe.report().journal.pending, observe.report().journal.failing], [0, null]);
});

test('a failed check names the window, the first key that differs and both values, and the same failure is logged once until its reason changes', async t => {
  const out = logs(t), { vm, engine, at, clock, open } = await overlapped(t);
  const { journal, inbox } = await open(), pass = async () => { clock.advance(5 * MINUTE); await journal.tick(); };
  const stored = [...vm.disk.values()].find(s => s.metric.route === 'r00');
  stored.value = 9;
  await engine.ready('clean');
  for (let i = 0; i < 3; i++) await pass();
  assert.equal(journal.status().failing.windows, 1);
  assert.equal(out.length, 1, out.join('\n'));
  for (const part of ['待重试', 'producer-a/n1', new Date(at(0)).toISOString(), new Date(at(1)).toISOString(), 'r00', String(at(1)), '写入 3', '读回 9']) assert.ok(out[0].includes(part), `${part} 不在：${out[0]}`);
  // 原因变了再记一次：这回是查不到。
  for (const [key, s] of vm.disk) if (s.metric.route === 'r00') vm.disk.delete(key);
  for (const [key, s] of vm.memory) if (s.metric.route === 'r00') vm.memory.delete(key);
  vm.drop = line => line.metric.route === 'r00';
  for (let i = 0; i < 3; i++) await pass();
  assert.equal(out.length, 2, out.join('\n'));
  assert.match(out[1], /写入 3、没有读回/);
  vm.drop = null;
  await pass();
  assert.equal(journal.status().pending, 0);
  // 补写同样：带窗口与键，只记一次；好了以后再坏，重新记。
  for (let round = 0; round < 2; round++) {
    out.length = 0;
    vm.drop = line => line.metric.route === 'r01';
    const start = at(1 + round);
    assert.equal((await inbox.report(body(start, FIRST), caller())).state, 'accepted');
    for (let i = 0; i < 3; i++) await pass();
    assert.equal(out.length, 1, out.join('\n'));
    for (const part of ['producer-a/n1', new Date(start).toISOString(), 'r01', '写入 0、没有读回']) assert.ok(out[0].includes(part), `${part} 不在：${out[0]}`);
    vm.drop = null;
    await pass();
    assert.equal(journal.status().pending, 0);
  }
});
