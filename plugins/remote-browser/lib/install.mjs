// 在页面里装浏览器的服务端：能不能装、开始装、装到哪了。动手的是脱离宿主的 install-job.mjs，这里只读它写的状态；装完试开一次，成了才算装好。
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Missing, Unopened } from './failure.mjs';
import { readStatus, statusFile, sweep, writeStatus } from './install-job.mjs';
import { recipe, SIZE } from './recipe.mjs';

const JOB = fileURLToPath(new URL('./install-job.mjs', import.meta.url));
// 宿主停下时，会结束它起的进程、同组的和它们的子孙。所以放进自己的会话、交给 init：$( ) 等到 job 关上标准输出才完，那时已经脱离。
export const DETACH = 'unset CODA_TOKEN; : "$(setsid "$@" </dev/null 2>/dev/null &)"';
const EVERY = 1000;
const working = pid => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(JOB.slice(JOB.lastIndexOf('/'))); } catch { return false; } };

export class Installer {
  #coda; #dir; #problem; #check; #way; #root; #alive; #starting = null; #trying = null; #timer = null;

  // `problem()`：现在为什么没有能用的浏览器，见 Launcher；`check()`：真的试开一次（以前试过的也重来），不行就抛出原因。
  constructor(coda, { problem, check, way = recipe, root = process.getuid?.() === 0, alive = working }) {
    this.#coda = coda;
    this.#dir = join(coda.plugin.state, 'install');
    this.#problem = problem;
    this.#check = check;
    this.#way = way;
    this.#root = root;
    this.#alive = alive;
  }

  get running() { return !!this.#starting || readStatus(this.#dir)?.state === 'running'; }
  // 上次没装成的记录：failed { reason, command? }，没有是 null。真的开起来过就不再算数。
  get failure() {
    const last = readStatus(this.#dir);
    return last?.state === 'failed' ? last : null;
  }
  opened() { if (this.failure) this.#forget(); }
  // 没有记录就是没有没装成的。删掉而不是改写，磁盘满了也做得成；真删不掉只记一笔，浏览器照样能用。
  #forget() {
    try { rmSync(statusFile(this.#dir), { force: true }); } catch (error) { console.error(`远程浏览器：安装记录没有删掉：${error.message}`); }
  }
  // 真的试开一次，回答为什么不行，行是 null。同时要的等同一次。
  #trial() {
    return this.#trying ??= this.#check().then(() => { this.#forget(); return null; }, error => error).finally(() => { this.#trying = null; });
  }

  // 给页面的：running { step, percent? }、done、ready { name, size }、failed { reason, command? }（可以再点）、blocked { reason, command? }（装不了）。
  async state() {
    return this.#starting ? { state: 'running', step: 'check' } : this.#now();
  }
  async #now() {
    const { pid, ...last } = readStatus(this.#dir) ?? {};
    if (last.state === 'running') return last;
    let problem = this.#problem();
    if (last.state === 'failed') {
      // 包管理器报了错，浏览器文件却可能已经在了：还没试过的开一次才知道，开不了就还是上次的原因与命令。
      problem ??= await this.#trial();
      if (problem instanceof Unopened) return last;
    }
    if (!(problem instanceof Missing)) return problem ? { state: 'blocked', reason: problem.message } : { state: 'done' };
    const { reason, name, command } = this.#way();
    if (reason) return { state: 'blocked', reason };
    if (!this.#root && !await this.#sudo()) return { state: 'blocked', reason: '这台机器上没有免密码的管理员权限，不能在这里安装。请在那台机器上执行下面的命令，装好后点「重试」。', command: command() };
    return last.state === 'failed' ? last : { state: 'ready', name, size: SIZE };
  }
  async #sudo() {
    try { return await this.#run('sudo', ['-n', 'true']) === 0; } catch { return false; }
  }
  async #run(command, args) {
    const child = await this.#coda.spawn(command, args);
    child.stdin.end();
    child.stdout.resume();
    child.stderr.resume();
    return (await child.exited).code;
  }

  // 开始装，回答当前状态，不等装完；正在装就并进去。
  async start() {
    await (this.#starting ??= this.#begin().finally(() => { this.#starting = null; }));
    return this.state();
  }
  async #begin() {
    // 可能已经照上次的命令修好了：开得起来就不用再装。
    if (this.failure && !await this.#trial()) return;
    if (!['ready', 'failed'].includes((await this.#now()).state)) return;
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    rmSync(statusFile(this.#dir), { force: true });
    await this.#run('sh', ['-c', DETACH, 'sh', process.execPath, JOB, this.#dir]).catch(error => console.error(`远程浏览器：安装没有启动：${error.message}`));
    if (!readStatus(this.#dir)) return this.#write({ state: 'failed', reason: '安装没有启动起来，请再试一次' });
    this.watch();
  }
  #write(status) { writeStatus(this.#dir, status); }

  // 盯着正在装的那个，直到有结果；插件重新起来时也从这里接上。
  watch() {
    clearInterval(this.#timer);
    if (!this.running) return;
    this.#timer = setInterval(() => this.#look(), EVERY);
    this.#look();
  }
  #look() {
    // 先看它在不在，再看它写了什么：最后一笔写完才退出。
    const gone = !this.#alive(readStatus(this.#dir)?.pid), last = readStatus(this.#dir);
    if (last?.state === 'running' && !gone) return;
    clearInterval(this.#timer);
    if (last?.state === 'failed') console.error(`远程浏览器：浏览器没有装上：${last.reason}（${join(this.#dir, 'log')}）`);
    if (last?.state !== 'running') return;
    // 装成了却开不了的，原因由 `problem()` 说，不算没装成。
    if (last.step === 'try') return void this.#trial().then(error => { if (error instanceof Missing) this.#write({ state: 'failed', reason: error.message }); else if (error) this.#forget(); })
      .catch(error => console.error(`远程浏览器：安装结果没有记下来：${error.message}`));
    sweep(this.#dir);
    this.#write({ state: 'failed', reason: '安装中途断了，请再试一次' });
  }
  close() { clearInterval(this.#timer); }
}
