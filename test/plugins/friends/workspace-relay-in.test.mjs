import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { IncomingWorkspaceRelay } from '../../../plugins/friends/lib/workspace-relay-in.mjs';
import { MAX_CONTROL } from '../../../plugins/friends/lib/workspace-transfer.mjs';

function connection(t, cache) {
  const grant = randomUUID(), connection = randomUUID(), stop = new AbortController();
  const relay = new IncomingWorkspaceRelay(cache);
  const stream = relay.observe({ grant, connection, signal: stop.signal, body: new ReadableStream(), release() {} });
  t.after(async () => { stop.abort(); await stream.cancel().catch(() => {}); });
  const ask = action => relay.receive({ grant, connection, signal: stop.signal,
    request: new Request('http://relay', { method: 'POST', body: JSON.stringify(action) }), send: () => assert.fail('no ACP calls expected') });
  return { relay, ask };
}

const offer = () => ({ phase: 'offer', id: randomUUID(), project: 'a'.repeat(64), version: 'b'.repeat(64) });

test('disabling the relay also rejects a direct offer or commit on a live connection', async t => {
  const { relay, ask } = connection(t, { get: () => null });
  const request = offer();
  assert.equal((await ask(request)).status, 200);
  relay.setOrigins('');
  assert.equal((await ask({ phase: 'commit', id: request.id })).status, 404);
  assert.equal((await ask(offer())).status, 404);
});

test('an over-limit cache manifest gives the sender a cache miss, while an exact hit needs no manifest', async t => {
  const cached = { version: 'c'.repeat(64), entries: [{ path: 'a'.repeat(MAX_CONTROL) }] };
  const first = connection(t, { get: () => cached });
  assert.deepEqual(await (await first.ask(offer())).json(), { base: null });
  const second = connection(t, { get: () => cached });
  assert.deepEqual(await (await second.ask({ ...offer(), version: cached.version })).json(), { base: cached.version });
});
