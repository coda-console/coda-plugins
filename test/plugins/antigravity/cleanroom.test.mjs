import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('../../../plugins/antigravity/agent/isolated-entry.mjs', import.meta.url));
const LAYER = fileURLToPath(new URL('cleanroom-layer.mjs', import.meta.url));
const ok = { protocolVersion: '2025-03-26', capabilities: { tools: {} } };
const listed = { workspace: [{ name: 'workspace__bash', inputSchema: { type: 'object' } }, { name: 'remote_exec', inputSchema: { type: 'object' } }],
  coda: [{ name: 'workflow_task', inputSchema: { type: 'object' } }] };

// The Core isolated entry, as Core starts it, with the clean room experiment set as `settings` (or a function of the layer, its digest and the relay) gives it (by default: on, the fake
// `layer agy-cleanroom` of cleanroom-layer.mjs in `mode`, a relay socket path), offered the sources `names` and its MCP callbacks
// answered from `lists` (a source's tools, or a function of how many times it was listed before giving them, or of an error), its
// environment with `env` added. `layerSha256` is the digest the settings expect of the layer (by default its actual one; a function gives it from that).
async function cleanroom(t, mode, { settings, layerSha256, cwd, names = ['workspace', 'coda'], lists = listed, env = {} } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agy-cleanroom-')));
  const directory = join(root, 'isolated'), state = join(root, 'state'), agy = join(root, 'agy'), layer = join(root, 'layer');
  await mkdir(directory, { mode: 0o700 });
  await mkdir(state);
  // Run directly, agy leaves a mark: the clean room never falls back to it.
  await writeFile(agy, `#!/bin/sh\ntouch '${root}/agy-ran'\n`);
  await writeFile(layer, `#!/bin/sh\nexec '${process.execPath}' '${LAYER}' ${mode} '${root}/record.json' "$@"\n`);
  await chmod(agy, 0o755);
  await chmod(layer, 0o755);
  const actual = createHash('sha256').update(await readFile(layer)).digest('hex');
  const calls = [], times = {}, starts = {};
  const mcp = createServer(async (request, response) => {
    const message = JSON.parse(await new Response(request).text());
    const server = request.url.split('/')[2] ?? 'workspace';
    if (message.id === undefined) return response.writeHead(202).end();
    let answer = { result: {} };
    // Each upstream session of a source is told apart by how many it started before it.
    if (message.method === 'initialize') answer = { result: ok }, starts[server] = (starts[server] ?? -1) + 1;
    if (message.method === 'tools/list') {
      const tools = lists[server], n = times[server] = (times[server] ?? -1) + 1;
      const given = await (typeof tools === 'function' ? tools(n) : tools);
      answer = Array.isArray(given) ? { result: { tools: given } } : given;
    }
    if (message.method === 'tools/call') {
      calls.push({ server, name: message.params.name, session: request.headers['mcp-session-id'] });
      answer = { result: { content: [{ type: 'text', text: `${server}:${message.params.name}` }] } };
    }
    response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `upstream-${server}-${starts[server]}` })
      .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...answer }));
  });
  mcp.listen(0, '127.0.0.1');
  await once(mcp, 'listening');
  const relay = join(root, 'relay.sock');
  const room = {}, children = [];
  let stderr = '', lines;
  // Started as Core starts it, and again as Core restarts it once it ended: the same controller, state and directories.
  const start = () => {
    const child = spawn(process.execPath, [ENTRY], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env,
      CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: `http://127.0.0.1:${mcp.address().port}/callback`, CODA_PLUGIN_STATE: state,
      CODA_TOOLS: JSON.stringify({ agy }), ...env,
      CODA_PLUGIN_SETTINGS: JSON.stringify((typeof settings === 'function' ? settings({ layer, actual, relay }) : settings) ?? { 'antigravity.cleanroom': true, 'antigravity.cleanroomLayer': layer,
        'antigravity.cleanroomLayerSha256': typeof layerSha256 === 'function' ? layerSha256(actual) : layerSha256 ?? actual, 'antigravity.cleanroomModelRelay': relay }) } });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const exited = once(child, 'close').then(([code, signal]) => ({ code, signal, stderr }));
    children.push({ child, exited });
    lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    Object.assign(room, { child, exited });
  };
  start();
  // Stopped as Core stops it, the entry has the fake layer wind up before the directories are removed.
  t.after(async () => {
    for (const { child, exited } of children) {
      child.kill('SIGTERM');
      await exited;
    }
    mcp.closeAllConnections();
    mcp.close();
    await rm(root, { recursive: true, force: true });
  });
  const send = message => room.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const next = async () => JSON.parse((await lines.next()).value);
  const initialize = () => {
    send({ id: 1, method: 'initialize', params: { protocolVersion: 1, _meta: { coda: { friendMcpNames: names } } } });
    return next();
  };
  const record = async () => JSON.parse(await readFile(join(root, 'record.json'), 'utf8'));
  const ran = () => stat(join(root, 'agy-ran')).then(() => true, () => false);
  const open = async () => {
    assert.equal((await initialize()).result.protocolVersion, 1);
    send({ id: 2, method: 'session/new', params: { cwd: '/elsewhere', mcpServers: [] } });
    return next();
  };
  return Object.assign(room, { root, directory, state, agy, layer, actual, relay, calls, send, next, initialize, open, record, ran, restart: start,
    parent: join(directory, 'cleanroom'), stderr: () => stderr });
}

// The entry stopped as Core stops it and waited for to be closed: what it wrote to stderr is then all there is.
const stopped = async room => {
  room.child.kill('SIGTERM');
  return (await room.exited).stderr;
};

