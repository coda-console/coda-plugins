// The Claude plugin's isolated entry with Claude Code in Layer on HVF (README「Layer 出借」): a build of agent-layer with
// transparent stdio (`LEND_E2E_RELEASE`, its dist/release), a fake project machine, a local model and a synthetic key. Two turns,
// each a cold `layer-lend run`, the second resuming the first. No real model, keychain or ~/.claude.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { layerManifest, lendProcess } from '../../../plugins/claude/agent/layer.mjs';
import { privateLayout } from '../../../plugins/claude/agent/private.mjs';
import { resolveFrom } from '../plugin.mjs';
import { fakeProject, refusal } from '../antigravity/fake-project-files.mjs';

const release = process.env.LEND_E2E_RELEASE;
const root = '/private/tmp/claude-lend-repo';

async function listen(t, handle) {
  const server = createServer(handle);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

const skip = !release && '需要 LEND_E2E_RELEASE 指向含透明标准流的 HVF 发布目录';

async function fixture(t) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'claude-layer-e2e-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const requests = [];
  const model = await listen(t, async (request, response) => {
    const body = await text(request);
    if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) return response.end('{}');
    const payload = JSON.parse(body);
    requests.push({ payload, headers: request.headers });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: 'msg', type: 'message', role: 'assistant', model: payload.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'DONE_' + requests.length } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
    event('message_stop', {});
    response.end();
  });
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

  const manifest = resolve(release, 'manifest.json'), home = join(scratch, 'home'), directory = join(scratch, 'session');
  await mkdir(join(home, '.claude'), { recursive: true });
  const layer = {
    CODA_CLAUDE_TEST_LAYER_MANIFEST: manifest, CODA_CLAUDE_TEST_LAYER_SHA256: createHash('sha256').update(await readFile(manifest)).digest('hex'),
  };
  return { scratch, home, directory, model, callback, layer, requests, project };
}

async function firstAudit(directory) {
  const runs = join(directory, 'claude-private', 'layer');
  const [run] = await readdir(runs);
  const audit = await readFile(join(runs, run, 'state', 'audit.jsonl'), 'utf8');
  return audit.trim().split('\n').map(JSON.parse);
}

// Run the CLI directly over transparent stdio, so SDK initialization and HTTP MCP are not prerequisites for testing login.
test('Claude Code in Layer gets the lender OAuth token through guest security', { skip, timeout: 150_000 }, async t => {
  const { home, directory, model, callback, layer, requests } = await fixture(t);
  const layout = await privateLayout({ HOME: home }, directory);
  const command = resolveFrom('claude', '@anthropic-ai/claude-agent-sdk-darwin-arm64/claude');
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-4-6'];
  const env = { ...layout.env, USER: 'lender', SHELL: '/bin/bash', ANTHROPIC_BASE_URL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  const child = lendProcess({ command, args, env }, { manifest: layerManifest(layer), callback, home: layout.env.HOME,
    async security(args) {
      assert.equal(args[0], 'find-generic-password');
      return JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-original', refreshToken: 'synthetic-refresh',
        expiresAt: Date.now() + 3600000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'pro', rateLimitTier: 'default_claude_ai' } });
    } });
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

test('Claude Code in Layer: two cold runs, resume after a denied workspace stat during SDK initialization', { skip, timeout: 300_000 }, async t => {
  const { scratch, home, directory, model, callback, layer, requests, project } = await fixture(t);
  // Before the first turn, denying stat on the mount root makes Claude retry with _openat$NOCANCEL (O_NOCTTY).
  let cold = true;
  project.hold = (op, { path }) => {
    if (cold && op === 'stat' && path === '') throw refusal('EACCES');
  };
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
  child.stdin.end();
  await closed;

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
