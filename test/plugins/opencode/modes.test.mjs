// Coda's four permission modes for OpenCode: their rules, how they join the inline config, their compact names, the saved
// approval that must not loosen `coda-manual` (the native plugin's evaluate hook, and the ACP "always allow" option).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODA_MODES, MANUAL, manualAllows, ruleEffect } from '../../../plugins/opencode/agent/modes.mjs';
import { modeEnvironment } from '../../../plugins/opencode/agent/mode-config.mjs';
import { opencodeDisplayNames } from '../../../plugins/opencode/agent/display.mjs';
import { ModeSessions } from '../../../plugins/opencode/agent/mode-sessions.mjs';
import { OpenCodeChildren } from '../../../plugins/opencode/agent/children.mjs';
import { providerEnvironment } from '../../../plugins/opencode/agent/providers.mjs';
import { shellEnvironment } from '../../../plugins/opencode/agent/shell-channel.mjs';
import plugin from '../../../plugins/opencode/runtime/server.mjs';

const ids = ['coda-safe', 'coda-manual', 'coda-auto', 'coda-full'];
const effect = (mode, action, ...resources) => ruleEffect(CODA_MODES[mode].permissions, action, resources.length ? resources : ['*']);

test('four primary agents with stable IDs, a description and no system prompt', () => {
  assert.deepEqual(Object.keys(CODA_MODES), ids);
  const agents = JSON.parse(modeEnvironment({}).OPENCODE_CONFIG_CONTENT).agents;
  assert.deepEqual(Object.keys(agents), ids);
  for (const id of ids) {
    assert.equal(agents[id].mode, 'primary');
    assert.match(agents[id].description, /[一-鿿]/);
    assert.equal('system' in agents[id], false);
    assert.deepEqual(agents[id].permissions, CODA_MODES[id].permissions);
  }
  assert.deepEqual(ids.map(id => CODA_MODES[id].shortName), ['只读', '人工审批', '自动', '完全放开']);
});

test('coda-safe reads and searches, keeps environment files out, and denies everything else', () => {
  for (const action of ['read', 'glob', 'grep', 'question']) assert.equal(effect('coda-safe', action, '/work/src/a.ts'), 'allow', action);
  for (const resource of ['/work/.env', '/work/.env.local', '/work/app.env', '/work/.ENV']) assert.equal(effect('coda-safe', 'read', resource), 'deny', resource);
  assert.equal(effect('coda-safe', 'read', '/work/.env.example'), 'allow');
  assert.equal(effect('coda-safe', 'read', '/work/a.ts', '/work/.env'), 'deny', 'several resources: deny wins');
  for (const action of ['edit', 'shell', 'external_directory', 'webfetch', 'websearch', 'subagent', 'skill', 'execute', 'generate_image', 'mcp.use', 'github_create_issue'])
    assert.equal(effect('coda-safe', action, 'x'), 'deny', action);
});

test('coda-manual reads and searches on its own and asks about everything else, environment files included', () => {
  for (const action of ['read', 'glob', 'grep', 'question']) assert.equal(effect('coda-manual', action, '/work/src/a.ts'), 'allow', action);
  for (const resource of ['/work/.env', '/work/.env.production']) assert.equal(effect('coda-manual', 'read', resource), 'ask', resource);
  assert.equal(effect('coda-manual', 'read', '/work/.env.example'), 'allow');
  assert.equal(effect('coda-manual', 'read', '/work/a.ts', '/work/.env'), 'ask');
  for (const action of ['edit', 'shell', 'external_directory', 'webfetch', 'websearch', 'subagent', 'skill', 'execute', 'generate_image', 'some_mcp_tool'])
    assert.equal(effect('coda-manual', action, 'x'), 'ask', action);
});

