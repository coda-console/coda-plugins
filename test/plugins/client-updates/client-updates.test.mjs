import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { activate, deactivate } from '../../../plugins/client-updates/main.mjs';
import { command } from '../../../plugins/client-updates/command.mjs';
import { replace, run } from '../../../plugins/client-updates/package.mjs';
import { Updates } from '../../../plugins/client-updates/updates.mjs';

const id = 'dev.leavan.coda.preview';
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const plist = app => join(app, 'Contents/Info.plist');

async function fakeApp(app, build, changes = {}) {
  await mkdir(join(app, 'Contents'), { recursive: true });
  await writeFile(plist(app), JSON.stringify({ CFBundleIdentifier: id, CFBundleExecutable: 'Coda', CFBundleShortVersionString: '1.0',
    CFBundleVersion: build, CodaReplaceRequestVersion: 1, ...changes }));
}

async function fixture(t, changes) {
  const root = await mkdtemp(join(tmpdir(), 'updates-'));
  const app = join(root, 'Coda β.app'), exchange = join(root, 'Replace'), dir = join(root, 'state');
  await fakeApp(app, '9', changes);
  const f = {
    app, exchange, request: join(exchange, 'request.json'), accepted: join(exchange, 'accepted.json'),
    now: 100000, opens: [], pids: [], helpers: [], signs: 0,
    async exec(file, args) {
      switch (file) {
        case '/usr/bin/ditto': {
          const build = await readFile(args[2], 'utf8');
          if (build === 'broken') throw new Error('bad zip');
          await fakeApp(join(args[3], 'Coda β.app'), build, f.invalid);
          if (build === 'two') await fakeApp(join(args[3], 'Other.app'), build);
          return;
        }
        case '/usr/bin/plutil': return { stdout: await readFile(args.at(-1), 'utf8') };
        case '/usr/bin/codesign':
          f.signs++;
          if (args.includes('--deep')) {
            assert.ok(args.includes('--strict'));
            if (f.badSign) throw new Error('bad signature');
          } else {
            assert.match(args[2], /56A739S466/);
            assert.ok(args[2].includes(id));
            if (f.badTeam) throw new Error('bad team');
          }
          return;
        case '/bin/ps':
          return { stdout: ['12 ' + app + '.old/Contents/MacOS/Coda',
            ...f.helpers.map((name, i) => (20 + i) + ' ' + app + '/Contents/MacOS/' + name),
            ...f.pids.map(pid => pid + ' ' + app + '/Contents/MacOS/Coda')].join('\n') };
        case '/usr/bin/ruby': {
          assert.equal(args[3], app);
          if (f.denied) throw new Error('Operation not permitted (Errno::EPERM)');
          await rename(app, join(root, 'old'));
          await rename(args[2], app);
          await rename(join(root, 'old'), args[2]);
          return;
        }
        case '/usr/bin/open':
          assert.deepEqual(args, ['-g', app, '--args', '--coda-update-relaunch']);
          f.opens.push((await read(plist(app))).CFBundleVersion);
          if (f.noOpen && f.opens.length === 1) throw new Error('open failed');
          return;
        default: assert.fail(file);
      }
    },
    restart() {
      f.u?.db.close();
      f.u = new Updates(dir, { app, exchange, exec: f.exec, now: () => f.now });
    },
    async install(build) {
      const zip = join(root, build + '.zip');
      await writeFile(zip, build);
      const result = await command(f.u, ['install', zip]);
      await rm(zip);
      return result;
    },
    status: () => command(f.u, ['status']),
    async tick(ms = 0) {
      f.now += ms;
      await f.u.tick();
      return (await f.status()).job;
    },
    async accept() {
      const { id } = await read(f.request);
      await writeFile(f.accepted, JSON.stringify({ version: 1, id }), { mode: 0o600 });
    },
    async requested() {
      f.pids = [1];
      await f.install('2');
      await f.tick();
      await f.accept();
      f.pids = [];
      assert.equal((await f.tick()).state, 'installing');
    },
  };
  f.restart();
  t.after(async () => { f.u.db.close(); await rm(root, { recursive: true }); });
  return f;
}

test('ZIP、唯一 App、签名、团队、ID 和版本核对失败不动现有任务', async t => {
  const f = await fixture(t);
  assert.equal((await f.status()).job, null);
  const before = await f.install('1');
  await assert.rejects(f.install('broken'), /bad zip/);
  await assert.rejects(f.install('two'), /只有一个/);
  for (const key of ['CFBundleIdentifier', 'CFBundleShortVersionString', 'CFBundleVersion']) {
    f.invalid = { [key]: '' };
    await assert.rejects(f.install('2'), /Bundle ID|版本/);
  }
  f.invalid = {};
  f.badSign = true;
  await assert.rejects(f.install('2'), /signature/);
  f.badSign = false;
  f.badTeam = true;
  await assert.rejects(f.install('2'), /team/);
  assert.deepEqual(await f.status(), before);
});

