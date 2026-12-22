// 随机交错：并发上报、同窗冲突、引擎强杀与重启（含重启通知落在账本追加途中）、账本追加失败或短写、压缩临时文件不完整、引擎丢样本或写失败、
// 某一个窗口单独核对不过（引擎里丢了它的样本、留着它的标记，又不收它）、预算暂停与恢复、模块停用与重开、时间流逝，按固定种子排出几百个序列，每一步之后核对 journal.mjs 顶部写的不变量。
// 失败时报出种子与操作序列；OBSERVE_INTERLEAVE_SEEDS 可改序列数、OBSERVE_INTERLEAVE_FROM 改起始种子（分段并行跑），OBSERVE_INTERLEAVE_SEED 只跑这一个种子，
// OBSERVE_INTERLEAVE_TRACE=1 时每个种子报出引擎请求序列与最终数据的摘要，用来核对同一种子两次跑出的 I/O 顺序一致。
// 中断点不用真实的毫秒延时，而是用屏障在第 k 个引擎请求处停下（假 VM 的 pause），同一种子每次停在同一处。
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { COMPLETE, sampleKey } from '../../../plugins/observe/lib/journal.mjs';
import { VmWriter } from '../../../plugins/observe/lib/vm.mjs';
import { caller, catalog, fakeEngine, fakeVm, faultyOpen, LOCAL, MINUTE, rig } from './fake-vm.mjs';
import { fakeClock, stateDir } from './fakes.mjs';

const SEEDS = Number(process.env.OBSERVE_INTERLEAVE_SEEDS ?? 300), STEPS = 25, WINDOWS = 4;
const FROM = Number(process.env.OBSERVE_INTERLEAVE_FROM ?? 1);
const ONLY = process.env.OBSERVE_INTERLEAVE_SEED && Number(process.env.OBSERVE_INTERLEAVE_SEED);
const ROUTES = ['list', 'read', 'other'], FLUSH_MS = 5_000;

function random(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = n => Math.floor(next() * n);
  return { next, int, pick: list => list[int(list.length)] };
}

const keyOf = (route, end) => sampleKey({ metric: { __name__: 'requests_total', route, producer: 'producer-a', node: LOCAL.node }, timestamps: [end] });