const exists = path => stat(path).then(() => true, () => false);
// A wait for the tools (and a retry of the controller) longer than any test: what fails an opening is the event, never the clock.
const WAIT = { CODA_MCP_RETRY_BUDGET_MS: '3600000' };
// The records of a session's audit, by type: what the fake entry's own wind-up leaves (cleanroom-layer.mjs).
const audited = async home => (await readFile(join(home + '.audit', 'session', 'audit.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).type);

async function files(directory) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true }))
    if (entry.isFile()) found.push(join(entry.parentPath, entry.name));
  return found;
}

test('on, agy is started through the clean room entry with its digest worked out, and its MCP is the host endpoint over HTTP', { timeout: 30000 }, async t => {
  const room = await cleanroom(t, 'ok');
  const started = await room.initialize();
  assert.equal(started.id, 1);
  assert.equal(started.result.protocolVersion, 1);
  room.send({ id: 2, method: 'session/new', params: { cwd: '/elsewhere', mcpServers: [] } });
  const opened = await room.next();
  assert.equal(opened.id, 2);
  assert.ok(opened.result.sessionId);
  const record = await room.record();
  assert.equal(record.command, 'agy-cleanroom');
  assert.deepEqual(Object.keys(record.flags).sort(), ['-agy', '-home-parent', '-mcp-socket', '-model-relay', '-session', '-sha256']);
  assert.equal(record.flags['-agy'], room.agy);
  assert.equal(record.flags['-sha256'], record.sha256);
  assert.equal(record.flags['-home-parent'], room.parent);
  assert.equal(record.flags['-model-relay'], room.relay);
  assert.match(record.flags['-session'], /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.deepEqual(record.env, []);
  assert.deepEqual(record.sessionNew, { cwd: '/workspace/view/tmp', mcpServers: [] });
  // One HTTP server: the workspace's tools as they are, the named sources' under their name; none that was not granted.
  assert.equal(record.wellKnown, 405);
  assert.equal(record.initialize.result.serverInfo.name, 'coda');
  assert.equal(record.notice, 202);
  assert.deepEqual(record.tools, ['workspace__bash', 'coda__workflow_task']);
  assert.deepEqual(record.calls.map(call => call.result?.content[0].text ?? call.error.code), ['workspace:workspace__bash', 'coda:workflow_task', -32602]);
  // On the sessions of agy's listing (the first one of each source being that of the run's start).
  assert.deepEqual(room.calls, [{ server: 'workspace', name: 'workspace__bash', session: 'upstream-workspace-1' }, { server: 'coda', name: 'workflow_task', session: 'upstream-coda-1' }]);
  // Nothing on the host was configured to start an MCP process.
  for (const file of await files(room.directory)) assert.doesNotMatch(await readFile(file, 'utf8'), /"command"/, file);
  assert.equal(await room.ran(), false);
  room.child.kill('SIGTERM');
  assert.equal((await room.exited).code, 0);
  // Stopped, the entry winds the session up itself (its HOME cleaned up and audited, its audit whole) and keeps the audit.
  const home = join(room.parent, record.flags['-session']);
  assert.deepEqual(await audited(home), ['start', 'home-cleanup', 'end']);
  assert.equal(await exists(home), false);
  assert.equal(await exists(record.flags['-mcp-socket']), false);
});

test('on with no digest of the layer set, or one that is not the layer\'s, the session is unavailable with the reason, and neither the layer nor agy is started', { timeout: 30000 }, async t => {
  for (const [expected, reason] of [['', '未设置 Layer 摘要'], ['0'.repeat(64), 'Layer 摘要不符']]) {
    const room = await cleanroom(t, 'ok', { layerSha256: expected });
    const answer = await room.initialize();
    assert.equal(answer.error.message, `净室入口 layer 不可启动：${reason}`);
    assert.deepEqual(answer.error.data, { code: 'service_unavailable', effects: 'none' });
    const { stderr } = await room.exited;
    // What is logged is the layer's path and its actual digest, and nothing is started in its place.
    assert.ok(stderr.includes(`净室实验：${reason}（${room.layer}，SHA-256 ${room.actual}）`), stderr);
    await assert.rejects(stat(join(room.root, 'record.json')), { code: 'ENOENT' });
    assert.equal(await room.ran(), false);
  }
});

test('a layer set with a relative path is refused, though the directory the entry runs in has a file of that name: the file looked at is the one started', { timeout: 30000 }, async t => {
  const elsewhere = await mkdtemp(join(tmpdir(), 'agy-cwd-'));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  const room = await cleanroom(t, 'ok', { cwd: elsewhere, settings: ({ actual, relay }) => ({ 'antigravity.cleanroom': true, 'antigravity.cleanroomLayer': './layer',
    'antigravity.cleanroomLayerSha256': actual, 'antigravity.cleanroomModelRelay': relay }) });
  // The entry's own directory has the very file the digest is of; the layer it would start (in the HOME's parent) is not that one.
  await copyFile(room.layer, join(elsewhere, 'layer'));
  const answer = await room.initialize();
  assert.equal(answer.error.message, '净室入口 layer 不可启动：Layer 路径不是绝对路径');
  assert.deepEqual(answer.error.data, { code: 'service_unavailable', effects: 'none' });
  await room.exited;
  await assert.rejects(stat(join(room.root, 'record.json')), { code: 'ENOENT' });
  assert.equal(await room.ran(), false);
});

test('a layer that cannot be read is refused with that as the reason, and with no digest set the reason is that one', { timeout: 30000 }, async t => {
  for (const [layerSha256, reason] of [['f'.repeat(64), '净室入口 layer 不可启动：Layer 读取失败：ENOENT'], ['', '净室入口 layer 不可启动：未设置 Layer 摘要']]) {
    const room = await cleanroom(t, 'ok', { layerSha256, settings: ({ relay }) => ({ 'antigravity.cleanroom': true, 'antigravity.cleanroomLayer': '/nonexistent/layer',
      'antigravity.cleanroomLayerSha256': layerSha256, 'antigravity.cleanroomModelRelay': relay }) });
    const answer = await room.initialize();
    assert.equal(answer.error.message, reason);
    await room.exited;
    assert.equal(await room.ran(), false);
  }
});

test('a layer that is a FIFO with no writer is refused at once, not waited for, and so is an agy', { timeout: 10000 }, async t => {
  const { agyDigest } = await import('../../../plugins/antigravity/agent/cleanroom.mjs');
  const room = await cleanroom(t, 'ok', { settings: ({ relay }) => ({ 'antigravity.cleanroom': true, 'antigravity.cleanroomLayer': join(tmpdir(), 'agy-fifo-' + process.pid),
    'antigravity.cleanroomLayerSha256': 'f'.repeat(64), 'antigravity.cleanroomModelRelay': relay }) });
  const fifo = join(tmpdir(), 'agy-fifo-' + process.pid);
  execFileSync('mkfifo', [fifo]);
  t.after(() => rm(fifo, { force: true }));
  const answer = await room.initialize();
  assert.equal(answer.error.message, '净室入口 layer 不可启动：Layer 不是普通文件');
  await assert.rejects(agyDigest(fifo, join(room.root, 'cache.json')), { code: 'NOT_REGULAR' });
  await room.exited;
  assert.equal(await room.ran(), false);
});

test('a digest cache that cannot be written is logged and changes nothing: the layer whose digest is the one set is started', { timeout: 30000 }, async t => {
  const room = await cleanroom(t, 'ok', { env: { CODA_PLUGIN_STATE: '/nonexistent/state' } });
  assert.ok((await room.open()).result.sessionId);
  assert.equal((await room.record()).command, 'agy-cleanroom');
  const stderr = await stopped(room);
  assert.ok(stderr.includes('摘要缓存写入失败（/nonexistent/state/cleanroom-layer-sha256.json）'), stderr);
  assert.ok(stderr.includes('摘要缓存写入失败（/nonexistent/state/cleanroom-agy-sha256.json）'), stderr);
});

test('a cache that cannot be read or renamed over is logged only: the layer whose digest is the one set is started', { timeout: 30000 }, async t => {
  const room = await cleanroom(t, 'ok');
  // A directory where the cache file is: reading it fails, and so does the rename over it.
  for (const name of ['cleanroom-layer-sha256.json', 'cleanroom-agy-sha256.json']) await mkdir(join(room.state, name));
  assert.ok((await room.open()).result.sessionId);
  const stderr = await stopped(room);
  for (const name of ['cleanroom-layer-sha256.json', 'cleanroom-agy-sha256.json']) {
    assert.ok(stderr.includes(`摘要缓存读取失败（${join(room.state, name)}）`), stderr);
    assert.ok(stderr.includes(`摘要缓存写入失败（${join(room.state, name)}）`), stderr);
  }
});

test('a staged cache file that cannot be removed is logged only, and the digest is the one worked out', async t => {
  const { agyDigest } = await import('../../../plugins/antigravity/agent/cleanroom.mjs');
  const root = await mkdtemp(join(tmpdir(), 'agy-digest-staged-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agy = join(root, 'agy'), cache = join(root, 'cache.json');
  await writeFile(agy, 'one');
  const warned = t.mock.method(console, 'warn', () => {});
  // The rename fails with the staged file written, and then its removal fails as well.
  t.mock.method(fsPromises, 'rename', async () => { throw new Error('rename denied'); });
  t.mock.method(fsPromises, 'rm', async () => { throw new Error('remove denied'); });
  syncBuiltinESMExports();
  t.after(() => syncBuiltinESMExports());
  assert.equal(await agyDigest(agy, cache), createHash('sha256').update('one').digest('hex'));
  const said = warned.mock.calls.map(call => call.arguments[0]);
  assert.ok(said.some(line => line.startsWith(`净室实验：摘要缓存写入失败（${cache}）：rename denied`)), said.join('\n'));
  assert.ok(said.some(line => /^净室实验：摘要缓存暂存文件清理失败（.*cache\.json\.[0-9a-f-]+）：remove denied$/.test(line)), said.join('\n'));
});

test('a digest is not kept in the cache when the file changed while it was read', async t => {
  const { agyDigest } = await import('../../../plugins/antigravity/agent/cleanroom.mjs');
  const root = await mkdtemp(join(tmpdir(), 'agy-digest-changed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agy = join(root, 'agy'), cache = join(root, 'cache.json');
  await writeFile(agy, 'one');
  // The file is written over, its metadata with it, as it is being read.
  let read = 0;
  const open = fsPromises.open;
  t.mock.method(fsPromises, 'open', async (...args) => {
    const handle = await open(...args);
    const stream = handle.createReadStream.bind(handle);
    handle.createReadStream = options => {
      read++;
      writeFileSync(agy, 'two, longer');
      return stream(options);
    };
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => syncBuiltinESMExports());
  await agyDigest(agy, cache);
  assert.equal(read, 1);
  assert.deepEqual((await readdir(root)).sort(), ['agy']);
  // Read again with nothing changing under it, it is kept.
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(await agyDigest(agy, cache), createHash('sha256').update('two, longer').digest('hex'));
  assert.deepEqual((await readdir(root)).sort(), ['agy', 'cache.json']);
});

test('on with the digest of the layer set, in either case of hex digits, the layer is started as usual', { timeout: 30000 }, async t => {
  for (const layerSha256 of [actual => actual, actual => actual.toUpperCase()]) {
    const room = await cleanroom(t, 'ok', { layerSha256 });
    assert.ok((await room.open()).result.sessionId);
    assert.equal((await room.record()).command, 'agy-cleanroom');
  }
});

test('a clean room session, its HOME new each time, cannot be resumed: loadSession is not declared and session/load or session/resume is refused', { timeout: 30000 }, async t => {
  const room = await cleanroom(t, 'ok');
  const started = await room.initialize();
  // Neither in camel case nor in the snake case agy declares each capability in again.
  const { loadSession, load_session, sessionCapabilities, session_capabilities } = started.result.agentCapabilities;
  assert.deepEqual([loadSession, load_session], [false, false]);
  assert.deepEqual(sessionCapabilities, { close: {}, list: {} });
  assert.deepEqual(session_capabilities, { close: {}, list: {} });
  for (const [id, method] of [[2, 'session/load'], [3, 'session/resume']]) {
    room.send({ id, method, params: { sessionId: '8f3a2c1e-0b7d-4e5f-9a6b-1c2d3e4f5a6b', cwd: '/elsewhere', mcpServers: [] } });
    const answer = await room.next();
    assert.equal(answer.id, id);
    assert.match(answer.error.message, /净室会话不能恢复/);
  }
  assert.equal((await room.record()).sessionNew, undefined);
});

// Listed when the run starts, then, when agy lists the tools, gone or the whole source refused: the opening fails on that, not marked
// ready (the wait for the tools outlasts the test), and agy is refused the list too. The entry then ends, failed, for Core to start
// again; started again, with the whole list given, it opens a session.
for (const [what, coda] of [['missing from', []], ['refused (-32601) with the whole source of', { error: { code: -32601, message: 'Method not found' } }]]) {
  test(`a granted tool ${what} the list agy is given fails the opening at once, not marked ready, and ends the entry`, { timeout: 30000 }, async t => {
    const room = await cleanroom(t, 'ok', { env: WAIT, lists: { ...listed, coda: n => n === 1 ? coda : listed.coda } });
    const opened = await room.open();
    assert.equal(opened.id, 2);
    assert.deepEqual(opened.error.data, { code: 'service_unavailable', effects: 'none' });
    const ended = await Promise.race([room.exited, delay(10000, null)]);
    assert.ok(ended, 'the entry still runs');
    assert.notEqual(ended.code, 0);
    assert.equal((await room.record()).tools.code, -32603);
    room.restart();
    assert.ok((await room.open()).result.sessionId);
    assert.deepEqual((await room.record()).tools, ['workspace__bash', 'coda__workflow_task']);
  });
}

test('a listing that fails after the tools were given leaves their routes as they were', { timeout: 30000 }, async t => {
  // Listed at the start and for agy, then no more: the tool agy was given still goes where it went.
  const room = await cleanroom(t, 'refresh', { lists: { ...listed, coda: n => n < 2 ? listed.coda : [] } });
  assert.ok((await room.open()).result.sessionId);
  const { refresh, after } = await room.record();
  assert.equal(refresh.error.code, -32603);
  assert.equal(after.result.content[0].text, 'coda:workflow_task');
  assert.deepEqual(room.calls.at(-1), { server: 'coda', name: 'workflow_task', session: 'upstream-coda-1' });
});

// The MCP endpoint alone (cleanroom.mjs), in this process: the second listing is held until the connection agy asked it on is closed on
// the endpoint's side; its routes (the session of that listing) are then never used.
test('a listing agy drops before its answer is written leaves the routes as they were', async t => {
  const { serveMcp } = await import('../../../plugins/antigravity/agent/cleanroom.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'agy-mcp-'));
  const asked = Promise.withResolvers(), held = Promise.withResolvers(), forwarded = [];
  let listings = 0;
  const run = { workspaceTools: [], mcpTools: new Map([['coda', ['workflow_task']]]), toolListSent: Promise.withResolvers(),
    async discover(server, session) {
      const n = listings++;
      if (n === 1) { asked.resolve(); await held.promise; }
      Object.assign(session, { tools: listed.coda, headers: { 'mcp-session-id': `listing-${n}` } });
    },
    async forward(payload) {
      forwarded.push(JSON.parse(payload));
      return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, result: {} }) };
    } };
  const endpoint = await serveMcp(run, join(directory, 'mcp.sock'));
  t.after(() => { endpoint.close(); return rm(directory, { recursive: true, force: true }); });
  const connections = [];
  endpoint.server.on('connection', socket => connections.push(socket));
  const ask = body => {
    const req = request({ socketPath: endpoint.path, agent: false, method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json' } });
    req.end(JSON.stringify({ jsonrpc: '2.0', ...body }));
    return req;
  };
  const answered = async body => JSON.parse(await new Response((await once(ask(body), 'response'))[0]).text());
  assert.deepEqual((await answered({ id: 1, method: 'tools/list' })).result.tools.map(tool => tool.name), ['coda__workflow_task']);
  const dropped = ask({ id: 2, method: 'tools/list' }).on('error', () => {});
  await asked.promise;
  const connection = connections.at(-1);
  dropped.destroy();
  await once(connection, 'close');
  // The held listing ends (and its answer is tried) in this turn of the loop, before the call below is even connected.
  held.resolve();
  assert.deepEqual((await answered({ id: 3, method: 'tools/call', params: { name: 'coda__workflow_task', arguments: {} } })).result, {});
  assert.deepEqual(forwarded.map(({ server, headers }) => [server, headers['mcp-session-id']]), [['coda', 'listing-0']]);
});

test('tools whose merged names would be the same are refused with the name, the entry not started', { timeout: 30000 }, async t => {
  const room = await cleanroom(t, 'ok', { names: ['foo', 'foo__bar'], lists: { foo: [{ name: 'bar__baz', inputSchema: { type: 'object' } }],
    foo__bar: [{ name: 'baz', inputSchema: { type: 'object' } }] } });
  const answer = await room.initialize();
  assert.deepEqual(answer.error.data, { code: 'service_unavailable', effects: 'none' });
  assert.match(answer.error.message, /foo__bar__baz/);
  await room.exited;
  assert.equal(await exists(join(room.root, 'record.json')), false);
});

test('a refusal (126) answers initialize as unavailable with its reason, never starting agy otherwise, and removes no directory', { timeout: 30000 }, async t => {
  const room = await cleanroom(t, 'refuse');
  // Another session's directories under the same parent.
  await mkdir(join(room.parent, 'other'), { recursive: true, mode: 0o700 });
  await mkdir(join(room.parent, 'other.audit'), { mode: 0o700 });
  const answer = await room.initialize();
  assert.equal(answer.id, 1);
  assert.deepEqual(answer.error.data, { code: 'service_unavailable', effects: 'none' });
  assert.match(answer.error.message, /digest-mismatch/);
  assert.match(answer.error.message, /agy changed/);
  const { code } = await room.exited;
  assert.equal(code, 0);
  assert.equal(await room.ran(), false);
  const { flags } = await room.record();
  // What the entry left of its own (a cleanup of its that failed) stays too.
  assert.deepEqual((await readdir(room.parent)).sort(), [flags['-session'], flags['-session'] + '.audit', 'other', 'other.audit'].sort());
  assert.equal(flags['-home-parent'], room.parent);
});

test('a HOME the entry refuses as session-exists is left as it was', { timeout: 30000 }, async t => {
  const room = await cleanroom(t, 'exists');
  assert.match((await room.initialize()).error.message, /session-exists/);
  await room.exited;
  const { flags } = await room.record();
  assert.equal(await readFile(join(room.parent, flags['-session'], 'owner'), 'utf8'), 'another session');
});

test('an entry killed by a signal has nothing of its removed: what it leaves is collected by age, as audits are', { timeout: 30000 }, async t => {
  const room = await cleanroom(t, 'killed');
  assert.match((await room.open()).error.message, /SIGKILL/);
  await room.exited;
  const home = join(room.parent, (await room.record()).flags['-session']);
  assert.equal(await exists(home), true);
  assert.equal(await exists(home + '.audit'), true);
});

test('a failure after initialize (125), as a session opens or a prompt runs, answers what was asked with its reason', { timeout: 30000 }, async t => {
  const opening = await cleanroom(t, 'fail-open');
  const refused = await opening.open();
  assert.equal(refused.id, 2);
  assert.equal(refused.error.message, '净室会话失败：layer: guest load failed');
  assert.deepEqual(refused.error.data, { code: 'service_unavailable', effects: 'none' });
  const prompting = await cleanroom(t, 'fail-prompt');
  const { result: { sessionId } } = await prompting.open();
  prompting.send({ id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'hi' }] } });
  const ended = await prompting.next();
  assert.equal(ended.id, 3);
  assert.equal(ended.error.message, '净室会话失败：layer: guest load failed');
  assert.equal(ended.error.data._meta.coda.failure.kind, 'session_ended');
  assert.equal(await opening.ran() || await prompting.ran(), false);
});

// openRun (friend-runtime.mjs) alone, in this process, the entry and agy being pipes it is given: agy answers the opening, then, before
// the run's wait after the tools ends, the tools are listed and the entry is gone with a failure (as cleanroom.mjs records it as it ends).
test('an opening agy answered is answered with the failure of an entry that ended before its tools were ready, not as opened', async t => {
  const { openRun } = await import('../../../plugins/antigravity/friend-runtime.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'agy-run-'));
  const stdin = new PassThrough(), stdout = new PassThrough(), closed = Promise.withResolvers(), stop = new AbortController();
  let run;
  const native = await openRun({ directory, stop, signal: stop.signal, core: true, cleanroom: {}, remember: given => { run = given; },
    launch: async given => Object.assign(given, { child: { stdin, stdout }, closed: closed.promise }),
    async forward(payload) {
      const message = JSON.parse(JSON.parse(payload).body);
      if (message.id === undefined) return { status: 202, headers: {}, body: '' };
      const result = message.method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: listed.coda };
      return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) };
    } });
  t.after(async () => {
    stop.abort();
    closed.resolve({ code: 125, signal: null });
    await native.done;
    await rm(directory, { recursive: true, force: true });
  });
  const agy = createInterface({ input: stdin })[Symbol.asyncIterator]();
  const asked = async () => JSON.parse((await agy.next()).value);
  const say = message => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const next = async () => (await native.output.next()).value;
  const started = native.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, _meta: { coda: { friendMcpNames: ['coda'] } } } });
  say({ id: (await asked()).id, result: { protocolVersion: 1, agentCapabilities: {} } });
  await started;
  assert.equal((await next()).id, 1);
  const opening = native.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: {} });
  say({ id: (await asked()).id, result: { sessionId: 'agy-session' } });
  run.toolListSent.resolve();
  run.failure = '净室会话失败：layer: guest load failed';
  stdout.end();
  closed.resolve({ code: 125, signal: null });
  const opened = await next();
  assert.equal(opened.id, 2);
  assert.equal(opened.error?.message, '净室会话失败：layer: guest load failed');
  assert.deepEqual(opened.error.data, { code: 'service_unavailable', effects: 'none' });
  await opening;
});

