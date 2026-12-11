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
// `told` the tool names the shim says it has written out (a PUT of the shim, which the loopback answers by itself, or never once `hold`).
async function shim(t, handle, env = {}, allowed = ['allowed_tool']) {
  const seen = [], counts = {}, told = [], done = [];
  let held = false;
  const loopback = createServer(async (request, response) => {
    const message = JSON.parse(await new Response(request).text());
    if (request.method === 'PUT') {
      told.push(message.delivered);
      done.push(message.done);
      if (!held) response.writeHead(204).end();
      return;
    }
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
  const child = spawn(process.execPath, [SHIM, `http://127.0.0.1:${loopback.address().port}/`, ...allowed], { stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ...env } });
  t.after(() => { child.kill('SIGKILL'); loopback.closeAllConnections(); loopback.close(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  return { seen, send, next: async () => JSON.parse((await lines.next()).value), counts, told, done, child, hold: () => { held = true; } };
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

test('a tool list that fails with 502, 503 or 504 is asked again until it comes, each time after the whole handshake made again', async t => {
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
  // The notice that failed was made again after a new start, and so was the handshake before each list made again.
  assert.equal(counts['notifications/initialized'], 5);
  assert.equal(counts.initialize, 5);
});

test('a tool call is never made again: one that fails with 503 or at the link is answered with the error at once', async t => {
  const { send, next, counts } = await shim(t, (message, _headers, count) => {
    if (message.method === 'tools/call') return count === 1 ? down(503) : 'destroy';
    return message.id === undefined ? down(202) : answer(message, { protocolVersion: '2025-03-26', capabilities: {} });
  });
  send({ id: 1, method: 'initialize', params: start });
  send({ method: 'notifications/initialized' });
  await next();
  send({ id: 2, method: 'tools/call', params: { name: 'allowed_tool' } });
  assert.deepEqual(await next(), { jsonrpc: '2.0', id: 2, error: { code: -32603, message: '主控 MCP 当前不可用' } });
  // The 503 left the session whole: a list after it is sent as it is, and the next call too.
  send({ id: 3, method: 'tools/list' });
  await next();
  send({ id: 4, method: 'tools/call', params: { name: 'allowed_tool' } });
  assert.deepEqual(await next(), { jsonrpc: '2.0', id: 4, error: { code: -32603, message: '主控 MCP 当前不可用' } });
  await delay(400);
  assert.equal(counts['tools/call'], 2);
});

test('a start or tool list that fails otherwise, or with an answer of the controller, is not made again', async t => {
  const { send, next, counts } = await shim(t, (message, _headers, count) => {
    if (message.method === 'initialize') return answer(message, { protocolVersion: '2025-03-26', capabilities: {} });
    if (message.id === undefined) return down(202);
    if (count === 1) return down(404);
    return { status: 200, headers: json, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'refused' } }) };
  });
  send({ id: 1, method: 'initialize', params: start });
  send({ method: 'notifications/initialized' });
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
    ? answer(message, { protocolVersion: '2025-03-26', capabilities: {} }) : message.id === undefined ? down(202) : down(503));
  send({ id: 1, method: 'initialize', params: start });
  send({ method: 'notifications/initialized' });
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
      ? answer(message, { protocolVersion: '2025-03-26', capabilities: {} }) : message.id === undefined ? down(202) : hang);
    send({ id: 1, method: 'initialize', params: start });
    send({ method: 'notifications/initialized' });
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
  const { send, next, seen, counts } = await shim(t, (message, _headers, count) => {
    if (message.method === 'initialize') return count <= 2
      ? { status: 200, headers: { ...json, 'mcp-session-id': 'good' }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }) }
      : { status: 200, headers: { ...json, 'mcp-session-id': 'bad-start' }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'no' } }) };
    if (message.method === 'notifications/initialized') return count === 1 ? { status: 404, headers: { 'mcp-session-id': 'bad-notice' }, body: '' } : down(202);
    return count === 1
      ? { status: 200, headers: { ...json, 'mcp-session-id': 'bad-list' }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'no' } }) }
      : toolList(message);
  });
  const headersOf = method => seen.filter(item => item.method === method).map(({ headers }) => [headers['mcp-session-id'], headers['mcp-protocol-version']]);
  send({ id: 1, method: 'initialize', params: start });
  await next();
  send({ method: 'notifications/initialized' });
  // The notice answered 404: the list makes the handshake again first.
  send({ id: 2, method: 'tools/list' });
  assert.equal((await next()).error.message, 'no');
  send({ id: 3, method: 'tools/list' });
  assert.equal((await next()).id, 3);
  // Neither the notice answered 404 nor the error answer of the list set a session.
  assert.deepEqual(headersOf('tools/list'), [['good', '2025-06-18'], ['good', '2025-06-18']]);
  // An `initialize` that fails (the controller answers it with an error) leaves neither header behind, nor does the one before it carry
  // them; a list after it is refused here, its handshake failing again.
  send({ id: 4, method: 'initialize', params: start });
  assert.equal((await next()).error.message, 'no');
  send({ id: 5, method: 'tools/list' });
  assert.deepEqual(await next(), { jsonrpc: '2.0', id: 5, error: { code: -32603, message: '主控 MCP 当前不可用' } });
  assert.deepEqual(headersOf('initialize'), [[undefined, undefined], [undefined, undefined], [undefined, undefined], [undefined, undefined]]);
  assert.equal(counts['tools/list'], 2);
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
  test(`an \`initialize\` answered whole with ${title} as its result is no answer: it is refused at once, nothing of it is kept, and it is not made again`, async t => {
    const { send, next, seen, counts } = await shim(t, (message, _headers, count) => {
      if (message.method === 'initialize') return { status: 200, headers: { ...json, 'mcp-session-id': count === 1 ? 'bad' : 'good' },
        body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result: count === 1 ? result : { protocolVersion: '2025-06-18', capabilities: {} } }) };
      return message.id === undefined ? down(202) : toolList(message);
    });
    send({ id: 1, method: 'initialize', params: start });
    assert.deepEqual(await next(), { jsonrpc: '2.0', id: 1, error: { code: -32603, message: '主控 MCP 当前不可用' } });
    await delay(400);
    assert.equal(counts.initialize, 1);
    send({ id: 2, method: 'initialize', params: start });
    assert.deepEqual((await next()).result, { protocolVersion: '2025-06-18', capabilities: {} });
    send({ method: 'notifications/initialized' });
    send({ id: 3, method: 'tools/list' });
    await next();
    const initializes = seen.filter(({ method }) => method === 'initialize');
    assert.equal(initializes.length, 2);
    assert.deepEqual(initializes.map(({ headers }) => [headers['mcp-session-id'], headers['mcp-protocol-version']]), [[undefined, undefined], [undefined, undefined]]);
    for (const { headers } of seen.filter(({ method }) => method !== 'initialize'))
      assert.deepEqual([headers['mcp-session-id'], headers['mcp-protocol-version']], ['good', '2025-06-18']);
  });

