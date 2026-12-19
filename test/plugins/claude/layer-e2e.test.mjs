// The Claude plugin's isolated entry with Claude Code in Layer on HVF (README「Layer 出借」): a build of agent-layer with
// transparent stdio (`LEND_E2E_RELEASE`, its dist/release), a fake or real project machine, a local model and a synthetic key. Two turns,
// each a cold `layer-lend run`, the second resuming the first. No real model, keychain or ~/.claude.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, hash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import { runLend } from '../../../plugins/claude/agent/lend.mjs';
import { lendAuth } from '../../../plugins/claude/agent/lend-auth.mjs';
import { GUEST_HOME, claudeDescriptor, layerManifest, lendProcess } from '../../../plugins/claude/agent/layer.mjs';
import { privateLayout } from '../../../plugins/claude/agent/private.mjs';
import { resolveFrom } from '../plugin.mjs';
import { fakeProject, refusal } from '../antigravity/fake-project-files.mjs';

const release = process.env.LEND_E2E_RELEASE;
const root = '/private/tmp/claude-lend-repo';
const mainModel = 'claude-sonnet-4-6';
const bash = 'mcp__controller__workspace__bash';
const offersBash = payload => payload.tools?.some(tool => tool.name === bash);

async function listen(t, handle) {
  const server = createServer(handle);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

const skip = !release && '需要 LEND_E2E_RELEASE 指向含透明标准流的 HVF 发布目录';

async function modelFixture(t, subscriptionType, project) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'claude-layer-e2e-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const requests = [], replies = [];
  async function handle(request, response) {
    const body = await text(request);
    const json = data => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (request.url.startsWith('/api/claude_code/settings')) return json({ uuid: 'synthetic', checksum: 'synthetic', settings: { disableAllHooks: true } });
    if (request.url.startsWith('/api/claude_code/policy_limits')) return json({ restrictions: {}, compliance_taints: [] });
    if (request.url.startsWith('/api/oauth/profile')) return json({ account: { uuid: '11111111-1111-4111-8111-111111111111', email: 'test@example.com' },
      organization: { uuid: '22222222-2222-4222-8222-222222222222', name: 'Synthetic', organization_type: 'claude_' + subscriptionType } });
    if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) return response.end('{}');
    const payload = JSON.parse(body);
    // The isolated entry uses Claude's default model. Identify its main requests by the controller tool, never a title request.
    const tool = (payload.model === mainModel || offersBash(payload)) && replies.shift();
    requests.push({ payload, headers: request.headers, content: project?.content('note.txt') });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: 'msg_' + requests.length, type: 'message', role: 'assistant', model: payload.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    if (tool) {
      event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} } });
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } });
    } else {
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'DONE_' + requests.length } });
    }
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } });
    event('message_stop', {});
    response.end();
  }
  const model = subscriptionType ? undefined : await listen(t, handle);
  const manifest = resolve(release, 'manifest.json'), home = join(scratch, 'home'), directory = join(scratch, 'session');
  await mkdir(join(home, '.claude'), { recursive: true });
  const layer = {
    CODA_CLAUDE_TEST_LAYER_MANIFEST: manifest, CODA_CLAUDE_TEST_LAYER_SHA256: createHash('sha256').update(await readFile(manifest)).digest('hex'),
  };
  return { scratch, home, directory, model, layer, requests, handle, replies };
}

async function fixture(t, subscriptionType) {
  // The controller (Core's callback root, no tools here) and the project machine's files with its facts.
  const project = await fakeProject(t, { 'README.md': 'synthetic\n', 'src/index.js': 'export default 1\n' });
  const facts = { root, platform: 'darwin', machineName: '构建机', loginShell: '/bin/bash' };
  const callback = await listen(t, async (request, response) => {
    const body = await text(request);
    if (request.method !== 'POST') return response.writeHead(405).end();
    const { id, method, params } = JSON.parse(body);
    if (request.url !== '/') {
      const upstream = await fetch(project.url + request.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      const answer = await upstream.json().catch(() => null);
      if (method === 'initialize' && answer?.result) answer.result._meta = { coda: { projectEnvironment: facts } };
      return answer ? response.writeHead(upstream.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
        : response.writeHead(upstream.status).end();
    }
    if (id === undefined) return response.writeHead(202).end();
    const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'controller', version: '1' } }
      : method === 'tools/list' ? { tools: [] } : {};
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });

  return { ...await modelFixture(t, subscriptionType, project), project, callback };
}