test('同摘要不重做，允许降级，状态实读，未运行不打开', async t => {
  const f = await fixture(t);
  const first = await f.install('2');
  assert.deepEqual(first, { installed: { version: '1.0', build: '9' }, job: {
    sha256: createHash('sha256').update('2').digest('hex'), build: '2', version: '1.0', updatedAt: f.now,
    state: 'waiting', reason: '等待检查 Coda β 是否已退出' } });
  for (const state of ['waiting', 'installing', 'installed']) {
    const before = await f.status();
    assert.equal(before.job.state, state);
    assert.deepEqual(await f.install('2'), before);
    await f.tick();
  }
  assert.equal(f.signs, 2);
  assert.equal((await f.status()).installed.build, '2');
  await fakeApp(f.app, '4');
  assert.equal((await f.status()).installed.build, '4');
  assert.deepEqual(f.opens, []);
});

for (const build of ['4', '2']) test('其他渠道换成构建 ' + build + ' 后，重新提交同一 ZIP 会重新安装', async t => {
  const f = await fixture(t);
  await f.install('2');
  await f.tick();
  assert.equal((await f.tick()).state, 'installed');
  await rename(f.app, f.app + '.old');
  await fakeApp(f.app, build);
  const result = await f.install('2');
  assert.equal(result.installed.build, build);
  assert.equal(result.job.state, 'waiting');
  await f.tick();
  assert.equal((await f.tick()).state, 'installed');
  assert.equal((await f.status()).installed.build, '2');
});

test('主程序按请求退出后，附带进程仍在也照常替换并后台重开', async t => {
  const f = await fixture(t);
  f.helpers = ['coda-network', 'CodaSSHHost'];
  await f.requested();
  await f.tick();
  assert.deepEqual(f.opens, ['2']);
  f.pids = [7];
  await f.tick();
  assert.equal((await f.tick(15000)).state, 'installed');
});

test('新包作废等待和请求，安装中只排最后一个等待包', async t => {
  const f = await fixture(t);
  f.pids = [1];
  await f.install('1');
  await f.tick();
  await f.accept();
  await f.install('2');
  assert.ok(!existsSync(f.request) && !existsSync(f.accepted));
  f.pids = [];
  await f.tick();
  assert.match((await f.install('3')).job.reason, /上一包/);
  await f.install('4');
  f.restart();
  assert.equal((await f.tick()).build, '4');
  assert.equal((await f.status()).installed.build, '2');
  await f.tick();
  await f.tick();
  assert.equal((await f.status()).installed.build, '4');
  assert.deepEqual(f.opens, []);
});

test('老版本手动退出，替换前再次发现进程也不换', async t => {
  const f = await fixture(t, { CodaReplaceRequestVersion: undefined });
  f.pids = [1];
  await f.install('1');
  assert.equal((await f.tick()).reason, '请手动退出一次 Coda β');
  assert.ok(!existsSync(f.request));
  f.pids = [];
  await f.tick();
  f.pids = [2];
  assert.equal((await f.tick()).state, 'waiting');
  assert.equal((await f.status()).installed.build, '9');
  f.pids = [];
  await f.tick();
  assert.equal((await f.tick()).state, 'installed');
  assert.deepEqual(f.opens, []);
});

test('请求权限、续期、应答超时换 id；旧应答不能触发重开', async t => {
  const f = await fixture(t);
  f.pids = [3];
  await f.install('2');
  await f.tick();
  const request = await read(f.request);
  assert.deepEqual(request, { version: 1, id: request.id, expiresAt: f.now + 90000 });
  assert.match(request.id, /^[0-9a-f-]{36}$/);
  assert.equal((await stat(f.exchange)).mode & 0o777, 0o700);
  assert.equal((await stat(f.request)).mode & 0o777, 0o600);
  f.restart();
  await f.tick(30000);
  assert.deepEqual(await read(f.request), { ...request, expiresAt: f.now + 90000 });
  await f.accept();
  await f.tick();
  await f.tick(59999);
  assert.equal((await read(f.request)).id, request.id);
  assert.equal((await f.tick(1)).state, 'waiting');
  assert.notEqual((await read(f.request)).id, request.id);
  await writeFile(f.accepted, JSON.stringify({ version: 1, id: request.id }));
  f.pids = [];
  await f.tick();
  await f.tick();
  assert.deepEqual(f.opens, []);
  assert.ok(!existsSync(f.request) && !existsSync(f.accepted));
});

test('按请求退出，重启后打开，持续存活 15 秒才回收旧包和 ZIP', async t => {
  const f = await fixture(t);
  await f.requested();
  const { work, app } = f.u.read().current;
  f.restart();
  await f.tick();
  assert.deepEqual(f.opens, ['2']);
  assert.ok(!existsSync(f.request) && !existsSync(f.accepted));
  f.pids = [7];
  await f.tick();
  f.restart();
  assert.equal((await f.tick(14999)).state, 'installing');
  assert.equal((await read(plist(app))).CFBundleVersion, '9');
  assert.ok(existsSync(join(work, 'package.zip')));
  assert.equal((await f.tick(1)).state, 'installed');
  f.restart();
  await f.tick();
  assert.ok(!existsSync(work));
  assert.deepEqual(f.opens, ['2']);
});

