import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { connect } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { OpenCodeShells } from '../../../plugins/opencode/agent/shells.mjs';
import { sessionFlagsEnvironment, shellChannel, shellEnvironment } from '../../../plugins/opencode/agent/shell-channel.mjs';
import { providerEnvironment } from '../../../plugins/opencode/agent/providers.mjs';

function fixture() {
  const messages = [], replies = [], sent = [], stops = [], source = {}, roots = new Set(['root', 'child']);
  const b = new OpenCodeShells({ owns: id => roots.has(id), isChild: id => id === 'child',
    say: m => m.method ? messages.push(m.params) : replies.push(m),
    interrupt: (source, sessionId) => sent.push({ source, sessionId }),
    stop: (source, shellId) => new Promise(resolve => stops.push({ source, shellId, resolve })) });
  const event = (type, data, owner = source) => b.event({ type, data }, owner);
  const created = (session = 'root', id = 'sh_test') => event('shell.created', { info: {
    id, status: 'running', command: 'python experiment.py', file: '/tmp/native.out', metadata: { sessionID: session },
  } });
  const register = (session = 'root', id = 'sh_test', stoppable = false) => b.register({ shellId: id, sessionId: session,
    toolCallId: session === 'child' ? 'child:call' : 'call', stoppable }, source);
  const ended = (status = 'exited', exit = 0, id = 'sh_test') => event('shell.exited', { id, status, exit });
  const notify = (session = 'root', id = 'sh_test', inbox = 'message') => event('session.inbox.enqueued', {
    sessionID: session, inboxID: inbox, item: { type: 'synthetic', payload: { metadata: { source: 'shell', shellID: id } } },
  });
  const delivered = (session = 'root', inbox = 'message') => event('session.inbox.delivered', { sessionID: session, inboxID: inbox });
  const started = (session = 'root') => event('session.execution.started', { sessionID: session });
  const handled = (session = 'root') => event('session.execution.succeeded', { sessionID: session });
  const prompt = () => b.fromCoda({ id: 'p', method: 'session/prompt', params: { sessionId: 'root' } });
  const answer = () => b.fromAgent({ id: 'p', result: { stopReason: 'end_turn' } });
  // One `_coda/wait/stop`, whether it was taken, and its answer once it has one.
  const stop = (id, sessionId = 'root', waitId = 'shell:sh_test') =>
    b.stopFromCoda({ jsonrpc: '2.0', id, method: '_coda/wait/stop', params: { sessionId, waitId } });
  const reply = async id => { await new Promise(setImmediate); return replies.find(r => r.id === id); };
  const states = () => messages.map(m => m.state);
  return { b, source, messages, replies, sent, stops, event, created, register, ended, notify, delivered, started, handled,
    prompt, answer, stop, reply, states };
}

test('prompt completion is not shell completion; actual delivery owns handling through the native execution end', () => {
  const f = fixture(); f.created(); f.register();
  f.b.fromCoda({ id: 1, method: 'session/prompt', params: { sessionId: 'root' } });
  f.b.fromAgent({ id: 1, result: { stopReason: 'end_turn' } });
  assert.deepEqual(f.messages, [{ sessionId: 'root', waitId: 'shell:sh_test', kind: 'task', state: 'waiting',
    title: 'python experiment.py', detail: 'python experiment.py', outputFile: '/tmp/native.out', toolCallId: 'call', stoppable: false }]);
  f.ended(); f.notify(); f.handled();
  assert.equal(f.messages.length, 1, 'an unrelated execution end does not consume an undelivered result');
  f.delivered(); f.handled();
  assert.deepEqual(f.messages.map(m => m.state), ['waiting', 'handling', 'done']);
  f.ended(); f.delivered(); f.handled(); f.register();
  assert.equal(f.messages.length, 3, 'duplicate native facts do not reopen a terminal wait');
});

