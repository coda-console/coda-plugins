// 真实引擎上的查询：本机有 VictoriaMetrics 二进制才跑（同 engine-real.test.mjs），没有就跳过。
// 预置 P95、补报后重查、尾点三项，用与假 VM（query.test.mjs）同一份输入与预期（query-fixtures.mjs），两边结果必须一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn as spawnChild } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Observe } from '../../../plugins/observe/main.mjs';
import { Engine, locateEngine } from '../../../plugins/observe/lib/engine.mjs';
import { Inbox } from '../../../plugins/observe/lib/inbox.mjs';
import { Journal } from '../../../plugins/observe/lib/journal.mjs';
import { LATENCY_OFFSET_MS, Query } from '../../../plugins/observe/lib/query.mjs';
import { VmWriter } from '../../../plugins/observe/lib/vm.mjs';
import { MINUTE } from './fake-vm.mjs';
import { COUNT_QUERY, P95_POINTS, P95_QUERY, T, counter, mixedWindows, samePoints } from './query-fixtures.mjs';
import { envBinary, stateDir } from './fakes.mjs';

const binary = envBinary
  || fileURLToPath(new URL(`../../../plugins/observe-vm-${process.platform}-${process.arch}/bin/victoria-metrics`, import.meta.url));
let present = true;
try { accessSync(binary, constants.X_OK); } catch { present = false; }

function spawn(program, args, options) {
  const child = spawnChild(program, args, { cwd: options.cwd, stdio: 'pipe' });
  return { pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: signal => child.kill(signal),
    exited: new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal }))) };
}
async function waitFor(cond, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 20))) if (await cond()) return;
  throw new Error('等待超时');
}

// 真引擎、账本与收件，加一个查询。
async function real(t) {
  const dir = stateDir(t);
  const engine = new Engine({ stateDir: dir, spawn, locate: () => locateEngine({ override: binary }) });
  const gate = () => engine.status().state === 'ready' ? { ok: true } : { ok: false, reasonCode: 'engine', reason: '引擎不在就绪状态' };
  const journal = new Journal({ dir: join(dir, 'journal'), engine, gate, writer: new VmWriter() });
  await journal.open();
  const replays = [];
  engine.onRestart(event => replays.push(journal.onEngineRestart(event)));
  const inbox = new Inbox({ journal });
  inbox.local = { machine: 'machine-real', node: 'n1' };
  t.after(async () => { await journal.stop(); await engine.stop(); });
  await engine.start();
  assert.equal(engine.status().state, 'ready', engine.status().reason);
  await waitFor(() => replays.length >= 1);
  await replays[0];
  const query = new Query({ access: () => engine.access() });
  // 直接问引擎（带凭据），用来对照；也能不经账本写入测试数据。
  const raw = async (path, init = {}) => {
    const { url, headers } = engine.access();
    return fetch(url + path, { ...init, headers: { ...headers, ...init.headers } });
  };
  return { engine, journal, inbox, query, raw };
}
const as = plugin => ({ machine: 'machine-real', plugin });
const values = result => result.series.flatMap(s => s.points.filter(p => p.state === 'value').map(p => [p.t, p.v]));