test('coda-auto lets the workspace\'s ordinary work through; outside it, subagents and unknown tools ask', () => {
  for (const action of ['read', 'glob', 'grep', 'edit', 'shell', 'webfetch', 'websearch', 'question', 'skill', 'execute', 'generate_image'])
    assert.equal(effect('coda-auto', action, 'x'), 'allow', action);
  assert.equal(effect('coda-auto', 'read', '/work/.env'), 'ask');
  assert.equal(effect('coda-auto', 'read', '/work/.env.local'), 'ask');
  assert.equal(effect('coda-auto', 'read', '/work/.env.example'), 'allow');
  // Explore runs any shell command and reads outside the workspace on its own rules, so no subagent is let through.
  for (const resource of ['explore', 'general', 'custom']) assert.equal(effect('coda-auto', 'subagent', resource), 'ask', resource);
  for (const action of ['external_directory', 'github_create_issue', 'mcp.use']) assert.equal(effect('coda-auto', action, 'x'), 'ask', action);
});

test('coda-full allows everything, leaving denial to OpenCode\'s own policies', () => {
  assert.deepEqual(CODA_MODES['coda-full'].permissions, [{ action: '*', resource: '*', effect: 'allow' }]);
  for (const action of ['read', 'edit', 'shell', 'external_directory', 'subagent', 'anything']) assert.equal(effect('coda-full', action, 'x'), 'allow', action);
});

test('the modes join a user\'s inline config, replacing only their own IDs, with its templates and JSONC kept', () => {
  const source = `{ // mine
    "model": "fixture/native", "plugins": ["user-plugin",], "provider": {"k": {"options": {"apiKey": "{env:USER_KEY}"}}},
    "agents": { "build": {"description": "mine"}, "reviewer": {"mode": "subagent", "description": "{file:/user/review.txt}"},
      "coda-manual": {"mode": "primary", "permissions": [{"action": "*", "resource": "*", "effect": "allow"}]} },
    "literal": "\\u007benv:KEEP}", }`;
  const env = { OPENCODE_CONFIG_CONTENT: source, KEEP: 'kept' };
  const result = modeEnvironment(env), text = result.OPENCODE_CONFIG_CONTENT;
  assert.equal(env.OPENCODE_CONFIG_CONTENT, source, 'input is not mutated');
  assert.equal(result.KEEP, 'kept');
  assert.ok(text.includes('"apiKey":"{env:USER_KEY}"') && text.includes('"description":"{file:/user/review.txt}"') && text.includes('\\u007benv:KEEP}'));
  const config = JSON.parse(text.replace('{env:USER_KEY}', 'key').replace('{file:/user/review.txt}', 'review'));
  assert.deepEqual(config.plugins, ['user-plugin']);
  assert.equal(config.model, 'fixture/native');
  assert.deepEqual(config.agents.build, { description: 'mine' });
  assert.deepEqual(config.agents.reviewer, { mode: 'subagent', description: 'review' });
  assert.deepEqual(Object.keys(config.agents).filter(id => id.startsWith('coda-')), ids);
  assert.deepEqual(config.agents['coda-manual'].permissions, CODA_MODES[MANUAL].permissions, 'the user\'s same-named agent cannot weaken it');
});

test('a config given by env, and agents given by env, keep one pass of expansion', () => {
  const whole = modeEnvironment({ OPENCODE_CONFIG_CONTENT: '{env:ALL}', ALL: '{"autoupdate":false,"agents":{"mine":{"mode":"primary"}}}' });
  assert.equal(whole.ALL, '{"autoupdate":false,"agents":{"mine":{"mode":"primary"}}}');
  const wrapper = /^\{env:([^}]+)\}$/.exec(whole.OPENCODE_CONFIG_CONTENT)[1], config = JSON.parse(whole[wrapper]);
  assert.equal(config.autoupdate, false);
  assert.deepEqual(Object.keys(config.agents), ['mine', ...ids]);
  const agentsByEnv = modeEnvironment({ OPENCODE_CONFIG_CONTENT: '{"agents":{env:USER_AGENTS}}', USER_AGENTS: '{"mine":{"mode":"primary"},"coda-full":{"mode":"subagent"}}' });
  assert.equal(agentsByEnv.USER_AGENTS, '{"mine":{"mode":"primary"},"coda-full":{"mode":"subagent"}}');
  const variable = /"agents":\{env:([^}]+)\}/.exec(agentsByEnv.OPENCODE_CONFIG_CONTENT)[1], agents = JSON.parse(agentsByEnv[variable]);
  assert.deepEqual(Object.keys(agents), ['mine', ...ids]);
  assert.equal(agents['coda-full'].mode, 'primary');
  assert.throws(() => modeEnvironment({ OPENCODE_CONFIG_CONTENT: '{broken' }), SyntaxError);
});