test('a fast command can exit and be handled before the background tool returns', () => {
  const f = fixture(); f.created(); f.ended(); f.notify(); f.delivered(); f.handled();
  assert.deepEqual(f.messages, []);
  f.register();
  assert.deepEqual(f.messages.map(m => m.state), ['waiting', 'done']);
});

test('a foreground shell never creates a background task', () => {
  const f = fixture(); f.created(); f.ended(); f.handled();
  assert.deepEqual(f.messages, []);
});

for (const [status, exit, expected] of [['exited', 7, 'failed'], ['exited', undefined, 'failed'], ['timeout', undefined, 'failed'], ['killed', undefined, 'cancelled']])
  test(`native ${status}/${exit} is ${expected}, including a cancelled result notification`, () => {
    const f = fixture(); f.created(); f.register();
    // Explicit undefined must not take the helper's success default.
    f.event('shell.exited', { id: 'sh_test', status, exit }); f.notify();
    f.event('session.inbox.cancelled', { sessionID: 'root', inboxID: 'message' });
    assert.equal(f.messages.at(-1).state, expected);
    assert.ok(f.messages.at(-1).detail);
  });

test('child shells belong to the child; unrelated sessions, sockets and notifications cannot settle them', () => {
  const f = fixture(); f.created('stranger'); assert.equal(f.register('stranger'), false);
  f.created('child'); assert.equal(f.register('root'), false); assert.equal(f.register('child'), true);
  f.event('shell.exited', { id: 'sh_test', status: 'exited', exit: 0 }, {});
  f.notify('root'); f.delivered('root'); f.handled('root');
  assert.equal(f.messages.length, 1);
  f.ended(); f.notify('child'); f.delivered('child'); f.handled('child');
  assert.ok(f.messages.every(m => m.sessionId === 'child'));
  assert.equal(f.messages[0].toolCallId, 'child:call');
  assert.equal(f.messages.at(-1).state, 'done');
});

test('results delivered inside a foreground prompt stay tied to that prompt, without an autonomous handling report', () => {
  const f = fixture(); f.b.fromCoda({ id: 'p', method: 'session/prompt', params: { sessionId: 'root' } });
  f.created(); f.register(); f.ended(); f.notify(); f.delivered(); f.handled();
  assert.deepEqual(f.messages.map(m => m.state), ['waiting', 'done']);
});

test('delivery racing the old ACP response becomes handling once the foreground prompt ends', () => {
  const f = fixture(); f.b.fromCoda({ id: 'p', method: 'session/prompt', params: { sessionId: 'root' } });
  f.created(); f.register(); f.ended(); f.notify(); f.delivered();
  f.b.fromAgent({ id: 'p', result: { stopReason: 'end_turn' } });
  assert.deepEqual(f.messages.map(m => m.state), ['waiting', 'handling']);
  f.handled(); assert.equal(f.messages.at(-1).state, 'done');
});

test('a result delivered into the user’s turn under way ends the task at once, before that turn ends', () => {
  const f = fixture(); f.prompt(); f.started(); f.created(); f.register();
  f.ended('exited', 7); f.notify(); assert.deepEqual(f.states(), ['waiting'], 'not delivered yet');
  f.delivered(); assert.deepEqual(f.states(), ['waiting', 'failed']);
  assert.equal(f.messages.at(-1).detail, '退出码 7');
  f.event('session.execution.failed', { sessionID: 'root', error: { message: 'later' } }); f.answer();
  assert.equal(f.messages.length, 2, 'how the turn itself ends is not the command’s result');
});

test('a result that wakes an idle session is handled until that execution ends', () => {
  const f = fixture(); f.prompt(); f.started(); f.created(); f.register(); f.handled(); f.answer();
  f.ended(); f.notify(); f.started(); f.delivered();
  assert.deepEqual(f.states(), ['waiting', 'handling']);
  f.handled(); assert.deepEqual(f.states(), ['waiting', 'handling', 'done']);
});

