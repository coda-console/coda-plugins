// 采样调度：只拉本机持有（owner 是本机）的 metrics/source@1 记录，按来源各自排期；另有一条与来源无关的低频维护循环。
//   发现：coda.list / coda.watch 都用 { scope: 'local' }，列表另按 record.owner === 本机 ID 再滤一遍，绝不拉别的机器的来源；
//         watch 只触发一次重新对账，维护循环每轮也对账一次，所以漏掉通知也只晚一轮。
//         本机身份（self()）变成 null 或换了，当场撤掉全部已登记的来源（计时器、在途查询的 signal），在途的结果回来时核对 owner 与是否仍登记，不符就丢弃；身份恢复后再对账建表。
//   排期：每个来源一个计时器，上一轮 sample 真正返回（成功、失败或宿主自己的超时）之后才排下一轮，同一来源绝不重叠；周期 = max(全局周期, 来源声明的周期)，
//         这个实际周期也作为期望间隔交给存储（缺口与计数器断段按它判），全局周期热更新时同步改库里已登记来源的期望间隔；
//         连续失败按 2 的幂退避（至多 5 分钟，来源自己的周期更长就按它的）；一个来源的超时与报错只记在它自己的状态里。
//         在途占位按来源 ID 记在 inflight 里，不随来源撤销而清：身份失效又恢复后，同一来源的新一轮要等原查询 settle 才发。
//         每次 sample 发起时锁定当时的目标 objectId（须是规范 Coda 对象地址，否则不发查询、记错误），并发一枚只会作废、不会恢复的令牌：
//         对账一旦看到这个来源被撤销，或它的 objectId 变了（含 A→B→A 改回），就当场作废令牌（改绑另记一条错误）；结果回来时令牌已作废就丢弃，不写库、不记状态；
//         来源撤销后又恢复，或改绑后又改回，旧查询的回包也不会被新一轮放行。
//         已登记的来源在库里终身绑定一个 objectId，改绑后的下一轮由 store 拒收并记错误（换目标要发布新的来源记录）。
//         本地的超时只记账（记错误、加退避计数、abort signal），不放开在途占位：查询没返回之前不排下一轮；超时后才返回的结果不写库。
//   状态：sample 抛错、超时，或写入被整批拒收（一条都没入库，且有被拒或迟到的样本）都记为 error；annotate 把这些状态并进 storage() 的按来源统计。
//   维护：每 MAINTENANCE_MS 一次 store.maintain()（降采样、过期清理、容量裁剪），不看有没有来源、来源是否停用。
import { normalizeObjectId } from './store.mjs';

export const SOURCE = 'metrics/source@1';
export const SAMPLE_TIMEOUT_MS = 15_000;
export const MAINTENANCE_MS = 60_000;
export const BACKOFF_MAX_MS = 300_000;

const report = what => error => console.error(`观测存储：${what}：${error?.message ?? error}`);
const text = value => typeof value === 'string' && value !== '';
const usable = spec => text(spec?.objectId) && text(spec.name) && text(spec.sourceType) && Number.isInteger(spec.intervalSeconds) && spec.intervalSeconds >= 1;

// store：openStore 的结果；self：() => 本机 ID；notify('ingest' | 'tick' | 'sources')：写入了一批 / 维护完一轮 / 有效来源的集合变了。
export class Scheduler {
  constructor({ coda, store, self, intervalMs, notify, maintenanceMs = MAINTENANCE_MS }) {
    Object.assign(this, { coda, store, self, intervalMs, notify, maintenanceMs });
    this.sources = new Map();
    // 在途的 sample 查询（来源 ID → 原查询 settle 之后才兑现的 promise）：与「有资格采样的来源」分开，撤销来源不清它，
    // 身份恢复后同一来源要等它结束才再发查询；清它的只有原查询真正 settle。
    this.inflight = new Map();
    this.stopped = false;
    this.identity = undefined;
  }

  async start() {
    this.maintenance = setInterval(() => this.tick(), this.maintenanceMs);
    this.maintenance.unref?.();
    await this.reconcile();
    if (this.stopped) return;
    try {
      const watcher = await this.coda.watch(SOURCE, () => this.reconcile(), { scope: 'local' });
      if (this.stopped) watcher.dispose(); else this.watcher = watcher;
    } catch (error) { report('读不到来源记录的变化，靠每轮维护时对账')(error); }
  }