// openRun alone, as above, offered no source: `end` has the entry exit with `code` (and the failure cleanroom.mjs records for it), and
// `rest` reads what openRun says from then on (and how it ended, if by an error).
async function piped(t, wrap = stdin => stdin) {
  const { openRun } = await import('../../../plugins/antigravity/friend-runtime.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'agy-run-'));
  const stdin = wrap(new PassThrough()), stdout = new PassThrough(), closed = Promise.withResolvers(), stop = new AbortController();
  let run;
  stdin.on('error', () => {});
  const native = await openRun({ directory, stop, signal: stop.signal, core: true, cleanroom: {}, remember: given => { run = given; },
    launch: async given => Object.assign(given, { child: { stdin, stdout }, closed: closed.promise }),
    forward: async () => { throw new Error('no source was offered'); } });
  t.after(async () => {
    stop.abort();
    closed.resolve({ code: 125, signal: null });
    await native.done;
    await rm(directory, { recursive: true, force: true });
  });
  const agy = createInterface({ input: stdin })[Symbol.asyncIterator]();
  return {
    native, cut: false,
    asked: async () => JSON.parse((await agy.next()).value),
    say: message => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'),
    next: async () => (await native.output.next()).value,
    initialize: () => native.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, _meta: { coda: { friendMcpNames: [] } } } }),
    end(code, failure) {
      run.failure = failure;
      stdout.end();
      closed.resolve({ code, signal: null });
    },
    async rest() {
      const frames = [];
      try { for await (const frame of native.output) frames.push(frame); } catch (error) { return { frames, error }; }
      return { frames };
    },
  };
}

