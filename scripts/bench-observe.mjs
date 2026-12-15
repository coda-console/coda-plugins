#!/usr/bin/env node
// observe 的容量实测：真实的 VictoriaMetrics 二进制、真实的 observe 模块（main.mjs）、一个假的 coda 宿主、合成的生产方负载。
// 宿主子进程（--host）里跑 Observe 与假 coda，经 IPC 收父进程的上报与查询；父进程里跑合成生产方（真实的辅助库）并采样：
// 进程 RSS 与累计 CPU 用 `ps -o rss=,time= -p <pid>`，目录字节数用 `du -sk`。采样只在本脚本里，不进插件运行时代码。
//   node scripts/bench-observe.mjs <阶段…> --out <目录> [--binary <引擎二进制>] [--keep-state]
//   阶段：idle（空库静置）、steady3 / steady8（3 / 8 个节点的稳态）、backfill（补报 2 小时）、day（补报 23 小时，看接近满一个补报期限时的账本与内存）、kill（强杀恢复）、budget（预算触顶）、budget-trap（预算卡在水位之间）、query（查询耗时）
//   规模：每个节点 5 个生产方、各 30 条展开后的序列（共 150），另有 40 个本机生产方、各 7 条。
//   原始采样：<out>/<阶段>-samples.jsonl（进程与目录）、<out>/<阶段>-reports.jsonl（逐个窗口的回执延迟）、<out>/<阶段>-summary.json、<out>/<阶段>-host.log。
import { fork, execFileSync, spawn as spawnChild } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { Observe } from '../plugins/observe/main.mjs';
import { createProducer } from '../plugins/observe/producer/observe-producer.mjs';
import { INBOX } from '../plugins/observe/lib/inbox.mjs';
import { COMPLETE } from '../plugins/observe/lib/journal.mjs';
import { QUERY } from '../plugins/observe/lib/query.mjs';

