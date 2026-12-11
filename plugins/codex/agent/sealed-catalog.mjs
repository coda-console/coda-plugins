import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isolatedCommand, nativeCodex, packagedCatalog } from './isolated-config.mjs';

const run = promisify(execFile);
export const hostCodexHome = host => host.CODEX_HOME || join(homedir(), '.codex');

export function prepareSealedRoot(directory) {
  for (const name of ['home', 'tmp', 'workspace']) mkdirSync(join(directory, name), { recursive: true, mode: 0o700 });
  return realpathSync(directory);
}

export async function readSealedCatalog(root, { executable = nativeCodex(), host = process.env, services, signal }) {
  const { command, args, cwd, env } = isolatedCommand({ executable, root, host, args: ['debug', 'models', '--bundled'] });
  let bundled;
  try {
    const { stdout } = await run(command, args, { cwd, env, signal, maxBuffer: 64 << 20 });
    bundled = JSON.parse(stdout);
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(`无法启动 Codex（${error.stderr?.trim().split('\n').at(-1) || error.message}）`);
  }

  let cached;
  try { cached = JSON.parse(readFileSync(join(hostCodexHome(host), 'models_cache.json'), 'utf8')); } catch {}
  const served = await services.list(signal);
  signal?.throwIfAborted();
  return packagedCatalog(bundled, served.map(model => model.model), cached);
}
