import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { activate, deactivate, Watch } from '../../plugins/backend-watch/main.mjs';
import { observe, initial, MINUTE } from '../../plugins/backend-watch/lib/monitor.mjs';
import { readNotices, feed, SESSION } from '../../plugins/backend-watch/lib/notices.mjs';
import { journal } from '../../plugins/backend-watch/lib/journal.mjs';
import { probe } from '../../plugins/backend-watch/lib/probe.mjs';
import { sample } from '../../plugins/backend-watch/lib/source.mjs';
import { history } from '../../plugins/backend-watch/view/history.mjs';
import { openStore } from '../../plugins/metrics/lib/store.mjs';
import { pointProblem } from '@coda-console/protocol/validate';
import manifest from '../../plugins/backend-watch/package.json' with { type: 'json' };
import metrics from '../../plugins/metrics/package.json' with { type: 'json' };

const target = 'c6297821-df4a-4405-9402-983a43a97006';
const T = Date.UTC(2026, 0, 1), minute = n => T + n * MINUTE, revision = '12345678';
const empty = { opened: 0, failed: 0, interrupted: 0, delayed: 0, sampled: 0, p95Ms: null, maxMs: null };
const activity = { jobs: 2, turns: 0, runs: [target] };
const hold = (at, ms, startup = false) => ({ at, ms, startup, holders: 1, ...activity });
function row(n, holds = [], extras = {}) {
  return { revision, build: null, startedAt: minute(-10), from: minute(n - 1), to: minute(n), missed: 0, lateMs: 0,
    startup: false, loopP99Ms: 4, loopMaxMs: 6, cpuPct: 17, rssMB: 200, heapMB: 100, gcMs: 1.5, gcCount: 1, ...activity,
    http: { requests: 7, rejected: 1, failed: 1, disconnected: 0, sampled: 6, p95Ms: 12, maxMs: 12 }, sessions: empty, holds,
    stallCount: holds.length, longestMs: Math.max(0, ...holds.map(h => h.ms)), traces: [], ...extras };
}
function reply(n, rows, extras) {
  const last = rows.at(-1) ?? row(n);
  return { state: 'ok', now: minute(n) + 3000, startedAt: last.startedAt, revision: last.revision, build: last.build, minutes: rows, ...extras };
}
const send = (s, n, rows = [row(n)], extras) => observe(s, reply(n, rows, extras), minute(n) + 3100, 100);
const fail = (s, n, state = 'timeout') => observe(s, { state }, minute(n) + 3100, 100);
const events = s => s.notices.map(n => n.event);
function dir(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'watch-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return stateDir;
}

test('strict two-second threshold, real sliding window, late delivery, no repeat on replay, five clean minutes', () => {
  for (const delta of [0, 1]) {
    const s = initial(target), time = minute(1) - 10000;
    send(s, 1, [row(1, [hold(time, 2000)])]);
    send(s, 2, [row(2, [hold(minute(2) - 3000, 1000)])]);
    send(s, 3); send(s, 4); send(s, 5);
    const last = hold(time + 5 * MINUTE - delta, 1000);
    send(s, 6, [row(6, [last])]);
    assert.equal(s.incidents.length, delta, 'the left edge of a five-minute window is excluded');
    if (!delta) continue;
    assert.equal(s.incidents[0].reason, 'repeated');
    send(s, 7, [row(6, [last]), row(7, [hold(minute(6) - 2500, 2001)])]);
    assert.equal(s.versions[0].stalls, 4);
    for (let i = 8; i < 12; ++i) send(s, i);
    assert.deepEqual(events(s), ['opened']);
    send(s, 12);
    assert.deepEqual(events(s), ['opened', 'recovered']);
  }
});