for (const [when, enqueue] of [['after the turn’s execution ended', f => { f.handled(); f.notify(); }],
  ['just before the turn’s execution ended', f => { f.notify(); f.handled(); }]])
  test(`a result enqueued ${when} is handled by the execution it woke, although the old ACP answer is late`, () => {
    const f = fixture(); f.prompt(); f.started(); f.created(); f.register(); f.ended();
    enqueue(f); f.started(); f.delivered();
    assert.deepEqual(f.states(), ['waiting'], 'not over while its own execution runs');
    f.answer(); assert.deepEqual(f.states(), ['waiting', 'handling']);
    f.handled(); assert.deepEqual(f.states(), ['waiting', 'handling', 'done']);
  });

test('a result that joins an execution no user prompt keeps is handled to its end, except in a child, which its own wait keeps', () => {
  const f = fixture(); f.created(); f.register(); f.started(); f.ended(); f.notify(); f.delivered();
  assert.deepEqual(f.states(), ['waiting', 'handling']);
  const c = fixture(); c.created('child'); c.register('child'); c.started('child'); c.ended(); c.notify('child'); c.delivered('child');
  assert.deepEqual(c.states(), ['waiting', 'done']);
});

for (const order of ['before', 'after'])
  test(`a cancelled turn that leaves the notification undelivered ends the task by its own result, shell.exited ${order} the interruption`, () => {
    const f = fixture(); f.prompt(); f.started(); f.created(); f.register();
    if (order === 'before') f.ended('exited', 7);
    f.notify(); f.event('session.execution.interrupted', { sessionID: 'root', reason: 'user' });
    if (order === 'after') { assert.deepEqual(f.states(), ['waiting']); f.ended('exited', 7); }
    assert.deepEqual(f.states(), ['waiting', 'failed']); assert.equal(f.messages.at(-1).detail, '退出码 7');
    f.answer(); f.prompt(); f.started(); f.delivered(); f.handled();
    assert.equal(f.messages.length, 2, 'the next user message, which does deliver it, does not reopen the task');
  });

test('a cancelled turn leaves a command that is still running, and one whose result comes later wakes the session', () => {
  const f = fixture(); f.prompt(); f.started(); f.created(); f.register();
  f.event('session.execution.interrupted', { sessionID: 'root', reason: 'user' }); f.answer();
  f.ended(); f.notify(); f.started(); f.delivered(); assert.deepEqual(f.states(), ['waiting', 'handling']);
  f.handled(); assert.equal(f.states().at(-1), 'done');
});

test('stop reaches the command’s own observer once, however often it is asked, and the native end reports it', async () => {
  const f = fixture(); f.created(); f.register('root', 'sh_test', true);
  assert.equal(f.messages[0].stoppable, true);
  assert.equal(f.stop(1), true); assert.equal(f.stop(2), true);
  assert.deepEqual(f.stops.map(({ source, shellId }) => [source === f.source, shellId]), [[true, 'sh_test']]);
  assert.equal(await f.reply(1), undefined, 'not said to be stopped before OpenCode confirms it');
  f.stops[0].resolve(true);
  assert.deepEqual((await f.reply(1)).result, {}); assert.deepEqual((await f.reply(2)).result, {});
  assert.deepEqual(f.states(), ['waiting']);
  f.ended('killed'); f.notify(); f.started(); f.delivered(); f.handled();
  assert.deepEqual(f.states(), ['waiting', 'handling', 'cancelled']);
  f.stop(3); assert.deepEqual((await f.reply(3)).result, {}); assert.equal(f.stops.length, 1);
});

test('a stop OpenCode does not confirm is an error, and can be asked again', async () => {
  const f = fixture(); f.created(); f.register('root', 'sh_test', true);
  f.stop(1); f.stops[0].resolve(false); assert.match((await f.reply(1)).error.message, /没有确认/);
  f.stop(2); f.stops[1].resolve(true); assert.deepEqual((await f.reply(2)).result, {});
  assert.deepEqual(f.states(), ['waiting']);
});