test('agents given whole by a file are read as OpenCode reads a file reference, and the modes join them', t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-oc-agents-file-')), file = join(root, 'agents.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const others = '"model":"fixture/native","agent":"\\u007bfile:literal}"';
  for (const [content, source] of [['{}', `{file:${file}}`], [' {/* no agents of my own */}\n', '{file:agents.json}'], ['{}', '{file:~/agents.json}'],
    ['{}', '{file:{env:AGENTS_FILE}}'], ['{}', '{env:USER_AGENTS}'], ['{}', '{file:{env:AGENTS_DIR}/{env:AGENTS_NAME}}']]) {
    writeFileSync(file, content);
    const env = { HOME: root, OPENCODE_CONFIG_CONTENT: `{${others},"agents":${source},"plugins":["user-plugin"]}`, USER_AGENTS: ` {file:${file}} `,
      AGENTS_FILE: file, AGENTS_DIR: root, AGENTS_NAME: 'agents.json' };
    const result = modeEnvironment(env, root), config = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(Object.keys(config.agents), ids, source);
    assert.deepEqual(config.agents['coda-safe'].permissions, CODA_MODES['coda-safe'].permissions);
    assert.equal(config.model, 'fixture/native');
    assert.deepEqual(config.plugins, ['user-plugin']);
    assert.match(result.OPENCODE_CONFIG_CONTENT, /\\u007bfile:literal/, 'the user\'s other values keep their escapes');
    assert.equal(result.USER_AGENTS, env.USER_AGENTS);
    assert.doesNotMatch(result.OPENCODE_CONFIG_CONTENT, /\{file:/);
  }
  // The same file inside a config that is itself given by env.
  writeFileSync(file, '{}');
  const whole = modeEnvironment({ ALL: `{"agents":{file:${file}}}`, OPENCODE_CONFIG_CONTENT: '{env:ALL}' }, root);
  assert.deepEqual(Object.keys(JSON.parse(whole[/^\{env:([^}]+)\}$/.exec(whole.OPENCODE_CONFIG_CONTENT)[1]]).agents), ids);
  // It goes on to the native plugin as any other config does.
  const piped = JSON.parse(shellEnvironment(modeEnvironment({ OPENCODE_CONFIG_CONTENT: `{"agents":{file:${file}}}` }, root), '/tmp/events.sock', root).OPENCODE_CONFIG_CONTENT);
  assert.deepEqual([Object.keys(piped.agents), piped.plugins.length], [ids, 2]);
});

test('an agents file that OpenCode could not read as an object is refused, not passed on', t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-oc-agents-bad-')), file = join(root, 'agents.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Native files are escaped string contents, not JSON includes: quotes in one are no JSON, and templates in one get no second pass.
  for (const content of ['{"mine":{"mode":"primary"}}', '[]', '{env:AGENTS}', 'broken'].map(each => [each]).concat([[null]])) {
    if (content[0] === null) rmSync(file, { force: true }); else writeFileSync(file, content[0]);
    assert.throws(() => modeEnvironment({ OPENCODE_CONFIG_CONTENT: `{"agents":{file:${file}}}` }, root), /agents 必须是对象/, String(content[0]));
  }
  writeFileSync(file, '{}');
  assert.throws(() => modeEnvironment({ OPENCODE_CONFIG_CONTENT: '{"agents":{file:{env:FIRST}}}', FIRST: '{env:AGENTS_FILE}', AGENTS_FILE: file }, root), SyntaxError);
  assert.throws(() => modeEnvironment({ OPENCODE_CONFIG_CONTENT: '{"agents":{env:USER_AGENTS}}', USER_AGENTS: `{file:{env:AGENTS_FILE}}`, AGENTS_FILE: file }, root), SyntaxError);
});

