import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('../../../plugins/antigravity/agent/isolated-entry.mjs', import.meta.url));

// The Core isolated entry as Core starts it, with `env` added, its MCP callbacks answered by `answer(server, message)` (null: 502, a
// number: that status); `preload` imported into it first.
async function entry(t, answer = () => null, preload, env = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'agy-isolated-entry-'));
  const mcp = createServer(async (request, response) => {
    const message = JSON.parse(await new Response(request).text());
    const result = answer(request.url.split('/')[2] ?? null, message);
    if (!result) return response.writeHead(502).end();
    if (typeof result === 'number') return response.writeHead(result).end();
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...result }));
  });
  mcp.listen(0, '127.0.0.1');
  await once(mcp, 'listening');
  const child = spawn(process.execPath, [...preload ? ['--import', preload] : [], ENTRY], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env,
    CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: `http://127.0.0.1:${mcp.address().port}/callback`, ...env } });
  let stderr = '';
  const held = Promise.withResolvers();
  child.stderr.on('data', chunk => { stderr += chunk; if (stderr.includes('listen-held\n')) held.resolve(); });
  const exited = once(child, 'close').then(([code, signal]) => ({ code, signal, stderr }));
  t.after(async () => {
    child.kill('SIGKILL');
    mcp.closeAllConnections();
    mcp.close();
    await rm(directory, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return { child, exited, held: held.promise, next: async () => JSON.parse((await lines.next()).value) };
}

test('a stop signal ends the entry cleanly, without an uncaught AbortError', async t => {
  const { child, exited, next } = await entry(t);
  // Answered (refused, before initialize) only once the entry reads its input: it has started.
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'session/new', params: {} }) + '\n');
  assert.equal((await next()).error.message, 'Antigravity 尚未初始化');
  child.kill('SIGTERM');
  const { code, signal, stderr } = await exited;
  assert.deepEqual({ code, signal }, { code: 0, signal: null });
  assert.doesNotMatch(stderr, /AbortError/);
});

test('a frame the entry cannot read is still reported', async t => {
  const { child, exited } = await entry(t);
  child.stdin.write('not json\n');
  const { code, stderr } = await exited;
  assert.notEqual(code, 0);
  assert.match(stderr, /不是合法的 JSON/);
});

// The project machine's provider (its tools listed in full, as the backend after 972f0b1 lists them), as the lent session checks it.
const PROVIDER = 'coda.workspace-files';
const providerTools = ['stat', 'readdir', 'read', 'create', 'upload', 'commit', 'truncate', 'mkdir', 'unlink', 'rmdir', 'rename', 'spawn',
  'write', 'output', 'close', 'wait', 'signal'].map(op => ({ name: 'files__' + op, inputSchema: { type: 'object', properties: op === 'wait' ? { timeout: { type: 'integer' } } : {} } }));
const provider = message => message.method === 'initialize' ? { result: { protocolVersion: message.params.protocolVersion, capabilities: {} } }
  : message.method === 'tools/list' ? { result: { tools: providerTools } } : 202;

// As for any agent that fails to start, the entry ends once it has answered.
test('without a ready Layer, initialize is answered with its reason, the MCP offered is never called, and the entry ends', async t => {
  let called = 0;
  const { child, exited, next } = await entry(t, (server, message) => server === PROVIDER ? provider(message) : (called++, null), undefined, { CODA_PLUGIN_SETTINGS: '{}' });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1,
    _meta: { coda: { friendMcpNames: ['workspace', 'coda'], providerMcpNames: [PROVIDER] } } } }) + '\n');
  const answer = await next();
  assert.equal(answer.id, 1);
  assert.equal(answer.error.message, '出借机未配置 Layer 制品的路径和 SHA-256');
  assert.deepEqual(answer.error.data, { code: 'service_unavailable', effects: 'none' });
  const { stderr } = await exited;
  assert.doesNotMatch(stderr, /AbortError/);
  assert.equal(called, 0);
});
