// observe 的生产方辅助库：声明静态指标目录、预绑定句柄、按自然分钟封窗，经 observe/inbox@1 上报。只用 Node 内置模块。
// 正本在 plugins/observe/producer/，别的生产方照抄成副本（scripts/check-plugins.mjs 的 COPIES 逐字核对），改一份要同步全部副本。
//
//   const producer = createProducer({ coda, catalog: { version: 1, from: 1767225600000, metrics: [
//     { name: 'requests_total', type: 'counter', unit: '1', help: '请求数', labels: { route: ['list', 'read', 'other'] } },
//   ] } });
//   const listed = producer.bind('requests_total', { route: 'list' }); // 声明时绑定，值不在枚举里就地报错
//   producer.start();
//   listed.inc(); // 热路径：只对预分配的槽位做数值加减，不拼字符串、不查字典、不建对象、不派发异步任务
//
// 约束：标签只能取目录里的枚举值；热路径上不能有动态值（要按动态值分类，先在代码里映射到枚举值再用对应句柄）；
// catalog.from 写死在代码里，重启后不变，不能取运行时的时间。窗口、目录与回执的规则见 observe 的 README「上报」。
//
// 窗口：每个进程只用一个对齐整分钟的定时器，每到整分钟封一个自然分钟窗口 [end − 1 分钟, end)：计数器与直方图桶取窗口增量，
// 读数取最后一次 set 的值（至今没设过的不报；这一分钟没再设就沿用上一次的值）。所有已绑定的句柄都写进完整性清单，没变化的计数器显式报 0。
// 封窗之后内容不再改，重试发的是同一份对象。进程停止时当前这一分钟没封的计数丢弃。封窗晚到（超过 1 秒）或错过边界时，增量拆不到各分钟，
// 这个窗口不报；清槽越过了边界的话，紧接着的下一个窗口也不报（计入 stats().late），不谎报完整。
// 找不到 observe 或无权上报时不攒数据；待报队列至多 QUEUE_MAX 个窗口，满了丢最旧的并计数。

import { normalizeCatalog } from './observe-catalog.mjs';

export const INBOX = 'observe/inbox@1';
export const MINUTE = 60_000;
export const QUEUE_MAX = 60;
const CALL_TIMEOUT_MS = 30_000;
const BACKOFF_MAX_TICKS = 8;
// 定时器与分钟边界的容差：早到、晚到都不超过它才算「这一分钟」。
const TOLERANCE_MS = 1000;

const defaultClock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimeout: timer => clearTimeout(timer),
};

// 经宿主发现并调用本机的 observe：本机收件记录用 list({ scope: 'local' }) 找，report 用 coda.call。
const codaTransport = coda => ({
  async discover() { return (await coda.list(INBOX, { scope: 'local' }))[0] ?? null; },
  report: (entry, body, signal) => coda.call({ kind: INBOX, id: entry.id }, 'report', body, { signal, timeout: CALL_TIMEOUT_MS }),
});

class CounterHandle {
  value = 0;
  inc(n = 1) { this.value += n; }
}
class GaugeHandle {
  value = NaN;
  set(v) { this.value = v; }
}
class HistogramHandle {
  constructor(bounds) {
    this.bounds = Float64Array.from(bounds);
    this.counts = new Float64Array(bounds.length + 1);
  }
  // 桶界含上界（le）：值不大于第 i 个桶界就计入第 i 桶，比最高桶界大的计入末项。
  observe(v) {
    const { bounds, counts } = this;
    let i = 0;
    while (i < bounds.length && v > bounds[i]) i++;
    counts[i]++;
  }
}

export class Producer {
  // coda：宿主的 coda 对象（默认走 observe/inbox@1）；transport：{ discover(), report(target, body, signal) }，进程内直接上报时换掉；
  // collect：每次封窗前同步调一次，供生产方把进程内已有的计数与读数写进句柄；clock：{ now, setTimeout, clearTimeout }，测试换成假的。
  constructor({ coda, transport = codaTransport(coda), catalog, clock = defaultClock, collect }) {
    // 目录先序列化成实际上报的形态（JSON 往返一次，稀疏数组、undefined 在这里就现形），再用与 observe 收件同一份的校验检查，不合规就地抛错。
    // 封存的就是这一份：之后改调用方手里的对象，上报的内容也不变。
    this.catalog = JSON.parse(JSON.stringify(catalog));
    normalizeCatalog(this.catalog);
    this.defs = new Map(this.catalog.metrics.map(metric => [metric.name, metric]));
    Object.assign(this, { transport, clock, collect });
    this.series = []; // 每个已绑定的句柄：{ def, labels, handle }
    this.bound = new Map();
    this.queue = []; // 已封好、待报的窗口：{ start, end, body }
    this.state = 'unknown'; // unknown：还没发现过；ready；absent：没有 observe；forbidden：无权上报
    this.target = null;
    this.failures = 0;
    this.skip = 0;
    this.sealed = 0;
    this.late = 0; // 封得太晚、没法报的窗口数
    this.lateOpen = false; // 上一次封窗晚了：这个窗口一开头的打点已经被它清掉
    this.dropped = 0;
    this.sent = 0;
    this.diagnostic = null;
  }

