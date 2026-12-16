// 真实引擎上的上报链路：本机有 VictoriaMetrics 二进制才跑（同 engine-real.test.mjs），没有就跳过。
// 拿到「已写入」回执后立刻 kill -9，等引擎重启、账本重放完，数据要查得到；再连着强杀两次（重放后、落盘前又被杀）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn as spawnChild } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, locateEngine } from '../../../plugins/observe/lib/engine.mjs';
import { Inbox } from '../../../plugins/observe/lib/inbox.mjs';
import { Journal } from '../../../plugins/observe/lib/journal.mjs';
import { VmWriter } from '../../../plugins/observe/lib/vm.mjs';
import { MINUTE, report } from './fake-vm.mjs';
import { envBinary, stateDir } from './fakes.mjs';

const binary = envBinary
  || fileURLToPath(new URL(`../../../plugins/observe-vm-${process.platform}-${process.arch}/bin/victoria-metrics`, import.meta.url));
let present = true;
try { accessSync(binary, constants.X_OK); } catch { present = false; }

function spawn(program, args, options) {
  const child = spawnChild(program, args, { cwd: options.cwd, stdio: 'pipe' });
  return { pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: signal => child.kill(signal),
    exited: new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal }))) };
}

async function waitFor(cond, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 20))) if (await cond()) return;
  throw new Error('等待超时');
}

test('a real engine: windows receipted as written survive kill -9, and two kills in a row, through the journal replay', { skip: !present && `没有引擎二进制：${binary}` }, async t => {
  const dir = stateDir(t);
  const engine = new Engine({ stateDir: dir, spawn, locate: () => locateEngine({ override: binary }) });
  const gate = () => engine.status().state === 'ready' ? { ok: true } : { ok: false, reasonCode: 'engine', reason: '引擎不在就绪状态' };
  const journal = new Journal({ dir: join(dir, 'journal'), engine, gate, writer: new VmWriter() });
  await journal.open();
  const replays = [];
  engine.onRestart(event => replays.push({ event, done: journal.onEngineRestart(event) }));
  const inbox = new Inbox({ journal });
  inbox.local = { machine: 'machine-real', node: 'n1' };
  const caller = { machine: 'machine-real', plugin: 'real-test' };
  t.after(async () => { await journal.stop(); await engine.stop(); });

  // 等第 n 次就绪及其重放结束。
  const restarted = async n => {
    await waitFor(() => replays.length >= n);
    await replays[n - 1].done;
    assert.equal(journal.status().replaying, null);
    return replays[n - 1].event;
  };
  const kill = () => { const { pid } = engine.status(); process.kill(pid, 'SIGKILL'); return pid; };
  const exported = async name => {
    const { url, headers } = engine.access();
    await fetch(`${url}/internal/force_flush`, { method: 'POST', headers });
    const text = await (await fetch(`${url}/api/v1/export?match[]=${encodeURIComponent(name)}`, { headers })).text();
    return text.split('\n').filter(Boolean).map(JSON.parse).flatMap(s => s.values.map((v, i) => [s.timestamps[i], v])).sort((a, b) => a[0] - b[0]);
  };

  await engine.start();
  assert.equal(engine.status().state, 'ready', engine.status().reason);
  await restarted(1);
  const T0 = Math.floor(Date.now() / MINUTE) * MINUTE - 5 * MINUTE;

  // 一次强杀：拿到回执立刻 kill -9。旁边直接写一条不进账本的样本作对照，看强杀会不会丢没落盘的数据。
  const first = await inbox.report(report(T0, { value: 11 }), caller);
  assert.equal(first.state, 'written');
  const { url, headers } = engine.access();
  const control = JSON.stringify({ metric: { __name__: 'observe_control_total', node: 'n1' }, values: [1], timestamps: [T0 + MINUTE] }) + '\n';
  assert.equal((await fetch(`${url}/api/v1/import`, { method: 'POST', body: control, headers })).status, 204);
  const pid1 = kill();
  const event2 = await restarted(2);
  assert.equal(event2.previousExit, 'abnormal');
  t.diagnostic(`kill -9 ${pid1}：重启后 previousExit=${event2.previousExit}，重放 ${journal.health.replayed} 个窗口`);
  t.diagnostic(`不进账本的对照样本强杀后${(await exported('observe_control_total')).length ? '仍在' : '丢了（没落盘）'}`);
  assert.deepEqual(await exported('requests_total'), [[T0 + MINUTE, 11]]);
  assert.deepEqual((await exported('observe_window_complete')).map(([, v]) => v), [1]);

  // 连续两次强杀：第二个窗口回执后强杀，重放一完成（离落盘周期 5 秒还远）又强杀。
  const second = await inbox.report(report(T0 + MINUTE, { value: 22 }), caller);
  assert.equal(second.state, 'written');
  const pid2 = kill();
  await restarted(3);
  const pid3 = kill();
  const event4 = await restarted(4);
  t.diagnostic(`连续强杀 ${pid2}、${pid3}：第二次重放后 previousExit=${event4.previousExit}，累计重放 ${journal.health.replayed} 个窗口`);
  assert.equal(event4.previousExit, 'abnormal');
  const values = await exported('requests_total');
  t.diagnostic(`两次强杀后查回：${JSON.stringify(values)}`);
  assert.deepEqual(values, [[T0 + MINUTE, 11], [T0 + 2 * MINUTE, 22]]);
  assert.equal(journal.status().retained, 2);
  // 去重口径：同一窗口重放了好几遍，查回仍各只有一个样本。
  assert.equal((await exported('latency_seconds_bucket')).length, 6);
});
