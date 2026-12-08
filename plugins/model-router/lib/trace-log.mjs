// 路由轨迹的有界滚动落盘：每条完成态的脱敏路由记录追加为 `route-trace.jsonl` 的一行。
// 单文件超过 maxBytes 就轮转成 `route-trace.1.jsonl`（旧的 .1 被覆盖），所以磁盘上至多两份；写入走串行队列，队列满了丢最旧的；
// 磁盘出错只告警一次（写成功后重新计），绝不影响路由。调用方只交脱敏过的记录，这里不再加工。
import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const TRACE = { file: 'route-trace.jsonl', rotated: 'route-trace.1.jsonl', maxBytes: 2 * 1024 * 1024, maxQueue: 200 };
const message = error => String(error?.message ?? error).slice(0, 200);

export class TraceLog {
  constructor({ dir, maxBytes = TRACE.maxBytes, maxQueue = TRACE.maxQueue, log = () => {} }) {
    Object.assign(this, { dir, maxBytes, maxQueue, log });
    this.file = join(dir, TRACE.file); this.rotated = join(dir, TRACE.rotated);
    this.queue = []; this.size = null; this.running = null; this.warned = false; this.oversized = false;
  }

  // 入队即返回；队列满了丢最旧的未写项。
  write(record) {
    this.queue.push(`${JSON.stringify(record)}\n`);
    if (this.queue.length > this.maxQueue) this.queue.shift();
    this.kick();
  }

  kick() { this.running ??= this.drain().finally(() => { this.running = null; if (this.queue.length) this.kick(); }); }

  async drain() {
    while (this.queue.length) {
      const line = this.queue.shift(), bytes = Buffer.byteLength(line);
      if (bytes > this.maxBytes) {   // 单条就超限：丢掉，既不轮转已有日志，也不写出超限文件
        if (!this.oversized) { this.oversized = true; this.log(`路由轨迹单条 ${bytes} 字节超过上限 ${this.maxBytes}，已丢弃`); }
        continue;
      }
      try {
        if (this.size === null) {
          await mkdir(this.dir, { recursive: true });
          this.size = await stat(this.file).then(info => info.size, error => { if (error.code === 'ENOENT') return 0; throw error; });
        }
        if (this.size > 0 && this.size + bytes > this.maxBytes) { await rename(this.file, this.rotated); this.size = 0; }
        await appendFile(this.file, line);
        this.size += bytes; this.warned = false;
      } catch (error) {
        this.size = null;   // 下一条重新量文件
        if (!this.warned) { this.warned = true; this.log(`路由轨迹写不进 ${this.file}：${message(error)}`); }
      }
    }
  }

  // 等队列排空（出错的条目已丢弃，不会卡住）。
  async flush() { while (this.running) await this.running; }
  close() { return this.flush(); }
}
