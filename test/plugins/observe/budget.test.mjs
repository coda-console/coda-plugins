import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Budget, DEFAULTS, directoryBytes, evaluate, thresholds } from '../../../plugins/observe/lib/budget.mjs';
import { Observe } from '../../../plugins/observe/main.mjs';
import { fakeClock, fakeSpawn, stateDir, until } from './fakes.mjs';

const MiB = 2 ** 20, GiB = 2 ** 30;
const limits = { ...DEFAULTS, maxBytes: 1000 * MiB, minFreeDiskSpaceBytes: GiB, freeMarginBytes: 512 * MiB };
const roomy = 100 * GiB;

test('thresholds come from the budget ratios and the engine disk floor', () => {
  assert.deepEqual(thresholds(limits), { highBytes: 900 * MiB, lowBytes: 700 * MiB, pauseFreeBytes: 1536 * MiB, resumeFreeBytes: 2048 * MiB });
});

test('pauses above the high watermark and resumes only below the low one', () => {
  let state = evaluate(null, { usedBytes: 899 * MiB, freeBytes: roomy }, limits, 1);
  assert.equal(state.paused, false);
  state = evaluate(state, { usedBytes: 900 * MiB, freeBytes: roomy }, limits, 2);
  assert.equal(state.paused, true);
  assert.equal(state.since, 2);
  assert.deepEqual(state.reasons, ['budget']);
  assert.match(state.reason, /高水位/);
  assert.deepEqual([state.resumeWhen.usedBelowBytes, state.resumeWhen.freeAtLeastBytes], [700 * MiB, 2048 * MiB]);
  assert.match(state.resumeWhen.text, /保留期 30d/);
  state = evaluate(state, { usedBytes: 750 * MiB, freeBytes: roomy }, limits, 3);
  assert.equal(state.paused, true);
  assert.equal(state.since, 2);
  assert.match(state.reason, /低水位/);
  state = evaluate(state, { usedBytes: 699 * MiB, freeBytes: roomy }, limits, 4);
  assert.deepEqual(state, { paused: false, usedBytes: 699 * MiB, freeBytes: roomy, checkedAt: 4 });
});

test('pauses before the engine stops writing for low disk space and resumes with a margin', () => {
  let state = evaluate(null, { usedBytes: 0, freeBytes: 1535 * MiB }, limits, 1);
  assert.deepEqual(state.reasons, ['disk']);
  state = evaluate(state, { usedBytes: 0, freeBytes: 2047 * MiB }, limits, 2);
  assert.equal(state.paused, true);
  state = evaluate(state, { usedBytes: 800 * MiB, freeBytes: 2048 * MiB }, limits, 3);
  assert.deepEqual(state.reasons, ['budget']);
  assert.equal(state.since, 1);
  state = evaluate(state, { usedBytes: 0, freeBytes: 2048 * MiB }, limits, 4);
  assert.equal(state.paused, false);
});

test('counts every file under the state directory', async t => {
  const dir = stateDir(t);
  mkdirSync(join(dir, 'vm', 'data', 'small'), { recursive: true });
  mkdirSync(join(dir, 'auth'));
  writeFileSync(join(dir, 'vm', 'data', 'small', 'part'), Buffer.alloc(3000));
  writeFileSync(join(dir, 'vm', 'engine.json'), Buffer.alloc(20));
  writeFileSync(join(dir, 'auth', 'x'), Buffer.alloc(43));
  writeFileSync(join(dir, 'ledger'), Buffer.alloc(1000));
  assert.equal(await directoryBytes(dir), 4063);
  assert.equal(await directoryBytes(join(dir, 'missing')), 0);
});

