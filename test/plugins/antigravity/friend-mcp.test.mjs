import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SHIM = fileURLToPath(new URL('../../../plugins/antigravity/agent/friend-mcp.mjs', import.meta.url));
const json = { 'content-type': 'application/json' };
const answer = (message, result) => ({ status: 200, headers: json, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) });
const down = status => ({ status, headers: {}, body: '' });

// The workspace shim against a loopback `handle(message, headers, count)` answers (`destroy` breaks the link, `silent` never answers, `stall`
// stops in the middle of the body): `count` is how many times that method has come. `seen` lists what the loopback was sent, as `{ method, headers }`;
// `told` the tool names the shim says it has written out (a PUT of the shim, which the loopback answers by itself).
async function shim(t, handle) {
  const seen = [], counts = {}, told = [];
  const loopback = createServer(async (request, response) => {
    const message = JSON.parse(await new Response(request).text());
    if (request.method === 'PUT') { told.push(message.delivered); return response.writeHead(204).end(); }
    seen.push({ method: message.method, headers: request.headers });
    counts[message.method] = (counts[message.method] ?? 0) + 1;
    const reply = handle(message, request.headers, counts[message.method]);
    if (reply === 'destroy') return request.socket.destroy();
    if (reply === 'silent') return;
    if (reply === 'stall') { response.writeHead(200, json); response.write('{"jsonrpc"'); return; }
    response.writeHead(reply.status, reply.headers).end(reply.body);
  });
  loopback.listen(0, '127.0.0.1');
  await once(loopback, 'listening');
  const child = spawn(process.execPath, [SHIM, `http://127.0.0.1:${loopback.address().port}/`, 'allowed_tool'], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { child.kill('SIGKILL'); loopback.closeAllConnections(); loopback.close(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  return { seen, send, next: async () => JSON.parse((await lines.next()).value), counts, told, child };
}
const start = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agy', version: '1' } };
const toolList = message => answer(message, { tools: [{ name: 'allowed_tool' }, { name: 'other_tool' }] });

test('a start that fails at the link or with 502, 503 or 504 is made again, and no session header of a failed try is kept', async t => {
  const { send, next, seen } = await shim(t, (message, headers, count) => {
    if (message.method === 'initialize') {
      if (count === 1) return 'destroy';
      if (count === 2) return { status: 503, headers: { 'mcp-session-id': 'stale' }, body: '' };
      if (count === 3) return { status: 200, headers: { ...json, 'mcp-session-id': 'stale' }, body: 'not json' };
      return { status: 200, headers: { ...json, 'mcp-session-id': 'good' }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id,
        result: { protocolVersion: '2025-06-18', instructions: 'private', capabilities: {} } }) };
    }
    return message.id === undefined ? down(202) : toolList(message);
  });
  send({ id: 1, method: 'initialize', params: start });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/list' });
  const started = await next();
  assert.deepEqual(started, { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: {} } });
  assert.deepEqual((await next()).result.tools, [{ name: 'allowed_tool' }]);
  const initializes = seen.filter(({ method }) => method === 'initialize');
  assert.equal(initializes.length, 4);
  // A failed try left no session behind: only the successful one set it, and the requests after it carry it.
  assert.deepEqual(initializes.map(({ headers }) => headers['mcp-session-id']), [undefined, undefined, undefined, undefined]);
  for (const { headers } of seen.filter(({ method }) => method !== 'initialize')) {
    assert.equal(headers['mcp-session-id'], 'good');
    assert.equal(headers['mcp-protocol-version'], '2025-06-18');
  }
});

test('a tool list that fails with 502, 503 or 504 is asked again until it comes, and a notice is repeated too', async t => {
  const { send, next, counts } = await shim(t, (message, _headers, count) => {
    if (message.method === 'notifications/initialized') return count === 1 ? down(504) : down(202);
    if (message.method === 'tools/list') return count === 1 ? down(502) : count === 2 ? down(503) : count === 3 ? down(504) : toolList(message);
    return answer(message, { protocolVersion: '2025-03-26', capabilities: {} });
  });
  send({ id: 1, method: 'initialize', params: start });
  assert.equal((await next()).id, 1);
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/list' });
  assert.deepEqual((await next()).result.tools, [{ name: 'allowed_tool' }]);
  assert.equal(counts['tools/list'], 4);
  await delay(300);
  assert.equal(counts['notifications/initialized'], 2);
});