async function firstAudit(directory) {
  const runs = join(directory, 'claude-private', 'layer');
  const [run] = await readdir(runs);
  const audit = await readFile(join(runs, run, 'state', 'audit.jsonl'), 'utf8');
  // At SDK initialization the guest can still be appending another event.
  return audit.split('\n').slice(0, -1).map(JSON.parse);
}

// Keep the first-party API origin (a custom ANTHROPIC_BASE_URL skips managed settings).
// Use the plugin's descriptor and credential adapter, overriding network policy only in the test.
async function sdkFixture(t, subscriptionType, tools = []) {
  const { query } = await import(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk'));
  const f = await fixture(t, subscriptionType);
  const layout = await privateLayout({ HOME: f.home }, f.directory);
  const host = 'api.anthropic.com';
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + host, '-addext', 'subjectAltName=DNS:' + host, '-keyout', 'key', '-out', 'ca.pem'],
    { cwd: f.scratch, stdio: 'pipe' });
  const tlsRoots = join(f.scratch, 'ca.pem');
  const cert = await readFile(tlsRoots, 'utf8');
  const server = createHttpsServer({ key: await readFile(join(f.scratch, 'key')), cert }, f.handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const tcp = { [host + ':443']: '127.0.0.1:' + server.address().port };
  // Avoid the detached telemetry uploader while keeping settings, policy and profile requests enabled.
  const env = { ...layout.env, USER: 'lender', SHELL: '/bin/bash', DISABLE_TELEMETRY: '1',
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };

  async function turn(content, resume) {
    const input = new PassThrough(), output = new PassThrough(), stop = new AbortController();
    const child = Object.assign(new EventEmitter(), { stdin: input, stdout: output, kill: () => stop.abort(), exitCode: null, signalCode: null });
    let exited;
    function spawnClaudeCodeProcess(launch) {
      const descriptor = claudeDescriptor(launch, env.HOME);
      descriptor.network = { tcp, tlsRoots, tcpDefault: 'deny' };
      descriptor.home.files = { 'ca.pem': cert };
      descriptor.harness.env.NODE_EXTRA_CA_CERTS = GUEST_HOME + '/ca.pem';
      exited = runLend({ descriptor, idle: () => false, ...lendAuth(env, process.stderr, syntheticLogin(subscriptionType)) }, {
        manifest: layerManifest(f.layer), directory: dirname(env.HOME), callback: f.callback,
        input, output, signal: stop.signal, onLog: log => t.diagnostic(log.message),
      }).then(({ code, signal }) => {
        output.end();
        child.exitCode = code;
        child.emit('exit', code, signal);
      });
      return child;
    }
    const prompt = new PassThrough({ objectMode: true });
    const q = query({ prompt, options: { env, cwd: layout.cwd, model: mainModel, resume,
      tools, allowedTools: tools, permissionMode: 'dontAsk', settingSources: [], spawnClaudeCodeProcess,
      extraArgs: { 'strict-mcp-config': null, 'disable-slash-commands': null } } });
    let result, startup;
    try {
      await q.initializationResult();
      if (!resume) startup = await firstAudit(f.directory);
      prompt.end({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: resume ?? '' });
      for await (const msg of q) if (msg.type === 'result') result = msg;
    } finally {
      q.close();
      await exited;
    }
    assert.equal(child.exitCode, 0);
    assert.equal(result?.subtype, 'success', JSON.stringify(result));
    return { id: result.session_id, startup };
  }
  return { ...f, turn, config: env.CLAUDE_CONFIG_DIR };
}

function syntheticLogin(subscriptionType) {
  return async args => {
    assert.equal(args[0], 'find-generic-password');
    return JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-original', refreshToken: 'synthetic-refresh',
      expiresAt: Date.now() + 3600000, scopes: ['user:inference', 'user:profile'], subscriptionType, rateLimitTier: 'default_claude_ai' } });
  };
}

