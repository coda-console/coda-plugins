// 在页面里装浏览器：从插件的两个入口走进去，包管理器、下载与磁盘是假的。真的装一遍在容器里做。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as main from '../../../plugins/remote-browser/main.mjs';
import { DETACH } from '../../../plugins/remote-browser/lib/install.mjs';
import { work } from '../../../plugins/remote-browser/lib/install-job.mjs';
import { recipe } from '../../../plugins/remote-browser/lib/recipe.mjs';
import { load } from '../../helpers/lifecycle.mjs';
import { friendOf, LOCAL, PROGRAM, VIEWPORT } from './fake.mjs';

const UBUNTU = { arch: 'x64', system: 'ubuntu', has: name => name === 'apt-get' }, ROCKY = { arch: 'x64', system: 'rocky', has: name => name === 'dnf' };
const file = (bytes, total = bytes) => () => new Response(new Uint8Array(bytes), { headers: { 'content-length': total } });
const OK = { code: 0, text: '' };

// 一台机器。`answers`：包管理器的哪条命令（认其中一段）回答什么，值或函数，没写的都成；`browser` 是一开始就有的浏览器程序的名字；`path` 是设置里填的路径；`denied`：浏览器的进程起不来。
async function machine(t, { system = UBUNTU, sudo = true, answers = {}, get = file(400), free = 10_000, browser = null, path = '', denied = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-browser-install-')), chrome = join(dir, 'good.mjs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  t.mock.method(console, 'error', () => {});
  const appear = (path, program = PROGRAM) => { writeFileSync(path, program); chmodSync(path, 0o755); };
  if (browser) appear(join(dir, browser));
  const self = { dir, chrome, appear, jobs: 0, waits: 0, ran: [], seen: [], alive: true, error: undefined, answers, get, left: () => readdirSync(join(dir, 'install')).filter(name => name.startsWith('chrome.')) };
  const run = async args => {
    const line = args.join(' '), found = Object.keys(self.answers).find(each => line.includes(each)), answer = self.answers[found];
    self.ran.push(line);
    const done = typeof answer === 'function' ? await answer() : answer;
    if (!done && / install .*-y .*(chrome\.|chromium)/.test(line)) appear(chrome);
    return done ?? (line.includes('--assumeno') ? { code: 1, text: 'Operation aborted.' } : OK);
  };
  const coda = {
    views: { register() {} }, plugin: { state: dir }, settings: { get: async () => ({ 'remote-browser.path': path }), onChange: () => ({ dispose() {} }) },
    put: async ({ kind }, { spec }) => { if (kind === 'coda/resource@1') self.error = spec.resources[0].error; },
    serve: async (_id, handler) => { self.service = handler; }, stream: async (_kind, _name, handler) => { self.incoming = handler; },
    async spawn(command, args, { env } = {}) {
      if (command === 'systemd-run') throw new Error('没有 systemd');
      if (args[1] === DETACH) { self.jobs++; self.job = work(args.at(-1), { way: recipe(system), root: false, run, get: (...given) => self.get(...given), look: () => ({ disk: 1, free }), pause: async () => { self.waits++; } }); }
      if (denied && command === 'sh' && args[1] !== DETACH) throw Object.assign(new Error('spawn sh EACCES'), { code: 'EACCES' });
      const fake = command === 'sudo' ? sudo ? 'true' : 'false' : args[1] === DETACH ? 'true' : null;
      const child = fake ? spawn(fake) : spawn(command, args, { env: { ...process.env, ...env, RB_LOG: join(dir, 'log') }, detached: true });
      return { pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: signal => child.kill(signal), exited: new Promise(resolve => child.once('close', code => resolve({ code }))) };
    },
  };
  self.start = async () => { self.plugin = await load(main, coda, { platform: 'linux', candidates: [chrome, ...browser ? [join(dir, browser)] : []], home: dir, install: { way: () => recipe(system), root: false, alive: () => self.alive } }); };
  await self.start();
  t.after(() => self.plugin.stop());
  self.ask = async (method, path, { caller = LOCAL, body } = {}) => {
    const answer = await (caller.friend ? self.incoming : self.service)(new Request(`http://x${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), { caller });
    return [answer.status, await answer.json()];
  };
  self.connect = caller => self.ask('POST', '/connect', { caller, body: { viewport: VIEWPORT } });
  self.install = body => self.ask('POST', '/install', { body }).then(([, now]) => now);
  self.now = () => self.ask('GET', '/install').then(([, now]) => now);
  // 页面那样一直问到有结果；`self.seen` 是一路看到的。
  self.finished = async () => {
    await self.job;
    self.alive = false;
    for (;;) { t.mock.timers.tick(1000); const now = await self.now(); if (now.state !== 'running') return now; await sleep(10); }
  };
  return self;
}

test('能装：点一下就装，不看请求体；装好试开过才算，资源行上的报错消失', async t => {
  const box = await machine(t), [status, { error, install }] = await box.connect();
  assert.deepEqual([status, error, install], [503, { code: 'browser_unavailable', message: '这台机器没有装 Chrome 或 Chromium' }, { state: 'ready', name: 'Google Chrome', size: 1000 }]);
  assert.match(box.error, /没有装/);
  assert.equal(box.jobs, 0, '不会自己装');
  assert.equal((await box.install({ packages: ['evil'], command: 'evil' })).state, 'running');
  assert.deepEqual(await box.finished(), { state: 'done' });
  assert.equal(readFileSync(join(box.dir, 'log'), 'utf8').trim().split('\n').length, 1, '真的开了一次');
  assert.equal(box.error, undefined);
  const file = join(box.dir, 'install/chrome.deb'), apt = 'sudo -n env DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 LC_ALL=C apt-get';
  assert.deepEqual(box.ran, [`${apt} update`, `${apt} check`, `${apt} install -s ${file}`, `${apt} install --no-remove -y ${file}`, 'fc-list :lang=zh file', `${apt} install -s fonts-noto-cjk`, `${apt} install --no-remove -y fonts-noto-cjk`]);
  assert.deepEqual(box.left(), []);
});

test('下载带百分比；字体装不上，浏览器照样装好', async t => {
  // 来要第二块时，第一块已经收下、记过进度了；放不放由用例定。
  const { promise: asked, resolve: ask } = Promise.withResolvers(), { promise: allowed, resolve: allow } = Promise.withResolvers(), chunks = [100, 300];
  const get = () => new Response(new ReadableStream({ async pull(controller) {
    if (chunks.length === 1) { ask(); await allowed; }
    controller.enqueue(new Uint8Array(chunks.shift()));
    if (!chunks.length) controller.close();
  } }, { highWaterMark: 0 }), { headers: { 'content-length': 400 } });
  const box = await machine(t, { get, answers: { 'fonts-noto-cjk': { code: 100, text: 'E: Unable to locate package' } } });
  await box.install();
  await asked;
  assert.deepEqual(await box.now(), { state: 'running', step: 'download', percent: 25 });
  allow();
  assert.deepEqual(await box.finished(), { state: 'done' });
});

test('没有免密码的管理员权限：不装，给一条能直接粘贴的命令', async t => {
  const box = await machine(t, { sudo: false }), [, { install }] = await box.connect();
  assert.deepEqual([install.state, box.jobs], ['blocked', 0]);
  assert.match(install.reason, /没有免密码的管理员权限/);
  assert.match(install.command, /^sudo sh -c '.*NEEDRESTART_SUSPEND=1.*google-chrome-stable_current_amd64\.deb.*fonts-noto-cjk'$/);
  assert.deepEqual([await box.install(), box.jobs], [install, 0]);
});

test('哪些系统能装、装什么；装不了的说原因', () => {
  const name = given => recipe(given).name, only = tool => each => each === tool;
  assert.deepEqual([name(UBUNTU), name(ROCKY), name({ ...UBUNTU, arch: 'arm64', system: 'debian' }), name({ ...ROCKY, arch: 'arm64', system: 'fedora' })], ['Google Chrome', 'Google Chrome', 'Chromium', 'Chromium']);
  for (const system of [{ ...UBUNTU, arch: 'arm64' }, { ...ROCKY, arch: 'arm64' }]) assert.match(recipe(system).reason, /ARM.*请用系统自带的方式安装/);
  for (const system of [{ arch: 'x64', system: 'arch', has: only('pacman') }, { ...UBUNTU, arch: 'riscv64' }]) assert.match(recipe(system).reason, /不支持.*请用系统自带的方式安装/);
  assert.match(recipe(ROCKY).command(), /^sudo sh -c '.*dnf install -y https:\S+x86_64\.rpm; dnf install -y google-noto-sans-cjk-ttc-fonts'$/);
});

test('磁盘不够：写明要多少、还剩多少，什么都没动', async t => {
  const box = await machine(t, { free: 900 });
  await box.install();
  const { state, reason } = await box.finished();
  assert.equal(state, 'failed');
  assert.match(reason, /需要 2\.1 GB，还剩 900 MB/);
  assert.deepEqual(box.ran, []);
});

// 真的 DNF 4（Rocky 9）与 DNF 5（Fedora）的预演：装两个各替换掉一个旧包的，再升级两个。
const DNF4 = `Dependencies resolved.
========================================================================================
 Package                                               Arch    Version
                                                                     Repository     Size
========================================================================================
Installing:
 rb-new                                                noarch  1.0-1 @commandline  5.9 k
     replacing  rb-old.noarch 1.0-1
 rb-newdep                                             noarch  1.0-1 @commandline  5.9 k
     replacing  rb-old2.noarch 1.0-1
Upgrading:
 rb-a-package-with-a-very-long-name-that-has-to-wrap   noarch  2.0-1 @commandline  5.9 k
 rb-dep                                                noarch  2.0-1 @commandline  5.8 k

Transaction Summary
========================================================================================
Install  2 Packages
Upgrade  2 Packages

Total size: 23 k
Operation aborted.
`;
const DNF5 = `Updating and loading repositories:
Repositories loaded.
Total size of inbound packages is 24 KiB. Need to download 0 B.
After this operation, 0 B extra will be used (install 0 B, remove 0 B).
Operation aborted by the user.
Package                                                          Arch   Version Repository        Size
Upgrading:
 rb-a-package-with-a-very-long-name-that-has-to-wrap             noarch 0:2.0-1 @commandline   0.0   B
   replacing rb-a-package-with-a-very-long-name-that-has-to-wrap noarch 0:1.0-1 <unknown>      0.0   B
 rb-dep                                                          noarch 0:2.0-1 @commandline   0.0   B
   replacing rb-dep                                              noarch 0:1.0-1 <unknown>      0.0   B
Installing:
 rb-new                                                          noarch 0:1.0-1 @commandline   0.0   B
   replacing rb-old                                              noarch 0:1.0-1 <unknown>      0.0   B
 rb-newdep                                                       noarch 0:1.0-1 @commandline   0.0   B
   replacing rb-old2                                             noarch 0:1.0-1 <unknown>      0.0   B

Transaction Summary:
 Installing:         2 packages
 Upgrading:          2 packages
 Replacing:          4 packages

`;

test('会升级、删掉或替换掉已有的包：不装，说出是哪几个，给的命令动手前会问', async t => {
  const APT = 'Inst libnew (2.0 Ubuntu [amd64])\nInst libssl3 [3.0.13] (3.0.14 Ubuntu [amd64])\nRemv oldpkg [1.0]\nConf libssl3 (3.0.14)\n';
  const DNF = 'Upgrading:\n glibc            x86_64  2.28  baseos  2.2 M\n a-package-with-a-very-long-name-that-wraps\n                  x86_64  1.0   baseos  1 M\nInstalling dependencies:\n libnew           x86_64  1.0   baseos  1 M\nRemoving dependent packages:\n oldpkg           x86_64  1.0   @baseos 1 M\n\nTransaction Summary\nOperation aborted.';
  const long = 'rb-a-package-with-a-very-long-name-that-has-to-wrap', dnf = text => ({ '--assumeno': { code: 1, text } });
  for (const [name, tool, system, answers, named] of [
    ['apt', 'apt-get', UBUNTU, { ' -s ': { code: 0, text: APT } }, 'libssl3、oldpkg'],
    ['dnf 折行与删除', 'dnf', ROCKY, dnf(DNF), 'glibc、a-package-with-a-very-long-name-that-wraps、oldpkg'],
    ['DNF 4', 'dnf', ROCKY, dnf(DNF4), `rb-old、rb-old2、${long} 等 4 个`],
    ['DNF 5', 'dnf', ROCKY, dnf(DNF5), `${long}、rb-dep、rb-old 等 4 个`],
  ]) await t.test(name, async t => {
    const box = await machine(t, { system, answers });
    await box.install();
    const { state, reason, command } = await box.finished();
    assert.deepEqual([state, reason], ['failed', `安装会升级或删掉已有的软件包（${named}），所以没有装。可以在那台机器上执行下面的命令，它会先列出来问你。`]);
    assert.ok(command.includes(`${tool} install `) && !command.includes(' -y'));
    assert.ok(box.ran.every(line => !line.includes(' -y ')));
    assert.deepEqual(box.left(), []);
    box.appear(box.chrome);
    assert.deepEqual(await box.now(), { state: 'done' }, '照命令手动装好的认得出');
  });
});

test('包管理器被占着：等它放开接着装；一直不放就说清楚', async t => {
  for (const [name, system, step, text] of [['apt-get', UBUNTU, ' check', 'E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 9'], ['dnf', ROCKY, ' makecache', 'metadata already locked by 9']]) await t.test(name, async t => {
    let held = 3;
    const box = await machine(t, { system, answers: { [step]: () => held-- > 0 ? { code: 100, text } : OK } });
    await box.install();
    assert.deepEqual(await box.finished(), { state: 'done' });
    rmSync(box.chrome);
    held = Infinity;
    box.alive = true;
    await box.install();
    assert.deepEqual(await box.finished(), { state: 'failed', reason: '这台机器正在安装别的软件，等它装完再试' });
  });
});

test('动手时才撞上别的安装：等它放开后重新预演，会升级已有的包就不装', async t => {
  const rehearsals = [OK, { code: 0, text: 'Inst libssl3 [3.0.13] (3.0.14 Ubuntu [amd64])\n' }];
  const box = await machine(t, { answers: { ' -s /': () => rehearsals.shift(), ' -y /': { code: 100, text: 'E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 9' } } });
  await box.install();
  const { state, reason } = await box.finished();
  assert.deepEqual([state, reason], ['failed', '安装会升级或删掉已有的软件包（libssl3），所以没有装。可以在那台机器上执行下面的命令，它会先列出来问你。']);
  assert.deepEqual([rehearsals.length, box.ran.filter(line => line.includes(' -y ')).length], [0, 1]);
});

test('等别的安装，整个过程一共至多等 20 次，重新预演不另算', async t => {
  let held = 5;
  const busy = { code: 100, text: 'E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 9' };
  const box = await machine(t, { answers: { ' check': () => held-- > 0 ? busy : OK, ' -y /': busy } });
  await box.install();
  assert.deepEqual([await box.finished(), box.waits], [{ state: 'failed', reason: '这台机器正在安装别的软件，等它装完再试' }, 20]);
});

test('下载断了：说原因、不留文件，再点能重来', async t => {
  const box = await machine(t, { get: file(100, 400) });
  await box.install();
  const failed = { state: 'failed', reason: '安装包没有下载完，请检查这台机器的网络后再试' };
  assert.deepEqual([await box.finished(), box.left(), box.ran.some(line => line.includes(' install '))], [failed, [], false]);
  assert.deepEqual((await box.connect())[1].install, failed, '离开再回来还看得到');
  box.get = file(400);
  box.alive = true;
  assert.equal((await box.install()).state, 'running');
  assert.deepEqual(await box.finished(), { state: 'done' });
});

// 停在真正装的那一步，等 `go()`。这时浏览器程序已经在了，包还没装完。
async function halfway(t) {
  const { promise, resolve: go } = Promise.withResolvers(), { promise: there, resolve: reached } = Promise.withResolvers();
  const box = await machine(t, { answers: { ' -y /': async () => { box.appear(box.chrome); reached(); await promise; return OK; } } });
  await box.install();
  await there;
  return { box, go };
}

test('正在装时再点、在别处点，都并进去，只装一次；这时不去开装了一半的浏览器', async t => {
  const { box, go } = await halfway(t), running = { state: 'running', step: 'install' };
  assert.deepEqual(await Promise.all([box.install(), box.install()]), [running, running]);
  assert.deepEqual((await box.connect())[1].install, running);
  go();
  assert.deepEqual([await box.finished(), box.jobs], [{ state: 'done' }, 1]);
});

test('同时点两次：只装一次', async t => {
  const box = await machine(t);
  await Promise.all([box.install(), box.install()]);
  assert.deepEqual([await box.finished(), box.jobs], [{ state: 'done' }, 1]);
});

test('插件中途重启：接着报进度，装完试开；那个进程也没了的，说中途断了', async t => {
  await t.test('还在装', async t => {
    const { box, go } = await halfway(t);
    await box.plugin.stop();
    await box.start();
    assert.deepEqual(await box.now(), { state: 'running', step: 'install' });
    go();
    assert.deepEqual([await box.finished(), box.jobs, box.error], [{ state: 'done' }, 1, undefined]);
  });
  await t.test('进程没了', async t => {
    const { box } = await halfway(t);
    rmSync(box.chrome);
    await box.plugin.stop();
    box.alive = false;
    await box.start();
    assert.deepEqual([await box.now(), box.left()], [{ state: 'failed', reason: '安装中途断了，请再试一次' }, []]);
  });
});

test('好友：两个接口都不给；连接时只说请对方装，不带命令与安装状态', async t => {
  for (const [name, make] of [['正在装', async t => (await halfway(t)).box], ['装不了', t => machine(t, { sudo: false })]]) await t.test(name, async t => {
    const box = await make(t), caller = friendOf('a');
    for (const method of ['GET', 'POST']) assert.deepEqual(await box.ask(method, '/install', { caller }), [403, { error: { code: 'forbidden', message: '只有机主能安装浏览器' } }]);
    assert.deepEqual(await box.connect(caller), [503, { error: { code: 'browser_unavailable', message: '请对方先安装浏览器' } }]);
  });
});

test('有浏览器但沙箱不可用：说原来的原因，不提供安装，点了也不装', async t => {
  const box = await machine(t, { browser: 'nosandbox.mjs' }), [status, answer] = await box.connect();
  assert.deepEqual([status, Object.keys(answer)], [503, ['error']]);
  assert.match(answer.error.message, /沙箱不可用/);
  await box.install();
  assert.equal(box.jobs, 0);
});

const NO_SANDBOX = "#!/bin/sh\necho 'No usable sandbox' >&2; exit 1\n";

test('浏览器不能用就不说 done：给原来的原因，也不提供安装；换了文件才算没试过', async t => {
  for (const [name, given, reason, act] of [['设置里填的路径不存在', { path: '/没有/chrome' }, /^设置里填的浏览器不存在：\/没有\/chrome$/], ['试过不能用', { browser: 'nosandbox.mjs' }, /沙箱不可用/],
    ['进程起不来', { browser: 'good2.mjs', denied: true }, /^启动 .*good2\.mjs 失败：spawn sh EACCES$/], ['试开后没关干净', { browser: 'good2.mjs', stuck: true }, /没有关干净/],
    ['启动时没有，手动装了一个沙箱不可用的，点了重试', {}, /沙箱不可用/, async box => { box.appear(box.chrome, NO_SANDBOX); await box.connect(); }]]) await t.test(name, async t => {
    const kill = given.stuck && t.mock.method(process, 'kill', () => true), box = await machine(t, given);
    // 启动时的试开有了结论，资源行上就有原因。
    while (!box.error) { if (kill?.mock.callCount()) t.mock.timers.tick(5000); await sleep(20); }
    await act?.(box);
    for (const now of [await box.now(), await box.install()]) { assert.equal(now.state, 'blocked'); assert.match(now.reason, reason); }
    assert.equal(box.jobs, 0);
  });
  await t.test('试开失败后同一个路径换了文件：可以再试', async t => {
    const box = await machine(t);
    box.appear(box.chrome, NO_SANDBOX);
    await box.connect();
    assert.equal((await box.now()).state, 'blocked');
    box.appear(box.chrome);
    utimesSync(box.chrome, 1, 1);
    assert.deepEqual([await box.now(), await box.install()], [{ state: 'done' }, { state: 'done' }]);
  });
});

test('装好了却开不了：给试开的原因，不算装好', async t => {
  const box = await machine(t, { answers: { ' -y /': () => { box.appear(box.chrome, NO_SANDBOX); return OK; } } });
  await box.install();
  const { state, reason } = await box.finished();
  assert.equal(state, 'blocked');
  assert.match(reason, /沙箱不可用/);
});

// 包管理器写出了浏览器文件才报错。`program` 是写出来的，修改时间总是包里带的那个。
const BROKEN = '#!/bin/sh\nexit 1\n';
async function interrupted(t, program) {
  const box = await machine(t, { answers: { ' -y /': () => { box.unpack(program); return { code: 100, text: 'E: dpkg was interrupted' }; } } });
  box.unpack = program => { box.appear(box.chrome, program); utimesSync(box.chrome, 1, 1); };
  await box.install();
  return { box, first: await box.finished() };
}
const INTERRUPTED = { state: 'failed', reason: '这台机器上次安装软件时中断了。可以在那台机器上执行下面的命令，做完它再点「重试安装」。', command: 'sudo dpkg --configure -a' };
const opens = box => readFileSync(join(box.dir, 'log'), 'utf8').trim().split('\n').length;

test('报了错却留下打不开的浏览器：给机主原因和命令，连接失败时也给；好友只听说要对方装', async t => {
  const { box, first } = await interrupted(t, BROKEN);
  assert.deepEqual([first, await box.now()], [INTERRUPTED, INTERRUPTED]);
  assert.deepEqual(await box.connect(), [503, { error: { code: 'browser_unavailable', message: `${box.chrome} 启动不了` }, install: INTERRUPTED }]);
  assert.deepEqual(await box.connect(friendOf('a')), [503, { error: { code: 'browser_unavailable', message: '请对方先安装浏览器' } }]);
});

test('报了错但浏览器打得开：算装好，只试开一次', async t => {
  const { box, first } = await interrupted(t, PROGRAM);
  assert.deepEqual([first, await box.now(), opens(box)], [{ state: 'done' }, { state: 'done' }, 1]);
});

test('照命令修好后点重试：文件的修改时间没变也算装好，不再装一遍', async t => {
  const { box } = await interrupted(t, BROKEN);
  box.unpack(PROGRAM);
  assert.deepEqual([await box.install(), box.jobs], [{ state: 'done' }, 1]);
});

test('没修就点重试：再装一遍，装好的文件修改时间没变也认得出', async t => {
  const { box } = await interrupted(t, BROKEN);
  box.answers[' -y /'] = () => { box.unpack(PROGRAM); return OK; };
  box.alive = true;
  assert.equal((await box.install()).state, 'running');
  assert.deepEqual([await box.finished(), box.jobs], [{ state: 'done' }, 2]);
});

test('安装进程脱离宿主：起它的 shell 退出时，它已经在自己的会话里，不带插件的令牌', { skip: process.platform !== 'linux' && '只有 Linux 上有 setsid' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-browser-detach-')), out = join(dir, 'out');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawn('sh', ['-c', DETACH, 'sh', 'sh', '-c', 'echo "$$ [$CODA_TOKEN]" > "$1"; exec >&-; exec sleep 30', 'sh', out], { env: { ...process.env, CODA_TOKEN: 'secret' }, detached: true, stdio: 'ignore' });
  await new Promise(resolve => child.once('exit', resolve));
  const [pid, token] = readFileSync(out, 'utf8').trim().split(' ');
  t.after(() => process.kill(pid));
  const [, , , parent, group, session] = readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/\(.*\)/, 'x').split(' ').map(Number);
  assert.deepEqual([group, session, token], [Number(pid), Number(pid), '[]']);
  assert.notEqual(parent, child.pid);
  assert.throws(() => process.kill(-child.pid, 0), { code: 'ESRCH' });
});