test('a tool call is never made again: one that fails with 503 or at the link is answered with the error at once', async t => {
  const { send, next, counts } = await shim(t, (message, _headers, count) => {
    if (message.method === 'tools/call') return count === 1 ? down(503) : 'destroy';
    return answer(message, { protocolVersion: '2025-03-26', capabilities: {} });
  });
  send({ id: 1, method: 'initialize', params: start });
  await next();
  send({ id: 2, method: 'tools/call', params: { name: 'allowed_tool' } });
  assert.deepEqual(await next(), { jsonrpc: '2.0', id: 2, error: { code: -32603, message: '主控 MCP 当前不可用' } });
  send({ id: 3, method: 'tools/call', params: { name: 'allowed_tool' } });
  assert.deepEqual(await next(), { jsonrpc: '2.0', id: 3, error: { code: -32603, message: '主控 MCP 当前不可用' } });
  await delay(400);
  assert.equal(counts['tools/call'], 2);
});

test('a start or tool list that fails otherwise, or with an answer of the controller, is not made again', async t => {
  const { send, next, counts } = await shim(t, (message, _headers, count) => {
    if (message.method === 'initialize') return answer(message, { protocolVersion: '2025-03-26', capabilities: {} });
    if (count === 1) return down(404);
    return { status: 200, headers: json, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'refused' } }) };
  });
  send({ id: 1, method: 'initialize', params: start });
  await next();
  send({ id: 2, method: 'tools/list' });
  assert.equal((await next()).error.code, -32603);
  send({ id: 3, method: 'tools/list' });
  assert.deepEqual(await next(), { jsonrpc: '2.0', id: 3, error: { code: -32601, message: 'refused' } });
  await delay(400);
  assert.equal(counts['tools/list'], 2);
});

test('a tool list that keeps failing is given up on within the budget of about five seconds', { timeout: 15000 }, async t => {
  const { send, next, counts } = await shim(t, message => message.method === 'initialize'
    ? answer(message, { protocolVersion: '2025-03-26', capabilities: {} }) : down(503));
  send({ id: 1, method: 'initialize', params: start });
  await next();
  const before = Date.now();
  send({ id: 2, method: 'tools/list' });
  assert.deepEqual(await next(), { jsonrpc: '2.0', id: 2, error: { code: -32603, message: '主控 MCP 当前不可用' } });
  const spent = Date.now() - before;
  assert.ok(spent >= 4500 && spent < 7500, `gave up after ${spent} ms`);
  // The tries wait 0.1, 0.2, 0.4, 0.8 and 1.6 seconds: the seventh would come after 6.3, past the deadline, and is not made.
  const tries = counts['tools/list'];
  assert.ok(tries > 3 && tries <= 6, `${tries} tries`);
  await delay(400);
  assert.equal(counts['tools/list'], tries);
});

test('a try in flight is cut off by the budget: an answer that never comes, or whose body stalls, is given up on in about five seconds', { timeout: 15000 }, async t => {
  await Promise.all(['silent', 'stall'].map(async hang => {
    const { send, next, counts } = await shim(t, message => message.method === 'initialize'
      ? answer(message, { protocolVersion: '2025-03-26', capabilities: {} }) : hang);
    send({ id: 1, method: 'initialize', params: start });
    await next();
    const before = Date.now();
    send({ id: 2, method: 'tools/list' });
    assert.deepEqual(await next(), { jsonrpc: '2.0', id: 2, error: { code: -32603, message: '主控 MCP 当前不可用' } });
    const spent = Date.now() - before;
    assert.ok(spent >= 4500 && spent < 7500, `${hang}: gave up after ${spent} ms`);
    await delay(300);
    assert.equal(counts['tools/list'], 1);
  }));
});

