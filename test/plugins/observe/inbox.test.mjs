import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { definitionProblem, ownedProtocolsProblem } from '@coda-console/protocol/protocol';
import { manifestProblem } from '@coda-console/protocol/validate';
import { COMPLETE } from '../../../plugins/observe/lib/journal.mjs';
import { caller, catalog, LOCAL, manifestOf, MINUTE, report, rig } from './fake-vm.mjs';
import { fakeClock, stateDir } from './fakes.mjs';

const MANIFEST = JSON.parse(readFileSync(new URL('../../../plugins/observe/package.json', import.meta.url), 'utf8'));
const now = Date.now(), T0 = Math.floor(now / MINUTE) * MINUTE - 30 * MINUTE;
const at = n => T0 + n * MINUTE;
const events = (dir, t) => !existsSync(join(dir, 'journal.jsonl')) ? [] : readFileSync(join(dir, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(e => e.t === t);
const code = expected => error => { assert.equal(error.code, expected, error.message); return true; };
const markers = vm => vm.find(COMPLETE).map(s => s.value).sort();

// catchUp：过了重试间隔之后的下一次定时检查。
async function ready(t, options = {}) {
  const clock = fakeClock(now), r = await rig(t, { dir: options.dir ?? stateDir(t), clock, ...options });
  await r.engine.ready('clean');
  return { ...r, catchUp: () => { clock.advance(20_000); return r.journal.tick(); } };
}

test('the manifest defines observe/inbox@1 with a submit group that is not open to sessions or friends', () => {
  assert.equal(manifestProblem(MANIFEST, new URL('../../../plugins/observe/', import.meta.url).pathname), null);
  assert.equal(ownedProtocolsProblem(MANIFEST), null);
  const [inbox] = MANIFEST.contributes.protocols;
  assert.equal(definitionProblem(inbox, { namespace: 'observe', where: inbox.name }), null);
  assert.equal(inbox.name, 'observe/inbox@1');
  assert.equal(inbox.operations.report.safe, undefined);
  assert.deepEqual(inbox.capabilities, {
    submit: { title: inbox.capabilities.submit.title, read: true, operations: ['report'], audiences: { plugin: {} } },
    'submit-report': { title: '上报观测窗口', operations: ['report'], audiences: { owner: {} } },
  });
  const query = MANIFEST.contributes.protocols[1].capabilities;
  assert.deepEqual(Object.keys(query), ['read-range', 'read']);
  assert.deepEqual(query['read-range'], { title: '查询时间范围内的观测数据', operations: ['range'], audiences: { owner: {} } });
  assert.deepEqual(MANIFEST.contributes.protocolImplementations, ['observe/inbox@1', 'observe/query@1', 'observe/outage@1']);
});

test('a window is journaled, written with producer and node labels, read back, and the completeness marker goes last on its own', async t => {
  const dir = stateDir(t);
  const { vm, inbox, journal } = await ready(t, { dir });
  const receipt = await inbox.report(report(at(0)), caller());
  assert.equal(receipt.state, 'written');
  assert.equal(receipt.replay, false);
  assert.equal(receipt.complete, true);
  assert.deepEqual([receipt.producer, receipt.node], ['producer-a', 'n1']);
  const [counter] = vm.find('requests_total');
  assert.deepEqual(counter, { metric: { __name__: 'requests_total', route: 'list', producer: 'producer-a', node: LOCAL.node }, value: 3, ts: at(1) });
  assert.equal(vm.find('queue_depth')[0].ts, at(1));
  assert.deepEqual(vm.find('latency_seconds_bucket').map(s => [s.metric.le, s.value]).sort(), [['+Inf', 5], ['0.1', 1], ['1', 5]]);
  assert.deepEqual(vm.find(COMPLETE).map(s => [s.metric.producer, s.metric.node, s.value, s.ts]), [['producer-a', 'n1', 1, at(1)]]);
  // 业务样本一批，标记单独一批、在最后。
  assert.deepEqual(vm.batches.map(batch => batch.includes(COMPLETE)), [false, true]);
  assert.deepEqual(vm.batches.at(-1), [COMPLETE]);
  assert.equal(events(dir, 'lines')[0].lines.length, 5);
  assert.deepEqual([journal.health.windows, journal.health.samples], [1, 3]);
});

test('the marker is not sent as complete when a histogram bucket did not make it into the engine', async t => {
  const { vm, inbox, catchUp } = await ready(t);
  vm.drop = line => line.metric.le === '1';
  const receipt = await inbox.report(report(at(0)), caller());
  assert.deepEqual([receipt.state, receipt.complete], ['accepted', true]);
  assert.deepEqual(markers(vm), []);
  assert.ok(vm.batches.every(batch => !batch.includes(COMPLETE)));
  vm.drop = null;
  await catchUp();
  assert.deepEqual(markers(vm), [1]);
});

const ios = { machine: LOCAL.machine, source: 'native', device: 'phone', principal: { owner: true, subject: 'owner' } };
const mac = { machine: LOCAL.machine, source: 'native', local: true, principal: ios.principal };

test('native reports require current acceptance and a verified owner, and never take a page as a plugin', async t => {
  const { inbox, vm } = await ready(t);
  const body = report(at(0));
  await assert.rejects(inbox.report(body, ios), code('forbidden'));
  inbox.accepting = true;
  for (const origin of [caller('plugin', { source: 'page', principal: ios.principal }), { ...ios, source: 'page' },
    { ...ios, principal: { owner: false, subject: 'guest' } }, { ...ios, principal: undefined }, { ...mac, principal: { owner: true } }])
    await assert.rejects(inbox.report(body, origin), code('forbidden'));
  assert.deepEqual(vm.samples(), []);
});

test('native clients bind catalogs and windows per node across restart, reject conflicts and enforce labels and budget', async t => {
  const dir = stateDir(t);
  const first = await ready(t, { dir });
  first.inbox.accepting = true;
  const phone = report(at(0)), desktop = report(at(0), { value: 8 });
  desktop.catalog.metrics[0].help = 'Mac 请求数';
  const [a, b] = await Promise.all([first.inbox.report(phone, ios), first.inbox.report(desktop, mac)]);
  assert.deepEqual([a.producer, b.producer, a.state, b.state], ['client', 'client', 'written', 'written']);
  assert.notEqual(a.node, b.node);
  assert.deepEqual(first.vm.find('requests_total', { producer: 'client' }).map(s => [s.metric.node, s.value]).sort(), [[a.node, 3], [b.node, 8]].sort());
  await first.close();
  const { inbox, budget } = await ready(t, { dir });
  inbox.accepting = true;
  const replay = await inbox.report(phone, ios);
  assert.deepEqual([replay.node, replay.replay, replay.samples.accepted], [a.node, true, 0]);
  await assert.rejects(inbox.report(desktop, ios), code('conflict'));
  const conflict = await inbox.report(report(at(0), { value: 9, manifest: false }), ios);
  assert.deepEqual(conflict.rejected.map(r => r.reason), ['conflict']);
  const bad = report(at(1), { manifest: false });
  bad.samples[0].labels.route = 'unknown';
  assert.deepEqual((await inbox.report(bad, ios)).rejected.map(r => r.reason), ['label_value']);
  budget.ok = false;
  await assert.rejects(inbox.report(report(at(2)), ios), code('service_unavailable'));
});

test('identity: only a recognised local plugin may report without native access; self-claims are not taken', async t => {
  const { vm, inbox, journal } = await ready(t);
  const body = report(at(0));
  await assert.rejects(inbox.report(body, { machine: 'machine-b', plugin: 'producer-a' }), code('forbidden'));
  await assert.rejects(inbox.report(body, { machine: LOCAL.machine, parent: { kind: 'coda/thread@1', id: 'x' } }), code('forbidden'));
  await assert.rejects(inbox.report(body, caller('producer-a', { principal: { subject: 'guest', owner: false, grant: 'g', project: 'p' } })), code('forbidden'));
  await assert.rejects(inbox.report(body, { friend: { author: 'a', machine: 'm' }, plugin: 'producer-a' }), code('forbidden'));
  await assert.rejects(inbox.report(body, caller('producer-a', { delegatedFriend: { author: 'a' } })), code('forbidden'));
  await assert.rejects(inbox.report(body, caller('producer-a', { device: 'space:phone' })), code('forbidden'));
  // 报文里自称的生产方：不认（顶层字段不收），标签里冒用系统标签也不收。
  await assert.rejects(inbox.report({ ...body, producer: 'producer-b' }, caller('producer-a')), code('invalid_input'));
  const forged = report(at(0), { manifest: false, samples: [{ metric: 'requests_total', labels: { route: 'list', producer: 'producer-b' }, value: 1 }] });
  const receipt = await inbox.report(forged, caller('producer-a'));
  assert.deepEqual(receipt.rejected.map(r => r.reason), ['label_key']);
  const claimsNode = { ...report(at(2)), catalog: catalog(1, 0, { metrics: [{ name: 'x_total', type: 'counter', unit: '1', help: '', labels: { node: ['n9'] } }] }) };
  await assert.rejects(inbox.report(claimsNode, caller()), error => error.code === 'invalid_input' && /保留名/.test(error.message));
  assert.equal(vm.samples().some(s => s.metric.producer === 'producer-b'), false);
  assert.ok(vm.samples().every(s => s.metric.producer === 'producer-a' && s.metric.node === 'n1'));
  assert.equal(journal.health.rejected.forbidden, 6);
});

test('catalog: same version must keep its content; a new version takes over from its declared window', async t => {
  const { inbox } = await ready(t);
  await inbox.report(report(at(0)), caller());
  const changed = report(at(1));
  changed.catalog.metrics[0].help = '改过的说明';
  await assert.rejects(inbox.report(changed, caller()), error => error.code === 'conflict' && /目录版本 1 已绑定/.test(error.message));
  // 别的生产方同版本号不同内容不受影响：按 (producer, version) 绑定。
  assert.equal((await inbox.report(changed, caller('producer-b'))).state, 'written');
  // 新版本从 at(5) 起生效：它之前的窗口用新版本上报不收，旧版本补报 at(5) 之前的窗口照收，跨进 at(5) 的不收。
  await assert.rejects(inbox.report(report(at(4), { catalogVersion: 2, from: at(5) }), caller()), code('invalid_input'));
  assert.equal((await inbox.report(report(at(5), { catalogVersion: 2, from: at(5) }), caller())).state, 'written');
  assert.equal((await inbox.report(report(at(3)), caller())).state, 'written');
  await assert.rejects(inbox.report({ ...report(at(4)), window: { start: at(4), end: at(5) + 1 } }, caller()), code('conflict'));
  await assert.rejects(inbox.report(report(at(6)), caller()), error => error.code === 'conflict' && /目录版本 2/.test(error.message));
  // 版本只增，生效起点不早于已收窗口的终点。
  await assert.rejects(inbox.report(report(at(7), { catalogVersion: 3, from: at(1) }), caller()), error => error.code === 'conflict' && /生效起点/.test(error.message));
});

test('catalog: before the new version is bound an old window ending past its from is taken and the binding fails; the version number is still free, a later from binds it', async t => {
  const { inbox } = await ready(t);
  await inbox.report(report(at(0)), caller());
  // 新版本 2 从 at(5) 起，还没有绑定；旧版本在切换点之后又报了 [at(5), at(6))：收下。
  assert.equal((await inbox.report(report(at(5)), caller())).state, 'written');
  await assert.rejects(inbox.report(report(at(5), { catalogVersion: 2, from: at(5) }), caller()), error => error.code === 'conflict' && /生效起点/.test(error.message));
  // 绑定失败什么都没写：同一个版本号换一个更晚的 from 就能绑定，不用升版本。
  assert.equal((await inbox.report(report(at(6), { catalogVersion: 2, from: at(6) }), caller())).state, 'written');
});

test('catalog: the same version with only its from moved earlier is refused, and the bound from decides which windows it covers', async t => {
  const dir = stateDir(t);
  const { inbox, close } = await ready(t, { dir });
  await inbox.report(report(at(3), { from: at(3) }), caller());
  await assert.rejects(inbox.report(report(at(1), { from: at(0) }), caller()), error => error.code === 'conflict' && /生效起点（from/.test(error.message));
  // 读回之后照样按持久化的 from 判。
  await close();
  const reopened = await rig(t, { dir });
  await reopened.engine.ready('clean');
  await assert.rejects(reopened.inbox.report(report(at(1), { from: at(0) }), caller()), code('conflict'));
  assert.equal((await reopened.inbox.report(report(at(4), { from: at(3) }), caller())).state, 'written');
});

test('undeclared metrics, label keys and values, bucket bounds, bad values and timestamps are rejected; the window is then incomplete', async t => {
  const { vm, inbox, journal } = await ready(t);
  const samples = [
    { metric: 'requests_total', labels: { route: 'list' }, value: 1 },
    { metric: 'unknown_total', value: 1 },
    { metric: 'requests_total', labels: { route: 'list', extra: 'x' }, value: 1 },
    { metric: 'requests_total', labels: { route: 'delete' }, value: 1 },
    { metric: 'requests_total', labels: {}, value: 1 },
    { metric: 'latency_seconds', buckets: [0.1, 2], counts: [1, 1, 1] },
    { metric: 'requests_total', labels: { route: 'read' }, value: Number.NaN },
    { metric: 'requests_total', labels: { route: 'other' }, value: -1 },
    { metric: 'queue_depth', value: Infinity, observedAt: at(1) },
    { metric: 'queue_depth', value: 1, observedAt: at(0) },
    { metric: 'requests_total', labels: { route: 'list' }, value: 1 },
  ];
  const receipt = await inbox.report({ ...report(at(0), { samples }), manifest: manifestOf(samples.slice(0, 1)) }, caller());
  assert.deepEqual(receipt.rejected.map(r => [r.index, r.reason]), [
    [1, 'metric'], [2, 'label_key'], [3, 'label_value'], [4, 'label_missing'], [5, 'buckets'],
    [6, 'value'], [7, 'value'], [8, 'value'], [9, 'timestamp'], [10, 'duplicate'],
  ]);
  // 清单里的那一条收下了，但有拒收，窗口不完整。
  assert.equal(receipt.complete, false);
  assert.deepEqual(receipt.samples, { received: 11, accepted: 1, duplicates: 0 });
  assert.deepEqual(markers(vm), [0]);
  assert.equal(vm.find('requests_total').length, 1);
  assert.equal(journal.health.rejected.value, 3);
  // 窗口时间越界整份不收：终点在补报期限之前，或晚于现在太多。
  await assert.rejects(inbox.report(report(now - 25 * 3_600_000), caller()), code('invalid_input'));
  await assert.rejects(inbox.report(report(now + 10 * MINUTE), caller()), code('invalid_input'));
});

test('completeness is checked item by item against the manifest; explicit zeros count, nothing outside it is assumed', async t => {
  const { vm, inbox } = await ready(t);
  const zero = [{ metric: 'requests_total', labels: { route: 'read' }, value: 0 }];
  // 显式的 0 列进清单、也报了：完整。
  assert.equal((await inbox.report(report(at(0), { samples: zero }), caller())).complete, true);
  // 清单里有、样本里没有：不完整。
  const missing = { ...report(at(1), { samples: zero }), manifest: [...manifestOf(zero), { metric: 'requests_total', labels: { route: 'list' }, value: 0 }] };
  assert.equal((await inbox.report(missing, caller())).complete, false);
  // 清单的值与收下的样本对不上：不完整。
  assert.equal((await inbox.report({ ...report(at(2), { samples: zero }), manifest: [{ ...manifestOf(zero)[0], value: 1 }] }, caller())).complete, false);
  // 没带清单：不完整，清单以外的序列不推断为 0。
  assert.equal((await inbox.report(report(at(3), { samples: zero, manifest: false }), caller())).complete, false);
  // 样本与清单都是空的：不能标完整。
  assert.equal((await inbox.report({ ...report(at(4), { samples: [] }), manifest: [] }, caller())).complete, false);
  assert.deepEqual(markers(vm), [0, 0, 0, 0, 1]);
  // 清单里写了目录没有的指标：清单不合规，整份不收。
  await assert.rejects(inbox.report({ ...report(at(5)), manifest: [{ metric: 'unknown_total', value: 0 }] }, caller()), code('invalid_input'));
});

test('idempotency is per sample key: a resend of A plus a new B in the same window takes B', async t => {
  const { vm, inbox, journal } = await ready(t);
  const a = { metric: 'requests_total', labels: { route: 'list' }, value: 3 }, b = { metric: 'requests_total', labels: { route: 'read' }, value: 4 };
  const first = await inbox.report(report(at(0), { samples: [a], manifest: false }), caller());
  assert.deepEqual(first.samples, { received: 1, accepted: 1, duplicates: 0 });
  const second = await inbox.report(report(at(0), { samples: [a, b], manifest: false }), caller());
  assert.deepEqual([second.replay, second.state, second.rejected], [false, 'written', []]);
  assert.deepEqual(second.samples, { received: 2, accepted: 1, duplicates: 1 });
  assert.deepEqual(vm.find('requests_total').map(s => [s.metric.route, s.value]).sort(), [['list', 3], ['read', 4]]);
  // 同键异值只拒这一条，同一份里的新键照收。
  const c = { metric: 'queue_depth', value: 1, observedAt: at(1) };
  const third = await inbox.report(report(at(0), { samples: [{ ...a, value: 9 }, c], manifest: false }), caller());
  assert.deepEqual(third.rejected.map(r => [r.index, r.reason]), [[0, 'conflict']]);
  assert.deepEqual(third.samples, { received: 2, accepted: 1, duplicates: 0 });
  assert.deepEqual(vm.find('requests_total', { route: 'list' }).map(s => s.value), [3]);
  assert.equal(vm.find('queue_depth').length, 1);
  assert.deepEqual([journal.health.conflicts, journal.health.windows], [1, 1]);
});

test('a conflict that arrives before the marker is first published leaves the window incomplete; one after it is published does not', async t => {
  const { vm, inbox, catchUp } = await ready(t);
  vm.fail = 500;
  const first = await inbox.report(report(at(0), { value: 5 }), caller());
  assert.deepEqual([first.state, first.complete], ['accepted', true]);
  const second = await inbox.report(report(at(0), { value: 9 }), caller());
  assert.deepEqual(second.rejected.map(r => r.reason), ['manifest_conflict', 'conflict']);
  assert.equal(second.complete, false);
  vm.fail = null;
  await catchUp();
  assert.deepEqual(markers(vm), [0]);
  assert.deepEqual(vm.find('requests_total').map(s => s.value), [5]);
  // 标记已按 1 发布之后的冲突：只拒那一条，已存的不变，窗口仍完整。
  assert.equal((await inbox.report(report(at(1), { value: 5 }), caller())).state, 'written');
  const late = await inbox.report(report(at(1), { value: 9 }), caller());
  assert.deepEqual([late.complete, late.state, late.rejected.map(r => r.reason)], [true, 'written', ['manifest_conflict', 'conflict']]);
  assert.deepEqual(markers(vm), [0, 1]);
  assert.deepEqual(vm.find('requests_total').map(s => s.value).sort(), [5, 5]);
});

test('concurrent reports of one window with different values: the first value stays and the other sample is a conflict', async t => {
  const { vm, inbox, journal } = await ready(t);
  const [first, second] = await Promise.all([inbox.report(report(at(0), { value: 5 }), caller()), inbox.report(report(at(0), { value: 9 }), caller())]);
  assert.deepEqual(first.rejected, []);
  assert.deepEqual(second.rejected.map(r => [r.index, r.reason]), [[null, 'manifest_conflict'], [0, 'conflict']]);
  assert.deepEqual(second.samples, { received: 3, accepted: 0, duplicates: 2 });
  assert.deepEqual(vm.find('requests_total').map(s => s.value), [5]);
  assert.equal(journal.health.conflicts, 1);
  // 与已收窗口重叠的窗口整份是冲突。
  await assert.rejects(inbox.report({ ...report(at(0)), window: { start: at(0) + 1000, end: at(1) + 1000 } }, caller()), code('conflict'));
});

test('duplicates and out-of-order windows: a resend is a replay, order does not matter, nothing is counted twice', async t => {
  const dir = stateDir(t);
  const { vm, inbox, journal } = await ready(t, { dir });
  await inbox.report(report(at(3), { value: 1 }), caller());
  await inbox.report(report(at(1), { value: 2 }), caller());
  const shuffled = report(at(1), { value: 2 });
  shuffled.samples.reverse();
  shuffled.manifest.reverse();
  shuffled.catalog.metrics.reverse();
  const again = await inbox.report(shuffled, caller());
  assert.equal(again.replay, true);
  assert.equal(again.state, 'written');
  assert.deepEqual(vm.find('requests_total').map(s => [s.ts, s.value]).sort(), [[at(2), 2], [at(4), 1]]);
  assert.equal(events(dir, 'window').length, 2);
  assert.equal(events(dir, 'lines').length, 2);
  assert.deepEqual([journal.health.duplicates, journal.health.windows], [3, 2]);
});

test('a lost or failed receipt is retried with the same window: accepted first, written once the engine takes it', async t => {
  const dir = stateDir(t);
  const { vm, engine, inbox, close, catchUp } = await ready(t, { dir });
  vm.fail = 500;
  const first = await inbox.report(report(at(0)), caller());
  assert.equal(first.state, 'accepted');
  assert.equal(events(dir, 'window').length, 1);
  assert.equal(vm.samples().length, 0);
  const retry = await inbox.report(report(at(0)), caller());
  assert.deepEqual([retry.state, retry.replay], ['accepted', true]);
  vm.fail = null;
  await catchUp();
  assert.equal(vm.find('requests_total').length, 1);
  const last = await inbox.report(report(at(0)), caller());
  assert.deepEqual([last.state, last.replay], ['written', true]);
  // 换一个账本读回同一目录：已收的样本仍判重放，同键异值仍是冲突。
  await close();
  const reopened = await rig(t, { dir, vm, engine });
  assert.equal((await reopened.inbox.report(report(at(0)), caller())).replay, true);
  assert.deepEqual((await reopened.inbox.report(report(at(0), { value: 4 }), caller())).rejected.map(r => r.reason), ['manifest_conflict', 'conflict']);
});

test('an import that answers 204 but silently drops a line is not taken as written', async t => {
  const { vm, inbox, journal, catchUp } = await ready(t);
  vm.drop = line => line.metric.__name__ === 'queue_depth';
  const receipt = await inbox.report(report(at(0)), caller());
  assert.equal(receipt.state, 'accepted');
  assert.equal(journal.status().pending, 1);
  vm.drop = null;
  await catchUp();
  assert.equal(journal.status().pending, 0);
});

test('while the budget pauses ingestion or the engine is not ready, new windows are refused and nothing is journaled', async t => {
  const dir = stateDir(t);
  const { engine, inbox, budget, journal } = await ready(t, { dir, budget: { ok: false } });
  await assert.rejects(inbox.report(report(at(0)), caller()), error => error.code === 'service_unavailable' && /暂停入库/.test(error.message) && error.retryAfterMs > 0);
  assert.deepEqual(events(dir, 'window'), []);
  budget.ok = true;
  engine.down();
  await assert.rejects(inbox.report(report(at(0)), caller()), error => error.code === 'service_unavailable' && /引擎/.test(error.message));
  assert.deepEqual(events(dir, 'window'), []);
  assert.deepEqual(journal.health.rejected, { paused: 1, engine: 1 });
});
