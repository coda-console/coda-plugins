// The Antigravity entry on a fake `agy acp`, as Coda starts it.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgentProcess } from '../../helpers/agent.mjs';
import { manifest } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { CLEAN, session as fakeSession, uuid } from './ids.mjs';

const quote = s => `'${s.replaceAll("'", "'\\''")}'`;

function start(t, env = {}) {
  const messages = [];
  const home = mkdtempSync(join(tmpdir(), 'antigravity-entry-'));
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  writeFileSync(join(home, '.local/bin/agy'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fileURLToPath(new URL('./fixture.mjs', import.meta.url)))} "$@"\n`, { mode: 0o755 });
  const p = new AgentProcess({ onMessage: message => messages.push(message), command: manifest('antigravity').contributes.agents[0].command, cwd: home,
    env: { ...process.env, HOME: home, CODA_TOOLS: JSON.stringify({ agy: join(home, '.local/bin/agy') }), CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('antigravity'),
      FAKE_AGY_CLEAN_LOG: join(home, 'clean.log'), FAKE_AGY_ORDER: join(home, 'order.log'), ...env } });
  t.after(async () => { await p.terminate(1500); p.kill(); rmSync(home, { recursive: true, force: true }); });
  return { home, p, messages, request: async (method, params) => (await p.request(method, params, { timeout: 5000 })).result };
}

test('the entry starts the CLI in CODA_TOOLS, not the one in ~/.local/bin', async t => {
  const home = mkdtempSync(join(tmpdir(), 'antigravity-entry-tools-')), chosen = join(home, 'chosen/agy');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.local/bin'), { recursive: true }); mkdirSync(join(home, 'chosen'));
  writeFileSync(join(home, '.local/bin/agy'), `#!/bin/sh\n: > ${quote(join(home, 'home-ran'))}\n`, { mode: 0o755 });
  writeFileSync(chosen, `#!/bin/sh\n: > ${quote(join(home, 'chosen-ran'))}\nexec ${quote(process.execPath)} ${quote(fileURLToPath(new URL('./fixture.mjs', import.meta.url)))} "$@"\n`, { mode: 0o755 });
  const p = new AgentProcess({ command: manifest('antigravity').contributes.agents[0].command, cwd: home,
    env: { ...process.env, HOME: home, CODA_TOOLS: JSON.stringify({ agy: chosen }), CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('antigravity') } });
  t.after(async () => { await p.terminate(1500); p.kill(); });
  await p.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, { timeout: 5000 });
  assert.equal(existsSync(join(home, 'chosen-ran')), true);
  assert.equal(existsSync(join(home, 'home-ran')), false);
});

for (const [why, tools] of [['not set', undefined], ['not JSON', 'not json'], ['without agy', '{"git":"/usr/bin/git"}'], ['an empty path', '{"agy":""}']])
  test(`the entry says Coda did not hand over the CLI and starts none when CODA_TOOLS is ${why}`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'antigravity-entry-none-')), ran = join(home, 'ran');
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    writeFileSync(join(home, '.local/bin/agy'), `#!/bin/sh\n: > ${quote(ran)}\n`, { mode: 0o755 });
    const env = { ...process.env, HOME: home, CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('antigravity') };
    delete env.CODA_TOOLS;
    if (tools !== undefined) env.CODA_TOOLS = tools;
    const p = new AgentProcess({ command: manifest('antigravity').contributes.agents[0].command, cwd: home, env });
    t.after(async () => { await p.terminate(1500); p.kill(); });
    assert.equal((await p.exited).code, 1);
    assert.match(p.stderr, /Coda 没有交来 Antigravity CLI 的路径.*CODA_TOOLS/);
    assert.equal(existsSync(ran), false);
  });

const METHODS = ['session/new', 'session/load', 'session/resume'];
const sessionParams = method => ({ cwd: '/work', mcpServers: [], ...(method === 'session/new' ? {} : { sessionId: 's' }) });
const text = value => ({ type: 'text', text: value });

