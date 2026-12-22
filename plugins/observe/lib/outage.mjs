// 引擎长时间不可用时，写一条 observe/outage@1 记录（资源列表里看得到）并记一条日志；恢复或停用时删掉。看板经 status 读同一份内容。
// 单独一个种类：查询记录的形状不变，还没更新的机器照样收得到它。
// 每 15 秒看一次，内容变了才写；写失败下一轮再写。磁盘预算暂停不算：那时引擎是就绪的，状态里另有原因。
import { realClock } from './clock.mjs';

export const OUTAGE = 'observe/outage@1';
export const OUTAGE_MS = 3 * 60_000, OUTAGE_POLL_MS = 15_000;
const STATE = { backoff: '引擎等待重启', failed: '启动失败', unavailable: '引擎不可用', incompatible: '引擎版本不符' };

// 带本机时差的 ISO 时间（到秒）：人能直接看，页面也能解析。
export function localTime(ms) {
  const offset = -new Date(ms).getTimezoneOffset(), pad = n => String(n).padStart(2, '0'), abs = Math.abs(offset);
  return `${new Date(ms + offset * 60_000).toISOString().slice(0, 19)}${offset < 0 ? '-' : '+'}${pad(Math.trunc(abs / 60))}:${pad(abs % 60)}`;
}

export class Outage {
  // read()：`{ since, state, summary }`。since 是这次不可用的起点，引擎就绪时为 null；summary 是能公开的原因（不带路径与引擎输出）。
  // publish(outage)：写记录，null 是删掉。
  constructor({ read, publish, clock = realClock }) {
    Object.assign(this, { read, publish, clock });
    this.published = undefined; // 记录里现有的 `{ problem, since }`，null 是没有记录，undefined 是还不知道（上一代可能留下一条）
  }
  // 眼下该显示的 `{ problem, since }`，没有是 null。
  get current() { return this.published ?? null; }
  start() {
    this.check();
    this.#schedule();
  }
  // 停用：不再看，等在途的写完再删掉记录，免得留下一条没人更新的。
  async stop() {
    this.stopped = true;
    this.clock.clearTimeout(this.timer);
    await this.checking;
    if (this.published !== null) await this.#write(null);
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
      const next = this.#next(), last = this.published;
      if (last !== undefined && next?.problem === last?.problem && next?.since === last?.since) continue;
      if (!await this.#write(next)) return;
      if (next && next.since !== last?.since) console.error(`observe：引擎从 ${next.since} 起一直不可用：${next.problem}`);
      if (!next && last) console.error('observe：引擎已恢复');
    } while (this.again);
  }
  // 结果不明的失败也可能写成了，所以失败后当作不知道记录里是什么，下一轮（或停用时）再写一遍。
  async #write(outage) {
    try { await this.publish(outage); }
    catch (error) {
      this.published = undefined;
      console.error(`observe：更新引擎故障记录失败，稍后再试：${error.message}`);
      return false;
    }
    this.published = outage;
    return true;
  }
  #next() {
    const { since, state, summary } = this.read();
    if (since === null || this.clock.now() - since < OUTAGE_MS) return null;
    // 正在再次起引擎的那几秒没有原因，留着上一条，免得反复改写。
    if (state === 'starting' && !summary && this.published) return this.published;
    return { problem: [STATE[state] ?? '引擎还没就绪', summary].filter(Boolean).join('：').slice(0, 300), since: localTime(since) };
  }
}
