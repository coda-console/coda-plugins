// Installed under a temporary release directory with an absolute Node shebang.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { buffer, text } from 'node:stream/consumers';
import { setTimeout as wait } from 'node:timers/promises';

assert.equal(process.env.CODA_AGENT_SANDBOX_CANDIDATES, undefined);
const plan = JSON.parse(readFileSync(new URL('plan.json', import.meta.url)));
// Nocturne 2.7.0's, unless the plan says an older one's.
const features = plan.version?.features
  ?? ['workspace', 'credentials', 'idle-snapshot', 'mcp-forward', 'credential-writeback', 'startup-files'];
if (process.argv[2] === 'version') {
  assert.deepEqual(process.argv.slice(2), ['version', '--json']);
  console.log(JSON.stringify({ schema: 'nocturne-lend-version@1', version: 'test', commit: '0'.repeat(40),
    protocols: ['lend@1'], features, ...plan.version }));
  process.exit(0);
}
assert.deepEqual(process.argv.slice(2), ['run']);
assert.equal(process.env.CODA_ISOLATED_DIR, plan.directory);
assert.equal(process.env.CODA_ISOLATED_MCP, 'test-callback');
assert.equal(process.env.CODA_CODEX_TEST_LEND, undefined);
if ('runtimeDir' in plan) assert.equal(process.env.XDG_RUNTIME_DIR ?? null, plan.runtimeDir);
const descriptor = JSON.parse(await text(new Socket({ fd: 3 })));
writeFileSync(new URL('received.json', import.meta.url), JSON.stringify(descriptor));
// A runner without the feature takes no field it does not know.
if (!features.includes('startup-files')) assert.ok(!('startupFiles' in descriptor), 'descriptor-invalid: startupFiles');
const channel = new Socket({ fd: 4 });
const replies = createInterface({ input: channel })[Symbol.asyncIterator]();
const send = rpc => channel.write(JSON.stringify({ jsonrpc: '2.0', ...rpc }) + '\n');
const results = [];
let id = 0;
for (const action of plan.steps) {
  if (action.notify) send({ method: action.notify, params: action.params });
  if (action.wait) await wait(action.wait);
  if (action.output) process.stdout.write(action.output);
  if (action.stderr) process.stderr.write(action.stderr);
  if (action.echo) process.stdout.write(await buffer(process.stdin));
  if (action.consume) await text(process.stdin);
  // The plugin asks network.stats on this channel; `serve` answers it with `result` or `error`, or reads it and stays silent (`hang`).
  if (action.serve) {
    const request = JSON.parse((await replies.next()).value);
    assert.equal(typeof request.id, 'number');
    assert.deepEqual({ ...request, id: 0 }, { jsonrpc: '2.0', id: 0, method: 'network.stats', params: {} });
    if (!action.serve.hang) send({ id: request.id, ...action.serve });
  }
  if (action.stop) {
    assert.deepEqual(JSON.parse((await replies.next()).value), { jsonrpc: '2.0', method: 'stop' });
    break;
  }
  if (action.ask) {
    send({ method: action.ask, params: action.params, id: ++id });
    const reply = JSON.parse((await replies.next()).value);
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, id);
    const value = reply.result ?? reply.error;
    if (value.data) value.data = createHash('sha256').update(Buffer.from(value.data, 'base64')).digest('hex');
    results.push(value);
  }
}
writeFileSync(new URL('results.json', import.meta.url), JSON.stringify(results));
channel.end();
process.exitCode = plan.exit ?? 0;
