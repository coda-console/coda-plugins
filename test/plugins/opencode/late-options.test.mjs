// A session's opening that OpenCode answers before its config is applied (late-options.mjs): kept back until the options are whole.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LateOptions } from '../../../plugins/opencode/agent/late-options.mjs';
import { CODA_MODES } from '../../../plugins/opencode/agent/modes.mjs';
import { providerId } from '../../../plugins/opencode/agent/providers.mjs';
import { AgentProcess } from '../../helpers/agent.mjs';
import { pluginDir } from '../plugin.mjs';

const SERVICE = 'coda-models.s-kit-chat', pick = (category, ...values) => ({ id: category, category, options: values.map(value => ({ value, name: value })) });
const bare = [pick('mode', 'build', 'plan'), pick('model', 'opencode/free')];
const modesOnly = [pick('mode', 'build', ...Object.keys(CODA_MODES)), pick('model', 'opencode/free')];
const whole = [pick('mode', 'build', ...Object.keys(CODA_MODES)), pick('model', 'opencode/free', `${SERVICE}/fake/a`)];
const answer = (id, configOptions, sessionId = 's') => ({ jsonrpc: '2.0', id, result: { sessionId, configOptions } });
const update = (configOptions, sessionId = 's') => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions } } });
const commands = (sessionId = 's') => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [] } } });
function relay(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const passed = [], late = new LateOptions({ pass: message => passed.push(message), providers: [SERVICE], ...options });
  return { passed, late, open: (id = 1, method = 'session/new', params = {}) => late.fromCoda({ jsonrpc: '2.0', id, method, params }) };
}

test('an opening answered without Coda\'s modes waits for the update that has them, and is given with its options, what was said since after it in order', t => {
  const { passed, late, open } = relay(t);
  open(); late.fromAgent(answer(1, bare)); late.fromAgent(commands()); late.fromAgent(commands('other'));
  assert.deepEqual(passed, [commands('other')]);
  late.fromAgent(update(whole)); late.fromAgent(commands());
  assert.deepEqual(passed.slice(1), [answer(1, whole), commands(), update(whole), commands()]);
});

test('an update with the modes and not yet the services does not end the wait where services were given, and does where none were', t => {
  const { passed, late, open } = relay(t);
  open(); late.fromAgent(answer(1, bare)); late.fromAgent(update(modesOnly));
  assert.deepEqual(passed, []);
  late.fromAgent(update(whole));
  assert.deepEqual(passed[0], answer(1, whole));
  const none = []; const own = new LateOptions({ pass: message => none.push(message) });
  own.fromCoda({ id: 1, method: 'session/new', params: {} }); own.fromAgent(answer(1, bare)); own.fromAgent(update(modesOnly));
  assert.deepEqual(none[0], answer(1, modesOnly));
});

test('it waits no longer than its time, and goes with the options said last', t => {
  const { passed, late, open } = relay(t, { wait: 500 });
  open(1); open(2, 'session/load', { sessionId: 'loaded' });
  late.fromAgent(answer(1, bare)); late.fromAgent(update(modesOnly)); late.fromAgent({ jsonrpc: '2.0', id: 2, result: { configOptions: bare } });
  t.mock.timers.tick(499); assert.deepEqual(passed, []);
  t.mock.timers.tick(1);
  assert.deepEqual(passed, [answer(1, modesOnly), update(modesOnly), { jsonrpc: '2.0', id: 2, result: { configOptions: bare } }]);
});

test('a whole answer, one whose services the user\'s own config turns off, one without a mode option, a failure and any other answer go at once', t => {
  const { passed, late, open } = relay(t), said = [answer(1, whole), answer(2, modesOnly), answer(3, [pick('model', 'opencode/free')]), { jsonrpc: '2.0', id: 4, error: { code: -32603, message: 'no' } }, answer(5, bare)];
  for (const id of [1, 2, 3, 4]) open(id);
  late.fromCoda({ jsonrpc: '2.0', id: 5, method: 'session/set_config_option', params: { sessionId: 's' } });
  for (const message of said) late.fromAgent(message);
  assert.deepEqual(passed, said);
});

// A CLI that is slow to apply its config, as OpenCode is on a busy machine: it opens the session without it and tells the rest after.
const SLOW_CLI = `#!/usr/bin/env node
const say = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT), pick = (category, values) => ({ id: category, name: category, category, type: 'select', currentValue: values[0], options: values.map(value => ({ value, name: value })) });
const options = late => [pick('mode', ['build', ...(late ? Object.keys(config.agents) : [])]), pick('model', ['opencode/free', ...(late ? Object.entries(config.provider).flatMap(([id, p]) => Object.keys(p.models).map(model => id + '/' + model)) : [])])];
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') say({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === 'session/new') { say({ id, result: { sessionId: 'native', configOptions: options(false) } });
    setTimeout(() => say({ method: 'session/update', params: { sessionId: 'native', update: { sessionUpdate: 'config_option_update', configOptions: options(true) } } }), 60); }
});
`;

test('a session opened on a CLI that applies its config late has Coda\'s modes and the service\'s models in its answer', async t => {
  const home = mkdtempSync(join(tmpdir(), 'coda-opencode-late-')), cli = join(home, 'opencode'), ref = 'models/s-kit-chat';
  writeFileSync(cli, SLOW_CLI.replace('/usr/bin/env node', process.execPath), { mode: 0o755 });
  const server = createServer((req, res) => res.end(JSON.stringify({ data: [{ id: 'fake/a' }] })));
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const env = { ...process.env, HOME: home, CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('opencode'), CODA_TOOLS: JSON.stringify({ opencode: cli }), CODA_PLUGIN_STATE: join(home, 'state'),
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'opencode.modelProviders': [ref] }), CODA_MODEL_PROVIDERS: JSON.stringify({ [ref]: { title: 'Kit', api: 'openai-completions', url: `http://127.0.0.1:${server.address().port}/v1` } }) };
  delete env.OPENCODE_CONFIG_CONTENT;
  const peer = new AgentProcess({ command: `exec '${process.execPath}' '${join(pluginDir('opencode'), 'agent/entry.mjs')}'`, cwd: home, env });
  t.after(async () => { await peer.terminate(1500); peer.kill(); server.close(); rmSync(home, { recursive: true, force: true }); });
  await peer.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, { timeout: 10_000 });
  const { configOptions } = (await peer.request('session/new', { cwd: home, mcpServers: [] }, { timeout: 10_000 })).result;
  const values = category => configOptions.find(option => option.category === category).options.flatMap(choice => choice.options ?? [choice]).map(choice => choice.value);
  assert.deepEqual(Object.keys(CODA_MODES).filter(mode => !values('mode').includes(mode)), []);
  assert.ok(values('model').includes(`${providerId(ref)}/fake/a`), JSON.stringify(values('model')));
});