test('only the asking session’s registered, running and stoppable command is stopped; other waits are not taken', async () => {
  const f = fixture(); f.created();
  const refused = async (id, ...args) => { assert.equal(f.stop(id, ...args), true); assert.match((await f.reply(id)).error.message, /没有可以停止/); };
  await refused(1); // Not registered.
  f.register('root', 'sh_test', true);
  await refused(2, 'child'); await refused(3, 'stranger'); await refused(4, 'root', 'shell:sh_other');
  f.created('root', 'sh_fixed'); f.register('root', 'sh_fixed'); await refused(5, 'root', 'shell:sh_fixed');
  f.ended(); await refused(6); // Exited, its result not delivered yet.
  f.notify(); f.delivered(); f.handled(); await refused(7);
  assert.equal(f.stop(8, 'root', 'child'), false); assert.equal(await f.reply(8), undefined);
  assert.equal(f.b.stopFromCoda({ method: 'session/cancel', params: { sessionId: 'root' } }), false);
  assert.equal(f.stops.length, 0);
});

// The channel with a native plugin's end of it: `source` is that connection as the channel sees it, `asked` yields each stop.
async function socketFixture(t, stopTimeout) {
  const registered = Promise.withResolvers();
  const channel = await shellChannel({ event() {}, register: (_, connection) => { registered.resolve(connection); return true; },
    disconnected() {}, stopTimeout });
  t.after(() => channel.close());
  const plugin = connect(channel.socket), asked = new EventEmitter();
  const send = message => plugin.write(`${JSON.stringify(message)}\n`);
  createInterface({ input: plugin }).on('line', line => { const m = JSON.parse(line); if (m.type === 'stop-shell') asked.emit('stop', m); });
  send({ type: 'background', id: 0 });
  return { channel, asked, send, source: await registered.promise };
}

test('a stop over the socket is what the native plugin says of that command', async t => {
  const { channel, asked, send, source } = await socketFixture(t, 60_000);
  asked.on('stop', m => send({ type: 'stopped', id: m.id, stopped: m.shellId === 'sh_ok' }));
  assert.deepEqual(await Promise.all(['sh_ok', 'sh_refused'].map(id => channel.stop(source, id))), [true, false]);
});