  // 为一个标签组合拿句柄；同一组合永远是同一个句柄。标签键须恰好是目录里声明的，值须在枚举里，否则抛错。
  bind(name, labels = {}) {
    const def = this.defs.get(name);
    if (!def) throw new Error(`目录里没有指标 ${name}`);
    const keys = Object.keys(def.labels ?? {}).sort();
    if (Object.keys(labels).length !== keys.length || keys.some(key => !(key in labels))) throw new Error(`指标 ${name} 的标签须恰好是 ${keys.join('、') || '（无）'}`);
    for (const key of keys) if (!def.labels[key].includes(labels[key])) throw new Error(`指标 ${name} 的标签 ${key} 的值 ${labels[key]} 不在声明的枚举里`);
    const id = JSON.stringify([name, keys.map(key => labels[key])]);
    let found = this.bound.get(id);
    if (!found) {
      const handle = def.type === 'counter' ? new CounterHandle() : def.type === 'gauge' ? new GaugeHandle() : new HistogramHandle(def.buckets);
      found = { def, labels: keys.length ? Object.fromEntries(keys.map(key => [key, labels[key]])) : undefined, handle };
      this.bound.set(id, found);
      this.series.push(found);
    }
    return found.handle;
  }

  // 为指标的每个标签组合各拿一个句柄：[{ labels, handle }]。
  bindAll(name) {
    const def = this.defs.get(name);
    if (!def) throw new Error(`目录里没有指标 ${name}`);
    let combos = [{}];
    for (const [key, values] of Object.entries(def.labels ?? {})) combos = combos.flatMap(combo => values.map(value => ({ ...combo, [key]: value })));
    return combos.map(labels => ({ labels, handle: this.bind(name, labels) }));
  }