const FAILED = '净室会话失败：layer: guest load failed', UNAVAILABLE = { code: 'service_unavailable', effects: 'none' };

test('an initialize agy answered with an error is not answered again as the entry then fails (125)', async t => {
  const pipe = await piped(t);
  const started = pipe.initialize();
  pipe.say({ id: (await pipe.asked()).id, error: { code: -32603, message: 'agy refused' } });
  await started;
  pipe.end(125, FAILED);
  const { frames } = await pipe.rest();
  assert.deepEqual(frames.map(frame => [frame.id, frame.error?.message]), [[1, 'agy refused']]);
});

test('a session/set_config_option agy has not answered is answered with the failure of an entry that ended (125)', async t => {
  const pipe = await piped(t);
  const started = pipe.initialize();
  pipe.say({ id: (await pipe.asked()).id, result: { protocolVersion: 1, agentCapabilities: {} } });
  await started;
  assert.equal((await pipe.next()).id, 1);
  const opening = pipe.native.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: {} });
  pipe.say({ id: (await pipe.asked()).id, result: { sessionId: 'agy-session', configOptions: [{ id: 'model', category: 'model', type: 'select' }] } });
  await opening;
  assert.equal((await pipe.next()).result.sessionId, 'agy-session');
  const setting = pipe.native.send({ jsonrpc: '2.0', id: 3, method: 'session/set_config_option', params: { sessionId: 'agy-session', configId: 'model', value: 'other' } });
  assert.equal((await pipe.asked()).method, 'session/set_config_option');
  await setting;
  pipe.end(125, FAILED);
  const { frames } = await pipe.rest();
  assert.deepEqual(frames.map(frame => [frame.id, frame.error?.message, frame.error?.data]), [[3, FAILED, UNAVAILABLE]]);
});

