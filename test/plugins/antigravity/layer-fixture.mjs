// What a lent agy session in a real Layer is made of for the tests that drive one (layer-files.test.mjs, layer-commands.test.mjs):
// a signed HVF `layer` (CODA_TEST_AGY_LAYER, built from agent-layer with provider mounts and `guest.exec`) runs the original agy
// (CODA_TEST_AGY, default ~/.local/bin/agy), whose workspace mount and commands are served by this adapter
// (agent/files-provider.mjs) through the isolated runtime's MCP callback. agy's model is a local fake that scripts agy's own
// tools; no model request leaves the machine.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { fileDigest, startLayer } from '../../../plugins/antigravity/agent/layer.mjs';
import { openRun } from '../../../plugins/antigravity/friend-runtime.mjs';
import { FILES_SERVER, forwardTo } from './fake-project-files.mjs';

export const LAYER = process.env.CODA_TEST_AGY_LAYER;
export const AGY = process.env.CODA_TEST_AGY ?? join(homedir(), '.local/bin/agy');
export const BACKEND = process.env.CODA_TEST_CODA_BACKEND;
export const skip = !LAYER ? 'CODA_TEST_AGY_LAYER 未设置（指向带 Hypervisor 授权、支持提供方挂载与 guest.exec 的 agent-layer 构建）'
  : !existsSync(AGY) ? `没有 ${AGY}` : process.platform !== 'darwin' || process.arch !== 'arm64' ? '只在 Apple Silicon 上运行' : false;
export const exec = promisify(execFile);
export const WS = '/workspace/view/ws';
const MODEL = 'model.layer.test:8080';

// agy's own tools: its file tools on a path of the workspace, absolute, or as given (relative to agy's working directory, the
// mount's root); its command tool, waiting `wait` ms before it moves the command to the background.
export const read = (path, at = `${WS}/`) => ({ name: 'read_file', args: { Path: at + path } });
export const edit = (path, target, replacement, at = `${WS}/`) => ({ name: 'edit_file', args: { Path: at + path, Target: target, Replacement: replacement } });
export const command = (line, wait = 5000) => ({ name: 'run_command', args: { CommandLine: line, toolSummary: 'Test command', WaitMsBeforeAsync: wait } });