test('a session header is taken only from an accepted answer, and an `initialize` carries none of another', async t => {
  const { send, next, seen } = await shim(t, (message, _headers, count) => {
    if (message.method === 'initialize') return count === 1
      ? { status: 200, headers: { ...json, 'mcp-session-id': 'good' }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }) }
      : { status: 200, headers: { ...json, 'mcp-session-id': 'bad-start' }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'no' } }) };
    if (message.method === 'notifications/initialized') return { status: 404, headers: { 'mcp-session-id': 'bad-notice' }, body: '' };
    return count === 1
      ? { status: 200, headers: { ...json, 'mcp-session-id': 'bad-list' }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'no' } }) }
      : toolList(message);
  });
  const headersOf = method => seen.filter(item => item.method === method).map(({ headers }) => [headers['mcp-session-id'], headers['mcp-protocol-version']]);
  send({ id: 1, method: 'initialize', params: start });
  await next();
  send({ method: 'notifications/initialized' });
  await delay(200);
  send({ id: 2, method: 'tools/list' });
  assert.equal((await next()).error.message, 'no');
  send({ id: 3, method: 'tools/list' });
  assert.equal((await next()).id, 3);
  // The notice answered 404 and the error answer of the list set no session.
  assert.deepEqual(headersOf('tools/list'), [['good', '2025-06-18'], ['good', '2025-06-18']]);
  // An `initialize` that fails (the controller answers it with an error) leaves neither header behind, nor does the one before it carry them.
  send({ id: 4, method: 'initialize', params: start });
  assert.equal((await next()).error.message, 'no');
  send({ id: 5, method: 'tools/list' });
  await next();
  assert.deepEqual(headersOf('initialize'), [[undefined, undefined], [undefined, undefined]]);
  assert.deepEqual(headersOf('tools/list').at(-1), [undefined, undefined]);
});

test('the shim tells the loopback the tool names it has written to agy, and only once the answer is out', async t => {
  const big = 'x'.repeat(400 * 1024);
  const { send, next, told, child } = await shim(t, message => message.method === 'initialize' ? answer(message, { protocolVersion: '2025-03-26', capabilities: {} })
    : answer(message, { tools: [null, { name: 5 }, {}, { name: 'other_tool' }, { name: 'allowed_tool', description: big }] }));
  send({ id: 1, method: 'initialize', params: start });
  await next();
  child.stdout.pause();
  send({ id: 2, method: 'tools/list' });
  // The line is bigger than a pipe holds and nobody reads it: it is not out, so the loopback is not told.
  await delay(500);
  assert.deepEqual(told, []);
  child.stdout.resume();
  assert.deepEqual((await next()).result.tools, [{ name: 'allowed_tool', description: big }]);
  for (let n = 0; n < 50 && !told.length; n++) await delay(20);
  assert.deepEqual(told, [['allowed_tool']]);
});

test('the shim tells the loopback nothing of a tool list that was not an answer with tools', async t => {
  const { send, next, told } = await shim(t, (message, _headers, count) => message.method === 'initialize' ? answer(message, { protocolVersion: '2025-03-26', capabilities: {} })
    : count === 1 ? { status: 200, headers: json, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'no' }, result: { tools: [{ name: 'allowed_tool' }] } }) }
      : count === 2 ? answer(message, {}) : toolList(message));
  send({ id: 1, method: 'initialize', params: start });
  await next();
  for (const id of [2, 3]) {
    send({ id, method: 'tools/list' });
    await next();
  }
  assert.deepEqual(told, []);
  send({ id: 4, method: 'tools/list' });
  assert.deepEqual((await next()).result.tools, [{ name: 'allowed_tool' }]);
  for (let n = 0; n < 50 && !told.length; n++) await delay(20);
  assert.deepEqual(told, [['allowed_tool']]);
});

for (const [title, result] of [['an array', []], ['an object with no protocolVersion', { capabilities: {} }], ['an empty protocolVersion', { protocolVersion: '' }],
  ['a protocolVersion that is no string', { protocolVersion: 3 }], ['null', null]])
  test(`an \`initialize\` answered with ${title} as its result is no answer: nothing of it is kept, and it is made again`, async t => {
    const { send, next, seen } = await shim(t, (message, _headers, count) => {
      if (message.method === 'initialize') return { status: 200, headers: { ...json, 'mcp-session-id': count === 1 ? 'bad' : 'good' },
        body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result: count === 1 ? result : { protocolVersion: '2025-06-18', capabilities: {} } }) };
      return toolList(message);
    });
    send({ id: 1, method: 'initialize', params: start });
    assert.deepEqual((await next()).result, { protocolVersion: '2025-06-18', capabilities: {} });
    send({ id: 2, method: 'tools/list' });
    await next();
    const initializes = seen.filter(({ method }) => method === 'initialize');
    assert.equal(initializes.length, 2);
    assert.deepEqual(initializes.map(({ headers }) => headers['mcp-session-id']), [undefined, undefined]);
    const [list] = seen.filter(({ method }) => method === 'tools/list');
    assert.deepEqual([list.headers['mcp-session-id'], list.headers['mcp-protocol-version']], ['good', '2025-06-18']);
  });
