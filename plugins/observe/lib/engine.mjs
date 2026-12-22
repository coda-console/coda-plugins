// observe 托管的 VictoriaMetrics 单机版：定位二进制、换版本核对、单飞启动、鉴权就绪探测、探活与退避重启。
// 引擎只监听 127.0.0.1，凭据每次起进程都重新生成，只交给子进程（经 0600 文件）与本模块；端口与凭据不对外。
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { DEFAULTS } from './budget.mjs';
import { realClock } from './clock.mjs';

// 本版 observe 钉住的上游版本，与 scripts/observe-vm-lock.json 一致（测试核对）。二进制 -version 报的版本必须是它。
export const ENGINE_VERSION = '1.158.0';
export const PLATFORMS = ['darwin-arm64', 'linux-x64', 'linux-arm64'];
// 换版本时允许直接打开旧数据目录的组合（`旧版本>新版本`）。没有核对过磁盘格式的一律不打开。
export const UPGRADES = new Set();

const USER = 'observe';
const PORT_ATTEMPTS = 5, STARTUP_MS = 30_000, POLL_MS = 250, PROBE_MS = 5_000, VERSION_MS = 5_000;
const HEALTH_MS = 15_000, HEALTH_FAILURES = 3;
const BACKOFF_MS = 1_000, BACKOFF_MAX_MS = 60_000, RESTARTS = 8, STABLE_MS = 5 * 60_000;
// -version 连续超时这么多次之后不再加密重试，改成固定的低频，一直试下去。
const PROBE_RETRIES = 8, PROBE_SLOW_MS = 5 * 60_000;
const TAIL_LINES = 20, LINE_CHARS = 300;
const EXITS = ['clean', 'unknown', 'abnormal'];
const worse = (a, b) => EXITS[Math.max(EXITS.indexOf(a), EXITS.indexOf(b))];

// 一个原因的两种说法：reason 是完整的，只在 status 里给；summary 能写进共享的记录与日志，路径只留最后一段，不带系统与引擎的原话
// （里面可能有路径与端口）和从二进制输出、磁盘记录里读来的版本，只带错误码。在知道路径的地方分开写，不事后从文字里挖。
const withPath = (path, say) => ({ reason: say(path), summary: say(basename(path)) });
export const withError = (what, error) => ({ reason: `${what}：${error.message}`, summary: error.code ? `${what}（${error.code}）` : what });

// 当前平台的引擎：`{ path }`，或 `{ reason, summary? }`（不支持的平台、子包没装、文件不在或不可执行）。
// override 只由测试与开发入口显式传入，正式激活不传。
export async function locateEngine({ platform = `${process.platform}-${process.arch}`, override = null,
  resolve = createRequire(import.meta.url).resolve } = {}) {
  let path = override;
  if (!path) {
    if (!PLATFORMS.includes(platform)) return { reason: `observe 不支持这个平台（${platform}）` };
    const name = `@coda-console/observe-vm-${platform}`;
    try { path = join(dirname(resolve(`${name}/package.json`)), 'bin', 'victoria-metrics'); }
    catch { return { reason: `没有装引擎包 ${name}` }; }
  }
  try {
    if (!(await stat(path)).isFile()) return withPath(path, file => `引擎不是普通文件：${file}`);
    await access(path, constants.X_OK);
  } catch (error) { return withPath(path, file => `${error.code === 'ENOENT' ? '找不到引擎' : '引擎不可执行'}：${file}`); }
  return { path };
}

// 候选端口：让系统在 127.0.0.1 上挑一个空闲的，随即释放。到引擎绑定之间可能被占，由调用方换端口重试。
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// 引擎退出时的最后一行输出只进 reason。
const withTail = (what, proc) => ({ reason: proc.tail.at(-1) ? `${what}：${proc.tail.at(-1)}` : what, summary: what });
const describe = result => !result ? '退出状态未知' : result.signal ? `被信号 ${result.signal} 结束` : `退出码 ${result.code}`;

