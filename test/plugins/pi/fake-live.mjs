// The real Pi entry against fixtures-fake-pi.mjs (no model, credentials or network), driven by this repository's runtime
// checker (scripts/check-plugin-runtime.mjs: handshake, or with live the instructions, prompt, cancel and session/load in a
// new process), plus what the fake Pi saw. Replaces the original repository's run of @coda-console/plugin-check 0.5.8,
// whose checker now lives here as check-plugin-runtime.mjs. Steering, which that checker does not send, is in fake-live.test.mjs.
import { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { ProcessScope, minimalEnv } from '../../../plugins/pi/scripts/process-scope.mjs';
import { MIN_PI_VERSION } from '../../../plugins/pi/agent/pi-command.mjs';
import { pluginDir } from '../plugin.mjs';

const root = pluginDir('pi');
const checker = fileURLToPath(new URL('../../../scripts/check-plugin-runtime.mjs', import.meta.url));

// The checker's results by rule, `{ rule: [status, …] }`.
const rules = report => Object.groupBy(report.results, r => r.rule);
const passed = (report, rule) => rules(report)[rule]?.length > 0 && rules(report)[rule].every(r => r.status === 'pass');

export function assertResumeEvidence(report, records) {
  assert.ok(passed(report, 'live.load'), 'checker 必须明确验证新进程 session/load 与恢复后的回合');
  const rpcStarts = records.flatMap((record, index) => record.kind === 'start' && record.args[record.args.indexOf('--mode') + 1] === 'rpc' ? [{ record, index }] : []);
  assert.ok(rpcStarts.length >= 2, '恢复必须启动第二个 Pi RPC 进程');
  const [first, second] = rpcStarts;
  const sessionId = record => record.args[record.args.indexOf('--session-id') + 1];
  assert.ok(first.record.args.includes('--session-id') && sessionId(first.record), '首次 RPC 启动必须有 session-id');
  assert.ok(second.record.args.includes('--session-id') && sessionId(second.record), '恢复 RPC 启动必须有 session-id');
  assert.equal(sessionId(second.record), sessionId(first.record), '恢复必须沿用首次 RPC 的 session-id');
  assert.ok(Number.isInteger(second.record.pid), '恢复 trace 必须记录 Pi 进程身份');
  assert.ok(records.slice(second.index + 1).some(record => record.kind === 'rpc' && record.command?.type === 'prompt' && record.pid === second.record.pid), '第二次 RPC 启动后必须由该进程再次执行 prompt');
}

// The checker cancels its third turn in the first Pi a fixed time after sending it (live.cancel has already checked the
// turn came back cancelled). The cancel may find that turn already with Pi, which holds it until abort, or still being
// prepared in the entry, which ends it there without Pi: which of the two is read from the prompts the first Pi received.
export function assertCancelEvidence(records) {
  const pid = records.find(r => r.kind === 'start' && r.args[r.args.indexOf('--mode') + 1] === 'rpc').pid;
  const first = records.filter(r => r.pid === pid), prompts = first.flatMap((r, i) => r.command?.type === 'prompt' ? [i] : []);
  if (prompts.length === 2) return;
  assert.equal(prompts.length, 3, '首个 Pi 只应收到检查词、普通回合与被取消的一轮');
  const after = first.slice(prompts[2] + 1);
  assert.ok(after.some(r => r.command?.type === 'abort'), '已到 Pi 的一轮被取消时 abort 未执行');
  assert.ok(after.some(r => r.kind === 'settled' && r.aborted), '取消必须真正结束活动轮次');
}

// A copy of the plugin whose `pi.commandPath` defaults to the fake Pi, in a fresh directory: `{ temp, plugin, fake, trace }`.
export function fakePlugin({ transformEntry } = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'pi-fake-live-'));
  const plugin = join(temp, 'plugin'), fake = join(temp, 'pi'), trace = join(temp, 'trace.jsonl');
  cpSync(join(root, 'agent'), join(plugin, 'agent'), { recursive: true });
  // Regression tests may alter only the isolated copy, never the repository entry.
  if (transformEntry) {
    const entry = join(plugin, 'agent/entry.mjs');
    writeFileSync(entry, transformEntry(readFileSync(entry, 'utf8')));
  }
  cpSync(join(root, 'icons'), join(plugin, 'icons'), { recursive: true });
  cpSync(join(root, 'package-lock.json'), join(plugin, 'package-lock.json'));
  writeFileSync(fake, `#!${process.execPath}\n${readFileSync(new URL('./fixtures-fake-pi.mjs', import.meta.url), 'utf8')}`, { mode: 0o755 });
  const manifest = JSON.parse(readFileSync(join(root, 'package.json')));
  manifest.contributes.configuration.properties['pi.commandPath'].default = fake;
  writeFileSync(join(plugin, 'package.json'), JSON.stringify(manifest));
  return { temp, plugin, fake, trace };
}

// The checker's JSON report; rejects when it does not pass (its report on the error's `report`) or the evidence is missing.
export async function checkFakeLive({ live = true, fail, version, transformEntry } = {}) {
  const { temp, plugin, trace } = fakePlugin({ transformEntry }), scope = new ProcessScope().listen();
  try {
    let report;
    try {
      // The checker's live turns in the first Pi are the check word, a prompt, then the one it cancels: that third prompt,
      // if it reaches Pi, stays open until the cancel reaches Pi as abort, however late the checker sends it. The others
      // end as they answer.
      report = JSON.parse((await scope.run(process.execPath, [checker, plugin, live ? '--live' : '--agent', '--json'], {
        env: { ...minimalEnv(temp), FAKE_PI_TRACE: trace, FAKE_PI_HOLD: '3', ...(fail ? { FAKE_PI_FAIL: fail } : {}), FAKE_PI_VERSION: version ?? MIN_PI_VERSION }, cwd: temp, timeout: 60000, grace: 3000,
      })).stdout);
    } catch (error) {
      if (error.stdout) error.report = JSON.parse(error.stdout);
      throw error;
    }
    const records = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
    if (live) {
      for (const rule of ['agent.initialize', 'live.instructions', 'live.prompt', 'live.cancel']) assert.ok(passed(report, rule), `${rule} 未通过`);
      // The checker opens a separate session to verify declared modes before the live turns.
      const liveStart = records.findIndex(r => r.kind === 'start' && r.args.includes('--append-system-prompt'));
      assert.notEqual(liveStart, -1, '必须传递系统提示词');
      const liveRecords = records.slice(liveStart);
      assertResumeEvidence(report, liveRecords);
      for (const type of ['get_state', 'get_available_models', 'get_commands', 'prompt']) assert.ok(records.some(r => r.command?.type === type), `${type} 未执行`);
      assertCancelEvidence(liveRecords);
      assert.ok(records.some(r => r.kind === 'start' && r.args.includes('--print')), '必须运行标题子进程');
      assert.ok(records.some(r => r.kind === 'close' || r.kind === 'term'), '必须关闭 Pi');
    }
    return report;
  } finally { try { await scope.cleanup(); } finally { rmSync(temp, { recursive: true, force: true }); } }
}
