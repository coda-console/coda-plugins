#!/usr/bin/env node
// The install command of the plugin's `kimi` tool (`contributes.tools`), which is also the `install` operation of `coda/resource@1`.
// Coda runs it on a machine where the tool is missing, too old or broken (when the plugin is installed or updated, and when the
// user asks for the repair), and finds the tool and asks its version again once it ends; whether it is there, and new enough, is
// Coda's to judge, not this script's. It runs Kimi's own installer (install.sh), which puts SUPPORTED, the version the relay was
// checked against, in ~/.kimi-code/bin. What it prints goes to standard error with the rest of its story; ended well, this prints
// `{}` (the operation's result). If the installer fails, one line says how.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SUPPORTED } from '../agent/observe.mjs';

export const runInstaller = () => spawnSync('sh', [fileURLToPath(new URL('./install.sh', import.meta.url))], { stdio: ['ignore', 2, 2],
  env: { ...process.env, KIMI_VERSION: SUPPORTED } });

// What to say on standard error when the installer fails, else null.
export function install(run = runInstaller) {
  const ran = run();
  if (ran.error) return `Kimi 安装器没能启动：${ran.error.code ?? ran.error.message}`;
  if (ran.status === 0) return null;
  return `Kimi 安装器失败（${ran.status === null ? `被信号 ${ran.signal} 结束` : `退出码 ${ran.status}`}）`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const failed = install();
  if (failed) { console.error(failed); process.exit(1); }
  console.log('{}');
}
