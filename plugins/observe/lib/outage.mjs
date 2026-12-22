// 引擎长时间不可用时，把原因与开始时间写进「观测」记录（资源列表与看板都读它），记一条日志；恢复后清掉。
// 每 15 秒看一次，只在内容变了才写记录；写失败下一轮再写。磁盘预算暂停不算：那时引擎是就绪的，状态里另有原因。
import { basename } from 'node:path';
import { realClock } from './clock.mjs';

export const OUTAGE_MS = 3 * 60_000, OUTAGE_POLL_MS = 15_000;
const PROBLEM_CHARS = 300;
const STATE = { backoff: '引擎等待重启', failed: '启动失败', unavailable: '引擎不可用', incompatible: '引擎版本不符' };

// 记录与日志比 status 操作传得更广：不带完整路径，也不带引擎的端口。
export const redact = text => text.replace(/127\.0\.0\.1:\d+/g, '127.0.0.1').replace(/\/[^\s/：，。]+(?:\/[^\s/：，。]+)+/g, path => basename(path));

// 带本机时差的 ISO 时间（到秒）：人能直接看，页面也能解析。
export function localTime(ms) {
  const offset = -new Date(ms).getTimezoneOffset(), pad = n => String(n).padStart(2, '0'), abs = Math.abs(offset);
  return `${new Date(ms + offset * 60_000).toISOString().slice(0, 19)}${offset < 0 ? '-' : '+'}${pad(Math.trunc(abs / 60))}:${pad(abs % 60)}`;
}

export class Outage {
  // read()：`{ since, state, reason }`，since 是这次不可用的起点，引擎就绪时为 null。publish(spec) 写记录里附加的字段，`{}` 是清掉。
  constructor({ read, publish, clock = realClock }) {
    Object.assign(this, { read, publish, clock });
    this.published = null; // 记录里现有的 `{ problem, since }`
  }
  start() { this.#schedule(); }
  // 停用：不再写。在途的那次等它写完，免得晚到的旧内容盖过下一代写的。
  async stop() {
    this.stopped = true;
    this.clock.clearTimeout(this.timer);
    await this.checking;
  }
  #schedule() {
    if (this.stopped) return;
    this.timer = this.clock.setTimeout(() => this.check().finally(() => this.#schedule()), OUTAGE_POLL_MS);
  }
  // 同一时刻只有一次在写；写的时候又叫就在它之后再看一遍。
  check() {
    if (this.checking) { this.again = true; return this.checking; }
    return this.checking = this.#run().finally(() => { this.checking = null; });
  }
  async #run() {
    do {
      this.again = false;
      if (this.stopped) return;
      const next = this.#next();
      if (next === undefined || next?.problem === this.published?.problem && next?.since === this.published?.since) continue;
      try { await this.publish(next ?? {}); }
      catch (error) { console.error(`observe：更新观测记录里的问题失败，稍后再试：${error.message}`); return; }
      if (next?.since !== this.published?.since) {
        console.error(next ? `observe：引擎从 ${next.since} 起一直不可用：${next.problem}` : 'observe：引擎已恢复');
      }
      this.published = next;
    } while (this.again);
  }
  // 该写的内容；null 是没有问题，undefined 是这一刻不改。
  #next() {
    const { since, state, reason } = this.read();
    if (since === null) return null;
    if (this.clock.now() - since < OUTAGE_MS) return this.published ? null : undefined;
    // 正在再次起引擎的那几秒没有原因，留着上一条，免得反复改写。
    if (state === 'starting' && !reason) return undefined;
    const problem = [STATE[state] ?? '引擎还没就绪', reason && redact(reason)].filter(Boolean).join('：');
    return { problem: problem.slice(0, PROBLEM_CHARS), since: localTime(since) };
  }
}
