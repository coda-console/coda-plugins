// The clean room experiment end to end on this Mac: the Core isolated entry, as Core starts it, has the actual agy started by an
// actual `layer agy-cleanroom` under HVF, on the offline fake model and a fake Core granting one tool (cleanroom-real-fixture.mjs).
// It needs a Mac with Apple Silicon, `CODA_TEST_AGY` (the agy) and `CODA_TEST_AGY_CLEANROOM_LAYER` (a layer built with
// `hvexperiment` and signed ad hoc with the Hypervisor entitlement, for this machine alone); without them it is skipped, so neither
// `npm test` nor CI needs HVF. The release gate (scripts/antigravity-cleanroom-gate.mjs) runs it before an agy is listed as verified.
// With the experiment off nothing changed: the existing tests (cleanroom.test.mjs, friend-runtime.test.mjs, packaged-real.test.mjs)
// stand for that.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { adapter, checkOffer, cleaned, fakeCore, fakeModel, initialize, layerGroups, prompt, reapLayers, registerLayers, sessionNew, systemText, TOOL, UNOFFERED } from './cleanroom-real-fixture.mjs';

const agy = process.env.CODA_TEST_AGY, layer = process.env.CODA_TEST_AGY_CLEANROOM_LAYER;
const skip = process.platform !== 'darwin' || process.arch !== 'arm64' || !agy || !layer
  ? 'needs a Mac with Apple Silicon, CODA_TEST_AGY and CODA_TEST_AGY_CLEANROOM_LAYER' : false;
// The digest the settings expect of the layer: the launcher refuses a layer it does not hold the digest of.
const layerSha256 = skip ? '' : createHash('sha256').update(readFileSync(layer)).digest('hex');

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
    // A tool group beside the declarations (a built-in tool of Gemini's) is a tool too.
    ['an extra tool group', { ...body([good]), tools: [{ functionDeclarations: [{ name: 'call_mcp_tool' }] }, { googleSearch: {} }] }],
    ['an extra tool in the declarations\' group', { ...body([good]), tools: [{ functionDeclarations: [{ name: 'call_mcp_tool' }], codeExecution: {} }] }],
  ]) assert.throws(() => checkOffer([bad]), Error, name);
  // A request with no `tools` is checked as well: its listing must be the granted one.
  const { tools, ...bare } = body([block(`# coda\nLazy:\n${TOOL.name}\n${UNOFFERED.name}\n`)]);
  assert.throws(() => checkOffer([body([good]), bare]), /MCP listing/);
});

// What the model was asked across an adapter's restart, `began` being its first request after it: every request, before it and after
// it, checked as checkOffer checks them; the turns after it have the new session's instructions, never the first's.
function checkRestart(bodies, began) {
  checkOffer(bodies);
  const turns = bodies.slice(began).filter(body => body.tools);
  assert.ok(turns.length);
  for (const body of turns) {
    assert.ok(systemText(body).includes('CODA-INSTRUCTIONS-again'));
    assert.ok(!systemText(body).includes('CODA-INSTRUCTIONS-first'));
  }
}

test('across a restart every request is checked: one before it with a wrong listing and no tools fails the check', () => {
  const block = listing => '<mcp_servers>\nThe following MCP servers and their available tools are listed below, following this format:\n'
    + '```\n# <serverName>\nEager:\n<toolName>\nLazy:\n<toolName>\n```\n' + listing + '</mcp_servers>\n';
  const system = (instructions, listing) => ({ parts: [{ text: `<System Prompt>\n${instructions}\n</System Prompt>\n${block(listing)}` }] });
  const good = `# coda\nLazy:\n${TOOL.name}\n`;
  const after = { tools: [{ functionDeclarations: [{ name: 'call_mcp_tool' }] }], systemInstruction: system('CODA-INSTRUCTIONS-again', good) };
  const before = { systemInstruction: system('CODA-INSTRUCTIONS-first', `${good}${UNOFFERED.name}\n`) };
  checkRestart([{ ...before, systemInstruction: system('CODA-INSTRUCTIONS-first', good) }, after], 1);
  assert.throws(() => checkRestart([before, after], 1), /MCP listing/);
});

