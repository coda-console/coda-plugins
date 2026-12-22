// 状态目录独占：更新插件时新旧两个宿主会短暂并存（旧的在排空，新的已激活），账本、引擎、nodes.json 与凭据同一时刻只能有一个在用。
// 锁是 lock.sqlite 上一个一直不结束的独占事务，由操作系统的文件锁实现：持有者怎么死（包括 SIGKILL）都随进程释放，不靠 PID 文件猜。
// 单独一个文件，不受账本压缩换文件影响；里面什么都不写。同一进程里的两个连接、两个进程之间都互斥，macOS 与 Linux 相同。
// 引擎自己在 -storageDataPath 上的锁借不了：它由引擎进程持有，引擎崩溃重启的间隙就空出来，也管不到引擎停着时的账本。
// 别的代码不要打开这个文件：POSIX 文件锁在本进程关闭该文件的任一句柄时就丢了（SQLite 自己的连接之间会处理好）。
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { realClock } from './clock.mjs';

const RETRY_MS = 250;
// 后端摘下旧宿主后最多排空 10 秒，再 SIGTERM、超时 SIGKILL。等过这么久就不是正常交接了。
const SLOW_MS = 30_000;
const SQLITE_BUSY = 5;

export class StateLock {
  constructor({ dir, clock = realClock }) {
    Object.assign(this, { dir, clock });
    this.held = false;
    this.waiting = null; // 在等时：{ state, reason, summary, since }，状态里照它显示；summary 是不带路径的说法
  }

  // 不等：拿到为 true，别人占着为 false，其余（目录不可写等）抛错。
  tryAcquire() {
    if (!this.db) {
      mkdirSync(this.dir, { recursive: true });
      this.db = new DatabaseSync(join(this.dir, 'lock.sqlite'), { timeout: 0 });
    }
    try { this.db.exec('BEGIN EXCLUSIVE'); }
    catch (error) {
      if (error.errcode !== SQLITE_BUSY) throw error;
      return false;
    }
    this.waiting = null;
    return this.held = true;
  }

  // 一直等到拿到（true）或被 release 取消（false）。等多久都不强抢，只把原因写进状态，开始等、等过 SLOW_MS、等到时各记一条日志。
  async acquire() {
    const since = this.clock.now();
    let slow = false;
    const say = (reason, summary = reason) => {
      this.waiting = { state: 'starting', reason, summary, since };
      console.error(`observe：${reason}`);
    };
    while (!this.released && !this.tryAcquire()) {
      if (!this.waiting) say('等上一个 observe 进程停手：它还占着状态目录，它停下之前不打开账本、不起引擎、不收新样本');
      if (!slow && this.clock.now() - since >= SLOW_MS) {
        slow = true;
        say(`等上一个 observe 进程停手已超过 ${SLOW_MS / 1000} 秒，过了后端收掉旧进程的时限：它可能卡住了，继续等，不强抢（占着 ${join(this.dir, 'lock.sqlite')} 的就是它）`,
          '等上一个 observe 进程停手，它可能卡住了');
      }
      await new Promise(resolve => { this.wake = resolve; this.timer = this.clock.setTimeout(resolve, RETRY_MS); });
    }
    if (this.held) console.error(`observe：上一个进程已停手，等了 ${Math.round((this.clock.now() - since) / 1000)} 秒，开始打开账本`);
    return this.held;
  }

  // 放锁；还在等的就不等了。
  release() {
    this.released = true;
    this.held = false;
    this.waiting = null;
    this.clock.clearTimeout(this.timer);
    this.wake?.();
    this.db?.close();
    this.db = null;
  }
}