// A controller that holds to the handshake: a session is started by each `initialize` (`s1`, `s2`, …), a tool list or call is answered only
// in one whose `initialized` notice has come (else -32600), and a request of a session it does not know is a 400. `fault(message, count)`
// answers first: a 503 of it drops every session, as a controller started again would. `list(message, session)` answers a tool list.
function strict(fault = () => {}, list = toolList) {
  let sessions = 0;
  const live = new Set(), ready = new Set();
  return (message, headers, count) => {
    const failing = fault(message, count);
    if (failing) { live.clear(); ready.clear(); return failing; }
    if (message.method === 'initialize') {
      const session = 's' + ++sessions;
      live.add(session);
      return { status: 200, headers: { ...json, 'mcp-session-id': session },
        body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }) };
    }
    const session = headers['mcp-session-id'];
    if (!live.has(session)) return down(400);
    if (message.method === 'notifications/initialized') { ready.add(session); return down(202); }
    if (!ready.has(session)) return { status: 200, headers: json, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'not initialized' } }) };
    if (message.method === 'tools/list') return list(message, session);
    return answer(message, { content: [{ type: 'text', text: 'called ' + session }] });
  };
}
const handshaken = ({ send }) => {
  send({ id: 1, method: 'initialize', params: start });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/list' });
};