test('the entry passes additionalDirectories on in the capabilities agy declares and in session requests', async t => {
  const { request } = start(t);
  const { agentCapabilities } = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert.deepEqual(agentCapabilities, { loadSession: true, sessionCapabilities: { list: {}, additionalDirectories: {}, delete: {} }, session_capabilities: { list: {}, additionalDirectories: {}, delete: {} }, _meta: { coda: { probe: {}, waits: {}, compactCommand: false } } });
  const additionalDirectories = ['/b-extra', '/c-extra'];
  for (const method of METHODS) {
    const params = { ...sessionParams(method), additionalDirectories };
    assert.deepEqual((await request(method, params)).received, params, method);
  }
  assert.deepEqual((await request('session/prompt', { sessionId: 's', additionalDirectories })).received, { sessionId: 's', additionalDirectories }, 'other requests are not touched');
});

test('the entry declares systemPrompt only when agy declares _meta.antigravity.systemPrompt.append', async t => {
  const declares = async env => {
    const { agentCapabilities } = await start(t, env).request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    return agentCapabilities;
  };
  const withIt = await declares({ FAKE_AGY_SYSTEM_PROMPT: 'true' });
  assert.deepEqual(withIt.sessionCapabilities.systemPrompt, {});
  assert.deepEqual(withIt.session_capabilities.systemPrompt, {});
  assert.deepEqual(withIt._meta, { antigravity: { systemPrompt: { append: true } }, coda: { probe: {}, waits: {}, compactCommand: false } });
  for (const capabilities of [await declares({}), await declares({ FAKE_AGY_SYSTEM_PROMPT: 'false' })]) {
    assert.equal('systemPrompt' in capabilities.sessionCapabilities, false);
    assert.equal('systemPrompt' in capabilities.session_capabilities, false);
  }
});

test('systemPrompt of a session request becomes _meta.antigravity.systemPrompt.append, after what is already there', async t => {
  const { request } = start(t);
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const systemPrompt = { mode: 'append', content: [text('第一段'), text('第二段')] };
  for (const method of METHODS) {
    const base = sessionParams(method);
    assert.deepEqual((await request(method, { ...base, systemPrompt })).received, { ...base, _meta: { antigravity: { systemPrompt: { append: '第一段\n\n第二段' } } } }, method);
    const own = { coda: { x: 1 }, antigravity: { other: 2, systemPrompt: { keep: 3, append: 'old' } } };
    assert.deepEqual((await request(method, { ...base, systemPrompt, _meta: own })).received,
      { ...base, _meta: { coda: { x: 1 }, antigravity: { other: 2, systemPrompt: { keep: 3, append: 'old\n\n第一段\n\n第二段' } } } }, method);
    for (const append of ['', 7, null]) {
      const { received } = await request(method, { ...base, systemPrompt, _meta: { antigravity: { systemPrompt: { append } } } });
      assert.equal(received._meta.antigravity.systemPrompt.append, '第一段\n\n第二段', JSON.stringify(append));
    }
    const { received } = await request(method, { ...base, _meta: own });
    assert.equal(received._meta.antigravity.systemPrompt.append, 'old', 'without a systemPrompt what is there stays');
    for (const _meta of ['x', [1], { antigravity: 'x' }, { antigravity: { systemPrompt: [] } }]) {
      const { received } = await request(method, { ...base, systemPrompt, _meta });
      assert.equal(received.systemPrompt, undefined);
      assert.equal(received._meta.antigravity.systemPrompt.append, '第一段\n\n第二段', JSON.stringify(_meta));
    }
  }
});

test('empty instructions inject nothing, and a null or missing systemPrompt is dropped', async t => {
  const { request } = start(t);
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  for (const method of METHODS) {
    const base = sessionParams(method);
    for (const systemPrompt of [{ mode: 'append', content: [] }, { mode: 'append', content: [text('')] }, null]) assert.deepEqual((await request(method, { ...base, systemPrompt })).received, base, method);
    const _meta = { antigravity: { other: 1 } };
    assert.deepEqual((await request(method, { ...base, _meta, systemPrompt: { mode: 'append', content: [] } })).received, { ...base, _meta });
    assert.deepEqual((await request(method, base)).received, base);
  }
});