test('they come with the model services\' providers and the native plugin, none replacing another', async () => {
  const service = { ref: 'magpie/openai', title: 'Magpie', api: 'openai-completions', url: 'https://example.com/v1' };
  const env = { CODA_PLUGIN_SETTINGS: JSON.stringify({ 'opencode.modelProviders': [service.ref] }), CODA_MODEL_PROVIDERS: JSON.stringify({ [service.ref]: service }),
    OPENCODE_CONFIG_CONTENT: '{"plugins":["user-plugin"],"agents":{"mine":{"mode":"primary"}}}' };
  const result = shellEnvironment(modeEnvironment(await providerEnvironment(env, async () => Response.json({ data: [{ id: 'm' }] }), [{ ...service }])), '/tmp/events.sock');
  const config = JSON.parse(result.OPENCODE_CONFIG_CONTENT);
  assert.deepEqual(Object.keys(config.provider), ['coda-magpie.openai']);
  assert.equal(config.plugins[0], 'user-plugin');
  assert.equal(config.plugins.at(-1).options.socket, '/tmp/events.sock');
  assert.deepEqual(Object.keys(config.agents), ['mine', ...ids]);
});

test('the Coda modes get compact names on opening, answers and live updates; nothing else changes', () => {
  const modes = [...['build', 'plan'], ...ids, 'mine'].map(id => ({ value: id, name: id, description: `d-${id}`, _meta: { future: 1 } }));
  const configOptions = [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'build', options: modes },
    { id: 'model', category: 'model', type: 'select', currentValue: 'a/b', options: [{ value: 'coda-safe', name: 'not a mode' }] }];
  const shortNames = options => options.map(option => option._meta.coda?.shortName);
  for (const message of [{ jsonrpc: '2.0', id: 2, result: { sessionId: 's', configOptions } },
    { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'config_option_update', configOptions } } }]) {
    const original = structuredClone(message), shown = opencodeDisplayNames(message), options = (shown.result ?? shown.params.update).configOptions;
    assert.deepEqual(shortNames(options[0].options), [undefined, undefined, '只读', '人工审批', '自动', '完全放开', undefined]);
    assert.deepEqual(options[0].options.map(o => o.value), modes.map(o => o.value));
    assert.deepEqual(options[0].options[0], modes[0]);
    assert.deepEqual(options[0].options[3], { ...modes[3], _meta: { future: 1, coda: { shortName: '人工审批' } } });
    assert.deepEqual(options[1], configOptions[1], 'only a mode option is renamed');
    assert.deepEqual(message, original, 'input is not mutated');
  }
  const legacy = opencodeDisplayNames({ id: 1, result: { modes: { currentModeId: 'build', availableModes: ids.map(id => ({ id, name: id })) } } });
  assert.deepEqual(legacy.result.modes.availableModes.map(m => m._meta.coda.shortName), ['只读', '人工审批', '自动', '完全放开']);
  const announced = opencodeDisplayNames({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'x', modes: { availableModes: [{ id: 'coda-auto', name: 'a' }] } } } });
  assert.equal(announced.params.update.modes.availableModes[0]._meta.coda.shortName, '自动');
  for (const message of [{ id: 3, result: { stopReason: 'end_turn' } }, { method: 'session/update', params: { update: { sessionUpdate: 'current_mode_update', currentModeId: 'coda-safe' } } },
    { method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk' } } }]) assert.deepEqual(opencodeDisplayNames(message), message);
});

const options = [{ optionId: 'once', name: '允许一次', kind: 'allow_once' }, { optionId: 'always', name: '始终允许', kind: 'allow_always' }, { optionId: 'no', name: '拒绝', kind: 'reject_once' }];
const ask = (sessionId, choices = options) => ({ jsonrpc: '2.0', id: 'p', method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 't' }, options: choices } });
const modeOption = currentValue => ({ id: 'mode', category: 'mode', type: 'select', currentValue, options: [] });
const answer = (modes, request, result, error) => { modes.fromCoda(request); return modes.fromAgent({ jsonrpc: '2.0', id: request.id, ...(error ? { error } : { result }) }); };