test('a stop the native plugin leaves unanswered is false once its time is up', async t => {
  const { channel, asked, source } = await socketFixture(t, 1000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const received = once(asked, 'stop'), results = [];
  const stopped = channel.stop(source, 'sh_silent').then(result => results.push(result));
  assert.equal((await received)[0].shellId, 'sh_silent');
  t.mock.timers.tick(999); await new Promise(setImmediate); assert.deepEqual(results, []);
  t.mock.timers.tick(1); await stopped; assert.deepEqual(results, [false]);
});

test('cancelling autonomous handling interrupts only the owning native session and awaits the native end', () => {
  const f = fixture(); f.created(); f.register(); f.ended(); f.notify(); f.delivered();
  assert.equal(f.b.fromCoda({ method: 'session/cancel', params: { sessionId: 'stranger' } }), false);
  assert.equal(f.b.fromCoda({ method: 'session/cancel', params: { sessionId: 'root' } }), true);
  assert.deepEqual(f.sent[0], { source: f.source, sessionId: 'root' });
  assert.equal(f.messages.at(-1).state, 'handling');
  f.event('session.execution.interrupted', { sessionID: 'root' });
  assert.match(f.messages.at(-1).detail, /停止处理/);
  assert.equal(f.b.fromCoda({ method: 'session/cancel', params: { sessionId: 'root' } }), false);
});

test('a lost event stream ends only that connection’s waits, and preserves confirmed terminal outcomes', () => {
  const f = fixture(); f.created(); f.register(); f.b.disconnected({});
  assert.equal(f.messages.length, 1); f.b.disconnected(f.source);
  assert.equal(f.messages.at(-1).state, 'failed'); assert.match(f.messages.at(-1).detail, /未确认/);
  f.b.disconnected(f.source); assert.equal(f.messages.length, 2);
});

test('native result handling failure is visible even if the command itself succeeded', () => {
  const f = fixture(); f.created(); f.register(); f.ended(); f.notify(); f.delivered();
  f.event('session.execution.failed', { sessionID: 'root', error: { message: 'Model service unavailable' } });
  assert.equal(f.messages.at(-1).state, 'failed');
  assert.match(f.messages.at(-1).detail, /退出码 0.*Model service unavailable/);
});

test('missing native integration is explicit, but lookalike metadata from another tool is not a shell', () => {
  const f = fixture();
  const update = update => f.b.fromAgent({ method: 'session/update', params: { sessionId: 'root', update } });
  update({ sessionUpdate: 'tool_call', toolCallId: 'call', name: 'read' });
  const result = { sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed',
    rawOutput: { metadata: { status: 'running', shellID: 'sh_test' } } };
  update(result); assert.deepEqual(f.messages, []);
  update({ sessionUpdate: 'tool_call', toolCallId: 'call', name: 'shell' }); update(result);
  assert.deepEqual(f.messages.map(m => m.state), ['waiting', 'failed']);
  assert.match(f.messages.at(-1).detail, /未建立.*未确认/);
});

// Red if a version of OpenCode newer than the one checked (2.1.4) were told to a Coda that takes what is not adapted
// (`_coda/unrecognized`), as a session is opened and loaded again, and another opened.
test('a newer OpenCode than the one checked says nothing, however a session begins', () => {
  const said = [], b = new OpenCodeShells({ owns: () => true, isChild: () => false, say: m => said.push(m), interrupt: () => {}, stop: () => {} });
  b.fromCoda({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { clientCapabilities: { _meta: { coda: { unrecognized: {} } } } } });
  b.fromAgent({ jsonrpc: '2.0', id: 0, result: { protocolVersion: 1, agentInfo: { name: 'OpenCode', version: '2.2.7' } } });
  b.fromCoda({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/work', mcpServers: [] } });
  b.fromAgent({ jsonrpc: '2.0', id: 1, result: { sessionId: 'root' } });
  b.fromCoda({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 'root', cwd: '/work', mcpServers: [] } });
  b.fromAgent({ jsonrpc: '2.0', id: 2, result: {} });
  assert.deepEqual(said, []);
});

test('native plugin injection preserves JSONC, user plugins, and one-pass template expansion', () => {
  const env = { OPENCODE_CONFIG_CONTENT: '{//comment\n"plugins":["user-plugin",], "provider":{"k":"\\u007bfile:literal}"},}', KEEP: 'kept' };
  const generated = shellEnvironment(env, '/tmp/{env:literal}/events.sock');
  const parsed = JSON.parse(generated.OPENCODE_CONFIG_CONTENT);
  assert.equal(parsed.plugins[0], 'user-plugin');
  assert.match(parsed.plugins[1].package, /runtime-stop$/); // Apart from the observer, so that it can fail on its own.
  assert.equal(parsed.plugins[2].options.socket, '/tmp/{env:literal}/events.sock');
  assert.match(generated.OPENCODE_CONFIG_CONTENT, /\\u007bfile:literal/);
  assert.equal(generated.KEEP, 'kept'); assert.ok(env.OPENCODE_CONFIG_CONTENT.startsWith('{//'));
  const byEnv = shellEnvironment({ OPENCODE_CONFIG_CONTENT: '{"plugins":{env:USER_PLUGINS}}', USER_PLUGINS: '["native"]' }, '/tmp/events.sock');
  assert.equal(byEnv.USER_PLUGINS, '["native"]');
  const variable = /\{env:([^}]+)\}/.exec(byEnv.OPENCODE_CONFIG_CONTENT)[1];
  assert.equal(JSON.parse(byEnv[variable])[0], 'native');
  assert.throws(() => shellEnvironment({ OPENCODE_CONFIG_CONTENT: '{"plugins":false}' }, '/tmp/x'), /必须是数组/);
});

test('native plugin injection expands file-backed arrays with OpenCode file substitution semantics', t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-oc-plugins-file-')), file = join(root, 'plugins.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(file, ' [/* empty plugin list */] \n');
  for (const source of [`{file:${file}}`, '{file:plugins.json}', '{file:~/plugins.json}', '{env:USER_PLUGINS}',
    '{file:{env:PLUGINS_FILE}}', '{file:{env:PLUGINS_DIR}/{env:PLUGINS_NAME}}']) {
    const env = { HOME: root, OPENCODE_CONFIG_CONTENT: `{"plugins":${source},"other":"\\u007bfile:literal}"}`,
      USER_PLUGINS: ` {file:${file}} `, PLUGINS_FILE: file, PLUGINS_DIR: root, PLUGINS_NAME: 'plugins.json' };
    const generated = shellEnvironment(env, '/tmp/{file:literal}/events.sock', root);
    const parsed = JSON.parse(generated.OPENCODE_CONFIG_CONTENT);
    assert.equal(parsed.plugins.length, 2, source);
    assert.equal(parsed.plugins[1].options.socket, '/tmp/{file:literal}/events.sock');
    assert.equal(parsed.other, '{file:literal}');
    assert.match(generated.OPENCODE_CONFIG_CONTENT, /\\u007bfile:literal/);
    assert.equal(generated.USER_PLUGINS, env.USER_PLUGINS);
  }
  const env = { OPENCODE_CONFIG_CONTENT: `{"plugins":{file:${file}}}` };
  // Native files are escaped string contents, not JSON includes; templates introduced by a file get no second pass.
  for (const content of ['["user-plugin"]', '[{file:plugins.json}]', '[{env:PLUGINS}]']) {
    writeFileSync(file, content);
    assert.throws(() => shellEnvironment(env, '/tmp/events.sock'), /必须是数组/);
  }
});