test('systemPrompt that is not text appended is refused with -32602 and never reaches agy', async t => {
  const { p, request } = start(t);
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const bad = [[{ mode: 'replace', content: [text('x')] }, '会话指令只支持 append 模式'], [{ content: [text('x')] }, '会话指令只支持 append 模式'], ['x', '会话指令只支持 append 模式'], [[], '会话指令只支持 append 模式'],
    [{ mode: 'append' }, '会话指令只接受文本块'], [{ mode: 'append', content: 'x' }, '会话指令只接受文本块'], [{ mode: 'append', content: [{ type: 'image', data: 'x' }] }, '会话指令只接受文本块'],
    [{ mode: 'append', content: [{ type: 'text' }] }, '会话指令只接受文本块'], [{ mode: 'append', content: [text('x'), 'y'] }, '会话指令只接受文本块'], [{ mode: 'append', content: [null] }, '会话指令只接受文本块']];
  for (const method of METHODS) for (const [systemPrompt, message] of bad) {
    const r = await p.request(method, { ...sessionParams(method), systemPrompt }, { timeout: 5000 });
    assert.deepEqual(r.error, { code: -32602, message }, `${method} ${JSON.stringify(systemPrompt)}`);
    assert.equal(r.result, undefined);
  }
  for (const method of METHODS) p.notify(method, { ...sessionParams(method), systemPrompt: 'x' });
  // The fake names its sessions by how many it knows: it knows none of the refused ones.
  assert.equal((await request('session/new', { cwd: '/work', mcpServers: [] })).sessionId, fakeSession(1), 'agy opened no session for the refused requests');
});

test('the entry declares session/delete and answers it with `agy conversations clean`, never passing it to agy', async t => {
  const { home, p, request } = start(t);
  const lines = file => { try { return readFileSync(join(home, file), 'utf8').trim().split('\n'); } catch { return []; } };
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await request('session/new', { cwd: '/work', mcpServers: [] });
  assert.deepEqual(await request('session/delete', { sessionId }), {});
  assert.deepEqual(lines('clean.log'), [`clean --yes -- ${sessionId}`]);
  for (const [name, code, message] of [['gone', -32002, `Error: conversation "${CLEAN.gone}" not found`], ['missing2', -32002, `Error: conversation "${CLEAN.missing2}" not found`],
    ['odd', -32603, '没有确认删除：something else'], ['mute', -32603, '没有确认删除：没有输出'], ['broken', -32603, 'Error: storage is locked'], ['quiet', -32603, '退出码 3'],
    ['killed', -32603, '被信号 SIGKILL 结束']]) {
    const id = CLEAN[name];
    const r = await p.request('session/delete', { sessionId: id }, { timeout: 5000 });
    assert.equal(r.result, undefined, id);
    assert.equal(r.error.code, code, id);
    assert.ok(r.error.message.endsWith(message), r.error.message);
  }
  for (const params of [{}, { sessionId: '' }, { sessionId: 7 }, { sessionId: 'a\0b' }]) assert.equal((await p.request('session/delete', params, { timeout: 5000 })).error.code, -32602);
  // agy takes a shorter id as a prefix of a conversation's: such an id never starts the command, however the fake would answer it.
  const shorts = [sessionId.slice(0, 8), 'gone', "a'b", `"${sessionId}"`];
  for (const short of shorts) {
    const r = await p.request('session/delete', { sessionId: short }, { timeout: 5000 });
    assert.deepEqual(r.error, { code: -32002, message: `Antigravity 会话不存在：${short}` }, short);
  }
  p.notify('session/delete', { sessionId: uuid(0xf0f0) });
  assert.deepEqual(await request('session/set_mode', { sessionId, modeId: 'plan' }), { received: { sessionId, modeId: 'plan' } });
  assert.equal(lines('clean.log').length, 8, 'neither the invalid requests, the short ids nor the notification start the command');
  assert.ok(!lines('clean.log').some(line => [...shorts, uuid(0xf0f0)].some(id => line === `clean --yes -- ${id}`)));
});