test('startup, restart, missing vs unavailable, cooldown and independent probe recovery need fresh measurements', () => {
  const s = initial(target);
  send(s, 1, [row(1, [hold(T, 3800, true)], { startup: true })]);
  assert.equal(s.state, 'startup');
  send(s, 2, [row(2, [hold(minute(1), 1000), hold(minute(1) + 3000, 1000)])]);
  send(s, 3, [row(2)], { startedAt: minute(3) });
  assert.equal(s.state, 'startup');
  send(s, 7, [row(7, [hold(minute(6), 1100)], { startedAt: minute(3) })]);
  assert.deepEqual(events(s), []);
  send(s, 8, []);
  assert.equal(s.state, 'missing');
  fail(s, 9); fail(s, 10, 'connection');
  assert.equal(s.incidents[0].reason, 'connection');
  for (let i = 11; i < 40; ++i) fail(s, i);
  assert.deepEqual(events(s), ['opened']);
  fail(s, 40, 'backend_timeout');
  assert.deepEqual(events(s), ['opened', 'ongoing']);
  send(s, 41, [row(41, [], { startup: true })]);
  send(s, 42);
  send(s, 43, [row(42)]);
  assert.equal(s.incidents[0].recovered, undefined);
  send(s, 44);
  assert.deepEqual(events(s), ['opened', 'ongoing', 'recovered']);
  assert.equal(s.incidents[0].reason, 'backend_timeout');
});

test('gaps in probe schedule reset failure streaks; observer faults and stale data do not imply healthy service', () => {
  const s = initial(target);
  fail(s, 1); fail(s, 2); fail(s, 6, 'observer');
  assert.equal(s.gapAt, minute(6) + 3100);
  assert.equal(s.failures, 1);
  assert.deepEqual(events(s), []);
  send(s, 7, [row(5)]);
  assert.equal(s.state, 'missing');
  send(s, 8, [], { now: minute(12) });
  assert.equal(s.state, 'clock');
  assert.equal(s.incidents[0].reason, 'clock');
  send(s, 9, [row(9, [], { loopMaxMs: null })]);
  send(s, 10, [row(10, [], { missed: 1 })]);
  assert.equal(s.state, 'missing');
  assert.equal(s.successes, 0);
  assert.equal(sample(s, minute(14)).samples.length, 0);
});

test('versions separate startup, lost minutes, repeated builds, restarts and rollbacks', () => {
  const s = initial(target);
  const one = { build: '20260418015601-12345678-0123456789ab' };
  const two = { build: '20260418015602-12345678-0123456789ab' };
  const success = { ...empty, opened: 1, failed: 2, sampled: 1, p95Ms: 42, maxMs: 42 };
  send(s, 1, [row(1, [], { ...one, startup: true })]);
  send(s, 2, [row(2, [], { ...one, sessions: success })]);
  send(s, 4, [row(4, [], { ...one, loopMaxMs: null })]);
  send(s, 5, [row(5, [], two)]);
  send(s, 6, [row(6, [], one)]);
  assert.deepEqual(s.versions.map(v => v.build), [one.build, two.build, one.build]);
  const [a, , b] = s.versions;
  assert.deepEqual([b.startup, b.steady, b.missing, b.http, b.failed, b.opened, b.openFailed, b.openPeakP95], [1, 1, 2, 7, 1, 1, 2, 42]);
  assert.equal(a.openPeakP95, null);
  for (const i of [7, 8]) send(s, i, [row(i, [], { revision: null, startedAt: minute(i - 1) })]);
  assert.equal(s.versions.length, 5);
});

test('retains bounded pre/post evidence, filters untrusted fields, never recovers on a gap', () => {
  const s = initial(target);
  for (let i = 1; i <= 7; i++) send(s, i);
  const at = minute(7) + 20000;
  send(s, 8, [row(8, [hold(at, 2001)])]);
  send(s, 9, [row(9, [], { traces: [{ at: at + 1, frames: ['chunk.js:10:13'] }] })]);
  const incident = s.incidents[0];
  assert.deepEqual(incident.frames, ['chunk.js:10:13']);
  assert.deepEqual(incident.runs, [target]);
  assert.equal(incident.holders, 1);
  const privateData = '/private/not-for-report';
  for (const [i, fields] of [
    [10, { traces: [{ at, frames: [privateData] }] }], [11, { sessions: { ...empty, text: privateData } }],
    [12, { runs: [privateData] }], [13, { path: privateData }], [14, { http: { ...row(14).http, data: privateData } }]
  ]) {
    send(s, i, [row(i, [], fields)]);
    assert.equal(s.state, 'missing');
  }
  assert.ok(!JSON.stringify(s).includes(privateData));
  send(s, 15);
  assert.equal(incident.recovered, undefined);
  for (let i = 16; i <= 30; i++) send(s, i);
  assert.ok(incident.recovered);
  assert.ok(incident.evidence.some(r => r.at < at));
  assert.ok(incident.evidence.some(r => r.at > at));
  assert.ok(incident.evidence.every(r => r.at < minute(27)));
  assert.ok(incident.evidence.length <= 24 && incident.checks.length <= 24);
  send(s, 11000);
  assert.deepEqual(s.incidents, []);
  assert.deepEqual(feed(s), []);
});

