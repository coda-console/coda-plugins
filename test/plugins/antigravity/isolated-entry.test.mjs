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

// Offered `names`, with the tool list of `failing` never answering (502), the one of `coda` and `empty` listing as given: initialize is answered
// with the error of the unavailability, and the entry stops cleanly after it.
async function undiscovered(t, names, failing) {
  const { child, exited, next } = await entry(t, (server, message) => {
    if (message.method === 'initialize') return { result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} } } };
    if (server === failing && message.method === 'tools/list') return null;
    if (message.method === 'tools/list') return { result: { tools: server === 'empty' ? [] : [{ name: 'workflow_task', inputSchema: { type: 'object' } }] } };
    return { result: {} };
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, _meta: { coda: { friendMcpNames: names } } } }) + '\n');
  const answer = await next();
  child.kill('SIGTERM');
  const { code, stderr } = await exited;
  assert.equal(code, 0);
  assert.doesNotMatch(stderr, /AbortError/);
  return { answer, stderr };
}

test('a source that stays undiscovered, `coda` or any other one offered, answers initialize with a passing unavailability, then stops cleanly', { timeout: 30000 }, async t => {
  const [coda, other] = await Promise.all([
    undiscovered(t, ['coda'], 'coda'),
    // The others offered go well (or list nothing) but `docs` does not: the session does not go on without it.
    undiscovered(t, ['coda', 'empty', 'docs'], 'docs'),
  ]);
  assert.equal(coda.answer.id, 1);
  assert.deepEqual(coda.answer.error.data, { code: 'service_unavailable', effects: 'none' });
  assert.match(coda.answer.error.message, /coda/);
  assert.match(coda.stderr, /好友会话 MCP 未能在出借端发现工具：coda（列表，\d+ ms，(HTTP 502|超时)）/);
  assert.equal(other.answer.id, 1);
  assert.deepEqual(other.answer.error.data, { code: 'service_unavailable', effects: 'none' });
  assert.equal(other.answer.error.message, '出借端暂时未能发现主控的 docs 工具');
  assert.match(other.stderr, /好友会话 MCP 未能在出借端发现工具：docs（列表，\d+ ms，(HTTP 502|超时)）/);
});

test('with CODA_MCP_RETRY_BUDGET_MS set, as the sealed outage check sets it, a named source that keeps answering 503 is given up on within it', { timeout: 30000 }, async t => {
  const { child, exited, next } = await entry(t, (server, message) => server === 'coda' ? 503
    : { result: message.method === 'initialize' ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} } }
      : message.method === 'tools/list' ? { tools: [{ name: 'workspace__bash', inputSchema: { type: 'object' } }] } : {} },
  undefined, { CODA_MCP_RETRY_BUDGET_MS: '1000' });
  const before = Date.now();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, _meta: { coda: { friendMcpNames: ['coda'] } } } }) + '\n');
  const answer = await next();
  const spent = Date.now() - before;
  assert.equal(answer.id, 1);
  assert.deepEqual(answer.error.data, { code: 'service_unavailable', effects: 'none' });
  // Well within the 10 seconds the sealed check gives the whole outage from the start of the entry.
  assert.ok(spent < 4000, `answered after ${spent} ms`);
  child.kill('SIGTERM');
  assert.equal((await exited).code, 0);
});
