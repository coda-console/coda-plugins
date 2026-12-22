import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Engine, ENGINE_VERSION, freePort, locateEngine } from '../../../plugins/observe/lib/engine.mjs';
import { fakeClock, fakeSpawn, stateDir, until } from './fakes.mjs';

const lock = JSON.parse(readFileSync(new URL('../../../scripts/observe-vm-lock.json', import.meta.url), 'utf8'));
const found = async () => ({ path: '/opt/vm/victoria-metrics' });

function engine(t, { dir = stateDir(t), fake = fakeSpawn(), clock = fakeClock(), ...options } = {}) {
  const instance = new Engine({ stateDir: dir, spawn: fake.spawn, locate: found, clock, ...options });
  const restarts = [];
  instance.onRestart(event => restarts.push(event));
  t.after(async () => {
    await instance.stop();
    for (const child of fake.children) child.exit(0);
  });
  return { engine: instance, fake, clock, dir, restarts };
}

const state = engine => engine.status().state;

test('the pinned engine version matches the upstream lock', () => {
  assert.equal(ENGINE_VERSION, lock.version);
});

test('starts once, passes only the password file, and announces writable after the auth probe', async t => {
  const { engine: e, fake, dir, restarts } = engine(t);
  assert.equal(e.start(), e.start());
  await e.start();
  assert.equal(state(e), 'ready');
  assert.equal(fake.children.length, 1);
  const [child] = fake.children;
  assert.deepEqual(fake.versions, ['/opt/vm/victoria-metrics']);
  assert.equal(child.program, '/opt/vm/victoria-metrics');
  const passwordFlag = child.args.find(arg => arg.startsWith('-httpAuth.password='));
  const file = new URL(passwordFlag.slice('-httpAuth.password='.length)).pathname;
  assert.ok(file.startsWith(join(dir, 'auth') + '/'));
  assert.ok(!child.args.some(arg => arg.includes(child.password)));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, 'auth')).mode & 0o777, 0o700);
  for (const flag of ['-dedup.minScrapeInterval=1ms', `-storageDataPath=${join(dir, 'vm', 'data')}`, `-httpListenAddr=127.0.0.1:${child.port}`,
    '-httpAuth.username=observe', '-retentionPeriod=30d', `-storage.minFreeDiskSpaceBytes=${2 ** 30}`])
    assert.ok(child.args.includes(flag), flag);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'vm', 'engine.json'), 'utf8')), { version: ENGINE_VERSION });
  assert.deepEqual(restarts.map(r => [r.generation, r.previousExit]), [[1, 'unknown']]);
  const { url, headers } = e.access();
  assert.equal((await fetch(`${url}/api/v1/query?query=1`, { headers })).status, 200);
  assert.equal((await fetch(`${url}/api/v1/query?query=1`)).status, 401);
});