test('the budget pauses and resumes ingest as the directory grows and shrinks', async t => {
  const dir = stateDir(t), clock = fakeClock();
  let free = roomy;
  const budget = new Budget({ dir, clock, limits: { ...limits, maxBytes: 10_000 }, free: async () => free });
  t.after(() => budget.stop());
  assert.equal(budget.canIngest(), false);
  await budget.check();
  assert.equal(budget.canIngest(), true);
  writeFileSync(join(dir, 'big'), Buffer.alloc(9000));
  budget.start();
  clock.advance(DEFAULTS.intervalMs);
  await until(() => !budget.canIngest(), clock);
  const paused = budget.status();
  assert.equal(paused.since, clock.now());
  assert.deepEqual(paused.reasons, ['budget']);
  writeFileSync(join(dir, 'big'), Buffer.alloc(7500));
  clock.advance(DEFAULTS.intervalMs);
  await budget.check();
  assert.equal(budget.canIngest(), false);
  assert.equal(budget.status().since, paused.since);
  rmSync(join(dir, 'big'));
  free = 1024 * MiB;
  await budget.check();
  assert.deepEqual(budget.status().reasons, ['disk']);
  free = roomy;
  await budget.configure({ maxBytes: 10_000 });
  assert.equal(budget.canIngest(), true);
  assert.equal(budget.status().since, undefined);
});

test('a failed measurement blocks ingest until the next successful one', async t => {
  const clock = fakeClock();
  let used = 0, failure = null;
  const budget = new Budget({ dir: '/unused', clock, limits: { ...limits, maxBytes: 10_000 },
    measure: async () => { if (failure) throw failure; return used; }, free: async () => roomy });
  await budget.check();
  assert.equal(budget.canIngest(), true);
  failure = Object.assign(new Error("EACCES: permission denied, scandir '/unused/vm'"), { code: 'EACCES' });
  await budget.check();
  assert.equal(budget.canIngest(), false);
  assert.equal(budget.status().error.code, 'budget_unknown');
  assert.match(budget.status().error.reason, /EACCES/);
  failure = null;
  used = 9500;
  await budget.check();
  assert.equal(budget.status().error, null);
  assert.equal(budget.canIngest(), false);
  failure = new Error('statfs 失败');
  await budget.check();
  // 统计失败期间保留暂停状态，恢复后仍按低水位判断。
  failure = null;
  used = 8000;
  await budget.check();
  assert.equal(budget.status().paused, true);
  used = 6000;
  await budget.check();
  assert.equal(budget.canIngest(), true);
});

test('observe reports paused while the engine is ready but the budget is over', async t => {
  const dir = stateDir(t), bin = join(dir, 'victoria-metrics'), fake = fakeSpawn();
  writeFileSync(bin, '');
  chmodSync(bin, 0o755);
  let listener;
  const handlers = [], records = [];
  const coda = {
    plugin: { state: dir }, spawn: fake.spawn,
    settings: { get: async () => ({ 'observe.storageBudgetMB': 1 }), onChange: fn => { listener = fn; return { dispose() {} }; } },
    handle: (kind, operation) => { handlers.push([kind, operation]); return { dispose() {} }; },
    delete: async () => {},
    put: async (ref, body) => { records.push([ref, body]); return { owner: 'machine-a', id: 'r1' }; },
  };
  const observe = new Observe(coda, { binary: bin });
  t.after(() => observe.stop());
  writeFileSync(join(dir, 'big'), Buffer.alloc(MiB));
  await observe.start();
  // 上报入口：登记 report、发布本机收件记录，按记录的持有方认本机并分配节点短 ID；查询入口：登记三个操作、发布本机查询记录。
  assert.deepEqual(handlers, [['observe/inbox@1', 'report'], ['observe/query@1', 'range'], ['observe/query@1', 'top-growth'], ['observe/query@1', 'status']]);
  assert.deepEqual(records, [[{ kind: 'observe/query@1', key: 'local' }, { spec: { name: '观测' } }], [{ kind: 'observe/inbox@1', key: 'local' }, { spec: { accepting: false } }]]);
  assert.deepEqual(observe.inbox.local, { machine: 'machine-a', node: 'n1' });
  await until(() => observe.engine.status().state === 'ready');
  assert.equal(fake.children[0].program, bin);
  assert.equal(observe.status().state, 'paused');
  assert.match(observe.status().reason, /高水位/);
  assert.equal(observe.canIngest(), false);
  assert.match(observe.gate().reason, /暂停入库/);
  assert.ok(observe.engineAccess());
  listener({ 'observe.storageBudgetMB': 2048 });
  await until(() => observe.canIngest());
  assert.equal(observe.status().state, 'ready');
});