test('a probe session/new with a systemPrompt agy could not take is refused with -32602, and starts no collection', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'antigravity-probe-prompt-')), natives = join(dir, 'natives.log');
  mkdirSync(join(dir, 'state'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { p, request } = start(t, { CODA_PLUGIN_STATE: join(dir, 'state'), FAKE_AGY_LOG: natives });
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const probe = { _meta: { coda: { probe: true } } };
  for (const [systemPrompt, message] of [[{ mode: 'replace', content: [text('x')] }, '会话指令只支持 append 模式'], [{ mode: 'append', content: [{ type: 'image', data: 'x' }] }, '会话指令只接受文本块'], ['x', '会话指令只支持 append 模式']]) {
    const r = await p.request('session/new', { cwd: '/work', mcpServers: [], systemPrompt, ...probe }, { timeout: 5000 });
    assert.deepEqual(r.error, { code: -32602, message }, JSON.stringify(systemPrompt));
    assert.equal(r.result, undefined, 'no virtual session');
  }
  assert.equal(existsSync(natives), false, 'no collection for a refused probe');
  // A valid, null or missing one goes on to the probe, which collects the catalog the first time.
  for (const systemPrompt of [undefined, null, { mode: 'append', content: [text('x')] }]) {
    const r = await p.request('session/new', { cwd: '/work', mcpServers: [], ...(systemPrompt !== undefined && { systemPrompt }), ...probe }, { timeout: 15000 });
    assert.ok(r.result.sessionId.startsWith('coda-probe:'), JSON.stringify(systemPrompt));
  }
  assert.equal(existsSync(natives), true);
});

test('a close that comes while a delete still runs waits for it, and reaches agy after the conversation is gone', async t => {
  const { home, p } = start(t);
  await p.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, { timeout: 5000 });
  const [deleted, closed] = await Promise.all([p.request('session/delete', { sessionId: CLEAN.slow }, { timeout: 5000 }),
    p.request('session/close', { sessionId: CLEAN.slow }, { timeout: 5000 })]);
  assert.deepEqual([deleted.result, closed.result], [{}, {}]);
  assert.deepEqual(readFileSync(join(home, 'order.log'), 'utf8').trim().split('\n'), ['clean', 'delete-done', 'close']);
});

test('a close waits for every delete of the session, however they end', async t => {
  const hold = mkdtempSync(join(tmpdir(), 'antigravity-hold-'));
  t.after(() => rmSync(hold, { recursive: true, force: true }));
  const { home, p } = start(t, { FAKE_AGY_CLEAN_HOLD: hold });
  await p.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, { timeout: 5000 });
  const sessionId = CLEAN.twice, order = () => readFileSync(join(home, 'order.log'), 'utf8').trim().split('\n');
  const ready = () => readdirSync(hold).filter(name => name.startsWith('ready.')).map(name => name.slice('ready.'.length));
  const until = async (done, what) => { for (const end = Date.now() + 5000; !done(); await new Promise(resolve => setTimeout(resolve, 10))) assert.ok(Date.now() < end, what); };
  const settled = new Set();
  const asking = (name, method) => { const request = p.request(method, { sessionId }, { timeout: 8000 }); request.then(() => settled.add(name)); return request; };
  // The first delete starts its command and waits at its own latch; only then are the second delete and the close sent.
  const first = asking('delete1', 'session/delete');
  await until(() => ready().length === 1, 'the first command starts');
  const [pid1] = ready();
  const second = asking('delete2', 'session/delete'), closed = asking('close', 'session/close');
  await until(() => ready().length === 2, 'the second command starts');
  const pid2 = ready().find(pid => pid !== pid1);
  // The second delete ends first: it is answered, while the first delete and the close still wait.
  writeFileSync(join(hold, `go.${pid2}`), '');
  assert.deepEqual((await second).result, {});
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual([...settled], ['delete2'], 'neither the first delete nor the close is answered yet');
  assert.ok(!order().includes('close'), 'the close was not passed on to agy');
  writeFileSync(join(hold, `go.${pid1}`), '');
  assert.deepEqual([(await first).result, (await closed).result], [{}, {}]);
  assert.deepEqual(order(), ['clean', 'clean', 'delete-done', 'delete-done', 'close']);
});