test('an adapter stuck past its deadline is ended with the wrapper it runs under, and its close fails within it', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-stuck-'));
  const entry = join(root, 'stuck.mjs'), pidFile = join(root, 'pid');
  // An adapter deaf to its input closing and to SIGTERM alike, under a wrapper of its own (as /usr/bin/time is in the bench).
  await writeFile(entry, "import { writeFileSync } from 'node:fs';\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n"
    + 'writeFileSync(process.env.PID_FILE, String(process.pid));\n');
  const one = adapter({ PID_FILE: pidFile }, { entry, wrap: ['/bin/sh', '-c', '"$@"; exit $?', 'sh'] });
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const inner = async () => Number(await readFile(pidFile, 'utf8').catch(() => 0));
  t.after(async () => {
    // The adapter's whole group (the wrapper and the adapter under it), whether or not it ever wrote its PID.
    try { process.kill(-one.child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    await one.exited;
    await rm(root, { recursive: true, force: true });
  });
  // The adapter that never writes its PID fails the test here, cleaned up, not at its time limit with the wait still running.
  for (const waited = performance.now(); !await inner();) {
    if (performance.now() - waited > 5000) assert.fail(`the adapter wrote no PID to ${pidFile} within 5000 ms`);
    await delay(20);
  }
  const t0 = performance.now();
  await assert.rejects(one.close(300, 300), /not ended within 300 ms/);
  assert.ok(performance.now() - t0 < 5000, `${performance.now() - t0} ms`);
  const pid = await inner();
  for (let n = 0; n < 50 && alive(pid); n++) await delay(20);
  assert.deepEqual([alive(one.child.pid), alive(pid)], [false, false]);
});

test('a fake model with one endpoint that cannot listen closes the other before it fails', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-model-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const servers = () => process.getActiveResourcesInfo().filter(name => name === 'TCPServerWrap').length;
  const before = servers();
  // The relay's directory is not there: that one fails, the one on loopback listens.
  await assert.rejects(fakeModel(join(root, 'none', 'relay.sock')), { syscall: 'listen' });
  for (let n = 0; n < 50 && servers() > before; n++) await delay(20);
  assert.equal(servers(), before);
});

test('the registered Layer groups of a directory are ended, a member left after its leader exited too; those of another are left', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-reap-'));
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // Whatever has been started is ended with its group (the leader's PID, with its member) and removed, however the test ends: a wait
  // for a member that times out, or an assertion that fails, too.
  const leaders = [];
  t.after(async () => {
    for (const leader of leaders) {
      try { process.kill(-leader.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error; }
    }
    await rm(root, { recursive: true, force: true });
  });
  // A stand-in for the entry's Layer (`layer agy-cleanroom … -home-parent <parent> …`), in a group of its own, deaf to SIGTERM, and
  // with a member in that group whose command line says nothing of the Layer; its PID is written where `pids` reads it.
  const layer = (parent, pidFile) => spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const member = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
    require('node:fs').writeFileSync(process.argv[1], String(member.pid));
    process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`, pidFile, 'agy-cleanroom', '-home-parent', parent], { detached: true, stdio: 'ignore' });
  const started = async (parent, name) => {
    const pidFile = join(root, name), child = layer(parent, pidFile);
    leaders.push(child);
    for (const waited = performance.now(); !await readFile(pidFile, 'utf8').catch(() => '');) {
      if (performance.now() - waited > 5000) assert.fail(`no member of ${name} within 5000 ms`);
      await delay(20);
    }
    return { leader: child, member: Number(await readFile(pidFile, 'utf8')) };
  };
  const mine = await started(join(root, 'one', 'cleanroom'), 'one'), other = await started(join(root, 'two', 'cleanroom'), 'two');
  const groups = layerGroups();
  await registerLayers(groups, join(root, 'one'));
  assert.deepEqual([...groups], [[join(root, 'one'), new Set([mine.leader.pid])]]);
  // The leader exits (a group's leader is its PID), its member stays: no command line of it names the Layer any more.
  process.kill(mine.leader.pid, 'SIGKILL');
  await once(mine.leader, 'close');
  assert.equal(alive(mine.member), true);
  const afterwards = layerGroups();
  await registerLayers(afterwards, join(root, 'one'));
  assert.equal(afterwards.size, 0);
  reapLayers(groups, join(root, 'one'));
  for (let n = 0; n < 50 && alive(mine.member); n++) await delay(20);
  assert.deepEqual([alive(mine.member), alive(other.member), alive(other.leader.pid)], [false, true, true]);
  assert.equal(groups.size, 0);
  // Nothing of a directory is left to end the second time.
  reapLayers(groups, join(root, 'one'));
});

test('every step of a cleanup is done, whichever fails, and the first failure of all (the work\'s own if it failed) is the one thrown', async () => {
  const done = [];
  const step = (name, failure) => async () => { done.push(name); if (failure) throw failure; };
  const [first, second, work] = [new Error('first step'), new Error('second step'), new Error('work')];
  await assert.rejects(cleaned(async () => 1, step('a', first), step('b'), step('c', second)), first);
  assert.deepEqual(done.splice(0), ['a', 'b', 'c']);
  await assert.rejects(cleaned(async () => { throw work; }, step('a', first), step('b')), work);
  assert.deepEqual(done.splice(0), ['a', 'b']);
  // A step that throws as it is called, not as it is awaited, does not stop the others either.
  await assert.rejects(cleaned(async () => 1, () => { throw first; }, step('b')), first);
  assert.deepEqual(done.splice(0), ['b']);
  assert.equal(await cleaned(async () => 'value', step('a'), step('b')), 'value');
  assert.deepEqual(done.splice(0), ['a', 'b']);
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
        'antigravity.cleanroomLayerSha256': layerSha256, 'antigravity.cleanroomModelRelay': join(root, 'relay.sock') }) });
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
  checkRestart(machine.model.bodies, began);
  assert.equal((await one.close()).code, 0);
});
