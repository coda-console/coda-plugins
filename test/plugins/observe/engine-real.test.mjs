// 真实引擎：本机有 VictoriaMetrics 二进制才跑（CODA_OBSERVE_VM_BINARY，或先用 scripts/stage-observe-vm.mjs 放进平台子包），没有就跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn as spawnChild, execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, ENGINE_VERSION, locateEngine } from '../../../plugins/observe/lib/engine.mjs';
import { envBinary, stateDir } from './fakes.mjs';

const binary = envBinary
  || fileURLToPath(new URL(`../../../plugins/observe-vm-${process.platform}-${process.arch}/bin/victoria-metrics`, import.meta.url));
let present = true;
try { accessSync(binary, constants.X_OK); } catch { present = false; }

// 同 coda.spawn 的句柄：两路输出是流，exited 在退出且输出流结束后给出 { code, signal }。
function spawn(program, args, options) {
  const child = spawnChild(program, args, { cwd: options.cwd, stdio: 'pipe' });
  spawned.push({ pid: child.pid, args });
  return { pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: signal => child.kill(signal),
    exited: new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal }))) };
}
const spawned = [];

async function waitFor(cond, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) if (await cond()) return;
  throw new Error('等待超时');
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a real engine refuses anonymous access, reads back authenticated writes and comes back after kill -9', { skip: !present && `没有引擎二进制：${binary}` }, async t => {
  const version = execFileSync(binary, ['-version'], { encoding: 'utf8' }).trim();
  t.diagnostic(`引擎 ${binary}：${version}`);
  assert.ok(version.includes(`-v${ENGINE_VERSION}-`), version);

  const dir = stateDir(t);
  const engine = new Engine({ stateDir: dir, spawn, locate: () => locateEngine({ override: binary }) });
  const restarts = [];
  engine.onRestart(event => restarts.push(event));
  t.after(() => engine.stop());
  await engine.start();
  assert.equal(engine.status().state, 'ready', engine.status().reason);
  const first = engine.access();
  t.diagnostic(`就绪：pid ${engine.status().pid}，${first.url}，previousExit ${restarts[0].previousExit}`);

  const { args } = spawned.find(({ args }) => args[0] !== '-version');
  const passwordFile = new URL(args.find(arg => arg.startsWith('-httpAuth.password=')).slice('-httpAuth.password='.length)).pathname;
  const password = readFileSync(passwordFile, 'utf8');
  assert.ok(password.length >= 32 && !args.some(arg => arg.includes(password)));

  const line = JSON.stringify({ metric: { __name__: 'observe_selftest_total', node: 'n1' }, values: [7], timestamps: [Date.now() - 60_000] }) + '\n';
  const anonymousRead = await fetch(`${first.url}/api/v1/query?query=1`);
  const anonymousWrite = await fetch(`${first.url}/api/v1/import`, { method: 'POST', body: line });
  t.diagnostic(`不带凭据：读 ${anonymousRead.status}，写 ${anonymousWrite.status}`);
  assert.equal(anonymousRead.status, 401);
  assert.equal(anonymousWrite.status, 401);

  const write = await fetch(`${first.url}/api/v1/import`, { method: 'POST', body: line, headers: first.headers });
  assert.equal(write.status, 204);
  assert.equal((await fetch(`${first.url}/internal/force_flush`, { method: 'POST', headers: first.headers })).status, 200);
  const exported = async access => {
    const response = await fetch(`${access.url}/api/v1/export?match[]=observe_selftest_total`, { headers: access.headers });
    return response.status === 200 ? await response.text() : '';
  };
  await waitFor(async () => (await exported(first)).includes('"values":[7]'));
  t.diagnostic(`带凭据写入后查回：${(await exported(first)).trim()}`);

  const pid = engine.status().pid;
  process.kill(pid, 'SIGKILL');
  await waitFor(() => restarts.length === 2 && engine.status().state === 'ready');
  const second = engine.access();
  t.diagnostic(`kill -9 ${pid} 后重启：pid ${engine.status().pid}，代次 ${restarts[1].generation}，previousExit ${restarts[1].previousExit}`);
  assert.equal(restarts[1].previousExit, 'abnormal');
  assert.notEqual(engine.status().pid, pid);
  assert.notEqual(second.headers.authorization, first.headers.authorization);
  assert.equal((await fetch(`${second.url}/api/v1/query?query=1`, { headers: first.headers })).status, 401);
  // 强杀前没落盘的样本会丢，由后续的重放日志补回（提案 4.8、第十节），这里只记下实测结果。
  t.diagnostic(`kill -9 前写入的样本重启后${(await exported(second)).includes('"values":[7]') ? '仍在' : '不在（未落盘，待重放）'}`);

  const last = engine.status().pid;
  await engine.stop();
  assert.equal(alive(last), false);
  // SIGTERM 后引擎正常退出（退出码 0），重启时的异常已交给重放方，下一代模块据此判 clean。
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'vm', 'last-exit.json'), 'utf8')), { previousExit: 'clean' });
  assert.deepEqual(spawned.map(({ args }) => args[0] === '-version'), [true, false, false]);
});