test('a coda-manual session is not offered "always allow", wherever the mode came from', () => {
  const modes = new ModeSessions();
  assert.deepEqual(modes.fromAgent(ask('s0')).params.options, options, 'a session not known to be in it');
  answer(modes, { id: 1, method: 'session/new', params: {} }, { sessionId: 's1', configOptions: [modeOption(MANUAL)] });
  answer(modes, { id: 2, method: 'session/load', params: { sessionId: 's2' } }, { configOptions: [modeOption(MANUAL)] });
  answer(modes, { id: 3, method: 'session/new', params: {} }, { sessionId: 's3', modes: { currentModeId: MANUAL, availableModes: [] } });
  answer(modes, { id: 4, method: 'session/new', params: {} }, { sessionId: 's4', configOptions: [modeOption('coda-auto')] });
  for (const id of ['s1', 's2', 's3']) assert.deepEqual(modes.fromAgent(ask(id)).params.options.map(o => o.optionId), ['once', 'no'], id);
  assert.deepEqual(modes.fromAgent(ask('s4')).params.options, options);
  // Coda's own changes count once OpenCode accepted them, and so do OpenCode's updates.
  answer(modes, { id: 5, method: 'session/set_mode', params: { sessionId: 's4', modeId: MANUAL } }, {});
  assert.equal(modes.fromAgent(ask('s4')).params.options.length, 2);
  answer(modes, { id: 6, method: 'session/set_mode', params: { sessionId: 's1', modeId: 'coda-full' } }, undefined, { code: -32602, message: 'no' });
  assert.equal(modes.fromAgent(ask('s1')).params.options.length, 2, 'a refused change changes nothing');
  answer(modes, { id: 7, method: 'session/set_config_option', params: { sessionId: 's1', configId: 'mode', value: 'build' } }, { configOptions: [modeOption('build')] });
  assert.deepEqual(modes.fromAgent(ask('s1')).params.options, options);
  modes.fromAgent({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'current_mode_update', currentModeId: MANUAL } } });
  assert.equal(modes.fromAgent(ask('s1')).params.options.length, 2);
  modes.fromAgent({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'config_option_update', configOptions: [modeOption('coda-safe')] } } });
  assert.deepEqual(modes.fromAgent(ask('s1')).params.options, options);
});

