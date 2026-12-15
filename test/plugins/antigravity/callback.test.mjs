// The isolated entry's forward over the MCP callback (agent/callback.mjs): an answer held as long as an approval takes still
// comes back; a cancel still ends it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { callbackForward } from '../../../plugins/antigravity/agent/callback.mjs';

const CALLBACK = new URL('../../../plugins/antigravity/agent/callback.mjs', import.meta.url).href;
const FAST = new URL('./fast-timers.mjs', import.meta.url).href;

// A callback entrance answering each POST after `holdMs`, telling whether its asker went away first.
async function entrance(t, holdMs) {
  const seen = [];
  const server = createServer(async (request, response) => {
    const body = await text(request), call = { url: request.url, body, gone: false };
    seen.push(call);
    response.once('close', () => { if (!response.writableEnded) call.gone = true; });
    setTimeout(() => response.writeHead(200, { 'content-type': 'application/json' }).end('{"answer":"approved"}'), holdMs);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/callback`, seen };
}

const payload = JSON.stringify({ server: 'coda.workspace-files', headers: { 'content-type': 'application/json' }, body: '{"id":1}' });

test('an answer held past every default time limit of the client still comes back', { timeout: 60_000 }, async t => {
  // 6 s: past the keep-alive socket's 5 s, and, the forwarding process's timers running 1000 times faster, 6000 s to them.
  const { url, seen } = await entrance(t, 6000);
  const script = `import { callbackForward } from ${JSON.stringify(CALLBACK)};
    const answer = await callbackForward(${JSON.stringify(url)}, new AbortController().signal)(${JSON.stringify(payload)}, new AbortController().signal);
    console.log(JSON.stringify(answer));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', FAST, '--input-type=module', '-e', script]);
  const answer = JSON.parse(stdout);
  assert.deepEqual([answer.status, answer.body, answer.headers['content-type']], [200, '{"answer":"approved"}', 'application/json']);
  assert.deepEqual(seen.map(call => [call.url, call.body, call.gone]), [['/callback/coda.workspace-files', '{"id":1}', false]]);
});

test('a cancel, of the call or of the session, ends the call at the entrance', async t => {
  const { url, seen } = await entrance(t, 60_000);
  for (const which of ['call', 'session']) {
    const call = new AbortController(), session = new AbortController();
    const answer = callbackForward(url, session.signal)(payload, call.signal);
    while (seen.length < (which === 'call' ? 1 : 2)) await new Promise(resolve => setTimeout(resolve, 10));
    (which === 'call' ? call : session).abort();
    await assert.rejects(answer, { name: 'AbortError' });
    while (!seen.at(-1).gone) await new Promise(resolve => setTimeout(resolve, 10));
  }
});
