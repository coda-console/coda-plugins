import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Turns } from '../../../plugins/antigravity/agent/turns.mjs';

const NOT_FOUND = 'NOT_FOUND (code 404): Requested entity was not found.';
const chunk = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const notice = error => chunk(`\n⚠ ${error}\n`);

test('Turns: a notice when no prompt of the session runs is passed on; the answer of an unknown request is left alone; clear forgets what is left', () => {
  const warned = [];
  const turns = new Turns({ warn: (kind, text) => warned.push([kind, text]) });
  const message = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: notice(NOT_FOUND) } };
  assert.deepEqual(turns.screen(message), { before: [], keep: true });
  assert.deepEqual(turns.begin(1, 's'), []);
  turns.abandon(1);
  assert.deepEqual(turns.pendingIds(), []);
  assert.deepEqual(turns.screen(message), { before: [], keep: true });
  const answer = { jsonrpc: '2.0', id: 7, result: { stopReason: 'end_turn' } };
  assert.deepEqual(turns.screen(answer), { before: [], keep: true });
  assert.equal(answer.error, undefined);
  turns.begin(2, 's');
  assert.deepEqual(turns.pendingIds(), [2]);
  assert.deepEqual(turns.screen(message), { before: [], keep: false });
  turns.dropSession('s'); // a closed session forgets what it held
  const done = { jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } };
  assert.deepEqual(turns.screen(done), { before: [], keep: true });
  assert.equal(done.error, undefined);
  assert.deepEqual(warned, []);
  turns.begin(3, 's');
  turns.screen(message);
  assert.deepEqual(turns.begin(4, 's'), [message], 'a second prompt of the session lets the chunk the first left go, at once');
  turns.screen(message);
  turns.clear();
  assert.deepEqual([turns.pendingIds(), turns.held.size], [[], 0]);
  // A Background that was given stays the caller's: clear does not end what it follows.
  let closed = 0;
  const given = new Turns({ background: { begin() {}, spoke() {}, finish: () => null, closeAll: () => closed++ }, warn() {} });
  given.begin(1, 's');
  given.clear();
  assert.equal(closed, 0);
});

test('Turns: the network sentence of a running prompt becomes a plain -32603 of the turn, not a service failure', () => {
  const NETWORK = 'There was a network issue connecting to the server, please try again.';
  for (const text of [NETWORK, `⚠ ${NETWORK}`, `\n⚠ ${NETWORK}\n`]) {
    const warned = [];
    const turns = new Turns({ warn: (kind, line) => warned.push([kind, line]) });
    turns.begin(1, 's');
    const message = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: chunk(text) } };
    assert.deepEqual(turns.screen(message), { before: [], keep: false });
    const answer = { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } };
    assert.deepEqual(turns.screen(answer), { before: [], keep: true });
    assert.equal(answer.result, undefined);
    assert.deepEqual(answer.error, { code: -32603, message: NETWORK });
    assert.deepEqual(warned, [['held', NETWORK]]);
  }
  // A longer reply that merely contains the sentence is the answer and is let through.
  const turns = new Turns({ warn() {} });
  turns.begin(1, 's');
  const quoting = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: chunk(`It said "${NETWORK}"`) } };
  assert.deepEqual(turns.screen(quoting), { before: [], keep: true });
  const answer = { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } };
  turns.screen(answer);
  assert.equal(answer.error, undefined);
});