test('one bounded read-only feed per target, stable cursors and dedup across restarts', async t => {
  const base = dir(t), store = journal(base);
  let s = await store.load(target);
  assert.deepEqual(feed(s), []);
  const r = row(1, [hold(T, 3050)]);
  send(s, 1, [r]);
  await store.save(s);
  const posted = feed(s);
  assert.equal(posted[0].status.notify, true);
  s = await store.load(target);
  send(s, 2, [r, row(2)]);
  assert.deepEqual(feed(s), posted);
  for (let i = 3; i < 7; ++i) send(s, i);
  const all = readNotices(s, {});
  assert.equal(all.messages.length, 2);
  assert.match(all.messages[0].text, /3050/);
  assert.match(all.messages[1].text, /恢复/);
  assert.equal(all.cursor, feed(s)[0].status.head);
  assert.equal(readNotices(s, { before: all.cursor }).messages[0].cursor, posted[0].status.head);
  assert.deepEqual(readNotices(s, { after: posted[0].status.head, limit: 1 }).messages, all.messages.slice(1));
  assert.equal(statSync(join(base, 'watch.json')).mode & 0o777, 0o600);
  assert.deepEqual(await store.load('other'), initial('other'));
});

test('probe only trusts the selected owner and distinguishes confirmation from ambiguous timeout', async () => {
  const source = { plugin: 'diagnostics', owner: target, id: 'ok', spec: { name: 'host' } };
  const api = { list: async () => [{ ...source, plugin: 'other', id: 'no' }, { ...source, owner: 'elsewhere', id: 'no' }, source],
    query: async (ref, operation, input) => {
      assert.deepEqual([ref, operation, input], [{ kind: 'diagnostics/backend@1', id: 'ok' }, 'minutes', {}]);
      return { state: 'backend_timeout' };
    },
    get: async () => ({ status: { offline: false } }) };
  const result = async () => (await probe(api, target, new AbortController().signal)).state;
  assert.equal(await result(), 'backend_timeout');
  for (const [code, expected] of [['forbidden', 'denied'], ['peer_offline', 'unknown'], ['timeout', 'timeout'], ['other', 'unknown']]) {
    api.query = async () => { throw Object.assign(new Error('private'), { code }); };
    assert.equal(await result(), expected);
  }
  api.get = async () => ({ status: { offline: true } });
  api.list = async () => [];
  assert.equal(await result(), 'connection');
  api.list = async () => { throw new Error('local'); };
  assert.equal(await result(), 'observer');
});