  stop() {
    this.stopped = true;
    clearInterval(this.maintenance);
    this.watcher?.dispose();
    this.drop();
  }

  // 撤掉全部来源：计时器、超时计时器与在途查询的 signal 都停掉；在途的结果回来时因为 gone 被丢弃。
  drop() {
    const had = [...this.sources.values()].some(source => !source.gone);
    for (const source of this.sources.values()) { source.gone = true; if (source.token) source.token.valid = false; clearTimeout(source.timer); clearTimeout(source.deadline); source.abort?.abort(); }
    this.sources.clear();
    if (had && !this.stopped) this.notify('sources');
  }

  // 当前有预览资格的来源 ID：本机持有、未撤销，且当前声明的规范 objectId 与库里登记的绑定一致（还没入过库也算）；
  // 改绑被拒的来源失去资格，旁路预览不再发布它旧对象的预览，历史仍在库里可查可清。
  activeIds() {
    return [...this.sources.values()].filter(source => {
      const bound = this.store.objectOf(source.id);
      return !source.gone && (bound === undefined || bound === normalizeObjectId(source.spec.objectId));
    }).map(source => source.id);
  }

  // 本机身份变了（含变成 null）就当场撤掉旧身份下的全部来源。
  follow(me) {
    if (me === this.identity) return;
    this.identity = me;
    this.drop();
  }

  setIntervalMs(ms) {
    if (ms === this.intervalMs) return;
    this.intervalMs = ms;
    for (const source of this.sources.values()) {
      if (source.gone) continue;
      this.store.retime(source.id, this.interval(source));
      if (!source.running) this.schedule(source);
    }
  }

  // 各来源的当前状态：state 是 idle（还没采过）、ok 或 error，error 是最近一次失败的摘要。
  status() {
    return [...this.sources.values()].filter(source => !source.gone)
      .map(({ id, spec, state, lastSampleAt, error }) => ({ id, objectId: spec.objectId, state, lastSampleAt, ...(error && { error }) }));
  }

