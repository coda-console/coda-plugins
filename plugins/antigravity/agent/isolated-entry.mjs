import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { UNBOUND } from '../isolated-runtime.mjs';
import { antigravityAdapter, layerConfig } from './lend-adapter.mjs';
import { translateInstructions } from './instructions.mjs';
import { replaceCredentialFile } from './lend-file.mjs';
import { compatibility, matches, nocturne, projectInstructions, readBinding, runLend, selectLayer, takeCandidates } from './lend.mjs';

const candidates = takeCandidates();
const { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback, CODA_ANTIGRAVITY_TEST_PROFILE: given,
  CODA_ANTIGRAVITY_TEST_LOGIN: token, CODA_ANTIGRAVITY_TEST_PROJECT_ROOT: testProjectRoot } = process.env;
if (!directory || !callback) throw new Error('缺少 Core 隔离运行时环境');
const stop = new AbortController();
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());

// mcp-forward waits for the first frame before it can report running.
async function firstFrame() {
  let frame = '';
  for await (const chunk of process.stdin.setEncoding('utf8').iterator({ destroyOnReturn: false })) {
    const end = chunk.indexOf('\n');
    if (end < 0) {
      frame += chunk;
      continue;
    }
    if (end + 1 < chunk.length) process.stdin.unshift(chunk.slice(end + 1));
    return frame + chunk.slice(0, end + 1);
  }
  return frame;
}
stop.signal.addEventListener('abort', () => process.stdin.push(null), { once: true });
const first = await firstFrame();
if (!first) process.exit(0);
const request = JSON.parse(first);
const opening = ['session/new', 'session/load', 'session/resume'];
const snapshot = layerConfig().snapshot && !await lstat(join(directory, UNBOUND)).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
// Core never supplies the offline model profile or temporary login.
const profile = given ? JSON.parse(await readFile(given, 'utf8')) : undefined;
const storage = token ? { tokenFile: token } : undefined;
let fault;
const adapter = antigravityAdapter({ snapshot, profile, storage, report: reason => { fault = reason; },
  requestProjectRoot: testProjectRoot === '1' || !given && !token && process.env.CODA_AGENT_POLICY !== 'packaged' });
const bindingFile = join(directory, 'sandbox.json');
const restoring = method => method === 'session/load' || method === 'session/resume';
const binding = await readBinding(bindingFile) ?? (restoring(request.method) ? nocturne : undefined);
const located = await selectLayer(candidates, adapter.descriptor, stop.signal, { binding, requestProjectRoot: adapter.requestProjectRoot });
// agy may finish normally after a failed refresh save. Report it on that ACP reply once.
const pending = new Map();
function track({ method, id }) {
  if (opening.includes(method) || method === 'session/prompt') pending.set(id, method);
}
const output = new PassThrough();
async function* replies() {
  for await (let line of createInterface({ input: output })) {
    const message = line.trim() && JSON.parse(line);
    if (!message.method && opening.includes(pending.get(message.id)) && message.result && !fault) {
      try { await replaceCredentialFile(bindingFile, JSON.stringify(located.identity), stop.signal); }
      catch { fault = '无法保存会话沙箱绑定'; }
    }
    if (!message.method && pending.delete(message.id) && fault) {
      line = JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: fault } });
      fault = null;
    }
    yield line + '\n';
  }
}
Readable.from(replies(), { objectMode: false }).pipe(process.stdout, { end: false });
// After the handshake, opening frames need the actual project environment.
const started = Promise.withResolvers();
let instructions;
async function* requests() {
  track(request);
  yield first;
  for await (let line of createInterface({ input: process.stdin })) {
    const message = line.trim() && JSON.parse(line);
    const opens = opening.includes(message.method);
    if (opens) {
      await started.promise;
      if (restoring(message.method) && !matches(await readBinding(bindingFile) ?? nocturne, located.identity)) {
        const error = { code: -32603, message: compatibility('binding-mismatch').message };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error }) + '\n');
        continue;
      }
    }
    if (instructions && opens) {
      try { translateInstructions(message.params, instructions); }
      catch (error) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: error.message } }) + '\n');
        continue;
      }
      line = JSON.stringify(message);
    }
    track(message);
    yield line + '\n';
  }
}
const { code, readiness, preflight } = await runLend(adapter, { located, directory, callback, signal: stop.signal,
  output, input: Readable.from(requests(), { objectMode: false }),
  onState({ phase, projectEnvironment }) {
    if (phase !== 'running') return;
    instructions = projectInstructions(projectEnvironment);
    started.resolve();
  },
  onLog: log => console.error(log.message) });
output.end();
if (readiness?.installed === false) {
  const message = readiness.catalog.reason;
  console.error(message);
  if (preflight && request.id != null && (request.method === 'initialize' || opening.includes(request.method))) {
    const reply = { jsonrpc: '2.0', id: request.id, error: { code: -32603, message } };
    await new Promise(resolve => process.stdout.write(JSON.stringify(reply) + '\n', resolve));
  }
}
process.stdin.destroy();
process.exitCode = code ?? 1;
