import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  FILES, POLL_LIMITS, SAVED_FILE, SAVED_HANDLES, finish, installable, main, pollStep, preflight, readState, runCli, safariBrowser, submitLogin, unpackSecretHandles, verifyBootstrap, verifySystemAuth,
  writeAbort, writeState,
} from '../scripts/npm-admin.mjs';

const FAKE = fileURLToPath(new URL('./fixtures/fake-npm-admin-cli.mjs', import.meta.url));
const PUBLISH = fileURLToPath(new URL('../scripts/publish-npm.mjs', import.meta.url));
const BPMN = fileURLToPath(new URL('../.coda/workflows/npm-admin.bpmn', import.meta.url));
const NAME = '@coda-console/foo';
const REG = ['--registry=https://registry.npmjs.org', '--@coda-console:registry=https://registry.npmjs.org'];
const VERSION_URL = 'https://registry.npmjs.org/@coda-console%2Ffoo/1.2.3';
const root = mkdtempSync(join(tmpdir(), 'npm-admin-test-'));
after(() => rmSync(root, { recursive: true, force: true }));
const temp = () => mkdtempSync(join(root, 'case-'));
const notFound = { status: 404 };
const json = data => ({ status: 200, json: async () => data });

// 按地址依次给出响应，用完后一直给最后一个。
function fakeFetch(routes) {
  const calls = [];
  const fetch = async url => {
    calls.push(url);
    const list = routes[url];
    if (!list) return notFound;
    return list.length > 1 ? list.shift() : list[0];
  };
  return { fetch, calls };
}

test('unpackSecretHandles 只放行两个 memory: 句柄，报错不带原值', () => {
  assert.deepEqual(unpackSecretHandles('{"username":"memory:abc/username","password":"memory:abc/password"}'),
    { username: 'memory:abc/username', password: 'memory:abc/password' });
  assert.throws(() => unpackSecretHandles('{"username":"memory:a"}'), /缺少 password/);
  assert.throws(() => unpackSecretHandles('{"username":"","password":"memory:b"}'), /缺少 username/);
  for (const bad of ['hunter2', '/Users/me/.secrets/password', 'secret:once-1', 'memory:', 'memory:a b'])
    assert.throws(() => unpackSecretHandles(JSON.stringify({ username: 'memory:a', password: bad })), error => {
      assert.match(error.message, /password 不是 memory: 句柄/);
      assert.ok(!error.message.includes('hunter2'));
      return true;
    });
  for (const dirty of ['{username:', '', 'null', '["memory:a","memory:b"]'])
    assert.throws(() => unpackSecretHandles(dirty), /不是合法的 JSON|不是对象/);
});

test('unpack-secrets 记下 secret-request 实际返回的句柄；load-secrets 把句柄写进 GITHUB_OUTPUT，先填用户名', async t => {
  t.mock.method(console, 'log', () => {});
  const artifacts = temp(), output = join(temp(), 'output'), dir = join(artifacts, 'npm-admin');
  writeFileSync(output, '');
  writeState(dir, FILES.state, { seq: 1, authId: 'a', credentials: false, asks: { login: 1 } });
  await main(['unpack-secrets'], { CODA_ARTIFACTS: artifacts, GITHUB_OUTPUT: output, SECRETS: '{"username":"memory:x/u","password":"memory:x/p"}' });
  assert.equal(readFileSync(output, 'utf8'), '', 'unpack-secrets 不再输出句柄');
  assert.deepEqual(readState(dir, FILES.state), { seq: 1, authId: 'a', credentials: true, asks: { login: 1 },
    handles: { username: 'memory:x/u', password: 'memory:x/p', source: 'requested' }, next: 'username', requestedFresh: true });
  await main(['load-secrets'], { CODA_ARTIFACTS: artifacts, GITHUB_OUTPUT: output });
  assert.equal(readFileSync(output, 'utf8'), 'username=memory:x/u\npassword=memory:x/p\nsource=requested\nnext=username\n');
  await assert.rejects(main(['unpack-secrets'], { CODA_ARTIFACTS: artifacts, GITHUB_OUTPUT: output, SECRETS: '{"username":"memory:y/u","password":"hunter2"}' }),
    /password 不是 memory: 句柄/);
  assert.equal(readState(dir, FILES.state).handles.username, 'memory:x/u', '坏的 secrets 不覆盖已记下的句柄');
});

test('reuse-secrets 记下本会话固定句柄：load-secrets 第一次先填密码，之后的登录页从用户名填起', async t => {
  t.mock.method(console, 'log', () => {});
  const artifacts = temp(), output = join(temp(), 'output'), dir = join(artifacts, 'npm-admin');
  writeFileSync(output, '');
  await assert.rejects(main(['load-secrets'], { CODA_ARTIFACTS: artifacts, GITHUB_OUTPUT: output }), /还没有记下 npm 凭据句柄/);
  assert.deepEqual(SAVED_HANDLES, { username: `memory:${SAVED_FILE}/username`, password: `memory:${SAVED_FILE}/password` });
  await main(['reuse-secrets'], { CODA_ARTIFACTS: artifacts });
  assert.equal(readState(dir, FILES.state).credentials, true, 'poll-step 之后给 fill_login');
  await main(['load-secrets'], { CODA_ARTIFACTS: artifacts, GITHUB_OUTPUT: output });
  await main(['load-secrets'], { CODA_ARTIFACTS: artifacts, GITHUB_OUTPUT: output });
  const fixed = `username=${SAVED_HANDLES.username}\npassword=${SAVED_HANDLES.password}\nsource=reused\n`;
  assert.equal(readFileSync(output, 'utf8'), `${fixed}next=password\n${fixed}next=username\n`);
});

const OWN = { type: 'git', url: 'git+https://github.com/coda-console/coda-plugins.git' };

test('preflight：bootstrap 只认本仓公开包；deprecate 校验规则与 registry 现状', async () => {
  const list = () => [{ dir: '/plugins/foo', manifest: { name: NAME, version: '1.2.3' } }];
  const missing = fakeFetch({});
  assert.deepEqual(await preflight({ mode: 'bootstrap', name: NAME }, { fetch: missing.fetch, list }), { defer: false, needs_write: true, version: '1.2.3', registry: 'missing' });
  assert.deepEqual(missing.calls, [VERSION_URL]);
  await assert.rejects(preflight({ mode: 'bootstrap', name: '@coda-console/nope' }, { fetch: missing.fetch, list }), /不在本仓公开包清单/);
  await assert.rejects(preflight({ mode: 'bootstrap', name: NAME, version: '9.9.9' }, { fetch: missing.fetch, list }), /只能是 .* 1\.2\.3/);
  await assert.rejects(preflight({ mode: 'publish', name: NAME }, { fetch: missing.fetch, list }), /mode 只能是/);

  // verify 不写 npm：同样只认本仓公开包与本仓版本，但 needs_write 为 false，流程不登录 npm。
  assert.deepEqual(await preflight({ mode: 'verify', name: NAME }, { fetch: missing.fetch, list }), { defer: false, needs_write: false, version: '1.2.3', registry: 'missing' });
  assert.deepEqual(await preflight({ mode: 'verify', name: NAME, version: '1.2.3' }, { fetch: fakeFetch({ [VERSION_URL]: [json({ version: '1.2.3' })] }).fetch, list }),
    { defer: false, needs_write: false, version: '1.2.3', registry: 'published' });
  await assert.rejects(preflight({ mode: 'verify', name: '@coda-console/nope' }, { fetch: missing.fetch, list }), /不在本仓公开包清单/);
  await assert.rejects(preflight({ mode: 'verify', name: NAME, version: '9.9.9' }, { fetch: missing.fetch, list }), /verify 的 version 只能是 .* 1\.2\.3/);
  await assert.rejects(preflight({ mode: 'verify', name: NAME, message: 'm' }, { fetch: missing.fetch, list }), /verify 不接受 message/);

  const live = fakeFetch({ [VERSION_URL]: [json({ version: '1.2.3' })] });
  assert.deepEqual(await preflight({ mode: 'deprecate', name: NAME, version: '1.2.3', message: '请升级' }, { fetch: live.fetch, list }),
    { defer: false, needs_write: true, version: '1.2.3', registry: 'published' });
  const done = fakeFetch({ [VERSION_URL]: [json({ version: '1.2.3', deprecated: '请升级' })] });
  assert.deepEqual(await preflight({ mode: 'deprecate', name: NAME, version: '1.2.3', message: ' 请升级 ' }, { fetch: done.fetch, list }),
    { defer: false, needs_write: true, version: '1.2.3', registry: 'published' }, '带首尾空白的说明按原文比对，不裁剪');
  const padded = fakeFetch({ [VERSION_URL]: [json({ version: '1.2.3', deprecated: ' 请升级 ' })] });
  assert.deepEqual(await preflight({ mode: 'deprecate', name: NAME, version: '1.2.3', message: ' 请升级 ' }, { fetch: padded.fetch, list }),
    { defer: false, needs_write: false, version: '1.2.3', registry: 'deprecated' });
  await assert.rejects(preflight({ mode: 'deprecate', name: NAME, version: '1.2.3', message: '请升级' }, { fetch: missing.fetch, list }), /不存在/);
  for (const [name, version, message, error] of [['foo', '1.2.3', 'm', /package/], [NAME, '^1.2.3', 'm', /semver/], [NAME, '1.2.3+b', 'm', /semver/], [NAME, '1.2.3', '  ', /message/]])
    await assert.rejects(preflight({ mode: 'deprecate', name, version, message }, { fetch: live.fetch, list }), error);
});

test('preflight deprecate：清单外的包只有 registry repository 指向本仓才放行，否则登录前就拒绝', async () => {
  const list = () => [{ dir: '/plugins/foo', manifest: { name: NAME, version: '1.2.3' } }];
  const check = (name, repository) => {
    const url = `https://registry.npmjs.org/${name.replace('/', '%2F')}/0.4.0`;
    return preflight({ mode: 'deprecate', name, version: '0.4.0', message: '已退役' },
      { fetch: fakeFetch({ [url]: [json({ version: '0.4.0', ...(repository !== undefined && { repository }) })] }).fetch, list });
  };
  const published = { defer: false, needs_write: true, version: '0.4.0', registry: 'published' };
  assert.deepEqual(await check(NAME, undefined), published, '清单内的包不看 repository');
  assert.deepEqual(await check('@coda-console/relay', OWN), published, '源码已删的退役包凭 registry repository 放行');
  assert.deepEqual(await check('@coda-console/relay', 'https://github.com/coda-console/coda-plugins'), published);
  for (const [name, repository] of [['@coda-console/coda', { type: 'git', url: 'git+https://github.com/coda-console/coda.git' }],
    ['@coda-console/remote-desktop', 'github:coda-console/remote-desktop'], ['@coda-console/relay', undefined]])
    await assert.rejects(check(name, repository), /不在本仓公开包清单里，registry 上该版本的 repository 也不指向 github\.com\/coda-console\/coda-plugins/);
});

