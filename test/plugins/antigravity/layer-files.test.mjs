// The project machine's workspace as a lent agy sees it, for real: a signed HVF `layer` (CODA_TEST_AGY_LAYER, built from
// agent-layer with provider mounts) runs the original agy (CODA_TEST_AGY, default ~/.local/bin/agy), whose workspace mount is
// served by this adapter (agent/files-provider.mjs) through the isolated runtime's MCP callback. The project machine is
// fake-project-files.mjs, or, with CODA_TEST_CODA_BACKEND (a coda checkout's `backend` at 9594e20 or later, its packages
// installed), the backend's own callback handling over a real checkout. agy's model is a local fake that scripts agy's own
// file tools; no model request leaves the machine.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { filesProvider } from '../../../plugins/antigravity/agent/files-provider.mjs';
import { fileDigest, startLayer } from '../../../plugins/antigravity/agent/layer.mjs';
import { openRun } from '../../../plugins/antigravity/friend-runtime.mjs';
import { FILES_SERVER, fakeProject, forwardTo } from './fake-project-files.mjs';

const LAYER = process.env.CODA_TEST_AGY_LAYER;
const AGY = process.env.CODA_TEST_AGY ?? join(homedir(), '.local/bin/agy');
const BACKEND = process.env.CODA_TEST_CODA_BACKEND;
const skip = !LAYER ? 'CODA_TEST_AGY_LAYER 未设置（指向带 Hypervisor 授权、支持提供方挂载的 agent-layer 构建）'
  : !existsSync(AGY) ? `没有 ${AGY}` : process.platform !== 'darwin' || process.arch !== 'arm64' ? '只在 Apple Silicon 上运行' : false;
const exec = promisify(execFile);
const WS = '/workspace/view/ws';
const NOTES = 'line one\nthe word BEFORE stays here\nline three\n';

