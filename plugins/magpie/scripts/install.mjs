#!/usr/bin/env node
// The `install` of the `magpie` tool (package.json contributes.tools.magpie). Coda runs it where magpie is missing or does not
// run, and, below the tool's `recommended`, once more as a soft upgrade when the plugin is installed or updated; whether magpie is
// there and new enough after it is Coda's finding again, not this script's: it finds nothing and compares no version.
// With no magpie handed over (CODA_TOOLS has no path for it), Magpie's own installer puts it in place (on Linux the terminal
// build). With one, `magpie update` brings that one up to date. It only puts the files in place: a gateway running the old ones
// is setup.mjs's to move over (`align`). A step that fails says which and why on one line of standard error.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { magpieTool } from './setup.mjs';

// How long each step may take, in ms, each within the ten minutes Coda gives an install command. `magpie update` has a download
// limit of its own, near ten minutes, which this one cuts short.
export const LIMITS = { installer: 8 * 60_000, update: 5 * 60_000 };

class Step extends Error {
  constructor(step, message) { super(message); this.step = step; }
}

// Magpie's installer as a command line; on Linux the terminal build, which needs no desktop libraries.
export const installer = (platform = process.platform) =>
  ['bash', '-c', 'set -o pipefail; curl -fsSL https://usemagpie.ai/install.sh | sh -s -- "$@"', 'bash', ...(platform === 'linux' ? ['--tui'] : [])];

// `command` run with standard input closed, in this script's process group (which Coda ends when it cancels the install), killed
// once `limit` ms pass. What it prints goes on to standard output (the story behind a failure), standard error being the one line
// of why; that is thrown as `step`: how it ended and the last line it said.
function run(step, what, [command, ...args], { limit, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    let tail = '';
    const said = chunk => { process.stdout.write(chunk); tail = `${tail}${chunk}`.slice(-4096); };
    child.stdout.on('data', said); child.stderr.on('data', said);
    // What it started may still hold its output open: that is not waited for.
    const timer = setTimeout(() => {
      child.kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy();
      reject(new Step(step, `${what} ${Math.round(limit / 1000)} 秒内没有结束`));
    }, limit);
    child.on('error', error => { clearTimeout(timer); reject(new Step(step, `${what} 没能启动：${error.code ?? error.message}`)); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const last = tail.split('\n').map(line => line.trim()).filter(Boolean).at(-1);
      if (code !== 0) reject(new Step(step, `${what} ${code === null ? `被信号 ${signal} 结束` : `退出码 ${code}`}${last ? `：${last}` : ''}`));
      else resolve();
    });
  });
}

// `magpie`: the path Coda handed over, null for none. `command`: the installer's command line; `limits`: as LIMITS; `env`: what
// the commands run with. What was done: `installed` or `updated`.
export async function install({ magpie, command = installer(), limits = LIMITS, env = process.env }) {
  if (!magpie) { await run('安装', 'Magpie 安装器', command, { limit: limits.installer, env }); return 'installed'; }
  await run('升级', 'magpie update', [magpie, 'update'], { limit: limits.update, env });
  return 'updated';
}

// The line a failure is told in: the step, then why.
export const told = error => `${error.step ?? '安装'}：${String(error.message).replace(/\s+/g, ' ')}`;

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { await install({ magpie: magpieTool() }); } catch (error) { console.error(told(error)); process.exitCode = 1; }
}