async function until(check, what) {
  for (let i = 0; i < 400; i++) { const value = check(); if (value) return value; await delay(25); }
  throw new Error(`等不到 ${what}`);
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// 假 npm 是一个可执行的 sh 包装（PTY 里经 script 启动），假 publish-npm.mjs 直接用 node 跑。
function cliHarness(scenario) {
  const artifacts = temp(), dir = join(artifacts, 'npm-admin'), tmpRoot = temp(), bin = temp(), log = join(bin, 'calls.log');
  writeFileSync(log, '');
  const npm = join(bin, 'npm');
  writeFileSync(npm, `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' npm "$@"\n`);
  chmodSync(npm, 0o755);
  const options = {
    dir, tmpRoot, npm, publish: [process.execPath, FAKE, 'publish'], watchMs: 25, killGrace: 1000,
    env: { ...process.env, FAKE_LOG: log, FAKE_SCENARIO: scenario },
  };
  const calls = () => readFileSync(log, 'utf8').trim().split('\n');
  const leaked = () => readdirSync(artifacts, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && readFileSync(join(entry.parentPath, entry.name), 'utf8').includes('npm_FAKETOKEN')).map(entry => entry.name);
  // PTY 挂断后子进程由 SIGHUP 结束，给它一点时间被回收。
  const dead = () => until(() => !alive(Number(readFileSync(`${log}.pid`, 'utf8'))), '子进程退出');
  return { artifacts, dir, tmpRoot, log, options, calls, leaked, dead };
}

test('假写操作守 npm otplease 的 TTY 契约：没有 PTY 就以 EOTP 失败、不给授权链接', () => {
  const log = join(temp(), 'calls.log');
  const result = spawnSync(process.execPath, [FAKE, 'publish', '--bootstrap'], { encoding: 'utf8', env: { ...process.env, FAKE_LOG: log } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /EOTP/);
  assert.doesNotMatch(result.stdout, /Authenticate your account at/);
  assert.match(readFileSync(log, 'utf8'), /tty=false/);
});

test('run-cli 在同一隔离 npmrc 下登录、写操作，记下两条授权链接，最后 logout 并删掉临时目录', async () => {
  const h = cliHarness('ok');
  const running = runCli({ mode: 'bootstrap', name: NAME }, h.options);
  const login = await until(() => readState(h.dir, FILES.auth), 'auth-url.json');
  assert.deepEqual(login, { seq: 1, url: 'https://www.npmjs.com/login?next=/login/cli/login-1', phase: 'login' });
  assert.equal(readState(h.dir, FILES.settled), null, '登录授权还在等浏览器');
  writeFileSync(`${h.log}.release`, '');
  const result = await running;
  assert.deepEqual(result, { ok: true, exitCode: 0, error: null, phase: 'bootstrap' });
  assert.deepEqual(readState(h.dir, FILES.done), result);
  assert.deepEqual(readState(h.dir, FILES.auth), { seq: 2, url: 'https://www.npmjs.com/auth/cli/write-1', phase: 'write' });
  assert.deepEqual(readState(h.dir, FILES.settled), { seq: 2, phase: 'bootstrap' });
  const [loginCall, publishCall, logoutCall] = h.calls();
  const npmrc = /--userconfig=(\S+)/.exec(loginCall)[1];
  assert.equal(loginCall, `login --auth-type=web --browser=false ${REG.join(' ')} --userconfig=${npmrc}`);
  assert.equal(publishCall, `publish ${JSON.stringify(['--bootstrap', `--package=${NAME}`])} userconfig=${npmrc} browser=false tty=true`, '写操作在真 PTY 里跑');
  assert.equal(logoutCall, `logout ${npmrc}`);
  assert.ok(!npmrc.startsWith(h.artifacts));
  assert.deepEqual(readdirSync(h.tmpRoot), [], '临时 npmrc 目录已删除');
  assert.deepEqual(readState(h.dir, FILES.cleanup), { loggedIn: true, logoutAttempted: true, logoutOk: true, logoutError: null });
  assert.deepEqual(finish(h.dir), result);
  assert.deepEqual(h.leaked(), []);
});

test('写入成功但 npm logout 失败：本地 npmrc 照样删除，finish 明确报写入已完成、凭据撤销待处理', async () => {
  const h = cliHarness('logout-fail');
  const running = runCli({ mode: 'bootstrap', name: NAME }, h.options);
  await until(() => readState(h.dir, FILES.auth), 'auth-url.json');
  writeFileSync(`${h.log}.release`, '');
  const result = await running;
  assert.equal(result.ok, true, '写操作本身成功');
  assert.match(h.calls().at(-1), /^logout /);
  assert.deepEqual(readdirSync(h.tmpRoot), [], '注销失败也删掉临时 npmrc 目录');
  const cleanup = readState(h.dir, FILES.cleanup);
  assert.deepEqual({ ...cleanup, logoutError: typeof cleanup.logoutError }, { loggedIn: true, logoutAttempted: true, logoutOk: false, logoutError: 'string' });
  assert.match(cleanup.logoutError, /npm logout 失败：退出码 1/);
  assert.throws(() => finish(h.dir), error => {
    assert.match(error.message, /写入已完成，但临时 npm 会话撤销未确认（请勿重复执行写操作，请前往 npmjs\.com 撤销本次 CLI 会话）/);
    assert.match(error.message, /npm logout 失败：退出码 1/);
    return true;
  });
  assert.deepEqual(h.leaked(), []);
});

test('finish：没有 cleanup.json 时同样不报写入成功；没登录上的失败照常报 CLI 的错误', () => {
  const dir = join(temp(), 'npm-admin');
  writeState(dir, FILES.done, { ok: true, exitCode: 0, error: null, phase: 'deprecate' });
  assert.throws(() => finish(dir), /写入已完成，但临时 npm 会话撤销未确认.*没有写出 cleanup\.json/);
  writeState(dir, FILES.done, { ok: false, exitCode: 1, error: 'npm login 失败：退出码 1', phase: 'login' });
  writeState(dir, FILES.cleanup, { loggedIn: false, logoutAttempted: true, logoutOk: false, logoutError: 'x' });
  assert.throws(() => finish(dir), /npm 操作没有完成（login）：npm login 失败/);
});

test('登录完成后 Safari 停在未知页、写操作超过 unknown 宽限：浏览器分支不写 browser-abort.json，等到 cli-done.json 正常结束', async () => {
  const h = cliHarness('slow-write');
  const running = runCli({ mode: 'deprecate', name: NAME, version: '1.2.3', message: '--use 1.0 instead' }, h.options);
  await until(() => readState(h.dir, FILES.auth), 'auth-url.json');
  const observed = [];
  const browser = {
    open: async () => {}, observe: async id => { observed.push(id); return { state: 'unknown', reason: '登录完成页' }; },
    press: async () => assert.fail('不点击'), continuePasskey: async () => assert.fail('不点击'),
  };
  let time = 0, login = false, write = false, settledAt;
  const result = await pollStep({ dir: h.dir, browser, now: () => time, sleep: async ms => {
    time += ms;
    // 未知页在 10 秒宽限内时登录完成；之后写操作再跑 120 秒（远超 30 秒宽限）才结束。
    if (time > 6_000 && !login) {
      login = true;
      writeFileSync(`${h.log}.release`, '');
      await until(() => readState(h.dir, FILES.settled), 'auth-settled.json');
      settledAt = observed.length;
    }
    if (time > 126_000 && !write) { write = true; writeFileSync(`${h.log}.write`, ''); }
    await delay(2);
  } });
  assert.deepEqual(result, { action: 'done', reason: 'npm CLI 已结束' });
  assert.equal(readState(h.dir, FILES.abort), null);
  assert.ok(observed.length > 0 && observed.every(id => id === 'login-1'), '只按本次授权标识观测');
  assert.equal(observed.length, settledAt, '授权完成后不再观测旧页面');
  assert.deepEqual(readState(h.dir, FILES.settled), { seq: 1, phase: 'deprecate' });
  assert.deepEqual(await running, { ok: true, exitCode: 0, error: null, phase: 'deprecate' });
  const publishCall = h.calls().find(line => line.startsWith('publish '));
  assert.ok(publishCall.startsWith(`publish ${JSON.stringify(['--deprecate', `--package=${NAME}`, '--version=1.2.3', '--message=--use 1.0 instead'])} `),
    '连字符开头的说明作为一个 --message=<原文> 参数传给 publish-npm.mjs');
});

test('注销较慢时 cli-done.json 先写出：浏览器分支照常结束，滞后的 browser-abort.json 也不改成失败', async () => {
  const h = cliHarness('slow');
  const running = runCli({ mode: 'deprecate', name: NAME, version: '1.2.3', message: 'm' }, h.options);
  await until(() => readState(h.dir, FILES.auth), 'auth-url.json');
  writeFileSync(`${h.log}.release`, '');
  const done = await until(() => readState(h.dir, FILES.done), 'cli-done.json');
  assert.deepEqual(done, { ok: true, exitCode: 0, error: null, phase: 'deprecate' });
  assert.equal(readdirSync(h.tmpRoot).length, 1, 'logout 还没结束，临时目录还在');

  // 浏览器分支已点过安全密钥、页面停在无法识别：远超 30 秒宽限也是 done，不是 abort。
  writeState(h.dir, FILES.state, { startedAt: 0, steps: 1, seq: 2, credentials: false, acted: true, asks: {} });
  let time = 0;
  const browser = { observe: async () => ({ state: 'unknown', reason: '结果页' }), open: async () => assert.fail('不重开链接') };
  assert.deepEqual(await pollStep({ dir: h.dir, browser, now: () => time, sleep: async ms => { time += 60_000 + ms; } }), { action: 'done', reason: 'npm CLI 已结束' });
  assert.equal(readState(h.dir, FILES.abort), null);

  writeAbort(h.dir, '滞后的宽限到期');
  writeFileSync(`${h.log}.logout`, '');
  assert.deepEqual(await running, done);
  assert.deepEqual(finish(h.dir), done);
  assert.match(h.calls().at(-1), /^logout /);
  assert.deepEqual(readdirSync(h.tmpRoot), [], 'logout 之后临时目录已删除');
});

test('run-cli：npm notice 等普通日志里夹带的 Login at: 链接不触发授权链接采集或中止', async () => {
  const h = cliHarness('notice');
  const running = runCli({ mode: 'bootstrap', name: NAME }, h.options);
  await until(() => existsSync(`${h.log}.pid`), '假 npm login 启动');
  await delay(300);
  assert.equal(readState(h.dir, FILES.auth), null, '整行不是授权提示行，不采集');
  assert.equal(readState(h.dir, FILES.abort), null);
  writeAbort(h.dir, '测试结束');
  assert.match((await running).error, /浏览器侧中止：测试结束/, '没有因不可信链接而提前中止，直到测试自己中止');
});

test('bootstrap 占位发布一结束就结算该授权 seq：之后很慢的 trust 请求不让浏览器分支观测旧页面或写 browser-abort.json', async () => {
  const h = cliHarness('slow-trust');
  const running = runCli({ mode: 'bootstrap', name: NAME }, h.options);
  await until(() => readState(h.dir, FILES.auth), 'auth-url.json');
  writeFileSync(`${h.log}.release`, '');
  await until(() => readState(h.dir, FILES.auth)?.seq === 2, '占位发布的授权链接');
  assert.equal(readState(h.dir, FILES.settled)?.seq, 1, '占位授权还没结束');
  writeFileSync(`${h.log}.placeholder`, '');
  assert.deepEqual(await until(() => readState(h.dir, FILES.settled)?.seq === 2 && readState(h.dir, FILES.settled), '占位授权结算'), { seq: 2, phase: 'bootstrap' });
  assert.equal(readState(h.dir, FILES.done), null, 'trust 还在跑');

  // 浏览器分支已开过 seq 2、点过按钮：trust 慢到远超 30 秒宽限，页面停在无法识别，也不观测、不放弃。
  writeState(h.dir, FILES.state, { startedAt: 0, steps: 1, seq: 2, authId: 'write-1', credentials: false, acted: true, asks: {} });
  let time = 0, released = false;
  const browser = { observe: async () => assert.fail('占位授权已结算，不再观测旧页面'), open: async () => assert.fail('不重开链接') };
  const result = await pollStep({ dir: h.dir, browser, now: () => time, sleep: async ms => {
    time += 60_000 + ms;
    if (!released) { released = true; writeFileSync(`${h.log}.write`, ''); await until(() => readState(h.dir, FILES.done), 'cli-done.json'); }
  } });
  assert.deepEqual(result, { action: 'done', reason: 'npm CLI 已结束' });
  assert.equal(readState(h.dir, FILES.abort), null);
  assert.deepEqual(await running, { ok: true, exitCode: 0, error: null, phase: 'bootstrap' });
});

for (const hasLatest of [false, true]) test(`bootstrap 续跑把 trust list 的二次验证实时交给 Safari（${hasLatest ? '已有 latest' : '只有占位版'}）`, async () => {
  const h = cliHarness('bootstrap-resume');
  const name = '@coda-console/space-butler';
  const controller = new AbortController();
  const running = runCli({ mode: 'bootstrap', name }, {
    ...h.options,
    publish: [process.execPath, PUBLISH],
    signal: controller.signal,
    env: { ...h.options.env, FAKE_HAS_LATEST: hasLatest ? '1' : '0', PATH: `${dirname(h.options.npm)}:${process.env.PATH}` },
  });
  try {
    await until(() => readState(h.dir, FILES.auth), 'npm 登录授权');
    writeFileSync(`${h.log}.release`, '');
    const auth = await until(() => {
      const done = readState(h.dir, FILES.done);
      assert.equal(done, null, done?.error);
      const current = readState(h.dir, FILES.auth);
      return current?.seq === 2 && current;
    }, 'trust list 授权');
    assert.equal(auth.url, 'https://www.npmjs.com/auth/cli/trust-list-1');
    assert.equal(readState(h.dir, FILES.settled)?.seq, 1);
    assert.equal(readState(h.dir, FILES.done), null, '输出授权链接时 npm 仍在等验证');
    const opened = [];
    const browser = {
      open: async url => { opened.push(url); writeFileSync(`${h.log}.write`, ''); },
      observe: async () => ({ state: 'unknown' }),
    };
    const result = await pollStep({ dir: h.dir, browser, limits: { ...POLL_LIMITS, settle: 25 } });
    assert.equal(result.action, 'done');
    assert.deepEqual(opened, [auth.url]);
    assert.deepEqual(await running, { ok: true, exitCode: 0, error: null, phase: 'bootstrap' });
    assert.equal(readState(h.dir, FILES.settled)?.seq, 2);
    assert.deepEqual(h.calls().filter(line => line.startsWith('view ')),
      hasLatest ? [`view ${name}`] : [`view ${name}`, `view ${name}@0.0.0`]);
    assert.ok(h.calls().includes('trust list tty=true'));
    assert.ok(!h.calls().some(line => line.startsWith('unexpected write')));
  } finally {
    controller.abort();
    await running;
  }
});

test('run-cli 拒绝不是 www.npmjs.com 的授权链接', async () => {
  const h = cliHarness('evil');
  const result = await runCli({ mode: 'deprecate', name: NAME, version: '1.2.3', message: 'm' }, h.options);
  assert.equal(result.ok, false);
  assert.match(result.error, /授权链接不可信：地址主机必须是 www\.npmjs\.com/);
  assert.equal(readState(h.dir, FILES.auth), null);
  await h.dead();
  assert.match(h.calls().at(-1), /^logout /);
  assert.deepEqual(readdirSync(h.tmpRoot), []);

  const noid = cliHarness('noid');
  const plain = await runCli({ mode: 'deprecate', name: NAME, version: '1.2.3', message: 'm' }, noid.options);
  assert.match(plain.error, /授权链接里没有 \/login\/cli\/<id> 或 \/auth\/cli\/<id>/);
  assert.equal(readState(noid.dir, FILES.auth), null);
  await noid.dead();
});

test('run-cli 见到 browser-abort.json 立即结束子进程、logout 并清理，不泄漏 token', async () => {
  const h = cliHarness('hang');
  const running = runCli({ mode: 'bootstrap', name: NAME }, h.options);
  await until(() => readState(h.dir, FILES.auth), 'auth-url.json');
  writeAbort(h.dir, '用户拒绝人机验证');
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'login');
  assert.match(result.error, /浏览器侧中止：用户拒绝人机验证/);
  assert.deepEqual(readState(h.dir, FILES.done), result);
  await h.dead();
  assert.deepEqual(h.calls().map(line => line.split(' ')[0]), ['login', 'logout'], 'npm login 已写 token、还没走到 whoami 也照常注销');
  assert.deepEqual(readState(h.dir, FILES.cleanup), { loggedIn: true, logoutAttempted: true, logoutOk: true, logoutError: null }, '有 _authToken 即算已登录');
  assert.deepEqual(readdirSync(h.tmpRoot), []);
  assert.deepEqual(h.leaked(), []);
});

test('run-cli 登录前中止且 npmrc 仍为空：不跑 npm logout、不报 ENEEDAUTH，照常删掉临时目录；finish 只报中止原因', async t => {
  const stderr = [];
  t.mock.method(process.stderr, 'write', chunk => { stderr.push(String(chunk)); return true; });
  t.mock.method(console, 'error', (...args) => { stderr.push(args.join(' ')); });
  const h = cliHarness('pending');
  const running = runCli({ mode: 'bootstrap', name: NAME }, h.options);
  await until(() => readState(h.dir, FILES.auth), 'auth-url.json');
  writeAbort(h.dir, '人机验证没有完成（declined）');
  const result = await running;
  t.mock.restoreAll();
  assert.equal(result.phase, 'login');
  await h.dead();
  assert.deepEqual(h.calls().map(line => line.split(' ')[0]), ['login'], '没有调用 npm logout');
  assert.deepEqual(readdirSync(h.tmpRoot), [], '临时 npmrc 目录已删除');
  const cleanup = readState(h.dir, FILES.cleanup);
  assert.deepEqual(cleanup, { loggedIn: false, logoutAttempted: false, logoutOk: true, logoutError: '' });
  assert.doesNotMatch(stderr.join(''), /ENEEDAUTH|npm logout/);
  assert.throws(() => finish(h.dir), error => {
    assert.equal(error.message, '浏览器侧中止：人机验证没有完成（declined）');
    return true;
  });
});

test('run-cli 登录中止时 npmrc 非空但只有注释、没有 _authToken：不算已登录、不跑 npm logout', async () => {
  const h = cliHarness('comment');
  const running = runCli({ mode: 'bootstrap', name: NAME }, h.options);
  await until(() => readState(h.dir, FILES.auth), 'auth-url.json');
  writeAbort(h.dir, '用户取消');
  assert.equal((await running).phase, 'login');
  await h.dead();
  assert.deepEqual(h.calls().map(line => line.split(' ')[0]), ['login'], '没有调用 npm logout');
  assert.deepEqual(readState(h.dir, FILES.cleanup), { loggedIn: false, logoutAttempted: false, logoutOk: true, logoutError: '' });
  assert.deepEqual(readdirSync(h.tmpRoot), []);
});

test('run-cli 已登录后中止：照常 npm logout 并删除临时目录', async () => {
  const h = cliHarness('slow-write');
  const running = runCli({ mode: 'deprecate', name: NAME, version: '1.2.3', message: 'm' }, h.options);
  await until(() => readState(h.dir, FILES.auth), 'auth-url.json');
  writeFileSync(`${h.log}.release`, '');
  // 等写操作真正启动（已过 whoami）再中止，phase 才确定是 deprecate。
  await until(() => existsSync(`${h.log}.publishing`), '写操作启动');
  writeAbort(h.dir, '用户取消');
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'deprecate');
  assert.equal(h.calls().at(-1).split(' ')[0], 'logout');
  assert.deepEqual(readState(h.dir, FILES.cleanup), { loggedIn: true, logoutAttempted: true, logoutOk: true, logoutError: null });
  assert.deepEqual(readdirSync(h.tmpRoot), []);
});

