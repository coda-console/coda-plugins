// The step of 在测试机上执行 that runs the command a session's testbed-sim handed over for a test device (scripts/testbed-sim.mjs),
// once the device is lent to it: in the session's directory, with the session's environment, as if testbed-sim had run it
// there; for an Android device, with `ANDROID_SERIAL` its adb address. Its commands see the device as theirs
// (`HOST_SIM_LEASE`), so that a project script calling testbed-sim again for it inside runs at once. The command's exit
// status is the step's output `exit_code`; the step itself succeeds, so that the status reaches testbed-sim as the command
// gave it.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import { constants } from 'node:os';
import { connect } from './android.mjs';
import { resolveDevice } from './resolve-device.mjs';

const spec = JSON.parse(readFileSync(process.env.SPEC, 'utf8'));
rmSync(process.env.SPEC, { force: true });
const env = { ...spec.env, HOST_SIM_LEASE: `coda-run:${spec.kind}` };
let ending = false;
// Cancelled (its task over, say): the step's process group is asked to stop, the command with it.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { ending = true; });
// adb run inside it talks to the Android device lent (README.md「安卓测试机」), never one the session's environment named.
// The device not found now, the command is not run: it would not know which device it is on.
let device;
try { device = resolveDevice(spec.kind); } catch (error) { process.stderr.write(`找不到测试机 ${spec.kind}，不执行：${error.message}\n`); done(1); }
if (device.platform === 'android') {
  try { connect(device.adb); } catch (error) { process.stderr.write(`${error.message}\n`); done(1); }
  env.ANDROID_SERIAL = device.adb;
}
const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env, stdio: 'inherit' });
child.on('error', error => { process.stderr.write(`执行不了：${error.message}\n`); done(127); });
// A cancel stops the step's whole process group at once: the command can end, and its close be handled, before this
// process has run its own handler for the same signal, and the cancel would end as a success. Deciding a moment later
// lets that handler run first.
child.on('close', (code, signal) => setTimeout(done, 100, code ?? 128 + (constants.signals[signal] ?? 0)));

// Its status to testbed-sim, and the end of this step.
function done(status) {
  appendFileSync(process.env.GITHUB_OUTPUT, `exit_code=${status}\n`);
  process.exit(ending ? 143 : 0);
}