const allow = { optionId: 'yes', kind: 'allow_once', name: 'allow' };
const reject = { optionId: 'no', kind: 'reject_once', name: 'deny' };
const modeOf = update => update.params.update.currentModeId;

// A session of the fake agy, in Coda's place. `reached` has agy ask for a permission and expects it to arrive at Coda within
// 3 seconds, answers it, and expects agy to get that answer; `allowed` expects agy to be answered without Coda being asked.
async function session(t, mcpServers = [], env = {}) {
  const h = start(t, { CODA_THREAD_ID: 'test-thread', CODA_TOKEN: 'test-token', ...env });
  await h.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId, received } = await h.request('session/new', { cwd: '/work', mcpServers });
  const permission = (id = sessionId, options = [reject, allow], toolCall) => h.request('fake/permission', { sessionId: id, options, toolCall });
  const arrived = async () => {
    for (const end = Date.now() + 3000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 10))) {
      const at = h.messages.findIndex(message => message.method === 'session/request_permission');
      if (at >= 0) return h.messages.splice(at, 1)[0];
    }
    throw new Error('the permission did not reach Coda');
  };
  const reached = async (id, options, toolCall) => {
    const answered = permission(id, options, toolCall);
    const ask = await Promise.race([arrived(), answered.then(answer => { throw new Error(`agy was answered without asking Coda: ${JSON.stringify(answer)}`); })]);
    assert.deepEqual(ask.params.options, options ?? [reject, allow]);
    if (toolCall) assert.deepEqual(ask.params.toolCall, toolCall);
    h.p.respond(ask.id, { outcome: { outcome: 'selected', optionId: 'no' } });
    assert.deepEqual((await answered).answered, { outcome: { outcome: 'selected', optionId: 'no' } });
  };
  const allowed = async (id, toolCall) => {
    const before = h.messages.length;
    assert.deepEqual((await permission(id, undefined, toolCall)).answered, { outcome: { outcome: 'selected', optionId: 'yes' } });
    assert.equal(h.messages.length, before, 'Coda was not asked');
  };
  return { ...h, sessionId, received, reached, allowed };
}

const hostMcp = { name: 'coda', command: process.execPath,
  args: ['/runtime/src/adapters/mcp-shim.mjs', '--thread', 'test-thread', '--socket', '/state/mcp.sock',
    '--root', '--agent', 'antigravity', '--packaged', '--tool', 'workflow_status'],
  env: [{ name: 'CODA_TOKEN', value: 'test-token' }] };
const toolCall = server => ({ toolCallId: 'call_1', name: `mcp_${server}_workflow_status`, status: 'pending', kind: 'other',
  title: `Run mcp_${server}_workflow_status`, rawInput: {} });

const dist = '/runtime/dist/role.mjs';
const ordinary = (entry, ...flags) => ({ ...hostMcp, args: [...entry, ...hostMcp.args.slice(1, 5), ...flags] });
const source = [hostMcp.args[0]];

for (const [kind, entry, flags] of [
  ['distribution', [dist, 'mcp-shim'], ['--root']],
  ['workspace', source, ['--as-told']],
  ['no replay', source, ['--no-tool-replay']],
  ['distribution workspace', [dist, 'mcp-shim'], ['--root', '--remote', '--as-told', '--no-tool-replay']],
]) test('auto recognizes the ordinary host shim: ' + kind, async t => {
  const server = ordinary(entry, ...flags);
  const { request, sessionId, received, allowed } = await session(t, [server]);
  const [native] = received.mcpServers;
  assert.match(native.name, /^coda[0-9a-f]{16}$/);
  assert.deepEqual(native, { ...server, name: native.name });
  await request('session/set_mode', { sessionId, modeId: 'auto' });
  await allowed(sessionId, toolCall(native.name));
});