export class Engine {
  constructor({ stateDir, spawn, locate = locateEngine, pickPort = freePort, fetch = globalThis.fetch, clock = realClock,
    version = ENGINE_VERSION, upgrades = UPGRADES, limits = DEFAULTS }) {
    Object.assign(this, { spawn, locate, pickPort, fetch, clock, version, upgrades, limits });
    this.dir = join(stateDir, 'vm');
    this.data = join(this.dir, 'data');
    this.marker = join(this.dir, 'engine.json');
    this.lastExit = join(this.dir, 'last-exit.json');
    this.authDir = join(stateDir, 'auth');
    this.generation = 0;
    this.failures = 0;
    this.timeouts = 0; // -version 连续超时的次数
    this.downSince = null; // 这次不可用的起点，就绪时为 null
    this.proc = null;
    this.running = new Set(); // 起过、还没退出的引擎进程（含已强杀、还没收到退出的）
    this.listeners = new Set();
    this.#set('stopped');
  }

  // 状态：stopped、starting、ready、backoff（等待重启，或 -version 超时后等着再查）、failed（重启达上限或启动流程出错）、
  // unavailable（没有可用的引擎二进制）、incompatible（数据目录由别的引擎版本写入）。
  status() { return { ...this.current, generation: this.generation, version: this.version }; }

  // 模块内部访问引擎：就绪时 `{ url, headers }`，否则 null。不交给页面、记录或别的插件。
  access() {
    const { proc } = this;
    return this.current.state === 'ready' && proc ? { url: `http://127.0.0.1:${proc.port}`, headers: { authorization: proc.authorization } } : null;
  }

  // 引擎每次就绪（含本代模块里的第一次）通知一次：`{ generation, previousExit, at }`。
  // previousExit 是上次就绪以来最坏的那次退出：clean（正常退出、缓冲已落盘）、abnormal（被信号杀、非零退出码、
  // 探活超时被强杀、启动失败）、unknown（上一代模块没留下停止记录，或退出状态读不到）。不是 clean 就要重放。
  onRestart(listener) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  // 单飞：重复调用拿同一个 Promise。停用之后不再启动。-version 超时由定时器自己再走一遍，booting 换成最近那次。
  start() { return this.booting ??= this.#boot(); }

  // 从此不再起任何进程：取消等着的重试，结束在跑的版本检查。引擎若在跑，留给 stop() 停。不碰状态目录，没拿到锁也能调。
  cancel() {
    this.disposed = true;
    this.clock.clearTimeout(this.timer);
    this.probing?.kill('SIGKILL');
  }

  // 停掉引擎，等在走的启动流程和起过的进程都结束才返回：之后没有谁再写数据目录与凭据目录。
  async stop() {
    this.cancel();
    const { proc } = this;
    this.proc = null;
    this.#set('stopped');
    proc?.child.kill('SIGTERM');
    const result = await proc?.exited;
    await Promise.all([this.booting, this.launching]);
    await Promise.all([...this.running].map(p => p.exited));
    let kind = this.pending;
    if (proc) {
      // 读不到退出结果（宿主先中断了进程句柄再停用模块）就什么都不记，下一代判 unknown。
      kind = result && worse(kind ?? 'clean', result.code === 0 && !result.signal ? 'clean' : 'abnormal');
    }
    // 记下还没交给重放方的最坏退出，下一代据此判断；正常停止不覆盖之前的异常。
    if (kind === 'clean' || kind === 'abnormal') {
      await writeFile(this.lastExit + '.tmp', JSON.stringify({ previousExit: kind }))
        .then(() => rename(this.lastExit + '.tmp', this.lastExit)).catch(() => {});
    }
    await rm(this.authDir, { recursive: true, force: true }).catch(() => {});
  }

  // reason 是一句话，或 `{ reason, summary }`（见 withPath）；只有一句话时它本身就能公开，不能拼进读来的内容。
  #set(state, why = null, extra = {}) {
    const { reason, summary = reason } = typeof why === 'string' ? { reason: why } : why ?? { reason: null };
    this.summary = summary;
    this.current = { state, reason, since: this.clock.now(), ...extra };
    this.downSince = state === 'ready' ? null : this.downSince ?? this.current.since;
  }

  #stale(generation) { return this.disposed || generation !== this.generation; }