// Gemini API key mode answered here: a prompt `coda-step:<name>` of one of `scripts` gets its calls of agy's own tools, one per
// answer, then DONE; each tool result is kept under that name. `heard`: each text agy tells the model, in order (its prompts and
// its own notices, as of a background command's end).
export async function scriptedGemini(t, scripts) {
  const results = Object.fromEntries(Object.keys(scripts).map(name => [name, []])), heard = [];
  let current, step = 0;
  const server = createServer(async (request, response) => {
    const body = JSON.parse(await text(request));
    const parts = body.contents?.at(-1)?.parts ?? [];
    const tools = (body.tools ?? []).some(tool => tool.functionDeclarations?.length);
    const answered = parts.filter(part => part.functionResponse).map(part => part.functionResponse);
    const said = parts.map(part => part.text ?? '').join('\n');
    if (said) heard.push(said);
    let reply = [{ text: 'OK' }];
    const named = said.match(/coda-step:(\w+)/)?.[1];
    if (tools && !answered.length && Object.hasOwn(scripts, named)) [current, step] = [named, 0];
    if (tools && current && (answered.length || step === 0)) {
      results[current].push(...answered.map(answer => answer.response));
      reply = step < scripts[current].length ? [{ functionCall: scripts[current][step++] }] : [{ text: 'DONE' }];
      if (reply[0].text) current = undefined;
    }
    const answer = { candidates: [{ content: { role: 'model', parts: reply }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: 'fake' };
    const url = new URL(request.url, 'http://fake');
    if (url.searchParams.get('alt') === 'sse') return response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(answer)}\r\n\r\n`);
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(url.pathname.endsWith('streamGenerateContent') ? [answer] : answer));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port: server.address().port, results, heard };
}

// One lent session over openRun as the Core entry drives it, its callbacks to `callback`; `turn(on)` tells the project
// machine whether a turn is going, as Core's `toolActive` does, and `cancelled()` that the turn was cancelled (the backend then
// ends the processes the turn started).
export async function lend(t, { callback, scripts, turn = () => {}, cancelled = () => {} }) {
  const directory = await mkdtemp(join(tmpdir(), 'agy-layer-lend-'));
  const fake = await scriptedGemini(t, scripts);
  const roots = join(directory, 'roots.pem');
  await writeFile(roots, '');
  const profile = { settings: { modelProvider: 'gemini' }, tlsRoots: roots,
    env: [`GEMINI_API_KEY=fake-${randomBytes(8).toString('hex')}`, `GOOGLE_GEMINI_BASE_URL=http://${MODEL}/gemini`],
    tcp: { [MODEL]: `127.0.0.1:${fake.port}` } };
  const stop = new AbortController(), layer = { path: LAYER, sha256: await fileDigest(LAYER) };
  const native = await openRun({ directory: join(directory, 'run'), stop, signal: stop.signal, forward: forwardTo(callback),
    executable: async () => AGY, launch: (run, options) => startLayer(run, { ...options, layer, login: async () => '{}', profile }) });
  const asked = new Map();
  const pump = (async () => {
    for await (const message of native.output) if (!message.method && asked.has(message.id)) asked.get(message.id).resolve(message);
  })();
  let id = 0;
  const ask = (method, params) => {
    const waiting = Promise.withResolvers();
    asked.set(++id, waiting);
    native.send({ jsonrpc: '2.0', id, method, params }).catch(error => waiting.resolve({ error: { message: error.message } }));
    return waiting.promise;
  };
  const close = async () => { stop.abort(); await native.done; await pump.catch(() => {}); };
  // The session goes before its directory: one still running (a test that failed) is not left writing into it as it goes.
  t.after(close);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const result = message => { assert.ok(message.result, JSON.stringify(message.error)); return message.result; };
  result(await ask('initialize', { protocolVersion: 1, clientCapabilities: {}, _meta: { coda: { friendMcpNames: [], providerMcpNames: [FILES_SERVER] } } }));
  const opened = result(await ask('session/new', { cwd: '/project', mcpServers: [] }));
  // No MCP for agy in the Layer.
  assert.deepEqual(opened._meta.coda.friendMcpNames, []);
  return {
    results: fake.results, heard: fake.heard, close,
    // A turn of `name`'s script, ending as `stopReason`: its tool results.
    async prompt(name, stopReason = 'end_turn') {
      turn(true);
      try {
        assert.equal(result(await ask('session/prompt', { sessionId: opened.sessionId, prompt: [{ type: 'text', text: `coda-step:${name}` }] })).stopReason, stopReason);
      } finally { turn(false); }
      return fake.results[name];
    },
    // The turn going cancelled, as Coda cancels it.
    async cancel() {
      await native.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: opened.sessionId } });
      cancelled();
    },
    // The audit of the session's one Layer, once it ended: verified, and no TCP connection but to the fake model (no request
    // left the machine). `mount`: the mount's records.
    async audit() {
      await close();
      const root = join(directory, 'run', 'layer');
      const names = await readdir(root);
      assert.equal(names.length, 1, 'one Layer for the whole session');
      const [name] = names;
      const state = join(root, name, 'state');
      const report = JSON.parse((await exec(LAYER, ['verify', state])).stdout);
      const events = (await readFile(join(state, 'audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
      const model = createHash('sha256').update(MODEL).digest('hex');
      assert.deepEqual(events.filter(event => event.op === 'tcp-connect' && event.target !== model), []);
      return { report, events, mount: events.filter(event => event.op?.startsWith('mount-')) };
    },
  };
}