  // storage() 的结果并上调度状态：已发现、库里还没有的来源也列出（各档 0 点、lastWriteAt 为 null）；当前失败的来源 lastError 换成这次失败的原因，
  // lastWriteAt 仍是库里最后一次成功写入的时刻。
  annotate(storage) {
    const sources = new Map(storage.sources.map(source => [source.sourceId, source]));
    for (const source of this.sources.values()) {
      const known = sources.get(source.id), objectId = normalizeObjectId(source.spec.objectId), error = source.state === 'error' ? source.error : null;
      if (source.gone || (!known && objectId === null)) continue;
      sources.set(source.id, known ? { ...known, lastError: error ?? known.lastError } : {
        sourceId: source.id, sourceName: source.spec.name, objectId, seriesCount: 0, rawPoints: 0, m1Buckets: 0, m15Buckets: 0, estimatedBytes: 0,
        earliestAt: null, latestAt: null, lastWriteAt: null, lastError: error,
      });
    }
    return { ...storage, sources: [...sources.values()].sort((a, b) => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0)) };
  }

  tick() {
    if (this.stopped) return;
    try { this.store.maintain(); } catch (error) { report('维护失败')(error); }
    this.notify('tick');
    this.reconcile();
  }

  // 同一时刻只有一次对账在跑；它跑着时又来的请求并成一次紧接着的重跑。
  reconcile() {
    this.follow(this.self());
    if (this.reconciling) { this.again = true; return this.reconciling; }
    return this.reconciling = (async () => {
      try {
        do { this.again = false; await this.scan(); } while (this.again && !this.stopped);
      } finally { this.reconciling = null; }
    })();
  }

  async scan() {
    let entries;
    try { entries = await this.coda.list(SOURCE, { scope: 'local' }); } catch (error) { report('列不出来源记录')(error); return; }
    const me = this.self();
    this.follow(me);
    if (this.stopped || !text(me)) return;
    const present = new Map(entries.filter(entry => entry?.owner === me && text(entry.id) && usable(entry.spec)).map(entry => [entry.id, entry.spec]));
    const before = JSON.stringify(this.activeIds().sort());
    for (const source of this.sources.values()) {
      if (present.has(source.id) || source.gone) continue;
      source.gone = true;
      if (source.token) source.token.valid = false;
      clearTimeout(source.timer);
      if (!source.running) this.sources.delete(source.id);
    }
    for (const [id, spec] of present) {
      const known = this.sources.get(id);
      if (!known) {
        const source = { id, owner: me, spec, state: 'idle', lastSampleAt: null, failures: 0, running: false, gone: false };
        this.sources.set(id, source);
        this.schedule(source);
      } else {
        const changed = known.gone || known.spec.intervalSeconds !== spec.intervalSeconds;
        if (known.token?.valid && normalizeObjectId(spec.objectId) !== known.token.target) {
          known.token.valid = false;
          this.fail(known, new Error(`来源 ${id} 的 objectId 在采样期间由 ${known.token.target} 改成了 ${spec.objectId}，丢弃这次结果`));
        }
        known.spec = spec;
        known.gone = false;
        if (changed && !known.running) this.schedule(known);
      }
    }
    if (JSON.stringify(this.activeIds().sort()) !== before) this.notify('sources');
  }

  // 调度实际采用的周期。
  interval(source) { return Math.max(this.intervalMs, source.spec.intervalSeconds * 1000); }

  gap(source) {
    const interval = this.interval(source);
    return source.failures ? Math.min(interval * 2 ** Math.min(source.failures, 6), Math.max(interval, BACKOFF_MAX_MS)) : interval;
  }

  // 从上一轮结束起过一个周期再采；还没采过的马上采。
  schedule(source) {
    clearTimeout(source.timer);
    const delay = source.finishedAt === undefined ? 0 : Math.max(0, source.finishedAt + this.gap(source) - Date.now());
    source.timer = setTimeout(() => this.run(source), delay);
    source.timer.unref?.();
  }

  // 本地超时只记账；占位（running）要等原查询真正返回才放开。
  async run(source) {
    if (this.stopped || source.running || source.gone) return;
    const busy = this.inflight.get(source.id);
    if (busy) { busy.then(() => { if (!this.stopped && !source.gone && !source.running) this.schedule(source); }); return; }
    source.running = true;
    const token = source.token = { valid: true, target: normalizeObjectId(source.spec.objectId) };
    source.abort = new AbortController();
    let timedOut = false;
    source.deadline = setTimeout(() => {
      timedOut = true;
      this.fail(source, new Error(`sample 超过 ${SAMPLE_TIMEOUT_MS} ms 没有返回`));
      source.abort.abort();
    }, SAMPLE_TIMEOUT_MS);
    try {
      const { target } = token;
      if (target === null) throw new Error(`来源 ${source.id} 的 objectId 不是规范 Coda 对象地址（coda://<种类>/<UUID>）：${source.spec.objectId}`);
      const query = this.coda.query({ kind: SOURCE, id: source.id }, 'sample', {}, { timeout: SAMPLE_TIMEOUT_MS, signal: source.abort.signal });
      const held = query.then(() => {}, () => {}).then(() => { if (this.inflight.get(source.id) === held) this.inflight.delete(source.id); });
      this.inflight.set(source.id, held);
      const result = await query;
      if (timedOut || this.stopped || source.gone || !token.valid || source.owner !== this.self()) return;
      if (!Array.isArray(result?.samples)) throw new Error('sample 的结果里没有 samples 数组');
      const { objectId, name, sourceType, intervalSeconds, group } = source.spec;
      const written = this.store.ingest({ sourceId: source.id, objectId: target, name, sourceType, intervalSeconds, expectedIntervalMs: this.interval(source), group }, result.samples);
      const refused = written.accepted === 0 && (written.rejected > 0 || written.late > 0);
      if (!refused) Object.assign(source, { state: 'ok', lastSampleAt: Date.now(), failures: 0, error: undefined });
      this.notify('ingest');
      if (refused) throw new Error(`写入被整批拒收：${[...new Set(written.errors.map(error => error.code)), ...(written.late ? [`late ×${written.late}（落在细档已裁剪的时段）`] : [])].join('、')}`);
    } catch (error) {
      if (!timedOut && !this.stopped && !source.gone && token.valid) this.fail(source, error);
    } finally {
      clearTimeout(source.deadline);
      source.token = null;
      source.running = false;
      source.finishedAt = Date.now();
      if (source.gone) { if (this.sources.get(source.id) === source) this.sources.delete(source.id); }
      else if (!this.stopped) this.schedule(source);
    }
  }

  fail(source, error) {
    source.failures++;
    Object.assign(source, { state: 'error', error: String(error?.message ?? error).slice(0, 500) });
  }
}