test('run-cli 收到中止信号（SIGTERM）同样结束子进程并清理', async () => {
  const h = cliHarness('hang');
  const controller = new AbortController();
  const running = runCli({ mode: 'bootstrap', name: NAME }, { ...h.options, signal: controller.signal });
  await until(() => readState(h.dir, FILES.auth), 'auth-url.json');
  controller.abort(new Error('收到 SIGTERM，已停止'));
  assert.match((await running).error, /SIGTERM/);
  await h.dead();
  assert.deepEqual(readdirSync(h.tmpRoot), []);
});

// 假观测器：按顺序给出页面状态，用完后一直给最后一个；假时钟让 sleep 立即返回。
function pollHarness(pages, { onSleep, limits } = {}) {
  const dir = join(temp(), 'npm-admin'), calls = [];
  let time = 0;
  const browser = {
    open: async url => { calls.push(['open', url]); },
    observe: async id => {
      calls.push(['observe', id]);
      const page = pages.length > 1 ? pages.shift() : pages[0];
      if (page instanceof Error) throw page;
      return { state: page, reason: `页面 ${page}` };
    },
    press: async (button, id) => { calls.push(['press', button, id]); },
    continuePasskey: async id => { calls.push(['continue', id]); },
    pressHumanCheckbox: async id => { calls.push(['human-checkbox', id]); },
    choosePasskey: async id => { calls.push(['choose-passkey', id]); },
  };
  const poll = () => pollStep({ dir, browser, now: () => time, sleep: async ms => { time += ms; onSleep?.(time); }, limits });
  const auth = seq => writeState(dir, FILES.auth, { seq, url: `https://www.npmjs.com/login?next=/login/cli/${seq}`, phase: 'login' });
  return { dir, calls, poll, auth, browser, time: () => time };
}

test('poll-step：Cloudflare 质询交给 verify-human', async () => {
  const h = pollHarness(['cloudflare-turnstile']);
  h.auth(1);
  assert.deepEqual(await h.poll(), { action: 'verify_human', reason: '页面 cloudflare-turnstile' });
  assert.deepEqual(h.calls, [['open', 'https://www.npmjs.com/login?next=/login/cli/1'], ['observe', '1']]);
  assert.equal(readState(h.dir, FILES.state).seq, 1);
});

