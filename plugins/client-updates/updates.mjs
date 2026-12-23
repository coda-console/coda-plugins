import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { info, processes, receive, replace, run, verifyPackage } from './package.mjs';

function visible(job) {
  if (!job) return null;
  const { sha256, version, build, state, reason, updatedAt } = job;
  return { sha256, version, build, state, reason, updatedAt };
}

function failure(error) {
  const message = error.stderr?.trim() || error.message;
  return /EPERM|EACCES|Operation not permitted|Permission denied/.test(message + error.code)
    ? '请在系统设置 → 隐私与安全性 → App 管理允许 Coda 后端后重试：' + message : message;
}

export class Updates {
  constructor(dir, {
    app = '/Applications/Coda β.app',
    exchange = join(homedir(), 'Library/Application Support/Coda Preview/Replace'),
    exec = run, now = Date.now,
  } = {}) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.dir = dir;
    this.app = app;
    this.exchange = exchange;
    this.request = join(exchange, 'request.json');
    this.accepted = join(exchange, 'accepted.json');
    this.exec = exec;
    this.now = now;
    this.db = new DatabaseSync(join(dir, 'updates.sqlite'), { timeout: 5000 });
    this.db.exec('CREATE TABLE IF NOT EXISTS queue (id INTEGER PRIMARY KEY, data TEXT)');
  }

  read() {
    const row = this.db.prepare('SELECT data FROM queue WHERE id=1').get();
    return row ? JSON.parse(row.data) : { garbage: [] };
  }

  // 命令与常驻模块跨进程串行推进。解包、签名检查和等退出/存活的时间都在事务外。
  async change(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const queue = this.read();
      const before = JSON.stringify(queue);
      const result = await fn(queue);
      const after = JSON.stringify(queue);
      if (before !== after) this.db.prepare('INSERT OR REPLACE INTO queue VALUES (1, ?)').run(after);
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async status(job) {
    const { current, next } = this.read();
    const actual = await info(this.app, this.exec).catch(() => null);
    const installed = actual && { version: actual.version, build: actual.build };
    return { installed, job: visible(job ?? next ?? current) };
  }

  async install(source) {
    const work = await mkdtemp(join(this.dir, 'package-'));
    const zip = join(work, 'package.zip');
    let kept = false;
    try {
      const sha256 = await receive(source, zip);
      const duplicate = async ({ current, next }) => {
        const job = [current, next].find(j => j?.sha256 === sha256 && j.state !== 'failed');
        if (job?.state !== 'installed') return job;
        const actual = await info(this.app, this.exec).catch(() => null);
        if (actual?.inode === job.inode && actual.version === job.version && actual.build === job.build) return job;
      };
      const existing = await duplicate(this.read());
      if (existing) return this.status(existing);
      const verified = await verifyPackage(zip, join(work, 'new'), this.exec);
      const job = await this.change(async queue => {
        const same = await duplicate(queue);
        if (same) return same;
        const queued = queue.current?.state === 'installing';
        const slot = queued ? 'next' : 'current';
        const old = queue[slot];
        if (old?.id) await this.clearRequest();
        if (old?.work) queue.garbage.push(old.work);
        queue[slot] = { ...verified, work, sha256, id: randomUUID(), state: 'waiting', updatedAt: this.now(),
          reason: queued ? '等待上一包安装完成' : '等待检查 Coda β 是否已退出' };
        return queue[slot];
      });
      kept = job.work === work;
      return this.status(job);
    } finally {
      if (!kept) await rm(work, { recursive: true, force: true });
    }
  }

  async clearRequest() {
    await rm(this.request, { force: true });
    await rm(this.accepted, { force: true });
  }

  async requestExit(job) {
    await mkdir(this.exchange, { recursive: true, mode: 0o700 });
    await chmod(this.exchange, 0o700);
    const tmp = this.request + '.' + randomUUID();
    job.sent = this.now();
    await writeFile(tmp, JSON.stringify({ version: 1, id: job.id, expiresAt: job.sent + 90000 }), { mode: 0o600 });
    await rename(tmp, this.request);
  }

  set(job, state, reason = '') {
    if (job.state !== state || job.reason !== reason) Object.assign(job, { state, reason, updatedAt: this.now() });
  }

  async wait(job, actual, pids) {
    const accepted = await readFile(this.accepted, 'utf8').then(text => {
      const answer = JSON.parse(text);
      return answer.version === 1 && answer.id === job.id;
    }, error => { if (error.code !== 'ENOENT') throw error; });
    if (!pids.length) {
      job.reopen = !!actual && !!accepted;
      job.previous = actual?.inode;
      return this.set(job, 'installing');
    }
    if (!actual?.supportsRequest) return this.set(job, 'waiting', '请手动退出一次 Coda β');
    if (accepted) job.answered ??= this.now();
    if (accepted && this.now() - job.answered >= 60000) {
      await this.clearRequest();
      job.id = randomUUID();
      delete job.sent;
      delete job.answered;
    }
    if (job.sent == null || this.now() - job.sent >= 30000) await this.requestExit(job);
    this.set(job, 'waiting', job.answered != null ? 'Coda β 已应答，等待进程退出' : '等待 Coda β 空闲、保存草稿并退出');
  }

  async finish(queue, reason = '', keepBackup = false) {
    const job = queue.current;
    if (job.id) await this.clearRequest();
    this.set(job, reason ? 'failed' : 'installed', reason);
    // 先提交结果，下一轮才回收，避免中断时丢掉回滚所需的旧包。
    if (!keepBackup) queue.garbage.push(job.work);
    delete job.work;
    delete job.id;
    if (queue.next) {
      queue.current = queue.next;
      delete queue.next;
      this.set(queue.current, 'waiting', '等待检查 Coda β 是否已退出');
    }
  }

  async advance(queue) {
    const job = queue.current;
    const actual = await info(this.app, this.exec);
    const pids = actual ? await processes(this.app, this.exec, actual.executable) : [];
    if (job.state === 'waiting') return this.wait(job, actual, pids);

    // 交换前已持久化两个目录的 inode。交换后即使没来得及记进度，重启也不会再交换一次。
    const swapped = actual?.inode === job.inode;
    if (!swapped && actual?.inode !== job.previous) throw new Error('安装期间目标 App 已改变');
    const open = () => this.exec('/usr/bin/open', ['-g', this.app, '--args', '--coda-update-relaunch']);
    if (job.rollback) {
      if (swapped) {
        if (pids.length) return this.set(job, 'installing', '等待 Coda β 退出后放回旧包');
        await replace(job.app, this.app, true, this.exec);
      }
      if (!pids.length) await open();
      return this.finish(queue, job.rollback);
    }
    if (!swapped) {
      if (pids.length) {
        if (queue.next) return this.finish(queue, '已由新任务取代');
        return this.set(job, 'waiting', '等待 Coda β 再次退出');
      }
      await this.clearRequest();
      delete job.id;
      await replace(job.app, this.app, actual, this.exec);
    }
    if (!job.reopen) return this.finish(queue);

    if (job.opened == null) {
      if (!pids.length) await open();
      job.opened = this.now();
    } else if (job.pid) {
      if (!pids.includes(job.pid)) throw new Error('Coda β 启动后未持续运行 15 秒');
      if (this.now() - job.live >= 15000) return this.finish(queue);
    } else if (pids.length) {
      job.pid = pids[0];
      job.live = this.now();
    } else if (this.now() - job.opened >= 15000) {
      throw new Error('Coda β 未能启动');
    }
  }

  async tick() {
    const { current, garbage } = this.read();
    if (garbage.length) {
      const removed = [];
      for (const path of garbage) {
        try {
          await rm(path, { recursive: true, force: true });
          removed.push(path);
        } catch (error) { console.error('清理 Coda β 暂存目录失败', error.message); }
      }
      await this.change(queue => { queue.garbage = queue.garbage.filter(path => !removed.includes(path)); });
    }
    if (!['waiting', 'installing'].includes(current?.state)) return;
    const retry = await this.change(async queue => {
      const job = queue.current;
      if (!['waiting', 'installing'].includes(job.state)) return;
      try {
        await this.advance(queue);
      } catch (error) {
        const reason = failure(error);
        if (job.state === 'installing' && job.reopen && !job.rollback) {
          job.rollback = reason;
          return true;
        }
        if (job.rollback) {
          await this.finish(queue, job.rollback + '，恢复旧版失败：' + reason + '，保留暂存目录 ' + job.work, true);
        } else {
          await this.finish(queue, reason);
        }
      }
    });
    if (retry) await this.tick();
  }
}
