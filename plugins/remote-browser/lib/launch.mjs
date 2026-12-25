// 选一个带沙箱真能启动的 Chrome，用我们自己的资料目录把它开起来。绝不加 --no-sandbox。
import { chmodSync, existsSync, globSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname, totalmem } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Cdp } from './cdp.mjs';
import { Failure, Missing, Stuck, unlessStuck, Unopened } from './failure.mjs';

export const CANDIDATES = ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', '/snap/bin/chromium', '/opt/google/chrome/chrome'];
const MB = 1024 * 1024, MIN_MEMORY = 600, MAX_MEMORY = 4096;
const STARTS = 20_000, CLOSES = 5_000;
// 标准输入输出接成 Chrome 的 DevTools 管道（它认 3、4 两个描述符）；标准输入一关，Chrome 自己退出。插件的令牌不留给它。
const PIPE = 'unset CODA_TOKEN; exec 3<&0 4>&1 0</dev/null 1>/dev/null; exec "$@"';
// 网页读到的屏幕，CSS 像素。
export const SCREEN = [1920, 1080];
// 有显卡的渲染节点才加这几个，让 WebGL 用上真的显卡；没有还加，显卡进程会反复崩溃。有节点但没有 Vulkan 或只有软件画的，Chrome 自己退回没有 WebGL。
const GPU = ['--use-gl=angle', '--use-angle=vulkan', '--enable-features=Vulkan', '--disable-vulkan-surface'];
// Linux 上走普通有窗口的路径，只是不接显示器：网页读到的就是一个普通的 Chrome，窗口铺满屏幕。
// 有窗口的 Chrome 关掉最后一页就退出，--keep-alive-for-test 让它留着，等我们补一张空白的。
// 别的系统（只有测试会在上面开）照旧无头，不然会在桌面上弹出窗口。
export const windowed = (scale, dri = '/dev/dri') => ['--ozone-platform=headless', `--ozone-override-screen-size=${SCREEN.map(side => side * scale)}`, `--window-size=${SCREEN}`, '--window-position=0,0',
  '--disable-blink-features=AutomationControlled', '--keep-alive-for-test',
  ...globSync(join(dri, 'renderD*')).length ? GPU : []];
const ARGS = ['--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--disable-breakpad', '--disable-crash-reporter', '--disable-background-networking',
  '--password-store=basic', '--mute-audio', '--hide-crash-restore-bubble'];
// 画面里看不见的原生提示都关掉：打印（不关的话网页停在 print() 那里）、保存密码、翻译、保存地址与银行卡。
const PREFERENCES = { 'printing.enabled': false, 'credentials_enable_service': false, 'translate.enabled': false, 'autofill.profile_enabled': false, 'autofill.credit_card_enabled': false };

// 内存上限（MB）：0 是自动，取物理内存的 45%。
export const memoryLimit = (asked, total = totalmem()) => asked > 0 ? Math.max(MIN_MEMORY, asked) : Math.round(Math.min(MAX_MEMORY, Math.max(MIN_MEMORY, total / MB * 0.45)));

// 命令名在 PATH 里找，绝对路径照用；只留下在的。
export function located(names, path = process.env.PATH ?? '') {
  const found = names.flatMap(name => isAbsolute(name) ? name : path.split(delimiter).filter(Boolean).map(dir => join(dir, name)));
  return [...new Set(found)].filter(file => existsSync(file));
}
// snap 版：命令是指向 snap 的链接，或 Ubuntu 的 chromium-browser 那样转去 /snap/bin 的小脚本。
export function isSnap(file) {
  const real = realpathSync(file);
  return basename(real) === 'snap' || real.startsWith('/snap/') || (statSync(real).size < 16384 && readFileSync(real, 'latin1').includes('/snap/bin/'));
}

// 是不是同样的几个文件：换过内容、多了少了都不一样。
const stamp = files => JSON.stringify(files.map(file => [file, statSync(file).mtimeMs]));

export class Launcher {
  // `#failed`：上一次试开（自检或给人开）全都不行的 { error, files }，`files` 是当时那几个文件的 stamp；开成了就清空。
  #coda; #settings; #snapProfile; #candidates; #last = Promise.resolve(); #failed = null;
  // 有浏览器没退干净时的那个错误：有了就再也不开。
  stuck = null;

  // `settings()` 给 { path, memory }；`snapName` 是 snap 版的资料目录名，测试换成自己的，不碰正式资料。
  constructor(coda, settings, { home = homedir(), candidates = CANDIDATES, snapName = 'coda-remote-browser' } = {}) {
    this.#coda = coda;
    this.#settings = settings;
    this.#snapProfile = join(home, 'snap/chromium/common', snapName);
    this.#candidates = candidates;
  }

