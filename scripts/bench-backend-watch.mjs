// One synthetic day, real checkpoint and metrics database. No Coda connection or client data.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initial, MINUTE, observe } from '../plugins/backend-watch/lib/monitor.mjs';
import { feed } from '../plugins/backend-watch/lib/notices.mjs';
import { journal } from '../plugins/backend-watch/lib/journal.mjs';
import { sample } from '../plugins/backend-watch/lib/source.mjs';
import { openStore } from '../plugins/metrics/lib/store.mjs';

const dir = mkdtempSync(join(tmpdir(), 'backend-watch-bench-'));
const target = 'b43514fe-f8c9-41f9-b4a9-88658de64629';
const source = { sourceId: 'source', objectId: 'coda://machines/' + target, name: 'fixture', sourceType: 'backend', intervalSeconds: 60 };
const start = Date.UTC(2026, 0, 1);
const row = i => {
  const from = start + i * MINUTE, to = from + MINUTE, startup = i % 720 < 3;
  const activity = { jobs: 1, turns: 1, runs: [target] };
  const ms = i === 0 || i === 10 ? 2150 : [30, 32, 33].includes(i) ? 1000 : 0;
  const holds = ms ? [{ at: from + 5000, ms, startup, holders: 1, ...activity }] : [];
  return { from, to, lateMs: 0, missed: 0, startedAt: i < 720 ? start : start + 720 * MINUTE,
    revision: i < 720 ? 'abcdef10' : 'abcdef20', build: null, startup,
    cpuPct: 5 + i % 10, rssMB: 500, heapMB: 150, gcMs: 32, gcCount: 2,
    loopMaxMs: ms || 8, loopP99Ms: 5, stallCount: holds.length, longestMs: ms, holds, traces: [], ...activity,
    sessions: { opened: 6, failed: 0, delayed: 0, interrupted: 0, sampled: 6, p95Ms: i < 720 ? 400 : 110, maxMs: 500 },
    http: { requests: 1300, rejected: 0, failed: 0, disconnected: 0, sampled: 1000, p95Ms: 30, maxMs: 320 } };
};

const results = [], times = [], traffic = [], recent = [];
const percentile = (list, p) => Number(list.toSorted((a, b) => a - b)[Math.ceil(list.length * p) - 1].toFixed(3));
const checkpoint = journal(dir);
let now = start, state = initial(target), peak = 0;
const store = openStore({ stateDir: dir, now: () => now });
try {
  const cpu = process.cpuUsage();
  for (let i = 0; i < 1440; i++) {
    const r = row(i);
    recent.push(r);
    if (recent.length > 10) recent.shift();
    now = r.to + 10000;
    const missing = i >= 90 && i < 93;
    const bytes = JSON.stringify(i >= 60 && i < 64 ? { state: 'connection' } :
      { state: 'ok', now, revision: r.revision, build: r.build, startedAt: r.startedAt, minutes: missing ? [] : recent });
    traffic.push(Buffer.byteLength(bytes));
    if (i === 62) state = await checkpoint.load(target);
    const before = performance.now();
    observe(state, JSON.parse(bytes), now, 4);
    await checkpoint.save(state);
    const head = feed(state)[0]?.status.head;
    if (head && head !== results.at(-1)?.cursor) results.push(state.notices.at(-1));
    peak = Math.max(peak, statSync(join(dir, 'watch.json')).size);
    const result = store.ingest(source, sample(state, now).samples);
    assert.equal(result.rejected, 0);
    store.maintain();
    times.push(performance.now() - before);
  }
  const { user, system } = process.cpuUsage(cpu);
  const { sources, budget } = store.storage();
  assert.deepEqual(state.versions.map(v => v.openPeakP95), [110, 400]);
  assert.deepEqual(results.map(n => n.event), Array(4).fill(['opened', 'recovered']).flat());
  assert.equal(budget.overBudget, false);
  console.log(JSON.stringify({ minutes: times.length, incidents: state.incidents.map(i => i.reason),
    messages: results.length, cpuMsPerMinute: (user + system) / 1000 / times.length,
    p50Ms: percentile(times, .5), p95Ms: percentile(times, .95), responseP95Bytes: percentile(traffic, .95),
    maxJournalBytes: peak, series: budget.seriesCount, estimatedBytes: sources[0].estimatedBytes }));
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