test('an initialize agy has not answered is answered once as the entry ends, even with exit code 0', async t => {
  const pipe = await piped(t);
  const started = pipe.initialize();
  await pipe.asked();
  await started;
  pipe.end(0, null);
  const { frames } = await pipe.rest();
  assert.deepEqual(frames.map(frame => [frame.id, frame.error?.message, frame.error?.data]), [[1, '净室会话失败：退出码 0', UNAVAILABLE]]);
});

// A write to an entry whose input is closed (EPIPE) fails nothing by itself: what was asked is answered with why as the entry ends.
async function broken(t) {
  const pipe = await piped(t, stdin => Object.assign(stdin, { write(data, encoding, done) {
    if (!pipe.cut) return Writable.prototype.write.call(this, data, encoding, done);
    (typeof encoding === 'function' ? encoding : done)(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    return false;
  } }));
  const started = pipe.initialize();
  pipe.say({ id: (await pipe.asked()).id, result: { protocolVersion: 1, agentCapabilities: {} } });
  await started;
  assert.equal((await pipe.next()).id, 1);
  const opening = pipe.native.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: {} });
  pipe.say({ id: (await pipe.asked()).id, result: { sessionId: 'agy-session', configOptions: [{ id: 'model', category: 'model', type: 'select' }] } });
  await opening;
  assert.equal((await pipe.next()).result.sessionId, 'agy-session');
  pipe.cut = true;
  return pipe;
}