async function sequence(t, seed) {
  const r = random(seed), log = [], clock = fakeClock(100 * MINUTE), dir = stateDir(t);
  const vm = await fakeVm(t), engine = fakeEngine(vm), budget = { ok: true }, faults = [];
  const T0 = clock.now() - 30 * MINUTE, start = n => T0 + n * MINUTE;
  const durable = new Map(); // 已回执 written 的样本：样本键 → 值
  let mod, sinceFlush = 0, dropped = null, spoiled = null; // dropped：丢这个 route 的样本；spoiled：不收终点是它的窗口的样本
  vm.drop = line => line.metric.__name__ !== COMPLETE && (line.metric.route === dropped || line.timestamps[0] === spoiled);
  const open = async () => { mod = await rig(t, { dir, clock, vm, engine, budget, open: faultyOpen(faults) }); };
  const up = async previousExit => { await engine.ready(previousExit); sinceFlush = 0; };
  await open();
  await up('clean');

  const inVm = () => new Map(vm.samples().map(s => [sampleKey({ metric: s.metric, timestamps: [s.ts] }), s]));
  const markerOf = end => Math.max(-1, ...vm.find(COMPLETE).filter(s => s.ts === end).map(s => s.value));
  const quiet = () => engine.state === 'ready' && mod.journal.replaying === null;

  const windowOf = end => [...mod.journal.windows.values()].find(w => w.end === end);
  const check = async () => {
    const samples = inVm(), unverified = new Set(mod.journal.unverified());
    // 待核对的样本都还在账本里，能重试（不看记的进度）。
    for (const w of unverified) assert.ok(w.lines, `待核对的窗口 ${w.end} 已经放掉了样本`);
    // 1. 标记为 1 且窗口核对过（待核对的由查询排除）⇒ 清单里每个样本都在引擎里，值等于账本里留下的那个值。清单不常驻的从账本读回。
    for (const m of vm.find(COMPLETE).filter(s => s.value === 1)) {
      const w = [...mod.journal.windows.values()].find(x => x.end === m.ts && x.producer === m.metric.producer);
      assert.ok(w, `标记 1 的窗口 ${m.ts} 不在账本里`);
      if (unverified.has(w)) continue;
      for (const [series, ts, value] of await mod.journal.manifestOf(w) ?? []) {
        const k = JSON.stringify([series, ts]), first = mod.journal.valueOf(w, series, ts);
        assert.equal(samples.get(k)?.value, first, `窗口 ${m.ts} 标记为 1，清单样本 ${k} 在引擎里是 ${samples.get(k)?.value}`);
        assert.equal(first, value);
      }
    }
    // 4. 已回执 written 的样本：引擎就绪时都查得到，或者窗口待核对、样本仍留在账本里。
    if (engine.state === 'ready') for (const [k, value] of durable) {
      const w = windowOf(JSON.parse(k)[1]), kept = unverified.has(w) && [...w.lines.values()].some(line => sampleKey(line) === k && line.values[0] === value);
      if (!kept) assert.equal(samples.get(k)?.value, value, `已回执 written 的样本 ${k} 不在引擎里${unverified.has(w) ? '，待核对的窗口也没留着它' : ''}`);
    }
  };

  const ops = {
    // during(settled)：上报都发出去之后、等回执之前插进来的事（如强杀重启）。
    async report(during) {
      const n = 1 + r.int(3), batch = [];
      for (let i = 0; i < n; i++) {
        const w = r.int(WINDOWS), routes = ROUTES.filter(() => r.next() < 0.6);
        const samples = routes.map(route => ({ metric: 'requests_total', labels: { route }, value: 1 + r.int(2) }));
        const manifest = r.pick([null, 'sent', 'all']);
        const body = { catalog: catalog(), window: { start: start(w), end: start(w) + MINUTE }, samples,
          ...manifest === 'sent' ? { manifest: samples.map(({ metric, labels, value }) => ({ metric, labels, value })) } : {},
          ...manifest === 'all' ? { manifest: ROUTES.map(route => ({ metric: 'requests_total', labels: { route }, value: samples.find(s => s.labels.route === route)?.value ?? 0 })) } : {} };
        batch.push({ w, body });
      }
      log.push(`report ${JSON.stringify(batch.map(({ w, body }) => [w, body.samples.map(s => `${s.labels.route}=${s.value}`).join(','), body.manifest ? body.manifest.length : '-']))}`);
      const settled = Promise.allSettled(batch.map(({ body }) => mod.inbox.report(body, caller())));
      await during?.(settled);
      const results = await settled;
      results.forEach((result, i) => {
        const { w, body } = batch[i];
        if (result.status === 'rejected') {
          assert.ok(['service_unavailable', 'storage_error'].includes(result.reason.code), `上报意外失败：${result.reason.code} ${result.reason.message}`);
          return;
        }
        const receipt = result.value;
        if (receipt.state !== 'written') return;
        const rejected = new Set(receipt.rejected.map(x => x.index));
        body.samples.forEach((s, j) => { if (!rejected.has(j)) durable.set(keyOf(s.labels.route, body.window.end), s.value); });
        // 回执 written 的，收下的样本此刻就在引擎里。
        const samples = during ? null : inVm();
        if (samples) body.samples.forEach((s, j) => { if (!rejected.has(j)) assert.equal(samples.get(keyOf(s.labels.route, body.window.end))?.value, s.value, `窗口 ${w} 回执 written，样本却不在引擎里`); });
        // 2. 回执为 written 时，complete 与引擎里的标记一致。标记只升不降：回执 complete 的，标记必是 1；
        // 回执不完整的，同一批里没有别的上报同一窗口时标记必是 0（别的上报可能把它补齐成 1）。
        // 回执之后同一步里又强杀了的（during）不比：引擎里的已丢，要等重放，由第 4 条兜着。
        if (!during && (receipt.complete || batch.filter(x => x.w === w).length === 1)) assert.equal(markerOf(body.window.end), receipt.complete ? 1 : 0, `窗口 ${w} 回执 complete=${receipt.complete}`);
      });
    },
    async kill() { log.push('kill'); if (engine.state === 'ready') { engine.down(); sinceFlush = 0; } },
    async up() { log.push('up'); if (engine.state !== 'ready') await up('abnormal'); },
    async restart() { log.push('restart'); engine.down(); await up('abnormal'); },
    // 上报写到一半时强杀重启，有时预算同时暂停（重放被挡住）。中断点：这一批发出后的第 at 个引擎请求，
    // 停在那里强杀、起新一代，再放它走（它带着旧一代的凭据，被拒）；这一批没走到那么多请求就在之后强杀。
    async crossfire() {
      const at = r.int(8), pause = r.next() < 0.5;
      log.push(`crossfire at=${at} pause=${pause}`);
      await ops.report(async settled => {
        let hit, release;
        const reached = new Promise(resolve => { hit = resolve; });
        vm.pause = { after: at, hit, gate: new Promise(resolve => { release = resolve; }) };
        const where = await Promise.race([reached.then(() => 'hit'), settled.then(() => 'done')]);
        vm.pause = null;
        engine.down();
        sinceFlush = 0;
        if (pause) budget.ok = false;
        const restarted = up('abnormal');
        release();
        await restarted;
        log.push(`crossfire ${where}`);
      });
    },
    // 重启通知落在账本追加途中：这一批发出后的第一次追加停在屏障上（假文件的 hold），停在那里强杀、起新一代，
    // 再放它落盘；这一批没有追加（被拒或全是重放）就在之后强杀。
    async midAppend() {
      log.push('mid-append');
      await ops.report(async settled => {
        let hit, release;
        const reached = new Promise(resolve => { hit = resolve; });
        const fault = { file: 'journal.jsonl', kind: 'hold', hit, until: new Promise(resolve => { release = resolve; }) };
        faults.unshift(fault);
        const where = await Promise.race([reached.then(() => 'hit'), settled.then(() => 'done')]);
        if (faults.includes(fault)) faults.splice(faults.indexOf(fault), 1);
        engine.down();
        sinceFlush = 0;
        const restarted = up('abnormal');
        release();
        await restarted;
        log.push(`mid-append ${where}`);
      });
    },
    // 追加失败或短写，先放过几次写入再发作（可能落在标记发出之后记进度的那一次）。
    async appendFault() {
      const kind = r.pick(['fail', 'short']), skip = r.int(4);
      log.push(`append ${kind} skip=${skip}`);
      faults.push({ file: 'journal.jsonl', kind, skip });
    },
    async compactFault() { log.push('compact lie'); faults.push({ file: 'journal.jsonl.tmp', kind: 'lie' }); },
    async drop() { const route = r.pick([...ROUTES, null]); log.push(`drop ${route}`); dropped = route; },
    // 某一个窗口核对不过：强杀后从已落盘的里去掉它的样本（账本还留着的那些；已释放的算落稳了，不动），留着标记，起来之后也不收它的；
    // 再来一次就换一个窗口或恢复。
    async spoil() {
      const w = r.pick([...Array(WINDOWS).keys(), null]);
      log.push(`spoil ${w}`);
      spoiled = w === null ? null : start(w) + MINUTE;
      if (engine.state === 'ready') vm.persist();
      engine.down();
      const kept = new Set([...windowOf(spoiled)?.lines?.values() ?? []].map(sampleKey));
      for (const [key, s] of vm.disk) if (kept.has(sampleKey({ metric: s.metric, timestamps: [s.ts] }))) vm.disk.delete(key);
      await up('abnormal');
    },
    async fail() { vm.fail = vm.fail ? null : 500; log.push(`vm fail ${vm.fail}`); },
    async budget() { budget.ok = !budget.ok; log.push(`budget ${budget.ok}`); },
    async module() {
      log.push('module restart');
      await mod.close();
      if (engine.state === 'ready') vm.persist();
      engine.down();
      await open();
      await up('clean');
    },
    async time() {
      const ms = 1_000 + r.int(30_000);
      log.push(`time ${ms}`);
      // 引擎按约 5 秒的周期把内存里的样本落盘。
      if (engine.state === 'ready' && (sinceFlush += ms) >= FLUSH_MS) { vm.persist(); sinceFlush = 0; }
      clock.advance(ms);
      await mod.journal.tick();
    },
  };
  const weights = [['report', 6], ['kill', 1], ['up', 2], ['restart', 1], ['crossfire', 1.5], ['midAppend', 1.5], ['appendFault', 1.5], ['compactFault', 0.5], ['drop', 1], ['fail', 1], ['spoil', 1.5], ['budget', 1], ['module', 1], ['time', 4]];
  const total = weights.reduce((sum, [, w]) => sum + w, 0);
  const choose = () => { let x = r.next() * total; for (const [name, w] of weights) if ((x -= w) < 0) return name; return 'time'; };

  try {
    for (let step = 0; step < STEPS; step++) {
      await ops[choose()]();
      await check();
    }
    // 3. 故障停止：有限步之内每个已接收的窗口都到 written，重放收尾。
    log.push('heal');
    faults.length = 0;
    vm.fail = null;
    dropped = spoiled = null;
    budget.ok = true;
    if (engine.state !== 'ready') await up('abnormal');
    for (let i = 0; i < 40 && !(quiet() && mod.journal.status().pending === 0); i++) await ops.time();
    assert.ok(quiet(), `故障停止后重放没有收尾：${JSON.stringify(mod.journal.status())}`);
    assert.equal(mod.journal.status().pending, 0, '故障停止后仍有窗口没到 written');
    await check();
    // 4. 再强杀重启一次，已回执 written 的样本都还在。
    log.push('final kill');
    engine.down();
    await up('abnormal');
    for (let i = 0; i < 5 && !quiet(); i++) await ops.time();
    await check();
    if (process.env.OBSERVE_INTERLEAVE_TRACE) {
      const data = vm.samples().map(s => [s.metric, s.ts, s.value]).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
      t.diagnostic(`trace ${createHash('sha256').update(JSON.stringify([log, vm.requests, data])).digest('hex').slice(0, 16)} requests=${vm.requests.length} crossfire-hits=${log.filter(line => line === 'crossfire hit').length} mid-append-hits=${log.filter(line => line === 'mid-append hit').length}`);
    }
  } catch (error) {
    throw new Error(`种子 ${seed} 失败：${error.message}\n操作序列：\n  ${log.join('\n  ')}`, { cause: error });
  }
}

test('the fake engine refuses requests carrying an earlier generation\'s credentials, or reaching a dead process', async t => {
  const vm = await fakeVm(t), engine = fakeEngine(vm), writer = new VmWriter({ timeoutMs: 2_000 });
  const line = { metric: { __name__: 'requests_total', producer: 'p', node: 'n1' }, values: [1], timestamps: [2] }, window = { producer: 'p', node: 'n1', start: 1, end: 2 };
  await engine.ready('clean');
  const old = engine.access();
  await writer.write([line], window, old);
  engine.down();
  await assert.rejects(writer.write([line], window, old), /401/);
  await engine.ready('abnormal');
  await assert.rejects(writer.write([line], window, old), /401/);
  await writer.write([line], window, engine.access());
});

test('random interleavings keep the marker, receipt, liveness and durability invariants', async t => {
  t.mock.method(console, 'error', () => {});
  for (let seed = ONLY || FROM; seed <= (ONLY || SEEDS); seed++) await t.test(`seed ${seed}`, t => sequence(t, seed));
});