test('metrics accepts real samples, replays count once and absent latency has no value', async t => {
  const state = initial(target), at = minute(3);
  send(state, 1); send(state, 2, [row(2, [], { sessions: { ...empty, failed: 1 } })]);
  const batch = sample(state, at);
  const schema = metrics.contributes.protocols.find(p => p.name === 'metrics/source@1').operations.sample.result;
  assert.equal(pointProblem(schema, batch, 'sample'), null);
  assert.ok(!batch.samples.some(s => s.seriesId === 'session.p95'));
  const store = openStore({ stateDir: dir(t), now: () => at });
  t.after(() => store.close());
  const source = { sourceId: 'watch', name: 'target', objectId: 'coda://machines/' + target, sourceType: 'backend', intervalSeconds: 60 };
  assert.equal(store.ingest(source, batch.samples).accepted, batch.samples.length);
  assert.equal(store.ingest(source, batch.samples).duplicates, batch.samples.length);
  const values = store.range({ seriesIds: ['watch/session.failed', 'watch/http.requests'], from: T, to: at });
  assert.deepEqual(values.series.map(v => v.stats.sum), [1, 14]);
  const reader = {
    list: async () => [{ id: 'storage' }],
    query: async (ref, op, input, opts) => {
      assert.deepEqual([ref.id, opts.machine], ['storage', 'observer']);
      return store[op](input);
    }
  };
  const cpu = await history(reader, 'observer', 'watch', state.versions[0], 'cpu');
  assert.deepEqual(cpu.bins.map(b => b.peak), [17, 17]);
  const previous = await history(reader, 'observer', 'watch', { from: minute(1), to: minute(2) }, 'cpu');
  assert.equal(previous.bins[0].samples, 1);
  assert.equal(await history(reader, 'observer', 'watch', state.versions[0], 'session.p95'), null);
});

test('a history roll-up touching another deployment cannot supply the trend', async () => {
  const periods = { from: T, to: minute(5) };
  const reader = {
    list: async () => [{ id: 'storage' }],
    query: async (_, op) => op === 'describe'
      ? { series: [{ seriesId: 's', sourceId: 'watch', sourceSeriesId: 'cpu' }] }
      : { series: [{ seriesId: 's', resolution: '1m', stepMs: MINUTE, unit: '%', points: [
        { at: T, max: 999, count: 2 }, { at: minute(2), max: 27, count: 1 }, { at: minute(5), max: 900, count: 2 }
      ] }] }
  };
  const result = await history(reader, 'observer', 'watch', periods, 'cpu');
  assert.deepEqual(result.bins.flatMap(b => b.samples ? [b.peak] : []), [27]);
});

function setup(t, now = { value: minute(1) + 3100 }) {
  const handlers = new Map(), published = new Map(), saves = [];
  const api = {
    settings: { get: () => ({ 'backend-watch.target': 'coda://machines/' + target }), onChange: fn => { api.change = fn; } },
    list: async () => [{ plugin: 'diagnostics', id: 'source', owner: target, spec: { name: 'monitored' } }],
    query: async () => reply(1, [row(1, [hold(T, 2500)])]),
    handle: (kind, op, fn) => handlers.set(op, input => fn(input, { record: { key: target } })),
    error: (code, message, extra) => Object.assign(new Error(message), { code, ...extra }),
    replace: async (kind, records) => {
      published.set(kind, records);
      return records.map(record => ({ ...record, id: 'watch' }));
    }
  };
  const storage = { load: async id => initial(id), save: async s => saves.push(structuredClone(s)), clear: async () => {} };
  const watch = new Watch(api, storage, () => now.value);
  watch.schedule = (signal, due) => { api.turn = () => watch.poll(signal, due); };
  t.after(() => watch.stop());
  return { api, watch, handlers, published, saves, now, storage };
}

test('switching the target or disabling while a probe is pending cannot publish old results', async t => {
  const { api, handlers, published, watch, saves } = setup(t);
  await watch.start();
  assert.deepEqual(published.get(SESSION), []);
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  api.query = async () => { started.resolve(); return reply.promise; };
  const poll = api.turn();
  await started.promise;
  api.change({});
  await watch.serial;
  reply.resolve({ state: 'unavailable' });
  await poll;
  assert.equal(saves.length, 0);
  for (const entries of published.values()) assert.deepEqual(entries, []);
  assert.throws(() => handlers.get('report')(), { code: 'unavailable' });
});

test('real incident log, read-only notice and source are the same snapshot; a late observer admits uncertainty', async t => {
  const { api, watch, handlers, published, saves, now } = setup(t);
  await watch.start();
  await api.turn();
  const read = handlers.get('report'), state = read();
  assert.equal(state.alerts, 'enabled');
  assert.deepEqual([state.targetName, state.sourceId], ['monitored', 'watch']);
  assert.equal(saves.length, 1);
  assert.equal(published.get(SESSION)[0].status.head, handlers.get('read')({}).cursor);
  assert.throws(() => handlers.get('post')({}), { code: 'forbidden', effects: 'none' });
  assert.equal(handlers.get('sample')().samples.find(s => s.seriesId === 'stall.max').value, 2500);
  now.value = minute(2) + 3100;
  await api.turn();
  assert.equal(read().state, 'observer');
  assert.equal(handlers.get('read')({}).messages.length, 1);
});

