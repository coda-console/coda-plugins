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
const HOLD = new URL('listen-hold.mjs', import.meta.url).href;

// The Core isolated entry as Core starts it, its MCP callbacks answered by `answer(server, message)` (null: 502); `preload`
// imported into it first.
async function entry(t, answer = () => null, preload) {
  const directory = await mkdtemp(join(tmpdir(), 'agy-isolated-entry-'));
  const mcp = createServer(async (request, response) => {
    const message = JSON.parse(await new Response(request).text());
    const result = answer(request.url.split('/')[2] ?? null, message);
    if (!result) return response.writeHead(502).end();
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...result }));
  });
  mcp.listen(0, '127.0.0.1');
  await once(mcp, 'listening');
  const child = spawn(process.execPath, [...preload ? ['--import', preload] : [], ENTRY], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env,
    CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: `http://127.0.0.1:${mcp.address().port}/callback` } });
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

test('a stop signal as the entry starts ends it cleanly, its start undone', async t => {
  const { child, exited, held } = await entry(t, undefined, HOLD);
  await held;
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

test('a `coda` source that stays undiscovered answers initialize with a passing unavailability, then stops cleanly', { timeout: 20000 }, async t => {
  const { child, exited, next } = await entry(t, (server, message) => {
    if (message.method === 'initialize') return { result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} } } };
    if (server === 'coda' && message.method === 'tools/list') return null;
    return { result: {} };
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, _meta: { coda: { friendMcpNames: ['coda'] } } } }) + '\n');
  const answer = await next();
  assert.equal(answer.id, 1);
  assert.deepEqual(answer.error.data, { code: 'service_unavailable', effects: 'none' });
  child.kill('SIGTERM');
  const { code, stderr } = await exited;
  assert.equal(code, 0);
  assert.match(stderr, /好友会话 MCP 未能在出借端发现工具：coda（列表，\d+ ms，(HTTP 502|超时)）/);
  assert.doesNotMatch(stderr, /AbortError/);
});
