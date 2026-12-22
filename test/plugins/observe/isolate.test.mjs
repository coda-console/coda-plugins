// 0.8.2 的两件事：状态目录同一时刻只归一个进程；核对不过的窗口单独搁置，不挡别的窗口，也不被当成写好了的。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPLETE, RETAIN_MS } from '../../../plugins/observe/lib/journal.mjs';
import { Query } from '../../../plugins/observe/lib/query.mjs';
import { VmWriter } from '../../../plugins/observe/lib/vm.mjs';
import { activate, deactivate, Observe } from '../../../plugins/observe/main.mjs';
import { caller, fakeEngine, fakeVm, LOCAL, MINUTE, report, rig } from './fake-vm.mjs';
import { fakeClock, fakeCoda, fakeSpawn, stateDir, until } from './fakes.mjs';

const DAY = 24 * 60 * MINUTE;
const file = dir => join(dir, 'journal.jsonl');
const events = dir => readFileSync(file(dir), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const add = (dir, ...list) => appendFileSync(file(dir), list.map(e => JSON.stringify(e) + '\n').join(''));
const JUNK = 'x'.repeat(200_000) + '\n'; // 读不懂的一行，读回时算死字节，够多就会压缩
const quiet = t => t.mock.method(console, 'error', () => {});
const metricOf = (name, labels = {}) => ({ __name__: name, ...labels, producer: 'producer-a', node: LOCAL.node });
const requests = (vm, ts) => vm.find('requests_total').filter(s => s.ts === ts).map(s => s.value);
const markerAt = (vm, ts) => vm.find(COMPLETE).filter(s => s.ts === ts).map(s => s.value);

// 四个窗口 at(0)…at(3) 都已写入并落盘，然后停掉账本与引擎，留给用例弄坏再重开。值分别是 1…4。
async function stopped(t, { body = n => ({ value: n + 1 }) } = {}) {
  quiet(t);
  const dir = stateDir(t), clock = fakeClock(100 * DAY), vm = await fakeVm(t), engine = fakeEngine(vm);
  const T0 = clock.now() - 30 * MINUTE, at = n => T0 + n * MINUTE, options = { dir, clock, vm, engine };
  const first = await rig(t, options);
  await engine.ready('clean');
  for (let n = 0; n < 4; n++) await first.inbox.report(report(at(n), body(n, at)), caller());
  await first.close();
  vm.persist();
  engine.down();
  const open = async (extra = {}) => {
    const r = await rig(t, { ...options, ...extra });
    return { ...r, pass: async ms => { clock.advance(ms); await r.journal.tick(); } };
  };
  return { dir, clock, vm, engine, at, open };
}
const stored = (vm, name, ts) => [...vm.disk.values()].find(s => s.metric.__name__ === name && s.ts === ts);
const windowAt = (journal, start, producer = 'producer-a') => [...journal.windows.values()].find(w => w.start === start && w.producer === producer);

// 核对不过的几种来由。bad：坏窗口的起点；spoil 弄坏；heal 让故障消失，没有的是永远核对不过（一直报着待修复）。
const gauge = (observedAt, value) => ({ metric: 'queue_depth', value, observedAt });
const SHAPES = [
  { name: 'the engine lost a sample and refuses it for now', spoil: ({ vm, at }) => {
    for (const [key, s] of vm.disk) if (s.metric.__name__ === 'requests_total' && s.ts === at(1)) vm.disk.delete(key);
    vm.drop = line => line.timestamps[0] === at(1) && line.metric.__name__ === 'requests_total';
  }, heal: ({ vm }) => { vm.drop = null; } },
  { name: 'the engine holds a larger value from an earlier writer whose records are gone from the journal', spoil: ({ vm, at }) => { stored(vm, 'requests_total', at(1)).value = 9; },
    heal: ({ vm, at }) => { for (const store of [vm.disk, vm.memory]) for (const [key, s] of store) if (s.metric.__name__ === 'requests_total' && s.ts === at(1)) store.delete(key); } },
  { name: 'the engine holds marker 1 from an earlier writer, the journal says incomplete', body: (n, at) => ({ value: n + 1, manifest: n > 0 }), spoil: ({ vm, at }) => { stored(vm, COMPLETE, at(1)).value = 1; } },
  { name: 'the window is past the retention of the engine, which drops it silently', spoil: ({ vm, clock, at }) => {
    clock.advance(31 * DAY);
    const kept = ts => ts >= clock.now() - 30 * DAY;
    // 31 天前的只剩 at(0) 那个还要重放：别的窗口放回引擎里，当作没过期。
    for (const [key, s] of vm.disk) if (s.ts === at(1)) vm.disk.delete(key);
    vm.drop = line => line.timestamps[0] === at(1) && !kept(line.timestamps[0]);
  } },
  { name: 'two samples of one series far apart in magnitude lose precision in the engine',
    body: (n, at) => n ? { value: n + 1 } : { samples: [{ metric: 'requests_total', labels: { route: 'list' }, value: 1 }, gauge(at(0) + 30_000, 1e15), gauge(at(1), 0.123456789)] },
    spoil: ({ vm, at }) => {
      stored(vm, 'queue_depth', at(1)).value = 0.125;
      vm.round = line => line.values[0] === 0.123456789 ? 0.125 : line.values[0];
    } },
  { name: 'an overlapping writer closed a window with another start and the same end, with another value', bad: at => at(0) + 30_000, spoil: ({ dir, at }) => {
    const who = { producer: 'producer-a', node: LOCAL.node, start: at(0) + 30_000 };
    add(dir, { t: 'window', ...who, end: at(1), version: 1, rejected: false, released: false },
      { t: 'lines', ...who, lines: [{ metric: metricOf('requests_total', { route: 'list' }), values: [0.5], timestamps: [at(1)] }] }, { t: 'state', ...who, state: 'accepted', published: null, intent: null });
  } },
];
for (const { name, body, bad = at => at(0), spoil, heal } of SHAPES) {
  test(`one window that fails its check does not hold up the others: ${name}`, async t => {
    const s = await stopped(t, body && { body }), { dir, vm, engine, at, open } = s;
    spoil(s);
    let { journal, inbox, pass, close } = await open();
    const start = bad(at), windows = journal.status().windows, lines = windowAt(journal, start).lines.size;
    await engine.ready('clean');
    // 首轮每个都试过，就恢复入库；坏的留着，写明个数与原因。
    const status = journal.status();
    assert.deepEqual([status.replaying, status.pending, status.failing?.windows], [null, 1, 1]);
    assert.match(status.failing.reason, new RegExp(`producer-a/n1 ${new Date(start).toISOString()}.*读回核对不符`));
    const now = s.clock.now() - 5 * MINUTE;
    assert.equal((await inbox.report(report(now, { value: 7 }), caller())).state, 'written');
    // 好窗口过了保留期照常释放，坏的样本不放。
    await pass(RETAIN_MS);
    await pass(5_000);
    assert.deepEqual([journal.status().pending, journal.status().retained], [1, 1]);
    assert.equal(windowAt(journal, start).lines.size, lines);
    // 压缩、重启读回之后仍待核对，样本一条不少；过了补报期限也不丢。
    for (let i = 0; i < 2; i++) {
      await close();
      engine.down();
      appendFileSync(file(dir), JUNK);
      ({ journal, inbox, pass, close } = await open());
      await engine.ready('clean');
      await pass(5_000);
      assert.equal(journal.status().deadBytes, 0);
      assert.deepEqual([journal.status().replaying, journal.status().pending, windowAt(journal, start).lines.size], [null, 1, lines]);
      s.clock.advance(2 * DAY);
    }
    assert.ok(windows >= 4);
    if (!heal) return;
    heal(s);
    await pass(5 * MINUTE);
    assert.deepEqual([journal.status().pending, journal.status().failing], [0, null]);
    assert.deepEqual([requests(vm, at(1)), markerAt(vm, at(1))], [[1], [1]]);
    // 保留期从这次核对成功起算。
    const w = windowAt(journal, start);
    await pass(RETAIN_MS - 1_000);
    assert.ok(w.lines);
    await pass(1_000);
    assert.equal(w.lines, null);
  });
}

// 较长的窗口已按 1 发布，重叠的另一个写者又给同一起点追加了较短的终点、且有拒收。这种账本不专门合并：读得回，不挡别的窗口，已发布的 1 不丢。
// 样本已释放的没有可重写的，标记照旧核对得过；还留着样本的，样本落在较短的终点之后，一直待核对。
for (const released of [true, false]) {
  test(`one start with two ends in the journal, the longer one published as 1 (samples ${released ? 'released' : 'retained'}): other windows are taken and the 1 stays, through compaction and reopening`, async t => {
    const s = await stopped(t), { dir, vm, clock, engine, at, open } = s;
    let r = await open();
    if (released) {
      await engine.ready('clean');
      await r.pass(RETAIN_MS);
      assert.equal(r.journal.status().retained, 0);
      vm.persist();
      engine.down();
    }
    await r.close();
    const who = { producer: 'producer-a', node: LOCAL.node, start: at(0) };
    add(dir, { t: 'window', ...who, end: at(0) + 30_000, version: 1, rejected: true, released: false }, { t: 'state', ...who, state: 'accepted', published: null, intent: null });
    for (let i = 0; i < 3; i++) {
      r = await open();
      await engine.ready('clean');
      await r.pass(5 * MINUTE);
      assert.deepEqual([r.journal.status().replaying, r.journal.status().pending], [null, released ? 0 : 1]);
      assert.equal((await r.inbox.report(report(clock.now() - 5 * MINUTE, { value: 7 }), caller())).state, 'written');
      assert.deepEqual([windowAt(r.journal, at(0)).published, markerAt(vm, at(1))], [1, [1]]);
      const query = new Query({ access: () => engine.access(), unverified: () => r.journal.unverified(), clock });
      const { series } = await query.range({ preset: 'count', metric: 'requests_total', by: [], from: at(1), to: at(4), stepMs: MINUTE });
      assert.equal(series[0].points[0].v, 1, '原来完整的窗口照样查得到');
      await r.close();
      vm.persist();
      engine.down();
      appendFileSync(file(dir), JUNK);
    }
  });
}

test('a window waiting for its check is left out of complete-window queries, and its receipt is never written', async t => {
  const { vm, clock, engine, at, open } = await stopped(t);
  stored(vm, 'requests_total', at(1)).value = 9;
  const { journal, inbox } = await open();
  await engine.ready('clean');
  assert.deepEqual(markerAt(vm, at(1)), [1], '引擎里还留着以前的标记 1');
  const query = new Query({ access: () => engine.access(), unverified: () => journal.unverified(), clock });
  const input = { preset: 'count', metric: 'requests_total', by: [], from: at(1), to: at(4), stepMs: MINUTE };
  const points = async () => (await query.range(input)).series[0].points.map(p => [p.t, p.state === 'value' ? p.v : p.reason]);
  const grid = (await query.range(input)).series[0].points.map(p => p.t);
  const broken = await query.range(input);
  assert.equal(broken.excludedWindows, 1);
  assert.ok(!broken.series[0].points.some(p => p.v === 9));
  assert.equal(broken.series[0].points.find(p => p.t === grid[0]).reason, 'incomplete');
  assert.equal((await query.topGrowth({ windowMinutes: 60 })).windows.current.excluded, 1);
  // 账本里记的是 written，也有已发布的标记；没核对过就只回 accepted。空报文（没有样本）也一样。
  assert.equal(windowAt(journal, at(0)).state, 'written');
  assert.equal((await inbox.report(report(at(0), { value: 1 }), caller())).state, 'accepted');
  assert.equal((await inbox.report({ ...report(at(0), { samples: [], manifest: false }) }, caller())).state, 'accepted');
  for (const store of [vm.disk, vm.memory]) for (const [key, s] of store) if (s.value === 9) store.delete(key);
  assert.equal((await inbox.report(report(at(0), { value: 1 }), caller())).state, 'written');
  assert.deepEqual((await points())[0], [grid[0], 1]);
});

test('a window without samples whose marker cannot be written keeps its retry through compaction and reopening', async t => {
  const { dir, vm, engine, at, open } = await stopped(t);
  let r = await open();
  await engine.ready('clean');
  await r.pass(RETAIN_MS);
  assert.equal(r.journal.status().retained, 0);
  // 已释放的窗口又收到拒收：标记要重发，写不进。
  vm.drop = line => line.metric.__name__ === COMPLETE;
  assert.equal((await r.inbox.report({ ...report(at(6), { samples: [] }), manifest: [] }, caller())).state, 'accepted');
  assert.equal(r.journal.status().pending, 1);
  await r.close();
  appendFileSync(file(dir), JUNK);
  r = await open();
  await r.pass(5_000);
  await r.close();
  r = await open();
  await engine.ready('clean');
  assert.deepEqual([r.journal.status().pending, r.journal.status().replaying], [1, null]);
  vm.drop = null;
  await r.pass(5 * MINUTE);
  assert.equal(r.journal.status().pending, 0);
  assert.deepEqual(markerAt(vm, at(7)), [0]);
});

test('catch-up tries each window at most once a round, backs off up to five minutes, stops a round after ten failures, and still reaches every window', async t => {
  quiet(t);
  const dir = stateDir(t), clock = fakeClock(100 * DAY), at = n => clock0 + n * MINUTE, clock0 = clock.now() - 60 * MINUTE, tries = [];
  const real = new VmWriter({ timeoutMs: 2_000 });
  const writer = { write(lines, w, access) { if (lines[0]?.metric.__name__ !== COMPLETE) tries.push(w.start); return real.write(lines, w, access); } };
  const { vm, engine, inbox, journal } = await rig(t, { dir, clock, writer });
  await engine.ready('clean');
  for (let n = 0; n < 25; n++) await inbox.report(report(at(n), { value: 1 }), caller());
  engine.down();
  vm.drop = line => line.metric.__name__ === 'requests_total' && line.timestamps[0] <= at(25);
  tries.length = 0;
  await engine.ready('abnormal');
  assert.equal(tries.length, 25, '首轮每个试一次，恢复入库后不马上再试');
  const rounds = new Map(tries.map(start => [start, [clock.now()]]));
  for (let i = 0; i < 360; i++) {
    tries.length = 0;
    clock.advance(5_000);
    await journal.tick();
    assert.ok(tries.length <= 10 && new Set(tries).size === tries.length);
    for (const start of tries) rounds.get(start).push(clock.now());
  }
  // 半小时里每个窗口都一直有得试，间隔越来越长、不超过五分钟加一轮排队。
  for (const times of rounds.values()) {
    const gaps = times.slice(1).map((at, i) => at - times[i]);
    assert.ok(times.length >= 9 && times.length <= 14, `${times.length} 次`);
    assert.ok(gaps[0] >= 5_000 && Math.max(...gaps) <= 5 * MINUTE + 20_000, gaps.join());
  }
  // 坏窗口在的时候，新窗口照写。
  assert.equal((await inbox.report(report(at(40), { value: 2 }), caller())).state, 'written');
  vm.drop = null;
  for (let i = 0; i < 70 && journal.status().pending; i++) { clock.advance(5_000); await journal.tick(); }
  assert.equal(journal.status().pending, 0);
});

test('halting a journal waits for the replay in progress; nothing is written or journaled afterwards', async t => {
  const { dir, vm, engine, open } = await stopped(t);
  const { journal } = await open();
  let release, done = false;
  vm.hold = new Promise(resolve => { release = resolve; });
  const replay = engine.ready('clean');
  await until(() => vm.requests.at(-1) === `${engine.generation} /api/v1/import`);
  const stopping = journal.stop().then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  vm.hold = null;
  release();
  await stopping;
  const bytes = readFileSync(file(dir), 'utf8'), sent = vm.requests.length;
  await replay;
  await journal.tick();
  assert.deepEqual([vm.requests.length, readFileSync(file(dir), 'utf8') === bytes], [sent, true]);
});

// 一套带假引擎的 observe；磁盘剩余按充足算。
function observeOn(dir, clock) {
  const fake = fakeSpawn(), binary = join(dir, 'engine-placeholder');
  if (!existsSync(binary)) writeFileSync(binary, '', { mode: 0o755 });
  const coda = fakeCoda(dir, fake), observe = new Observe(coda, { binary, clock });
  observe.budget.free = async () => 2 ** 40;
  return { fake, observe, report: body => coda.handlers.get('observe/inbox@1 report')(body, { caller: caller() }), status: () => coda.handlers.get('observe/query@1 status')({}, {}) };
}
const isReady = observe => () => observe.engine.status().state === 'ready' && observe.journal.status().replaying === null;

test('the next observe waits for the previous one to let go of the state directory, says so, and then has every record of it', async t => {
  quiet(t);
  const dir = stateDir(t), clock = fakeClock(100 * DAY), T0 = clock.now() - 30 * MINUTE, a = observeOn(dir, clock), b = observeOn(dir, clock);
  t.after(async () => { await b.observe.stop(); await a.observe.stop(); });
  await a.observe.start();
  await until(isReady(a.observe), clock, 250);
  assert.equal((await a.report(report(T0, { value: 1 }))).state, 'accepted');
  // 后者的激活不被拖住；没拿到之前不打开账本、不起引擎、拒收上报并写明原因。
  await b.observe.start();
  assert.deepEqual([(await b.status()).state, (await b.status()).ingest.ok, b.fake.children.length], ['starting', false, 0]);
  assert.match((await b.status()).reason, /等上一个 observe 进程停手/);
  await assert.rejects(b.report(report(T0 + MINUTE)), error => error.code === 'service_unavailable' && error.retryAfterMs > 0 && /等上一个 observe 进程停手/.test(error.message));
  // 前者还在收，直到它停完：引擎不退出，锁就不放。
  assert.equal((await a.report(report(T0 + MINUTE, { value: 2 }))).state, 'accepted');
  const [child] = a.fake.children;
  child.ignoreKill = true;
  const last = a.report(report(T0 + 2 * MINUTE, { value: 3 })), stopping = a.observe.stop();
  await last.catch(() => {});
  await until(() => child.kills.length > 0);
  clock.advance(40_000);
  await until(() => /不强抢/.test(b.observe.status().reason), clock, 250);
  assert.equal(b.fake.children.length, 0);
  child.exit(0);
  await stopping;
  const taken = events(join(dir, 'journal')).filter(e => e.t === 'window').map(e => e.start);
  assert.ok(taken.includes(T0) && taken.includes(T0 + MINUTE));
  await until(isReady(b.observe), clock, 250);
  assert.deepEqual([...b.observe.journal.windows.values()].map(w => w.start), taken);
  assert.equal(b.observe.report().ingest.ok, true);
});

test('an observe that is stopped while it waits touches nothing of the holder', async t => {
  quiet(t);
  const dir = stateDir(t), clock = fakeClock(100 * DAY), a = observeOn(dir, clock), b = observeOn(dir, clock);
  t.after(() => a.observe.stop());
  await a.observe.start();
  await until(isReady(a.observe), clock, 250);
  await b.observe.start();
  await b.observe.stop();
  assert.ok(existsSync(join(dir, 'auth')));
  clock.advance(1_000);
  assert.deepEqual([b.fake.children.length, b.observe.lock.held, a.observe.lock.held], [0, false, true]);
});

test('the state directory is free again as soon as its holder is killed with SIGKILL', async t => {
  quiet(t);
  const dir = stateDir(t), clock = fakeClock(100 * DAY), { observe, fake } = observeOn(dir, clock);
  const holder = spawn(process.execPath, [fileURLToPath(new URL('hold-state.mjs', import.meta.url)), dir, join(dir, 'engine-placeholder')], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => holder.kill('SIGKILL'));
  assert.match(String((await once(holder.stdout, 'data'))[0]), /held/);
  t.after(() => observe.stop());
  await observe.start();
  clock.advance(5_000);
  assert.equal(observe.status().state, 'starting');
  assert.match(observe.status().reason, /等上一个 observe 进程停手/);
  assert.equal(fake.children.length, 0);
  const exited = once(holder, 'exit');
  holder.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  await until(isReady(observe), clock, 250);
  assert.equal(observe.lock.held, true);
});

test('an observe that waited in the background and then fails to open the journal says why, lets go of the state directory, and the next one opens it once it is repaired', async t => {
  quiet(t);
  const dir = stateDir(t), clock = fakeClock(100 * DAY), a = observeOn(dir, clock), b = observeOn(dir, clock), c = observeOn(dir, clock);
  t.after(async () => { for (const { observe } of [c, b, a]) await observe.stop(); });
  await a.observe.start();
  await until(isReady(a.observe), clock, 250);
  await b.observe.start();
  assert.equal(b.observe.status().state, 'starting');
  await a.observe.stop();
  rmSync(join(dir, 'journal'), { recursive: true });
  writeFileSync(join(dir, 'journal'), '');
  await until(() => b.observe.status().state === 'failed', clock, 250);
  await b.observe.opening.catch(() => {});
  assert.match((await b.status()).reason, /打开状态目录失败：EEXIST/);
  await assert.rejects(b.report(report(clock.now() - 5 * MINUTE)), error => error.code === 'service_unavailable' && /EEXIST/.test(error.message));
  assert.deepEqual([b.observe.lock.held, b.fake.children.length], [false, 0]);
  rmSync(join(dir, 'journal'));
  await c.observe.start();
  await until(isReady(c.observe), clock, 250);
  // 失败的那个随后停用，不动接手者的凭据目录。
  await b.observe.stop();
  assert.ok(existsSync(join(dir, 'auth')));
  assert.deepEqual([c.observe.lock.held, c.observe.status().state], [true, 'ready']);
});

test('an activation that fails to open the journal gives the state directory back', async t => {
  quiet(t);
  const dir = stateDir(t), fake = fakeSpawn();
  t.after(() => deactivate());
  writeFileSync(join(dir, 'journal'), '');
  await assert.rejects(activate(fakeCoda(dir, fake)), { code: 'EEXIST' });
  const { StateLock } = await import('../../../plugins/observe/lib/lock.mjs');
  const lock = new StateLock({ dir });
  assert.equal(lock.tryAcquire(), true);
  lock.release();
});