test('a real engine: P95 over complete windows, a backfill into a queried range, and the tail all behave as on the fake engine', { skip: !present && `没有引擎二进制：${binary}` }, async t => {
  const { inbox, query, raw } = await real(t);

  // 1. P95：同一分钟格里完整与不完整的窗口、完整的零事件窗口、缺报。
  await mixedWindows(inbox, as);
  const p95 = await query.range(P95_QUERY);
  samePoints(p95.series[0].points, P95_POINTS);
  assert.equal(p95.excludedWindows, 1);
  assert.equal(p95.to, T + 4 * MINUTE);
  t.diagnostic(`P95 点：${JSON.stringify(p95.series[0].points)}`);

  // 2. 补报后重查：先查，再补更早的窗口，再查。表达式走引擎的 query_range（带 nocache=1），预置查询走 export。
  await inbox.report(counter(T + 3 * MINUTE, 7), as('producer-c'));
  const preset = { ...COUNT_QUERY, by: [], from: T + MINUTE, to: T + 5 * MINUTE };
  const expr = { expr: 'sum_over_time(requests_total[1m])', from: T + MINUTE, to: T + 5 * MINUTE, stepMs: MINUTE };
  assert.deepEqual(values(await query.range(preset)), [[T + 4 * MINUTE, 7]]);
  assert.deepEqual(values(await query.range(expr)), [[T + 4 * MINUTE, 7]]);
  // 对照：不带 nocache 的同一条查询先问一次，引擎把结果记进缓存。
  const params = ({ expr: query_, from, to, stepMs }, extra = '') => `/api/v1/query_range?query=${encodeURIComponent(query_)}&start=${from / 1000}&end=${to / 1000}&step=${stepMs / 1000}${extra}`;
  const grid = { ...expr, from: T + MINUTE, to: T + 4 * MINUTE };
  const before = (await (await raw(params(grid))).json()).data.result;
  assert.equal(before.length, 1);
  await inbox.report(counter(T, 5), as('producer-c'));
  assert.deepEqual(values(await query.range(preset)), [[T + MINUTE, 5], [T + 4 * MINUTE, 7]]);
  assert.deepEqual(values(await query.range(expr)), [[T + MINUTE, 5], [T + 4 * MINUTE, 7]]);
  const cached = (await (await raw(params(grid))).json()).data.result;
  const fresh = (await (await raw(params(grid, '&nocache=1'))).json()).data.result;
  t.diagnostic(`补报后同一区间：缓存 ${JSON.stringify(cached[0].values.map(v => v[1]))}，nocache=1 ${JSON.stringify(fresh[0].values.map(v => v[1]))}`);
  assert.equal(cached[0].values.length, 1, '引擎的结果缓存没有看到补报：不绕开它就会读到旧结果');
  assert.equal(fresh[0].values.length, 2);

  // 3. 尾点：每 15 秒一个样本（共 24 个），最后一个在 2 秒前、值 100。引擎自己的 query_range 把延迟偏移之内的点换成更早的值；observe 的终点留在它之前。
  const now = Date.now(), s = Math.floor(now / 1000) * 1000 - 2000, STEP = 15_000;
  const samples = Array.from({ length: 24 }, (_, i) => ({ ts: s - (23 - i) * STEP, value: i === 23 ? 100 : i + 1 }));
  const lines = samples.map(({ ts, value }) => JSON.stringify({ metric: { __name__: 'tail_probe', producer: 'p' }, values: [value], timestamps: [ts] }));
  assert.equal((await raw('/api/v1/import', { method: 'POST', body: lines.join('\n') + '\n' })).status, 204);
  await raw('/internal/force_flush', { method: 'POST' });
  const probe = async extra => (await (await raw(`/api/v1/query_range?query=tail_probe&start=${(s - 5 * STEP) / 1000}&end=${s / 1000}&step=15${extra}`)).json()).data.result[0].values.map(v => Number(v[1]));
  assert.deepEqual(await probe(''), [19, 20, 21, 22, 22, 22], '引擎默认把最近 30 秒之内的点换成更早的值');
  assert.deepEqual(await probe('&latency_offset=1ms'), [19, 20, 21, 22, 23, 100]);
  const tail = await query.range({ expr: 'last_over_time(tail_probe[1m])', from: now - 6 * MINUTE, to: now, stepMs: MINUTE });
  assert.ok(tail.to <= now - LATENCY_OFFSET_MS, `${tail.to} 不该晚于 ${now - LATENCY_OFFSET_MS}`);
  // 截后的每个点都是真值：点之前（含）最近的那个样本。
  const points = tail.series[0].points.filter(p => p.state === 'value');
  assert.ok(points.length >= 3);
  for (const p of points) assert.equal(p.v, samples.filter(x => x.ts <= p.t).at(-1).value, `${p.t}`);
  assert.ok(!points.some(p => p.v === 100));
  t.diagnostic(`截后的最后一个点 ${JSON.stringify(points.at(-1))}，终点 ${tail.to}（现在 − ${now - tail.to} ms）`);
});

test('native owner report reaches real VM and native range reads it after reception closes', { skip: !present && `没有引擎二进制：${binary}` }, async t => {
  let change;
  const handlers = new Map(), published = [];
  const observe = new Observe({
    plugin: { state: stateDir(t) }, spawn,
    settings: { get: async () => ({ 'observe.acceptRemote': true }), onChange(fn) { change = fn; return { dispose() {} }; } },
    handle(kind, op, fn) { handlers.set(op, fn); return { dispose() {} }; },
    delete: async () => {},
    async put(ref, { spec }) {
      if (ref.kind === 'observe/inbox@1') published.push(spec.accepting);
      return { owner: 'machine-real' };
    },
    error: (code, message) => Object.assign(new Error(message), { code }),
  }, { binary });
  t.after(() => observe.stop());
  await observe.start();
  await waitFor(() => observe.canIngest());
  const ctx = { caller: { machine: 'machine-real', source: 'native', device: 'phone', parent: { kind: 'device', id: 'phone' },
    principal: { owner: true, subject: 'owner' } } };
  const receipt = await handlers.get('report')(counter(T, 7), ctx);
  assert.equal(receipt.state, 'written');
  assert.equal(receipt.producer, 'client');
  change({ 'observe.acceptRemote': false });
  await assert.rejects(handlers.get('report')(counter(T + MINUTE, 8), ctx), { code: 'forbidden' });
  const result = await handlers.get('range')({ ...COUNT_QUERY, producer: 'client', node: receipt.node }, ctx);
  assert.deepEqual(values(result), [[T + MINUTE, 7]]);
  assert.deepEqual(published, [true, false]);
});
