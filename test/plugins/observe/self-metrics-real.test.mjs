// 真实引擎上的自身指标：引擎的 /metrics 带凭据读得到 CPU 时间（Linux 上还有常驻内存），读数经进程内传输写进同一个引擎，读回对得上。
// 实测 v1.158.0：darwin 的 /metrics 没有 process_resident_memory_bytes（上游只在 Linux 读 /proc），那一项就是缺口，不当 0。
// 本机有 VictoriaMetrics 二进制才跑（同 inbox-real.test.mjs），没有就跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn as spawnChild } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, locateEngine } from '../../../plugins/observe/lib/engine.mjs';
import { Inbox } from '../../../plugins/observe/lib/inbox.mjs';
import { Journal } from '../../../plugins/observe/lib/journal.mjs';
import { CATALOG, SelfMetrics } from '../../../plugins/observe/lib/self-metrics.mjs';
import { VmWriter } from '../../../plugins/observe/lib/vm.mjs';
import { Observe } from '../../../plugins/observe/main.mjs';
import { MINUTE } from './fake-vm.mjs';
import { envBinary, fakeClock, stateDir, until } from './fakes.mjs';

const binary = envBinary
  || fileURLToPath(new URL(`../../../plugins/observe-vm-${process.platform}-${process.arch}/bin/victoria-metrics`, import.meta.url));
let present = true;
try { accessSync(binary, constants.X_OK); } catch { present = false; }

function spawn(program, args, options) {
  const child = spawnChild(program, args, { cwd: options.cwd, stdio: 'pipe' });
  return { pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: signal => child.kill(signal),
    exited: new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal }))) };
}

test('a real engine: /metrics with credentials gives memory and CPU, they are reported as gauges by producer observe and read back from the engine', { skip: !present && `没有引擎二进制：${binary}` }, async t => {
  const dir = stateDir(t);
  const engine = new Engine({ stateDir: dir, spawn, locate: () => locateEngine({ override: binary }) });
  const gate = () => engine.status().state === 'ready' ? { ok: true } : { ok: false, reasonCode: 'engine', reason: '引擎不在就绪状态' };
  const journal = new Journal({ dir: join(dir, 'journal'), engine, gate, writer: new VmWriter() });
  await journal.open();
  engine.onRestart(event => journal.onEngineRestart(event));
  // 假时钟在十分钟前的整分钟：窗口都在过去；目录还没生效（CATALOG.from 在后面）时就从它起，窗口最多在未来十几小时，引擎收得下。
  const base = Math.max(Math.floor(Date.now() / MINUTE) * MINUTE - 10 * MINUTE, CATALOG.from);
  const clock = fakeClock(base + 25_000);
  const inbox = new Inbox({ journal, clock });
  inbox.local = { machine: 'machine-real', node: 'n1' };
  const observe = Object.assign(Object.create(Observe.prototype), { journal, engine, inbox, budget: { status: () => ({ paused: false, error: null }) } });
  observe.metrics = new SelfMetrics(observe, { clock });
  t.after(async () => { observe.metrics.stop(); await journal.stop(); await engine.stop(); });
  engine.start();
  await until(() => engine.status().state === 'ready' && journal.status().replaying === null, null, 0, 6000);

  // 引擎自己的 /metrics：带凭据读得到，不带凭据被拒。
  const { url, headers } = engine.access();
  assert.equal((await fetch(`${url}/metrics`)).status, 401);
  const text = await (await fetch(`${url}/metrics`, { headers })).text();
  assert.match(text, /^process_cpu_seconds_total [\d.]+$/m);
  const linux = process.platform === 'linux';
  assert.equal(/^process_resident_memory_bytes \d+$/m.test(text), linux);

  observe.metrics.start();
  clock.advance(35_000); // 第一个窗口封好，同时读第一次引擎资源
  await until(() => Number.isFinite(observe.metrics.cpu.value), null, 0, 6000);
  const memory = observe.metrics.memory.value, cpu = observe.metrics.cpu.value;
  assert.ok(cpu >= 0 && (linux ? memory > 1e6 : Number.isNaN(memory)), `${memory} ${cpu}`);
  await until(() => observe.metrics.stats().sent >= 1, null, 0, 6000);
  clock.advance(MINUTE); // 第二个窗口带着第一次读到的读数
  await until(() => observe.metrics.stats().sent >= 2, null, 0, 6000);

  const exported = async (name, more = '') => {
    const match = encodeURIComponent(`{__name__="${name}",producer="observe"${more}}`);
    const body = await (await fetch(`${url}/api/v1/export?match[]=${match}&start=${(base) / 1000}&end=${(base + 5 * MINUTE) / 1000}`, { headers })).text();
    return body.split('\n').filter(Boolean).map(JSON.parse).flatMap(line => line.timestamps.map((ts, i) => [ts, line.values[i]]));
  };
  assert.deepEqual(await exported('observe_engine_resident_memory_bytes'), linux ? [[base + 2 * MINUTE, memory]] : []);
  assert.deepEqual(await exported('observe_engine_cpu_seconds'), [[base + 2 * MINUTE, cpu]]);
  assert.deepEqual(await exported('observe_window_complete'), [[base + MINUTE, 1], [base + 2 * MINUTE, 1]]);
  // 引擎第一次就绪（没有上一代的停止记录，算 unknown）记在第一个窗口，第二个窗口显式报 0。
  assert.deepEqual(await exported('observe_engine_restarts_total', ',exit="unknown"'), [[base + MINUTE, 1], [base + 2 * MINUTE, 0]]);
  t.diagnostic(`${process.platform}：引擎常驻内存 ${memory} 字节，CPU ${cpu} 秒`);
});
