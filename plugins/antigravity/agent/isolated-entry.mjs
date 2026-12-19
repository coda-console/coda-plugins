import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { UNBOUND } from '../isolated-runtime.mjs';
import { antigravityAdapter, layerConfig } from './lend-adapter.mjs';
import { translateInstructions } from './instructions.mjs';
import { projectInstructions, runLend } from './lend.mjs';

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
const storage = token ? { tokenFile: token } : undefined;
let fault;
const adapter = antigravityAdapter({ snapshot, profile, storage, report: reason => { fault = reason; },
  requestProjectRoot: !given && !token && process.env.CODA_AGENT_POLICY !== 'packaged' });
// agy may finish normally after a failed refresh save. Report it on that ACP reply once.
const pending = new Set();
const output = new PassThrough();
async function* replies() {
  for await (let line of createInterface({ input: output })) {
    const message = line.trim() && JSON.parse(line);
    if (!message.method && pending.delete(message.id) && fault) {
      line = JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: fault } });
      fault = null;
    }
    yield line + '\n';
  }
}
Readable.from(replies(), { objectMode: false }).pipe(process.stdout, { end: false });
// mcp-forward reads initialize before starting Layer. Only opening frames need the running state.
const started = Promise.withResolvers();
let instructions;
async function* requests() {
  for await (let line of createInterface({ input: process.stdin })) {
    const message = line.trim() && JSON.parse(line);
    const opening = ['session/new', 'session/load', 'session/resume'].includes(message.method);
    if (opening) await started.promise;
    if (instructions && opening) {
      try { translateInstructions(message.params, instructions); }
      catch (error) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: error.message } }) + '\n');
        continue;
      }
      line = JSON.stringify(message);
    }
    if (opening || message.method === 'session/prompt') pending.add(message.id);
    yield line + '\n';
  }
}
const { code, readiness } = await runLend(adapter, { manifest, directory, callback, signal: stop.signal,
  output, input: Readable.from(requests(), { objectMode: false }),
  onState({ phase, projectEnvironment }) {
    if (phase !== 'running') return;
    instructions = projectInstructions(projectEnvironment);
    started.resolve();
  },
  onLog: log => console.error(log.message) });
output.end();
if (readiness?.installed === false) console.error(readiness.catalog.reason);
process.stdin.destroy();
process.exitCode = code ?? 1;
