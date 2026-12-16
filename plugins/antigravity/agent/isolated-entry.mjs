import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { UNBOUND } from '../isolated-runtime.mjs';
import { antigravityAdapter, layerConfig } from './lend-adapter.mjs';
import { runLend } from './lend.mjs';
import { signIn } from './sealed-runtime.mjs';

const { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback, CODA_ANTIGRAVITY_TEST_PROFILE: given,
  CODA_ANTIGRAVITY_TEST_LOGIN: token } = process.env;
if (!directory || !callback) throw new Error('缺少 Core 隔离运行时环境');
const stop = new AbortController();
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());

const manifest = layerConfig();
const snapshot = manifest.snapshot && !await lstat(join(directory, UNBOUND)).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
// Core never supplies the offline model profile or temporary login.
const profile = given ? JSON.parse(await readFile(given, 'utf8')) : undefined;
const login = token ? async () => signIn(await readFile(token, 'utf8')) : undefined;
const adapter = antigravityAdapter({ snapshot, profile, login });
const { code, readiness } = await runLend(adapter, { manifest, directory, callback, signal: stop.signal,
  onLog: log => console.error(log.message) });
if (readiness?.installed === false) console.error(readiness.catalog.reason);
process.stdin.destroy();
process.exitCode = code ?? 1;