test('Claude Code in Layer: remote settings before SDK prompt', { skip, timeout: 300_000 }, async t => {
  const { turn, requests } = await sdkFixture(t, 'team');
  const { id, startup } = await turn('first prompt');
  const ops = startup.filter(e => e.target === '.claude/remote-settings.json' && e.result === 'allow').map(e => e.op);
  let previous = -1;
  for (const op of ['home-pwrite', 'home-truncate', 'home-fdatasync']) {
    previous = ops.indexOf(op, previous + 1);
    assert.ok(previous >= 0, '覆盖缺失：握手时 remote-settings.json 操作 ' + ops.join(' '));
  }
  assert.equal((await turn('second prompt', id)).id, id);
  const rounds = requests.filter(r => r.payload.model === mainModel);
  assert.equal(rounds.length, 2);
  for (const { headers } of rounds) assert.equal(headers.authorization, 'Bearer synthetic-original');
  assert.match(JSON.stringify(rounds[1].payload.messages), /first prompt.*DONE_\d+.*second prompt/);
});

// Pro keeps this regression independent of the team settings cache on older HVF releases.
test('Claude Code in Layer: built-in Write/Edit commit before fsync returns and resume after a cold start', { skip, timeout: 300_000 }, async t => {
  const { turn, requests, replies, project, directory, config } = await sdkFixture(t, 'pro', ['Write', 'Edit']);
  const file_path = root + '/note.txt';
  replies.push({ id: 'write', name: 'Write', input: { file_path, content: 'before\n' } },
    { id: 'edit', name: 'Edit', input: { file_path, old_string: 'before', new_string: 'after' } });
  const { id } = await turn('create and edit');
  const audit = await firstAudit(directory);
  const replacements = project.calls.filter(c => c.op === 'rename' && c.to === 'note.txt');
  assert.equal(replacements.length, 2);
  for (const { from } of replacements) {
    const ops = audit.filter(e => e.target === from && e.result === 'allow').map(e => e.op);
    assert.match(ops.join(' '), /mount-write .*mount-commit mount-fsync .*mount-close/);
  }
  // Observe the project at each tool result, before the next model response can change it.
  const rounds = requests.filter(r => r.payload.model === mainModel);
  assert.deepEqual(rounds.slice(1).map(r => r.content), ['before\n', 'after\n']);
  assert.equal(project.content('note.txt'), 'after\n');

  // Reject the same staged file on close too, if Layer retries the failed sync.
  project.hold = (op, { path }) => {
    if (op === 'commit' && path.startsWith('fail.txt.tmp.')) throw refusal('EIO');
  };
  replies.push({ id: 'fail', name: 'Write', input: { file_path: root + '/fail.txt', content: 'oops' } });
  assert.equal((await turn('write with failure', id)).id, id);
  assert.ok(project.calls.some(c => c.op === 'commit' && c.path.startsWith('fail.txt.tmp.')));
  assert.equal(project.content('fail.txt'), undefined);
  assert.equal(project.content('note.txt'), 'after\n');
  const resumed = requests.filter(r => r.payload.model === mainModel)[rounds.length];
  assert.match(JSON.stringify(resumed.payload.messages), /create and edit.*"tool_use_id":"write".*"tool_use_id":"edit".*write with failure/);

  const history = join(config, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
  const rows = (await readFile(history, 'utf8')).trim().split('\n').map(JSON.parse).filter(r => ['assistant', 'user'].includes(r.type));
  assert.ok(rows.every(r => r.sessionId === id));
  const blocks = rows.flatMap(r => r.message.content);
  assert.deepEqual(blocks.filter(b => typeof b === 'string'), ['create and edit', 'write with failure']);
  assert.deepEqual(blocks.filter(b => b.type === 'tool_use').map(b => [b.id, b.name]), [['write', 'Write'], ['edit', 'Edit'], ['fail', 'Write']]);
  const results = blocks.filter(b => b.type === 'tool_result');
  assert.deepEqual(results.map(b => [b.tool_use_id, !!b.is_error]), [['write', false], ['edit', false], ['fail', true]]);
  assert.match(results[2].content, /EIO: .*fsync/);
  assert.match(blocks.at(-1).text, /^DONE_\d+$/);
});

// Run the CLI directly over transparent stdio, so SDK initialization and HTTP MCP are not prerequisites for testing login.
test('Claude Code in Layer gets the lender OAuth token through guest security', { skip, timeout: 150_000 }, async t => {
  const { home, directory, model, callback, layer, requests } = await fixture(t);
  const layout = await privateLayout({ HOME: home }, directory);
  const command = resolveFrom('claude', '@anthropic-ai/claude-agent-sdk-darwin-arm64/claude');
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-4-6'];
  const env = { ...layout.env, USER: 'lender', SHELL: '/bin/bash', ANTHROPIC_BASE_URL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  const child = lendProcess({ command, args, env }, { manifest: layerManifest(layer), callback, home: layout.env.HOME,
    security: syntheticLogin('pro') });
  t.after(() => child.kill());
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => { if (JSON.parse(line).type === 'result') child.stdin.end(); });
  child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' }, parent_tool_use_id: null, session_id: '' }) + '\n');
  assert.equal((await exited)[0], 0);
  assert.equal(requests.find(r => r.payload.stream)?.headers.authorization, 'Bearer synthetic-original');
  const security = (await firstAudit(directory)).filter(e => e.target === '/usr/bin/security');
  assert.ok(security.some(e => e.result === 'local'));
  assert.ok(security.some(e => e.result === 'exit-0'));
});

function isolated(t, { scratch, home, directory, callback, layer, model }) {
  const plugin = resolve('plugins/claude');
  const child = spawn(process.execPath, [join(plugin, 'agent/isolated-entry.mjs')], { env: {
    PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODA_PLUGIN_STATE: join(scratch, 'state'),
    CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback,
    ...layer,
    ANTHROPIC_BASE_URL: model, ANTHROPIC_API_KEY: 'sk-ant-api03-synthetic', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
  } });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let next = 0;
  async function ask(method, params) {
    const id = ++next;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    for (;;) {
      const { value, done } = await lines.next();
      if (done) assert.fail(stderr);
      const frame = JSON.parse(value);
      if (frame.id === id && !frame.method) {
        assert.ok(frame.result, JSON.stringify(frame.error) + stderr.slice(-4000));
        return frame.result;
      }
    }
  }
  // Each run of the runner leaves its record once it has ended.
  const ended = async () => {
    const runs = await readdir(join(directory, 'claude-private', 'layer')).catch(() => []);
    const records = await Promise.all(runs.map(run => readFile(join(directory, 'claude-private', 'layer', run, 'lend.json'), 'utf8').catch(() => null)));
    return records.filter(Boolean).map(record => JSON.parse(record));
  };
  const until = async count => {
    for (let i = 0; (await ended()).length < count; i++) {
      assert.ok(i < 600, `出借运行器没有在轮间结束：${stderr.slice(-4000)}`);
      await new Promise(done => setTimeout(done, 100));
    }
  };

  return { ask, until, ended, get stderr() { return stderr; }, async close() { child.stdin.end(); await closed; } };
}

test('Claude Code in Layer: two cold runs, resume after a denied workspace stat during SDK initialization', { skip, timeout: 300_000 }, async t => {
  const f = await fixture(t);
  const { scratch, directory, requests, project } = f;
  // Before the first turn, denying stat on the mount root makes Claude retry with _openat$NOCANCEL (O_NOCTTY).
  let cold = true;
  project.hold = (op, { path }) => {
    if (cold && op === 'stat' && path === '') throw refusal('EACCES');
  };
  const session = isolated(t, f);
  const { ask, until, ended } = session;
  await ask('initialize', { protocolVersion: 1, _meta: { coda: { providerMcpNames: ['coda.workspace-files'] } } });
  const { sessionId } = await ask('session/new', { cwd: '/project', _meta: { coda: { friendMcpNames: ['workspace'] } } });
  assert.ok(sessionId);
  cold = false;
  assert.equal((await ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello one' }] })).stopReason, 'end_turn');
  assert.ok(requests.some(({ payload }) => payload.stream && JSON.stringify(payload.messages).includes('hello one')));
  await until(1);
  const denied = (await firstAudit(directory)).filter(e => e.target === '' && e.result === 'e13');
  assert.ok(denied.some(e => e.op === 'mount-stat'));
  assert.ok(denied.some(e => e.op === 'mount-open'));
  assert.equal((await ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello two' }] })).stopReason, 'end_turn');
  await until(2);
  await session.close();
  const { stderr } = session;

  assert.doesNotMatch(stderr, /app-sealed/);
  const records = await ended();
  assert.equal(records.length, 2, JSON.stringify(records));
  const second = requests.find(({ payload }) => JSON.stringify(payload.messages).includes('hello two'));
  assert.ok(second, JSON.stringify(requests.map(({ payload }) => payload.messages)).slice(0, 2000));
  const said = JSON.stringify(second.payload.messages);
  assert.ok(said.includes('hello one') && said.includes('DONE_'), said.slice(0, 3000));
  assert.ok(requests.every(({ headers }) => headers['x-api-key'] === 'sk-ant-api03-synthetic'));
  const system = second.payload.system.map(block => block.text).join('\n');
  assert.ok(system.includes(`Primary working directory: ${root}`) || system.includes(root), system.slice(0, 4000));
  assert.ok(!system.includes(directory) && !system.includes(scratch), system.slice(0, 4000));
  // The history is the mounted root's, in the session's private HOME.
  const stored = await readdir(join(directory, 'claude-private', 'home', '.claude', 'projects', root.replace(/[^a-zA-Z0-9]/g, '-')));
  assert.ok(stored.includes(sessionId + '.jsonl'), JSON.stringify(stored));
  t.diagnostic(JSON.stringify({ runs: records.map(record => record.outcome ?? record.exit ?? Object.keys(record)),
    system: system.match(/Primary working directory:[^\n]*/)?.[0], models: requests.length }));
});

// CODA_TEST_CODA_BACKEND points to a Coda backend/ with its dependencies installed.
async function backendProject(t, scratch, git) {
  const backend = process.env.CODA_TEST_CODA_BACKEND;
  assert.ok(backend, '需要 CODA_TEST_CODA_BACKEND 指向当前 Coda 的 backend 目录');
  const load = path => import(resolve(backend, 'src', path));
  const { isolatedCallback, isolatedHandshake } = await load('components/session-config/isolated-adapter.mjs');
  const { openRemoteMcp } = await load('components/session-config/remote-mcp.mjs');
  const { WorkspaceCommands } = await load('components/session-config/workspace-commands.mjs');
  const { ProcessStart } = await load('adapters/process-start.mjs');
  const { ProcessWatch } = await load('adapters/process-watch.mjs');
  const { Clock } = await load('adapters/clock.mjs');

  const checkout = join(scratch, 'checkout');
  await mkdir(checkout);
  await writeFile(join(checkout, 'marker.txt'), 'first line\nCONTROLLER_SEARCH_42\n');
  const env = { HOME: scratch, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' };
  if (git) {
    execFileSync('git', ['init', '-q'], { cwd: checkout, env });
    execFileSync('git', ['add', 'marker.txt'], { cwd: checkout, env });
    execFileSync('git', ['commit', '-qm', 'marker'], { cwd: checkout, env: { ...env,
      GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } });
  }

  const liveness = new ProcessWatch({ every: 100 });
  const manager = new WorkspaceCommands({ stateDir: join(scratch, 'commands'), packageRoot: backend,
    start: new ProcessStart({}), clock: new Clock(), liveness });
  const modes = ['full'];
  const state = { active: true, checkout, participant: 'p', connectionGeneration: 'g', epoch: 0, selected: 'full',
    parent: modes, policy: modes, grant: modes, supported: modes, allows: () => true };
  const bridge = await openRemoteMcp({ binding: { mode: 'remote-mcp' }, participant: 'p', connectionGeneration: 'g',
    checkout, env, current: () => state, commands: { manager, threadId: 't1', origin: () => null } });
  t.after(async () => { bridge.close(); await manager.stopForThread('t1', 'test over'); manager.close(); liveness.close(); });
  let turn;
  const callback = await listen(t, async (request, response) => {
    const server = request.url.slice(1) || undefined;
    const body = await text(request);
    const answer = await isolatedCallback({ method: request.method, server, body }, bridge, t.signal,
      () => !!turn, undefined, () => ({ gen: 1, turn }));
    response.writeHead(answer.status, answer.headers).end(answer.body);
  });
  const handshake = (method, params) => isolatedHandshake({ method, params }, bridge).params;
  return { checkout, callback, handshake, setTurn(id) { turn = id; } };
}

// Layer hashes spawn targets and records the errno in bytes for spawn-reject.
// With native tools sealed Claude 2.1.333 probes /bin/sh, but never respawns itself as rg.
async function checkRuns(t, { directory, model }, checkout) {
  const layer = join(directory, 'claude-private', 'layer');
  const runs = (await readdir(layer)).sort();
  assert.equal(runs.length, 2);
  const endpoint = hash('sha256', 'loopback.layer.test:' + new URL(model).port);
  for (const [index, run] of runs.entries()) {
    const dir = join(layer, run);
    const record = JSON.parse(await readFile(join(dir, 'lend.json'), 'utf8'));
    const events = (await readFile(join(dir, 'state', 'audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const first = events.find(e => e.op === 'tcp-connect' && e.target === endpoint);
    assert.ok(first, '未连接本地模型');
    const spawns = events.filter(e => e.op.includes('spawn'));
    const sh = hash('sha256', '/bin/sh');
    assert.deepEqual(spawns.map(e => [e.op, e.target, e.result, e.bytes, e.sha256]), [
      ['absent-spawn', sh, 'missing', undefined, undefined],
      ['spawn-reject', sh, 'flags=0x400c actions=[open,dup,dup,chdir] cwdChanged=false', 2, undefined],
    ]);
    const rejected = spawns[1];
    assert.ok(rejected.seq < first.seq);
    t.diagnostic(`${index ? 'resume' : 'cold'} startup /bin/sh ${rejected.result} errno=${rejected.bytes}, runtime spawns=0, exit=${record.exit.code}`);
    assert.deepEqual(events.filter(e => e.result === 'fault' || e.result === 'exit-125'), []);
    assert.equal(record.harness.sha256, 'f6e6e83714cb7d73c65e2235e1df6a008f44e4668b3cfecc1dea9631c8159d12');
    assert.equal(record.projectEnvironment.root, checkout);
    assert.equal(record.exit.code, 0);
    assert.equal(record.verify.status, 'success');
    assert.equal(record.verify.result, 'exit-0');
  }
}

for (const git of [true, false]) {
  test(`Claude Code in Layer: real controller, ${git ? 'git' : 'plain'} checkout, cold start and resume`, { skip, timeout: 300_000 }, async t => {
    const f = await modelFixture(t);
    const project = await backendProject(t, f.scratch, git);
    const session = isolated(t, { ...f, callback: project.callback });
    const { ask, until } = session;
    await ask('initialize', project.handshake('initialize', { protocolVersion: 1 }));
    const { sessionId } = await ask('session/new', project.handshake('session/new', {}));
    assert.ok(sessionId);
    async function prompt(id, text, command, expected) {
      const start = f.requests.length;
      project.setTurn(id);
      f.replies.push({ id, name: bash, input: { command } });
      const response = await ask('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      project.setTurn(null);
      assert.equal(response.stopReason, 'end_turn', session.stderr);
      const rounds = f.requests.slice(start).map(r => r.payload).filter(offersBash);
      assert.equal(rounds.length, 2);
      const [request, answer] = rounds;
      for (const round of rounds) assert.ok(!round.tools.some(tool => ['Bash', 'Grep'].includes(tool.name)));
      const result = answer.messages.at(-1).content.find(b => b.type === 'tool_result' && b.tool_use_id === id);
      assert.ok(result && !result.is_error, JSON.stringify(answer.messages.at(-1)));
      const { exitCode, output } = JSON.parse(result.content[0].text);
      assert.equal(exitCode, 0);
      assert.equal(output, expected);
      return request.messages;
    }
    await prompt('cwd', 'Remember secret_743 and check cwd', 'pwd -P', project.checkout + '\n');
    await until(1);
    const history = await prompt('search', 'Recall the password and search',
      '/usr/bin/grep -n CONTROLLER_SEARCH marker.txt', '2:CONTROLLER_SEARCH_42\n');
    assert.match(JSON.stringify(history), /secret_743.*"tool_use_id":"cwd".*DONE_\d+.*Recall the password and search/);
    await until(2);
    await session.close();
    await checkRuns(t, f, project.checkout);
  });
}