test('a session/set_config_option written to an entry that is gone (EPIPE) is answered with the failure of the entry that ended', async t => {
  const pipe = await broken(t);
  await pipe.native.send({ jsonrpc: '2.0', id: 3, method: 'session/set_config_option', params: { sessionId: 'agy-session', configId: 'model', value: 'other' } });
  pipe.end(125, FAILED);
  const { frames } = await pipe.rest();
  assert.deepEqual(frames.map(frame => [frame.id, frame.error?.message, frame.error?.data]), [[3, FAILED, UNAVAILABLE]]);
});

test('a session/prompt written to an entry that is gone (EPIPE) is answered as its session ended, and later writes fail no differently', async t => {
  const pipe = await broken(t);
  const prompt = id => pipe.native.send({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: 'agy-session', prompt: [{ type: 'text', text: 'hi' }] } });
  await prompt(3);
  await prompt(4);
  pipe.end(125, FAILED);
  const { frames } = await pipe.rest();
  assert.deepEqual(frames.map(frame => [frame.id, frame.error?.message, frame.error?.data?._meta?.coda?.failure?.kind]),
    [[3, FAILED, 'session_ended'], [4, FAILED, 'session_ended']]);
});

test('an entry that closed its input and stays running is ended within the time given: what was asked of it is answered with an error', { timeout: 30000 }, async t => {
  const room = await cleanroom(t, 'close-stdin');
  const { result: { sessionId } } = await room.open();
  const began = performance.now();
  room.send({ id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'hi' }] } });
  // Not left waiting on an entry that no longer reads: well within the time it is given to wind its session up, to be killed past it.
  const ended = await Promise.race([room.next(), delay(8000, undefined, { ref: false }).then(() => assert.fail('the prompt was not answered within 8 s'))]);
  assert.ok(performance.now() - began < 8000);
  assert.equal(ended.id, 3);
  assert.match(ended.error.message, /^净室会话失败/);
  assert.equal(ended.error.data._meta.coda.failure.kind, 'session_ended');
});

