// 引擎长时间不可用时发布 observe/outage@1 记录，写上原因与开始时间，恢复或停用后删掉；经真实的 Observe 模块与假引擎走一遍。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { newAjv } from '@coda-console/protocol/validate';
import { localTime, Outage, OUTAGE_MS, OUTAGE_POLL_MS } from '../../../plugins/observe/lib/outage.mjs';
import { ENGINE_VERSION, locateEngine } from '../../../plugins/observe/lib/engine.mjs';
import { Observe } from '../../../plugins/observe/main.mjs';
import { fakeClock, fakeCoda, fakeSpawn, stateDir, until } from './fakes.mjs';

const manifest = JSON.parse(readFileSync(new URL('../../../plugins/observe/package.json', import.meta.url), 'utf8'));
const { spec: schema } = manifest.contributes.protocols.find(p => p.name === 'observe/outage@1');

function rig(t, { binary = process.execPath, fake = fakeSpawn({ versionHangs: true }) } = {}) {
  const logs = t.mock.method(console, 'error', () => {}).mock, specs = [], queries = [], hold = {}, clock = fakeClock(), dir = stateDir(t);
  const coda = { ...fakeCoda(dir, fake),
    put: async (ref, { spec }) => {
      if (ref.kind === 'observe/outage@1') { specs.push(spec); if (hold.reject) throw new Error('断了'); await hold.put; } else if (ref.kind === 'observe/query@1') queries.push(spec);
      return { owner: 'machine-a', id: 'r1' };
    },
    delete: async ref => { assert.deepEqual(ref, { kind: 'observe/outage@1', key: 'local' }); specs.push(null); await hold.delete; } };
  const observe = new Observe(coda, { clock, binary });
  t.after(async () => { hold.release?.(); await observe.stop(); for (const child of fake.children) child.exit(0); });
  const lines = () => logs.calls.map(c => c.arguments[0]).filter(line => /一直不可用|已恢复/.test(line));
  return { observe, clock, specs, queries, hold, fake, lines };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('an engine that stays down past the limit is written to the record once and cleared when it recovers', async t => {
  const fake = fakeSpawn({ versionHangs: 9 }), { observe, clock, specs, queries, lines } = rig(t, { fake });
  const began = clock.now();
  await observe.start();
  await until(() => clock.now() - began >= OUTAGE_MS - 5_000, clock, 1000);
  // 上一代可能留下一条：起来先删一次。
  assert.deepEqual(specs, [null]);
  assert.equal(observe.report().outage, null);
  await until(() => specs.length > 1, clock, 1000);
  const spec = specs[1];
  assert.match(spec.problem, /^引擎等待重启：.*-version 5 秒内没有结束/);
  assert.ok(!spec.problem.includes('/'), spec.problem);
  assert.equal(Date.parse(spec.since), Math.trunc(began / 1000) * 1000);
  const valid = newAjv().compile(schema);
  assert.ok(valid(spec), JSON.stringify(valid.errors));
  await until(() => lines().length === 1, clock);
  assert.deepEqual(observe.report().outage, { problem: spec.problem, since: spec.since });
  // 一直重试到好：中间内容没变就不再写，就绪当场清掉。
  await until(() => observe.engine.status().state === 'ready', clock, 1000, 2000);
  await until(() => specs.length === 3, clock);
  assert.equal(specs[2], null);
  // 查询记录始终是原来的形状：没更新的机器按旧 schema 收它。
  assert.deepEqual(queries, [{ name: '观测' }]);
  await until(() => lines().length === 2, clock);
});

test('an engine that recovers within the limit is never reported', async t => {
  const { observe, clock, specs, lines } = rig(t, { fake: fakeSpawn({ versionHangs: 1 }) });
  await observe.start();
  await until(() => observe.engine.status().state === 'ready', clock, 500);
  clock.advance(OUTAGE_POLL_MS);
  await settle();
  assert.deepEqual([specs.length, lines()], [1, []]);
});

test('a missing binary is reported with its reason, without the path even when it has spaces', async t => {
  const { observe, clock, specs, lines } = rig(t, { binary: '/Private App/some where/victoria-metrics', fake: fakeSpawn() });
  await observe.start();
  await until(() => specs.length > 1, clock, 5000);
  assert.equal(specs[1].problem, '引擎不可用：找不到引擎：victoria-metrics');
  await until(() => lines().length === 1, clock);
  assert.doesNotMatch(lines().join(), /Private App|some where/);
  assert.match(observe.status().reason, /\/Private App\/some where\/victoria-metrics/);
});

test('status tells the engine as it is, whether or not the record could be written or deleted', async t => {
  const { observe, clock, specs, hold, lines } = rig(t, { fake: fakeSpawn({ versionHangs: 9 }) });
  await observe.start();
  hold.reject = true;
  await until(() => specs.length > 2, clock, 1000); // 写了不止一次，都没写成
  assert.match(observe.report().outage?.problem ?? '', /^引擎等待重启：/);
  assert.equal(lines().length, 1);
  hold.reject = false;
  hold.delete = new Promise(resolve => { hold.release = resolve; });
  await until(() => observe.engine.status().state === 'ready' && specs.at(-1) === null, clock, 1000, 2000);
  assert.equal(observe.report().outage, null); // 删除还没返回
  hold.release();
  await until(() => lines().length === 2, clock);
});

test('a version read from the disk or the binary stays out of the record and the log', async t => {
  const cases = [
    { recorded: '/Private App/state/vm', problem: '引擎版本不符：数据目录由另一个引擎版本写入，磁盘格式没有核对过，不打开' },
    { version: '/Private/build', problem: `引擎版本不符：引擎二进制不是本版 observe 钉住的 ${ENGINE_VERSION}，不打开数据目录` },
  ];
  for (const { recorded, version, problem } of cases) await t.test(problem, async t => {
    const { observe, clock, specs, lines } = rig(t, { fake: fakeSpawn({ version }) });
    if (recorded) {
      mkdirSync(dirname(observe.engine.marker), { recursive: true });
      writeFileSync(observe.engine.marker, JSON.stringify({ version: recorded }));
    }
    await observe.start();
    await until(() => specs.length > 1, clock, 5000);
    assert.equal(specs[1].problem, problem);
    await until(() => lines().length === 1, clock);
    assert.doesNotMatch(lines().join(), /Private/);
    assert.ok(observe.status().reason.includes(recorded ?? version), observe.status().reason);
  });
});

test('stop deletes the record, and nothing is written after it', async t => {
  const { observe, clock, specs } = rig(t);
  await observe.start();
  await until(() => specs.length === 2, clock, 1000);
  await observe.stop();
  assert.equal(specs.at(-1), null);
  const written = specs.length;
  clock.advance(OUTAGE_MS * 2);
  await settle();
  assert.equal(specs.length, written);
});

test('a record write or a journal that hangs does not let a pending retry start another probe once stop is asked', async t => {
  const { observe, clock, specs, hold, fake } = rig(t);
  let release;
  hold.put = new Promise(resolve => { release = resolve; });
  await observe.start();
  await until(() => specs.length === 2 && observe.engine.status().state === 'backoff', clock, 1000);
  // 停引擎之前的收尾也挂住：取消重试不能排在它们后面。
  const halt = observe.journal.halt.bind(observe.journal);
  observe.journal.halt = async () => { await hold.put; return halt(); };
  const probes = fake.versions.length, stopping = observe.stop();
  clock.advance(3_600_000);
  await settle();
  const during = fake.versions.length;
  release();
  await stopping;
  assert.deepEqual([during, fake.probesLeft, fake.children.length, specs.at(-1)], [probes, 0, 0, null]);
});

test('a failed write is tried again, and a launch in progress keeps the last reason', async t => {
  t.mock.method(console, 'error', () => {});
  const clock = fakeClock(), writes = [];
  let now = { since: clock.now(), state: 'backoff', summary: '引擎意外退出' }, fail = true;
  const outage = new Outage({ clock, read: () => now, publish: async spec => { if (fail) throw new Error('断了'); writes.push(spec && spec.problem); } });
  clock.advance(OUTAGE_MS);
  await outage.check();
  fail = false;
  await outage.check();
  now = { ...now, state: 'starting', summary: null };
  await outage.check();
  now = { ...now, state: 'failed', summary: '起不来' };
  await outage.check();
  now = { since: null, state: 'ready', summary: null };
  await outage.check();
  assert.deepEqual(writes, ['引擎等待重启：引擎意外退出', '启动失败：起不来', null]);
});

test('what the engine or the system said stays in the reason; the summary has the code and the last part of a path', async t => {
  assert.deepEqual(await locateEngine({ override: '/Private App/x y/vm' }), { reason: '找不到引擎：/Private App/x y/vm', summary: '找不到引擎：vm' });
  const { observe, clock } = rig(t, { fake: fakeSpawn({ crash: true }) });
  await observe.start();
  await until(() => observe.engine.status().state === 'backoff', clock);
  assert.equal(observe.engine.summary, '引擎启动时退出（退出码 1）');
  assert.match(observe.engine.status().reason, /^引擎启动时退出（退出码 1）：./);
});

test('the start is a time a person can read and a page can parse', () => {
  assert.match(localTime(0), /^19(69|70)-\d\d-\d\dT\d\d:\d\d:00[+-]\d\d:\d\d$/);
  assert.equal(Date.parse(localTime(1_700_000_000_000)), 1_700_000_000_000);
});
