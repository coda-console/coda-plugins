// 两个写者重叠（新旧宿主交接时）留下的账本：一个窗口到过 written（样本与标记都核对过）之后，不知道它的另一个写者又把同一窗口追加了一遍，
// 带自己的窗口元数据、清单、样本与 accepted 进度，其中有同键异值。引擎同一毫秒留最大值，读回必须以先核对过的为准，否则重放永远对不上。
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { COMPLETE, RETAIN_MS, seriesKey } from '../../../plugins/observe/lib/journal.mjs';
import { Observe } from '../../../plugins/observe/main.mjs';
import { caller, fakeEngine, fakeVm, LOCAL, MINUTE, report, rig } from './fake-vm.mjs';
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

// 一套账本目录，窗口 at(0) 已写入并核对过；append 照另一个写者的样子把 { route: 值 } 追加进同一窗口（清单可另给）。
async function overlapped(t, { first = FIRST, released = false } = {}) {
  const dir = stateDir(t), clock = fakeClock(), vm = await fakeVm(t), engine = fakeEngine(vm);
  const T0 = clock.now() - 10 * MINUTE, at = n => T0 + n * MINUTE, options = { dir, clock, vm, engine };
  let r = await rig(t, options);
  await engine.ready('clean');
  assert.equal((await r.inbox.report(body(at(0), first), caller())).state, 'written');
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
  return { dir, clock, vm, engine, at, options, open: () => rig(t, options) };
}
function append(dir, start, values, { state = { state: 'accepted', published: null, intent: null } } = {}) {
  const who = { producer: 'producer-a', node: LOCAL.node, start }, end = start + MINUTE;
  const known = new Map(events(dir).filter(e => e.t === 'series').map(e => [e.key, e.id]));
  const lines = Object.entries(values).map(([route, value]) => ({ metric: metricOf(route), values: [value], timestamps: [end] }));
  const fresh = lines.map(l => seriesKey(l.metric)).filter(key => !known.has(key)).map((key, i) => ({ t: 'series', id: known.size + i, key }));
  for (const { id, key } of fresh) known.set(key, id);
  const out = [...fresh, { t: 'window', ...who, end, version: 1, rejected: false, released: false },
    { t: 'manifest', ...who, manifest: lines.map(l => [known.get(seriesKey(l.metric)), 0, l.values[0]]) },
    { t: 'lines', ...who, lines }, { t: 'state', ...who, ...state }];
  appendFileSync(file(dir), out.map(e => JSON.stringify(e) + '\n').join(''));
}
// 后批：31 条，少 r31，r00 的值成了 0。
const LATER = Object.fromEntries(ROUTES.slice(0, 31).map(route => [route, 0]));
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

test('a verified window appended again by an overlapping writer keeps the verified values: the replay after a restart passes by itself and new windows are taken', async t => {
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
  // 忽略的那个值记一条日志：窗口、序列、时间戳与两个值。
  assert.equal(out.length, 1, out.join('\n'));
  for (const part of ['producer-a/n1', new Date(at(0)).toISOString(), new Date(at(1)).toISOString(), 'hits_total', 'r00', String(at(1)), '3', '0']) assert.ok(out[0].includes(part), `${part} 不在：${out[0]}`);
  // 先收的那份原样重报仍是重放，后来那份仍是冲突。
  assert.equal((await inbox.report(body(at(0), FIRST), caller())).replay, true);
  const again = await inbox.report(body(at(0), Object.entries(LATER).map(([route, value]) => hit(route, value))), caller());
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
  append(dir, at(0), FIRST_VALUES);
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
  append(dir, at(0), { r00: 0, r01: 0, r31: 7 });
  const { journal } = await open();
  await engine.ready('clean');
  assert.equal(journal.status().replaying, null);
  assert.deepEqual(hits(vm, at(1)), { ...FIRST_VALUES, r31: 7 });
  assert.equal(only(journal).n, 32);
  assert.equal(out.length, 1);
});

test('a window that was never verified keeps the existing rule (the later value), in the index as well as in what is written', async t => {
  const out = logs(t), dir = stateDir(t), clock = fakeClock(), vm = await fakeVm(t), engine = fakeEngine(vm);
  const start = clock.now() - 10 * MINUTE, seed = await rig(t, { dir, clock, vm, engine });
  await seed.close();
  append(dir, start, FIRST_VALUES);
  append(dir, start, LATER);
  const { journal } = await rig(t, { dir, clock, vm, engine }), { n, index, lines } = await shape(journal);
  assert.equal(n, 32);
  assert.deepEqual(index, { ...FIRST_VALUES, r00: 0 });
  assert.deepEqual(lines, index);
  await engine.ready('clean');
  assert.equal(journal.status().replaying, null);
  assert.deepEqual(hits(vm, start + MINUTE), index);
  assert.deepEqual(out, []);
});

test('status says ingest is closed while the replay is not finished, with the number of windows left', async t => {
  logs(t);
  const { vm, engine, at, clock, open } = await overlapped(t);
  const { journal } = await open();
  const observe = Object.assign(Object.create(Observe.prototype), { journal, engine, budget: { status: () => ({ paused: false, error: null }), canIngest: () => true } });
  // 引擎还没就绪：照旧先说引擎的原因。
  assert.match(observe.report().ingest.reason, /引擎不在就绪状态/);
  vm.drop = line => line.metric.route === 'r05';
  vm.disk.clear();
  await engine.ready('clean');
  const { ok, reason } = observe.report().ingest;
  assert.equal(ok, false);
  assert.match(reason, /正在把账本重放进引擎，还剩 1 个窗口/);
  assert.equal(observe.report().state, 'ready');
  vm.drop = null;
  clock.advance(5_000);
  await journal.tick();
  assert.deepEqual(observe.report().ingest, { ok: true });
});

test('a failed check names the window, the first key that differs and both values, and the same failure is logged once until its reason changes', async t => {
  const out = logs(t), { vm, engine, at, clock, open } = await overlapped(t);
  const { journal, inbox } = await open(), pass = async () => { clock.advance(5_000); await journal.tick(); };
  const stored = [...vm.disk.values()].find(s => s.metric.route === 'r00');
  stored.value = 9;
  await engine.ready('clean');
  for (let i = 0; i < 3; i++) await pass();
  assert.equal(journal.status().replaying.left, 1);
  assert.equal(out.length, 1, out.join('\n'));
  for (const part of ['重放', 'producer-a/n1', new Date(at(0)).toISOString(), new Date(at(1)).toISOString(), 'r00', String(at(1)), '写入 3', '读回 9']) assert.ok(out[0].includes(part), `${part} 不在：${out[0]}`);
  // 原因变了再记一次：这回是查不到。
  for (const [key, s] of vm.disk) if (s.metric.route === 'r00') vm.disk.delete(key);
  for (const [key, s] of vm.memory) if (s.metric.route === 'r00') vm.memory.delete(key);
  vm.drop = line => line.metric.route === 'r00';
  for (let i = 0; i < 3; i++) await pass();
  assert.equal(out.length, 2, out.join('\n'));
  assert.match(out[1], /写入 3、没有读回/);
  vm.drop = null;
  await pass();
  assert.equal(journal.status().replaying, null);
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
