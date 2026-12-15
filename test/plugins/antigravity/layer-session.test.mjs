// agy lent through agent-layer, for real: a signed HVF `layer` (CODA_TEST_AGY_LAYER, agent-layer's `make release` artifact)
// runs the original agy (CODA_TEST_AGY, default ~/.local/bin/agy). No model request leaves the machine: Gemini API key mode is
// answered by a fake upstream here, and the login mode's Google hosts are wired to a local HTTPS sink.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { credentialBridge } from '../../../plugins/antigravity/agent/credential-bridge.mjs';
import { fileDigest, layerExit, layerPolicy, startLayer } from '../../../plugins/antigravity/agent/layer.mjs';
import { activate, deactivate, openRun } from '../../../plugins/antigravity/friend-runtime.mjs';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { FILES_SERVER, fakeProject, forwardTo } from './fake-project-files.mjs';

const LAYER = process.env.CODA_TEST_AGY_LAYER;
const AGY = process.env.CODA_TEST_AGY ?? join(homedir(), '.local/bin/agy');
const skip = !LAYER ? 'CODA_TEST_AGY_LAYER 未设置（指向带 Hypervisor 授权的 agent-layer 构建）'
  : !existsSync(AGY) ? `没有 ${AGY}` : process.platform !== 'darwin' || process.arch !== 'arm64' ? '只在 Apple Silicon 上运行' : false;