test('does not announce writable until unauthenticated reads and writes are refused', async t => {
  const { engine: e, fake, clock, restarts } = engine(t, { fake: fakeSpawn({ mode: 'open' }) });
  e.start();
  await until(() => fake.children.length === 1, clock);
  await until(() => clock.pending() > 0, clock);
  for (let i = 0; i < 3; i++) {
    clock.advance(250);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(state(e), 'starting');
  assert.equal(e.access(), null);
  assert.equal(restarts.length, 0);
  fake.children[0].mode = 'ok';
  await until(() => state(e) === 'ready', clock, 250);
  assert.equal(restarts.length, 1);
  assert.equal(fake.children.length, 1);
});

test('a port taken between picking and binding is retried on a new candidate', async t => {
  const holder = createServer(socket => socket.destroy());
  await new Promise(resolve => holder.listen(0, '127.0.0.1', resolve));
  t.after(() => holder.close());
  const taken = holder.address().port, picked = [];
  const pickPort = async () => { const port = picked.length ? await freePort() : taken; picked.push(port); return port; };
  const { engine: e, fake, restarts } = engine(t, { pickPort });
  await e.start();
  assert.equal(state(e), 'ready');
  assert.equal(fake.children.length, 2);
  assert.equal(fake.children[0].port, taken);
  assert.notEqual(fake.children[1].port, taken);
  assert.equal(new URL(e.access().url).port, String(fake.children[1].port));
  // 没绑上端口的那个进程没收过写入，不改变重放判断。
  assert.deepEqual(restarts.map(r => r.previousExit), ['unknown']);
});

test('an abnormal exit restarts with exponential backoff and reports it to the replay hook', async t => {
  const { engine: e, fake, clock, restarts } = engine(t);
  await e.start();
  const t0 = clock.now();
  fake.children[0].exit(null, 'SIGKILL');
  await until(() => state(e) === 'backoff', clock);
  assert.equal(e.status().retryAt, t0 + 1000);
  assert.match(e.status().reason, /SIGKILL/);
  clock.advance(999);
  assert.equal(fake.children.length, 1);
  clock.advance(1);
  await until(() => state(e) === 'ready', clock);
  assert.equal(fake.children.length, 2);
  assert.deepEqual(restarts.map(r => r.previousExit), ['unknown', 'abnormal']);
  fake.children[1].exit(2);
  await until(() => state(e) === 'backoff', clock);
  assert.equal(e.status().retryAt - clock.now(), 2000);
  assert.equal(e.status().attempt, 2);
});

test('gives up after the restart limit instead of retrying forever', async t => {
  const { engine: e, fake, clock } = engine(t, { fake: fakeSpawn({ crash: true }) });
  e.start();
  await until(() => state(e) === 'failed', clock, 1000, 2000);
  assert.equal(fake.children.length, 9);
  assert.match(e.status().reason, /不再重试/);
  clock.advance(3_600_000);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fake.children.length, 9);
});

test('a hung engine is killed after failed probes, and its late exit does not start another process', async t => {
  const { engine: e, fake, clock, restarts } = engine(t);
  await e.start();
  const [old] = fake.children;
  old.ignoreKill = true;
  old.mode = 'hang';
  await until(() => state(e) === 'backoff', clock, 500);
  assert.deepEqual(old.kills, ['SIGKILL']);
  assert.match(e.status().reason, /探活失败/);
  await until(() => state(e) === 'ready', clock, 100);
  assert.equal(fake.children.length, 2);
  old.exit(null, 'SIGKILL');
  await new Promise(resolve => setTimeout(resolve, 20));
  clock.advance(60_000);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fake.children.length, 2);
  assert.equal(state(e), 'ready');
  assert.deepEqual(restarts.map(r => [r.generation, r.previousExit]), [[1, 'unknown'], [2, 'abnormal']]);
});

test('no restart after stop, and a clean stop is reported as clean to the next generation', async t => {
  const dir = stateDir(t);
  const first = engine(t, { dir });
  await first.engine.start();
  first.fake.children[0].exit(null, 'SIGSEGV');
  await until(() => state(first.engine) === 'backoff', first.clock);
  await first.engine.stop();
  first.clock.advance(120_000);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(first.fake.children.length, 1);
  assert.equal(state(first.engine), 'stopped');

  const second = engine(t, { dir });
  await second.engine.start();
  await second.engine.stop();
  assert.deepEqual(second.fake.children[0].kills, ['SIGTERM']);
  assert.equal(existsSync(join(dir, 'auth')), false);
  second.clock.advance(120_000);
  assert.equal(second.fake.children.length, 1);

  const third = engine(t, { dir });
  await third.engine.start();
  assert.deepEqual(third.restarts.map(r => r.previousExit), ['clean']);
  // 记录读后即删：这一代还没停过，再下一代只能判 unknown。
  assert.equal(existsSync(join(dir, 'vm', 'last-exit.json')), false);
});

test('a truncated exit record counts as unknown and is cleared', async t => {
  const dir = stateDir(t);
  mkdirSync(join(dir, 'vm'), { recursive: true });
  writeFileSync(join(dir, 'vm', 'last-exit.json'), '{"previousExit":"cle');
  const { engine: e, restarts } = engine(t, { dir });
  await e.start();
  assert.equal(state(e), 'ready');
  assert.deepEqual(restarts.map(r => r.previousExit), ['unknown']);
  assert.equal(existsSync(join(dir, 'vm', 'last-exit.json')), false);
});