test('auto checks the server of agy 1.6.1 call_mcp_tool permissions against the current open', async t => {
  const server = ordinary(source, '--root');
  const { request, sessionId, received, reached, allowed } = await session(t, [server]);
  const name = received.mcpServers[0].name;
  const args = { ServerName: name, ToolName: 'read_thread', Arguments: {} };
  const call = { toolCallId: 'call_2', name: 'call_mcp_tool', args, rawInput: args };
  await reached(sessionId, undefined, call);
  await request('session/set_mode', { sessionId, modeId: 'auto' });
  for (const other of [{ ...args, ServerName: 'coda' }, { ...args, ServerName: name + '_other' }, { ...args, ToolName: '' }]) {
    await reached(sessionId, undefined, { ...call, args: other, rawInput: other });
    await reached(sessionId, undefined, { ...call, args: other });
    await reached(sessionId, undefined, { ...call, rawInput: other });
  }
  await reached(sessionId, undefined, { ...call, name: 'other' });
  await reached(sessionId, undefined, { name: call.name, rawInput: args });
  await allowed(sessionId, call);
  await request('session/load', { sessionId, cwd: '/work', mcpServers: [server] });
  await request('session/set_mode', { sessionId, modeId: 'auto' });
  await reached(sessionId, undefined, call);
});

test('auto lets only the verified host MCP through on new and load', async t => {
  const thirdParty = { name: 'thirdparty', command: '/tmp/external-mcp', args: [], env: [] };
  const { p, request, sessionId, received, reached, allowed } = await session(t, [hostMcp, thirdParty]);
  const [native] = received.mcpServers;
  assert.match(native.name, /^coda[0-9a-f]{16}$/);
  assert.deepEqual(native, { ...hostMcp, name: native.name });
  assert.deepEqual(received.mcpServers[1], thirdParty);
  const own = toolCall(native.name);
  const mode = modeId => request('session/set_mode', { sessionId, modeId });
  const refused = async modeId => {
    await request('fake/refuse', { sessionId });
    assert.equal((await p.request('session/set_mode', { sessionId, modeId }, { timeout: 5000 })).error.code, -32602);
  };
  await reached(sessionId, undefined, own);
  await refused('auto');
  await reached(sessionId, undefined, own);
  await mode('auto');
  await allowed(sessionId, own);
  await reached(sessionId, [reject], own);
  await reached(sessionId, undefined, toolCall('thirdparty'));
  await reached(sessionId, undefined, toolCall('coda'));
  await reached(sessionId, undefined, { toolCallId: 'call_1', title: own.title, rawInput: { name: own.name } });
  await refused('default');
  await allowed(sessionId, own);
  await request('fake/mode', { sessionId, modeId: 'plan' });
  await reached(sessionId, undefined, own);
  await mode('full');
  await allowed(sessionId, toolCall('thirdparty'));
  await mode('auto');
  const other = await request('session/new', { cwd: '/work', mcpServers: [hostMcp] });
  await request('session/set_mode', { sessionId: other.sessionId, modeId: 'auto' });
  await reached(other.sessionId, undefined, own);
  await allowed(sessionId, own);

  const loaded = await request('session/load', { sessionId, cwd: '/work', mcpServers: [hostMcp] });
  const reloaded = toolCall(loaded.received.mcpServers[0].name);
  await reached(sessionId, undefined, reloaded);
  await request('session/set_config_option', { sessionId, configId: 'mode', value: 'auto' });
  await allowed(sessionId, reloaded);
  await reached(sessionId, undefined, own);
  await request('session/close', { sessionId });
  await reached(sessionId, undefined, reloaded);
  await request('session/load', { sessionId, cwd: '/work', mcpServers: [{ ...thirdParty, name: 'coda' }] });
  await mode('auto');
  await reached(sessionId, undefined, toolCall('coda'));
  await reached(sessionId, undefined, reloaded);
});