test('the choices stay whole when taking "always allow" out would leave no one-time allow or no refusal', () => {
  const modes = new ModeSessions();
  answer(modes, { id: 1, method: 'session/new', params: {} }, { sessionId: 's', configOptions: [modeOption(MANUAL)] });
  for (const choices of [options.filter(o => o.kind !== 'allow_once'), options.filter(o => o.kind !== 'reject_once'), options.filter(o => o.kind === 'allow_always')])
    assert.deepEqual(modes.fromAgent(ask('s', choices)).params.options, choices);
  const rejecting = [options[0], options[1], { optionId: 'x', name: '拒绝并说明', kind: 'reject_always' }];
  assert.deepEqual(modes.fromAgent(ask('s', rejecting)).params.options.map(o => o.optionId), ['once', 'x']);
  const message = ask('s');
  modes.fromAgent(message);
  assert.deepEqual(message.params.options, options, 'input is not mutated');
  for (const other of [{ id: 9, result: { stopReason: 'end_turn' } }, { method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk' } } }])
    assert.deepEqual(modes.fromAgent(other), other);
});

// The native plugin, as OpenCode runs it: `setup(ctx)` with the event socket it was given and the hooks it registers.
async function nativePlugin(t, { sessions = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'coda-oc-modes-')), socket = join(dir, 's.sock'), connections = new Set(), server = createServer(connection => { connections.add(connection); connection.on('error', () => {}); });
  await new Promise(resolve => server.listen(socket, resolve));
  const hooks = {}, lookups = [];
  const ctx = { options: { socket }, location: { directory: dir },
    event: { subscribe: ({ signal }) => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(resolve => signal.addEventListener('abort', () => resolve({ done: true }))) }) }) },
    tool: { hook: async () => ({ dispose: async () => {} }) },
    session: { hook: async () => ({ dispose: async () => {} }), get: async ({ sessionID }) => { lookups.push(sessionID); if (sessions[sessionID] instanceof Error) throw sessions[sessionID]; return sessions[sessionID]; } },
    permission: { hook: async (name, handler) => { hooks[`permission.${name}`] = handler; return { dispose: async () => { hooks.disposed = true; } }; } } };
  const dispose = await plugin.setup(ctx);
  t.after(async () => { await dispose(); for (const connection of connections) connection.destroy(); server.close(); rmSync(dir, { recursive: true, force: true }); });
  return { hooks, lookups, dispose, evaluate: async event => { await hooks['permission.evaluate'](event); return event; } };
}

test('a saved approval turns a coda-manual ask back into an ask, but never a deny, and nothing in another mode', async t => {
  const { evaluate, lookups } = await nativePlugin(t);
  const event = (agent, action, effect, ...resources) => ({ sessionID: 'ses', agent, action, resources: resources.length ? resources : ['*'], effect });
  for (const [action, resource] of [['shell', 'echo hi'], ['edit', '/work/a.ts'], ['external_directory', '/etc/*'], ['webfetch', 'https://example.com'], ['subagent', 'explore'], ['mcp_tool', '*'], ['read', '/work/.env'], ['read', '/work/.env.local'],
    ['read', '/work/.ENV'], ['read', '/work/.Env.Local'], ['read', '/work/.env.EXAMPLE'], ['read', '/work/.Env.Example'], ['read', '/work/.ENV.EXAMPLE'], ['read', '/work/.ENV.example']])
    assert.equal((await evaluate(event(MANUAL, action, 'allow', resource))).effect, 'ask', `${action} ${resource}`);
  assert.equal((await evaluate(event(MANUAL, 'read', 'allow', '/work/a.ts', '/work/.env'))).effect, 'ask');
  for (const [action, resource] of [['read', '/work/src/a.ts'], ['read', '/work/.env.example'], ['glob', '*.ts'], ['grep', 'TODO'], ['question', '*']])
    assert.equal((await evaluate(event(MANUAL, action, 'allow', resource))).effect, 'allow', `${action} ${resource} is allowed by the mode itself`);
  const denied = await evaluate({ ...event(MANUAL, 'shell', 'deny', 'rm -rf /'), message: 'Blocked by configuration policy' });
  assert.deepEqual([denied.effect, denied.message], ['deny', 'Blocked by configuration policy']);
  assert.equal((await evaluate(event(MANUAL, 'shell', 'ask', 'ls'))).effect, 'ask');
  for (const agent of ['build', 'plan', 'coda-safe', 'coda-auto', 'coda-full', 'mine', 'explore'])
    assert.equal((await evaluate(event(agent, 'shell', 'allow', 'echo hi'))).effect, 'allow', agent);
  assert.deepEqual(lookups, [], 'an event that names its agent needs no lookup');
});

test('an event without its agent is looked up by session; where that cannot be done it is left as it was', async t => {
  const { evaluate, lookups } = await nativePlugin(t, { sessions: { manual: { agent: MANUAL }, other: { agent: 'build' }, gone: new Error('no session') } });
  const event = sessionID => ({ sessionID, action: 'shell', resources: ['echo hi'], effect: 'allow' });
  assert.equal((await evaluate(event('manual'))).effect, 'ask');
  assert.equal((await evaluate(event('other'))).effect, 'allow');
  assert.equal((await evaluate(event('gone'))).effect, 'allow');
  assert.equal((await evaluate({ ...event('manual'), effect: 'deny' })).effect, 'deny');
  assert.deepEqual(lookups, ['manual', 'other', 'gone']);
});

