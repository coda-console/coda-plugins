import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import isolatedTools, { discoverTools } from '../../../plugins/pi/agent/isolated-tools.mjs';
import { json, loopback, readJson } from '../../../scripts/lib/plugin-runtime/sealed-http.mjs';

test('reverse tools support discovery, calls and cancellation with HTTP 202 null notification replies', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), cancelled = Promise.withResolvers();
  let failedCalls = 0;
  const server = await loopback(async (req, res, path) => {
    const { id, method, params } = await readJson(req);
    const reply = result => json(res, { jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
      res.setHeader('mcp-session-id', path.slice(1));
      return reply({ protocolVersion: params.protocolVersion });
    }
    assert.equal(req.headers['mcp-session-id'], path.slice(1));
    if (method === 'notifications/cancelled') cancelled.resolve(params.requestId);
    if (id === undefined) return res.writeHead(202).end('null');
    if (method === 'tools/list') {
      const first = path === '/workspace' && !params.cursor;
      const name = first ? 'read_thread' : path === '/workspace' ? 'next' : path.slice(1);
      return reply({ tools: [{ name, inputSchema: { type: 'object' } }], nextCursor: first ? '2' : undefined });
    }
    assert.equal(method, 'tools/call');
    if (params.arguments.fail) {
      failedCalls++;
      return res.writeHead(503).end();
    }
    if (params.name === 'next') return json(res, { id, error: { message: 'failed' } });
    if (params.name === 'named_probe') return started.resolve(id);
    return reply({ content: [{ type: 'text', text: path }] });
  });
  t.after(() => server.close());
  const groups = await discoverTools(server.url, ['workspace', 'named_probe']);
  const dir = mkdtempSync(join(tmpdir(), 'pi-tools-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); delete process.env.PI_SESSION_TOOLS; });
  process.env.PI_SESSION_TOOLS = join(dir, 'tools');
  writeFileSync(process.env.PI_SESSION_TOOLS, JSON.stringify({ groups }));
  const tools = new Map();
  isolatedTools({
    on(event, hook) {
      assert.equal(event, 'before_agent_start');
      assert.deepEqual(hook(), { systemPrompt: 'Use only the tools provided in this session when needed to answer the user.' });
    },
    registerTool(tool) { tools.set(tool.name, tool); },
  });
  assert.deepEqual([...tools.keys()], ['read_thread', 'next', 'named_probe']);
  assert.deepEqual(await tools.get('read_thread').execute('1', {}), { content: [{ type: 'text', text: '/workspace' }], details: {} });
  assert.deepEqual(await tools.get('next').execute('2', {}), { content: [{ type: 'text', text: 'failed' }], details: {}, isError: true });
  assert.equal((await tools.get('next').execute('failed', { fail: true })).isError, true);
  assert.equal(failedCalls, 1);
  const controller = new AbortController();
  const result = tools.get('named_probe').execute('3', {}, controller.signal);
  const requestId = await started.promise;
  controller.abort();
  assert.equal(await cancelled.promise, requestId);
  assert.equal((await result).isError, true);
  await assert.rejects(discoverTools(server.url, ['bash']), /冲突/);
  await assert.rejects(discoverTools(server.url, ['workspace', 'next']), /冲突/);
  assert.deepEqual(server.errors, []);
});

test('MCP discovery rejects HTTP 200 null for a request with an ID', async t => {
  const server = await loopback(async (req, res) => {
    const { id, method } = await readJson(req);
    assert.equal(method, 'initialize');
    assert.notEqual(id, undefined);
    res.writeHead(200).end('null');
  });
  t.after(() => server.close());
  await assert.rejects(discoverTools(server.url, ['service']), { name: 'Error', message: 'MCP initialize 响应无效' });
  assert.deepEqual(server.errors, []);
});

test('MCP discovery retries a dropped connection and transient gateway errors', async t => {
  const attempts = [];
  const server = await loopback(async (req, res) => {
    const { method, id } = await readJson(req);
    const first = !attempts.includes(method);
    attempts.push(method);
    if (method === 'initialize') {
      if (first) return req.socket.destroy();
      return json(res, { id, result: { protocolVersion: '2025-03-26' } });
    }
    if (method === 'notifications/initialized') return res.writeHead(first ? 502 : 202).end();
    if (first) return res.writeHead(504).end();
    json(res, { id, result: { tools: [{ name: 'probe' }] } });
  });
  t.after(() => server.close());
  const [group] = await discoverTools(server.url, ['service']);
  assert.equal(group.tools[0].name, 'probe');
  assert.deepEqual(attempts, ['initialize', 'initialize', 'notifications/initialized', 'notifications/initialized', 'tools/list', 'tools/list']);
});

test('MCP discovery preserves HTTP refusals, RPC errors and invalid JSON without retry', async t => {
  const attempts = [];
  const server = await loopback(async (req, res, path) => {
    const { id } = await readJson(req);
    attempts.push(path);
    if (path === '/rpc') return json(res, { id, error: { code: -32601, message: 'denied' } });
    if (path === '/invalid') return res.writeHead(200).end('{');
    res.writeHead(Number(path.slice(1))).end();
  });
  t.after(() => server.close());
  for (const [name, reason] of [['403', /HTTP 403/], ['404', /HTTP 404/], ['405', /HTTP 405/], ['rpc', /denied/], ['invalid', /JSON/]]) {
    await assert.rejects(discoverTools(server.url, [name]), error => {
      assert.match(error.message, reason);
      assert.equal(error.data, undefined);
      return true;
    });
    assert.deepEqual(attempts.splice(0), ['/' + name]);
  }
});

test('MCP discovery marks exhausted retry budgets and stalled requests unavailable', async t => {
  const previous = process.env.CODA_MCP_RETRY_BUDGET_MS;
  process.env.CODA_MCP_RETRY_BUDGET_MS = '200';
  t.after(() => {
    if (previous === undefined) delete process.env.CODA_MCP_RETRY_BUDGET_MS;
    else process.env.CODA_MCP_RETRY_BUDGET_MS = previous;
  });
  const server = await loopback((_req, res, path) => {
    if (path === '/outage') res.writeHead(503).end();
  });
  t.after(() => server.close());
  for (const name of ['outage', 'stall']) {
    await assert.rejects(discoverTools(server.url, [name]), { data: { code: 'service_unavailable', effects: 'none' } });
  }
});
