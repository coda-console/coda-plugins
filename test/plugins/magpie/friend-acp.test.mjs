import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptRemoteFrame } from '../../../plugins/magpie/agent/remote-acp.mjs';

test('a lender can publish session events and answer pending requests, but cannot request controller actions over ACP', () => {
  const pending = new Set([1]), rpc = { jsonrpc: '2.0' };
  assert.equal(acceptRemoteFrame({ ...rpc, method: 'session/update' }, pending), true);
  assert.equal(acceptRemoteFrame({ ...rpc, method: '_coda/wait' }, pending), true);
  assert.equal(acceptRemoteFrame({ ...rpc, method: 'session/request_permission', id: 1 }, pending), false);
  assert.equal(acceptRemoteFrame({ ...rpc, method: 'session/update', id: 1 }, pending), false);
  assert.equal(acceptRemoteFrame({ ...rpc, method: 'test/unsolicited' }, pending), false);
  assert.equal(acceptRemoteFrame({ ...rpc, id: 2, result: {} }, pending), false);
  assert.equal(acceptRemoteFrame({ ...rpc, id: 1, result: {} }, pending), true);
  assert.equal(acceptRemoteFrame({ ...rpc, id: 1, result: {} }, pending), false);
});
