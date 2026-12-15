// observe 的磁盘预算：统计整个插件状态目录（引擎数据、凭据，以及后续的账本、待重放数据与缓存）的字节数和所在磁盘的剩余空间，
// 用高、低水位决定暂停或恢复入库。时间保留与磁盘停写线是引擎参数，同一份取值也交给引擎（engine.mjs）。
import { lstat, readdir, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { realClock } from './clock.mjs';

const MiB = 2 ** 20, GiB = 2 ** 30;

// 默认值取自 Mac 上的容量实测（plugins/observe/BENCHMARK.md「磁盘预算默认值」）：8 个节点、每节点 150 条序列、再加 40 个本机生产方，
// 补满 24 小时窗口账本约 125 MB、引擎 30 天约 70 MB；预算是上限不是占用，留够余量，高水位与低水位的间隔（预算的 20%）大于补报突发的瞬时峰值。
export const DEFAULTS = Object.freeze({
  maxBytes: GiB, // 状态目录的字节预算，可由设置 observe.storageBudgetMB 改
  highRatio: 0.9, // 状态目录达到预算的这个比例就暂停入库
  lowRatio: 0.7, // 暂停后降到这个比例以下才恢复
  retentionPeriod: '30d', // 引擎 -retentionPeriod
  minFreeDiskSpaceBytes: GiB, // 引擎 -storage.minFreeDiskSpaceBytes：剩余空间低于它，引擎自己停写
  freeMarginBytes: 512 * MiB, // 剩余空间低于停写线加一份余量时 observe 先暂停，回到停写线加两份余量才恢复
  intervalMs: 60_000, // 统计周期
});

// 目录总字节数（文件与符号链接本身的大小）。引擎合并时会删文件和分区目录，统计途中消失的不算。
export async function directoryBytes(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  let total = 0;
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(path);
    else {
      try { total += (await lstat(path)).size; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  return total;
}

export async function freeBytes(dir) {
  const { bavail, bsize } = await statfs(dir);
  return bavail * bsize;
}

export function thresholds(limits) {
  return {
    highBytes: Math.floor(limits.maxBytes * limits.highRatio),
    lowBytes: Math.floor(limits.maxBytes * limits.lowRatio),
    pauseFreeBytes: limits.minFreeDiskSpaceBytes + limits.freeMarginBytes,
    resumeFreeBytes: limits.minFreeDiskSpaceBytes + 2 * limits.freeMarginBytes,
  };
}

const mib = bytes => `${Math.round(bytes / MiB)} MiB`;

// 由上一次的判定与这次的读数得出新的判定。未暂停时越过高水位（或剩余空间跌破暂停线）即暂停；
// 暂停后要状态目录降到低水位以下、剩余空间回到恢复线以上才恢复，reasons 列出还没满足的那几条。
export function evaluate(previous, { usedBytes, freeBytes }, limits, now) {
  const t = thresholds(limits), paused = previous?.paused === true;
  const reasons = paused
    ? [...usedBytes >= t.lowBytes ? ['budget'] : [], ...freeBytes < t.resumeFreeBytes ? ['disk'] : []]
    : [...usedBytes >= t.highBytes ? ['budget'] : [], ...freeBytes < t.pauseFreeBytes ? ['disk'] : []];
  const reading = { usedBytes, freeBytes, checkedAt: now };
  if (!reasons.length) return { paused: false, ...reading };
  const reason = reasons.map(kind => kind === 'budget'
    ? `状态目录 ${mib(usedBytes)}，${paused ? '还没降到' : '达到'}预算的${paused ? `低水位 ${mib(t.lowBytes)}` : `高水位 ${mib(t.highBytes)}`}`
    : `磁盘剩余 ${mib(freeBytes)}，${paused ? `不到恢复线 ${mib(t.resumeFreeBytes)}` : `低于暂停线 ${mib(t.pauseFreeBytes)}`}`).join('；');
  return {
    paused: true, since: paused ? previous.since : now, reasons, reason,
    resumeWhen: {
      usedBelowBytes: t.lowBytes, freeAtLeastBytes: t.resumeFreeBytes,
      text: `状态目录降到 ${mib(t.lowBytes)} 以下（引擎按保留期 ${limits.retentionPeriod} 清掉旧分区并合并之后），且磁盘剩余回到 ${mib(t.resumeFreeBytes)} 以上`,
    },
    ...reading,
  };
}

export class Budget {
  constructor({ dir, clock = realClock, limits = DEFAULTS, measure = directoryBytes, free = freeBytes }) {
    Object.assign(this, { dir, clock, limits, measure, free });
    this.state = null;
    this.error = null;
    this.serial = Promise.resolve();
  }
  // 换限额（如设置里的预算）并立即重判。
  configure(changes) {
    this.limits = { ...this.limits, ...changes };
    return this.check();
  }
  check() {
    const run = async () => {
      try {
        const reading = { usedBytes: await this.measure(this.dir), freeBytes: await this.free(this.dir) };
        this.state = evaluate(this.state, reading, this.limits, this.clock.now());
        this.error = null;
      } catch (error) {
        // 统计不出来就不放行，直到下一次统计成功；保留的水位状态照旧参与那时的判断。
        this.error = { code: 'budget_unknown', reason: `统计状态目录或磁盘剩余失败：${error.message}`, since: this.error?.since ?? this.clock.now() };
      }
      return this.status();
    };
    return this.serial = this.serial.then(run, run);
  }
  // 首次统计之前、最近一次统计失败时都不能入库。
  canIngest() { return this.error === null && this.state?.paused === false; }
  status() { return { ...this.state ?? { paused: false, checkedAt: null }, error: this.error, limits: this.limits }; }
  start() {
    const tick = () => {
      this.timer = this.clock.setTimeout(() => { if (!this.stopped) this.check().then(() => { if (!this.stopped) tick(); }); }, this.limits.intervalMs);
    };
    tick();
  }
  stop() {
    this.stopped = true;
    this.clock.clearTimeout(this.timer);
  }
}