test('an entry that exited while a process of its own holds its stderr open is settled at its exit: what was asked of it is answered with an error', { timeout: 30000 }, async t => {
  // The entry's input is closed (EPIPE), it is ended and exits (125); its stderr is held open for 5 s, past what is waited for here.
  const room = await cleanroom(t, 'close-stdin-held');
  const { result: { sessionId } } = await room.open();
  room.send({ id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'hi' }] } });
  const ended = await Promise.race([room.next(), delay(3000, undefined, { ref: false }).then(() => assert.fail('the prompt was not answered within 3 s'))]);
  assert.equal(ended.id, 3);
  assert.match(ended.error.message, /^净室会话失败/);
  assert.equal(ended.error.data._meta.coda.failure.kind, 'session_ended');
});

test('a failure (125) after agy answered an opening whose tools it has not listed ends the wait for them and answers with its reason', { timeout: 30000 }, async t => {
  const room = await cleanroom(t, 'fail-unlisted', { env: WAIT });
  const opened = await room.open();
  assert.equal(opened.id, 2);
  assert.equal(opened.error.message, '净室会话失败：layer: guest load failed');
  assert.deepEqual(opened.error.data, { code: 'service_unavailable', effects: 'none' });
});

test('an entry that exits 0 by itself before its session is open fails the opening at once with that reason, not as one that opened', { timeout: 30000 }, async t => {
  // A wait for the tools short enough to end the test with the old answer (the tools not ready), where it would be one only the clock ends.
  const room = await cleanroom(t, 'exit-unlisted', { env: { CODA_MCP_RETRY_BUDGET_MS: '3000' } });
  const opened = await room.open();
  assert.equal(opened.id, 2);
  assert.equal(opened.result, undefined);
  assert.equal(opened.error.message, '净室入口在会话就绪前退出：退出码 0');
  assert.deepEqual(opened.error.data, { code: 'service_unavailable', effects: 'none' });
});

test('an entry that exits 0 right after answering an opening, its stderr held open past the wait for the tools, fails it, never opened', { timeout: 30000 }, async t => {
  const room = await cleanroom(t, 'exit-held');
  const opened = await room.open();
  assert.equal(opened.id, 2);
  assert.equal(opened.result, undefined);
  assert.equal(opened.error.message, '净室入口在会话就绪前退出：退出码 0');
  assert.deepEqual(opened.error.data, { code: 'service_unavailable', effects: 'none' });
});

test('on with no layer set, or one that cannot be run, the session is unavailable and agy is not started', { timeout: 30000 }, async t => {
  for (const settings of [{ 'antigravity.cleanroom': true, 'antigravity.cleanroomModelRelay': '/tmp/relay.sock' },
    { 'antigravity.cleanroom': true, 'antigravity.cleanroomLayer': '/nonexistent/layer', 'antigravity.cleanroomModelRelay': '/tmp/relay.sock' }]) {
    const room = await cleanroom(t, 'ok', { settings });
    const answer = await room.initialize();
    assert.deepEqual(answer.error.data, { code: 'service_unavailable', effects: 'none' });
    assert.match(answer.error.message, /layer/);
    if (!settings['antigravity.cleanroomLayer']) assert.equal(answer.error.message, '净室入口 layer 不可启动：未设置 Layer 路径');
    await room.exited;
    assert.equal(await room.ran(), false);
  }
});

