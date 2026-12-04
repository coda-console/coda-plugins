import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const magpie = process.env.CODA_TEST_MAGPIE;
const thread = '1029fa36-09ce-4b30-a28c-12d9948d6edd';
const fixture = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize' ? { protocolVersion: params.protocolVersion } : method === 'tools/list'
    ? { tools: [{ name: 'spawn' }, { name: 'workflow_run' }] }
    : { content: [{ type: 'text', text: process.env.BRIDGE_TEST_SECRET === 'private-fixture' ? params.name : 'wrong host' }] };
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
`;
const mcpServers = [{ name: 'coda', command: process.execPath, args: ['-e', fixture], env: [{ name: 'BRIDGE_TEST_SECRET', value: 'private-fixture' }] }];
const entry = fileURLToPath(new URL('../../../plugins/magpie/agent/entry.mjs', import.meta.url));

test('the Antigravity proxy selects its lender and uses one controller approval and the actual command result', {
  skip: !magpie, timeout: 15000,
}, async t => {
  const path = await mkdtemp(join(tmpdir(), 'magpie-agy-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeFile(join(path, 'coda-friends-claude'), '#!' + process.execPath + '\n' + String.raw`
const { createInterface } = require('node:readline');
const send = value => console.log(JSON.stringify(value));
const acp = value => send({ acp: { jsonrpc: '2.0', ...value } });
const response = (id, result) => acp({id, result});
let routerSession, target, n = 0;
const waiting = new Map();
function mcp(method, params, notification = false, server) {
  const id = String(++n), jsonrpc = '2.0';
  const request = { method: 'POST', headers: routerSession && !server ? { 'mcp-session-id': routerSession } : {}, ...(server ? { server } : {}),
    body: JSON.stringify({ jsonrpc, method, params, ...(notification ? {} : { id }) }) };
  return new Promise(resolve => {
    waiting.set(id, resolve);
    send({ mcp: id, request });
  });
}
const model = () => ({ id: 'model', category: 'model', name: '模型', type: 'select', currentValue: target,
  options: [{ value: target, name: target }] });
const strength = () => ({ id: 'effort', category: 'thought_level', name: '思考强度', type: 'select', currentValue: 'high',
  options: [{ value: 'high', name: '高' }] });
