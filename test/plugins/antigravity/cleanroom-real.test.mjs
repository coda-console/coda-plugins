// The clean room experiment end to end on this Mac: the Core isolated entry, as Core starts it, has the actual agy started by an
// actual `layer agy-cleanroom` under HVF, on the offline fake model and a fake Core granting one tool (cleanroom-real-fixture.mjs).
// It needs a Mac with Apple Silicon, `CODA_TEST_AGY` (the agy) and `CODA_TEST_AGY_CLEANROOM_LAYER` (a layer built with
// `hvexperiment` and signed ad hoc with the Hypervisor entitlement, for this machine alone); without them it is skipped, so neither
// `npm test` nor CI needs HVF. The release gate (scripts/antigravity-cleanroom-gate.mjs) runs it before an agy is listed as verified.
// With the experiment off nothing changed: the existing tests (cleanroom.test.mjs, friend-runtime.test.mjs, packaged-real.test.mjs)
// stand for that.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { adapter, checkOffer, fakeCore, fakeModel, initialize, prompt, sessionNew, systemText, TOOL, UNOFFERED } from './cleanroom-real-fixture.mjs';

const agy = process.env.CODA_TEST_AGY, layer = process.env.CODA_TEST_AGY_CLEANROOM_LAYER;
const skip = process.platform !== 'darwin' || process.arch !== 'arm64' || !agy || !layer
  ? 'needs a Mac with Apple Silicon, CODA_TEST_AGY and CODA_TEST_AGY_CLEANROOM_LAYER' : false;

test('the offer check takes the listing agy writes, and fails on any tool not registered', () => {
  const block = listing => '<mcp_servers>\nThe following MCP servers and their available tools are listed below, following this format:\n'
    + '```\n# <serverName>\nEager:\n<toolName>\nLazy:\n<toolName>\n```\n' + listing + '</mcp_servers>\n';
  const body = (blocks, decls = ['call_mcp_tool', 'manage_task']) => ({ tools: [{ functionDeclarations: decls.map(name => ({ name })) }],
    systemInstruction: { parts: [{ text: '<System Prompt>\nx\n</System Prompt>\n' + blocks.join('') }] } });
  const good = block(`# coda\nLazy:\n${TOOL.name}\n`);
  assert.deepEqual(checkOffer([body([]), body([good])]), { declared: ['call_mcp_tool', 'manage_task'], listed: 1 });
  for (const [name, bad] of [
    ['a tool not granted, then a valid listing', body([block(`# coda\nLazy:\n${TOOL.name}\n${UNOFFERED.name}\n`), good])],
    ['a tool not granted', body([block(`# coda\nLazy:\n${TOOL.name}\nother_tool\n`)])],
    ['a second server', body([block(`# coda\nLazy:\n${TOOL.name}\n# other\nLazy:\nx\n`)])],
    ['an unclosed block, then a valid listing', body(['<mcp_servers>\n# coda\nLazy:\nother_tool\n', good])],
    ['no format example', body([`<mcp_servers>\n# coda\nLazy:\n${TOOL.name}\n</mcp_servers>\n`])],
    ['a native declaration', body([good], ['call_mcp_tool', 'run_command'])],
    ['no listing at all', body([])],
  ]) assert.throws(() => checkOffer([bad]), Error, name);
});

// A machine of the test's own: the fake model behind a relay socket, the fake Core, the isolated directory Core keeps for the
// participant and the plugin's state. `start()` starts an adapter on them with the experiment on.
async function room(t) {
  // Short: socket paths are at most 104 bytes on macOS.
  const root = await realpath(await mkdtemp('/tmp/agy-real-'));
  const directory = join(root, 'isolated'), state = join(root, 'state');
  await mkdir(directory, { mode: 0o700 });
  await mkdir(state);
  const model = await fakeModel(join(root, 'relay.sock')), core = await fakeCore();
  const adapters = [];
  t.after(async () => {
    for (const one of adapters) one.child.kill('SIGTERM');
    await Promise.all(adapters.map(one => one.exited));
    model.close();
    core.close();
    await rm(root, { recursive: true, force: true });
  });
  const start = () => {
    const one = adapter({ CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: core.url, CODA_PLUGIN_STATE: state, CODA_TOOLS: JSON.stringify({ agy }),
      CODA_PLUGIN_SETTINGS: JSON.stringify({ 'antigravity.cleanroom': true, 'antigravity.cleanroomLayer': layer,
        'antigravity.cleanroomModelRelay': join(root, 'relay.sock') }) });
    adapters.push(one);
    return one;
  };
  return { model, core, start, parent: join(directory, 'cleanroom') };
}

const ok = answer => {
  assert.equal(answer.error, undefined, JSON.stringify(answer.error));
  return answer.result;
};

// A session opened on a new adapter with `instructions`: initialize declares no resume, the opening is answered once agy has the
// tool. Its HOME, where agy writes the tool's schema as it listed it.
async function open(room, instructions) {
  const one = room.start();
  const { agentCapabilities } = ok(await one.request('initialize', initialize));
  assert.deepEqual([agentCapabilities.loadSession, agentCapabilities.load_session], [false, false]);
  for (const key of ['sessionCapabilities', 'session_capabilities'])
    assert.deepEqual([agentCapabilities[key]?.load, agentCapabilities[key]?.resume], [undefined, undefined], key);
  const { sessionId } = ok(await one.request('session/new', sessionNew(instructions)));
  const [home] = (await readdir(room.parent)).filter(name => !name.endsWith('.audit'));
  return { one, sessionId, home: join(room.parent, home) };
}

