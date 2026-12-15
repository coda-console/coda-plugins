// observe 自己的健康指标：用生产方辅助库（producer/observe-producer.mjs）上报，生产方身份固定为 observe。
// 传输走进程内，直接交给 Observe.ingest（同一套目录校验、账本与回执，不绕宿主、不走网络）。
// 计数从账本的健康计数里按分钟取增量（collect 在封窗前同步调），引擎重启在引擎就绪通知里直接计；
// 引擎的内存与 CPU 读引擎自己的 /metrics（带凭据），每分钟读一次，不起 ps 子进程。
import { createProducer } from '../producer/observe-producer.mjs';

export const SELF_PRODUCER = 'observe';
// 目录的生效起点写死；改目录（任何一个字，包括说明与枚举）必须升版本号并换新的 from，新版本的 from 不早于已收窗口的终点，否则旧账本会拒收。
// 每个版本的摘要记在 test/plugins/observe/self-metrics-catalog.test.mjs 的快照里，内容变了而版本没升，测试就红。
// 版本 2：observe_ingest_windows_total 的 result 改成 accepted / replay / rejected（版本 1 是 duplicate）。
// from 取版本 1 可能覆盖到的窗口之后的整日：2026-12-16T00:00:00Z，在它之前 observe 不报自己的指标。
export const CATALOG = {
  version: 2,
  from: 1797379200000,
  metrics: [
    { name: 'observe_ingest_windows_total', type: 'counter', unit: '1', help: 'report 调用的结果：accepted 收下了新样本，replay 没有新样本、没有拒收项、全是已收过的重放，rejected 一条新样本都没收下且有拒收（整份被拒，或样本全被拒、如全部冲突）', labels: { result: ['accepted', 'replay', 'rejected'] } },
    {
      name: 'observe_rejected_samples_total', type: 'counter', unit: '1', help: '按原因的拒收数（逐条样本的原因与整份拒收的原因同一张表）',
      labels: { reason: ['shape', 'metric', 'label_key', 'label_missing', 'label_value', 'buckets', 'value', 'timestamp', 'duplicate', 'conflict', 'manifest_conflict',
        'forbidden', 'invalid_input', 'catalog_conflict', 'engine', 'paused', 'replaying', 'unavailable', 'service_unavailable', 'storage_error', 'other'] },
    },
    { name: 'observe_replay_windows_total', type: 'counter', unit: '1', help: '引擎重新就绪后重放写进引擎的窗口数' },
    { name: 'observe_conflicts_total', type: 'counter', unit: '1', help: '同一样本键收到不同值的冲突数' },
    { name: 'observe_engine_restarts_total', type: 'counter', unit: '1', help: '引擎就绪的次数（含启动），按上次退出的分类', labels: { exit: ['clean', 'unknown', 'abnormal'] } },
    { name: 'observe_budget_paused', type: 'gauge', unit: '1', help: '磁盘预算暂停入库为 1，否则为 0' },
    { name: 'observe_journal_bytes', type: 'gauge', unit: 'bytes', help: '上报账本的字节数' },
    { name: 'observe_engine_resident_memory_bytes', type: 'gauge', unit: 'bytes', help: '引擎进程常驻内存（引擎 /metrics 的 process_resident_memory_bytes）' },
    { name: 'observe_engine_cpu_seconds', type: 'gauge', unit: 'seconds', help: '引擎进程累计 CPU 时间（引擎 /metrics 的 process_cpu_seconds_total）' },
  ],
};

const REASONS = new Set(CATALOG.metrics[1].labels.reason);

// 一个回执算哪一类：有新样本被收下的是 accepted；没有新样本时，有拒收项（比如样本全部冲突）的是 rejected，
// 否则有已收过的同值样本的是 replay；什么样本都没带的窗口（只有清单）按 accepted。
export function resultOf({ samples, rejected }) {
  if (samples.accepted > 0) return 'accepted';
  if (rejected.length) return 'rejected';
  return samples.duplicates > 0 ? 'replay' : 'accepted';
}
const READ_TIMEOUT_MS = 5_000;

export class SelfMetrics {
  // observe：{ journal, budget, engine, inbox, ingest(input, caller), onEngineRestart(listener) }（main.mjs 的 Observe）。
  constructor(observe, { clock, fetch = globalThis.fetch } = {}) {
    Object.assign(this, { observe, fetch });
    this.last = new Map(); // 健康计数上次读到的累计值
    const producer = this.producer = createProducer({
      clock, catalog: CATALOG, collect: () => this.#collect(),
      transport: {
        discover: async () => (observe.inbox.local ? {} : null),
        report: (_, body) => observe.ingest(body, { machine: observe.inbox.local.machine, plugin: SELF_PRODUCER }),
      },
    });
    const by = (name, key, values) => Object.fromEntries(values.map(value => [value, producer.bind(name, { [key]: value })]));
    this.windows = by('observe_ingest_windows_total', 'result', ['accepted', 'replay', 'rejected']);
    this.rejected = by('observe_rejected_samples_total', 'reason', [...REASONS]);
    this.restarts = by('observe_engine_restarts_total', 'exit', ['clean', 'unknown', 'abnormal']);
    this.replayed = producer.bind('observe_replay_windows_total');
    this.conflicts = producer.bind('observe_conflicts_total');
    this.paused = producer.bind('observe_budget_paused');
    this.journalBytes = producer.bind('observe_journal_bytes');
    this.memory = producer.bind('observe_engine_resident_memory_bytes');
    this.cpu = producer.bind('observe_engine_cpu_seconds');
    // 引擎第一次就绪的通知可能早于 start()，所以在构造时就订阅。
    this.subscription = observe.onEngineRestart(({ previousExit }) => (this.restarts[previousExit] ?? this.restarts.unknown).inc());
  }

  start() { this.producer.start(); }
  stop() {
    this.subscription.dispose();
    this.producer.stop();
  }
  stats() { return this.producer.stats(); }
  window(result) { this.windows[result].inc(); }

  #flow(handle, key, total) {
    handle.inc(total - (this.last.get(key) ?? 0));
    this.last.set(key, total);
  }

  // 封窗前同步调：账本健康计数取增量，读数取当前值，再发起这一分钟的引擎资源读取。
  #collect() {
    const { journal, budget } = this.observe, { health } = journal, status = budget.status();
    this.#flow(this.replayed, 'replayed', health.replayed);
    this.#flow(this.conflicts, 'conflicts', health.conflicts);
    for (const [reason, count] of Object.entries(health.rejected)) this.#flow(this.rejected[reason] ?? this.rejected.other, reason, count);
    this.paused.set(status.paused || status.error !== null ? 1 : 0);
    this.journalBytes.set(journal.bytes);
    void this.#readEngine();
  }

  // 读不到（引擎没就绪、请求失败、没有这一项）就把读数置成 NaN：封窗时不报，这一分钟是缺口，不当 0。
  async #readEngine() {
    if (this.reading) return;
    this.reading = true;
    let memory = NaN, cpu = NaN;
    try {
      const access = this.observe.engine.access();
      const response = access && await this.fetch(`${access.url}/metrics`, { headers: access.headers, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
      if (response?.ok) {
        const text = await response.text();
        const read = name => Number(new RegExp(`^${name} (\\S+)$`, 'm').exec(text)?.[1]);
        memory = read('process_resident_memory_bytes');
        cpu = read('process_cpu_seconds_total');
      }
    } catch { /* 这一分钟没有读数 */ } finally {
      this.memory.set(memory);
      this.cpu.set(cpu);
      this.reading = false;
    }
  }
}