  start() {
    const now = this.clock.now();
    this.sealed = Math.floor(now / MINUTE) * MINUTE;
    this.timer = this.clock.setTimeout(() => this.#tick(), this.sealed + MINUTE - now);
    this.abort = new AbortController();
    void this.#pump();
  }

  stop() {
    this.stopped = true;
    this.clock.clearTimeout(this.timer);
    this.abort?.abort();
  }

  // 与 observe 的连通状态、待报与已完成的窗口数、丢弃数，以及最近一条诊断（forbidden、被拒收、被丢弃的窗口、collect 出错）。
  stats() { return { state: this.state, pending: this.queue.length, sent: this.sent, dropped: this.dropped, late: this.late, diagnostic: this.diagnostic }; }

  #note(code, message) { this.diagnostic = { code, message, at: this.clock.now() }; }

  // 提早 1 秒内到也算这一分钟；下一次对齐到下一个整分钟。
  // 两件事分开判：
  // 1. 这个窗口的增量能不能归到一个分钟：晚到超过 1 秒（槽位里混着边界前后的打点），或错过了一个以上的边界（槽位里是好几分钟的累计），都不能，这个窗口不报。
  // 2. 这次清槽有没有越过边界、吃掉下一个窗口开头的打点：晚到超过 1 秒算；错过了边界（事件循环卡住一分钟以上）后补封，
  //    只要清槽在可归属的边界之后（哪怕在容差内）也算，因为这个窗口已被丢弃，边界之后到清槽之间的打点没有地方可算，下一个窗口也不报；
  //    清槽恰好落在边界上（比如时钟跳变后回调正好在整分钟）没吃掉任何打点，下一个窗口照常报。
  #tick() {
    const now = this.clock.now(), end = Math.floor((now + TOLERANCE_MS) / MINUTE) * MINUTE;
    this.timer = this.clock.setTimeout(() => this.#tick(), end + MINUTE - now);
    if (end <= this.sealed) return;
    const late = now - end > TOLERANCE_MS;
    const missed = end - this.sealed > MINUTE;
    const reliable = !late && !missed && !this.lateOpen;
    this.lateOpen = late || (missed && now > end);
    this.sealed = end;
    this.#seal(end, reliable);
    if (this.skip > 0) this.skip--;
    else void this.#pump();
  }

  // 封窗：读出并清零每个句柄；封窗不可靠、没有 observe、无权上报、窗口早于目录生效起点或没有任何样本时，读完就丢，不排队。
  #seal(end, reliable) {
    try { this.collect?.(); } catch (error) { this.#note('collect', `封窗前采集出错：${error.message}`); }
    const start = end - MINUTE, samples = [], manifest = [];
    for (const { def, labels, handle } of this.series) {
      const base = labels ? { metric: def.name, labels } : { metric: def.name };
      if (def.type === 'counter') {
        const item = { ...base, value: handle.value };
        handle.value = 0;
        samples.push(item);
        manifest.push(item);
      } else if (def.type === 'gauge') {
        if (Number.isNaN(handle.value)) continue;
        const item = { ...base, value: handle.value, observedAt: end };
        samples.push(item);
        manifest.push(item);
      } else {
        const counts = Array.from(handle.counts);
        handle.counts.fill(0);
        samples.push({ ...base, buckets: def.buckets, counts });
        manifest.push({ ...base, count: counts.reduce((a, b) => a + b, 0) });
      }
    }
    if (!reliable) {
      this.late++;
      this.#note('late', `窗口 ${start} 的封窗晚到或接在晚到的封窗之后，增量拆不到各分钟，不报`);
      return;
    }
    if (!samples.length || start < this.catalog.from || this.state === 'absent' || this.state === 'forbidden') return;
    this.queue.push({ start, end, body: { catalog: this.catalog, window: { start, end }, samples, manifest } });
    if (this.queue.length > QUEUE_MAX) {
      const lost = this.queue.shift();
      this.dropped++;
      this.#note('dropped', `待报队列超过 ${QUEUE_MAX} 个窗口，丢弃了最旧的窗口 ${lost.start}`);
    }
  }

  async #pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      if (this.state !== 'ready' && !await this.#discover()) return;
      await this.#flush();
    } finally { this.pumping = false; }
  }

  async #discover() {
    try {
      this.target = await this.transport.discover();
    } catch (error) {
      if (this.stopped) return false;
      if (error?.code === 'not_found') this.state = 'absent';
      else if (error?.code === 'forbidden') this.#forbidden(error);
      else this.#note(error?.code ?? 'error', `找 observe 失败：${error?.message}`);
      return false;
    }
    if (this.stopped) return false;
    this.state = this.target ? 'ready' : 'absent';
    this.failures = this.skip = 0;
    return this.state === 'ready';
  }

  #forbidden(error) {
    this.state = 'forbidden';
    this.#note('forbidden', `没有权限向 observe 上报：${error.message}`);
  }

  // 按先后一个个报，队首报完才报下一个。失败、结果未知、observe 暂时不可用时，下一个整分钟用同一份报文再试（间隔 1、2、4、8 分钟）。
  async #flush() {
    while (this.queue.length && !this.stopped) {
      const item = this.queue[0];
      let receipt;
      try { receipt = await this.transport.report(this.target, item.body, this.abort.signal); }
      catch (error) {
        if (this.stopped) return;
        if (this.#failed(error, item)) continue;
        return;
      }
      // 回执只对应发出去的那个窗口：等回执期间队列满了、把它挤掉的话，晚到的回执不再算数，不能动现在的队首。
      if (!this.queue.includes(item)) continue;
      const bad = receipt.rejected ?? [];
      if (bad.length) this.#note('rejected', `窗口 ${item.start} 有 ${bad.length} 条被拒收：${[...new Set(bad.map(entry => entry.reason))].join('、')}`);
      // 冲突按回执处理，不再重发；其余等到 written 才算完成：accepted 只说明 observe 已落账本，到 written 前继续按同一份报文确认。
      if (receipt.state === 'written' || bad.some(entry => entry.reason === 'conflict' || entry.reason === 'manifest_conflict')) {
        this.queue.splice(this.queue.indexOf(item), 1);
        this.sent++;
        this.failures = this.skip = 0;
      } else {
        this.#backoff();
        return;
      }
    }
  }

  // 返回 true：这个窗口已丢弃，接着报下一个；false：停下，之后再试。
  #failed(error, item) {
    const queued = this.queue.includes(item);
    switch (error?.code) {
      case 'not_found':
        this.state = 'absent';
        this.failures = this.skip = 0;
        return false;
      case 'forbidden':
        this.#forbidden(error);
        this.failures = this.skip = 0;
        return false;
      case 'invalid_input':
      case 'conflict':
        // 这份报文本身不被接受，原样重发结果相同。
        if (queued) {
          this.queue.splice(this.queue.indexOf(item), 1);
          this.#note(error.code, `窗口 ${item.start} 被 observe 整份拒收：${error.message}`);
        }
        return true;
      default:
        if (!queued) return true;
        this.#backoff();
        return false;
    }
  }

  #backoff() {
    this.failures++;
    this.skip = Math.min(2 ** (this.failures - 1), BACKOFF_MAX_TICKS) - 1;
  }
}

export const createProducer = options => new Producer(options);