const exec = promisify(execFile);
const SLOW = 'Take your time before answering.';
// A token in agy's file format (as agent-layer's tests/guest_agy.py fakes it) whose values no service knows.
const fakeToken = () => {
  const access = 'ya29.coda-fake-' + randomBytes(24).toString('hex'), refresh = '1//coda-fake-' + randomBytes(24).toString('hex');
  const expiry = new Date(Date.now() + 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');
  return { access, refresh, text: JSON.stringify({ auth_method: 'consumer', token: { access_token: access, token_type: 'Bearer', refresh_token: refresh, expiry } }) };
};

// The policy as it is lent: any TCP target agy dials goes direct, none listed; a target a profile redirects is listed for its
// upstream. With the project machine's files, agy works in the mount and the `exec` rules (no `why` of theirs) send its
// commands there, refusing the keychain probe; without them, forks are refused as before.
test('the policy: outbound TCP direct by default, commands to the project machine only with its workspace', () => {
  const sha256 = 'a'.repeat(64);
  const plain = layerPolicy({ agy: '/agy', sha256 });
  assert.equal(plain.policy.guest.tcpDefault, 'direct');
  assert.ok(!Object.hasOwn(plain.policy.guest, 'tcp') && !JSON.stringify(plain.policy).includes('googleapis'));
  assert.deepEqual(plain.tcp, {});
  assert.equal(plain.policy.guest.refuseFork, true);
  assert.ok(!Object.hasOwn(plain.policy.guest, 'exec') && !plain.policy.guest.env.some(line => line.startsWith('PATH=')));
  const redirected = layerPolicy({ agy: '/agy', sha256, profile: { tcp: { 'model.test:80': '127.0.0.1:1' } } });
  assert.deepEqual(redirected.policy.guest.tcp, ['model.test:80']);
  const { guest, directories } = layerPolicy({ agy: '/agy', sha256, mount: true }).policy;
  assert.ok(!Object.hasOwn(guest, 'refuseFork') && directories.includes('ws'));
  assert.deepEqual(guest.mount, { path: '/workspace/view/ws', provider: 'workspace' });
  assert.ok(!JSON.stringify(guest.exec).includes('why'));
  assert.deepEqual(guest.exec.rules[0], { path: '/usr/bin/security', action: 'refuse', errno: 'EAGAIN' });
  assert.deepEqual(guest.exec.default, { action: 'provider' });
  assert.deepEqual(guest.exec.env, { inherit: ['TERM', 'LANG', 'PAGER', 'GIT_PAGER'] });
  assert.ok(guest.env.includes('PATH=/bin:/usr/bin'));
  // Memory and budgets for a long session: within what an HVF Layer allows (agent-layer 12cfd0a, README 会话预算), each enough
  // for a hundred turns of its reference use (a command of about 3 MB each turn: some 30,000 calls, 13,000 exits, 2,500 of event
  // work and 3 MB through pipes a turn); their reasons (`limits`) stay in the template.
  for (const { policy } of [plain, redirected, layerPolicy({ agy: '/agy', sha256, mount: true })]) {
    const { anonMiB, hardware, eventWork, pipeMiB, stdioMiB } = policy.guest;
    assert.equal(anonMiB, 512);
    assert.ok(hardware.calls <= 2 ** 31 && hardware.calls >= 100 * 30_000, hardware.calls);
    assert.ok(hardware.exits <= 2 ** 32 && hardware.exits >= 100 * 13_000, hardware.exits);
    assert.ok(eventWork <= 2 ** 30 && eventWork >= 100 * 2500, eventWork);
    assert.ok(pipeMiB <= 65536 && pipeMiB >= 100 * 3, pipeMiB);
    assert.equal(stdioMiB, 1024);
    assert.ok(!JSON.stringify(policy).includes('limits'));
  }
});

const listen = async server => { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return server.address().port; };

// generateContent and streamGenerateContent with the given key, answering "OK"; a request whose new turn says SLOW is held until
// agy drops it. Each request is recorded with the number of turns it carries.
async function fakeGemini(t, key) {
  const exchanges = [], slow = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fake');
    const body = JSON.parse(await text(request));
    // What was said since the model last answered: the prompt, and any notice agy adds after it.
    const contents = body.contents ?? [], since = contents.findLastIndex(content => content.role === 'model') + 1;
    const said = contents.slice(since).flatMap(content => content.parts ?? []).map(part => part.text ?? '').join('\n');
    const method = url.pathname.split(':').pop();
    exchanges.push({ method, key: request.headers['x-goog-api-key'] ?? url.searchParams.get('key'), turns: body.contents?.length ?? 0, said });
    if (said.includes(SLOW)) { slow.resolve(); return; }
    const answer = { candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: 'fake' };
    if (method === 'generateContent') return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    if (url.searchParams.get('alt') === 'sse')
      return response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(answer)}\r\n\r\n`);
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([answer]));
  });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port, exchanges, slow: slow.promise };
}

// An ACP client of one lent session over openRun, as the Core entry drives it, its project machine a fake one with its provider
// tools (`initialize` names them with PROVIDER).
async function lend(t, directory, { profile, login, path = LAYER, agy = AGY }) {
  const stop = new AbortController(), layer = { path, sha256: await fileDigest(path) };
  const project = await fakeProject(t);
  const native = await openRun({ directory, stop, signal: stop.signal, core: true, layer: true, forward: forwardTo(project.url),
    executable: async () => agy, launch: (run, options) => startLayer(run, { ...options, layer, login, profile }) });
  const seen = [], asked = new Map();
  const pump = (async () => {
    for await (const message of native.output) {
      seen.push(message);
      if (!message.method && asked.has(message.id)) asked.get(message.id).resolve(message);
    }
    for (const waiting of asked.values()) waiting.reject(new Error('会话结束前没有回答'));
  })();
  let id = 0;
  const ask = (method, params) => {
    const waiting = Promise.withResolvers();
    asked.set(++id, waiting);
    native.send({ jsonrpc: '2.0', id, method, params }).catch(error => waiting.resolve({ id, error: { message: error.message } }));
    return waiting.promise;
  };
  const close = async () => { stop.abort(); await native.done; await pump.catch(() => {}); };
  t.after(close);
  return { ask, close, seen, send: message => native.send(message) };
}

const PROVIDER = { providerMcpNames: [FILES_SERVER] };
const result = message => { assert.ok(message.result, JSON.stringify(message.error)); return message.result; };
const reply = (seen, sessionId) => seen.filter(message => message.params?.sessionId === sessionId
  && message.params.update?.sessionUpdate === 'agent_message_chunk').map(message => message.params.update.content.text).join('');

async function audits(directory) {
  const root = join(directory, 'layer');
  return Promise.all((await readdir(root)).sort().map(async name =>
    JSON.parse((await exec(LAYER, ['verify', join(root, name, 'state')])).stdout)));
}

// Every file under `root` whose bytes hold `secret`.
async function holding(root, secret) {
  const found = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && (await readFile(path)).includes(secret)) found.push(path);
  }
  return found;
}

test('Layer exits map to explicit ACP errors', () => {
  assert.deepEqual(layerExit({ code: 0, signal: null }),
    { code: -32603, message: 'Antigravity 已退出，没有应答这个请求', data: { layer: { exit: 0, signal: null } } });
  assert.deepEqual(layerExit({ code: 125, signal: null }),
    { code: -32603, message: 'Layer 会话失败', data: { layer: { exit: 125, signal: null, state: 'failed' } } });
  assert.deepEqual(layerExit({ code: 75, signal: null }),
    { code: -32603, message: 'Layer 会话已挂起', data: { layer: { exit: 75, signal: null, state: 'suspended' } } });
  assert.equal(layerExit({ code: null, signal: 'SIGKILL' }).message, 'Layer 会话被信号 SIGKILL 结束');
  assert.equal(layerExit({ code: 2, signal: null }).message, 'Antigravity 在 Layer 内以 2 退出');
});

test('the credential bridge serves a Layer guest on demand, nothing of it on disk', { skip }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const secret = 'bridge-' + randomBytes(16).toString('hex'), record = randomUUID();
  let reads = 0;
  const bridge = await credentialBridge(join(root, 'c'), new Map([[record, { id: 'agy-token', version: 'v1', read: async () => { reads++; return secret; } }]]));
  t.after(() => bridge.close());
  const cat = '/bin/cat', policy = join(root, 'policy.json');
  await writeFile(policy, JSON.stringify({ guest: { argv: [cat, 'home/token'], sha256: await fileDigest(cat), random: true,
    hardware: { calls: 100_000, exits: 100_000 }, credentials: { 'home/token': { id: 'agy-token', version: 'v1' } } }, directories: ['home'] }));
  const { stdout } = await exec(LAYER, ['guest', '-hardware', '-policy', policy, '-state', join(root, 'state'), '-timeout', '10s',
    '-credential-socket', bridge.path, '-credential', 'agy-token=' + record]);
  assert.equal(stdout, secret);
  assert.equal(reads, 1);
  assert.equal(JSON.parse((await exec(LAYER, ['verify', join(root, 'state')])).stdout).status, 'success');
  assert.deepEqual(await holding(root, secret), []);
});

test('Gemini API key mode: initialize, a new session, two turns, the session loaded again, a cancel, the end and verify', { skip, timeout: 300_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agy-layer-session-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = 'fake-key-' + randomBytes(8).toString('hex');
  const fake = await fakeGemini(t, key);
  const roots = join(directory, '..', `${directory.split('/').pop()}-roots.pem`);
  await writeFile(roots, '');
  t.after(() => rm(roots, { force: true }));
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
  const profile = { settings: { modelProvider: 'gemini' }, tlsRoots: roots,
    env: [`GEMINI_API_KEY=${key}`, 'GOOGLE_GEMINI_BASE_URL=http://model.layer.test:8080/gemini'],
    tcp: { 'model.layer.test:8080': `127.0.0.1:${fake.port}` } };
  const login = async () => fakeToken().text;

  const first = await lend(t, directory, { profile, login });
  const init = result(await first.ask('initialize', { protocolVersion: 1, clientCapabilities: {}, _meta: { coda: { friendMcpNames: ['workspace', 'coda'], ...PROVIDER } } }));
  assert.equal(init.agentCapabilities.loadSession, true);
  const opened = result(await first.ask('session/new', { cwd: '/project', mcpServers: [] }));
  const { sessionId } = opened;
  assert.deepEqual(opened._meta.coda.friendMcpNames, []);
  for (const words of ['Reply with exactly OK.', 'Reply with exactly OK again.'])
    assert.equal(result(await first.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: words }] })).stopReason, 'end_turn');
  assert.match(reply(first.seen, sessionId), /OK/);
  await first.close();

  const second = await lend(t, directory, { profile, login });
  result(await second.ask('initialize', { protocolVersion: 1, clientCapabilities: {}, _meta: { coda: PROVIDER } }));
  result(await second.ask('session/load', { sessionId, cwd: '/project', mcpServers: [] }));
  const before = fake.exchanges.length;
  assert.equal(result(await second.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'And once more: OK.' }] })).stopReason, 'end_turn');
  // The turn after the load carries the two turns before it.
  const main = fake.exchanges.slice(before).filter(exchange => exchange.said.includes('once more'));
  assert.ok(main.length && main.every(exchange => exchange.turns >= 5), JSON.stringify(fake.exchanges.slice(before)));
  const cancelled = second.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: SLOW }] });
  await fake.slow;
  await second.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  assert.equal(result(await cancelled).stopReason, 'cancelled');
  await second.close();

  assert.ok(fake.exchanges.length && fake.exchanges.every(exchange => exchange.key === key), JSON.stringify(fake.exchanges));
  const reports = await audits(directory);
  assert.equal(reports.length, 2);
  for (const report of reports) assert.deepEqual([report.status, report.mode, report.trace.result], ['success', 'arm64-hvf-v1', 'exit-0']);
  const verified = logged.filter(line => line.startsWith('Antigravity Layer 审计校验：'));
  assert.equal(verified.length, 2, logged.join('\n'));
  for (const line of verified) t.diagnostic(line);
  // The home kept across both runs holds no token file and no MCP configuration for the guest.
  assert.ok(!existsSync(join(directory, 'home/.gemini/antigravity-cli/antigravity-oauth-token')));
  assert.ok(!existsSync(join(directory, 'home/.gemini/config/mcp_config.json')));
});

test('a Layer that fails answers the pending request with its exit', { skip, timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agy-layer-fail-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
  const session = await lend(t, directory, { profile: { env: ['NOT-A-VARIABLE'] }, login: async () => fakeToken().text });
  const { error } = await session.ask('initialize', { protocolVersion: 1, clientCapabilities: {}, _meta: { coda: PROVIDER } });
  assert.deepEqual(error, { code: -32603, message: 'Layer 会话失败', data: { layer: { exit: 125, signal: null, state: 'failed' } } });
  await session.close();
  // Layer's own reason is kept in the lender's log, not sent to the borrower.
  assert.ok(logged.some(line => line.startsWith('Antigravity Layer 以 125 退出：')), logged.join('\n'));
  assert.ok(logged.includes('Antigravity Layer 未留下审计：会话在开始前就被拒绝'), logged.join('\n'));
  for (const line of logged) t.diagnostic(line);
});

// A stand-in `layer` (CommonJS by its extension, wherever it lies) that answers the first request on its input by exiting with
// `code`. Its `verify` is held at a sync point the test serves on a Unix socket: it connects (begun) and settles only once the
// test writes to it or drops it (release; teardown always drops it).
async function heldAuditLayer(t, code) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-fake-layer-')), hold = await mkdtemp('/tmp/agy-hold-');
  const path = join(dir, 'layer.cjs'), socket = join(hold, 's');
  const begun = Promise.withResolvers();
  const server = createNetServer(connection => begun.resolve(connection));
  await new Promise(resolve => server.listen(socket, resolve));
  t.after(async () => {
    server.close();
    (await Promise.race([begun.promise, Promise.resolve(null)]))?.destroy();
    await rm(dir, { recursive: true, force: true });
    await rm(hold, { recursive: true, force: true });
  });
  await writeFile(path, `#!${process.execPath}
const [command, ...args] = process.argv.slice(2);
if (command === 'verify') {
  const settle = () => { console.log(JSON.stringify({ status: 'success', mode: 'fake', trace: { result: 'exit-${code}' } })); process.exit(0); };
  require('node:net').connect(${JSON.stringify(socket)}).on('data', settle).on('close', settle).on('error', settle);
} else {
  require('node:fs').mkdirSync(args[args.indexOf('-state') + 1]);
  process.stdin.once('data', () => process.exit(${code}));
}
`);
  await chmod(path, 0o755);
  return { path, begun: begun.promise, release: async () => (await begun.promise).end('go') };
}

for (const [code, error] of [
  [125, { code: -32603, message: 'Layer 会话失败', data: { layer: { exit: 125, signal: null, state: 'failed' } } }],
  [75, { code: -32603, message: 'Layer 会话已挂起', data: { layer: { exit: 75, signal: null, state: 'suspended' } } }],
  [0, { code: -32603, message: 'Antigravity 已退出，没有应答这个请求', data: { layer: { exit: 0, signal: null } } }],
]) {
  test(`a Layer that exits ${code} with initialize pending answers it while its audit is still held`, { timeout: 30_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'agy-layer-exit-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const logged = [];
    t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
    const layer = await heldAuditLayer(t, code);
    const session = await lend(t, directory, { path: layer.path, agy: process.execPath, login: async () => fakeToken().text });
    // The audit cannot settle until it is released below: the answer comes first or not at all.
    assert.deepEqual((await session.ask('initialize', { protocolVersion: 1, clientCapabilities: {}, _meta: { coda: PROVIDER } })).error, error);
    await layer.begun;
    assert.ok(!logged.some(line => line.startsWith('Antigravity Layer 审计校验')), logged.join('\n'));
    await layer.release();
    await session.close();
    assert.ok(logged.includes(`Antigravity Layer 审计校验：success（fake，exit-${code}）`), logged.join('\n'));
  });
}

// An HTTPS sink for `names` under a fresh test root (ca.pem in `dir`), answering 401: each request is recorded with its host
// and the names of the `secrets` it carried, never their values.
async function tlsSink(t, dir, names, secrets) {
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Coda test root',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'ca.key', '-out', 'ca.pem');
  openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + names[0], '-keyout', 'sink.key', '-out', 'sink.csr');
  await writeFile(join(dir, 'sink.ext'), `subjectAltName=${names.map(name => 'DNS:' + name).join(',')}\nextendedKeyUsage=serverAuth\n`);
  openssl('x509', '-req', '-in', 'sink.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1',
    '-extfile', 'sink.ext', '-out', 'sink.pem');
  const requests = [];
  const server = createHttpsServer({ key: await readFile(join(dir, 'sink.key')), cert: await readFile(join(dir, 'sink.pem')) }, async (request, response) => {
    const seen = JSON.stringify(request.headers) + await text(request);
    requests.push({ host: request.headers.host, path: request.url.split('?')[0],
      carried: Object.keys(secrets).filter(name => seen.includes(secrets[name])) });
    response.writeHead(401, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: { code: 401, message: 'Coda sink', status: 'UNAUTHENTICATED' } }));
  });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port, requests, roots: join(dir, 'ca.pem') };
}

const GOOGLE = ['daily-cloudcode-pa.googleapis.com', 'aicode.googleapis.com', 'oauth2.googleapis.com', 'www.googleapis.com', 'lh3.googleusercontent.com'];

// The login mode as lent, its Google hosts redirected to the sink (anything else would go direct), trusting the sink's root.
async function loginProfile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-layer-sink-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = fakeToken();
  const sink = await tlsSink(t, dir, GOOGLE, { access_token: token.access, refresh_token: token.refresh });
  return { token, sink, profile: { tlsRoots: sink.roots, tcp: Object.fromEntries(GOOGLE.map(host => [`${host}:443`, `127.0.0.1:${sink.port}`])) } };
}

test('login mode: the token is fetched through the bridge, never on disk, and carried to the model host', { skip, timeout: 120_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agy-layer-login-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const { token, sink, profile } = await loginProfile(t);
  let reads = 0;
  const session = await lend(t, directory, { profile, login: async () => { reads++; return token.text; } });
  result(await session.ask('initialize', { protocolVersion: 1, clientCapabilities: {}, _meta: { coda: PROVIDER } }));
  // The sink refuses the token: the session may or may not open.
  await session.ask('session/new', { cwd: '/project', mcpServers: [] });
  await session.close();
  // 1. One read checks the login before the start; the guest's one fetch through the bridge is the other.
  assert.equal(reads, 2);
  const [name] = await readdir(join(directory, 'layer'));
  const events = (await readFile(join(directory, 'layer', name, 'state', 'audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    .filter(event => event.op === 'credential-file');
  assert.ok(events.some(event => event.result === 'fetched' && event.target === 'home/.gemini/antigravity-cli/antigravity-oauth-token'), JSON.stringify(events));
  // 2. Nowhere on disk: not in the lent home, the audit or the policy.
  assert.ok(!existsSync(join(directory, 'home/.gemini/antigravity-cli/antigravity-oauth-token')));
  assert.deepEqual([...await holding(directory, token.access), ...await holding(directory, token.refresh)], []);
  // 3. agy sent it to the (fake) Google host.
  const carried = sink.requests.filter(request => request.carried.length);
  assert.ok(carried.length, JSON.stringify(sink.requests));
  for (const request of carried) t.diagnostic(`${request.host}${request.path} carried ${request.carried}`);
});

// The runtime readiness as the plugin publishes it after one catalog probe through the Layer with `login`.
async function probed(t, login) {
  t.mock.property(process, 'platform', 'darwin');
  t.mock.method(console, 'error', () => {});
  const state = await mkdtemp(join(tmpdir(), 'agy-layer-probe-'));
  const manifest = JSON.parse(await readFile(new URL('../../../plugins/antigravity/package.json', import.meta.url)));
  const native = { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'antigravity', agent: 'antigravity' } };
  const host = createMockCoda({ plugin: { id: 'antigravity', state, protocols: manifest.contributes.protocols }, records: [native],
    settings: { 'antigravity.layerPath': LAYER, 'antigravity.layerSha256': await fileDigest(LAYER) } });
  t.after(async () => { await deactivate(); await host.close(); await rm(state, { recursive: true, force: true }); });
  const { profile } = await loginProfile(t);
  const readiness = Promise.withResolvers();
  const coda = { ...host.coda, put: async (ref, body) => {
    if (ref.kind === 'coda/agent-runtime@1' && body.spec.readiness && body.spec.readiness.catalog.state !== 'probing') readiness.resolve(body.spec.readiness);
    return host.coda.put(ref, body);
  } };
  await activate(coda, { probeLaunch: (run, options) => startLayer(run, { ...options, executable: async () => AGY, login, profile }) });
  return readiness.promise;
}

test('the runtime is ready to log in only when agy in the Layer fetched the token through the bridge', { skip, timeout: 240_000 }, async t => {
  const token = fakeToken();
  await t.test('fetched', async t => {
    const { credentials } = await probed(t, async () => token.text);
    assert.deepEqual(credentials, { state: 'ready' });
  });
  await t.test('the lender has a login the Layer path does not deliver', async t => {
    let reads = 0;
    const { credentials } = await probed(t, async () => reads++ ? null : token.text);
    assert.deepEqual(credentials, { state: 'error', reason: 'Layer 路径未取到登录令牌' });
  });
});