test('the digest of agy is worked out again only when its size or mtime changed', async t => {
  const { agyDigest } = await import('../../../plugins/antigravity/agent/cleanroom.mjs');
  const root = await mkdtemp(join(tmpdir(), 'agy-digest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agy = join(root, 'agy'), cache = join(root, 'cache.json');
  const sha = text => createHash('sha256').update(text).digest('hex');
  await writeFile(agy, 'one');
  assert.equal(await agyDigest(agy, cache), sha('one'));
  // Unchanged: the cached digest is taken as it is, the file not read again.
  const cached = JSON.parse(await readFile(cache, 'utf8'));
  await writeFile(cache, JSON.stringify({ ...cached, sha256: 'f'.repeat(64) }));
  assert.equal(await agyDigest(agy, cache), 'f'.repeat(64));
  // Same size, another mtime: worked out again.
  await writeFile(agy, 'two');
  await utimes(agy, new Date(), new Date(Date.now() + 5000));
  assert.equal(await agyDigest(agy, cache), sha('two'));
  // Another size.
  await writeFile(agy, 'three');
  assert.equal(await agyDigest(agy, cache), sha('three'));
});

test('the digest of agy is worked out again when its inode or ctime changed, its path, size and mtime as they were', async t => {
  const { agyDigest } = await import('../../../plugins/antigravity/agent/cleanroom.mjs');
  const root = await mkdtemp(join(tmpdir(), 'agy-digest-same-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agy = join(root, 'agy'), cache = join(root, 'cache.json'), then = new Date('2026-01-01T00:00:00Z');
  const sha = text => createHash('sha256').update(text).digest('hex');
  await writeFile(agy, 'one');
  await utimes(agy, then, then);
  assert.equal(await agyDigest(agy, cache), sha('one'));
  // Written over in place, its mtime put back: the same inode, another ctime.
  const { ino } = await stat(agy);
  await writeFile(agy, 'two');
  await utimes(agy, then, then);
  assert.equal((await stat(agy)).ino, ino);
  assert.equal(await agyDigest(agy, cache), sha('two'));
  // Replaced by another file of the same size and mtime, renamed over it: another inode.
  await writeFile(join(root, 'new'), 'six');
  await utimes(join(root, 'new'), then, then);
  await rename(join(root, 'new'), agy);
  assert.notEqual((await stat(agy)).ino, ino);
  assert.equal(await agyDigest(agy, cache), sha('six'));
});

test('the verified list is what the release gate wrote: an agy is verified by its whole-file SHA-256 alone', async () => {
  const { gateVerified } = await import('../../../plugins/antigravity/agent/cleanroom.mjs');
  const { agy } = JSON.parse(await readFile(new URL('../../../plugins/antigravity/cleanroom-verified.json', import.meta.url), 'utf8'));
  assert.ok(Array.isArray(agy));
  for (const entry of agy) {
    assert.deepEqual(Object.keys(entry).sort(), ['sha256', 'version']);
    assert.match(entry.version, /^\d+\.\d+\.\d+$/);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
    assert.equal(await gateVerified('/listed/agy', entry.sha256), true);
  }
  assert.equal(await gateVerified('/other/agy', '0'.repeat(64)), false);
});

test('an agy the gate did not verify starts as usual, and the entry logs that it was not verified', { timeout: 30000 }, async t => {
  const room = await cleanroom(t, 'ok');
  const opened = await room.open();
  assert.ok(opened.result.sessionId);
  const { sha256 } = await room.record();
  const stderr = await stopped(room);
  assert.ok(stderr.includes(`净室实验：agy 版本未经门禁验证（${room.agy}，SHA-256 ${sha256}）`), stderr);
});

test('the readiness probe and a launch refreshing the digest cache together never read it half written', async t => {
  const { agyDigest } = await import('../../../plugins/antigravity/agent/cleanroom.mjs');
  const root = await mkdtemp(join(tmpdir(), 'agy-digest-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, 'cleanroom-agy-sha256.json');
  const sha = text => createHash('sha256').update(text).digest('hex');
  // Each side has the cache written for the other's agy each time it looks, so both work the digest out again and write the cache
  // over and over, the one reading while the other writes.
  const side = async name => {
    const agy = join(root, name);
    await writeFile(agy, name.repeat(1000));
    for (let n = 0; n < 300; n++) assert.equal(await agyDigest(agy, cache), sha(name.repeat(1000)));
  };
  await Promise.all([side('readiness'), side('launch')]);
  assert.match(JSON.parse(await readFile(cache, 'utf8')).sha256, /^[0-9a-f]{64}$/);
  // No temporary file of a write is left beside it.
  assert.deepEqual((await readdir(root)).sort(), ['cleanroom-agy-sha256.json', 'launch', 'readiness']);
});

test('a digest cache damaged (not parsed, or not in the form written) is logged as one that cannot be read, and is a miss: the digest is worked out again', async t => {
  const { agyDigest } = await import('../../../plugins/antigravity/agent/cleanroom.mjs');
  const root = await mkdtemp(join(tmpdir(), 'agy-digest-damaged-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agy = join(root, 'agy'), cache = join(root, 'cache.json');
  await writeFile(agy, 'one');
  const sha256 = createHash('sha256').update('one').digest('hex');
  const { size, mtimeMs, ino, ctimeMs } = await stat(agy);
  const metadata = { path: agy, size, mtimeMs, ino, ctimeMs };
  const warned = t.mock.method(console, 'warn', () => {});
  const said = () => warned.mock.calls.map(call => call.arguments[0]).filter(line => line.startsWith(`净室实验：摘要缓存读取失败（${cache}）：`));
  for (const [torn, reason] of [['', /JSON/], ['{"path":', /JSON/], ['not json', /JSON/], ['null', /格式不对/], ['[]', /格式不对/],
    ['{}', /格式不对/], [JSON.stringify({ ...metadata, size: 'big', sha256 }), /格式不对/],
    // Its metadata are the file's, so a digest that is none would be taken for the file's, and refuse a layer set right.
    [JSON.stringify({ ...metadata, sha256: 'not a digest' }), /格式不对/],
    // An array of one digest is taken for a string by a pattern: what a hit returns would be the array, and refuse a layer set right.
    [JSON.stringify({ ...metadata, sha256: [sha256] }), /格式不对/]]) {
    warned.mock.resetCalls();
    await writeFile(cache, torn);
    assert.equal(await agyDigest(agy, cache), sha256, torn);
    assert.equal(said().length, 1, `${torn}: ${said()}`);
    assert.match(said()[0], reason);
    assert.deepEqual(JSON.parse(await readFile(cache, 'utf8')), { ...metadata, sha256 });
  }
  // A cache that is not there, one for another file and a good one say nothing.
  warned.mock.resetCalls();
  await rm(cache);
  assert.equal(await agyDigest(agy, cache), sha256);
  await writeFile(cache, JSON.stringify({ ...metadata, path: '/other/agy', sha256: 'f'.repeat(64) }));
  assert.equal(await agyDigest(agy, cache), sha256);
  assert.equal(await agyDigest(agy, cache), sha256);
  assert.deepEqual(said(), []);
});

test('a digest cache that cannot be parsed is a miss: the digest is worked out again and the cache written whole', async t => {
  const { agyDigest } = await import('../../../plugins/antigravity/agent/cleanroom.mjs');
  const root = await mkdtemp(join(tmpdir(), 'agy-digest-torn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agy = join(root, 'agy'), cache = join(root, 'cache.json');
  await writeFile(agy, 'one');
  for (const torn of ['', '{"path":', 'not json']) {
    await writeFile(cache, torn);
    assert.equal(await agyDigest(agy, cache), createHash('sha256').update('one').digest('hex'));
    assert.equal(JSON.parse(await readFile(cache, 'utf8')).path, agy);
  }
});