test('poll-step：唯一的人机验证复选框自己点一次；点完仍在才交给 verify-human，点完进入登录页就不再点', async () => {
  const stuck = pollHarness(['human-checkbox', 'human-checkbox']);
  stuck.auth(1);
  assert.deepEqual(await stuck.poll(), { action: 'verify_human', reason: '页面 human-checkbox' });
  assert.deepEqual(stuck.calls.filter(([verb]) => verb === 'human-checkbox'), [['human-checkbox', '1']]);
  assert.equal(readState(stuck.dir, FILES.abort), null);

  const passed = pollHarness(['human-checkbox', 'npm-login']);
  passed.auth(1);
  assert.equal((await passed.poll()).action, 'need_credentials');
  assert.deepEqual(passed.calls.filter(([verb]) => verb === 'human-checkbox'), [['human-checkbox', '1']]);
  assert.equal(readState(passed.dir, FILES.abort), null);

  const missed = pollHarness(['human-checkbox', 'human-checkbox']);
  missed.browser.pressHumanCheckbox = async id => { missed.calls.push(['human-skipped', id]); return { ok: true, skipped: true, reason: '人机验证复选框有 2 个，需要恰好 1 个' }; };
  missed.auth(1);
  assert.deepEqual(await missed.poll(), { action: 'verify_human', reason: '页面 human-checkbox' });
  assert.deepEqual(missed.calls.filter(([verb]) => verb === 'human-skipped'), [['human-skipped', '1']]);
  assert.equal(readState(missed.dir, FILES.abort), null);

  const moved = pollHarness(['human-checkbox', 'npm-login']);
  moved.browser.pressHumanCheckbox = async id => { moved.calls.push(['human-skipped', id]); return { ok: true, skipped: true, reason: '人机验证复选框未启用' }; };
  moved.auth(1);
  assert.equal((await moved.poll()).action, 'need_credentials');
  assert.equal(readState(moved.dir, FILES.abort), null);

  const dir = join(temp(), 'npm-admin'), log = [];
  const snapshot = {
    axTrusted: true, frontBundle: 'com.apple.Safari', url: 'https://www.npmjs.com/login?next=%2Flogin%2Fcli%2F1',
    windowTitle: null, webTitle: null, helperPids: [], sheet: null,
    web: { embeddedAreas: [], checkboxes: [{ title: null, description: 'Verify you are human', enabled: true }], textFields: [], buttons: [] },
  };
  const runner = async (command, args) => {
    log.push([command, ...args]);
    if (args[0] === 'press-human-checkbox') return { status: 0, stdout: JSON.stringify({ ok: true, pressed: 'human-checkbox' }), stderr: '' };
    return { status: 0, stdout: command === 'open' ? '' : JSON.stringify(snapshot), stderr: '' };
  };
  writeState(dir, FILES.auth, { seq: 1, url: 'https://www.npmjs.com/login?next=/login/cli/1', phase: 'login' });
  let time = 0;
  const result = await pollStep({ dir, browser: safariBrowser(runner), now: () => time, sleep: async ms => { time += ms; } });
  assert.equal(result.action, 'verify_human');
  assert.deepEqual(log.filter(([, sub]) => sub === 'press-human-checkbox'), [['safari-ax', 'press-human-checkbox', '1']]);
});

test('poll-step：多凭据通行密钥自己点第一条，点完出现密码框才向用户要系统密码', async () => {
  const h = pollHarness(['npm-security-key', 'passkey-choice', 'passkey-password-ready']);
  h.auth(1);
  assert.deepEqual(await h.poll(), { action: 'system_auth', reason: '页面 passkey-password-ready', auth_seq: 1, auth_id: '1' });
  assert.deepEqual(h.calls.filter(([action]) => action !== 'observe'), [
    ['open', 'https://www.npmjs.com/login?next=/login/cli/1'],
    ['press', 'Use security key', '1'],
    ['choose-passkey', '1'],
  ]);
  assert.equal(h.calls.some(([action]) => action === 'choose_passkey'), false);
});

for (const outcome of ['选中行', '写入失败', '没有可用动作']) test(`poll-step：AXCell 不支持 AXPress，${outcome}，交回后继续观测原授权`, async () => {
  const h = cliHarness('ok');
  const running = runCli({ mode: 'deprecate', name: NAME, version: '1.2.3', message: 'm' }, h.options);
  const sheet = { sheets: 1, attachedToWindow: true, texts: ['登录“npmjs.com”'], buttons: ['取消', '继续'],
    choiceControls: 2, trustedChoiceControls: 2, clickableChoice: false, selectableRow: outcome !== '没有可用动作', secureFields: [] };
  const snapshot = { axTrusted: true, frontBundle: 'com.apple.Safari', helperPids: [1], sheet,
    url: 'https://www.npmjs.com/escalate/webauthn?next=/login/cli/login-1' };
  const password = () => {
    snapshot.sheet = { ...sheet, choiceControls: 0, secureFields: [{ enabled: true, helperOwned: true,
      bundleId: 'com.apple.AuthenticationServices.Helper', linkedToSafariWindow: true }] };
  };
  const calls = [];
  const browser = safariBrowser(async (command, args) => {
    calls.push(command === 'open' ? command : args[0]);
    if (args[0] === 'press-passkey-choice') {
      if (outcome === '写入失败') return { status: 1, stdout: JSON.stringify({ reason: '无法设置 AXSelected' }) };
      password();
      return { status: 0, stdout: JSON.stringify({ ok: true, pressed: '继续' }) };
    }
    return { status: 0, stdout: JSON.stringify(snapshot) };
  });
  let time = 0;
  const poll = () => pollStep({ dir: h.dir, browser, now: () => time, sleep: async ms => { time += ms; } });
  try {
    await until(() => readState(h.dir, FILES.auth), 'auth-url.json');
    if (outcome !== '选中行') {
      assert.equal((await poll()).action, 'operate_desktop');
      assert.equal(readState(h.dir, FILES.abort), null);
      assert.equal(readState(h.dir, FILES.done), null);
      password();
    }
    const result = await poll();
    assert.equal(result.action, 'system_auth');
    assert.equal(result.auth_id, 'login-1');
    assert.equal(calls.filter(c => c === 'open').length, 1);
    assert.equal(calls.filter(c => c === 'press-passkey-choice').length, outcome === '没有可用动作' ? 0 : 1);
  } finally { writeFileSync(`${h.log}.release`, ''); }
  assert.equal((await running).ok, true);
});

for (const [outcome, expectedActions] of [
  ['多凭据选中首行', ['press-passkey-choice']],
  ['无法识别多凭据', []],
  ['弹窗 secure=1', []],
  ['网页 secure=1', []],
  ['点击成功但面板未变', ['press-passkey-choice']],
  ['点击网页时出现弹窗', ['press-web-button']],
]) {
  test(`poll-step：/escalate/webauthn ${outcome}`, async () => {
    const h = pollHarness([]);
    h.auth(1);
    const secure = { enabled: true, helperOwned: true, bundleId: 'com.apple.AuthenticationServices.Helper', linkedToSafariWindow: true };
    const sheet = { sheets: 1, attachedToWindow: true, texts: ['登录“npmjs.com”'], buttons: ['取消', '继续'],
      choiceControls: 4, trustedChoiceControls: outcome === '无法识别多凭据' ? 2 : 4, selectableRow: true,
      secureFields: outcome === '弹窗 secure=1' ? [secure] : [] };
    const snapshot = { axTrusted: true, frontBundle: 'com.apple.Safari', helperPids: [1],
      url: 'https://www.npmjs.com/escalate/webauthn?next=/login/cli/1',
      web: { buttons: [{ title: 'Use security key' }], textFields: outcome === '网页 secure=1' ? [{ subrole: 'AXSecureTextField' }] : [] },
      sheet: outcome === '点击网页时出现弹窗' ? null : sheet };
    const actions = [];
    Object.assign(h.browser, safariBrowser(async (command, args) => {
      if (command === 'open') return { status: 0 };
      if (args[0] === 'snapshot') return { status: 0, stdout: JSON.stringify(snapshot) };
      actions.push(args[0]);
      if (args[0] === 'press-web-button') {
        snapshot.sheet = sheet;
        return { status: 1, stdout: JSON.stringify({ reason: '按钮已消失' }) };
      }
      if (outcome === '多凭据选中首行') snapshot.sheet = { ...sheet, choiceControls: 0, secureFields: [secure] };
      return { status: 0, stdout: JSON.stringify({ ok: true, pressed: '继续' }) };
    }));
    const result = await h.poll();
    assert.equal(result.action, outcome === '多凭据选中首行' ? 'system_auth' : 'operate_desktop');
    if (outcome === '无法识别多凭据') {
      for (let i = 0; i < POLL_LIMITS.repeats; i++) assert.equal((await h.poll()).action, 'operate_desktop');
      const state = readState(h.dir, FILES.state);
      writeState(h.dir, FILES.state, { ...state, steps: POLL_LIMITS.steps });
      assert.equal((await h.poll()).action, 'operate_desktop');
      writeState(h.dir, FILES.state, { ...state, startedAt: -POLL_LIMITS.total });
      assert.equal((await h.poll()).action, 'operate_desktop');
    }
    assert.deepEqual(actions, expectedActions);
    assert.equal(readState(h.dir, FILES.abort), null);
  });
}

test('poll-step：选择报错时面板已变化，重新识别后继续，不交出已消失的选择框', async () => {
  const h = pollHarness(['passkey-choice', 'passkey-confirm', 'passkey-password-ready']);
  h.browser.choosePasskey = async () => { throw new Error('原选择框已关闭'); };
  h.auth(1);
  assert.equal((await h.poll()).action, 'system_auth');
  assert.deepEqual(h.calls.filter(([verb]) => verb === 'continue'), [['continue', '1']]);
});

test('poll-step：通行密钥选择点完仍在就交给本人；点的过程中 CLI 结束则完成', async () => {
  const stuck = pollHarness(['passkey-choice']);
  stuck.auth(1);
  assert.equal((await stuck.poll()).action, 'operate_desktop');
  assert.equal(stuck.calls.filter(([verb]) => verb === 'choose-passkey').length, POLL_LIMITS.repeats);

  let clicked = false;
  const completed = pollHarness(['passkey-choice'], { onSleep: () => {
    if (clicked) writeState(completed.dir, FILES.done, { ok: true });
  } });
  const original = completed.browser.choosePasskey;
  completed.browser.choosePasskey = async id => { clicked = true; return original(id); };
  completed.auth(1);
  assert.equal((await completed.poll()).action, 'done');
  assert.equal(readState(completed.dir, FILES.abort), null);
});