test('env in a plugin file path expands once before file substitution without decoding literal escapes', t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-oc-plugins-path-')), file = join(root, 'plugins"\\name.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(file, '[]');
  const env = { OPENCODE_CONFIG_CONTENT: '{"plugins":{file:{env:PLUGINS_FILE}},"other":"\\u007benv:PLUGINS_FILE}"}',
    PLUGINS_FILE: file };
  const generated = shellEnvironment(env, '/tmp/events.sock');
  assert.equal(JSON.parse(generated.OPENCODE_CONFIG_CONTENT).plugins.length, 2);
  assert.match(generated.OPENCODE_CONFIG_CONTENT, /\\u007benv:PLUGINS_FILE/);
  assert.equal(generated.PLUGINS_FILE, file);
  assert.equal(env.OPENCODE_CONFIG_CONTENT, '{"plugins":{file:{env:PLUGINS_FILE}},"other":"\\u007benv:PLUGINS_FILE}"}');
  for (const source of ['{file:{env:FIRST}}', '{env:USER_PLUGINS}']) {
    assert.throws(() => shellEnvironment({ ...env, OPENCODE_CONFIG_CONTENT: `{"plugins":${source}}`,
      FIRST: '{env:PLUGINS_FILE}', USER_PLUGINS: '{file:{env:PLUGINS_FILE}}' }, '/tmp/events.sock'), SyntaxError);
  }
});