test('the evaluate hook goes away with the plugin', async t => {
  const native = await nativePlugin(t);
  assert.equal(typeof native.hooks['permission.evaluate'], 'function');
  await native.dispose();
  assert.equal(native.hooks.disposed, true);
});

test('environment files ask however 2.1.4 (case-sensitive) or 2.4.3 (case-insensitive) matches them; only `*.env.example` itself is plain', () => {
  for (const resource of ['/work/.env', '/work/.ENV', '/work/.Env.local', '/work/.ENV.local', '/work/.env.EXAMPLE', '/work/.env.Example', '/work/.Env.Example', '/work/.ENV.EXAMPLE', '/work/.ENV.example', '/work/.env.example.bak'])
    assert.equal(manualAllows('read', [resource]), false, resource);
  for (const resource of ['/work/.env.example', '/work/a.ts', '/work/environment.md']) assert.equal(manualAllows('read', [resource]), true, resource);
  assert.equal(manualAllows('read', ['/work/a.ts', '/work/.env.EXAMPLE']), false);
  const rules = CODA_MODES[MANUAL].permissions;
  assert.equal(ruleEffect(rules, 'read', ['/work/.env.EXAMPLE'], true), 'allow', '2.4.3 reads it as the example');
  assert.equal(ruleEffect(rules, 'read', ['/work/.env.EXAMPLE'], false), 'ask', '2.1.4 reads it as `*.env.*`');
  assert.equal(ruleEffect(rules, 'read', ['/work/.ENV'], true), 'ask');
  assert.equal(ruleEffect(rules, 'read', ['/work/.ENV'], false), 'allow', '2.1.4 does not match `*.env` to it');
});

test('one list says what coda-manual allows: the hook and the rules cannot differ', () => {
  for (const [action, resource] of [['read', 'a.ts'], ['read', '.env'], ['read', '.env.example'], ['edit', 'a.ts'], ['grep', '*']])
    assert.equal(manualAllows(action, [resource]), effect(MANUAL, action, resource) === 'allow');
});

test('a native child of a coda-manual session keeps "always allow" when children has given it its request; the parent loses it', () => {
  const source = readFileSync(new URL('../../../plugins/opencode/agent/entry.mjs', import.meta.url), 'utf8');
  assert.ok(source.indexOf('children.fromAgent(') < source.indexOf('sessions.fromAgent('), 'entry.mjs tracks modes after children has attributed the request');
  const children = new OpenCodeChildren(), modes = new ModeSessions();
  const relay = message => children.fromAgent(message).map(next => modes.fromAgent(next));
  const request = { jsonrpc: '2.0', id: 0, method: 'initialize', params: {} };
  children.fromCoda(request);
  relay({ jsonrpc: '2.0', id: 0, result: { agentCapabilities: { _meta: { 'opencode/child-session-updates': true } } } });
  const created = { jsonrpc: '2.0', id: 1, method: 'session/new', params: {} };
  children.fromCoda(created); modes.fromCoda(created);
  relay({ jsonrpc: '2.0', id: 1, result: { sessionId: 'root', modes: { currentModeId: MANUAL, availableModes: [] } } });
  const fromChild = { ...ask('root'), params: { ...ask('root').params, toolCall: { toolCallId: 't', _meta: { 'opencode/child-session': { id: 'child', parentID: 'root', title: 'general' } } } } };
  const kept = relay(fromChild).find(message => message.method === 'session/request_permission');
  assert.equal(kept.params.sessionId, 'child');
  assert.deepEqual(kept.params.options, options, 'the child is not in coda-manual itself');
  assert.deepEqual(relay(ask('root'))[0].params.options.map(o => o.optionId), ['once', 'no'], 'the parent session still loses it');
});
