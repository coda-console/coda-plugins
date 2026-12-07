import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { forwardRequest } from '../../../plugins/claude/agent/forward.mjs';

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('the Core callback hop passes status, headers and body after a slow first byte without fetch or a request timeout', async t => {
  const url = await listen(t, async (request, response) => {
    const body = await new Response(request).text();
    await delay(150);
    response.writeHead(202, { 'content-type': 'application/json', 'mcp-session-id': 's1' }).end(JSON.stringify({ echoed: body, method: request.method }));
  });
  const fetchCalls = t.mock.method(globalThis, 'fetch');
  const requestCalls = t.mock.method(http, 'request');
  const result = await forwardRequest(url + '/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}', signal: new AbortController().signal });
  assert.equal(fetchCalls.mock.callCount(), 0);
  assert.equal(requestCalls.mock.calls[0].arguments[1].timeout, 0);
  assert.equal(result.status, 202);
  assert.equal(result.headers['mcp-session-id'], 's1');
  assert.deepEqual(JSON.parse(result.body), { echoed: '{"a":1}', method: 'POST' });
});

test('aborting the signal rejects and closes the upstream request', async t => {
  let closed;
  const reached = Promise.withResolvers();
  const url = await listen(t, (request, response) => {
    closed = once(response, 'close');
    reached.resolve();
  });
  const stop = new AbortController();
  const pending = forwardRequest(url, { method: 'GET', headers: {}, signal: stop.signal });
  await reached.promise;
  stop.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await closed;
});
