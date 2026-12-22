// 引擎长时间不可用时，「观测」记录里写上原因与开始时间，恢复后清掉；经真实的 Observe 模块与假引擎走一遍。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { newAjv } from '@coda-console/protocol/validate';
import { localTime, Outage, OUTAGE_MS, OUTAGE_POLL_MS, redact } from '../../../plugins/observe/lib/outage.mjs';
import { Observe } from '../../../plugins/observe/main.mjs';
import { fakeClock, fakeCoda, fakeSpawn, stateDir, until } from './fakes.mjs';

const manifest = JSON.parse(readFileSync(new URL('../../../plugins/observe/package.json', import.meta.url), 'utf8'));
const { spec: schema } = manifest.contributes.protocols.find(p => p.name === 'observe/query@1');

function rig(t, { binary = process.execPath, fake = fakeSpawn({ versionHangs: true }) } = {}) {
  const logs = t.mock.method(console, 'error', () => {}).mock, specs = [], clock = fakeClock(), dir = stateDir(t);
  const coda = { ...fakeCoda(dir, fake), put: async (ref, { spec }) => { if (ref.kind === 'observe/query@1') specs.push(spec); return { owner: 'machine-a', id: 'r1' }; } };
  const observe = new Observe(coda, { clock, binary });
  t.after(async () => { await observe.stop(); for (const child of fake.children) child.exit(0); });
  const lines = () => logs.calls.map(c => c.arguments[0]).filter(line => /一直不可用|已恢复/.test(line));
  return { observe, clock, specs, fake, lines };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('an engine that stays down past the limit is written to the record once and cleared when it recovers', async t => {
  const fake = fakeSpawn({ versionHangs: 9 }), { observe, clock, specs, lines } = rig(t, { fake });
  const began = clock.now();
  await observe.start();
  await until(() => clock.now() - began >= OUTAGE_MS - 5_000, clock, 1000);
  assert.deepEqual(specs, [{ name: '观测' }]);
  await until(() => specs.length > 1, clock, 1000);
  const spec = specs[1];
  assert.match(spec.problem, /^引擎等待重启：.*-version 5 秒内没有结束/);
  assert.ok(!spec.problem.includes('/'), spec.problem);
  assert.equal(Date.parse(spec.since), Math.trunc(began / 1000) * 1000);
  const valid = newAjv().compile(schema);
  assert.ok(valid(spec), JSON.stringify(valid.errors));
  assert.equal(lines().length, 1);
  // 一直重试到好：中间内容没变就不再写，就绪当场清掉。
  await until(() => observe.engine.status().state === 'ready', clock, 1000, 2000);
  await until(() => specs.length === 3, clock);
  assert.deepEqual(specs[2], { name: '观测' });
  assert.equal(lines().length, 2);
});

test('an engine that recovers within the limit is never reported', async t => {
  const { observe, clock, specs, lines } = rig(t, { fake: fakeSpawn({ versionHangs: 1 }) });
  await observe.start();
  await until(() => observe.engine.status().state === 'ready', clock, 500);
  clock.advance(OUTAGE_POLL_MS);
  await settle();
  assert.deepEqual([specs.length, lines()], [1, []]);
});

test('a missing binary is reported with its reason, without the path', async t => {
  const { observe, clock, specs } = rig(t, { binary: '/opt/somewhere/victoria-metrics', fake: fakeSpawn() });
  await observe.start();
  await until(() => specs.length > 1, clock, 5000);
  assert.equal(specs[1].problem, '引擎不可用：找不到引擎：victoria-metrics');
});

test('nothing is written after stop', async t => {
  const { observe, clock, specs } = rig(t);
  await observe.start();
  await observe.stop();
  clock.advance(OUTAGE_MS * 2);
  await settle();
  assert.equal(specs.length, 1);
});

test('a failed write is tried again, and a launch in progress keeps the last reason', async t => {
  t.mock.method(console, 'error', () => {});
  const clock = fakeClock(), writes = [];
  let now = { since: clock.now(), state: 'backoff', reason: '引擎意外退出' }, fail = true;
  const outage = new Outage({ clock, read: () => now, publish: async spec => { if (fail) throw new Error('断了'); writes.push(spec.problem); } });
  clock.advance(OUTAGE_MS);
  await outage.check();
  fail = false;
  await outage.check();
  now = { ...now, state: 'starting', reason: null };
  await outage.check();
  now = { ...now, state: 'failed', reason: '起不来' };
  await outage.check();
  now = { since: null, state: 'ready', reason: null };
  await outage.check();
  assert.deepEqual(writes, ['引擎等待重启：引擎意外退出', '启动失败：起不来', undefined]);
});

test('paths and the engine port are left out of what is published', () => {
  assert.equal(redact('读不了 /home/someone/state/vm/engine.json：EACCES'), '读不了 engine.json：EACCES');
  assert.equal(redact('listen tcp4 127.0.0.1:51234: bind'), 'listen tcp4 127.0.0.1: bind');
  assert.match(localTime(0), /^19(69|70)-\d\d-\d\dT\d\d:\d\d:00[+-]\d\d:\d\d$/);
  assert.equal(Date.parse(localTime(1_700_000_000_000)), 1_700_000_000_000);
});