test('failed publication retries the same head without replaying notifications or erasing evidence', async t => {
  const { api, watch, handlers, now } = setup(t);
  await watch.start();
  const contents = [];
  api.replace = async (_, records) => {
    contents.push(records[0].status.head);
    if (contents.length === 1) throw new Error('offline');
  };
  await assert.rejects(api.turn(), /offline/);
  assert.equal(handlers.get('report')().alerts, 'pending');
  const turn = n => {
    now.value = minute(n) + 3100;
    api.query = async () => reply(n, [row(n)]);
    return watch.poll(watch.stopper.signal, now.value);
  };
  await turn(2);
  await turn(3);
  assert.deepEqual(contents, [handlers.get('read')({}).cursor, handlers.get('read')({}).cursor]);
  assert.equal(handlers.get('report')().alerts, 'enabled');
  assert.equal(handlers.get('read')({}).messages.length, 1);
});

test('continued flapping cannot grow the journal or lose an open incident', () => {
  const state = initial(target);
  for (let i = 1; i <= 500; ++i) {
    if (i % 5 >= 2) fail(state, i, 'connection');
    else send(state, i, [row(i, [hold(minute(i - 1), 2300)])]);
  }
  assert.equal(state.incidents.length, 16);
  assert.equal(state.incidents.filter(i => i.kind === 'stall' && !i.recovered).length, 1);
  assert.equal(state.notices.length, 64);
  assert.ok(Buffer.byteLength(JSON.stringify(state)) < 1024 * 1024);
  assert.equal(readNotices(state, { after: '1', limit: 10 }).messages.length, 10);
  assert.equal(readNotices(state, { before: '1' }).messages.length, 0);
});

test('disabling clears stored incidents, restarting prunes expired evidence before republishing', async t => {
  const { api, watch, published, now } = setup(t);
  const store = watch.store = journal(dir(t));
  await watch.start();
  await api.turn();
  const first = published.get(SESSION)[0].status.head;
  const old = await store.load(target, now.value + 8 * 86400000);
  assert.deepEqual([old.probes, old.minutes, old.notices, old.incidents[0].runs, old.incidents[0].evidence], [[], [], [], [], []]);
  api.change({});
  await watch.serial;
  assert.deepEqual(await store.load(target), initial(target));
  assert.deepEqual(published.get(SESSION), []);
  now.value = minute(4) + 3100;
  api.query = async () => reply(4, [row(4, [hold(minute(3), 2730)])]);
  api.change(api.settings.get());
  await watch.serial;
  await api.turn();
  assert.notEqual(published.get(SESSION)[0].status.head, first);
});

test('an unavailable feed on startup does not stop monitoring or lose an active incident', async t => {
  const { api, watch, handlers, published, storage } = setup(t);
  const saved = initial(target);
  send(saved, 1, [row(1, [hold(T, 3001)])]);
  storage.load = async () => saved;
  const replace = api.replace;
  let blocked = true;
  api.replace = async (kind, rows) => {
    if (kind === SESSION && blocked) { blocked = false; throw new Error('feed unavailable'); }
    return replace(kind, rows);
  };
  await watch.start();
  assert.equal(handlers.get('report')().alerts, 'pending');
  await api.turn();
  assert.equal(handlers.get('report')().alerts, 'enabled');
  assert.equal(published.get(SESSION)[0].status.head, saved.notices[0].cursor);
  assert.equal(saved.notices.length, 1);
});