test('root env config expands once across model services and observer injection, with files still expanded after env', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-oc-root-config-')), file = join(root, 'plugins.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(file, '[]');
  const services = ['one', 'two'].map(name => ({ ref: `fixture/${name}`, title: name,
    api: 'openai-completions', url: 'https://fixture.invalid/v1' }));
  for (const plugins of ['["user-plugin"]', `{file:${file}}`]) {
    const source = `{"autoupdate":false,"plugins":${plugins},"provider":{"native":{"options":` + String.raw`{
      "apiKey":"{env:SECRET}","headers":{"x-file":"{file:/native/key}","x-literal":"\u007bfile:/native/literal}"}
    }}}}`;
    const original = { OPENCODE_CONFIG_CONTENT: '// supplied config\n {env:ALL_CONFIG} /* end */', ALL_CONFIG: source, SECRET: 'must-not-expand' };
    for (const chosen of [[], services]) {
      const provided = await providerEnvironment(original, async () => Response.json({ data: [{ id: 'model/{env:SECRET}' }] }), chosen);
      const generated = shellEnvironment(provided, '/tmp/{env:SECRET}/events.sock');
      const expanded = generated.OPENCODE_CONFIG_CONTENT.replace(/\{env:([^}]+)\}/g, (_, name) => generated[name] || '')
        .replaceAll('{file:/native/key}', 'file-value');
      const config = JSON.parse(expanded);
      assert.equal(config.autoupdate, false);
      assert.deepEqual(config.provider.native.options, { apiKey: '{env:SECRET}', headers: { 'x-file': 'file-value', 'x-literal': '{file:/native/literal}' } });
      assert.equal(config.plugins.at(-1).options.socket, '/tmp/{env:SECRET}/events.sock');
      assert.deepEqual(config.plugins.slice(0, -2), plugins.startsWith('[') ? ['user-plugin'] : []);
      for (const { ref } of chosen) assert.ok(config.provider[`coda-${ref.replace('/', '.')}`].models['model/{env:SECRET}']);
      assert.equal(generated.ALL_CONFIG, source);
      assert.equal(original.OPENCODE_CONFIG_CONTENT, '// supplied config\n {env:ALL_CONFIG} /* end */');
    }
  }
  for (const value of [undefined, '', '[]', 'null', '{env:SECOND}', '{"plugins":{env:SECOND}}']) {
    assert.throws(() => shellEnvironment({ OPENCODE_CONFIG_CONTENT: '{env:ALL_CONFIG}', ALL_CONFIG: value, SECOND: '{}' }, '/tmp/events.sock'), SyntaxError);
  }
});

// OpenCode takes `experimental` whole from the last config that has one: an inline one of ours would drop the user's others.
test('compaction_jobs is turned on through OPENCODE_FLAGS alone, unless it was chosen inline or there', t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-oc-experimental-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'experimental.json'), '{}');
  const flags = env => {
    const made = sessionFlagsEnvironment(env, root);
    assert.equal(made.OPENCODE_CONFIG_CONTENT, env.OPENCODE_CONFIG_CONTENT);
    const values = made.OPENCODE_FLAGS.split(',');
    assert.deepEqual(values.filter(flag => /home_memory|sqlite_fts/.test(flag)), ['-home_memory', '-sqlite_fts']);
    return values.slice(0, -2).join(',') || undefined;
  };
  const inline = (experimental, env = {}) => flags({ ...env, OPENCODE_CONFIG_CONTENT: `{"experimental":${experimental}}` });
  assert.equal(flags({}), 'compaction_jobs');
  assert.equal(flags({ OPENCODE_FLAGS: 'todo, -sqlite_fts, home_memory, sqlite_fts' }), 'todo,compaction_jobs');
  assert.equal(inline('{"home_memory":true,"sqlite_fts":true}'), 'compaction_jobs');
  assert.equal(inline('{"todo":true}'), 'compaction_jobs');
  assert.equal(inline('{file:experimental.json}'), 'compaction_jobs');
  for (const chosen of ['true', 'false']) {
    assert.equal(inline(`{"compaction_jobs":${chosen}}`), undefined);
    assert.equal(inline('{env:MINE}', { MINE: `{"compaction_jobs":${chosen}}` }), undefined);
  }
  for (const set of ['compaction_jobs', 'todo,-compaction_jobs']) assert.equal(flags({ OPENCODE_FLAGS: set }), set);
});