test('poll-step：首次登录要凭据，同一链接再回登录页放弃，新链接复用句柄', async () => {
  const h = pollHarness(['npm-login']);
  h.auth(1);
  assert.equal((await h.poll()).action, 'need_credentials');
  const again = await h.poll();
  assert.equal(again.action, 'abort');
  assert.match(readState(h.dir, FILES.abort).reason, /用户名或密码/);

  const second = pollHarness(['npm-login']);
  second.auth(1);
  assert.equal((await second.poll()).action, 'need_credentials');
  writeState(second.dir, FILES.state, { ...readState(second.dir, FILES.state), credentials: true });
  second.auth(2);
  assert.equal((await second.poll()).action, 'fill_login');
  assert.equal(second.calls.filter(([verb]) => verb === 'open').length, 2);
  assert.deepEqual(second.calls.filter(([verb]) => verb === 'observe'), [['observe', '1'], ['observe', '2']], '新链接按新的授权标识观测');
  assert.equal(readState(second.dir, FILES.abort), null);
});

test('poll-step：复用的已存凭据提交后超过登录宽限仍停在 npm-login，改要一次新凭据；新凭据提交后再超宽限才放弃', async t => {
  t.mock.method(console, 'log', () => {});
  const loginGrace = 20_000;
  const h = pollHarness(['npm-login'], { limits: { ...POLL_LIMITS, loginGrace } }), env = { CODA_ARTIFACTS: dirname(h.dir) };
  h.auth(1);
  assert.deepEqual(await h.poll(), { action: 'need_credentials', reason: '页面 npm-login', credentials: 'reuse' }, '首次先试本会话已存的凭据');
  await main(['reuse-secrets'], env);
  await submitLogin(h.dir, h.browser);
  assert.equal(readState(h.dir, FILES.state).reusedSubmitted, true);
  let since = h.time();
  assert.deepEqual(await h.poll(), { action: 'need_credentials', reason: '页面 npm-login', credentials: 'request' }, '已存的凭据被拒：要一次新凭据');
  assert.ok(h.time() - since >= loginGrace, '登录宽限内不弹 secret-request');
  assert.equal(readState(h.dir, FILES.abort), null);
  await main(['unpack-secrets'], { ...env, SECRETS: JSON.stringify(SAVED_HANDLES) });
  await submitLogin(h.dir, h.browser);
  since = h.time();
  assert.equal((await h.poll()).action, 'abort', '新凭据也被拒才放弃');
  assert.ok(h.time() - since >= loginGrace, '新凭据提交后同样等满登录宽限');
  assert.match(readState(h.dir, FILES.abort).reason, /用户名或密码可能不对/);
  assert.deepEqual(h.calls.filter(([verb]) => verb === 'press'), [['press', 'Sign In', '1'], ['press', 'Sign In', '1']]);
});

test('poll-step：复用凭据提交后登录宽限内暂时仍见 npm-login，随后跳到安全密钥页：不弹 secret-request', async t => {
  t.mock.method(console, 'log', () => {});
  const h = pollHarness(['npm-login', 'npm-login', 'npm-login', 'npm-login', 'npm-security-key', 'passkey-confirm', 'passkey-password-ready']);
  const env = { CODA_ARTIFACTS: dirname(h.dir) };
  h.auth(1);
  assert.equal((await h.poll()).credentials, 'reuse');
  await main(['reuse-secrets'], env);
  await submitLogin(h.dir, h.browser);
  assert.deepEqual(await h.poll(), { action: 'system_auth', reason: '页面 passkey-password-ready', auth_seq: 1, auth_id: '1' });
  assert.equal(readState(h.dir, FILES.state).asks.login, 1, '没有再要凭据');
  assert.deepEqual(h.calls.filter(([verb]) => verb !== 'observe').slice(1), [['press', 'Sign In', '1'], ['press', 'Use security key', '1'], ['continue', '1']]);
  assert.equal(readState(h.dir, FILES.abort), null);
});

test('poll-step：自己点安全密钥与 Passkey 继续，密码框就绪时交给系统代填', async () => {
  const h = pollHarness(['npm-security-key', 'passkey-confirm', 'passkey-password-ready']);
  h.auth(1);
  assert.deepEqual(await h.poll(), { action: 'system_auth', reason: '页面 passkey-password-ready', auth_seq: 1, auth_id: '1' }, '带出这次授权的 seq 与标识，供重试前核验');
  assert.deepEqual(h.calls.filter(([verb]) => verb !== 'observe').slice(1), [['press', 'Use security key', '1'], ['continue', '1']]);
});

// 未知页的宽限恰好在某次观测时到期，而这次观测期间 CLI 那边刚好推进了：旧快照不能导致放弃。
test('poll-step：观测期间授权刚完成、CLI 刚结束或来了新链接，丢弃旧快照，不误写 browser-abort.json', async () => {
  for (const during of ['settled', 'done', 'next']) {
    const dir = join(temp(), 'npm-admin');
    let time = 0, moved = false;
    writeState(dir, FILES.auth, { seq: 1, url: 'https://www.npmjs.com/login?next=/login/cli/1', phase: 'login' });
    const browser = {
      open: async () => {},
      observe: async id => {
        if (moved) return { state: 'cloudflare-turnstile', reason: `新链接 ${id}` };
        if (time >= 13_000) {
          moved = true;
          if (during === 'settled') writeState(dir, FILES.settled, { seq: 1, phase: 'login' });
          if (during === 'done') writeState(dir, FILES.done, { ok: true, exitCode: 0, error: null, phase: 'deprecate' });
          if (during === 'next') writeState(dir, FILES.auth, { seq: 2, url: 'https://www.npmjs.com/auth/cli/2', phase: 'write' });
        }
        return { state: 'unknown', reason: '旧页面' };
      },
    };
    const sleep = async ms => {
      time += ms;
      if (during === 'settled' && time > 60_000) writeState(dir, FILES.done, { ok: true, exitCode: 0, error: null, phase: 'deprecate' });
    };
    const result = await pollStep({ dir, browser, now: () => time, sleep });
    assert.equal(readState(dir, FILES.abort), null, during);
    assert.deepEqual(result, during === 'next' ? { action: 'verify_human', reason: '新链接 2' } : { action: 'done', reason: 'npm CLI 已结束' }, during);
  }
});

test('poll-step：已打开的授权被 auth-settled.json 标成完成后不再观测旧页面，未知页超过宽限也不放弃', async () => {
  let h;
  h = pollHarness(['npm-security-key', 'unknown'], { onSleep: time => {
    if (time > 5_000 && !readState(h.dir, FILES.settled)) writeState(h.dir, FILES.settled, { seq: 1, phase: 'login' });
    if (time > 300_000) writeState(h.dir, FILES.done, { ok: true, exitCode: 0, error: null, phase: 'deprecate' });
  } });
  h.auth(1);
  assert.deepEqual(await h.poll(), { action: 'done', reason: 'npm CLI 已结束' });
  assert.equal(readState(h.dir, FILES.abort), null);
  assert.ok(h.calls.filter(([verb]) => verb === 'observe').length <= 3);
});

// 重试系统密码前的只读核验：浏览器替身只许观测，打开与点击一律判失败。
function verifyHarness(page, { onObserve } = {}) {
  const dir = join(temp(), 'npm-admin'), observed = [];
  const browser = {
    observe: async id => { observed.push(id); onObserve?.(dir); return { state: page, reason: `页面 ${page}` }; },
    open: async () => assert.fail('不打开链接'), press: async () => assert.fail('不点击'), continuePasskey: async () => assert.fail('不点继续'),
  };
  writeState(dir, FILES.auth, { seq: 1, url: 'https://www.npmjs.com/login?next=/login/cli/1', phase: 'login' });
  return { dir, observed, verify: (seq = 1, authId = '1') => verifySystemAuth({ dir, browser, seq, authId }) };
}

test('verify-system-auth：同 seq、同授权标识且仍是 Passkey 密码框才放行，只观测一次', async () => {
  const h = verifyHarness('passkey-password-ready');
  assert.deepEqual(await h.verify(), { action: 'system_auth', reason: '页面 passkey-password-ready' });
  assert.deepEqual(h.observed, ['1']);
});

test('verify-system-auth：新 seq 到达或本 seq 已结算时不观测、不代填，回 poll-step；授权标识不符拒绝；CLI 已结束为 done', async () => {
  const next = verifyHarness('passkey-password-ready');
  writeState(next.dir, FILES.auth, { seq: 2, url: 'https://www.npmjs.com/auth/cli/2', phase: 'write' });
  assert.deepEqual(await next.verify(), { action: 'continue', reason: 'seq 1 的授权已完成，CLI 仍在执行' }, '锁定原授权，不切到新 seq 代填');
  const otherId = verifyHarness('passkey-password-ready');
  assert.deepEqual(await otherId.verify(1, 'other'), { action: 'abort', reason: '当前授权已不是 seq 1（other）' });
  const settled = verifyHarness('passkey-password-ready');
  writeState(settled.dir, FILES.settled, { seq: 1, phase: 'login' });
  assert.deepEqual(await settled.verify(), { action: 'continue', reason: 'seq 1 的授权已完成，CLI 仍在执行' });
  const done = verifyHarness('passkey-password-ready');
  writeState(done.dir, FILES.done, { ok: true, exitCode: 0, error: null, phase: 'deprecate' });
  assert.deepEqual(await done.verify(), { action: 'done', reason: 'npm CLI 已结束' });
  for (const h of [next, otherId, settled, done]) assert.deepEqual(h.observed, []);

  // 观测期间来了新链接：即使快照仍是密码框也不代填，回 poll-step。
  const moved = verifyHarness('passkey-password-ready', { onObserve: dir => writeState(dir, FILES.auth, { seq: 2, url: 'https://www.npmjs.com/auth/cli/2', phase: 'write' }) });
  assert.equal((await moved.verify()).action, 'continue');
  const finished = verifyHarness('passkey-password-ready', { onObserve: dir => writeState(dir, FILES.done, { ok: true, exitCode: 0, error: null, phase: 'deprecate' }) });
  assert.equal((await finished.verify()).action, 'done');
});

test('verify-system-auth：等待期间原授权已结算、CLI 仍在执行写操作时返回 continue，不写 browser-abort.json、不中止 CLI', async () => {
  const h = cliHarness('slow-write');
  const running = runCli({ mode: 'deprecate', name: NAME, version: '1.2.3', message: 'm' }, h.options);
  await until(() => readState(h.dir, FILES.auth), 'auth-url.json');
  writeFileSync(`${h.log}.release`, '');
  await until(() => readState(h.dir, FILES.settled), 'auth-settled.json');
  const browser = { observe: async () => assert.fail('原授权已完成，不再观测') };
  // 断言失败也要放行假写操作，否则它一直等着，测试进程退不出。
  try {
    assert.deepEqual(await verifySystemAuth({ dir: h.dir, browser, seq: 1, authId: 'login-1' }), { action: 'continue', reason: 'seq 1 的授权已完成，CLI 仍在执行' });
    assert.equal(readState(h.dir, FILES.abort), null);
  } finally { writeFileSync(`${h.log}.write`, ''); }
  assert.deepEqual(await running, { ok: true, exitCode: 0, error: null, phase: 'deprecate' }, '写操作照常完成');
});