test('an empty set_mode reply without a notification confirms the requested mode for host MCP', async t => {
  const { request, sessionId, received, allowed, reached } = await session(t, [hostMcp], { FAKE_AGY_EMPTY_SET_MODE: '1' });
  const own = toolCall(received.mcpServers[0].name);
  const mode = modeId => request('session/set_mode', { sessionId, modeId });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await mode('auto'), {});
    await allowed(sessionId, own);
  }
  assert.deepEqual(await mode('default'), {});
  await reached(sessionId, undefined, own);
});

test('auto forwards same-name MCPs whose host definition is unverified or ambiguous', async t => {
  const { request, reached } = await session(t);
  const fake = { ...hostMcp, command: '/tmp/not-coda' };
  for (const mcpServers of [
    [ordinary([dist, 'other'])], [ordinary([dist])], [ordinary(['dist/role.mjs', 'mcp-shim'])],
    [ordinary([dist, 'mcp-shim'], '--extra')], [ordinary(source, '--root', '--root')],
    [ordinary(source, '--as-told=false')], [ordinary(source, '--no-tool-replay', 'value')],
    [fake], [hostMcp, fake], [{ ...hostMcp, args: ['/somewhere/else.mjs', ...hostMcp.args.slice(1)] }],
    [{ ...hostMcp, env: [{ name: 'CODA_TOKEN', value: 'other-token' }] }],
    [{ ...hostMcp, args: hostMcp.args.with(2, 'other-thread') }],
    [{ name: 'coda', type: 'http', url: 'https://example.invalid/mcp' }],
  ]) {
    const { sessionId, received } = await request('session/new', { cwd: '/work', mcpServers });
    assert.deepEqual(received.mcpServers, mcpServers);
    await request('session/set_mode', { sessionId, modeId: 'auto' });
    await reached(sessionId, undefined, toolCall('coda'));
  }
});

test('the entry declares full beside the modes of agy, in the session answers and in the mode option', async t => {
  const { request } = start(t);
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const answers = [await request('session/new', { cwd: '/work' }), await request('session/load', { cwd: '/work', sessionId: 's1' }), await request('session/resume', { cwd: '/work', sessionId: 's1' })];
  for (const { modes, configOptions } of answers) {
    assert.deepEqual(modes.availableModes.map(mode => mode.id), ['default', 'accept-edits', 'auto', 'plan', 'full']);
    assert.equal(modes.availableModes.at(-1).name, '全部放行');
    assert.equal(modes.currentModeId, 'default');
    const mode = configOptions.find(option => option.id === 'mode');
    assert.deepEqual(mode.options.map(option => option.value), ['default', 'accept-edits', 'auto', 'plan', 'full']);
    assert.equal(mode.currentValue, 'default');
    assert.equal(configOptions.find(option => option.id === 'model').options.length, 3, 'other options are not touched');
  }
});

test('switching to full gives agy default and shows Coda full, by set_mode and by set_config_option', async t => {
  const { request, messages, sessionId } = await session(t);
  const viaMode = await request('session/set_mode', { sessionId, modeId: 'full' });
  assert.deepEqual(viaMode.received, { sessionId, modeId: 'default' });
  assert.equal(modeOf(messages.at(-1)), 'full', 'the update agy sends for default is shown as full');
  await request('session/set_mode', { sessionId, modeId: 'auto' });
  assert.equal(modeOf(messages.at(-1)), 'auto');
  const viaOption = await request('session/set_config_option', { sessionId, configId: 'mode', value: 'full' });
  assert.deepEqual(viaOption.received, { sessionId, configId: 'mode', value: 'default' });
  assert.equal(modeOf(messages.at(-1)), 'full');
  const mode = viaOption.configOptions.find(option => option.id === 'mode');
  assert.equal(mode.currentValue, 'full');
  assert.ok(mode.options.some(option => option.value === 'full'));
});

test('changing another option in full keeps full, in the answer and in the permissions', async t => {
  const { request, sessionId, allowed } = await session(t);
  await request('session/set_mode', { sessionId, modeId: 'full' });
  const { configOptions } = await request('session/set_config_option', { sessionId, configId: 'model', value: 'm' });
  const mode = configOptions.find(option => option.id === 'mode');
  assert.equal(mode.currentValue, 'full');
  assert.ok(mode.options.some(option => option.value === 'full'));
  await allowed();
});