test('stopping in the host order (process handle interrupted before deactivate) leaves the exit unknown', async t => {
  const dir = stateDir(t);
  const first = engine(t, { dir });
  await first.engine.start();
  first.fake.children[0].interrupt();
  await first.engine.stop();
  assert.equal(existsSync(join(dir, 'vm', 'last-exit.json')), false);
  const second = engine(t, { dir });
  await second.engine.start();
  assert.deepEqual(second.restarts.map(r => r.previousExit), ['unknown']);
});

test('a clean stop of a replacement that never became ready keeps the earlier abnormal exit', async t => {
  const dir = stateDir(t);
  const first = engine(t, { dir });
  await first.engine.start();
  first.fake.mode = 'open';
  first.fake.children[0].exit(null, 'SIGKILL');
  await until(() => first.fake.children.length === 2, first.clock, 500);
  assert.equal(state(first.engine), 'starting');
  await first.engine.stop();
  assert.deepEqual(first.fake.children[1].kills, ['SIGTERM']);
  const second = engine(t, { dir });
  await second.engine.start();
  assert.deepEqual(second.restarts.map(r => r.previousExit), ['abnormal']);
});

test('refuses to open data written by another engine version and leaves it untouched', async t => {
  const dir = stateDir(t);
  mkdirSync(join(dir, 'vm', 'data'), { recursive: true });
  writeFileSync(join(dir, 'vm', 'data', 'part'), 'old data');
  writeFileSync(join(dir, 'vm', 'engine.json'), JSON.stringify({ version: '1.150.0' }));
  const { engine: e, fake, clock } = engine(t, { dir });
  await e.start();
  assert.equal(state(e), 'incompatible');
  assert.match(e.status().reason, /1\.150\.0/);
  assert.equal(fake.children.length, 0);
  assert.equal(clock.pending(), 0);
  assert.equal(readFileSync(join(dir, 'vm', 'data', 'part'), 'utf8'), 'old data');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'vm', 'engine.json'), 'utf8')), { version: '1.150.0' });

  const allowed = engine(t, { dir, upgrades: new Set([`1.150.0>${ENGINE_VERSION}`]) });
  await allowed.engine.start();
  assert.equal(state(allowed.engine), 'ready');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'vm', 'engine.json'), 'utf8')), { version: ENGINE_VERSION });
});

test('a binary whose own version differs from the lock is refused before the data directory is touched', async t => {
  const dir = stateDir(t);
  const { engine: e, fake } = engine(t, { dir, fake: fakeSpawn({ version: '1.159.0' }) });
  await e.start();
  assert.equal(state(e), 'incompatible');
  assert.match(e.status().reason, /1\.159\.0.*1\.158\.0/);
  assert.equal(fake.versions.length, 1);
  assert.equal(fake.children.length, 0);
  assert.equal(existsSync(join(dir, 'vm')), false);

  mkdirSync(join(dir, 'vm', 'data'), { recursive: true });
  writeFileSync(join(dir, 'vm', 'engine.json'), JSON.stringify({ version: ENGINE_VERSION }));
  const recorded = engine(t, { dir, fake: fakeSpawn({ version: '1.159.0' }), upgrades: new Set([`${ENGINE_VERSION}>1.159.0`]) });
  await recorded.engine.start();
  assert.equal(state(recorded.engine), 'incompatible');
  assert.equal(recorded.fake.children.length, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'vm', 'engine.json'), 'utf8')), { version: ENGINE_VERSION });
});

test('a release candidate of the pinned version is refused without writing a version record', async t => {
  const dir = stateDir(t);
  const { engine: e, fake } = engine(t, { dir, fake: fakeSpawn({ version: `${ENGINE_VERSION}-rc.1` }) });
  await e.start();
  assert.equal(state(e), 'incompatible');
  assert.ok(e.status().reason.includes(`引擎二进制是 ${ENGINE_VERSION}-rc.1`), e.status().reason);
  assert.equal(fake.children.length, 0);
  assert.equal(existsSync(join(dir, 'vm')), false);
});