const SELF = fileURLToPath(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MINUTE = 60_000, MiB = 2 ** 20;
const MACHINE = 'bench-machine';
const NODE_PRODUCERS = 5, LOCAL_PRODUCERS = 40;
const log = (...args) => console.log(new Date().toISOString(), ...args);

// ---------------------------------------------------------------- 负载：目录、窗口、生产方

const names = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
const CATALOGS = {
  // 节点上的一个生产方：12 + 4 + 1 + 6 + 7 = 30 条展开后的序列
  node: from => ({ version: 1, from, metrics: [
    { name: 'requests_total', type: 'counter', unit: '1', help: '请求数', labels: { route: names('r', 6), status: ['ok', 'err'] } },
    { name: 'events_total', type: 'counter', unit: '1', help: '事件数', labels: { kind: names('k', 4) } },
    { name: 'queue_depth', type: 'gauge', unit: '1', help: '队列深度' },
    { name: 'active_sessions', type: 'gauge', unit: '1', help: '会话数', labels: { pool: names('p', 6) } },
    { name: 'request_seconds', type: 'histogram', unit: 'seconds', help: '耗时', buckets: [0.01, 0.05, 0.1, 0.5, 1, 5] },
  ] }),
  // 本机的一个小生产方：3 + 1 + 3 = 7 条
  local: from => ({ version: 1, from, metrics: [
    { name: 'requests_total', type: 'counter', unit: '1', help: '请求数', labels: { op: ['a', 'b', 'c'] } },
    { name: 'queue_depth', type: 'gauge', unit: '1', help: '队列深度' },
    { name: 'latency_seconds', type: 'histogram', unit: 'seconds', help: '耗时', buckets: [0.1, 1] },
  ] }),
};
const combos = labels => Object.entries(labels ?? {}).reduce((all, [key, values]) => all.flatMap(c => values.map(v => ({ ...c, [key]: v }))), [{}]);
const linesOf = catalog => catalog.metrics.reduce((n, m) => n + combos(m.labels).length * (m.type === 'histogram' ? m.buckets.length + 1 : 1), 0);

const producerSpecs = nodes => [
  ...Array.from({ length: nodes }, (_, n) => Array.from({ length: NODE_PRODUCERS }, (_, k) => ({ id: `n${n + 1}-svc${k + 1}`, kind: 'node' }))).flat(),
  ...Array.from({ length: LOCAL_PRODUCERS }, (_, j) => ({ id: `local-${j + 1}`, kind: 'local' })),
];
const seriesOf = nodes => producerSpecs(nodes).reduce((n, { kind }) => n + linesOf(CATALOGS[kind](0)), 0);

const prng = seed => () => {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// 一个窗口的报文，格式同辅助库封窗的结果。bad：多带一条被拒收的样本，窗口因此不完整（完整性标记 0）。
function windowBody(catalog, start, rnd, bad = false) {
  const end = start + MINUTE, samples = [], manifest = [];
  for (const m of catalog.metrics) for (const labels of combos(m.labels)) {
    const base = Object.keys(labels).length ? { metric: m.name, labels } : { metric: m.name };
    if (m.type === 'counter') {
      const item = { ...base, value: rnd() < 0.3 ? 0 : 1 + Math.floor(rnd() * 30) };
      samples.push(item);
      manifest.push(item);
    } else if (m.type === 'gauge') {
      const item = { ...base, value: Math.floor(rnd() * 100), observedAt: end };
      samples.push(item);
      manifest.push(item);
    } else {
      const counts = Array.from({ length: m.buckets.length + 1 }, () => (rnd() < 0.5 ? 0 : Math.floor(rnd() * 10)));
      samples.push({ ...base, buckets: m.buckets, counts });
      manifest.push({ ...base, count: counts.reduce((a, b) => a + b, 0) });
    }
  }
  if (bad) samples.push({ metric: 'no_such_metric', value: 1 });
  return { catalog, window: { start, end }, samples, manifest };
}

// 这份报文收下后引擎里应有的点数（样本展开的行加一个完整性标记）与 requests_total 的增量和。
function expectation(body, complete) {
  let points = 1, requests = 0;
  for (const s of body.samples) {
    if (s.metric === 'no_such_metric') continue;
    points += s.counts ? s.counts.length : 1;
    if (s.metric === 'requests_total') requests += s.value;
  }
  return { points, requests, ones: complete ? 1 : 0, zeros: complete ? 0 : 1 };
}
class Tally {
  seen = new Set();
  total = { windows: 0, points: 0, requests: 0, ones: 0, zeros: 0 };
  add(id, body, complete = true) {
    const key = `${id}@${body.window.start}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    const e = expectation(body, complete);
    this.total.windows++;
    for (const k of ['points', 'requests', 'ones', 'zeros']) this.total[k] += e[k];
  }
}

// ---------------------------------------------------------------- 采样与统计

const cpuSeconds = text => text.split(':').reduce((acc, part) => acc * 60 + Number(part), 0);
function ps(pid) {
  if (!pid) return null;
  try {
    const [rss, time] = execFileSync('ps', ['-o', 'rss=,time=', '-p', String(pid)], { encoding: 'utf8' }).trim().split(/\s+/);
    return { rssKb: Number(rss), cpuS: cpuSeconds(time) };
  } catch { return null; }
}
const duKb = dir => Number(execFileSync('du', ['-sk', dir], { encoding: 'utf8' }).split('\t')[0]);

const percentile = (list, p) => {
  if (!list.length) return null;
  const sorted = list.toSorted((a, b) => a - b);
  return Number(sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)].toFixed(2));
};
const dist = list => ({ n: list.length, p50: percentile(list, 0.5), p95: percentile(list, 0.95), p99: percentile(list, 0.99), max: percentile(list, 1) });
const mib = kb => Number((kb / 1024).toFixed(1));

// 阶段里起的宿主与采样器：阶段失败时由入口统一关掉，不留孤儿进程。
const live = { hosts: new Set(), samplers: new Set() };

class Sampler {
  rows = [];
  constructor({ file, host, state, intervalMs, duEveryMs = 60_000 }) { Object.assign(this, { file, host, state, intervalMs, duEveryMs }); }
  start() { this.running = true; live.samplers.add(this); this.loop = this.#loop(); }
  async #loop() {
    let lastDu = 0, lastPid = 0;
    while (this.running) {
      const began = Date.now();
      if (began - lastPid >= 5000) { lastPid = began; await this.host.refresh().catch(() => {}); }
      const row = { t: began, host: ps(this.host.pid), vm: ps(this.host.vmPid) };
      if (began - lastDu >= this.duEveryMs) { lastDu = began; row.duKb = duKb(this.state); }
      this.rows.push(row);
      appendFileSync(this.file, JSON.stringify(row) + '\n');
      await sleep(Math.max(0, this.intervalMs - (Date.now() - began)));
    }
  }
  async stop() { this.running = false; live.samplers.delete(this); await this.loop; }
}

// 一段时间里一个进程的 RSS 与 CPU：峰值 CPU 按不短于 10 秒的区间算（ps 的 CPU 时间精度 10 毫秒）。
function usage(rows, key, t0, t1) {
  const r = rows.filter(row => row.t >= t0 && row.t <= t1 && row[key]);
  if (r.length < 2) return null;
  const rss = r.map(row => row[key].rssKb);
  const wall = (r.at(-1).t - r[0].t) / 1000, cpu = r.at(-1)[key].cpuS - r[0][key].cpuS;
  let peak = 0;
  for (let i = 0, j = 1; i < r.length - 1; i++) {
    j = Math.max(j, i + 1);
    while (j < r.length - 1 && r[j].t - r[i].t < 10_000) j++;
    peak = Math.max(peak, (r[j][key].cpuS - r[i][key].cpuS) / ((r[j].t - r[i].t) / 1000) * 100);
  }
  return {
    samples: r.length,
    rssMiB: { first: mib(rss[0]), min: mib(Math.min(...rss)), p50: mib(percentile(rss, 0.5)), max: mib(Math.max(...rss)), last: mib(rss.at(-1)) },
    cpuSeconds: Number(cpu.toFixed(2)), wallSeconds: Number(wall.toFixed(1)), avgCpuPct: Number((cpu / wall * 100).toFixed(2)), peakCpuPct10s: Number(peak.toFixed(1)),
  };
}
const duSeries = (rows, t0, t1) => rows.filter(r => r.duKb !== undefined && r.t >= t0 && r.t <= t1).map(r => [r.t, r.duKb]);
// 目录字节数随时间的最小二乘斜率（KB / 分钟）。
function slope(points) {
  if (points.length < 3) return null;
  const n = points.length, mx = points.reduce((a, [t]) => a + t, 0) / n, my = points.reduce((a, [, v]) => a + v, 0) / n;
  const num = points.reduce((a, [t, v]) => a + (t - mx) * (v - my), 0), den = points.reduce((a, [t]) => a + (t - mx) ** 2, 0);
  return Number((num / den * MINUTE).toFixed(1));
}
// 预算统计的口径：目录下全部文件的字节数之和（不是 du 的磁盘块数）。
function apparent(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    try { total += entry.isDirectory() ? apparent(path) : lstatSync(path).size; } catch { /* 合并时文件消失 */ }
  }
  return total;
}
const breakdown = state => Object.fromEntries(['vm/data', 'journal', 'auth', 'vm'].map(sub => { try { return [sub, duKb(join(state, sub)) * 1024]; } catch { return [sub, null]; } }));

// ---------------------------------------------------------------- 宿主子进程：真实 Observe + 假 coda

async function hostMain({ state, binary, budgetMb }) {
  const handlers = new Map(), changes = new Set(), als = new AsyncLocalStorage();
  let budget = budgetMb;
  const coda = {
    plugin: { state },
    settings: {
      get: async () => ({ 'observe.storageBudgetMB': budget }),
      onChange(fn) { changes.add(fn); return { dispose: () => changes.delete(fn) }; },
    },
    spawn(program, args, options) {
      const child = spawnChild(program, args, { cwd: options.cwd, stdio: 'pipe' });
      return { pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: signal => child.kill(signal),
        exited: new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal }))) };
    },
    handle(kind, op, fn) { handlers.set(`${kind}/${op}`, fn); return { dispose: () => handlers.delete(`${kind}/${op}`) }; },
    put: async () => ({ owner: MACHINE }),
    error: (code, message, extra) => Object.assign(new Error(message), { code, ...extra }),
  };
  const observe = new Observe(coda, { binary });
  // 回执延迟分段：账本追加完（accepted）与写进引擎并读回（written）的时刻，按调用记在异步上下文里。
  const { journal } = observe, accept = journal.accept.bind(journal), writeNow = journal.writeNow.bind(journal);
  journal.accept = async (...args) => { const r = await accept(...args); const s = als.getStore(); if (s) s.accepted = performance.now(); return r; };
  journal.writeNow = async (...args) => { const r = await writeNow(...args); const s = als.getStore(); if (s) s.written = performance.now(); return r; };
  await observe.start();
  const engine = async (path, init = {}) => {
    const access = observe.engine.access();
    if (!access) throw new Error('引擎不在就绪状态');
    return fetch(access.url + path, { ...init, headers: { ...access.headers, ...init.headers } });
  };
  const handlerOf = key => handlers.get(key);
  process.on('message', async msg => {
    const reply = body => process.send({ id: msg.id, ...body });
    try {
      if (msg.op === 'report') {
        const rec = { t0: performance.now() };
        const receipt = await als.run(rec, () => handlerOf(`${INBOX}/report`)(msg.body, { caller: { machine: MACHINE, plugin: msg.plugin } }));
        const done = performance.now();
        reply({ receipt, timing: { totalMs: done - rec.t0, acceptedMs: rec.accepted === undefined ? null : rec.accepted - rec.t0, writeMs: rec.written === undefined ? null : rec.written - rec.accepted } });
      } else if (msg.op === 'query') {
        const began = performance.now();
        const result = await handlerOf(`${QUERY}/${msg.name}`)(msg.input, {});
        const ms = performance.now() - began;
        reply({ ms, bytes: Buffer.byteLength(JSON.stringify(result)), summary: {
          status: result.status, series: result.series?.length, points: result.series?.reduce((n, s) => n + s.points.length, 0),
          excludedWindows: result.excludedWindows, unattributedIncompleteWindows: result.unattributedIncompleteWindows,
          totals: result.totals, windows: result.windows, reason: result.reason } });
      } else if (msg.op === 'status') {
        reply({ engine: observe.engine.status(), journal: observe.journal.status(), budget: observe.budget.status(), ingest: observe.gate(),
          health: { ...observe.journal.health, reject: undefined }, mem: process.memoryUsage() });
      } else if (msg.op === 'mem') {
        // 先强制回收一次，再读内存：看账本与窗口索引实际占的堆，不含还没回收的垃圾。
        globalThis.gc();
        reply({ mem: process.memoryUsage() });
      } else if (msg.op === 'budget') {
        budget = msg.mb;
        for (const fn of changes) fn({ 'observe.storageBudgetMB': budget });
        reply({});
      } else if (msg.op === 'verify') {
        // 引擎里所有点：逐行流式读导出，数点数、requests_total 的增量和与完整性标记。
        await engine('/internal/force_flush', { method: 'POST' });
        const response = await engine(`/api/v1/export?match[]=${encodeURIComponent('{__name__=~".+"}')}`);
        const out = { series: 0, points: 0, requests: 0, ones: 0, zeros: 0 }, decoder = new TextDecoder();
        let rest = '';
        const line = text => {
          if (!text) return;
          const row = JSON.parse(text);
          out.series++;
          out.points += row.values.length;
          if (row.metric.__name__ === 'requests_total') out.requests += row.values.reduce((a, b) => a + b, 0);
          if (row.metric.__name__ === COMPLETE) for (const v of row.values) out[v === 1 ? 'ones' : 'zeros']++;
        };
        for await (const chunk of response.body) {
          rest += decoder.decode(chunk, { stream: true });
          const lines = rest.split('\n');
          rest = lines.pop();
          lines.forEach(line);
        }
        line(rest + decoder.decode());
        reply({ ...out });
      } else if (msg.op === 'merge') {
        const began = performance.now();
        await engine('/internal/force_merge', { method: 'POST' });
        reply({ ms: performance.now() - began });
      } else if (msg.op === 'stop') {
        await observe.stop();
        reply({});
        setTimeout(() => process.exit(0), 50);
      }
    } catch (error) { reply({ error: { code: error.code ?? 'error', message: error.message, retryAfterMs: error.retryAfterMs } }); }
  });
  process.send({ event: 'ready' });
}

// ---------------------------------------------------------------- 父进程：起宿主、等就绪

async function startHost({ out, name, state, binary, budgetMb = 2048 }) {
  mkdirSync(state, { recursive: true });
  const fd = openSync(join(out, `${name}-host.log`), 'a');
  const child = fork(SELF, ['--host', '--state', state, '--binary', binary, '--budget-mb', String(budgetMb)], { stdio: ['ignore', fd, fd, 'ipc'], execArgv: ['--expose-gc'] });
  const pending = new Map();
  let seq = 0;
  const host = { pid: child.pid, vmPid: null, child, exited: null, spawnedAt: Date.now() };
  const ready = new Promise((resolve, reject) => {
    child.on('message', m => {
      if (m.event === 'ready') resolve();
      else pending.get(m.id)?.(m);
    });
    child.once('exit', (code, signal) => {
      host.exited = { code, signal };
      live.hosts.delete(host);
      reject(new Error(`宿主退出（${signal ?? code}）`));
      for (const resolve of pending.values()) resolve({ error: { code: 'host_exited', message: '宿主已退出' } });
    });
  });
  ready.catch(() => {});
  live.hosts.add(host);
  host.call = msg => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, reply => {
      pending.delete(id);
      if (!reply.error) { const { id: _, ...rest } = reply; return resolve(rest); }
      reject(Object.assign(new Error(reply.error.message), { code: reply.error.code, retryAfterMs: reply.error.retryAfterMs }));
    });
    if (host.exited) return pending.get(id)({ error: { code: 'host_exited', message: '宿主已退出' } });
    child.send({ ...msg, id });
  });
  host.status = () => host.call({ op: 'status' });
  host.report = (plugin, body) => host.call({ op: 'report', plugin, body });
  host.refresh = async () => { const s = await host.status(); host.vmPid = s.engine.state === 'ready' ? s.engine.pid : null; return s; };
  host.stop = async () => { await host.call({ op: 'stop' }).catch(() => {}); await new Promise(resolve => (host.exited ? resolve() : child.once('exit', resolve))); };
  await ready;
  return host;
}

// 阶段失败后收拾：采样器停掉；宿主先请它优雅停止（会连带停引擎），停不下来就强杀宿主与引擎。
async function closeAll() {
  for (const sampler of [...live.samplers]) await sampler.stop().catch(() => {});
  for (const host of [...live.hosts]) {
    await Promise.race([host.stop(), sleep(10_000)]);
    if (!host.exited) {
      for (const pid of [host.vmPid, host.pid]) { try { if (pid) process.kill(pid, 'SIGKILL'); } catch { /* 已经没了 */ } }
    }
  }
}

// 引擎就绪且账本不在重放。
async function waitReady(host, timeoutMs = 120_000) {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(50)) {
    const s = await host.status();
    if (['failed', 'unavailable', 'incompatible'].includes(s.engine.state)) throw new Error(`引擎状态 ${s.engine.state}：${s.engine.reason}`);
    if (s.engine.state === 'ready' && !s.journal.replaying) { host.vmPid = s.engine.pid; return s; }
  }
  throw new Error('等引擎就绪超时');
}

const makeCtx = args => {
  const out = args.out ?? join(tmpdir(), `observe-bench-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(out, { recursive: true });
  return { out, binary: args.binary ?? join(ROOT, `plugins/observe-vm-${process.platform}-${process.arch}/bin/victoria-metrics`), args, keep: args['keep-state'] === true };
};
const number = (args, key, fallback) => (args[key] === undefined ? fallback : Number(args[key]));
const stateOf = (ctx, name) => {
  const state = join(ctx.out, 'state', name);
  rmSync(state, { recursive: true, force: true });
  return state;
};
const finish = (ctx, name, summary) => {
  writeFileSync(join(ctx.out, `${name}-summary.json`), JSON.stringify(summary, null, 2) + '\n');
  log(`${name} 结果`, JSON.stringify(summary));
  return summary;
};
const cleanup = (ctx, state) => { if (!ctx.keep) rmSync(state, { recursive: true, force: true }); };

// 逐窗口的回执记录：parent 往返、host 里 accepted（账本追加完）到 written（写引擎并读回）的分段。
function recorder(file) {
  const records = [];
  return {
    records,
    add(id, body, reply, rttMs) {
      const rec = { id, start: body.window.start, state: reply.receipt.state, complete: reply.receipt.complete, rttMs, ...reply.timing };
      records.push(rec);
      appendFileSync(file, JSON.stringify(rec) + '\n');
    },
  };
}
const latency = records => ({
  windows: records.length,
  states: records.reduce((o, r) => ({ ...o, [r.state]: (o[r.state] ?? 0) + 1 }), {}),
  acceptMs: dist(records.map(r => r.acceptedMs).filter(v => v !== null)),
  acceptedToWrittenMs: dist(records.map(r => r.writeMs).filter(v => v !== null)),
  totalMs: dist(records.map(r => r.totalMs)),
  roundTripMs: dist(records.map(r => r.rttMs)),
});

// ---------------------------------------------------------------- 合成生产方（真实辅助库）与批量补报

function makeFleet({ host, nodes, from, seed = 1, tally, rec }) {
  const rnd = prng(seed), members = [];
  for (const { id, kind } of producerSpecs(nodes)) {
    const catalog = CATALOGS[kind](from);
    const transport = {
      discover: async () => ({ id: 'inbox' }),
      report: async (_, body) => {
        const began = performance.now();
        const reply = await host.report(id, body);
        rec?.add(id, body, reply, performance.now() - began);
        if (reply.receipt.state === 'written') tally?.add(id, body, reply.receipt.complete);
        return reply.receipt;
      },
    };
    const producer = createProducer({ catalog, transport });
    const handles = { counters: [], gauges: [], hists: [] };
    for (const m of catalog.metrics) for (const { handle } of producer.bindAll(m.name)) handles[{ counter: 'counters', gauge: 'gauges', histogram: 'hists' }[m.type]].push(handle);
    members.push({ id, producer, ...handles });
  }
  return {
    members,
    start() {
      for (const m of members) m.producer.start();
      this.timer = setInterval(() => this.tick(), 1000);
    },
    tick() {
      for (const m of members) {
        for (const h of m.counters) if (rnd() < 0.3) h.inc(1 + Math.floor(rnd() * 3));
        for (const h of m.gauges) h.set(Math.floor(rnd() * 100));
        for (const h of m.hists) if (rnd() < 0.3) h.observe(rnd() * 2);
      }
    },
    stop() {
      clearInterval(this.timer);
      for (const m of members) m.producer.stop();
    },
    stats: () => members.reduce((o, m) => { const s = m.producer.stats(); return { sent: o.sent + s.sent, pending: o.pending + s.pending, dropped: o.dropped + s.dropped, late: o.late + s.late }; }, { sent: 0, pending: 0, dropped: 0, late: 0 }),
  };
}

// 每个生产方各一条串行车道，依次补报 count 个一分钟窗口（从 first 起），所有车道并行；目录的生效起点是 from。
// 被暂停、重放挡住时等 retryAfter 再试；超过 giveUpAt（毫秒时刻）就放弃这条车道。返回各错误码的次数、收下的窗口数、放弃的车道数，
// 最后一个「已写入」回执到达的时刻（lastReceiptMark，到达即记，在写回执日志之前）与全部车道收尾、日志写完的时刻（finishedMark），
// 两者是 performance.now()（亚毫秒），强杀计时用；finishedAt 是墙钟。
// 错误按收件端的语义分：只有 service_unavailable（引擎不在、预算暂停、正在重放，带 retryAfterMs）与 storage_error（账本写入失败，这次没收下）
// 可恢复，等一会儿用同一份报文重发；invalid_input、conflict、forbidden 这类整份拒收，原样重发结果相同，立即失败整个阶段，不重试。
// storage_error 能不能恢复确认不了（磁盘写满、文件系统出错都可能一直不好）：一个窗口第一次遇到它时定一个绝对期限
// （STORAGE_GRACE_MS 之后），之后遇到 service_unavailable 或 accepted 都不重置，拿到 written 才清除。每次发送前查这个期限，在途的那次
// 也只等到期限为止，凡是还要接着等的分支都查；过了期限才到的回执（含 written）不算成功。期限一过就让阶段失败，由入口关掉采样器与宿主。
const RETRYABLE = new Set(['service_unavailable', 'storage_error']);
const STORAGE_GRACE_MS = 2 * MINUTE;

async function burst({ host, specs, from, first, count, rnd, tally, rec, bad = false, giveUpAt = Infinity }) {
  const errors = {};
  let done = 0, abandoned = 0, failure = null, lastReceiptMark = null;
  await Promise.all(specs.map(async spec => {
    const catalog = CATALOGS[spec.kind](from);
    for (let i = 0; i < count && !failure; i++) {
      const body = windowBody(catalog, first + i * MINUTE, rnd, bad);
      let storageDeadline = null;
      const expired = () => storageDeadline !== null && Date.now() >= storageDeadline;
      // 重试前的等待也不越过期限。
      const wait = ms => sleep(storageDeadline === null ? ms : Math.min(ms, storageDeadline - Date.now()));
      const fail = error => {
        failure ??= Object.assign(new Error(`${spec.id} 的窗口 ${body.window.start} 自第一次 storage_error 起 ${STORAGE_GRACE_MS / 1000} 秒仍没写入，不再重试${error ? `：${error.message}` : ''}`), { code: 'storage_error' });
      };
      while (!failure) {
        if (expired()) return fail();
        const began = performance.now();
        try {
          const sending = host.report(spec.id, body);
          // 定了期限之后，在途的这一次也只等到期限为止；到点（null）或回执到得太晚，都按期限已过处理。
          const reply = storageDeadline === null ? await sending : await Promise.race([sending, sleep(storageDeadline - Date.now()).then(() => null)]);
          if (reply === null || expired()) return fail();
          if (reply.receipt.state === 'written') lastReceiptMark = performance.now();
          rec?.add(spec.id, body, reply, performance.now() - began);
          if (reply.receipt.state === 'written') { tally?.add(spec.id, body, reply.receipt.complete); done++; break; }
          // accepted：账本收下了，引擎暂时写不进（如预算暂停）；按同一份报文隔一会儿再确认，同辅助库。
          errors.accepted = (errors.accepted ?? 0) + 1;
          if (expired()) return fail();
          if (Date.now() > giveUpAt) { abandoned++; return; }
          await wait(1000);
        } catch (error) {
          errors[error.code] = (errors[error.code] ?? 0) + 1;
          if (!RETRYABLE.has(error.code)) {
            failure ??= Object.assign(new Error(`${spec.id} 的窗口 ${body.window.start} 被拒收，不可恢复，不重试：${error.code}：${error.message}`), { code: error.code });
            return;
          }
          if (error.code === 'storage_error') storageDeadline ??= Date.now() + STORAGE_GRACE_MS;
          if (expired()) return fail(error);
          if (Date.now() > giveUpAt) { abandoned++; return; }
          await wait(Math.min(error.retryAfterMs ?? 500, 2000));
        }
      }
    }
  }));
  if (failure) throw failure;
  return { errors, done, abandoned, lastReceiptMark, finishedMark: performance.now(), finishedAt: Date.now() };
}

// ---------------------------------------------------------------- 阶段

async function idle(ctx) {
  const state = stateOf(ctx, 'idle'), minutes = number(ctx.args, 'idle-minutes', 5);
  const spawnedAt = Date.now();
  const host = await startHost({ out: ctx.out, name: 'idle', state, binary: ctx.binary });
  const ready = await waitReady(host);
  const engineReadyMs = Date.now() - spawnedAt;
  const sampler = new Sampler({ file: join(ctx.out, 'idle-samples.jsonl'), host, state, intervalMs: 5000, duEveryMs: 30_000 });
  const t0 = Date.now();
  sampler.start();
  await sleep(minutes * MINUTE);
  const t1 = Date.now();
  await sampler.stop();
  const summary = { phase: 'idle', minutes, engineReadyMs, host: usage(sampler.rows, 'host', t0, t1), vm: usage(sampler.rows, 'vm', t0, t1),
    stateKb: duSeries(sampler.rows, t0, t1).map(([, v]) => v), stateBytes: breakdown(state), hostHeap: (await host.status()).mem, engineState: ready.engine.state };
  await host.stop();
  cleanup(ctx, state);
  return finish(ctx, 'idle', summary);
}

async function steady(ctx, nodes) {
  const name = `steady${nodes}`, state = stateOf(ctx, name), minutes = number(ctx.args, 'minutes', 15);
  const host = await startHost({ out: ctx.out, name, state, binary: ctx.binary });
  await waitReady(host);
  const tally = new Tally(), rec = recorder(join(ctx.out, `${name}-reports.jsonl`));
  const fleet = makeFleet({ host, nodes, from: Math.floor(Date.now() / MINUTE) * MINUTE, seed: nodes, tally, rec });
  const sampler = new Sampler({ file: join(ctx.out, `${name}-samples.jsonl`), host, state, intervalMs: 10_000, duEveryMs: 30_000 });
  sampler.start();
  fleet.start();
  // 先跑约一分钟预热，从下一个整分钟起计 minutes 分钟。
  const t0 = (Math.floor((Date.now() + MINUTE) / MINUTE) + 1) * MINUTE, t1 = t0 + minutes * MINUTE;
  log(`${name}：${seriesOf(nodes)} 条序列，${producerSpecs(nodes).length} 个生产方；计量窗口 ${new Date(t0).toISOString()} ~ ${new Date(t1).toISOString()}`);
  await sleep(t1 + 20_000 - Date.now());
  fleet.stop();
  await sleep(3000);
  await sampler.stop();
  const inWindow = rec.records.filter(r => r.start + MINUTE > t0 && r.start + MINUTE <= t1);
  const status = await host.status();
  const expected = tally.total, actual = await host.call({ op: 'verify' });
  const du = duSeries(sampler.rows, t0, t1);
  // 合并之后的目录：每个点占多少字节（合成数据，只作量级参考）。
  const before = breakdown(state);
  const merge = await host.call({ op: 'merge' });
  await sleep(15_000);
  const merged = breakdown(state);
  const summary = { phase: name, nodes, seriesExpanded: seriesOf(nodes), producers: producerSpecs(nodes).length, minutes,
    window: [t0, t1], host: usage(sampler.rows, 'host', t0, t1), vm: usage(sampler.rows, 'vm', t0, t1),
    disk: { firstKb: du[0]?.[1], lastKb: du.at(-1)?.[1], growthKbPerMinute: slope(du), perDayMiBExtrapolated: slope(du) === null ? null : Number((slope(du) * 1440 / 1024).toFixed(0)) },
    latency: latency(inWindow), producerStats: fleet.stats(), verify: { expected, actual, equal: expected.points === actual.points && expected.requests === actual.requests },
    sizes: { beforeMerge: before, afterMerge: merged, mergeMs: Number(merge.ms.toFixed(0)), bytesPerPointAfterMerge: Number((merged['vm/data'] / actual.points).toFixed(2)) },
    journal: status.journal, hostMem: status.mem, hostMemAfterGc: (await host.call({ op: 'mem' })).mem };
  await host.stop();
  cleanup(ctx, state);
  return finish(ctx, name, summary);
}

async function backfillPhase(ctx, name = 'backfill', defaultHours = 2) {
  const state = stateOf(ctx, name), hours = number(ctx.args, name === 'day' ? 'day-hours' : 'backfill-hours', defaultHours), nodes = number(ctx.args, 'nodes', 8);
  const host = await startHost({ out: ctx.out, name, state, binary: ctx.binary });
  await waitReady(host);
  const specs = producerSpecs(nodes), count = hours * 60, R = Math.floor(Date.now() / MINUTE) * MINUTE, first = R - count * MINUTE;
  const from = first - MINUTE;
  const tally = new Tally(), rec = recorder(join(ctx.out, `${name}-reports.jsonl`));
  const sampler = new Sampler({ file: join(ctx.out, `${name}-samples.jsonl`), host, state, intervalMs: name === 'day' ? 2000 : 1000, duEveryMs: name === 'day' ? 30_000 : 10_000 });
  sampler.start();
  await sleep(5000);
  const t0 = Date.now(), memTimeline = [{ t: t0, windows: 0, ...(await host.call({ op: 'mem' })).mem }];
  const memTimer = setInterval(async () => { try { memTimeline.push({ t: Date.now(), windows: tally.total.windows, ...(await host.call({ op: 'mem' })).mem }); } catch {} }, name === 'day' ? 120_000 : 30_000);
  log(`${name}：${specs.length} 个生产方 × ${count} 个窗口 = ${specs.length * count} 个窗口，${seriesOf(nodes)} 条序列`);
  const result = await burst({ host, specs, from, first, count, rnd: prng(7), tally, rec });
  const t1 = Date.now();
  clearInterval(memTimer);
  await sleep(90_000);
  const t2 = Date.now();
  await sampler.stop();
  const actual = await host.call({ op: 'verify' }), status = await host.status();
  const heapAfterGc = (await host.call({ op: 'mem' })).mem;
  const queries = [];
  if (name === 'day') {
    const hour = 60 * MINUTE, now = Date.now();
    for (const [label, op, input] of [
      ['count 1h by route', 'range', { preset: 'count', metric: 'requests_total', by: ['route'], from: now - hour }],
      ['count 24h by route (stepMs 15m)', 'range', { preset: 'count', metric: 'requests_total', by: ['route'], from: now - 23 * hour, stepMs: 15 * MINUTE }],
      ['p95 1h', 'range', { preset: 'p95', metric: 'request_seconds', from: now - hour }],
      ['p95 24h (stepMs 15m)', 'range', { preset: 'p95', metric: 'request_seconds', from: now - 23 * hour, stepMs: 15 * MINUTE }],
      ['top-growth 60m', 'top-growth', { windowMinutes: 60, limit: 10 }],
      ['top-growth 120m', 'top-growth', { windowMinutes: 120, limit: 10 }],
      ['top-growth 360m', 'top-growth', { windowMinutes: 360, limit: 10 }],
    ]) queries.push(await timedQuery(host, label, op, input));
  }
  const before = breakdown(state), beforeApparent = apparent(state);
  const merge = await host.call({ op: 'merge' });
  await sleep(20_000);
  const merged = breakdown(state), hostMemAtEnd = (await host.call({ op: 'mem' })).mem, hostPsAtEnd = ps(host.pid);
  const summary = { phase: name, nodes, hours, windows: specs.length * count, catchUpSeconds: Number(((t1 - t0) / 1000).toFixed(1)),
    windowsPerSecond: Number((specs.length * count / ((t1 - t0) / 1000)).toFixed(1)), result,
    host: usage(sampler.rows, 'host', t0, t1), vm: usage(sampler.rows, 'vm', t0, t1),
    afterSettling: { host: usage(sampler.rows, 'host', t1 + 60_000, t2), vm: usage(sampler.rows, 'vm', t1 + 60_000, t2) },
    latency: latency(rec.records), disk: { stateKbSeries: duSeries(sampler.rows, t0, t2), apparentBytesBeforeMerge: beforeApparent, apparentBytesAfterMerge: apparent(state), sizes: { beforeMerge: before, afterMerge: merged, mergeMs: Number(merge.ms.toFixed(0)), bytesPerPointAfterMerge: Number((merged['vm/data'] / actual.points).toFixed(2)) } },
    verify: { expected: tally.total, actual, equal: tally.total.points === actual.points && tally.total.requests === actual.requests }, journal: status.journal, hostMem: status.mem, hostMemAfterGc: heapAfterGc, hostMemAtEnd, hostPsAtEnd, memTimeline, queries };
  await host.stop();
  cleanup(ctx, state);
  return finish(ctx, name, summary);
}

// 一条查询：第一次（冷）与三次的中位数（毫秒），结果的摘要；被拒（如 too_large）就记错误。
async function timedQuery(host, label, name, input, repeats = 3) {
  const times = [];
  let last;
  for (let i = 0; i < repeats; i++) {
    try { last = await host.call({ op: 'query', name, input }); times.push(last.ms); }
    catch (error) { last = { error: `${error.code}：${error.message}` }; break; }
  }
  const row = { label, name, input, firstMs: times[0] === undefined ? null : Number(times[0].toFixed(1)), medianMs: times.length ? percentile(times, 0.5) : null, ...last?.error ? { error: last.error } : { bytes: last.bytes, summary: last.summary } };
  log(`query ${label}`, JSON.stringify(row));
  return row;
}

async function queryPhase(ctx) {
  const state = stateOf(ctx, 'query'), nodes = number(ctx.args, 'nodes', 8), hours = number(ctx.args, 'backfill-hours', 2), bad = number(ctx.args, 'incomplete-hours', 4);
  const host = await startHost({ out: ctx.out, name: 'query', state, binary: ctx.binary });
  await waitReady(host);
  const specs = producerSpecs(nodes), R = Math.floor(Date.now() / MINUTE) * MINUTE;
  const from = R - (hours + bad) * 60 * MINUTE - MINUTE;
  const rec = recorder(join(ctx.out, 'query-reports.jsonl'));
  log(`query：补完整窗口 ${hours} 小时、不完整窗口 ${bad} 小时`);
  const complete = await burst({ host, specs, from, first: R - hours * 60 * MINUTE, count: hours * 60, rnd: prng(11), rec });
  const incomplete = await burst({ host, specs, from, first: R - (hours + bad) * 60 * MINUTE, count: bad * 60, rnd: prng(13), rec, bad: true });
  // 稳态：再让生产方活着报几分钟，查询时它们还在写。
  const fleet = makeFleet({ host, nodes, from, seed: 3, rec });
  const sampler = new Sampler({ file: join(ctx.out, 'query-samples.jsonl'), host, state, intervalMs: 5000 });
  sampler.start();
  fleet.start();
  await sleep(4 * MINUTE);
  const now = Date.now();
  const run = (label, name, input, repeats = 3) => timedQuery(host, label, name, input, repeats);
  const hour = 60 * MINUTE;
  const rows = [
    await run('count 1h by route', 'range', { preset: 'count', metric: 'requests_total', by: ['route'], from: now - hour }),
    await run('count 2h by producer', 'range', { preset: 'count', metric: 'requests_total', by: ['producer'], from: now - 2 * hour }),
    await run('p95 1h', 'range', { preset: 'p95', metric: 'request_seconds', from: now - hour }),
    await run('p95 2h by producer', 'range', { preset: 'p95', metric: 'request_seconds', by: ['producer'], from: now - 2 * hour }),
    await run('top-growth 60m', 'top-growth', { windowMinutes: 60, limit: 10 }),
    await run('top-growth 120m', 'top-growth', { windowMinutes: 120, limit: 50 }),
    // 空结果归属计算：整段都是不完整窗口（last === null），走 excludedCount。
    await run('empty count (all-incomplete range) by route', 'range', { preset: 'count', metric: 'requests_total', by: ['route'], from: R - (hours + bad) * hour, to: R - hours * hour }),
    await run('empty count by producer (stepMs 10m)', 'range', { preset: 'count', metric: 'requests_total', by: ['producer'], from: R - (hours + bad) * hour, to: R - hours * hour, stepMs: 10 * MINUTE }),
    await run('empty p95 by producer', 'range', { preset: 'p95', metric: 'request_seconds', by: ['producer'], from: R - (hours + bad) * hour, to: R - hours * hour }),
    await run('free expr sum_over_time 1h', 'range', { expr: 'sum(sum_over_time(requests_total[1m]))', from: now - hour, stepMs: MINUTE }),
  ];
  const t1 = Date.now();
  fleet.stop();
  await sampler.stop();
  const status = await host.status();
  const summary = { phase: 'query', nodes, seriesExpanded: seriesOf(nodes), hours, incompleteHours: bad, preload: { complete, incomplete }, queries: rows,
    host: usage(sampler.rows, 'host', now, t1), vm: usage(sampler.rows, 'vm', now, t1), sizes: breakdown(state), journal: status.journal, hostMem: status.mem, hostMemAfterGc: (await host.call({ op: 'mem' })).mem };
  await host.stop();
  cleanup(ctx, state);
  return finish(ctx, 'query', summary);
}

async function killPhase(ctx) {
  const state = stateOf(ctx, 'kill'), nodes = 3, minutes = number(ctx.args, 'kill-minutes', 30);
  let host = await startHost({ out: ctx.out, name: 'kill', state, binary: ctx.binary });
  await waitReady(host);
  const specs = producerSpecs(nodes), R = Math.floor(Date.now() / MINUTE) * MINUTE;
  const from = R - 3 * minutes * MINUTE;
  const tally = new Tally(), rec = recorder(join(ctx.out, 'kill-reports.jsonl'));
  const sampler = new Sampler({ file: join(ctx.out, 'kill-samples.jsonl'), host, state, intervalMs: 1000, duEveryMs: 10_000 });
  sampler.start();
  const equal = actual => tally.total.points === actual.points && tally.total.requests === actual.requests;
  const summary = { phase: 'kill', nodes, windowsPerBurst: specs.length * minutes };
  // 等引擎在新一代就绪、账本重放完；记各步的耗时。
  const recover = async (h, killedAt, previousPid) => {
    let down = null, ready = null, replayed = null, left = null, last = null;
    for (const end = Date.now() + 180_000; Date.now() < end; await sleep(20)) {
      const s = await h.status(), now = Date.now();
      if (s.engine.state !== 'ready' && down === null) down = now - killedAt;
      if (s.engine.state === 'ready' && s.engine.pid !== previousPid && ready === null) ready = now - killedAt;
      if (s.journal.replaying) left = Math.max(left ?? 0, s.journal.replaying.left);
      last = s;
      if (ready !== null && !s.journal.replaying) { replayed = now - killedAt; break; }
    }
    return { engineDownSeenMs: down, engineReadyMs: ready, replayDoneMs: replayed, maxReplayLeft: left, replayedWindows: last?.health.replayed };
  };
  // K1：拿到最后一个「已写入」回执后立刻 kill -9 引擎。强杀之前不调 verify（它会强制刷新引擎），也不读状态；
  // 期望值是发送侧已经累计的，恢复之后才读引擎核对。
  const first1 = R - minutes * MINUTE;
  const k1 = await burst({ host, specs, from, first: first1, count: minutes, rnd: prng(21), tally, rec });
  const pid1 = host.vmPid, expected1 = { ...tally.total }, killMark1 = performance.now(), killedAt1 = Date.now();
  process.kill(pid1, 'SIGKILL');
  // 起点是最后一个回执到达的时刻，含之后同步写回执日志与收尾的时间；另记日志写完到强杀。
  const killDelay1 = { fromLastReceiptMs: killMark1 - k1.lastReceiptMark, fromLogsWrittenMs: killMark1 - k1.finishedMark };
  const r1 = await recover(host, killedAt1, pid1);
  await waitReady(host);
  const post1 = await host.call({ op: 'verify' });
  summary.k1 = { burst: k1, killAfterLastReceiptMs: killDelay1, recovery: r1, expected: expected1, afterRecovery: { ...post1, equal: equal(post1) } };
  log('kill K1', JSON.stringify(summary.k1));
  // K3：等账本把样本释放掉（保留期 60 秒健康运行）再强杀引擎：引擎自己已把数据落盘，不依赖重放。
  await sleep(90_000);
  const status3 = await host.status(), pid3 = host.vmPid, killedAt3 = Date.now();
  process.kill(pid3, 'SIGKILL');
  const r3 = await recover(host, killedAt3, pid3);
  await waitReady(host);
  const post3 = await host.call({ op: 'verify' });
  summary.k3 = { note: '样本已释放（超过保留期）后强杀引擎', retainedAtKill: status3.journal.retained, recovery: r3, afterRecovery: { ...post3, equal: equal(post3) } };
  log('kill K3', JSON.stringify(summary.k3));
  // K2：再补报一批，拿到最后一个回执后立刻把宿主和引擎一起 kill -9（之前不调 verify、不读状态），停机超过保留期（90 秒）后重启宿主。
  const k2 = await burst({ host, specs, from, first: R - 2 * minutes * MINUTE, count: minutes, rnd: prng(22), tally, rec });
  const vmPid = host.vmPid, hostPid = host.pid, expected2 = { ...tally.total }, killMark2 = performance.now(), killedAt2 = Date.now();
  process.kill(vmPid, 'SIGKILL');
  process.kill(hostPid, 'SIGKILL');
  const killDelay2 = { fromLastReceiptMs: killMark2 - k2.lastReceiptMark, fromLogsWrittenMs: killMark2 - k2.finishedMark };
  await sampler.stop();
  await new Promise(resolve => (host.exited ? resolve() : host.child.once('exit', resolve)));
  await sleep(90_000);
  const restartedAt = Date.now();
  host = await startHost({ out: ctx.out, name: 'kill', state, binary: ctx.binary });
  const hostUpMs = Date.now() - restartedAt;
  const opened = await host.status();
  const ready = await waitReady(host);
  const readyMs = Date.now() - restartedAt;
  const post2 = await host.call({ op: 'verify' });
  const status2b = await host.status();
  summary.k2 = { note: '宿主与引擎同时 kill -9，停机 90 秒（保留期 60 秒）后重启', burst: k2, killAfterLastReceiptMs: killDelay2, expected: expected2,
    downSeconds: Number(((restartedAt - killedAt2) / 1000).toFixed(1)), hostUpMs, replayTodoAtOpen: opened.journal.replaying?.left ?? null, engineReadyAndReplayDoneMs: readyMs,
    replayedWindows: status2b.health.replayed, afterRecovery: { ...post2, equal: equal(post2) }, engineStateAfter: ready.engine.state };
  log('kill K2', JSON.stringify(summary.k2));
  await host.stop();
  cleanup(ctx, state);
  return finish(ctx, 'kill', summary);
}

// 预算触顶：先量一次突发补报的峰值与落稳值（A），再按「落稳值低于低水位、峰值高于高水位」定预算，在空库上重放同一批（B）：
// 暂停、淘汰（样本保留期满后释放）与压缩之后能否自己恢复、多久；最后（D）一个落稳值卡在低、高水位之间的预算：暂停后不会自己恢复，调大预算后恢复要多久。
// 预算每分钟统计一次，突发的峰值只持续约一分钟，容易漏掉；所以突发期间每 10 秒用同一个预算值触发一次立即统计（设置变更的路径）。
async function budgetPhase(ctx) {
  const nodes = number(ctx.args, 'nodes', 8), hours = number(ctx.args, 'budget-hours', 3), count = hours * 60;
  const specs = producerSpecs(nodes), R = Math.floor(Date.now() / MINUTE) * MINUTE, from = R - 3 * count * MINUTE;
  const segment = n => R - (n + 1) * count * MINUTE; // 第 n 段：每个生产方 count 个窗口，各段互不重叠
  const rec = recorder(join(ctx.out, 'budget-reports.jsonl')), timeline = [];
  let state = stateOf(ctx, 'budget'), host, sampler, stopWatch, step = 'A';
  const used = () => apparent(state);
  const open = async (label, budgetMb) => {
    step = label;
    state = stateOf(ctx, 'budget');
    host = await startHost({ out: ctx.out, name: 'budget', state, binary: ctx.binary, budgetMb });
    await waitReady(host);
    sampler = new Sampler({ file: join(ctx.out, `budget-${label}-samples.jsonl`), host, state, intervalMs: 2000, duEveryMs: 10_000 });
    sampler.start();
    let on = true;
    (async () => {
      while (on) {
        try {
          const s = await host.status();
          timeline.push({ t: Date.now(), label: step, paused: s.budget.paused, used: used(), journalBytes: s.journal.bytes, dead: s.journal.deadBytes, retained: s.journal.retained, reason: s.budget.reason });
        } catch { /* 宿主停了 */ }
        await sleep(2000);
      }
    })();
    stopWatch = () => { on = false; };
  };
  const close = async () => { stopWatch(); await sampler.stop(); await host.stop(); };
  // 等账本把样本释放并压缩完：保留着样本的窗口清零，且目录大小连续 30 秒不变。
  const settle = async () => {
    let last = -1, since = Date.now();
    for (const end = Date.now() + 8 * MINUTE; Date.now() < end; await sleep(2000)) {
      const s = await host.status(), size = used();
      if (size !== last) { last = size; since = Date.now(); }
      if (s.journal.retained === 0 && Date.now() - since >= 30_000) break;
    }
    return used();
  };
  const cycles = label => {
    const rows = timeline.filter(r => r.label === label);
    let pauses = 0, pausedMs = 0, since = null;
    for (const r of rows) {
      if (r.paused && since === null) { since = r.t; pauses++; }
      if (!r.paused && since !== null) { pausedMs += r.t - since; since = null; }
    }
    return { pauses, pausedSeconds: Number((pausedMs / 1000).toFixed(0)), stillPaused: since !== null, firstPausedAt: rows.find(r => r.paused)?.t ?? null };
  };

  // A：标定。预算放得很大，量峰值与落稳值。
  await open('A', 2048);
  let peak = 0;
  const peaks = setInterval(() => { peak = Math.max(peak, used()); }, 2000);
  const a0 = Date.now();
  const burstA = await burst({ host, specs, from, first: segment(0), count, rnd: prng(31), rec });
  const burstASeconds = Number(((Date.now() - a0) / 1000).toFixed(1));
  await sleep(2500);
  clearInterval(peaks);
  const settledA = await settle();
  const sizesA = { peak, settled: settledA, ...breakdown(state), journal: (await host.status()).journal };
  log('budget A', JSON.stringify({ peakMiB: peak / MiB, settledMiB: settledA / MiB }));
  await close();

  // B：空库上重放同一批，预算的低水位在落稳值之上、高水位在峰值之下。
  const budgetB = (settledA / 0.7 + peak / 0.9) / 2 / MiB;
  await open('B', budgetB);
  const force = setInterval(() => host.call({ op: 'budget', mb: budgetB }).catch(() => {}), 10_000);
  const tally = new Tally(), b0 = Date.now();
  const burstB = await burst({ host, specs, from, first: segment(0), count, rnd: prng(31), tally, rec, giveUpAt: Date.now() + 10 * MINUTE });
  const burstBSeconds = Number(((Date.now() - b0) / 1000).toFixed(1)), bEnd = Date.now();
  // 最后一个窗口收下之后，等暂停（若还在）自己解除、目录落稳。
  let resumedAfterBurstSeconds = null;
  for (const end = Date.now() + 6 * MINUTE; Date.now() < end; await sleep(2000)) {
    const s = await host.status();
    if (!s.budget.paused && s.journal.retained === 0) { resumedAfterBurstSeconds = Number(((Date.now() - bEnd) / 1000).toFixed(1)); break; }
  }
  clearInterval(force);
  const settledB = await settle(), actualB = await host.call({ op: 'verify' });
  const runB = { budgetMiB: Number(budgetB.toFixed(1)), highMiB: Number((budgetB * 0.9).toFixed(1)), lowMiB: Number((budgetB * 0.7).toFixed(1)), burst: burstB, burstSeconds: burstBSeconds,
    ...cycles('B'), resumedAfterBurstSeconds, settled: settledB, verify: { expected: tally.total, actual: actualB, equal: tally.total.points === actualB.points && tally.total.requests === actualB.requests } };
  log('budget B', JSON.stringify(runB));

  // D：再补报一段，预算的高水位在峰值之下，而落稳值卡在低、高水位之间：暂停后不会自己恢复。
  const settledD = settledB + settledA, budgetD = settledD / 0.8 / MiB;
  step = 'D';
  await host.call({ op: 'budget', mb: budgetD });
  const forceD = setInterval(() => host.call({ op: 'budget', mb: budgetD }).catch(() => {}), 10_000);
  const d0 = Date.now();
  const burstD = await burst({ host, specs, from, first: segment(1), count, rnd: prng(32), rec, giveUpAt: Date.now() + 3 * MINUTE });
  const dEnd = Date.now();
  await sleep(3 * MINUTE);
  const stateD = { bytes: used(), ...breakdown(state), budget: (await host.status()).budget };
  clearInterval(forceD);
  const raiseAt = Date.now();
  await host.call({ op: 'budget', mb: budgetD * 3 });
  let raisedMs = null;
  for (const end = Date.now() + 2 * MINUTE; Date.now() < end; await sleep(200)) if (!(await host.status()).budget.paused) { raisedMs = Date.now() - raiseAt; break; }
  const probe = await burst({ host, specs: specs.slice(0, 1), from, first: segment(2), count: 1, rnd: prng(33), rec, giveUpAt: Date.now() + 20_000 });
  const runD = { budgetMiB: Number(budgetD.toFixed(1)), highMiB: Number((budgetD * 0.9).toFixed(1)), lowMiB: Number((budgetD * 0.7).toFixed(1)), expectedFloorMiB: Number((settledD / MiB).toFixed(1)),
    burst: burstD, burstSeconds: Number(((dEnd - d0) / 1000).toFixed(1)), ...cycles('D'), stateThreeMinutesAfterBurst: stateD, resumedAfterRaisingBudgetMs: raisedMs, probeWindowAfterwards: probe };
  log('budget D', JSON.stringify(runD));
  await close();
  writeFileSync(join(ctx.out, 'budget-timeline.jsonl'), timeline.map(r => JSON.stringify(r)).join('\n') + '\n');
  const summary = { phase: 'budget', nodes, hours, windowsPerBurst: specs.length * count, A: { burst: burstA, burstSeconds: burstASeconds, sizes: sizesA }, B: runB, D: runD, timelineFile: 'budget-timeline.jsonl' };
  cleanup(ctx, state);
  return finish(ctx, 'budget', summary);
}

// 预算卡在水位之间：暂停由补报突发的瞬时峰值触发，而落稳值高于低水位（低水位 = 预算的 70%）——暂停之后不会自己恢复，调大预算才恢复。
// 在空库上先补一段（预算放得很大）量出落稳值 S1，再按「高水位只比第二段补完后的落稳值高 5%」定预算，补第二段。
async function budgetTrapPhase(ctx) {
  const nodes = number(ctx.args, 'nodes', 8), hours = number(ctx.args, 'budget-hours', 3), count = hours * 60;
  const specs = producerSpecs(nodes), R = Math.floor(Date.now() / MINUTE) * MINUTE, from = R - 3 * count * MINUTE;
  const segment = n => R - (n + 1) * count * MINUTE;
  const state = stateOf(ctx, 'budget-trap'), rec = recorder(join(ctx.out, 'budget-trap-reports.jsonl')), timeline = [];
  const host = await startHost({ out: ctx.out, name: 'budget-trap', state, binary: ctx.binary, budgetMb: 2048 });
  await waitReady(host);
  const sampler = new Sampler({ file: join(ctx.out, 'budget-trap-samples.jsonl'), host, state, intervalMs: 2000, duEveryMs: 10_000 });
  sampler.start();
  let on = true;
  const watching = (async () => {
    while (on) {
      try {
        const s = await host.status();
        timeline.push({ t: Date.now(), paused: s.budget.paused, used: apparent(state), journalBytes: s.journal.bytes, dead: s.journal.deadBytes, retained: s.journal.retained, reason: s.budget.reason });
      } catch { /* 宿主停了 */ }
      await sleep(2000);
    }
  })();
  const settle = async () => {
    let last = -1, since = Date.now();
    for (const end = Date.now() + 8 * MINUTE; Date.now() < end; await sleep(2000)) {
      const s = await host.status(), size = apparent(state);
      if (size !== last) { last = size; since = Date.now(); }
      if (s.journal.retained === 0 && Date.now() - since >= 30_000) break;
    }
    return apparent(state);
  };
  const first = await burst({ host, specs, from, first: segment(0), count, rnd: prng(41), rec });
  const s1 = await settle();
  const floor = 2 * s1, budgetMb = floor * 1.05 / 0.9 / MiB;
  log('budget-trap', JSON.stringify({ settledOneSegmentMiB: s1 / MiB, expectedFloorMiB: floor / MiB, budgetMiB: budgetMb }));
  await host.call({ op: 'budget', mb: budgetMb });
  const force = setInterval(() => host.call({ op: 'budget', mb: budgetMb }).catch(() => {}), 10_000);
  const t0 = Date.now();
  const second = await burst({ host, specs, from, first: segment(1), count, rnd: prng(42), rec, giveUpAt: Date.now() + 3 * MINUTE });
  const burstEnd = Date.now();
  await sleep(3 * MINUTE);
  clearInterval(force);
  const status = await host.status(), after = { bytes: apparent(state), ...breakdown(state), paused: status.budget.paused, reason: status.budget.reason, journal: status.journal };
  const raiseAt = Date.now();
  await host.call({ op: 'budget', mb: budgetMb * 3 });
  let raisedMs = null;
  for (const end = Date.now() + 2 * MINUTE; Date.now() < end; await sleep(200)) if (!(await host.status()).budget.paused) { raisedMs = Date.now() - raiseAt; break; }
  const probe = await burst({ host, specs: specs.slice(0, 1), from, first: segment(2), count: 1, rnd: prng(43), rec, giveUpAt: Date.now() + 20_000 });
  on = false;
  await watching;
  const pausedRows = timeline.filter(r => r.t >= t0 && r.paused);
  const summary = { phase: 'budget-trap', nodes, hours, windowsPerBurst: specs.length * count, first, settledOneSegmentBytes: s1,
    budgetMiB: Number(budgetMb.toFixed(1)), highMiB: Number((budgetMb * 0.9).toFixed(1)), lowMiB: Number((budgetMb * 0.7).toFixed(1)), expectedFloorMiB: Number((floor / MiB).toFixed(1)),
    second, secondBurstSeconds: Number(((burstEnd - t0) / 1000).toFixed(1)), firstPausedAfterSeconds: pausedRows[0] ? Number(((pausedRows[0].t - t0) / 1000).toFixed(0)) : null,
    maxUsedMiB: Number((Math.max(...timeline.filter(r => r.t >= t0).map(r => r.used)) / MiB).toFixed(1)), stateThreeMinutesAfterBurst: after,
    resumedAfterRaisingBudgetMs: raisedMs, probeWindowAfterwards: probe };
  writeFileSync(join(ctx.out, 'budget-trap-timeline.jsonl'), timeline.map(r => JSON.stringify(r)).join('\n') + '\n');
  await sampler.stop();
  await host.stop();
  cleanup(ctx, state);
  return finish(ctx, 'budget-trap', summary);
}

// ---------------------------------------------------------------- 入口

const { values: args, positionals } = parseArgs({ allowPositionals: true, options: {
  host: { type: 'boolean' }, state: { type: 'string' }, binary: { type: 'string' }, 'budget-mb': { type: 'string' }, out: { type: 'string' }, 'keep-state': { type: 'boolean' },
  'idle-minutes': { type: 'string' }, minutes: { type: 'string' }, 'backfill-hours': { type: 'string' }, 'incomplete-hours': { type: 'string' }, 'kill-minutes': { type: 'string' },
  'budget-hours': { type: 'string' }, 'day-hours': { type: 'string' }, nodes: { type: 'string' },
} });

if (args.host) await hostMain({ state: args.state, binary: args.binary, budgetMb: Number(args['budget-mb']) });
else {
  const ctx = makeCtx(args), phases = { idle, steady3: c => steady(c, 3), steady8: c => steady(c, 8), backfill: c => backfillPhase(c), day: c => backfillPhase(c, 'day', 23), kill: killPhase, budget: budgetPhase, 'budget-trap': budgetTrapPhase, query: queryPhase };
  log('输出目录', ctx.out);
  for (const name of positionals) {
    if (!phases[name]) throw new Error(`没有这个阶段：${name}（可选 ${Object.keys(phases).join('、')}）`);
    log(`阶段 ${name} 开始`);
    try { await phases[name](ctx); }
    catch (error) {
      await closeAll();
      console.error(`阶段 ${name} 失败：${error.message}（状态目录留在 ${join(ctx.out, 'state')}，供排查）`);
      process.exit(1);
    }
  }
}