for (const failure of ['open', 'timeout', 'crash']) test('启动失败放回并重开旧包：' + failure, async t => {
  const f = await fixture(t);
  await f.requested();
  f.noOpen = failure === 'open';
  await f.tick();
  if (failure === 'timeout') await f.tick(15000);
  if (failure === 'crash') {
    f.pids = [7];
    await f.tick();
    f.pids = [];
    await f.tick(100);
  }
  const { installed, job } = await f.status();
  assert.equal(installed.build, '9');
  assert.equal(job.state, 'failed');
  assert.ok(job.reason);
  assert.deepEqual(f.opens, ['2', '9']);
});

test('正向与回滚交换后、事务提交前中断，重启不重复交换', async t => {
  const f = await fixture(t);
  await f.requested();
  const swapAndRestart = async build => {
    await assert.rejects(f.u.change(async queue => {
      await f.u.advance(queue);
      throw new Error('模拟中断');
    }), /模拟中断/);
    f.restart();
    assert.equal((await f.status()).installed.build, build);
  };
  await swapAndRestart('2');
  f.pids = [2];
  await f.tick();
  assert.equal((await f.status()).installed.build, '2');
  f.pids = [];
  await f.u.change(queue => { queue.current.rollback = '启动失败'; });
  await swapAndRestart('9');
  assert.equal((await f.tick()).state, 'failed');
  assert.equal((await f.status()).installed.build, '9');
});

test('EPERM 提示授权，原包不动，失败后同摘要可重试', async t => {
  const f = await fixture(t);
  await f.install('2');
  await f.tick();
  f.denied = true;
  const job = await f.tick();
  assert.equal(job.state, 'failed');
  assert.match(job.reason, /系统设置 → 隐私与安全性 → App 管理.*Coda 后端/);
  assert.equal((await f.status()).installed.build, '9');
  f.denied = false;
  await f.install('2');
  await f.tick();
  assert.equal((await f.tick()).state, 'installed');
});

test('拒绝符号链接、文件、错误 ID，目标不存在时可首次安装', async t => {
  const f = await fixture(t);
  for (const make of [() => symlink('missing', f.app), () => writeFile(f.app, 'x'),
    () => fakeApp(f.app, '9', { CFBundleIdentifier: 'other' })]) {
    await rm(f.app, { recursive: true });
    await make();
    await f.install('2');
    assert.equal((await f.tick()).state, 'failed');
    assert.equal((await f.status()).installed, null);
  }
  await rm(f.app, { recursive: true });
  await f.install('2');
  await f.tick();
  assert.equal((await f.tick()).state, 'installed');
});

test('macOS 在临时目录实际交换两个 App', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  const stage = join(f.u.dir, 'new.app');
  await fakeApp(stage, '1');
  await replace(stage, f.app, true, run);
  assert.equal((await read(plist(stage))).CFBundleVersion, '9');
  assert.equal((await read(plist(f.app))).CFBundleVersion, '1');
});

test('系统拒绝回滚时保留旧包和 ZIP', async t => {
  const f = await fixture(t);
  await f.requested();
  const { app, work } = f.u.read().current;
  await f.tick();
  f.denied = true;
  const job = await f.tick(15000);
  assert.equal(job.state, 'failed');
  assert.match(job.reason, /App 管理/);
  f.restart();
  await f.tick();
  assert.equal((await read(plist(app))).CFBundleVersion, '9');
  assert.ok(existsSync(join(work, 'package.zip')));
});

test('常驻模块从任务恢复并发布只读记录', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  await f.install('2');
  await f.tick();
  const records = [];
  try {
    await activate({ plugin: { state: f.u.dir }, put: (ref, data) => records.push({ ref, ...data }) },
      { app: f.app, exchange: f.exchange, exec: f.exec, now: () => f.now });
  } finally {
    await deactivate();
  }
  assert.deepEqual(records, [{ ref: { kind: 'client-updates/target@1', key: 'mac-preview' },
    spec: { name: 'Coda β', version: '1.0', build: '2', state: 'installed', reason: '', updatedAt: f.now }, status: {} }]);
});

test('命令行实解 ZIP 并拒绝未签名的临时 App，stdout 只有一行 JSON', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  const zip = join(f.u.dir, 'unsigned.zip');
  await run('/usr/bin/plutil', ['-convert', 'xml1', plist(f.app)]);
  await run('/usr/bin/ditto', ['-c', '-k', '--keepParent', f.app, zip]);
  const result = spawnSync(process.execPath, ['plugins/client-updates/command.mjs', 'install', zip],
    { encoding: 'utf8', env: { ...process.env, CODA_PLUGIN_STATE: f.u.dir } });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout.split('\n').length, 2);
  assert.match(JSON.parse(result.stdout).error, /codesign/);
  assert.equal((await f.status()).job, null);
});
