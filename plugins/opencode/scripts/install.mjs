// The install command of the plugin's `opencode` tool (`contributes.tools`). Coda runs it on a machine where the tool is
// missing, too old or broken (when the plugin is installed or updated, and when the user asks for the repair), and finds the
// tool and asks its version again once it ends; whether it is there, and new enough, is Coda's to judge, not this script's.
// It runs OpenCode's own installer (https://opencode.ai/v2/install, OpenCode 2's), which puts the latest in ~/.opencode/bin,
// leaving the shell's configuration alone. The installer's output goes to standard error; if it fails, one line says how.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const runInstaller = () =>
  spawnSync('bash', ['-c', 'set -o pipefail; curl -fsSL https://opencode.ai/v2/install | bash -s -- --no-modify-path'], { stdio: ['ignore', 2, 2] });

// What to say on standard error when the installer fails, else null.
export function install(run = runInstaller) {
  const ran = run();
  return ran.status === 0 ? null : `OpenCode 安装器失败（退出码 ${ran.status ?? ran.signal}）`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const failed = install();
  if (failed) { console.error(failed); process.exit(1); }
}