const explore = async () => {
  const init = await mcp('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agy', version: '1' } });
  routerSession = init.headers['mcp-session-id'];
  await mcp('notifications/initialized', {}, true);
  await mcp('tools/list', {});
};
send({targets: [{id:'claude',location:'Claude'}, {id:'agy-a',agent:'antigravity',location:'A'}, {id:'agy-b',agent:'antigravity',location:'B'}]});
createInterface({ input: process.stdin }).on('line', async line => {
  if (line.includes('private-fixture') || line.includes('BRIDGE_TEST_SECRET')) process.exit(88);
  const frame = JSON.parse(line);
  if (frame.target) { target = frame.target; return send({ready:true}); }
  if (frame.mcpResult) { waiting.get(frame.mcpResult)?.(frame.result); waiting.delete(frame.mcpResult); return; }
  const { id, method, params } = frame.acp;
  if (method === 'session/new' || method === 'session/resume') {
    if (params.mcpServers.length) process.exit(89);
    response(id, { sessionId: 'agy-session', configOptions:[model(),strength()], _meta: params._meta });
    await explore();
  } else if (method === 'session/prompt') {
    const command = params.prompt[0].text;
    let result;
    if (command === 'check-coda-mcp') {
      await mcp('initialize', { protocolVersion: '2025-03-26' }, false, 'coda');
      const listed = await mcp('tools/list', {}, false, 'coda');
      if (!JSON.parse(listed.body).result?.tools.some(tool => tool.name === 'spawn')) process.exit(90);
      const denied = await mcp('initialize', {}, false, 'other');
      if (denied.status !== 404) process.exit(91);
      result = await mcp('tools/call', { name: 'workflow_run', arguments: {} }, false, 'coda');
    } else if (command === 'check-plugin-mcp') {
      await mcp('initialize', { protocolVersion: '2025-03-26' }, false, 'sample');
      result = await mcp('tools/call', { name: 'sample_write', arguments: {} }, false, 'sample');
      const error = JSON.parse(result.body).error;
      if (error) result.body = JSON.stringify({ result: { content: [{ type: 'text', text: error.message }] } });
    } else result = await mcp('tools/call', {name:'workspace__bash', arguments:{command,cwd:'.'}});
    const content = JSON.parse(result.body).result?.content ?? [];
    acp({method:'session/update',params:{sessionId:'agy-session',update:{sessionUpdate:'agent_message_chunk',
      content:{type:'text',text:JSON.stringify(content)}}}});
    response(id, {stopReason:'end_turn'});
  } else response(id, {});
});
`, { mode: 0o700 });

  async function client(target, check) {
    const proc = spawn(process.execPath, [entry, '--antigravity'], { stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, PATH: path + ':' + process.env.PATH, CODA_SESSION_TMP: path, CODA_AGENT_TARGET: target, CODA_THREAD_ID: thread,
        CODA_TOOLS: JSON.stringify({ magpie }) } });
    const closed = once(proc, 'close');
    const abort = () => proc.kill();
    t.signal.addEventListener('abort', abort, { once: true });
    const output = createInterface({ input: proc.stdout });
    const frames = output[Symbol.asyncIterator]();
    const write = message => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    async function collect(until, onFrame = () => {}) {
      for (;;) {
        const { done, value } = await frames.next();
        assert.equal(done, false, 'proxy stopped before its reply');
        const message = JSON.parse(value);
        await onFrame(message);
        if (until(message)) return message;
      }
    }
    async function ask(id, method, params, onFrame) {
      write({ id, method, params });
      const message = await collect(frame => frame.id === id, onFrame);
      assert.equal(message.error, undefined, JSON.stringify(message.error));
      return message.result;
    }
    try {
      await ask(1, 'initialize', { protocolVersion: 1 });
      await check({ ask, write });
    } finally {
      proc.stdin.end();
      const force = setTimeout(() => proc.kill('SIGKILL'), 2000).unref();
      await closed;
      clearTimeout(force);
      output.close();
      t.signal.removeEventListener('abort', abort);
    }
  }
  const sessions = [];
  await client('agy-a', async ({ ask, write }) => {
    const opened = await ask(2, 'session/new', { cwd: path, mcpServers: [...mcpServers, { ...mcpServers[0], name: 'sample' }] });
    const { sessionId } = opened;
    sessions.push(sessionId);
    assert.deepEqual(opened.configOptions.map(o => o.currentValue), ['agy-a', 'high', 'manual']);
    async function prompt(id, command, decision) {
      const requests = [], updates = [];
      await ask(id, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: command }] }, frame => {
        if (frame.method === 'session/request_permission') {
          requests.push(frame.params.toolCall);
          write({ id: frame.id, result: { outcome: { outcome: 'selected', optionId: decision } } });
        }
        if (frame.params?.update?.sessionUpdate === 'tool_call_update') updates.push(frame.params.update);
      });
      return { requests, updates };
    }
    assert.deepEqual(opened._meta.coda.friendMcpNames, ['coda', 'sample']);
    const output = [];
    await ask(7, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'check-coda-mcp' }] }, frame => {
      if (frame.params?.update?.content?.text) output.push(frame.params.update.content.text);
    });
    assert.match(output.join(''), /workflow_run/);
    const rejected = await prompt(8, 'check-plugin-mcp', 'deny');
    assert.deepEqual(rejected.requests.map(call => call.title), ['sample / sample_write']);
    assert.equal(rejected.updates.at(-1).status, 'failed');
    const approved = await prompt(9, 'check-plugin-mcp', 'allow');
    assert.deepEqual(approved.requests.map(call => call.title), ['sample / sample_write']);
    assert.equal(approved.updates.at(-1).status, 'completed');
    const allowed = await prompt(3, 'printf allowed > allowed.txt; printf result; exit 7', 'allow');
    assert.equal(allowed.requests.length, 1);
    assert.match(allowed.requests[0].rawInput.command, /exit 7/);
    assert.equal(await readFile(join(path, 'allowed.txt'), 'utf8'), 'allowed');
    assert.deepEqual(allowed.updates.at(-1).rawOutput, { exitCode: 7, signal: null, output: 'result', truncated: false });
    const denied = await prompt(4, 'printf denied > denied.txt', 'deny');
    assert.equal(denied.requests.length, 1);
    await assert.rejects(readFile(join(path, 'denied.txt')), { code: 'ENOENT' });
    await ask(5, 'session/set_config_option', { sessionId, configId: 'mode', value: 'full' });
    const full = await prompt(6, 'printf full > full.txt', 'deny');
    assert.equal(full.requests.length, 0);
    assert.equal(await readFile(join(path, 'full.txt'), 'utf8'), 'full');
  });

  await client('agy-a', async ({ ask }) => {
    const resumed = await ask(2, 'session/load', { cwd: path, sessionId: sessions[0], mcpServers });
    assert.equal(resumed.configOptions[0].currentValue, 'agy-a');
    assert.deepEqual(resumed._meta.coda.friendMcpNames, ['coda']);
  });
  await client('agy-b', async ({ ask }) => {
    const opened = await ask(2, 'session/new', { cwd: path });
    assert.equal(opened.configOptions[0].currentValue, 'agy-b');
  });
});
