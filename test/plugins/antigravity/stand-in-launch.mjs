// A launch for openRun (friend-runtime.mjs) in place of startLayer, for the tests of openRun's own handling: `script`, a stand-in
// for `agy acp`, run by this node with `args` in the run's private home (HOME, as agy's is), with `env` as well. No Layer, no agy.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { layout } from '../../../plugins/antigravity/agent/sealed-runtime.mjs';

export const standIn = (script, { args = [], env = {} } = {}) => async run => {
  Object.assign(run, await layout(run.directory));
  Object.assign(run.probeStatus, { installed: true, credentials: 'ready' });
  const child = run.child = spawn(process.execPath, [script, ...args], { cwd: run.directory, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, HOME: run.home, ...env } });
  child.stdin.on('error', () => {});
  run.closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  await once(child, 'spawn');
};