test('a tool list never overtakes an `initialized` notice made again: the handshake is made whole in a new session first, and agy is answered once each', async t => {
  const link = await shim(t, strict((message, count) => message.method === 'notifications/initialized' && count === 1 ? down(503) : undefined));
  handshaken(link);
  assert.deepEqual(await link.next(), { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: {} } });
  assert.deepEqual(await link.next(), { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'allowed_tool' }] } });
  assert.deepEqual(link.seen.map(({ method, headers }) => [method, headers['mcp-session-id']]), [
    ['initialize', undefined], ['notifications/initialized', 's1'], ['initialize', undefined], ['notifications/initialized', 's2'], ['tools/list', 's2']]);
  // Nothing else was written to agy between: the next line is the answer of the next request.
  link.send({ id: 3, method: 'tools/call', params: { name: 'allowed_tool' } });
  assert.deepEqual((await link.next()), { jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'called s2' }] } });
});

test('a tool list that fails with 503 as the controller drops its sessions is asked again in a new session, its handshake made again', async t => {
  const link = await shim(t, strict((message, count) => message.method === 'tools/list' && count === 1 ? down(503) : undefined));
  handshaken(link);
  assert.equal((await link.next()).id, 1);
  assert.deepEqual(await link.next(), { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'allowed_tool' }] } });
  assert.deepEqual(link.seen.filter(({ method }) => method === 'tools/list').map(({ headers }) => headers['mcp-session-id']), ['s1', 's2']);
  assert.equal(link.counts.initialize, 2);
  assert.equal(link.counts['notifications/initialized'], 2);
  for (let n = 0; n < 50 && !link.told.length; n++) await delay(20);
  assert.deepEqual(link.told, [['allowed_tool']]);
});

test('a tool call of a whole handshake that fails with 503 is made once, and no handshake is made again for it', async t => {
  const link = await shim(t, strict((message) => message.method === 'tools/call' ? down(503) : undefined));
  handshaken(link);
  await link.next();
  await link.next();
  link.send({ id: 3, method: 'tools/call', params: { name: 'allowed_tool' } });
  assert.deepEqual(await link.next(), { jsonrpc: '2.0', id: 3, error: { code: -32603, message: '主控 MCP 当前不可用' } });
  await delay(400);
  assert.equal(link.counts['tools/call'], 1);
  assert.equal(link.counts.initialize, 1);
});

test('a tool call that fails with 503 once leaves the handshake whole: the next call, with no tool list between, reaches the controller', async t => {
  const { send, next, counts } = await shim(t, (message, _headers, count) => {
    if (message.method === 'tools/call') return count === 1 ? down(503) : answer(message, { content: [{ type: 'text', text: 'called' }] });
    if (message.method === 'tools/list') return toolList(message);
    return message.id === undefined ? down(202) : answer(message, { protocolVersion: '2025-03-26', capabilities: {} });
  });
  send({ id: 1, method: 'initialize', params: start });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/list' });
  await next();
  await next();
  send({ id: 3, method: 'tools/call', params: { name: 'allowed_tool' } });
  assert.deepEqual(await next(), { jsonrpc: '2.0', id: 3, error: { code: -32603, message: '主控 MCP 当前不可用' } });
  assert.equal(counts['tools/call'], 1);
  send({ id: 4, method: 'tools/call', params: { name: 'allowed_tool' } });
  assert.deepEqual(await next(), { jsonrpc: '2.0', id: 4, result: { content: [{ type: 'text', text: 'called' }] } });
  assert.equal(counts['tools/call'], 2);
  assert.equal(counts.initialize, 1);
  assert.equal(counts['tools/list'], 1);
});