// One prompt asking the model to call `function` with `args`: the last state agy reported for the call and what the model was given
// back for it.
async function ask(room, { one, sessionId }, function_, args) {
  const notes = one.notes.length, bodies = room.model.bodies.length;
  const done = ok(await one.request('session/prompt', prompt(sessionId, `CALL ${function_} ${JSON.stringify(args)}`)));
  assert.equal(done.stopReason, 'end_turn');
  const states = one.notes.slice(notes).map(note => note.message.params?.update)
    .filter(update => ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate));
  const returned = room.model.bodies.slice(bodies).flatMap(body => body.contents.at(-1).parts ?? []).filter(part => part.functionResponse);
  assert.equal(returned.length, 1, JSON.stringify(returned));
  return { state: states.at(-1)?.status, response: returned[0].functionResponse.response };
}

const mcp = (name, text) => ({ ServerName: 'coda', ToolName: name, Arguments: { text } });

test('on, the model is offered only the granted tool and the registered meta tools; a tool never offered or revoked fails, never reaching its handler', { skip, timeout: 300_000 }, async t => {
  const machine = await room(t);
  const instructions = `CODA-INSTRUCTIONS-${randomBytes(6).toString('hex')}`;
  const session = await open(machine, instructions);
  // agy wrote the tool's schema as the endpoint listed it.
  const schema = JSON.parse(await readFile(join(session.home, '.gemini/antigravity-cli/mcp/coda', `${TOOL.name}.json`), 'utf8'));
  assert.deepEqual(schema, { name: TOOL.name, description: TOOL.description, parameters: TOOL.inputSchema });

  const nonce = randomBytes(8).toString('hex');
  const granted = await ask(machine, session, 'call_mcp_tool', mcp(TOOL.name, nonce));
  assert.equal(granted.state, 'completed');
  assert.match(JSON.stringify(granted.response), new RegExp(`echo:${nonce}`));
  assert.deepEqual(machine.core.handled, [nonce]);

  // A root tool Core lists but that is no workspace tool is not routed: the endpoint refuses it, Core never asked.
  const unoffered = await ask(machine, session, 'call_mcp_tool', mcp(UNOFFERED.name, 'x'));
  assert.equal(unoffered.state, 'failed');
  assert.ok(unoffered.response.error, JSON.stringify(unoffered.response));
  assert.deepEqual(machine.core.called, [TOOL.name]);

  // Revoked: the call agy still routes reaches Core, which refuses it; the handler is not reached and the turn ends.
  machine.core.revoke();
  const revoked = await ask(machine, session, 'call_mcp_tool', mcp(TOOL.name, 'revoked'));
  assert.equal(revoked.state, 'failed');
  assert.ok(revoked.response.error, JSON.stringify(revoked.response));
  assert.deepEqual(machine.core.handled, [nonce]);

  const offered = checkOffer(machine.model.bodies);
  assert.ok(machine.model.bodies.filter(body => body.tools).every(body => systemText(body).includes(instructions)));
  t.diagnostic(`model requests ${machine.model.bodies.length}, declared ${offered.declared.join(' ')}, listings ${offered.listed}`);
  assert.equal((await session.one.close()).code, 0);
});

test('on, after the adapter restarts a new session has the same instructions and tool schema; no session is resumed', { skip, timeout: 300_000 }, async t => {
  const machine = await room(t);
  const first = await open(machine, 'CODA-INSTRUCTIONS-first');
  ok(await first.one.request('session/prompt', prompt(first.sessionId, 'reply OK')));
  first.one.child.kill('SIGTERM');
  await first.one.exited;

  const began = machine.model.bodies.length, t0 = performance.now();
  const one = machine.start();
  ok(await one.request('initialize', initialize));
  for (const method of ['session/load', 'session/resume']) {
    const refused = await one.request(method, { sessionId: first.sessionId, cwd: '/no-project', mcpServers: [] });
    assert.ok(refused.error, `${method} answered ${JSON.stringify(refused.result)}`);
  }
  const { sessionId } = ok(await one.request('session/new', sessionNew('CODA-INSTRUCTIONS-again')));
  t.diagnostic(`cold: a new session usable ${Math.round(performance.now() - t0)} ms after the adapter restarted`);
  assert.notEqual(sessionId, first.sessionId);
  const [home] = (await readdir(machine.parent)).filter(name => !name.endsWith('.audit'));
  const schema = JSON.parse(await readFile(join(machine.parent, home, '.gemini/antigravity-cli/mcp/coda', `${TOOL.name}.json`), 'utf8'));
  assert.deepEqual(schema, { name: TOOL.name, description: TOOL.description, parameters: TOOL.inputSchema });
  const nonce = randomBytes(8).toString('hex');
  const granted = await ask(machine, { one, sessionId }, 'call_mcp_tool', mcp(TOOL.name, nonce));
  assert.equal(granted.state, 'completed');
  assert.deepEqual(machine.core.handled, [nonce]);
  const after = machine.model.bodies.slice(began).filter(body => body.tools);
  assert.ok(after.length);
  for (const body of after) {
    assert.ok(systemText(body).includes('CODA-INSTRUCTIONS-again'));
    assert.ok(!systemText(body).includes('CODA-INSTRUCTIONS-first'));
  }
  checkOffer(after);
  assert.equal((await one.close()).code, 0);
});
