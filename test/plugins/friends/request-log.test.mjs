// 写操作请求号的在途表（lib/request-log.mjs 的 createInFlight）：受理时就登记、做完就拿掉，查回只认自己入口的操作。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInFlight, requestOf } from '../../../plugins/friends/lib/request-log.mjs';

test('the in-flight table holds a write from the moment it is accepted until it ends, and answers only for the operations asked about', async () => {
  const flights = createInFlight(), grants = new Set(['grants.grant']), agents = new Set(['agents.grant', 'agents.revoke']);
  let release, started = false;
  const gate = new Promise(resolve => { release = resolve; });
  const running = flights.run(requestOf('grants.grant', { requestId: 'x' }), async () => { started = true; await gate; });
  assert.equal(started, false, 'the work has not taken a step yet');
  assert.equal(flights.has('x', grants), true, 'held from the moment it was accepted');
  assert.equal(flights.has('x', agents), false, 'another entry\'s operations do not see it');
  assert.equal(flights.has('y', grants), false);
  release();
  await running;
  assert.equal(flights.has('x', grants), false, 'gone once it ended');
});