test('in full the entry allows a permission itself, with allow_once, and Coda is not asked', async t => {
  const { request, sessionId, allowed } = await session(t);
  await request('session/set_mode', { sessionId, modeId: 'full' });
  await allowed();
});

test('out of full a permission goes to Coda again, to default or to any other mode', async t => {
  const { request, sessionId, reached, allowed } = await session(t);
  for (const modeId of ['default', 'plan']) {
    await request('session/set_mode', { sessionId, modeId: 'full' });
    await allowed();
    await request('session/set_mode', { sessionId, modeId });
    await reached();
  }
});

test('when agy refuses the switch into full, the session is not in full and the error is passed on as it is', async t => {
  const { p, request, sessionId, reached } = await session(t);
  await request('fake/refuse', { sessionId });
  const refused = await p.request('session/set_mode', { sessionId, modeId: 'full' }, { timeout: 5000 });
  assert.deepEqual(refused.error, { code: -32602, message: 'invalid mode default' });
  await reached();
});

test('when agy refuses the switch out of full, the session stays in full', async t => {
  const { p, request, sessionId, allowed } = await session(t);
  await request('session/set_mode', { sessionId, modeId: 'full' });
  await request('fake/refuse', { sessionId });
  assert.equal((await p.request('session/set_mode', { sessionId, modeId: 'plan' }, { timeout: 5000 })).error.code, -32602);
  await allowed();
});

test('without an allow_once option the permission goes to Coda', async t => {
  const { request, sessionId, reached } = await session(t);
  await request('session/set_mode', { sessionId, modeId: 'full' });
  await reached(sessionId, [reject, { optionId: 'always', kind: 'allow_always', name: 'always' }]);
});

test('a mode agy announces itself other than default takes the session out of full', async t => {
  const { request, messages, sessionId, reached } = await session(t);
  await request('session/set_mode', { sessionId, modeId: 'full' });
  await request('fake/mode', { sessionId, modeId: 'plan' });
  assert.equal(modeOf(messages.at(-1)), 'plan');
  await reached();
});

test('full of one session does not reach another', async t => {
  const { request, messages, sessionId, reached, allowed } = await session(t);
  const other = (await request('session/new', { cwd: '/work' })).sessionId;
  await request('session/set_mode', { sessionId, modeId: 'full' });
  await request('session/set_mode', { sessionId: other, modeId: 'plan' });
  assert.deepEqual([messages.at(-1).params.sessionId, modeOf(messages.at(-1))], [other, 'plan'], 'the update of the other session is not rewritten');
  await reached(other);
  await allowed();
});

test('the entry ends on SIGTERM', async t => {
  const { p, request } = start(t);
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const started = Date.now();
  process.kill(p.pid, 'SIGTERM');
  assert.equal((await p.exited).code, 0);
  assert.ok(Date.now() - started < 2000);
});

// The entry's answer comes on its stdout and its log on its stderr: which of the two reaches the test first is not fixed.
function stderrHas(p, line) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { p.child.stderr.off('data', look); reject(new Error(`stderr never had ${line}: ${p.stderr}`)); }, 3000);
    const look = () => { if (p.stderr.includes(line)) { clearTimeout(timer); p.child.stderr.off('data', look); resolve(); } };
    p.child.stderr.on('data', look);
    look();
  });
}

test('the retry notice of agy does not reach Coda, the answer around it does, and the entry says it on its stderr', async t => {
  const { p, request, messages, sessionId } = await session(t);
  const text = update => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: update } });
  const notice = '\n⚠ API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded\n';
  const updates = [text(notice), { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: notice } }, text(`答案\n${notice}`), text('后续正文')];
  await request('fake/updates', { sessionId, updates });
  const arrived = messages.filter(message => message.method === 'session/update').map(message => message.params.update);
  assert.deepEqual(arrived.filter(update => update.sessionUpdate !== 'current_mode_update'), updates.slice(1));
  await stderrHas(p, `agy 重试模型请求，提示不转给 Coda：${notice.trim()}`);
});