test('a version probe that does not finish is killed and checked again after a backoff', async t => {
  const { engine: e, fake, clock } = engine(t, { fake: fakeSpawn({ versionHangs: true }) });
  const booting = e.start();
  await until(() => fake.versions.length === 1 && clock.pending() === 1, clock);
  clock.advance(4999);
  assert.deepEqual(fake.versionKills, []);
  clock.advance(1);
  await booting;
  assert.deepEqual(fake.versionKills, ['SIGKILL']);
  assert.equal(state(e), 'backoff');
  assert.deepEqual([e.status().attempt, e.status().retryAt - clock.now()], [1, 1000]);
  assert.match(e.status().reason, /-version 5 秒内没有结束/);
  assert.equal(fake.children.length, 0);
});

test('a version probe whose exit never arrives after SIGKILL still ends at the deadline', async t => {
  const { engine: e, fake, clock } = engine(t, { fake: fakeSpawn({ versionHangs: true, versionIgnoresKill: true }) });
  let settled = false;
  const booting = e.start().then(() => { settled = true; });
  await until(() => fake.versions.length === 1 && clock.pending() === 1, clock);
  clock.advance(5000);
  await Promise.race([booting, new Promise(resolve => setTimeout(resolve, 200))]);
  assert.equal(settled, true);
  assert.deepEqual(fake.versionKills, ['SIGKILL']);
  assert.equal(state(e), 'backoff');
  assert.deepEqual([e.status().attempt, e.status().retryAt - clock.now()], [1, 1000]);
  assert.match(e.status().reason, /-version 5 秒内没有结束/);
  assert.equal(fake.children.length, 0);
});

// 让第 n 次 -version 超时，等它进退避。
async function timeOutProbe(e, fake, clock, n) {
  await until(() => fake.versions.length === n && clock.pending() === 1, clock);
  clock.advance(5000);
  await until(() => state(e) === 'backoff' && e.status().attempt === n, clock);
}

test('a version probe that times out once is followed by a normal start, without losing the previous exit', async t => {
  const dir = stateDir(t);
  mkdirSync(join(dir, 'vm'), { recursive: true });
  writeFileSync(join(dir, 'vm', 'last-exit.json'), JSON.stringify({ previousExit: 'abnormal' }));
  const { engine: e, fake, clock, restarts } = engine(t, { dir, fake: fakeSpawn({ versionHangs: 1 }) });
  const since = clock.now();
  e.start();
  await timeOutProbe(e, fake, clock, 1);
  assert.equal(e.downSince, since);
  clock.advance(1000);
  await until(() => state(e) === 'ready', clock);
  assert.equal(fake.versions.length, 2);
  assert.equal(fake.children.length, 1);
  assert.deepEqual(restarts.map(r => r.previousExit), ['abnormal']);
  assert.equal(e.downSince, null);
});

test('repeated version probe timeouts back off to a fixed low rate and never stop for good', async t => {
  const { engine: e, fake, clock } = engine(t, { fake: fakeSpawn({ versionHangs: 10 }) });
  e.start();
  const delays = [];
  for (let n = 1; n <= 10; n++) {
    await timeOutProbe(e, fake, clock, n);
    delays.push((e.status().retryAt - clock.now()) / 1000);
    clock.advance(e.status().retryAt - clock.now());
  }
  assert.deepEqual(delays, [1, 2, 4, 8, 16, 32, 60, 300, 300, 300]);
  await until(() => state(e) === 'ready', clock);
  assert.equal(fake.children.length, 1);
});

test('stopping while a probe retry is pending starts nothing more', async t => {
  const { engine: e, fake, clock } = engine(t, { fake: fakeSpawn({ versionHangs: true }) });
  e.start();
  await timeOutProbe(e, fake, clock, 1);
  await e.stop();
  assert.equal(clock.pending(), 0);
  clock.advance(3_600_000);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual([fake.versions.length, fake.children.length, fake.probesLeft, state(e)], [1, 0, 0, 'stopped']);
});

