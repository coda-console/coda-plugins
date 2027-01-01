import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { acpArgs } from '../scripts/agy.mjs';
import { antigravityAdapter } from './lend-adapter.mjs';
import { translateInstructions } from './instructions.mjs';
import { Turns } from './turns.mjs';
import { some, toldAsItGoes, withUsage } from './usage.mjs';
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
// Core never supplies the offline model profile or temporary login.
const profile = given ? JSON.parse(await readFile(given, 'utf8')) : undefined;
const storage = token ? { tokenFile: token } : undefined;
let fault;
const adapter = antigravityAdapter({ profile, storage, report: reason => { fault = reason; },
  requestProjectRoot: testProjectRoot === '1' || !given && !token && process.env.CODA_AGENT_POLICY !== 'packaged' });
const bindingFile = join(directory, 'sandbox.json');
const restoring = method => method === 'session/load' || method === 'session/resume';
const binding = await readBinding(bindingFile) ?? (restoring(request.method) ? nocturne : undefined);
const located = await selectLayer(candidates, adapter.descriptor, stop.signal, { binding, requestProjectRoot: adapter.requestProjectRoot });
const { harness } = adapter.descriptor;
if (located.supported && harness.source) harness.argv = acpArgs(harness.source, harness.argv);
// agy may finish normally after a failed refresh save. Report it on that ACP reply once.
const pending = new Map();
function track({ method, id, params }) {
  turns.heard({ method, id, params });
  if (opening.includes(method) || method === 'session/prompt') pending.set(id, method);
  live.asked({ method, id, params });
  if (method === 'session/prompt') flush.push(...turns.begin(id, params?.sessionId));
}
// Upstream error notices are told as the turn's error, and a turn that stops at a colon is gone on with, as the ordinary entry does. The guest's
// transcript is out of reach, so only what ACP says counts.
const input = new PassThrough(); // what Coda says and what Turns asks, a whole line at a time
const turns = new Turns({ input: () => !fault && input.writable ? input : null, changed: sessionId => live.changed(sessionId) });
// What a turn uses, told as it goes to a borrower that takes it (usage.mjs).
const live = toldAsItGoes({ read: sessionId => turns.unsaid(sessionId), settled: (sessionId, report) => turns.settled(sessionId, report), write: message => process.stdout.write(JSON.stringify(message) + '\n') });
const flush = []; // what a new prompt lets go of is passed on before the next message from agy
let diagnostics; // for the project machine to read next to the answer, once the runner is started
const output = new PassThrough();
const OBJECT = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function attach(message) {
  const field = message.error ? 'error' : 'result';
  const value = message[field];
  const meta = field === 'error' ? value.data ?? undefined : value;
  if (!OBJECT(value) || (meta !== undefined && !OBJECT(meta))) return;
  const coda = { ...meta?._meta?.coda, runtimeDiagnostics: diagnostics };
  const _meta = { ...meta?._meta, coda };
  message[field] = field === 'error' ? { ...value, data: { ...value.data, _meta } } : { ...value, _meta };
}

// What the runner said before it exited is still to be screened, so Turns is only let go once everything buffered has been read.
async function* replies() {
  try { yield* screening(); } finally { turns.clear(); }
}
async function* lines() {
  yield* createInterface({ input: output });
  yield* turns.settle().map(message => JSON.stringify(message));
}
async function* screening() {
  for await (let line of lines()) {
    const message = line.trim() && JSON.parse(line);
    yield* flush.splice(0).map(held => JSON.stringify(held) + '\n');
    const screened = turns.screen(message);
    for (const held of screened.before) { yield JSON.stringify(held) + '\n'; live.written(held); }
    if (!screened.keep) continue;
    const kind = message.method ? undefined : pending.get(message.id); // by Coda's id, which Turns puts back
    if (!message.method && opening.includes(kind) && message.result && !fault) {
      try { await replaceCredentialFile(bindingFile, JSON.stringify(located.identity), stop.signal); }
      catch { fault = '无法保存会话沙箱绑定'; }
    }
    let reply = message;
    if (!message.method && pending.delete(message.id) && fault) {
      const error = { code: -32603, message: fault }, used = message.result?.usage ?? message.error?.data?._meta?.coda?.usage;
      reply = { jsonrpc: '2.0', id: message.id, error: kind === 'session/prompt' && some(used) ? withUsage(error, used) : error };
      fault = null;
    }
    if (kind === 'session/prompt' && diagnostics) attach(reply);
    // Turns may have changed the answer of a prompt; every other line goes on as it came.
    if (kind === 'session/prompt' || reply !== message) line = JSON.stringify(reply);
    yield line + '\n';
    // Read on only once the line is written (below): what is left of a session's usage is told right after its answer, or a report of `settle`.
    live.written(reply);
  }
  // Core ends the prompts agy left unanswered itself: what they used is told apart.
  if (lost) for (const report of turns.unanswered()) { yield JSON.stringify(report) + '\n'; live.written(report); }
}
void (async () => { for await (const line of replies()) if (!process.stdout.write(line)) await once(process.stdout, 'drain'); })();
// After the handshake, opening frames need the actual project environment.
const started = Promise.withResolvers();
let instructions;
let closing = false, lost = false; // Coda's input ended; agy ended while it had not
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
  closing = true;
}
const { code, readiness, preflight } = await runLend(adapter, { located, directory, callback, signal: stop.signal,
  output, input,
  onRuntime: runnerVersion => {
    diagnostics = { v: 1, substrate: 'nocturne', ...(runnerVersion && { runnerVersion }) };
    Readable.from(requests(), { objectMode: false }).pipe(input);
  },
  onState({ phase, projectEnvironment }) {
    if (phase !== 'running') return;
    instructions = projectInstructions(projectEnvironment);
    started.resolve();
  },
  onLog: log => console.error(log.message) });
lost = !closing && !stop.signal.aborted;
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
