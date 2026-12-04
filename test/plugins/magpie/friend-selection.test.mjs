import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const targets = [
  { id: 'lender-a', location: '好友 · 第一台 · Claude SDK' },
  { id: 'lender-b', location: '好友 · 第二台 · Claude SDK' },
];
const entry = new URL('../../../plugins/magpie/agent/entry.mjs', import.meta.url);

test('a Magpie session chooses from all grants, keeps the choice on resume and refuses a revoked grant', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'magpie-selection-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const trace = join(directory, 'trace');
  const magpie = join(directory, 'magpie');
  // Only the local Router's readiness is needed for this request-routing test.
  await writeFile(magpie, '#!' + process.execPath + '\n' + String.raw`
const http = require('node:http');
if (process.argv[2] === 'serve') {
  const port = Number(process.env.MAGPIE_ADDR.split(':').at(-1));
  http.createServer((_, res) => res.end('{}')).listen(port, '127.0.0.1');
}
`, { mode: 0o700 });
  await writeFile(join(directory, 'coda-friends-claude'), '#!' + process.execPath + '\n' + String.raw`
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const send = frame => console.log(JSON.stringify(frame));
const acp = frame => send({ acp: { jsonrpc: '2.0', ...frame } });
send({ targets: JSON.parse(process.env.FIXTURE_TARGETS) });
const remoteId = 'remote-claude-session';
let model = 'claude-fixture', target;
const config = () => [{ id: 'model', name: '模型', category: 'model', type: 'select', currentValue: model,
  options: [{ value: 'claude-fixture', name: 'Claude Fixture' }, { value: 'claude-other', name: 'Claude Other' },
    ...(target === 'lender-b' ? [{ value: 'claude-only-on-second', name: 'Claude Second' }] : [])] }];
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  appendFileSync(process.env.FIXTURE_TRACE, line + '\n');
  if (frame.target) { target = frame.target; return send({ ready: true }); }
  const { id, method, params } = frame.acp;
  if (method === 'session/set_config_option') {
    if (params.sessionId !== remoteId || params.configId !== 'model') throw Error('bad native configuration');
    model = params.value;
    return acp({ id, result: { configOptions: config() } });
  }
  if (method === 'session/prompt') {
    if (params.sessionId !== remoteId) throw Error('prompt sent with the controller session ID');
    acp({ method: 'session/update', params: { sessionId: remoteId, update: { sessionUpdate: 'config_option_update',
      configOptions: [...config(),
        { id: 'mode', category: 'mode', currentValue: 'dontAsk' }] } } });
    acp({ method: 'session/update', params: { sessionId: remoteId, update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'hello' } } } });
    return acp({ id, result: { stopReason: 'end_turn' } });
  }
  if (method === 'session/load' && params.sessionId !== remoteId) throw Error('wrong resumed Claude session');
  const configOptions = config();
  const result = method === 'session/new' ? { sessionId: remoteId, configOptions }
    : method === 'session/load' ? { configOptions } : {};
  acp({ id, result });
});
`, { mode: 0o700 });
  const lines = async () => (await readFile(trace, 'utf8').catch(e => {
    if (e.code === 'ENOENT') return '';
    throw e;
  })).trim().split('\n').filter(Boolean).map(JSON.parse);
  async function launch(available, callback, { target, thread } = {}) {
    const { CODA_THREAD_ID: _, CODA_AGENT_TARGET: __, ...env } = process.env;
    const proc = spawn(process.execPath, [fileURLToPath(entry)], {
      env: { ...env, PATH: directory + ':' + process.env.PATH, CODA_SESSION_TMP: directory,
        ...(target ? { CODA_AGENT_TARGET: target } : {}),
        ...(thread ? { CODA_THREAD_ID: thread } : {}),
        CODA_TOOLS: JSON.stringify({ magpie }), FIXTURE_TARGETS: JSON.stringify(available), FIXTURE_TRACE: trace },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const exited = once(proc, 'exit');
    const abort = () => proc.kill();
    t.signal.addEventListener('abort', abort, { once: true });
    const output = createInterface({ input: proc.stdout });
    const frames = output[Symbol.asyncIterator]();
    const send = frame => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
    async function next(wanted) {
      for (;;) {
        const { value, done } = await frames.next();
        assert.ok(!done, 'Agent closed before replying');
        const result = JSON.parse(value);
        if (wanted(result)) return result;
      }
    }
    const response = id => next(frame => frame.id === id);
    const method = name => next(frame => frame.method === name);
    function request(id, method, params) { send({ id, method, params }); return response(id); }
    try {
      await request(1, 'initialize', { protocolVersion: 1 });
      await callback({ send, response, method, next, request });
    } finally {
      proc.stdin.end();
      const force = setTimeout(() => proc.kill('SIGKILL'), 1000).unref();
      await exited;
      clearTimeout(force);
      output.close();
      t.signal.removeEventListener('abort', abort);
    }
  }
  const message = (id, sessionId) => ({ id, method: 'session/prompt',
    params: { sessionId, prompt: [{ type: 'text', text: 'work' }] } });
  let sessionId;
  await launch(targets, async client => {
    const opened = (await client.request(2, 'session/new', { cwd: directory })).result;
    ({ sessionId } = opened);
    const [pending] = opened.configOptions;
    assert.equal(pending.category, 'model');
    assert.equal(pending.options[0]._meta.coda.default, true);
    client.send(message(3, sessionId));
    const first = await client.method('elicitation/create');
    assert.equal(first.params.sessionId, sessionId);
    assert.deepEqual(first.params.requestedSchema.properties.friend.oneOf,
      targets.map(({ id, location }) => ({ const: id, title: location })));
    assert.deepEqual(await lines(), []);
    client.send({ method: 'session/cancel', params: { sessionId } });
    assert.equal((await client.method('$/cancel_request')).params.requestId, first.id);
    assert.equal((await client.response(3)).result.stopReason, 'cancelled');
    assert.deepEqual(await lines(), []);

    client.send(message(4, sessionId));
    const choice = await client.method('elicitation/create');
    client.send({ id: choice.id, result: { action: 'accept', content: { friend: targets[1].id } } });
    const configured = await client.next(frame => frame.params?.update?.sessionUpdate === 'config_option_update');
    assert.equal(configured.params.update.configOptions[0].currentValue, 'claude-fixture');
    const mode = await client.next(frame => frame.params?.update?.sessionUpdate === 'config_option_update');
    assert.equal(mode.params.update.configOptions.find(option => option.category === 'mode').currentValue, 'manual');
    const got = await client.next(frame => frame.params?.update?.sessionUpdate === 'agent_message_chunk');
    assert.equal(got.params.sessionId, sessionId);
    assert.equal((await client.response(4)).result.stopReason, 'end_turn');
    client.send(message(5, sessionId));
    assert.equal((await client.response(5)).result.stopReason, 'end_turn');
  });
  await launch(targets, async client => {
    assert.equal((await client.request(2, 'session/load', { cwd: directory, sessionId })).result.sessionId, sessionId);
    assert.equal((await client.request(3, 'session/prompt', message(3, sessionId).params)).result.stopReason, 'end_turn');
  });
  await launch([targets[0]], async client => {
    const missing = await client.request(2, 'session/load', { cwd: directory, sessionId });
    assert.match(missing.error.message, /授权已撤销/);
  });
  assert.deepEqual((await lines()).filter(frame => frame.target).map(frame => frame.target), [targets[1].id, targets[1].id]);

  await launch([targets[0]], async client => {
    const opened = (await client.request(2, 'session/new', { cwd: directory,
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'private project probe instructions' }] } })).result;
    const select = options => options.find(item => item.category === 'model');
    const approval = options => options.find(item => item.category === 'mode');
    assert.equal(select(opened.configOptions).currentValue, 'claude-fixture', 'one grant must report the real catalog before a prompt');
    assert.deepEqual(select(opened.configOptions).options.map(choice => choice.value), ['claude-fixture', 'claude-other']);
    assert.equal(approval(opened.configOptions).currentValue, 'manual');
    assert.ok((await lines()).filter(frame => frame.acp?.method === 'session/new').every(frame => !frame.acp.params.systemPrompt),
      'a catalog probe must not send project instructions to the lender');
    const sessionId = opened.sessionId;
    const model = await client.request(3, 'session/set_config_option', { sessionId, configId: 'model', value: 'claude-other' });
    assert.equal(select(model.result.configOptions).currentValue, 'claude-other');
    const full = await client.request(4, 'session/set_config_option', { sessionId, configId: 'mode', value: 'full' });
    assert.equal(approval(full.result.configOptions).currentValue, 'full');
    const invalid = await client.request(5, 'session/set_config_option', { sessionId, configId: 'mode', value: 'auto' });
    assert.ok(invalid.error, 'no automatic policy is available');
    client.send(message(6, sessionId));
    const configured = await client.next(frame => frame.params?.update?.sessionUpdate === 'config_option_update');
    assert.equal(select(configured.params.update.configOptions).currentValue, 'claude-other');
    assert.equal(approval(configured.params.update.configOptions).currentValue, 'full');
    assert.equal((await client.response(6)).result.stopReason, 'end_turn');
  });
  await launch([], async client => {
    const opened = await client.request(2, 'session/new', { cwd: directory });
    assert.match(opened.error.message, /没有可用的好友 Claude/);
  });
  let boundSession;
  const projectInstructions = { mode: 'append', content: [{ type: 'text', text: 'Use the project coding conventions.' }] };
  const thread = 'controller-thread', bound = { target: targets[1].id, thread };
  await launch(targets, async client => {
    const opened = (await client.request(2, 'session/new', { cwd: directory, systemPrompt: projectInstructions })).result;
    assert.ok(opened.configOptions[0].options.some(option => option.value === 'claude-only-on-second'));
    boundSession = opened.sessionId;
    const frames = await lines();
    assert.equal(frames.filter(frame => frame.target).at(-1).target, targets[1].id);
    const prompt = frames.filter(frame => frame.acp?.method === 'session/new').at(-1).acp.params.systemPrompt;
    assert.equal(prompt.mode, 'append');
    assert.deepEqual(prompt.content[0], projectInstructions.content[0]);
    assert.match(prompt.content.at(-1).text, /主控.*MCP.*工作区/);
  }, bound);
  await launch(targets, async client => {
    const loaded = (await client.request(2, 'session/load', { cwd: directory, sessionId: boundSession })).result;
    assert.equal(loaded.sessionId, boundSession);
    const prompt = (await lines()).filter(frame => frame.acp?.method === 'session/load').at(-1).acp.params.systemPrompt;
    assert.equal(prompt?.mode, 'append');
    assert.match(prompt.content[0].text, /出借端.*启动/);
  }, bound);
  await launch(targets, async client => {
    const loaded = await client.request(2, 'session/load', { cwd: directory, sessionId: boundSession });
    assert.match(loaded.error.message, /所选出借方不匹配/);
  }, { target: targets[0].id });
  await launch([targets[0]], async client => {
    const loaded = await client.request(2, 'session/load', { cwd: directory, sessionId: boundSession });
    assert.match(loaded.error.message, /授权已撤销/);
  }, { target: targets[1].id });
});