  async #boot() {
    try {
      const found = await this.locate();
      if (this.disposed) return;
      if (!found.path) return this.#set('unavailable', found);
      this.binary = found.path;
      const { version: actual, timeout, ...why } = await this.#binaryVersion();
      if (this.disposed) return;
      if (timeout) return this.#retryBoot(why);
      this.timeouts = 0;
      if (!actual) return this.#set('unavailable', why);
      if (actual !== this.version) return this.#set('incompatible', { reason: `引擎二进制是 ${actual}，本版 observe 钉住的是 ${this.version}，不打开数据目录`,
        summary: `引擎二进制不是本版 observe 钉住的 ${this.version}，不打开数据目录` });
      const problem = await this.#checkVersion(actual);
      if (this.disposed) return;
      if (problem) return this.#set('incompatible', problem);
      // 读后即删：这次起的引擎还没停过。读不了或内容无效（如截断）都按 unknown，照样删掉。
      const recorded = await readFile(this.lastExit, 'utf8').then(text => JSON.parse(text).previousExit).catch(() => null);
      await rm(this.lastExit, { force: true });
      this.pending = recorded === 'clean' || recorded === 'abnormal' ? recorded : 'unknown';
    } catch (error) { return this.disposed || this.#set('failed', withError('引擎启动流程出错', error)); }
    await (this.launching = this.#launch());
  }

  // -version 超时多半是整机太忙，不说明二进制有问题：退避后把启动前的检查整个重做，不永久停下。
  #retryBoot(why) {
    const attempt = ++this.timeouts;
    const delay = attempt < PROBE_RETRIES ? Math.min(BACKOFF_MS * 2 ** (attempt - 1), BACKOFF_MAX_MS) : PROBE_SLOW_MS;
    this.#set('backoff', why, { attempt, retryAt: this.clock.now() + delay });
    this.timer = this.clock.setTimeout(() => { if (!this.disposed) this.booting = this.#boot(); }, delay);
  }

  // 二进制 -version 报的完整发布版本：`victoria-metrics-…-tags-v<版本>-<距标签的提交数>-g<提交>`，
  // 如 1.158.0、1.158.0-rc.1；不在标签上的构建记成 `<版本>+<提交数>`。回答 `{ version }` 或 `{ reason, summary }`（超时另带 `timeout: true`），限时结束。
  async #binaryVersion() {
    const child = await this.spawn(this.binary, ['-version'], {});
    this.probing = child;
    if (this.disposed) child.kill('SIGKILL'); // 起它的时候已经停用：stop() 那时还没有它可杀
    const proc = this.#adopt(0, child, null, null);
    let timer;
    const deadline = new Promise(resolve => { timer = this.clock.setTimeout(() => resolve('timeout'), VERSION_MS); });
    const result = await Promise.race([proc.exited, deadline]);
    this.clock.clearTimeout(timer);
    this.probing = null;
    if (result === 'timeout') {
      // 到点就报，不等它的退出通知或输出关闭：尽力强杀，不再读它的输出。
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
      return { timeout: true, ...withPath(this.binary, file => `${file} -version ${VERSION_MS / 1000} 秒内没有结束，已终止`) };
    }
    const match = result?.code === 0 && proc.tail.join('\n').match(/-tags-v(\S+)-(\d+)-g[0-9a-f]+/);
    if (!match) return withPath(this.binary, file => `运行 ${file} -version 读不出引擎版本`);
    return { version: match[2] === '0' ? match[1] : `${match[1]}+${match[2]}` };
  }

  // 数据目录旁的 engine.json 记着上次写它的引擎版本（二进制实际报的版本）。同版本照常打开；不同版本只放行白名单里的组合；
  // 有数据却没有记录的不打开。不符时只报原因，不动数据。
  async #checkVersion(actual) {
    let recorded;
    try {
      recorded = JSON.parse(await readFile(this.marker, 'utf8')).version;
      if (typeof recorded !== 'string') return withPath(this.marker, file => `引擎版本记录 ${file} 格式不对`);
    } catch (error) {
      if (error.code !== 'ENOENT') return { reason: `读不了引擎版本记录 ${this.marker}：${error.message}`, summary: withError(`读不了引擎版本记录 ${basename(this.marker)}`, error).summary };
      const files = await readdir(this.data).catch(e => e.code === 'ENOENT' ? [] : Promise.reject(e));
      if (files.length) return withPath(this.data, file => `数据目录 ${file} 已有数据，但没有引擎版本记录，不知道是哪个版本写的，不打开`);
    }
    if (recorded === actual) return null;
    if (recorded !== undefined && !this.upgrades.has(`${recorded}>${actual}`))
      return { reason: `数据目录由引擎 ${recorded} 写入，当前引擎是 ${actual}，两者的磁盘格式没有核对过，不打开`,
        summary: '数据目录由另一个引擎版本写入，磁盘格式没有核对过，不打开' };
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.marker + '.tmp', JSON.stringify({ version: actual }));
    await rename(this.marker + '.tmp', this.marker);
    return null;
  }

  // 每次起进程一份凭据：0700 目录里的 0600 文件，起新的之前清掉别的。密码只在这个文件与内存里。
  async #credentials() {
    await mkdir(this.authDir, { recursive: true, mode: 0o700 });
    await chmod(this.authDir, 0o700);
    for (const entry of await readdir(this.authDir)) await rm(join(this.authDir, entry), { recursive: true, force: true });
    const file = join(this.authDir, randomBytes(8).toString('hex')), password = randomBytes(32).toString('base64url');
    await writeFile(file, password, { mode: 0o600, flag: 'wx' });
    return { file, authorization: 'Basic ' + Buffer.from(`${USER}:${password}`).toString('base64') };
  }

  #args(port, file) {
    return [
      `-storageDataPath=${this.data}`,
      `-retentionPeriod=${this.limits.retentionPeriod}`,
      `-storage.minFreeDiskSpaceBytes=${this.limits.minFreeDiskSpaceBytes}`,
      '-dedup.minScrapeInterval=1ms',
      `-httpListenAddr=127.0.0.1:${port}`,
      `-httpAuth.username=${USER}`,
      `-httpAuth.password=file://${file}`,
    ];
  }

  async #launch() {
    if (this.disposed) return;
    const generation = ++this.generation;
    this.#set('starting');
    try {
      const { file, authorization } = await this.#credentials();
      for (let attempt = 1; ; attempt++) {
        if (this.#stale(generation)) return;
        const port = await this.pickPort();
        if (this.#stale(generation)) return;
        let child;
        try { child = await this.spawn(this.binary, this.#args(port, file), { cwd: this.dir }); }
        catch (error) { return this.#ended(generation, 'abnormal', withError('引擎起不来', error)); }
        const proc = this.#adopt(generation, child, port, authorization);
        this.running.add(proc);
        proc.exited.then(() => this.running.delete(proc));
        if (this.#stale(generation)) return void child.kill('SIGKILL');
        this.proc = proc;
        const outcome = await this.#waitReady(proc);
        if (outcome === 'stale') return;
        if (outcome === 'ready') return this.#ready(proc);
        this.proc = null;
        const conflict = outcome === 'exited' && proc.tail.some(line => /address already in use/i.test(line));
        if (conflict && attempt < PORT_ATTEMPTS) continue;
        if (outcome === 'timeout') child.kill('SIGKILL');
        return this.#ended(generation, 'abnormal', outcome === 'timeout' ? { reason: `引擎 ${STARTUP_MS / 1000} 秒内没有通过鉴权探测，已强制结束` }
          : withTail(`${conflict ? `端口连续 ${PORT_ATTEMPTS} 次被占用；` : ''}引擎启动时退出（${describe(await proc.exited)}）`, proc));
      }
    } catch (error) { this.#ended(generation, 'abnormal', withError('引擎启动出错', error)); }
  }

  // 两路输出都持续读（不读会回压到 256 KiB 后卡住引擎），只在内存里留最后几行供判断与诊断。
  #adopt(generation, child, port, authorization) {
    const proc = { generation, child, port, authorization, tail: [] };
    const drained = [child.stdout, child.stderr].map(stream => {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        const lines = (rest + chunk).split('\n');
        rest = lines.pop().slice(-LINE_CHARS);
        for (const line of lines) if (line.trim()) proc.tail.push(line.slice(0, LINE_CHARS));
        proc.tail.splice(0, proc.tail.length - TAIL_LINES);
      });
      return new Promise(resolve => { stream.once('end', resolve); stream.once('close', resolve); stream.on('error', resolve); });
    });
    // exited 可能早于本模块读完输出；等两路都读完再算退出，判断端口冲突要看最后几行。
    proc.exited = Promise.all([child.exited.then(result => result, () => null), ...drained]).then(([result]) => result);
    child.stdin?.end();
    return proc;
  }

  async #request(url, init) {
    const controller = new AbortController(), timer = this.clock.setTimeout(() => controller.abort(), PROBE_MS);
    try {
      const response = await this.fetch(url, { ...init, signal: controller.signal });
      await response.arrayBuffer();
      return response.status;
    } catch { return null; }
    finally { this.clock.clearTimeout(timer); }
  }

  #authorized(proc) {
    return this.#request(`http://127.0.0.1:${proc.port}/api/v1/query?query=1`, { headers: { authorization: proc.authorization } })
      .then(status => status === 200);
  }

  // 就绪 = 带凭据能读，且不带凭据的读和写都被拒。
  async #authReady(proc) {
    if (!await this.#authorized(proc)) return false;
    const base = `http://127.0.0.1:${proc.port}`;
    const [read, write] = await Promise.all([
      this.#request(`${base}/api/v1/query?query=1`),
      this.#request(`${base}/api/v1/import`, { method: 'POST', body: '' }),
    ]);
    return read === 401 && write === 401;
  }

  async #waitReady(proc) {
    const deadline = this.clock.now() + STARTUP_MS;
    let exited = false;
    proc.exited.then(() => { exited = true; });
    for (;;) {
      if (this.#stale(proc.generation)) return 'stale';
      if (exited) return 'exited';
      // 引擎已退出而端口被别的进程占着时，探测可能一直等不到回答，所以同退出赛跑。
      if (await Promise.race([this.#authReady(proc), proc.exited.then(() => false)])) return this.#stale(proc.generation) ? 'stale' : exited ? 'exited' : 'ready';
      if (this.clock.now() >= deadline) return 'timeout';
      await Promise.race([new Promise(resolve => this.clock.setTimeout(resolve, POLL_MS)), proc.exited]);
    }
  }

  #ready(proc) {
    const previousExit = this.pending, at = this.clock.now();
    this.pending = null;
    this.readyAt = at;
    this.#set('ready', null, { pid: proc.child.pid });
    proc.exited.then(result => {
      if (this.proc !== proc || this.disposed) return;
      this.proc = null;
      this.clock.clearTimeout(this.timer);
      const kind = !result ? 'unknown' : result.code === 0 && !result.signal ? 'clean' : 'abnormal';
      this.#ended(proc.generation, kind, withTail(`引擎意外退出（${describe(result)}）`, proc));
    });
    this.#watchHealth(proc, 0);
    for (const listener of this.listeners) {
      try { listener({ generation: proc.generation, previousExit, at }); }
      catch { console.error('observe：引擎重启的回调出错'); }
    }
  }

  // 定期带凭据探活；连续几次失败（含超时）当作挂住，强杀后按异常退出重启。
  #watchHealth(proc, failures) {
    this.timer = this.clock.setTimeout(async () => {
      if (this.proc !== proc || this.disposed) return;
      const ok = await this.#authorized(proc);
      if (this.proc !== proc || this.disposed) return;
      if (ok || failures + 1 < HEALTH_FAILURES) return this.#watchHealth(proc, ok ? 0 : failures + 1);
      this.proc = null;
      proc.child.kill('SIGKILL');
      this.#ended(proc.generation, 'abnormal', { reason: `引擎连续 ${HEALTH_FAILURES} 次探活失败，已强制结束` });
    }, HEALTH_MS);
  }

  // 意外退出、起不来或被判挂住之后：指数退避重启，连续失败超过上限就停在 failed。稳定运行够久后重新计数。
  #ended(generation, kind, { reason, summary = reason }) {
    if (this.#stale(generation)) return;
    this.pending = worse(this.pending ?? 'clean', kind);
    if (this.readyAt !== undefined && this.clock.now() - this.readyAt >= STABLE_MS) this.failures = 0;
    this.readyAt = undefined;
    if (++this.failures > RESTARTS) {
      const given = `；已连续重启 ${RESTARTS} 次，不再重试`;
      return this.#set('failed', { reason: reason + given, summary: summary + given });
    }
    const delay = Math.min(BACKOFF_MS * 2 ** (this.failures - 1), BACKOFF_MAX_MS);
    this.#set('backoff', { reason, summary }, { attempt: this.failures, retryAt: this.clock.now() + delay });
    this.timer = this.clock.setTimeout(() => { if (!this.#stale(generation)) this.launching = this.#launch(); }, delay);
  }
}