test('an unreadable checkpoint lets the observer keep probing in memory without overwriting evidence', async t => {
  for (const saved of ['{"v":1,', '{"v":2}']) {
    const { api, watch, handlers, published } = setup(t);
    const root = dir(t), file = join(root, 'watch.json');
    watch.store = journal(root);
    writeFileSync(file, saved);
    await watch.start();
    await api.turn();
    const report = handlers.get('report');
    assert.equal(report().storageError, 'read');
    assert.equal(report().probes.length, 1);
    assert.equal(published.get(SESSION)[0].status.head, handlers.get('read')({}).cursor);
    assert.equal(readFileSync(file, 'utf8'), saved);
    api.change({});
    await watch.serial;
    api.change(api.settings.get());
    await watch.serial;
    await api.turn();
    assert.equal(report().storageError, null);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).probes.length, 1);
  }
});

test('a failed save does not delay alerts and the next save includes the missing observation', async t => {
  const { api, watch, handlers, published, storage, saves, now } = setup(t);
  const save = storage.save;
  storage.save = async () => { throw new Error('disk full'); };
  await watch.start();
  await api.turn();
  const report = handlers.get('report');
  assert.equal(report().storageError, 'write');
  assert.equal(published.get(SESSION)[0].status.head, handlers.get('read')({}).cursor);
  storage.save = save;
  now.value = minute(2) + 3100;
  watch.schedule(watch.stopper.signal, now.value);
  api.query = async () => reply(2, [row(2)]);
  await api.turn();
  assert.equal(report().storageError, null);
  assert.equal(saves[0].probes.length, 2);
  assert.deepEqual(events(saves[0]), ['opened']);
});

test('after losing contact the last ten windows can be backfilled without losing the two builds or duplicating points', t => {
  const s = initial(target);
  send(s, 1);
  for (let i = 2; i <= 9; ++i) fail(s, i, 'connection');
  const missing = sample(s, minute(9) + 4000).samples;
  assert.equal(missing.find(point => point.seriesId === 'probe.failed').value, 1);
  assert.ok(!missing.some(point => point.seriesId === 'probe.missing'));
  const backfill = Array.from({ length: 10 }, (_, i) => i < 4 ? row(i + 1) :
    row(i + 1, [], { revision: '87654321', startedAt: minute(4), startup: i < 7 }));
  send(s, 10, backfill);
  const replay = sample(s, minute(10) + 3500);
  assert.equal(replay.samples.filter(v => v.seriesId === 'http.requests').length, 10);
  assert.deepEqual(s.versions.map(v => [v.revision, v.steady, v.startup, v.failed, v.rejected]),
    [['87654321', 3, 3, 3, 3], [revision, 4, 0, 4, 4]]);
  const store = openStore({ stateDir: dir(t), now: () => minute(11) });
  t.after(() => store.close());
  const source = { sourceId: 'observer', name: 'test', objectId: 'coda://machines/' + target, sourceType: 'backend', intervalSeconds: 60 };
  assert.equal(store.ingest(source, replay.samples).accepted, replay.samples.length);
  assert.equal(store.ingest(source, replay.samples).duplicates, replay.samples.length);
  assert.deepEqual(events(s), ['opened']);
  send(s, 11, [...backfill.slice(1), row(11, [], { revision: '87654321', startedAt: minute(4) })]);
  assert.deepEqual(events(s), ['opened', 'recovered']);
  assert.equal(s.versions[0].steady, 4);
});

// 宿主打开带 main 的插件视图时，只认模块登记过的，没登记就以 view_failed 拒绝。
test('every view the manifest declares is registered before settings arrive, once, and released on stop', async t => {
  const open = new Map(), settings = Promise.withResolvers();
  const coda = {
    plugin: { state: dir(t) }, handle() {}, replace: async () => [],
    settings: { get: () => settings.promise, onChange: () => ({ dispose() {} }) },
    views: { register(id, provider) {
      assert.ok(!open.has(id), `${id} is registered once`);
      open.set(id, provider);
      return { dispose: () => open.delete(id) };
    } },
  };
  t.after(deactivate);
  const started = activate(coda);
  assert.deepEqual([...open.keys()], manifest.contributes.views.map(view => view.id));
  for (const provider of open.values()) assert.doesNotThrow(() => provider.open({}));
  settings.resolve({});
  await started;
  deactivate();
  assert.deepEqual([...open.keys()], []);
});