test('verify-system-auth：密码框已关、回到安全密钥页或确认页、切走窗口时拒绝，且不点任何按钮', async () => {
  for (const page of ['npm-security-key', 'passkey-confirm', 'unknown', 'npm-login', 'cloudflare-turnstile']) {
    const h = verifyHarness(page);
    const result = await h.verify();
    assert.equal(result.action, 'abort', page);
    assert.match(result.reason, new RegExp(`已不在这次授权的 Passkey 密码框（${page}）`));
    assert.deepEqual(h.observed, ['1']);
  }
  // 真实 safariBrowser：安全密钥页与确认弹窗都只读快照，不调用 press-web-button / press-passkey-continue，也不 open。
  const pages = {
    key: { url: 'https://www.npmjs.com/login/webauthn?next=%2Flogin%2Fcli%2F1', web: { buttons: [{ title: 'Use security key', description: null }] }, sheet: null },
    confirm: { url: 'https://www.npmjs.com/login/webauthn?next=%2Flogin%2Fcli%2F1', web: { buttons: [] },
      sheet: { sheets: 1, texts: ['Sign in to “npmjs.com”?'], buttons: ['Continue'], secureFields: [], choiceControls: 0, attachedToWindow: true } },
  };
  for (const [name, page] of Object.entries(pages)) {
    const dir = join(temp(), 'npm-admin'), log = [];
    const snapshot = { axTrusted: true, frontBundle: 'com.apple.Safari', windowTitle: null, webTitle: null, helperPids: [1], ...page,
      web: { embeddedAreas: [], checkboxes: [], textFields: [], ...page.web } };
    const runner = async (command, args) => { log.push([command, ...args]); return { status: 0, stdout: JSON.stringify(snapshot), stderr: '' }; };
    writeState(dir, FILES.auth, { seq: 1, url: 'https://www.npmjs.com/login?next=/login/cli/1', phase: 'login' });
    const result = await verifySystemAuth({ dir, browser: safariBrowser(runner), seq: 1, authId: '1' });
    assert.equal(result.action, 'abort', name);
    assert.match(result.reason, name === 'key' ? /npm-security-key/ : /passkey-confirm/);
    assert.deepEqual(log, [['safari-ax', 'snapshot']], `${name}：只观测`);
  }
});

