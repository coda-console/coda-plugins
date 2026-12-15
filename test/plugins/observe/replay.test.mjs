import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { open as fsOpen } from 'node:fs/promises';
import { join } from 'node:path';
import { COMPLETE, RETAIN_MS, seriesKey } from '../../../plugins/observe/lib/journal.mjs';
import { VmWriter } from '../../../plugins/observe/lib/vm.mjs';
import { caller, catalog, fakeEngine, fakeVm, faultyOpen, LOCAL, manifestOf, MINUTE, report, rig } from './fake-vm.mjs';
import { fakeClock, stateDir } from './fakes.mjs';

const code = expected => error => { assert.equal(error.code, expected, error.message); return true; };
const file = dir => join(dir, 'journal.jsonl');
const states = dir => readFileSync(file(dir), 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(e => e.t === 'state');

// 假时钟上的一套：窗口取在「现在」之前十分钟起。
async function setup(t, options = {}) {
  const clock = fakeClock(), dir = options.dir ?? stateDir(t);
  const r = await rig(t, { dir, clock, ...options });
  const T0 = clock.now() - 10 * MINUTE;
  return { ...r, dir, at: n => T0 + n * MINUTE, pass: async ms => { clock.advance(ms); await r.journal.tick(); } };
}
const values = vm => vm.find('requests_total').map(s => s.value).sort((a, b) => a - b);

test('retention counts only healthy engine time: nothing is evicted while the engine is down, even past the retention', async t => {
  const { vm, engine, inbox, journal, at, pass } = await setup(t);
  await engine.ready('clean');
  await inbox.report(report(at(0), { value: 1 }), caller());
  await pass(30_000);
  assert.equal(journal.status().healthyMs, 30_000);
  engine.down();
  for (let i = 0; i < 12; i++) await pass(60_000);
  assert.equal(journal.status().healthyMs, 30_000);
  assert.equal(journal.status().retained, 1);
  // 停机十多分钟（远超保留期）之后起来：账本里的窗口全部重放回去。
  assert.deepEqual(values(vm), []);
  await engine.ready('abnormal');
  assert.deepEqual(values(vm), [1]);
  assert.equal(journal.health.replayed, 1);
  // 保留期从重放成功起算：再过 RETAIN_MS 的健康时长才释放样本，样本键的值仍在，重报照样判重放或冲突。
  await pass(RETAIN_MS - 5_000);
  assert.equal(journal.status().retained, 1);
  await pass(5_000);
  assert.equal(journal.status().retained, 0);
  assert.equal(journal.status().windows, 1);
  const again = await inbox.report(report(at(0), { value: 1 }), caller());
  assert.deepEqual([again.replay, again.state], [true, 'written']);
  assert.deepEqual((await inbox.report(report(at(0), { value: 2 }), caller())).rejected.map(r => r.reason), ['manifest_conflict', 'conflict']);
});

for (const previousExit of ['abnormal', 'unknown']) {
  test(`after a ${previousExit} exit every retained window is replayed, and new windows wait until it is done`, async t => {
    const dir = stateDir(t);
    const first = await setup(t, { dir });
    await first.engine.ready('clean');
    await first.inbox.report(report(first.at(0), { value: 1 }), caller());
    await first.inbox.report(report(first.at(1), { value: 2 }), caller());
    // unknown 来自上一代模块没留下停止记录：换一个账本从同一目录读回再重放。
    const { vm, engine, inbox, journal, at } = previousExit === 'unknown'
      ? (await first.close(), await setup(t, { dir, vm: first.vm, engine: first.engine })) : first;
    engine.down();
    let release;
    vm.hold = new Promise(resolve => { release = resolve; });
    const replay = engine.ready(previousExit);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(journal.status().replaying);
    // 上报与重放排在同一个执行器里：等正在写的那个窗口做完才轮到它们，这时仍在重放。
    const fresh = inbox.report(report(at(2), { value: 3 }), caller());
    const duplicate = inbox.report(report(at(0), { value: 1 }), caller());
    vm.hold = null;
    release();
    await assert.rejects(fresh, error => error.code === 'service_unavailable' && /重放/.test(error.message));
    assert.deepEqual(journal.health.rejected, { replaying: 1 });
    assert.equal((await duplicate).replay, true);
    await replay;
    assert.equal(journal.status().replaying, null);
    assert.deepEqual(values(vm), [1, 2]);
    assert.equal(journal.health.replayed, 2);
    assert.equal((await inbox.report(report(at(2), { value: 3 }), caller())).state, 'written');
  });
}

for (const stuck of ['replay fails', 'budget pauses']) {
  test(`every activation replays first: written, killed, ${stuck}, stopped normally, and the next generation writes it again`, async t => {
    const dir = stateDir(t);
    const first = await setup(t, { dir });
    await first.engine.ready('clean');
    assert.equal((await first.inbox.report(report(first.at(0), { value: 1 }), caller())).state, 'written');
    first.engine.down();
    if (stuck === 'replay fails') first.vm.fail = 500; else first.budget.ok = false;
    await first.engine.ready('abnormal');
    assert.deepEqual(first.journal.status().replaying, { left: 1, failed: stuck === 'replay fails' ? 1 : 0 });
    await first.close();
    first.vm.fail = null;
    // 下一代：引擎报的是正常退出，照样先重放，重放完才收新窗口。
    const next = await setup(t, { dir, vm: first.vm, engine: first.engine });
    assert.ok(next.journal.status().replaying);
    await assert.rejects(next.inbox.report(report(next.at(2), { value: 5 }), caller()), code('service_unavailable'));
    await next.engine.ready('clean');
    assert.deepEqual(values(next.vm), [1]);
    assert.equal(next.journal.health.replayed, 1);
    assert.equal((await next.inbox.report(report(next.at(2), { value: 5 }), caller())).state, 'written');
  });
}

test('an empty window whose marker failed to write stays marking in the journal, and is marked after reopening', async t => {
  const dir = stateDir(t);
  const first = await setup(t, { dir });
  await first.engine.ready('clean');
  first.vm.fail = 500;
  const receipt = await first.inbox.report({ ...report(first.at(0), { samples: [] }), manifest: [] }, caller());
  assert.deepEqual([receipt.state, receipt.complete], ['accepted', false]);
  // 发标记前先记下「准备发布 0」，写失败后它留在账本里。
  assert.deepEqual(states(dir).map(e => [e.state, e.published, e.intent]), [['marking', null, null], ['marking', null, 0]]);
  await first.close();
  first.vm.fail = null;
  const next = await setup(t, { dir, vm: first.vm, engine: first.engine });
  assert.equal(next.journal.status().pending, 1);
  await next.engine.ready('clean');
  assert.deepEqual(first.vm.find(COMPLETE).map(s => [s.value, s.ts]), [[0, first.at(1)]]);
  assert.equal(next.journal.status().pending, 0);
  assert.deepEqual(states(dir).at(-1).state, 'written');
});

// 新窗口的追加卡在中途时，引擎被杀又起来（重启通知落在追加途中）；drop 时新窗口的样本在新引擎上被丢、核对不过。
async function restartMidAppend(t, drop) {
  const faults = [];
  const r = await setup(t, { open: faultyOpen(faults) });
  const { vm, engine, inbox, at } = r;
  await engine.ready('clean');
  await inbox.report(report(at(0), { value: 1 }), caller());
  let release;
  faults.push({ file: 'journal.jsonl', kind: 'hold', until: new Promise(resolve => { release = resolve; }) });
  const pending = inbox.report(report(at(1), { value: 2 }), caller());
  while (faults.length) await new Promise(resolve => setTimeout(resolve, 1));
  engine.down();
  if (drop) vm.drop = line => line.timestamps[0] === at(2) && line.metric.__name__ === 'requests_total';
  const restart = engine.ready('abnormal');
  release();
  await pending;
  await restart;
  return r;
}

test('a window still being appended when the restart notice arrives is in that replay: while it fails on the new engine, new windows are still refused', async t => {
  const { vm, inbox, journal, at, pass } = await restartMidAppend(t, true);
  // 本轮名单等在途的追加落定后才取，含这个新窗口；它核对不过，重放没收尾，写入资格不重开。
  assert.deepEqual(journal.status().replaying, { left: 1, failed: 1 });
  assert.equal(journal.status().pending, 1);
  assert.deepEqual(values(vm), [1]);
  assert.deepEqual(vm.find(COMPLETE).map(s => s.ts), [at(1)]);
  await assert.rejects(inbox.report(report(at(3), { value: 4 }), caller()), error => error.code === 'service_unavailable' && error.reason === 'replaying');
  vm.drop = null;
  await pass(5_000);
  assert.equal(journal.status().replaying, null);
  assert.equal(journal.status().pending, 0);
  assert.deepEqual(values(vm), [1, 2]);
  assert.deepEqual(vm.find(COMPLETE).map(s => [s.ts, s.value]).sort(), [[at(1), 1], [at(2), 1]]);
  assert.equal((await inbox.report(report(at(3), { value: 4 }), caller())).state, 'written');
});

test('a restart notice that arrives in the middle of an append replays the window being appended and writes it', async t => {
  const { vm, journal, at } = await restartMidAppend(t, false);
  assert.equal(journal.status().replaying, null);
  assert.equal(journal.status().pending, 0);
  assert.equal(journal.health.replayed, 2);
  assert.deepEqual(values(vm), [1, 2]);
  assert.deepEqual(vm.find(COMPLETE).map(s => [s.ts, s.value]).sort(), [[at(1), 1], [at(2), 1]]);
});

test('once marker 1 may have gone out, a later conflict cannot turn the published value back to 0', async t => {
  const faults = [];
  const { dir, vm, engine, inbox, at } = await setup(t, { open: faultyOpen(faults) });
  await engine.ready('clean');
  // 追加依次是：收下、样本已核对、准备发布 1、已写。让最后这次失败：标记 1 已经发进引擎，账本里只记着意图。
  faults.push({ file: 'journal.jsonl', kind: 'fail', skip: 3 });
  const first = await inbox.report(report(at(0), { value: 5 }), caller());
  assert.deepEqual([first.state, first.complete], ['accepted', true]);
  assert.deepEqual(states(dir).map(e => [e.state, e.intent]).at(-1), ['verified', 1]);
  assert.deepEqual(vm.find(COMPLETE).map(s => s.value), [1]);
  const conflict = await inbox.report(report(at(0), { value: 9 }), caller());
  assert.deepEqual(conflict.rejected.map(r => r.reason), ['manifest_conflict', 'conflict']);
  assert.deepEqual([conflict.state, conflict.complete], ['written', true]);
  assert.deepEqual(states(dir).map(e => [e.state, e.published, e.intent]).at(-1), ['written', 1, null]);
  assert.deepEqual(vm.find(COMPLETE).map(s => s.value), [1]);
  assert.deepEqual(values(vm), [5]);
});

test('samples verified by an earlier engine generation are verified again before a catch-up write sends the marker', async t => {
  const faults = [];
  const { vm, engine, inbox, journal, at } = await setup(t, { open: faultyOpen(faults) });
  await engine.ready('clean');
  // 窗口 A：样本写进去了，标记被丢，停在 verified（第 1 代核对的）。
  vm.drop = line => line.metric.__name__ === COMPLETE;
  assert.equal((await inbox.report(report(at(0)), caller())).state, 'accepted');
  vm.drop = null;
  // 执行器被另一个窗口的追加占住时排进一次补写；随后引擎强杀重启（第 2 代），重放排在补写之后。
  let release;
  faults.push({ file: 'journal.jsonl', kind: 'hold', until: new Promise(resolve => { release = resolve; }) });
  const other = inbox.report(report(at(2), { samples: [{ metric: 'queue_depth', value: 1, observedAt: at(3) }] }), caller());
  while (faults.length) await new Promise(resolve => setTimeout(resolve, 1));
  const drain = journal.tick();
  engine.down();
  vm.drop = line => line.metric.route === 'list';
  const restart = engine.ready('abnormal');
  release();
  await Promise.all([other, drain, restart]);
  // 补写在第 2 代执行，先重新核对样本（被丢，核对不过），所以不发标记。
  assert.deepEqual(vm.find(COMPLETE).filter(s => s.ts === at(1)), []);
  assert.equal([...journal.windows.values()].find(w => w.start === at(0)).state, 'verified');
  vm.drop = null;
  await journal.tick();
  assert.deepEqual(vm.find(COMPLETE).filter(s => s.ts === at(1)).map(s => s.value), [1]);
  assert.deepEqual(values(vm), [3]);
});

test('a catch-up write already queued when a restart notice arrives runs only after that generation\'s replay', async t => {
  const faults = [], writes = [], real = new VmWriter({ timeoutMs: 2_000 });
  let journal;
  const writer = { write(lines, w, access) {
    writes.push({ start: w.start, replaying: journal.replaying !== null, generation: Number(access.headers['x-engine-generation']) });
    return real.write(lines, w, access);
  } };
  const r = await setup(t, { open: faultyOpen(faults), writer });
  ({ journal } = r);
  const { vm, engine, inbox, at } = r;
  await engine.ready('clean');
  await inbox.report(report(at(0), { value: 1 }), caller());
  // 窗口 X：样本写进去了，标记被丢，等补写。
  vm.drop = line => line.metric.__name__ === COMPLETE;
  assert.equal((await inbox.report(report(at(1), { value: 2 }), caller())).state, 'accepted');
  vm.drop = null;
  // 执行器被另一个窗口的追加占住时排进一次普通补写，随后重启通知到达。
  let release;
  faults.push({ file: 'journal.jsonl', kind: 'hold', until: new Promise(resolve => { release = resolve; }) });
  const other = inbox.report(report(at(2), { value: 3 }), caller());
  while (faults.length) await new Promise(resolve => setTimeout(resolve, 1));
  const drain = journal.tick();
  engine.down();
  const restart = engine.ready('abnormal');
  // 资格在通知里当场关掉，不等排队。先放开占着执行器的追加再断言，断言失败时收尾不会卡住。
  const closed = journal.replaying !== null;
  release();
  await Promise.all([other, drain, restart]);
  assert.ok(closed);
  // 第 2 代的写入里，最后一次重放写入之前没有普通写入（在途追加的窗口也在重放名单里，可能就没有普通写入）。
  const fresh = writes.filter(x => x.generation === 2);
  const lastReplay = fresh.findLastIndex(x => x.replaying);
  assert.equal(fresh[0].replaying, true);
  assert.ok(fresh.slice(0, lastReplay).every(x => x.replaying), JSON.stringify(fresh));
  assert.equal(journal.status().pending, 0);
  assert.deepEqual(vm.find(COMPLETE).map(s => [s.ts, s.value]).sort(), [[at(1), 1], [at(2), 1], [at(3), 1]]);
});

test('a window compacted down to its index stays released: past the backfill period and under a budget pause, reopening does not replay it, ticks reclaim it, and ingestion resumes', async t => {
  const dir = stateDir(t), clock = fakeClock(), budget = { ok: true }, vm = await fakeVm(t), engine = fakeEngine(vm);
  const T0 = clock.now() - 10 * MINUTE, at = n => T0 + n * MINUTE, options = { dir, clock, vm, engine, budget, backfillMs: 20 * MINUTE };
  const first = await rig(t, options);
  await engine.ready('clean');
  for (let n = 0; n < 3; n++) await first.inbox.report(report(at(n), { value: n }), caller());
  clock.advance(RETAIN_MS);
  await first.journal.tick();
  assert.deepEqual([first.journal.status().retained, first.journal.status().deadBytes], [0, 0]);
  assert.ok(readFileSync(file(dir), 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(e => e.t === 'window').every(e => e.released));
  await first.close();
  clock.advance(15 * MINUTE);
  budget.ok = false;
  const next = await rig(t, options);
  // 读回：已释放的只留索引，不在保留中，不进重放名单。
  assert.deepEqual([next.journal.status().windows, next.journal.status().retained, next.journal.status().replaying], [3, 0, { left: 0, failed: 0 }]);
  engine.down();
  await engine.ready('clean');
  assert.equal(next.journal.status().replaying, null);
  const before = statSync(file(dir)).size;
  clock.advance(5_000);
  await next.journal.tick();
  assert.equal(next.journal.status().windows, 0);
  assert.ok(statSync(file(dir)).size < before);
  budget.ok = true;
  assert.equal((await next.inbox.report(report(at(8), { value: 7 }), caller())).state, 'written');
});

test('an engine restart reported as clean within a generation is replayed all the same', async t => {
  const { vm, engine, inbox, journal, at } = await setup(t);
  await engine.ready('clean');
  await inbox.report(report(at(0), { value: 7 }), caller());
  engine.down();
  await engine.ready('clean');
  assert.deepEqual(values(vm), [7]);
  assert.equal(journal.health.replayed, 1);
});

test('a replay that fails keeps the records and ingestion paused, then finishes on a later tick', async t => {
  const { vm, engine, inbox, journal, at, pass } = await setup(t);
  await engine.ready('clean');
  await inbox.report(report(at(0), { value: 1 }), caller());
  await inbox.report(report(at(1), { value: 2 }), caller());
  engine.down();
  vm.drop = line => line.timestamps[0] === at(2) && line.metric.__name__ === 'requests_total';
  await engine.ready('abnormal');
  assert.deepEqual(journal.status().replaying, { left: 1, failed: 1 });
  for (let i = 0; i < 5; i++) await pass(60_000);
  assert.equal(journal.status().retained, 2);
  assert.equal(journal.status().healthyMs, 0);
  await assert.rejects(inbox.report(report(at(3)), caller()), code('service_unavailable'));
  vm.drop = null;
  await pass(5_000);
  assert.equal(journal.status().replaying, null);
  assert.deepEqual(values(vm), [1, 2]);
  assert.equal((await inbox.report(report(at(3), { value: 4 }), caller())).state, 'written');
});

test('two kills in a row: windows replayed after the first are still retained and replayed again after the second', async t => {
  const { vm, engine, inbox, journal, at, pass } = await setup(t);
  await engine.ready('clean');
  await inbox.report(report(at(0), { value: 1 }), caller());
  await pass(50_000);
  engine.down();
  await pass(5 * MINUTE);
  await engine.ready('abnormal');
  assert.deepEqual(values(vm), [1]);
  // 写入以来累计健康运行已有 80 秒，超过保留期；但重放成功后只有 30 秒，引擎还没落盘就又被强杀。
  await pass(30_000);
  assert.equal(journal.status().healthyMs, 80_000);
  assert.equal(journal.status().retained, 1);
  engine.down();
  assert.deepEqual(values(vm), []);
  await engine.ready('abnormal');
  assert.deepEqual(values(vm), [1]);
  assert.equal(journal.health.replayed, 2);
  // 这回落盘了，健康运行够保留期后才释放。
  vm.persist();
  await pass(RETAIN_MS);
  assert.equal(journal.status().retained, 0);
});

test('window summaries are dropped after the backfill period, payloads after the retention', async t => {
  const { engine, inbox, journal, at, pass } = await setup(t, { backfillMs: 20 * MINUTE });
  await engine.ready('clean');
  await inbox.report(report(at(0)), caller());
  await pass(RETAIN_MS);
  assert.deepEqual([journal.status().windows, journal.status().retained], [1, 0]);
  await pass(15 * MINUTE);
  assert.equal(journal.status().windows, 0);
});

test('evicted bytes are compacted away while the budget pauses ingestion, and ingestion resumes after', async t => {
  const { dir, engine, inbox, journal, budget, at, pass } = await setup(t);
  await engine.ready('clean');
  for (let n = 0; n < 4; n++) await inbox.report(report(at(n), { value: n }), caller());
  const before = statSync(file(dir)).size;
  budget.ok = false;
  await assert.rejects(inbox.report(report(at(5)), caller()), code('service_unavailable'));
  await pass(RETAIN_MS);
  assert.equal(journal.status().retained, 0);
  assert.equal(journal.status().deadBytes, 0);
  const after = statSync(file(dir)).size;
  assert.ok(after < before, `${after} < ${before}`);
  assert.equal(existsSync(file(dir) + '.tmp'), false);
  budget.ok = true;
  assert.equal((await inbox.report(report(at(5), { value: 9 }), caller())).state, 'written');
  // 压缩后的账本读回：释放了样本的窗口仍判重放、仍判冲突。
  await journal.stop();
  const reopened = await rig(t, { dir, clock: fakeClock() });
  await reopened.engine.ready('clean');
  assert.equal((await reopened.inbox.report(report(at(0), { value: 0 }), caller())).replay, true);
  assert.ok((await reopened.inbox.report(report(at(1), { value: 7 }), caller())).rejected.some(r => r.reason === 'conflict'));
});

test('a short write is finished before fsync and the window is taken', async t => {
  const faults = [{ file: 'journal.jsonl', kind: 'short' }];
  const { dir, engine, inbox, at } = await setup(t, { open: faultyOpen(faults) });
  await engine.ready('clean');
  assert.equal((await inbox.report(report(at(0)), caller())).state, 'written');
  assert.equal(faults.length, 0);
  assert.ok(readFileSync(file(dir), 'utf8').split('\n').filter(Boolean).every(line => JSON.parse(line)));
});

test('a write that fails after a prefix is cut back to the last confirmed record and not receipted', async t => {
  const faults = [];
  const { dir, engine, inbox, at, close } = await setup(t, { open: faultyOpen(faults) });
  await engine.ready('clean');
  await inbox.report(report(at(0), { value: 1 }), caller());
  const boundary = statSync(file(dir)).size;
  faults.push({ file: 'journal.jsonl', kind: 'fail' });
  await assert.rejects(inbox.report(report(at(1), { value: 2 }), caller()), code('storage_error'));
  assert.equal(statSync(file(dir)).size, boundary);
  assert.equal((await inbox.report(report(at(2), { value: 3 }), caller())).state, 'written');
  await close();
  const text = readFileSync(file(dir), 'utf8');
  assert.ok(text.endsWith('\n') && text.split('\n').filter(Boolean).every(line => JSON.parse(line)));
  const reopened = await setup(t, { dir });
  assert.deepEqual(reopened.journal.status().windows, 2);
  await reopened.engine.ready('clean');
  // 没回执的那个窗口没进账本，重发照新窗口收。
  assert.equal((await reopened.inbox.report(report(at(1), { value: 2 }), caller())).samples.accepted, 3);
});

test('a compaction whose temporary file comes out incomplete keeps the original journal', async t => {
  const faults = [];
  const { dir, engine, inbox, journal, at, pass } = await setup(t, { open: faultyOpen(faults) });
  await engine.ready('clean');
  for (let n = 0; n < 3; n++) await inbox.report(report(at(n), { value: n }), caller());
  const original = readFileSync(file(dir), 'utf8');
  faults.push({ file: 'journal.jsonl.tmp', kind: 'lie' });
  await pass(RETAIN_MS);
  assert.equal(faults.length, 0);
  assert.equal(readFileSync(file(dir), 'utf8'), original);
  assert.equal(existsSync(file(dir) + '.tmp'), false);
  assert.ok(journal.status().deadBytes > 0);
  // 下一次压缩照常完成。
  await pass(5_000);
  assert.equal(journal.status().deadBytes, 0);
  assert.ok(statSync(file(dir)).size < original.length);
});

test('a torn last line found on open is cut off so later appends do not join it', async t => {
  const dir = stateDir(t);
  const first = await setup(t, { dir });
  await first.engine.ready('clean');
  await first.inbox.report(report(first.at(0), { value: 1 }), caller());
  await first.close();
  appendFileSync(file(dir), '{"t":"lines","producer":"producer-a","no');
  const next = await setup(t, { dir, vm: first.vm, engine: first.engine });
  await next.engine.ready('clean');
  await next.inbox.report(report(next.at(1), { value: 2 }), caller());
  await next.close();
  const lines = readFileSync(file(dir), 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.every(line => JSON.parse(line)));
  const last = await setup(t, { dir, vm: first.vm, engine: first.engine });
  assert.equal(last.journal.status().windows, 2);
});

test('a journal in the old format (keys were truncated hashes) is moved aside, and a fresh one starts with the format line', async t => {
  t.mock.method(console, 'error', () => {});
  const dir = stateDir(t);
  writeFileSync(file(dir), '{"t":"window","producer":"producer-a","node":"n1","start":0,"end":60000,"version":1,"manifest":[["0123456789abcdef",1]],"rejected":false,"released":true}\n');
  const { journal, engine, inbox, at } = await setup(t, { dir });
  assert.equal(journal.status().windows, 0);
  assert.ok(existsSync(join(dir, 'journal.v1.jsonl')));
  await engine.ready('clean');
  assert.equal((await inbox.report(report(at(0)), caller())).state, 'written');
  assert.deepEqual(JSON.parse(readFileSync(file(dir), 'utf8').split('\n')[0]), { t: 'journal', format: 2 });
});

// 窗口已写、清单不常驻且没对上（完整性要读盘算）时原样重报：读清单的那次等待里引擎退出或换代，回执不能是 written。
for (const event of ['exits', 'restarts']) {
  test(`the receipt is decided after the manifest read: an engine that ${event} while it is read gets no written receipt`, async t => {
    let reads = 0, during = null;
    const open = async (path, flags) => {
      const handle = await fsOpen(path, flags);
      if (flags === 'r' && path.endsWith('journal.jsonl') && during && ++reads === 2) during();
      return handle;
    };
    const { engine, inbox, journal, at } = await setup(t, { open });
    await engine.ready('clean');
    const samples = [{ metric: 'requests_total', labels: { route: 'list' }, value: 3 }];
    const body = { ...report(at(0), { samples }), manifest: [...manifestOf(samples), { metric: 'requests_total', labels: { route: 'read' }, value: 5 }] };
    assert.deepEqual(pick(await inbox.report(body, caller())), ['written', false]);
    assert.ok(journal.status().retained === 1 && [...journal.windows.values()][0].manifest === null);
    // 第 1 次读清单在收件比对时，第 2 次在算回执的完整性时。
    let restarted;
    during = () => { engine.down(); if (event === 'restarts') restarted = engine.ready('abnormal'); };
    const receipt = await inbox.report(body, caller());
    assert.equal(reads, 2);
    assert.deepEqual([receipt.replay, ...pick(receipt)], [true, 'accepted', false]);
    await restarted;
  });
}
const pick = receipt => [receipt.state, receipt.complete];

// 压缩替换前后目录打不开或关不上：打不开就不替换；替换之后关不上只记下来，内存已经对着新账本。两种情况下同一窗口原样重报都照常。
for (const kind of ['open', 'close']) {
  test(`an EACCES on ${kind === 'open' ? 'opening' : 'closing'} the journal directory around a compaction leaves the index pointing at the journal in use, and the same windows report again as replays`, async t => {
    const errors = t.mock.method(console, 'error', () => {});
    const faults = [];
    const { dir, engine, inbox, journal, at, pass } = await setup(t, { open: faultyOpen(faults) });
    await engine.ready('clean');
    for (let n = 0; n < 3; n++) await inbox.report(report(at(n), { value: n }), caller());
    faults.push({ file: dir, kind });
    await pass(RETAIN_MS);
    assert.equal(faults.length, 0);
    assert.equal(journal.status().deadBytes === 0, kind === 'close');
    assert.ok(errors.mock.calls.some(call => /EACCES|permission denied/.test(call.arguments[0])));
    for (let n = 0; n < 3; n++) {
      const again = await inbox.report(report(at(n), { value: n }), caller());
      assert.deepEqual([again.replay, again.state, again.complete, again.rejected], [true, 'written', true, []]);
    }
    assert.deepEqual((await inbox.report(report(at(1), { value: 9 }), caller())).rejected.map(r => r.reason), ['manifest_conflict', 'conflict']);
  });
}

test('series that only manifests name are never interned, and those only expired windows referenced are reclaimed by compaction: the table and the journal stay bounded', async t => {
  const dir = stateDir(t), clock = fakeClock(), vm = await fakeVm(t), engine = fakeEngine(vm);
  const options = { dir, clock, vm, engine, backfillMs: 10 * MINUTE };
  const first = await rig(t, options);
  await engine.ready('clean');
  const pass = async (journal, ms) => { clock.advance(ms); await journal.tick(); };
  const values = { key: Array.from({ length: 80 }, (_, i) => `k${i}`) };
  const cat = catalog(1, 0, { metrics: [{ name: 'hits_total', type: 'counter', unit: '1', help: '命中', labels: values }] });
  const series = i => seriesKey({ __name__: 'hits_total', key: `k${i}`, producer: 'producer-a', node: LOCAL.node });
  // 每个窗口的样本换一个新标签值，清单另列一个只在清单里出现的新值。
  const body = (i, value = 1) => ({ catalog: cat, window: { start: clock.now() - 2 * MINUTE, end: clock.now() - MINUTE },
    samples: [{ metric: 'hits_total', labels: { key: `k${2 * i}` }, value }],
    manifest: [{ metric: 'hits_total', labels: { key: `k${2 * i}` }, value }, { metric: 'hits_total', labels: { key: `k${2 * i + 1}` }, value: 0 }] });
  let most = 0;
  for (let i = 0; i < 39; i++) {
    assert.equal((await first.inbox.report(body(i), caller())).state, 'written');
    most = Math.max(most, first.journal.keys.length);
    if (i < 38) await pass(first.journal, MINUTE);
  }
  for (let i = 0; i < 39; i++) assert.equal(first.journal.ids.has(series(2 * i + 1)), false);
  // 补报期限 10 分钟：活窗口至多 11 个。驻留表里另有已过期窗口的序列，留到下一次压缩（已淘汰字节过半）为止，
  // 所以至多约两倍于活窗口，而不是随 39 个窗口一直涨。
  assert.ok(most <= 22, `驻留表最多 ${most} 项`);
  // 重编号之后读回：同一窗口原样重报是重放，改了值是冲突。
  await first.close();
  engine.down();
  const next = await rig(t, options);
  await engine.ready('clean');
  assert.equal((await next.inbox.report(body(38), caller())).replay, true);
  assert.deepEqual((await next.inbox.report(body(38, 2), caller())).rejected.map(r => r.reason), ['manifest_conflict', 'conflict']);
  // 全部过期：窗口与序列都回收，压缩后的账本只剩格式行与目录绑定。
  for (let i = 0; i < 4; i++) await pass(next.journal, 5 * MINUTE);
  assert.deepEqual([next.journal.status().windows, next.journal.keys.length, next.journal.ids.size, next.journal.status().deadBytes], [0, 0, 0, 0]);
  assert.deepEqual([...new Set(readFileSync(file(dir), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).t))], ['journal', 'catalog']);
});

test('manifest labels go through the same catalog check as samples: a value outside the declared enum, a missing key or an undeclared key is refused', async t => {
  const { engine, inbox, at } = await setup(t);
  await engine.ready('clean');
  const samples = [{ metric: 'requests_total', labels: { route: 'list' }, value: 1 }];
  for (const labels of [{ route: 'nope' }, {}, { route: 'list', extra: 'x' }]) {
    await assert.rejects(inbox.report({ ...report(at(0), { samples }), manifest: [{ metric: 'requests_total', labels, value: 1 }] }, caller()), code('invalid_input'));
  }
  assert.equal((await inbox.report({ ...report(at(0), { samples }), manifest: manifestOf(samples) }, caller())).state, 'written');
});

test('a label key only counts as declared if the catalog declares it itself: constructor and other names on the prototype chain are refused for a metric without labels, in manifests and in samples', async t => {
  const { engine, inbox, at } = await setup(t);
  await engine.ready('clean');
  const sample = { metric: 'queue_depth', value: 2, observedAt: at(1) };
  for (const key of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__']) {
    for (const value of [1, 'x']) {
      const labels = JSON.parse(`{${JSON.stringify(key)}:${JSON.stringify(value)}}`);
      await assert.rejects(inbox.report({ ...report(at(0), { samples: [sample] }), manifest: [{ ...sample, labels }] }, caller()), code('invalid_input'));
      const receipt = await inbox.report(report(at(0), { samples: [{ ...sample, labels }], manifest: false }), caller());
      assert.deepEqual(receipt.rejected.map(r => r.reason), ['label_key'], `${key}=${value}`);
    }
  }
});