test('stopping during a retried probe, or while it is being spawned, leaves no probe behind', async t => {
  const { engine: e, fake, clock } = engine(t, { fake: fakeSpawn({ versionHangs: true }) });
  e.start();
  await timeOutProbe(e, fake, clock, 1);
  clock.advance(1000);
  await until(() => fake.versions.length === 2 && clock.pending() === 1, clock);
  await e.stop();
  assert.deepEqual([fake.versionKills, fake.probesLeft, fake.children.length], [['SIGKILL'], 0, 0]);

  let release;
  const slow = engine(t, { fake: fakeSpawn({ versionHangs: true, versionGate: new Promise(resolve => { release = resolve; }) }) });
  slow.engine.start();
  await until(() => slow.fake.versions.length === 1, slow.clock);
  const stopped = slow.engine.stop();
  release();
  await stopped;
  assert.deepEqual([slow.fake.versionKills, slow.fake.probesLeft, slow.fake.children.length], [['SIGKILL'], 0, 0]);
});

test('a binary whose version cannot be read is not retried', async t => {
  const { engine: e, fake, clock } = engine(t, { fake: fakeSpawn({ version: ' ' }) });
  await e.start();
  assert.equal(state(e), 'unavailable');
  assert.match(e.status().reason, /读不出引擎版本/);
  assert.deepEqual([clock.pending(), fake.versions.length], [0, 1]);
});

test('data without a version record is not opened', async t => {
  const dir = stateDir(t);
  mkdirSync(join(dir, 'vm', 'data'), { recursive: true });
  writeFileSync(join(dir, 'vm', 'data', 'part'), 'x');
  const { engine: e, fake } = engine(t, { dir });
  await e.start();
  assert.equal(state(e), 'incompatible');
  assert.equal(fake.children.length, 0);
  assert.deepEqual(readdirSync(join(dir, 'vm')), ['data']);
});

test('a missing binary leaves the engine unavailable without retrying', async t => {
  const dir = stateDir(t);
  const { engine: e, fake, clock } = engine(t, { dir, locate: () => locateEngine({ override: join(dir, 'nope') }) });
  await e.start();
  assert.equal(state(e), 'unavailable');
  assert.match(e.status().reason, /找不到引擎/);
  assert.equal(fake.children.length, 0);
  assert.equal(clock.pending(), 0);
});

test('locates the engine in the platform package and explains why it cannot', async t => {
  const dir = stateDir(t), bin = join(dir, 'pkg', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(dir, 'pkg', 'package.json'), '{}');
  writeFileSync(join(bin, 'victoria-metrics'), '#!/bin/sh\n');
  const resolve = name => { assert.equal(name, '@coda-console/observe-vm-linux-arm64/package.json'); return join(dir, 'pkg', 'package.json'); };
  assert.match((await locateEngine({ platform: 'linux-arm64', override: null, resolve })).reason, /不可执行/);
  chmodSync(join(bin, 'victoria-metrics'), 0o755);
  assert.deepEqual(await locateEngine({ platform: 'linux-arm64', override: null, resolve }), { path: join(bin, 'victoria-metrics') });
  assert.match((await locateEngine({ platform: 'win32-x64', override: null })).reason, /不支持/);
  const missing = () => { throw Object.assign(new Error('nope'), { code: 'MODULE_NOT_FOUND' }); };
  assert.match((await locateEngine({ platform: 'darwin-arm64', override: null, resolve: missing })).reason, /@coda-console\/observe-vm-darwin-arm64/);
});

test('an explicit override bypasses the platform package', async t => {
  const dir = stateDir(t), bin = join(dir, 'vm-dev');
  writeFileSync(bin, '#!/bin/sh\n');
  const resolve = () => { throw new Error('不该查平台包'); };
  assert.match((await locateEngine({ platform: 'win32-x64', override: bin, resolve })).reason, /不可执行/);
  chmodSync(bin, 0o755);
  assert.deepEqual(await locateEngine({ platform: 'win32-x64', override: bin, resolve }), { path: bin });
  assert.match((await locateEngine({ override: join(dir, 'nope'), resolve })).reason, /找不到引擎/);
});
