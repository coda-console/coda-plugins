import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sessionMcp } from '../../../plugins/magpie/agent/session-mcp.mjs';

const fixture = String.raw`
const readline = require('node:readline');
const waiting = new Map();
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'notifications/cancelled') {
    waiting.get(msg.params.requestId)?.();
    waiting.delete(msg.params.requestId);
  } else if (msg.method === 'initialize') send(msg.id, { pid: process.pid });
  else if (msg.method === 'notifications/initialized') return;

  else if (msg.method === 'tools/list') send(msg.id, { tools: [{ name: 'spawn' }, { name: 'workflow_run' }] });
  else if (msg.params.name === 'exit') process.exit(0);
  else if (msg.params.name === 'large') send(msg.id, { value: 'x'.repeat(1150000) });
  else if (msg.params.name === 'wait') waiting.set(msg.id, () => send(msg.id, { cancelled: true }));
  else send(msg.id, { name: msg.params.name, keyPresent: process.env.TEST_MCP_KEY === 'fixture', pid: process.pid });
});
`;

test('MCP dispatch stays in the project session, supports simultaneous calls and stops with the connection', { timeout: 5000 }, async () => {
  const end = new AbortController();
  const config = { name: 'coda', command: process.execPath, args: ['-e', fixture], env: [{ name: 'TEST_MCP_KEY', value: 'fixture' }] };
  const bridge = sessionMcp([{ ...config, name: 'workspace' }, { ...config, name: 'invalid.name' }, config, config], process.cwd(), end.signal);
  const post = (method, id, params, signal = end.signal, server = 'coda') => bridge.request({
    server, method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method, id, params }),
  }, signal);
  const result = async (...args) => JSON.parse((await post(...args)).body).result;
  try {
    assert.deepEqual(bridge.names, ['coda']);
    assert.equal((await post('initialize', 1, {}, end.signal, 'other')).status, 404);
    assert.equal(JSON.parse((await post('tools/list', 2)).body).error.code, -32000);
    const { pid } = await result('initialize', 3, {});
    assert.deepEqual((await result('tools/list', 4)).tools.map(tool => tool.name), ['spawn', 'workflow_run']);
    const cancel = new AbortController();
    const waiting = post('tools/call', 5, { name: 'wait' }, cancel.signal);
    assert.deepEqual(await result('tools/call', 6, { name: 'spawn' }), { name: 'spawn', keyPresent: true, pid });
    cancel.abort();
    assert.equal(JSON.parse((await waiting).body).error.code, -32603);
    assert.equal((await result('tools/call', 7, { name: 'large' })).value.length, 1150000);
    assert.equal(JSON.parse((await post('tools/call', 8, { name: 'exit' })).body).error.code, -32603);
    const recovered = await result('tools/call', 9, { name: 'workflow_run' });
    assert.equal(recovered.name, 'workflow_run');
    assert.equal(recovered.keyPresent, true);
    assert.notEqual(recovered.pid, pid);
    end.abort();
    const gone = () => {
      try { process.kill(recovered.pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
    };
    for (let i = 0; i < 100 && !gone(); i++) await delay(20);
    assert.ok(gone(), 'stdio subprocess was reaped');
  } finally { end.abort(); bridge.close(); }
});