  get #cacheFile() { return join(this.#coda.plugin.state, 'browsers.json'); }
  #cache() { try { return JSON.parse(readFileSync(this.#cacheFile, 'utf8')); } catch { return {}; } }
  #known(file) {
    const kept = this.#cache()[file];
    return kept?.mtime === statSync(file).mtimeMs ? kept : null;
  }
  #keep(file, problem) {
    writeFileSync(this.#cacheFile, JSON.stringify({ ...this.#cache(), [file]: { mtime: statSync(file).mtimeMs, problem } }));
  }
  // 两种装法各自的资料目录，按人分：`person` 是空串的是机主。
  #profiles(person) {
    return [join(this.#coda.plugin.state, 'profile'), this.#snapProfile].map(profile => person ? `${profile}-${person}` : profile);
  }
  #profile(file, person = '') {
    return this.#profiles(person)[isSnap(file) ? 1 : 0];
  }
  #files() {
    const { path } = this.#settings();
    if (path && !existsSync(path)) throw new Failure(503, 'browser_unavailable', `设置里填的浏览器不存在：${path}`);
    const files = path ? [path] : located(this.#candidates);
    if (!files.length) throw new Missing();
    return files;
  }
  // 几个都不行时说哪个的原因：沙箱不可用的最说明问题。
  #refused(problems) {
    return new Unopened(problems.find(each => each.includes('沙箱')) ?? problems[0]);
  }

  // 不试开，照上一次试开的结论说：为什么没有能用的，一个都没有的是 Missing；能用的、现在这几个文件还没试过的是 null。
  get problem() {
    if (this.stuck) return this.stuck;
    let files;
    try { files = this.#files(); } catch (error) { return error; }
    return this.#failed?.files === stamp(files) ? this.#failed.error : null;
  }
  // 试开现在的这几个，记下结论。
  async #tried(run) {
    const files = this.#files(), now = stamp(files);
    try {
      const done = await run(files);
      this.#failed = null;
      return done;
    } catch (error) {
      this.#failed = { error, files: now };
      throw error;
    }
  }
  // 有没有能用的：没试过的各开一次就关，用完即删的资料目录。都不行就抛出原因。
  // `again`：试过的也重新开，修好系统的包不会改动浏览器文件的修改时间。
  async check({ again = false } = {}) {
    if (this.stuck) throw this.stuck;
    return this.#tried(files => this.#checkEach(files, again));
  }
  async #checkEach(files, again) {
    const problems = [];
    for (const file of files) {
      const known = again ? null : this.#known(file), profile = `${this.#profile(file)}-check`;
      if (known && !known.problem) return;
      if (known) { problems.push(known.problem); continue; }
      try { return await (await this.#start(file, { profile, scale: 1 })).close(); }
      catch (error) { unlessStuck(error); problems.push(error.message); }
      finally { rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); }
    }
    throw this.#refused(problems);
  }

  // 开一个来用：先试没失败过的；以前失败的可能已经修好（如装了沙箱），最后也再试一次。
  async open(options) { return this.#tried(files => this.#openOne(files, options)); }
  async #openOne(files, { person, scale, zone }) {
    const problems = [], failed = file => this.#known(file)?.problem ? 1 : 0;
    for (const file of files.toSorted((a, b) => failed(a) - failed(b))) {
      try { return await this.#start(file, { profile: this.#profile(file, person), scale, zone }); } catch (error) { problems.push(error.message); }
    }
    throw this.stuck ?? this.#refused(problems);
  }

  #env() {
    const run = `/run/user/${process.getuid()}`;
    return !process.env.XDG_RUNTIME_DIR && existsSync(run) ? { XDG_RUNTIME_DIR: run } : {};
  }
  async #run(command, args) {
    try {
      const child = await this.#coda.spawn(command, args, { env: this.#env() });
      child.stdin.end();
      child.stdout.resume();
      child.stderr.resume();
      return (await child.exited).code === 0;
    } catch { return false; }
  }

  // 同一时间只有一个浏览器在：检查时试开的、给人用的，都等前一个完全退出。有一个没退干净，就再也不开。
  async #start(file, options) {
    const before = this.#last, { promise, resolve } = Promise.withResolvers();
    this.#last = promise;
    await before;
    try {
      if (this.stuck) throw this.stuck;
      const chrome = await this.#launch(file, options);
      chrome.exited.then(resolve, resolve);
      return chrome;
    } catch (error) { resolve(); throw error; }
  }
  async #launch(file, { profile, scale, zone }) {
    prepare(profile);
    prefer(profile);
    const snap = isSnap(file), limit = `MemoryMax=${memoryLimit(this.#settings().memory)}M`;
    // snap 版会把自己搬进另一个 scope，套在外面的管不住它，要等它起来再设；别的先用真要用的那种命令探一次，成功才套。
    const scope = ['--user', '--scope', '--quiet', '--collect', '-p', limit, '--'];
    const systemd = await (snap ? this.#run('systemctl', ['--user', 'show-environment']) : this.#run('systemd-run', [...scope, 'true']));
    const under = systemd && !snap ? ['systemd-run', ...scope] : [];
    const [command, ...args] = [...under, 'sh', '-c', PIPE, 'sh', file, ...process.platform === 'linux' ? windowed(scale) : ['--headless=new'], ...ARGS, `--force-device-scale-factor=${scale}`, `--user-data-dir=${profile}`, 'about:blank'];
    let child;
    try { child = await this.#coda.spawn(command, args, { env: { ...this.#env(), ...zone && { TZ: zone } } }); }
    catch (error) { throw new Error(`启动 ${file} 失败：${error.message}`); }
    let said = '';
    child.stderr.on('data', chunk => { said = (said + chunk).slice(-8192); });
    const cdp = new Cdp(child.stdin, child.stdout);
    const exited = child.exited.catch(() => null).then(() => { cdp.close(); return emptied(child.pid); }).catch(error => { throw this.stuck = error; });
    let version;
    try { version = await cdp.send('Browser.getVersion', {}, undefined, { timeout: STARTS }); }
    catch {
      child.kill('SIGKILL');
      await exited;
      const problem = /No usable sandbox|sandbox.*(?:not permitted|denied|failed)/i.test(said) ? `${file} 的沙箱不可用，不能安全地打开网页` : `${file} 启动不了`;
      this.#keep(file, problem);
      console.error(`远程浏览器：${problem}：${said.split('\n').find(line => /FATAL|sandbox/i.test(line)) ?? said.trim().split('\n').at(-1)}`);
      throw new Error(problem);
    }
    this.#keep(file, null);
    const limited = snap ? systemd && await this.#limitSnap(child.pid, limit) : systemd;
    console.error(`远程浏览器：开了 ${version.product}（${file}），${limited ? limit : '没有内存上限：用不了 systemd 用户实例'}`);
    return { cdp, exited, scale,
      // 正常关不掉的，结束进程。
      async close(graceful = () => cdp.send('Browser.close')) {
        graceful().catch(() => {});
        for (const signal of ['SIGTERM', 'SIGKILL']) {
          if (await Promise.race([exited.then(() => true), sleep(CLOSES, false, { ref: false })])) return;
          child.kill(signal);
        }
        await exited;
      } };
  }
  async #limitSnap(pid, limit) {
    const scope = /\/(snap\.[^/]+\.scope)$/m.exec(readFileSync(`/proc/${pid}/cgroup`, 'utf8'))?.[1];
    return !!scope && this.#run('systemctl', ['--user', 'set-property', '--runtime', scope, limit]);
  }

  // 删掉这个人的全部资料。
  wipe(person) {
    for (const profile of this.#profiles(person))
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

// 主进程退了，辅助进程要晚一点才退：整个进程组都没了才算退出，迟迟不退的结束掉，还在就抛错。宿主起的每个进程自成一组。
async function emptied(group) {
  const signal = name => { try { return process.kill(-group, name); } catch (error) { return error.code !== 'ESRCH'; } };
  for (const name of [0, 'SIGKILL']) {
    signal(name);
    for (const end = Date.now() + CLOSES; Date.now() < end; await sleep(20)) if (!signal(0)) return;
  }
  throw new Stuck();
}

// 资料目录只给本人；上次异常退出留下的锁拿掉，锁的主人还在用这个目录就不动它。
export function prepare(profile) {
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  chmodSync(profile, 0o700);
  let lock;
  try { lock = readlinkSync(join(profile, 'SingletonLock')); } catch { return; }
  const pid = lock.slice(lock.lastIndexOf('-') + 1);
  let command = '';
  if (lock === `${hostname()}-${pid}`) try { command = readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch {}
  if (command.includes(profile)) throw new Error(`${profile} 正被另一个 Chrome 使用`);
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) rmSync(join(profile, name), { force: true });
}

// 写进 Chrome 自己的设置文件，别的设置不动。
function prefer(profile) {
  const file = join(profile, 'Default', 'Preferences');
  let kept = {};
  try { kept = JSON.parse(readFileSync(file, 'utf8')); } catch { /* 第一次开，还没有 */ }
  for (const [path, value] of Object.entries(PREFERENCES)) {
    const names = path.split('.'), last = names.pop();
    names.reduce((at, name) => at[name] ??= {}, kept)[last] = value;
  }
  mkdirSync(join(profile, 'Default'), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(kept), { mode: 0o600 });
}
