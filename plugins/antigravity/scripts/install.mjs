#!/usr/bin/env node
// The install command of the plugin's `agy` tool (`contributes.tools`), which is also the `install` operation of `coda/resource@1`.
// Coda runs it on a machine where the tool is missing, too old or broken (when the plugin is installed or updated, and when the
// user asks for the repair), and finds the tool and asks its version again once it ends; whether it is there, and new enough, is
// Coda's to judge, not this script's. What it runs depends on whether Coda has a CLI to hand over (CODA_TOOLS: a tool that is too
// old or broken still has its path there, a missing one has none). With none, Google's installer puts the latest in ~/.local/bin.
// With one, `agy update` of that CLI brings it up to date: Google's installer does nothing where the `agy` it would write exists
// (it says the CLI updates itself, and exits 0), so it cannot upgrade. What it prints goes to standard error with the rest of its
// story; ended well, this prints `{}` (the operation's result). If it fails, one line says how.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agyTool } from './agy.mjs';

// The installer ends with `agy install`, which adds ~/.local/bin to the PATH of the shell profiles that exist and has no switch the
// installer passes on (`--skip-path`): so it runs with a temporary directory as its HOME (its staging and profile edits go there,
// and are removed) and `--dir` puts the binary in the real ~/.local/bin.
export function runInstaller() {
  const scratch = mkdtempSync(join(tmpdir(), 'coda-antigravity-'));
  try {
    return spawnSync('bash', ['-c', 'set -o pipefail; curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir "$1"', 'bash', join(homedir(), '.local/bin')],
      { stdio: ['ignore', 2, 2], env: { ...process.env, HOME: scratch } });
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
export const runUpdate = agy => spawnSync(agy, ['update'], { stdio: ['ignore', 2, 2], timeout: 5 * 60_000 });

// What to say on standard error when it fails, else null. `agy`: the CLI Coda handed over, null for none.
export function install(agy = agyTool(), { installer = runInstaller, update = runUpdate } = {}) {
  const what = agy ? 'agy update' : 'Antigravity 安装器';
  const ran = agy ? update(agy) : installer();
  if (ran.error?.code === 'ETIMEDOUT') return `${what}超时`;
  if (ran.error) return `${what}没能启动：${ran.error.code ?? ran.error.message}`;
  if (ran.status === 0) return null;
  return `${what}失败（${ran.status === null ? `被信号 ${ran.signal} 结束` : `退出码 ${ran.status}`}）`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const failed = install();
  if (failed) { console.error(failed); process.exit(1); }
  console.log('{}');
}