// Gemini API key mode answered here: a prompt `coda-step:<name>` of one of `scripts` gets its calls of agy's own tools, one per
// answer, then DONE; each tool result is kept under that name.
async function scriptedGemini(t, scripts) {
  const results = Object.fromEntries(Object.keys(scripts).map(name => [name, []]));
  let current, step = 0;
  const server = createServer(async (request, response) => {
    const body = JSON.parse(await text(request));
    const parts = body.contents?.at(-1)?.parts ?? [];
    const tools = (body.tools ?? []).some(tool => tool.functionDeclarations?.length);
    const answered = parts.filter(part => part.functionResponse).map(part => part.functionResponse);
    const said = parts.map(part => part.text ?? '').join('\n');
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
  return { port: server.address().port, results };
}

// One lent session over openRun as the Core entry drives it, its callbacks to `callback`; `turn(on)` tells the project
// machine whether a turn is going, as Core's `toolActive` does.
async function lend(t, { callback, scripts, turn = () => {} }) {
  const directory = await mkdtemp(join(tmpdir(), 'agy-layer-files-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fake = await scriptedGemini(t, scripts);
  const roots = join(directory, 'roots.pem');
  await writeFile(roots, '');
  const profile = { settings: { modelProvider: 'gemini' }, tlsRoots: roots,
    env: [`GEMINI_API_KEY=fake-${randomBytes(8).toString('hex')}`, 'GOOGLE_GEMINI_BASE_URL=http://model.layer.test:8080/gemini'],
    tcp: { 'model.layer.test:8080': `127.0.0.1:${fake.port}` } };
  const stop = new AbortController(), layer = { path: LAYER, sha256: await fileDigest(LAYER) };
  const native = await openRun({ directory: join(directory, 'run'), stop, signal: stop.signal, core: true, layer: true, forward: forwardTo(callback),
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
  t.after(close);
  const result = message => { assert.ok(message.result, JSON.stringify(message.error)); return message.result; };
  result(await ask('initialize', { protocolVersion: 1, clientCapabilities: {}, _meta: { coda: { friendMcpNames: [], providerMcpNames: [FILES_SERVER] } } }));
  const opened = result(await ask('session/new', { cwd: '/project', mcpServers: [] }));
  assert.deepEqual(opened._meta.coda.friendMcpNames, []);
  return {
    results: fake.results, close,
    // A turn of `name`'s script: its tool results.
    async prompt(name) {
      turn(true);
      try {
        assert.equal(result(await ask('session/prompt', { sessionId: opened.sessionId, prompt: [{ type: 'text', text: `coda-step:${name}` }] })).stopReason, 'end_turn');
      } finally { turn(false); }
      return fake.results[name];
    },
    // The mount's audit records of the session's Layer, once it ended.
    async audit() {
      await close();
      const root = join(directory, 'run', 'layer');
      const [name] = await readdir(root);
      const state = join(root, name, 'state');
      const report = JSON.parse((await exec(LAYER, ['verify', state])).stdout);
      const events = (await readFile(join(state, 'audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse).filter(event => event.op?.startsWith('mount-'));
      return { report, events };
    },
  };
}

const read = path => ({ name: 'read_file', args: { Path: `${WS}/${path}` } });
const edit = (path, target, replacement) => ({ name: 'edit_file', args: { Path: `${WS}/${path}`, Target: target, Replacement: replacement } });
const failed = response => typeof response.error === 'string' && response.error.length > 0;

test('agy reads and edits workspace files with its own tools; a concurrent change, the safe mode and a revocation fail its writes', { skip, timeout: 300_000 }, async t => {
  const project = await fakeProject(t, { 'notes.txt': NOTES, 'src/a.js': 'a\n' });
  project.turn = false;
  const session = await lend(t, { callback: project.url, turn: on => { project.turn = on; }, scripts: {
    READ: [read('notes.txt'), read('src/a.js')],
    EDIT: [edit('notes.txt', 'BEFORE', 'AFTER')],
    CONFLICT: [edit('notes.txt', 'AFTER', 'AGAIN')],
    SAFE: [edit('notes.txt', 'AFTER', 'SAFE')],
    REVOKED: [read('notes.txt'), edit('notes.txt', 'line one', 'line 1')],
  } });

  const [notes, script] = await session.prompt('READ');
  assert.match(notes.output, /the word BEFORE stays here/);
  assert.match(script.output, /1: a/);

  const before = project.calls.length;
  const [edited] = await session.prompt('EDIT');
  assert.match(edited.output, /Made 1 replacement/);
  assert.equal(project.content('notes.txt'), NOTES.replace('BEFORE', 'AFTER'));
  assert.ok(project.calls.slice(before).some(call => call.op === 'commit' && call.path === 'notes.txt'), JSON.stringify(project.calls.slice(before)));

  // Another writer changes the file as agy's commit is on its way: agy's write fails, the other's stays.
  project.hold = op => { if (op === 'commit') { project.hold = async () => {}; project.change('notes.txt', 'another writer\n'); } };
  const [conflicted] = await session.prompt('CONFLICT');
  assert.ok(failed(conflicted), JSON.stringify(conflicted));
  assert.equal(project.content('notes.txt'), 'another writer\n');
  project.change('notes.txt', NOTES.replace('BEFORE', 'AFTER'));

  project.setMode('safe');
  const safeFrom = project.calls.length;
  const [safe] = await session.prompt('SAFE');
  assert.ok(failed(safe), JSON.stringify(safe));
  assert.equal(project.content('notes.txt'), NOTES.replace('BEFORE', 'AFTER'));
  assert.ok(!project.calls.slice(safeFrom).some(call => call.op === 'commit'), JSON.stringify(project.calls.slice(safeFrom)));

  project.setMode('full');
  project.revoke();
  const [unread, unwritten] = await session.prompt('REVOKED');
  assert.ok(failed(unread) && failed(unwritten), JSON.stringify([unread, unwritten]));
  assert.equal(project.content('notes.txt'), NOTES.replace('BEFORE', 'AFTER'));

  const { report, events } = await session.audit();
  assert.deepEqual([report.status, report.mode], ['success', 'arm64-hvf-v1']);
  const results = op => events.filter(event => event.op === op && event.target === 'notes.txt').map(event => event.result);
  assert.ok(results('mount-commit').includes('allow') && results('mount-commit').includes('conflict'), JSON.stringify(events));
  // The conflict as EBUSY on close, the safe mode as EROFS on open, the revocation as ESTALE: errnos as the project machine gave them.
  assert.ok(results('mount-close').includes('e16'), JSON.stringify(events));
  assert.ok(results('mount-open').includes('e30'), JSON.stringify(events));
  assert.ok(results('mount-stat').includes('e70'), JSON.stringify(events));
  t.diagnostic(`mount 审计：${JSON.stringify(Object.entries(Object.groupBy(events, event => `${event.op} ${event.result}`)).map(([key, list]) => `${key}×${list.length}`))}`);
});

// A guest listing the mount with /bin/ls: agy 1.5 has no tool of its own that lists a directory (its shell is refused in the
// Layer), so the readdir pages go through the same Layer mount, provider and callback with the system's `ls`.
test('a directory of the workspace is listed in pages through the mount', { skip, timeout: 60_000 }, async t => {
  const names = Array.from({ length: 1500 }, (_, i) => `f${String(i).padStart(4, '0')}.txt`);
  const project = await fakeProject(t, Object.fromEntries(names.map(name => [`src/${name}`, ''])));
  const dir = await mkdtemp('/tmp/agy-ls-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const provider = await filesProvider(join(dir, 'p'), FILES_SERVER, forwardTo(project.url));
  t.after(() => provider.close());
  const ls = '/bin/ls', policy = join(dir, 'policy.json');
  await writeFile(policy, JSON.stringify({ guest: { argv: [ls, '-1', `${WS}/src`], sha256: await fileDigest(ls), random: true,
    hardware: { calls: 1_000_000, exits: 1_000_000 }, mount: { path: WS, provider: 'workspace' } }, directories: ['ws'] }));
  const { stdout } = await exec(LAYER, ['guest', '-hardware', '-policy', policy, '-state', join(dir, 'state'), '-timeout', '30s',
    '-provider', `workspace=${provider.path}`], { maxBuffer: 1024 * 1024 });
  assert.deepEqual(stdout.trim().split('\n'), names);
  const pages = project.calls.filter(call => call.op === 'readdir' && call.path === 'src');
  assert.ok(pages.length > 1, JSON.stringify(pages.map(page => page.cookie)));
  assert.equal(JSON.parse((await exec(LAYER, ['verify', join(dir, 'state')])).stdout).status, 'success');
});

// The backend's own handling of the callback (isolated-adapter.mjs isolatedCallback over remote-mcp.mjs openRemoteMcp), as the
// project machine runs it, over a real checkout: the two sides of the contract met without a stand-in.
test('against the backend\'s own file callbacks: agy reads, edits and commits a file of a real checkout', {
  skip: skip || (!BACKEND && 'CODA_TEST_CODA_BACKEND 未设置（coda 仓 9594e20 起的 backend 目录，已装依赖）'), timeout: 300_000 }, async t => {
  const { openRemoteMcp, FILES_SERVER: named } = await import(join(BACKEND, 'src/components/session-config/remote-mcp.mjs'));
  const { isolatedCallback } = await import(join(BACKEND, 'src/components/session-config/isolated-adapter.mjs'));
  assert.equal(named, FILES_SERVER);
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'agy-backend-files-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const checkout = join(temp, 'checkout');
  await mkdir(checkout);
  await writeFile(join(checkout, 'notes.txt'), NOTES);
  const modes = ['safe', 'manual', 'auto', 'full'];
  const state = { active: true, checkout, participant: 'p', connectionGeneration: 'g', epoch: 0, selected: 'full',
    parent: modes, policy: modes, grant: modes, supported: modes, allows: () => true };
  const bridge = await openRemoteMcp({ binding: { mode: 'remote-mcp' }, participant: 'p', connectionGeneration: 'g', checkout, current: () => state });
  t.after(() => bridge.close());
  let turn = false;
  const calls = [];
  const server = createServer(async (request, response) => {
    const body = await text(request), server = request.url.split('/').pop();
    calls.push(JSON.parse(body).params?.name);
    const stop = new AbortController();
    response.once('close', () => stop.abort());
    const answer = await isolatedCallback({ method: 'POST', body, server }, bridge, stop.signal, () => turn);
    response.writeHead(answer.status, answer.headers).end(answer.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const session = await lend(t, { callback: `http://127.0.0.1:${server.address().port}/callback`, turn: on => { turn = on; }, scripts: {
    READ: [read('notes.txt')], EDIT: [edit('notes.txt', 'BEFORE', 'AFTER')],
  } });
  assert.match((await session.prompt('READ'))[0].output, /the word BEFORE stays here/);
  assert.match((await session.prompt('EDIT'))[0].output, /Made 1 replacement/);
  assert.equal(await readFile(join(checkout, 'notes.txt'), 'utf8'), NOTES.replace('BEFORE', 'AFTER'));
  assert.ok(calls.includes('files__read') && calls.includes('files__commit'), JSON.stringify(calls));
  const { report } = await session.audit();
  assert.equal(report.status, 'success');
});