test('verify-system-auth 子命令：按 --seq= 与 --auth-id= 核验并把 action/reason 写进 GITHUB_OUTPUT', async t => {
  t.mock.method(console, 'log', () => {});
  const artifacts = temp(), output = join(temp(), 'output'), dir = join(artifacts, 'npm-admin');
  writeFileSync(output, '');
  writeState(dir, FILES.auth, { seq: 2, url: 'https://www.npmjs.com/auth/cli/2', phase: 'write' });
  await main(['verify-system-auth', '--seq=1', '--auth-id=1'], { CODA_ARTIFACTS: artifacts, GITHUB_OUTPUT: output });
  assert.equal(readFileSync(output, 'utf8'), 'action=continue\nreason=seq 1 的授权已完成，CLI 仍在执行\n');
  await assert.rejects(main(['verify-system-auth', '--seq=1', '--bogus'], { CODA_ARTIFACTS: artifacts, GITHUB_OUTPUT: output }), { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' });
});

// 真实的 safariBrowser 加假 safari-ax：焦点切到同站点另一个授权的 Passkey 密码框时，不交给系统代填。
test('poll-step：Safari 切到另一个 npm 授权的窗口或标签页时观测为 unknown，不进入 system_auth', async () => {
  const run = url => {
    const dir = join(temp(), 'npm-admin'), log = [];
    const snapshot = {
      axTrusted: true, frontBundle: 'com.apple.Safari', url, windowTitle: null, webTitle: null, helperPids: [1],
      web: { embeddedAreas: [], checkboxes: [], textFields: [], buttons: [] },
      sheet: { sheets: 1, texts: ['Sign in to “npmjs.com”?'], buttons: ['Continue'], choiceControls: 0, attachedToWindow: true,
        secureFields: [{ bundleId: 'com.apple.AuthenticationServices.Helper', helperOwned: true, linkedToSafariWindow: true, enabled: true }] },
    };
    const runner = async (command, args) => { log.push([command, ...args]); return { status: 0, stdout: command === 'open' ? '' : JSON.stringify(snapshot), stderr: '' }; };
    writeState(dir, FILES.auth, { seq: 1, url: 'https://www.npmjs.com/login?next=/login/cli/this-one', phase: 'login' });
    let time = 0;
    return pollStep({ dir, browser: safariBrowser(runner), now: () => time, sleep: async ms => { time += ms; } }).then(result => ({ result, log, dir }));
  };
  assert.equal((await run('https://www.npmjs.com/login/webauthn?next=%2Flogin%2Fcli%2Fthis-one')).result.action, 'system_auth', '同一授权时照常交给系统代填');
  for (const url of ['https://www.npmjs.com/escalate/webauthn?next=/login/cli/other-one', 'https://www.npmjs.com/login/webauthn?next=%2Flogin%2Fcli%2Fother-one', 'https://www.npmjs.com/auth/cli/other-one', 'https://www.npmjs.com/login']) {
    const { result, log, dir } = await run(url);
    assert.equal(result.action, 'abort', url);
    // 块 1 给出的脱敏现场原样透传进 browser-abort.json 与 poll-step 的 reason，不截断。
    assert.match(result.reason, /^Safari 页面无法识别：活动网页不属于本次 CLI 授权（可能切到了别的 npm 窗口或标签页）（现场：front=com\.apple\.Safari, host=www\.npmjs\.com, path=\/[^,]+, sheet=有×1, helper=是, secure=1）$/);
    assert.equal(readState(dir, FILES.abort).reason, result.reason);
    assert.ok(log.every(([command, sub]) => command === 'open' || sub === 'snapshot'), '只观测，不点击');
  }
});

test('poll-step：cli-done 出现就结束；动手后页面未知时宽限内 CLI 结束或给出新链接都照常推进', async () => {
  const done = pollHarness(['unknown']);
  writeState(done.dir, FILES.done, { ok: true, exitCode: 0, error: null, phase: 'deprecate' });
  assert.equal((await done.poll()).action, 'done');

  // 安全密钥在 t=3s 点下，t=6s 起页面无法识别，动手后宽限 30 秒；CLI 在 t≈20s 结束。
  let h;
  h = pollHarness(['npm-security-key', 'unknown'], { onSleep: time => {
    if (time > 20_000) writeState(h.dir, FILES.done, { ok: true, exitCode: 0, error: null, phase: 'bootstrap' });
  } });
  h.auth(1);
  assert.equal((await h.poll()).action, 'done');
  assert.equal(readState(h.dir, FILES.abort), null);

  // 宽限内来了写操作的新链接：打开它，从新链接的页面继续。
  let next;
  next = pollHarness(['npm-security-key', 'unknown', 'unknown', 'unknown', 'cloudflare-turnstile'], { onSleep: time => { if (time > 6_500) next.auth(2); } });
  next.auth(1);
  assert.equal((await next.poll()).action, 'verify_human');
  assert.equal(readState(next.dir, FILES.state).seq, 2);
});

test('poll-step：动手后页面持续无法识别超过有界宽限就写 browser-abort.json', async () => {
  const h = pollHarness(['npm-security-key', 'unknown']);
  h.auth(1);
  assert.equal((await h.poll()).action, 'abort');
  assert.match(readState(h.dir, FILES.abort).reason, /授权动作后 30 秒内 CLI 既没有结束也没有给出新链接/);
});

test('poll-step：未知页面过了宽限、总时限到或观测出错都写 browser-abort.json', async () => {
  const unknown = pollHarness(['unknown']);
  unknown.auth(1);
  assert.equal((await unknown.poll()).action, 'abort');
  assert.match(readState(unknown.dir, FILES.abort).reason, /Safari 页面无法识别：页面 unknown/);

  const idle = pollHarness(['unknown']);
  assert.equal((await idle.poll()).action, 'abort');
  assert.match(readState(idle.dir, FILES.abort).reason, /超过 45 分钟/);

  const broken = pollHarness([new Error('没有辅助功能权限')]);
  broken.auth(1);
  assert.equal((await broken.poll()).action, 'abort');
  assert.match(readState(broken.dir, FILES.abort).reason, /没有辅助功能权限/);
});

const TARBALL = 'https://registry.npmjs.org/@coda-console/foo/-/foo-1.2.3.tgz';
const ATTESTATIONS = 'https://registry.npmjs.org/-/npm/v1/attestations/@coda-console%2ffoo@1.2.3';
const BYTES = Buffer.from('fake tarball');
const ready = (shasum = createHash('sha1').update(BYTES).digest('hex'), url = ATTESTATIONS) =>
  json({ version: '1.2.3', dist: { tarball: TARBALL, shasum, attestations: { url, provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } } });
const tarball = { status: 200, arrayBuffer: async () => BYTES };

const HEAD = 'a'.repeat(40);
// publish.yml 经 npm publish --provenance 留下的 SLSA v1 in-toto Statement（结构同 registry 上的真实样本）。
const statement = ({ sha512 = createHash('sha512').update(BYTES).digest('hex'), ref = 'refs/heads/main', repository = 'https://github.com/coda-console/coda-plugins',
  path = '.github/workflows/publish.yml', subject = 'pkg:npm/%40coda-console/foo@1.2.3' } = {}) => ({
  _type: 'https://in-toto.io/Statement/v1',
  subject: [{ name: subject, digest: { sha512 } }],
  predicateType: 'https://slsa.dev/provenance/v1',
  predicate: {
    buildDefinition: {
      buildType: 'https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1',
      externalParameters: { workflow: { ref, repository, path } },
      internalParameters: { github: { event_name: 'workflow_dispatch', repository_id: '900000001', repository_owner_id: '200000001', runner_environment: 'github-hosted' } },
      resolvedDependencies: [{ uri: 'git+https://github.com/coda-console/coda-plugins@refs/heads/main', digest: { gitCommit: HEAD } }],
    },
    runDetails: {
      builder: { id: 'https://github.com/actions/runner/github-hosted' },
      metadata: { invocationId: 'https://github.com/coda-console/coda-plugins/actions/runs/4242/attempts/1' },
    },
  },
});
const envelope = (value, signatures) => ({ payload: Buffer.from(JSON.stringify(value)).toString('base64'), payloadType: 'application/vnd.in-toto+json', signatures });
const attestations = ({ provenance = statement(), signatures = [{ sig: 'MEUCIQDxkSlsaSignature', keyid: '' }] } = {}) => json({ attestations: [
  { predicateType: 'https://github.com/npm/attestation/tree/main/specs/publish/v0.1',
    bundle: { mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json', dsseEnvelope: envelope({ predicateType: 'https://github.com/npm/attestation/tree/main/specs/publish/v0.1' }, [{ sig: 'MEQCIPublish', keyid: 'SHA256:npm' }]) } },
  { predicateType: 'https://slsa.dev/provenance/v1',
    bundle: { mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json', verificationMaterial: { certificate: { rawBytes: 'MIIGfake' } }, dsseEnvelope: envelope(provenance, signatures) } },
] });
// 假 gh：run list 依次给出列表；workflow run 只给文本（新版带运行地址，旧版只有一句已创建）。
function fakeGh(lists, dispatched = '✓ Created workflow_dispatch event for publish.yml at main\n') {
  const calls = [];
  const run = (cmd, args) => {
    calls.push(args.slice(0, 3).join(' '));
    if (args[0] === 'api') return { status: 0, stdout: `${HEAD}\n` };
    if (args[0] === 'run' && args[1] === 'list') return { status: 0, stdout: JSON.stringify(lists.length > 1 ? lists.shift() : lists[0]) };
    if (args[0] === 'workflow') return { status: 0, stdout: dispatched };
    return { status: 0, stdout: '' };
  };
  return { run, calls };
}

test('verify-bootstrap：复用进行中的 publish.yml，容忍传播延迟，核对 SHA-1 与 provenance 后试装', async t => {
  t.mock.method(console, 'log', () => {});
  const { fetch, calls } = fakeFetch({ [VERSION_URL]: [notFound, notFound, json({ version: '1.2.3', dist: { tarball: TARBALL, shasum: 'x' } }), ready()], [TARBALL]: [tarball],
    [ATTESTATIONS]: [attestations()] });
  const gh = fakeGh([[{ databaseId: 7, status: 'in_progress', event: 'push', headSha: HEAD }]]);
  const installed = [];
  await verifyBootstrap({ name: NAME, version: '1.2.3' }, { fetch, run: gh.run, sleep: async () => {}, install: async (...args) => installed.push(args) });
  assert.deepEqual(gh.calls, ['api repos/coda-console/coda-plugins/commits/main --jq', 'run list --repo', 'run watch 7']);
  assert.equal(calls.filter(url => url === VERSION_URL).length, 4);
  assert.deepEqual(calls.slice(-2), [TARBALL, ATTESTATIONS]);
  assert.deepEqual(installed, [[NAME, '1.2.3']]);
});

test('verify-bootstrap：没有进行中的运行就新触发 publish.yml，gh 只回一句文本时从列表找新运行', async t => {
  t.mock.method(console, 'log', () => {});
  const { fetch } = fakeFetch({ [VERSION_URL]: [notFound, ready()], [TARBALL]: [tarball], [ATTESTATIONS]: [attestations()] });
  const old = { databaseId: 5, status: 'completed', event: 'push', headSha: HEAD };
  const gh = fakeGh([[old], [old], [old, { databaseId: 9, status: 'queued', event: 'workflow_dispatch', headSha: HEAD }]]);
  await verifyBootstrap({ name: NAME, version: '1.2.3' }, { fetch, run: gh.run, sleep: async () => {}, install: async () => {} });
  assert.deepEqual(gh.calls, ['api repos/coda-console/coda-plugins/commits/main --jq', 'run list --repo', 'workflow run publish.yml', 'run list --repo', 'run list --repo', 'run watch 9']);
});

test('verify-bootstrap：旧 headSha 上进行中的运行不复用；gh workflow run 给出运行地址时直接用它的 ID', async t => {
  t.mock.method(console, 'log', () => {});
  const { fetch } = fakeFetch({ [VERSION_URL]: [notFound, ready()], [TARBALL]: [tarball], [ATTESTATIONS]: [attestations()] });
  const stale = { databaseId: 7, status: 'in_progress', event: 'push', headSha: 'b'.repeat(40) };
  const gh = fakeGh([[stale]], 'https://github.com/coda-console/coda-plugins/actions/runs/4242\n');
  await verifyBootstrap({ name: NAME, version: '1.2.3' }, { fetch, run: gh.run, sleep: async () => assert.fail('有运行地址就不必等列表'), install: async () => {} });
  assert.deepEqual(gh.calls, ['api repos/coda-console/coda-plugins/commits/main --jq', 'run list --repo', 'workflow run publish.yml', 'run watch 4242']);
});

test('verify-bootstrap：tarball 摘要与 dist.shasum 不符时报错，不试装', async () => {
  const { fetch } = fakeFetch({ [VERSION_URL]: [ready('0'.repeat(40))], [TARBALL]: [tarball] });
  const gh = fakeGh([[]]);
  let installed = false;
  await assert.rejects(verifyBootstrap({ name: NAME, version: '1.2.3' }, { fetch, run: gh.run, sleep: async () => {}, install: async () => { installed = true; } }), /SHA-1 .* 不符/);
  assert.deepEqual(gh.calls, [], '已上线时不碰 publish.yml');
  assert.equal(installed, false);
});

test('verify-bootstrap：provenance 的仓库、工作流、tarball SHA-512、签名或地址不符都报错，不试装', async () => {
  const cases = [
    [{ provenance: statement({ repository: 'https://github.com/someone/else' }) }, /构建工作流是 https:\/\/github\.com\/someone\/else 的 \.github\/workflows\/publish\.yml，预期 https:\/\/github\.com\/coda-console\/coda-plugins/],
    [{ provenance: statement({ path: '.github/workflows/release.yml' }) }, /构建工作流是 .*\/release\.yml，预期 .* \.github\/workflows\/publish\.yml/],
    [{ provenance: statement({ ref: 'refs/heads/feat-x' }) }, /ref 是 refs\/heads\/feat-x，预期 refs\/heads\/main/],
    [{ provenance: statement({ sha512: createHash('sha512').update('other bytes').digest('hex') }) }, /SHA-512 .* 与下载的 tarball .* 不符/],
    [{ provenance: statement({ subject: 'pkg:npm/%40coda-console/foo@1.2.4' }) }, /subject 里没有 pkg:npm\/%40coda-console\/foo@1\.2\.3/],
    [{ signatures: [] }, /没有签名/],
    [{ signatures: [{ sig: '', keyid: '' }] }, /没有签名/],
    [{ provenance: { ...statement(), predicateType: 'https://example.test/other' } }, /predicateType/],
  ];
  for (const [over, message] of cases) {
    const { fetch } = fakeFetch({ [VERSION_URL]: [ready()], [TARBALL]: [tarball], [ATTESTATIONS]: [attestations(over)] });
    let installed = false;
    await assert.rejects(verifyBootstrap({ name: NAME, version: '1.2.3' }, { fetch, run: fakeGh([[]]).run, sleep: async () => {}, install: async () => { installed = true; } }), message);
    assert.equal(installed, false);
  }
  const offsite = fakeFetch({ [VERSION_URL]: [ready(undefined, 'https://evil.test/attestations/foo')], [TARBALL]: [tarball] });
  await assert.rejects(verifyBootstrap({ name: NAME, version: '1.2.3' }, { fetch: offsite.fetch, run: fakeGh([[]]).run, install: async () => assert.fail() }), /dist\.attestations\.url 不在 https:\/\/registry\.npmjs\.org/);
  assert.ok(!offsite.calls.includes('https://evil.test/attestations/foo'));
  const onlyPublish = fakeFetch({ [VERSION_URL]: [ready()], [TARBALL]: [tarball], [ATTESTATIONS]: [json({ attestations: [] })] });
  await assert.rejects(verifyBootstrap({ name: NAME, version: '1.2.3' }, { fetch: onlyPublish.fetch, run: fakeGh([[]]).run, install: async () => assert.fail() }), /没有 SLSA provenance/);
});

test('npm-admin.bpmn 只运行已合并提交，通行密钥自动选择失败交给本人，系统密码仍弹卡片', () => {
  const bpmn = readFileSync(BPMN, 'utf8');
  assert.match(bpmn, /coda:mergedOnly="true"/);
  for (const element of ['verify-human', 'secret-request', 'secret-fill']) assert.match(bpmn, new RegExp(`calledElement="${element}"`));
  assert.match(bpmn, /sourceRef="action" targetRef="desktop">\s*<conditionExpression[^>]*>=poll.action = "operate_desktop"</);
  assert.match(bpmn, /id="desktop"[^>]*calledElement="operate-desktop"[^]*?"bundleID":"com.apple.Safari","role":"AXSheet","identifier":"AuthorizationView"/);
  assert.match(bpmn, /sourceRef="desktopOk" targetRef="toPoll">\s*<conditionExpression[^>]*>=desktop.result = "done"</);
  assert.match(bpmn, /id="desktop-failed" sourceRef="desktopOk" targetRef="abortDesktop"[^]*?{{desktop.result}}[^]*?abort-browser/);
  assert.equal(bpmn.includes('choose_passkey'), false);
  assert.match(bpmn, /calledElement="secret-fill"/);
  assert.match(bpmn, /name="target" value="system"/);
  // 系统密码桌面忙：等待后用 poll 给出的 auth_seq / auth_id 只读核验，只有仍是 system_auth 才重试一次代填。
  assert.match(bpmn, /sourceRef="waitSystem" targetRef="recheckSystem"/);
  assert.match(bpmn, /<scriptTask id="recheckSystem"[^]*?value="=poll\.auth_seq"[^]*?value="=poll\.auth_id"[^]*?node scripts\/npm-admin\.mjs verify-system-auth --seq="\$SEQ" --auth-id="\$AUTH_ID"<\/script>/);
  assert.match(bpmn, /sourceRef="systemRechecked" targetRef="toPoll">\s*<conditionExpression[^>]*>=recheckSystem\.action = "continue"</);
  assert.match(bpmn, /<coda:output name="auth_seq" \/>\s*<coda:output name="auth_id" \/>\s*<coda:output name="credentials" \/>\s*<\/extensionElements>\s*<script>node scripts\/npm-admin\.mjs poll-step/);
  assert.deepEqual([...bpmn.matchAll(/sourceRef="(\w+)" targetRef="fillSystemRetry"/g)].map(match => match[1]), ['systemRechecked']);
  assert.match(bpmn, /targetRef="fillSystemRetry">\s*<conditionExpression[^>]*>=recheckSystem\.action = "system_auth"</);
  // 35 秒重试也失败：放弃原因取重试那次调用的 result / reason，不再是第一次的 desktop_busy。
  for (const [retry, abort] of [['fillUserRetry', 'abortUserRetry'], ['fillPassRetry', 'abortPassRetry'], ['fillSystemRetry', 'abortSystemRetry']]) {
    assert.match(bpmn, new RegExp(`<scriptTask id="${abort}"[^]*?name="REASON" value="[^"]*\\{\\{${retry}\\.result\\}\\}[^"]*\\{\\{${retry}\\.reason\\}\\}`));
    assert.doesNotMatch(bpmn.match(new RegExp(`<scriptTask id="${abort}"[^]*?</scriptTask>`))[0], /desktop_busy|fill(User|Pass|System)\./);
  }
  assert.match(bpmn, /id="user-retry-failed" sourceRef="userRetried" targetRef="abortUserRetry"/);
  assert.match(bpmn, /id="pass-retry-failed" sourceRef="passRetried" targetRef="abortPassRetry"/);
  assert.match(bpmn, /id="system-retry-failed" sourceRef="systemRetried" targetRef="abortSystemRetry"/);
  assert.ok(existsSync(FAKE));
});

test('npm-admin.bpmn 首次登录先试填本会话已存的凭据，只在句柄不存在或过期时要一次', () => {
  const bpmn = readFileSync(BPMN, 'utf8');
  const flow = id => bpmn.match(new RegExp(`<sequenceFlow id="${id}"[^]*?(?:/>|</sequenceFlow>)`))[0];
  const element = id => bpmn.match(new RegExp(`<(\\w+) id="${id}"[^]*?</\\1>`))[0];
  assert.match(element('cred'), new RegExp(`<coda:param name="file" value="${SAVED_FILE}" />`));
  for (const id of ['reuseUser', 'reuseUserRetry'])
    assert.match(element(id), new RegExp(`name="target" value="web" />\\s*<coda:param name="path" value="${SAVED_HANDLES.username}" />\\s*<coda:param name="field" value="text" />`));
  assert.match(flow('to-reuse'), /targetRef="reuseUser">[^]*=poll\.action = "need_credentials"/);
  assert.match(flow('to-fill-login'), /targetRef="handles"/);
  // 试填：成功记下固定句柄后只差密码；过期或用过去要凭据；桌面忙等 35 秒重试，绝不误弹 secret-request；其他拒绝透传原因放弃。
  assert.match(flow('reuse-ok'), /targetRef="reused">[^]*=reuseUser\.result = "filled"/);
  assert.match(element('reused'), /npm-admin\.mjs reuse-secrets/);
  assert.match(flow('reuse-missing'), /targetRef="cred">[^]*=reuseUser\.result = "refused" and \(contains\(reuseUser\.reason, "需要重新向用户要"\) or contains\(reuseUser\.reason, "已经用过"\)\)/);
  assert.match(flow('reuse-busy'), /targetRef="waitReuse">[^]*contains\(reuseUser\.reason, "桌面正被"\) or contains\(reuseUser\.reason, "屏幕共享"\)/);
  assert.doesNotMatch(flow('reuse-busy'), /需要重新向用户要/);
  assert.match(bpmn, /<exclusiveGateway id="reuseDone" default="reuse-failed" \/>/);
  assert.match(flow('reuse-failed'), /targetRef="abortReuse"/);
  assert.match(element('abortReuse'), /\{\{reuseUser\.result\}\}[^"]*\{\{reuseUser\.reason\}\}/);
  assert.match(bpmn, /<exclusiveGateway id="reuseRetried" default="reuse-retry-failed" \/>/);
  assert.match(flow('reuse-retry-failed'), /targetRef="abortReuseRetry"/);
  assert.match(element('abortReuseRetry'), /\{\{reuseUserRetry\.result\}\}[^"]*\{\{reuseUserRetry\.reason\}\}/);
  // secret-request 只经这四处进入：复用的凭据提交后被拒（poll-step 每次运行只给一次 request）、用户名试填两次的缺失与复用密码恰好过期；
  // 后者限复用句柄，要过一次后句柄是 requested，不会循环。
  assert.match(flow('to-reuse'), /=poll\.action = "need_credentials" and poll\.credentials = "reuse"/);
  assert.match(flow('to-cred-fresh'), /=poll\.action = "need_credentials" and poll\.credentials = "request"/);
  assert.deepEqual([...bpmn.matchAll(/sourceRef="(\w+)" targetRef="cred"/g)].map(match => match[1]), ['action', 'reuseDone', 'reuseRetried', 'passFilled']);
  assert.match(flow('pass-missing'), /=fillPass\.result = "refused" and handles\.source = "reused" and \(contains\(fillPass\.reason, "需要重新向用户要"\)/);
  // 代填一律取「取代填句柄」的输出，它来自 unpack-secrets 记下的实际句柄或复用的固定句柄。
  assert.match(element('unpack'), /value="=cred\.secrets"[^]*npm-admin\.mjs unpack-secrets/);
  assert.deepEqual([...bpmn.matchAll(/sourceRef="(\w+)" targetRef="handles"/g)].map(match => match[1]), ['action', 'reused', 'unpack']);
  assert.match(flow('to-fill-pass-direct'), /targetRef="fillPass">[^]*=handles\.next = "password"/);
  assert.doesNotMatch(bpmn, /=unpack\./);
  for (const [id, field] of [['fillUser', 'username'], ['fillUserRetry', 'username'], ['fillPass', 'password'], ['fillPassRetry', 'password']])
    assert.match(element(id), new RegExp(`name="path" value="=handles\\.${field}"`), id);
});

test('installable：按 npm 的 os / cpu 规则判断本机装不装得上', () => {
  assert.equal(installable({}, 'darwin', 'arm64'), true);
  assert.equal(installable({ os: ['darwin'], cpu: ['arm64'] }, 'darwin', 'arm64'), true);
  assert.equal(installable({ os: ['linux'], cpu: ['x64'] }, 'darwin', 'arm64'), false);
  assert.equal(installable({ os: ['darwin'], cpu: ['x64'] }, 'darwin', 'arm64'), false);
  assert.equal(installable({ os: ['!win32'], cpu: ['x64', 'arm64'] }, 'darwin', 'arm64'), true);
  assert.equal(installable({ os: ['!darwin'] }, 'darwin', 'arm64'), false);
});

test('verify-bootstrap：本机装不了的平台包不 npm install，改用 npm view 核对完整性摘要与 os / cpu', async t => {
  t.mock.method(console, 'log', () => {});
  const dist = { tarball: TARBALL, shasum: createHash('sha1').update(BYTES).digest('hex'), integrity: 'sha512-abc', attestations: { url: ATTESTATIONS, provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } };
  const doc = json({ version: '1.2.3', os: ['plan9'], cpu: ['x64'], dist });
  const views = [];
  const viewing = answer => (cmd, args, options) => {
    if (cmd !== 'npm') return fakeGh([[]]).run(cmd, args, options);
    views.push(args);
    return { status: 0, stdout: JSON.stringify(answer) };
  };
  const run = viewing({ 'dist.integrity': 'sha512-abc', os: ['plan9'], cpu: ['x64'] });
  const fetchFor = () => fakeFetch({ [VERSION_URL]: [doc], [TARBALL]: [tarball], [ATTESTATIONS]: [attestations()] }).fetch;
  await verifyBootstrap({ name: NAME, version: '1.2.3' }, { fetch: fetchFor(), run, sleep: async () => {}, install: async () => assert.fail('装不了的平台不能 npm install') });
  assert.deepEqual(views, [['view', `${NAME}@1.2.3`, 'dist.integrity', 'os', 'cpu', '--json', '--registry=https://registry.npmjs.org', '--@coda-console:registry=https://registry.npmjs.org']]);
  for (const answer of [{ 'dist.integrity': 'sha512-other', os: ['plan9'], cpu: ['x64'] }, { 'dist.integrity': 'sha512-abc', os: ['linux'], cpu: ['x64'] }, { 'dist.integrity': 'sha512-abc', os: ['plan9'], cpu: ['arm64'] }])
    await assert.rejects(verifyBootstrap({ name: NAME, version: '1.2.3' }, { fetch: fetchFor(), run: viewing(answer), sleep: async () => {}, install: async () => assert.fail() }), /npm view .* 与 registry 版本文档不一致/);
  await assert.rejects(verifyBootstrap({ name: NAME, version: '1.2.3' }, { fetch: fetchFor(), run: () => ({ status: 1, stderr: 'E500' }), sleep: async () => {}, install: async () => assert.fail() }), /npm view .* 失败：E500/);
});

test('npm-admin.bpmn：verify 不登录 npm 直接核验，bootstrap 带 defer=true 只占位、不发布', () => {
  const bpmn = readFileSync(BPMN, 'utf8');
  const flow = id => bpmn.match(new RegExp(`<sequenceFlow id="${id}"[^]*?(?:/>|</sequenceFlow>)`))[0];
  assert.match(bpmn, /<coda:input name="defer" default="" /);
  assert.match(flow('to-skipped'), /=preflight\.needs_write = false and not\(inputs\.mode = "verify"\)/);
  assert.match(flow('to-verify-only'), /sourceRef="needsWrite" targetRef="toVerify"[^]*=inputs\.mode = "verify"/);
  assert.match(flow('to-verify'), /sourceRef="isBootstrap" targetRef="toVerify"[^]*=inputs\.mode = "bootstrap" and preflight\.defer = false/);
  assert.match(flow('to-deferred'), /sourceRef="isBootstrap" targetRef="deferred"[^]*=inputs\.mode = "bootstrap" and preflight\.defer = true/);
  assert.doesNotMatch(bpmn, /inputs\.defer = /, '分支只看预检校验过的布尔值，不再比字符串');
  assert.match(bpmn, /<coda:env name="DEFER" value="=inputs\.defer" \/>\s*<coda:output name="needs_write" \/>\s*<coda:output name="defer" \/>/);
  assert.deepEqual([...bpmn.matchAll(/sourceRef="(\w+)" targetRef="verifyBootstrap"/g)].map(match => match[1]), ['toVerify']);
  assert.match(bpmn, /<endEvent id="deferred"/);
});

test('defer 在任何 npm 写入之前校验：tru 等非法值预检就失败，不查 registry、不登录、不触发发布', async () => {
  const list = () => [{ dir: '/plugins/foo', manifest: { name: NAME, version: '1.2.3' } }];
  for (const defer of ['tru', 'True', 'yes', '1', ' true', 'constructor'])
    for (const mode of ['bootstrap', 'verify']) {
      const untouched = fakeFetch({});
      await assert.rejects(preflight({ mode, name: NAME, defer }, { fetch: untouched.fetch, list }), /defer 只能留空、true 或 false/);
      assert.deepEqual(untouched.calls, []);
    }
  // true 只配 bootstrap。
  for (const mode of ['verify', 'deprecate'])
    await assert.rejects(preflight({ mode, name: NAME, version: '1.2.3', message: 'm', defer: 'true' }, { fetch: fakeFetch({}).fetch, list }), /defer=true 只用于 bootstrap/);
  const ok = fakeFetch({});
  for (const [defer, expected] of [['', false], ['false', false], ['true', true]])
    assert.equal((await preflight({ mode: 'bootstrap', name: NAME, defer }, { fetch: ok.fetch, list })).defer, expected);

  // 流程第一步就是预检：它失败，其后的登录、占位、发布一步都不会开始。
  const artifacts = temp(), output = join(temp(), 'output');
  writeFileSync(output, '');
  await assert.rejects(main(['preflight'], { CODA_ARTIFACTS: artifacts, GITHUB_OUTPUT: output, MODE: 'bootstrap', PACKAGE: NAME, DEFER: 'tru' }), /defer 只能留空、true 或 false：tru/);
  assert.equal(readFileSync(output, 'utf8'), '', '没有任何输出，网关不会往下走');
  const bpmn = readFileSync(BPMN, 'utf8');
  assert.match(bpmn, /<sequenceFlow id="to-preflight" sourceRef="start" targetRef="preflight" \/>/);
  assert.match(bpmn, /<sequenceFlow id="to-needs-write" sourceRef="preflight" targetRef="needsWrite" \/>/);
});
