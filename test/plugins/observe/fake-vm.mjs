// 上报链路测试共用：假的 VM HTTP（导入、强制刷新、导出，带 Basic Auth）与假的引擎（状态、访问、重启通知）。
// 假 VM 照真引擎的几条行为：导入的样本先在内存里，persist() 才算落盘，kill() 丢掉没落盘的；同一序列同一毫秒只留最大值（1ms 去重）；
// 导入按行解析，坏行跳过、整批照样 204。假 VM 认引擎代次：每代进程的凭据不同，旧一代的凭据、以及进程已死（kill 之后）时到达的请求
// 一律 401，同真进程死掉、换了密码一样；请求在途中停下等时（hold、pause），恢复后再核对一次。
// pause：{ after, hit, gate } 时，再放过 after 个请求后，下一个请求到达时调 hit() 并停在 gate 上，供测试在固定的 I/O 点插入强杀。
import { open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { realClock } from '../../../plugins/observe/lib/clock.mjs';
import { Inbox } from '../../../plugins/observe/lib/inbox.mjs';
import { Journal } from '../../../plugins/observe/lib/journal.mjs';
import { VmWriter } from '../../../plugins/observe/lib/vm.mjs';

const AUTH = 'Basic ' + Buffer.from('observe:secret').toString('base64');
const seriesKey = metric => JSON.stringify(Object.entries(metric).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

// 同一序列同一毫秒只留最大值。
const keep = (store, key, sample) => { const old = store.get(key); if (!old || sample.value > old.value) store.set(key, sample); };

export async function fakeVm(t) {
  const vm = {
    memory: new Map(), disk: new Map(), imports: 0, batches: [], generation: 0, alive: false, requests: [], pause: null,
    queryRange: null, // (params) => ({ status?, body }) 回 /api/v1/query_range；没设就 404
    queries: [], // 收到的 query_range 参数
    exports: [], // 收到的 export 参数
    fail: null, // 导入回这个状态码
    drop: null, // (line) => true 的行被静默跳过
    round: null, // (line) => 引擎实际存下的值（模拟丢精度）
    hold: null, // 导入前等这个 Promise
    persist() { for (const [key, sample] of vm.memory) keep(vm.disk, key, sample); vm.memory.clear(); },
    kill() { vm.memory.clear(); vm.alive = false; },
    samples() {
      const all = new Map(vm.disk);
      for (const [key, sample] of vm.memory) keep(all, key, sample);
      return [...all.values()];
    },
    find(name, labels = {}) {
      return vm.samples().filter(s => s.metric.__name__ === name && Object.entries(labels).every(([k, v]) => s.metric[k] === v));
    },
  };
  const live = req => vm.alive && req.headers.authorization === AUTH && req.headers['x-engine-generation'] === String(vm.generation);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    vm.requests.push(`${req.headers['x-engine-generation']} ${url.pathname}`);
    if (!live(req)) { res.writeHead(401); return res.end(); }
    let body = '';
    for await (const chunk of req) body += chunk;
    if (vm.pause && vm.pause.after-- === 0) {
      const { hit, gate } = vm.pause;
      vm.pause = null;
      hit();
      await gate;
    }
    if (url.pathname === '/api/v1/import' && vm.hold) await vm.hold;
    if (!live(req)) { res.writeHead(401); return res.end(); }
    if (url.pathname === '/api/v1/import') {
      if (vm.fail) { res.writeHead(vm.fail); return res.end('boom'); }
      vm.imports++;
      const batch = [];
      vm.batches.push(batch);
      for (const text of body.split('\n')) {
        if (!text) continue;
        let line;
        try { line = JSON.parse(text); } catch { continue; }
        batch.push(line.metric.__name__);
        if (vm.drop?.(line)) continue;
        keep(vm.memory, `${seriesKey(line.metric)}@${line.timestamps[0]}`, { metric: line.metric, value: vm.round ? vm.round(line) : line.values[0], ts: line.timestamps[0] });
      }
      res.writeHead(204);
      return res.end();
    }
    if (url.pathname === '/internal/force_flush') { res.writeHead(200); return res.end(); }
    if (url.pathname === '/api/v1/export') {
      // match[] 可以多个（取并集），每个选择器的条件是 key="value"（相等）或 key=~"regex"（整串匹配）。
      const selectors = url.searchParams.getAll('match[]').map(text => [...text.matchAll(/(\w+)(=~|=)"((?:[^"\\]|\\.)*)"/g)].map(m => [m[1], m[2] === '=' ? v => v === m[3] : v => new RegExp(`^(?:${m[3]})$`).test(v)]));
      const start = Math.round(Number(url.searchParams.get('start')) * 1000), end = Math.round(Number(url.searchParams.get('end')) * 1000);
      vm.exports.push(Object.fromEntries(url.searchParams));
      const out = vm.samples().filter(s => s.ts >= start && s.ts <= end && selectors.some(list => list.every(([k, test]) => test(s.metric[k] ?? ''))));
      res.writeHead(200);
      return res.end(out.map(s => JSON.stringify({ metric: s.metric, values: [s.value], timestamps: [s.ts] })).join('\n'));
    }
    if (url.pathname === '/api/v1/query_range' && vm.queryRange) {
      const params = new URLSearchParams(body || url.search);
      vm.queries.push(Object.fromEntries(params));
      const { status = 200, body: out } = await vm.queryRange(params);
      res.writeHead(status, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(out));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  vm.url = `http://127.0.0.1:${server.address().port}`;
  return vm;
}

// 假引擎：ready() 就绪并发出重启通知（previousExit），down() 进入退避。access 指向假 VM。
export function fakeEngine(vm) {
  const listeners = new Set();
  const engine = {
    state: 'stopped', generation: 0,
    status: () => ({ state: engine.state, reason: engine.state === 'ready' ? null : '假引擎没在跑', generation: engine.generation }),
    access: () => (engine.state === 'ready' ? { url: vm.url, headers: { authorization: AUTH, 'x-engine-generation': String(engine.generation) } } : null),
    onRestart(fn) { listeners.add(fn); return { dispose: () => listeners.delete(fn) }; },
    ready(previousExit) {
      engine.generation++;
      engine.state = 'ready';
      vm.generation = engine.generation;
      vm.alive = true;
      return Promise.all([...listeners].map(fn => fn({ generation: engine.generation, previousExit })));
    },
    down() { engine.state = 'backoff'; vm.kill(); },
  };
  return engine;
}

export const LOCAL = { machine: 'machine-a', node: 'n1' };
export const caller = (plugin = 'producer-a', extra = {}) => ({ machine: LOCAL.machine, plugin, ...extra });

// 一套上报链路：账本、收件、假引擎与假 VM。budget 控制预算放不放行。
export async function rig(t, { dir, clock = realClock, vm, engine, budget = { ok: true }, ...options } = {}) {
  vm ??= await fakeVm(t);
  engine ??= fakeEngine(vm);
  const gate = () => engine.state !== 'ready' ? { ok: false, reasonCode: 'engine', reason: '引擎不在就绪状态' }
    : budget.ok ? { ok: true } : { ok: false, reasonCode: 'paused', reason: '已暂停入库：预算触顶' };
  const journal = new Journal({ dir, engine, clock, gate, writer: new VmWriter({ timeoutMs: 2_000 }), ...options });
  await journal.open();
  const subscription = engine.onRestart(event => journal.onEngineRestart(event));
  const inbox = new Inbox({ journal, stateDir: dir, clock });
  inbox.local = LOCAL;
  // 同模块停用：不再听引擎、关掉账本。
  const close = async () => { subscription.dispose(); await journal.stop(); };
  t.after(close);
  return { vm, engine, journal, inbox, budget, clock, close };
}

export const MINUTE = 60_000;

// 一份目录：计数器（带枚举标签）、读数、直方图。
export const catalog = (version = 1, from = 0, extra = {}) => ({
  version, from,
  metrics: [
    { name: 'requests_total', type: 'counter', unit: '1', help: '请求数', labels: { route: ['list', 'read', 'other'] } },
    { name: 'queue_depth', type: 'gauge', unit: '1', help: '队列长度' },
    { name: 'latency_seconds', type: 'histogram', unit: 'seconds', help: '耗时', labels: {}, buckets: [0.1, 1] },
    ...extra.metrics ?? [],
  ],
});

// 样本对应的完整性清单：每条样本一项，计数器与读数附值，直方图附窗口内总数。
export const manifestOf = samples => samples.map(({ metric, labels, value, observedAt, counts }) => ({
  metric, ...labels ? { labels } : {},
  ...counts ? { count: counts.reduce((a, b) => a + b, 0) } : { value, ...observedAt === undefined ? {} : { observedAt } },
}));

// 窗口 [start, start + 1 分钟) 的一份完整报文（清单列出全部样本）。
export const report = (start, { value = 3, catalogVersion = 1, from = 0, manifest = true, samples } = {}) => {
  const list = samples ?? [
    { metric: 'requests_total', labels: { route: 'list' }, value },
    { metric: 'queue_depth', value: 2, observedAt: start + MINUTE },
    { metric: 'latency_seconds', buckets: [0.1, 1], counts: [1, 4, 0] },
  ];
  return { catalog: catalog(catalogVersion, from), window: { start, end: start + MINUTE }, samples: list, ...manifest ? { manifest: manifestOf(list) } : {} };
};

// 会出错的文件打开：faults 里排着的故障按文件名后缀命中一次。short 只写一半并如实报一半（短写）；
// fail 写一半后抛错（如磁盘写满）；lie 写一半却报全写完了；hold 等 until 兑现后再照常写（卡在追加中途），停下时调 hit()（有的话）。
// open、close：打开或关闭这个路径时抛 EACCES（关闭时句柄照样关掉）。skip：先放过这么多次写入再发作。
const WRITES = ['short', 'fail', 'lie', 'hold'];
const denied = () => Object.assign(new Error('permission denied'), { code: 'EACCES' });
export function faultyOpen(faults) {
  const take = (path, kinds) => {
    const i = faults.findIndex(f => path.endsWith(f.file) && kinds.includes(f.kind));
    return i < 0 ? null : faults.splice(i, 1)[0];
  };
  return async (path, flags) => {
    if (take(path, ['open'])) throw denied();
    const handle = await open(path, flags);
    const fire = async (fault, buffer, offset, length) => {
      if (fault.kind === 'hold') { fault.hit?.(); await fault.until; return handle.write(buffer, offset, length); }
      const half = Math.max(1, length >> 1);
      await handle.write(buffer, offset, half);
      if (fault.kind === 'fail') throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      return { bytesWritten: fault.kind === 'short' ? half : length };
    };
    return {
      write(buffer, offset, length) {
        const i = faults.findIndex(f => path.endsWith(f.file) && WRITES.includes(f.kind));
        if (i < 0 || faults[i].skip-- > 0) return handle.write(buffer, offset, length);
        return fire(faults.splice(i, 1)[0], buffer, offset, length);
      },
      read: (...args) => handle.read(...args),
      sync: () => handle.sync(),
      async close() {
        await handle.close();
        if (take(path, ['close'])) throw denied();
      },
    };
  };
}