test('a budget set in CODA_MCP_RETRY_BUDGET_MS is the one a tool list that keeps failing is given up on within', { timeout: 15000 }, async t => {
  const { send, next } = await shim(t, message => message.method === 'initialize'
    ? answer(message, { protocolVersion: '2025-03-26', capabilities: {} }) : down(503), { CODA_MCP_RETRY_BUDGET_MS: '1000' });
  send({ id: 1, method: 'initialize', params: start });
  await next();
  const before = Date.now();
  send({ id: 2, method: 'tools/list' });
  assert.equal((await next()).error.code, -32603);
  const spent = Date.now() - before;
  assert.ok(spent >= 800 && spent < 2500, `gave up after ${spent} ms`);
});

for (const [title, fault, env] of [
  ['answered 400', down(400), {}],
  ['answered 503 until the budget is spent', down(503), { CODA_MCP_RETRY_BUDGET_MS: '1000' }],
]) test(`with its \`initialized\` notice ${title}, no tool list or call is sent to the controller: they are refused here`, { timeout: 15000 }, async t => {
  const link = await shim(t, strict(message => message.method === 'notifications/initialized' ? fault : undefined), env);
  handshaken(link);
  assert.equal((await link.next()).id, 1);
  // The list makes the handshake again, which fails again.
  assert.deepEqual(await link.next(), { jsonrpc: '2.0', id: 2, error: { code: -32603, message: '主控 MCP 当前不可用' } });
  link.send({ id: 3, method: 'tools/call', params: { name: 'allowed_tool' } });
  assert.deepEqual(await link.next(), { jsonrpc: '2.0', id: 3, error: { code: -32603, message: '主控 MCP 当前不可用' } });
  await delay(200);
  assert.equal(link.counts['tools/list'], undefined);
  assert.equal(link.counts['tools/call'], undefined);
});

test('a later page asked again after the controller drops its session has its cursor taken anew from the first page of the new session', async t => {
  // Cursors are the session's own: one of another session is not known.
  const paged = (message, session) => message.params?.cursor === undefined
    ? answer(message, { tools: [{ name: 'allowed_tool' }], nextCursor: session + ':2' })
    : message.params.cursor === session + ':2' ? answer(message, { tools: [{ name: 'second_tool' }] })
      : { status: 200, headers: json, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'unknown cursor' } }) };
  const link = await shim(t, strict((message, count) => message.method === 'tools/list' && count === 2 ? down(503) : undefined, paged),
    {}, ['allowed_tool', 'second_tool']);
  handshaken(link);
  assert.equal((await link.next()).id, 1);
  assert.deepEqual(await link.next(), { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'allowed_tool' }], nextCursor: 's1:2' } });
  link.send({ id: 3, method: 'tools/list', params: { cursor: 's1:2' } });
  assert.deepEqual(await link.next(), { jsonrpc: '2.0', id: 3, result: { tools: [{ name: 'second_tool' }] } });
  // The second page failed in s1; s2 was started, its first page listed again for its cursor, and the second asked with it.
  assert.deepEqual(link.seen.filter(({ method }) => method === 'tools/list').map(({ headers }) => headers['mcp-session-id']), ['s1', 's1', 's2', 's2']);
  // Nothing else was written to agy: the next line is the answer of the next request.
  link.send({ id: 4, method: 'tools/call', params: { name: 'second_tool' } });
  assert.equal((await link.next()).id, 4);
  for (let n = 0; n < 50 && new Set(link.told.flat()).size < 2; n++) await delay(20);
  assert.deepEqual([...new Set(link.told.flat())].sort(), ['allowed_tool', 'second_tool']);
});

