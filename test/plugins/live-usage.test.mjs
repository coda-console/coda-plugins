// The one file the four agents have alike (agent/live-usage.mjs): when what is used and not handed over is told.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LiveUsage, takesLiveUsage } from '../../plugins/claude/agent/live-usage.mjs';
import { TAKES, VECTORS, liveOf, valid } from './live-usage.mjs';

test('the four plugins have the same file', () => {
  const files = ['claude', 'codex', 'antigravity', 'opencode'].map(name => readFileSync(new URL(`../../plugins/${name}/agent/live-usage.mjs`, import.meta.url), 'utf8'));
  assert.equal(new Set(files).size, 1);
});
test('the schema the agents\' values are checked by takes and refuses what the vectors say', () => {
  for (const { name, value, valid: expected } of VECTORS.values) assert.equal(valid(value), expected, name);
});
test('only a client whose `initialize` names it as an object takes it', () => {
  assert.equal(takesLiveUsage(TAKES), true);
  for (const liveUsage of [undefined, null, true, [], 1]) assert.equal(takesLiveUsage({ clientCapabilities: { _meta: { coda: { liveUsage } } } }), false, JSON.stringify(liveUsage));
  for (const params of [undefined, null, {}, { clientCapabilities: {} }, { _meta: { coda: { liveUsage: {} } } }]) assert.equal(takesLiveUsage(params), false);
});

function told(t, { enabled = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const used = {}, said = [], live = new LiveUsage({ read: id => used[id] ? { inputTokens: used[id] } : null, say: message => said.push([Date.now(), message.params.sessionId, liveOf(message)?.inputTokens ?? null]) });
  live.enabled = enabled;
  return { used, said, live, use(id, tokens) { used[id] = tokens; live.changed(id); } };
}
test('nothing is told to a client that does not take it', t => {
  const { said, live, use } = told(t, { enabled: false });
  use('a', 1); live.handed('a'); t.mock.timers.tick(5000);
  assert.deepEqual(said, []);
});
test('a session is told of at once, then once a second at most, the latest alone and the last always; another session has its own second', t => {
  const { said, use } = told(t), tick = ms => t.mock.timers.tick(ms);
  use('a', 1); use('a', 2); tick(400); use('a', 3); use('b', 7); tick(600);
  assert.deepEqual(said, [[0, 'a', 1], [400, 'b', 7], [1000, 'a', 3]]);
  tick(999); use('a', 4); tick(1); assert.deepEqual(said.at(-1), [2000, 'a', 4]);
  tick(10_000); assert.equal(said.length, 4, 'nothing new, nothing told');
  use('a', 4); assert.equal(said.length, 4, 'nor the same again');
  use('a', 5); assert.deepEqual(said.at(-1), [12_000, 'a', 5]);
});
test('right after a batch what is left is told whatever the second, and what waited is not told after it', t => {
  const { used, said, live, use } = told(t), tick = ms => t.mock.timers.tick(ms);
  use('a', 1); tick(10); use('a', 2); used.a = 0; live.handed('a');
  assert.deepEqual(said, [[0, 'a', 1], [10, 'a', null]]);
  tick(5000); assert.equal(said.length, 2);
  live.handed('a'); assert.deepEqual(said.at(-1), [5010, 'a', null], 'none is told again after each');
  use('a', 9); assert.equal(said.length, 3, 'a second from there too'); tick(1000); assert.deepEqual(said.at(-1), [6010, 'a', 9]);
});
test('a value that cannot be read stops nothing', t => {
  t.mock.method(process.stderr, 'write', () => true);
  const live = new LiveUsage({ read: () => { throw new Error('x'); }, say: () => assert.fail() });
  live.enabled = true; live.changed('a'); live.handed('a');
});