test('tools a new session lists on the pages before the one asked for, which agy was never given, come with that page and are told only once written', async t => {
  let link, toldBefore;
  // The first page of s1 lists `allowed_tool`; in a later session the first page also lists `second_tool`, and the second only the first.
  const paged = (message, session) => {
    if (message.params?.cursor === undefined)
      return answer(message, { tools: [{ name: 'allowed_tool' }, ...(session === 's1' ? [] : [{ name: 'second_tool' }])], nextCursor: session + ':2' });
    toldBefore = link.told.flat();
    return answer(message, { tools: [{ name: 'allowed_tool' }] });
  };
  link = await shim(t, strict((message, count) => message.method === 'tools/list' && count === 2 ? down(503) : undefined, paged),
    {}, ['allowed_tool', 'second_tool']);
  handshaken(link);
  await link.next();
  assert.deepEqual((await link.next()).result.tools, [{ name: 'allowed_tool' }]);
  for (let n = 0; n < 50 && !link.told.length; n++) await delay(20);
  link.send({ id: 3, method: 'tools/list', params: { cursor: 's1:2' } });
  assert.deepEqual(await link.next(), { jsonrpc: '2.0', id: 3, result: { tools: [{ name: 'allowed_tool' }, { name: 'second_tool' }] } });
  // Nothing of the pages listed again was told before the page that has it was written out.
  assert.deepEqual(toldBefore, ['allowed_tool']);
  for (let n = 0; n < 50 && link.told.length < 2; n++) await delay(20);
  assert.deepEqual([...new Set(link.told.flat())].sort(), ['allowed_tool', 'second_tool']);
});

test('a later page asked again in a new session is answered within its budget, however long the loopback takes to hear what was told', { timeout: 10000 }, async t => {
  const paged = (message, session) => message.params?.cursor === undefined
    ? answer(message, { tools: [{ name: 'allowed_tool' }], nextCursor: session + ':2' })
    : answer(message, { tools: [{ name: 'second_tool' }] });
  const link = await shim(t, strict((message, count) => message.method === 'tools/list' && count === 2 ? down(503) : undefined, paged),
    { CODA_MCP_RETRY_BUDGET_MS: '2000' }, ['allowed_tool', 'second_tool']);
  handshaken(link);
  await link.next();
  await link.next();
  for (let n = 0; n < 50 && !link.told.length; n++) await delay(20);
  // From now on the loopback never answers what it is told: waiting on it as the page is asked again would spend the page's whole budget.
  link.hold();
  link.send({ id: 3, method: 'tools/list', params: { cursor: 's1:2' } });
  assert.deepEqual(await link.next(), { jsonrpc: '2.0', id: 3, result: { tools: [{ name: 'second_tool' }] } });
});

test('the shim tells the loopback whether each page it wrote ended the list: not one with a next cursor, though it has every tool', async t => {
  const paged = message => message.params?.cursor === undefined
    ? answer(message, { tools: [{ name: 'allowed_tool' }], nextCursor: 'tail' })
    : answer(message, { tools: [] });
  const link = await shim(t, strict(() => undefined, paged));
  handshaken(link);
  await link.next();
  assert.deepEqual(await link.next(), { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'allowed_tool' }], nextCursor: 'tail' } });
  for (let n = 0; n < 50 && !link.told.length; n++) await delay(20);
  assert.deepEqual([link.told, link.done], [[['allowed_tool']], [false]]);
  link.send({ id: 3, method: 'tools/list', params: { cursor: 'tail' } });
  assert.deepEqual(await link.next(), { jsonrpc: '2.0', id: 3, result: { tools: [] } });
  for (let n = 0; n < 50 && link.told.length < 2; n++) await delay(20);
  assert.deepEqual([link.told, link.done], [[['allowed_tool'], []], [false, true]]);
  // A list agy asks again from its first page is not over until its last page again.
  link.send({ id: 4, method: 'tools/list' });
  assert.equal((await link.next()).result.nextCursor, 'tail');
  for (let n = 0; n < 50 && link.told.length < 3; n++) await delay(20);
  assert.deepEqual(link.done, [false, true, false]);
});
