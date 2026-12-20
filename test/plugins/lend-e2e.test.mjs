import { resolveLayer } from '../../plugins/antigravity/agent/lend.mjs';
import { layerFixture } from '../helpers/nocturne-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { antigravityAdapter } from '../../plugins/antigravity/agent/lend-adapter.mjs';
import { borrowedError } from '../../plugins/codex/agent/errors.mjs';
import { borrowedConfig, isolatedCommand, nativeCodex } from '../../plugins/codex/agent/isolated-config.mjs';
import { prepareSealedRoot } from '../../plugins/codex/agent/sealed-catalog.mjs';
import { AppServer } from '../../plugins/codex/scripts/app-server.mjs';
import { choose, identity, paths, remove } from '../../plugins/codex/scripts/manager.mjs';
import { CodexHub } from '../../plugins/codex/lib/hub.mjs';
import { AccountIpcServer } from '../../plugins/codex/lib/ipc.mjs';
import { CodexRemote } from '../../plugins/codex/lib/remote.mjs';
import { codexAdapter, lendSession } from '../../plugins/codex/agent/lend-adapter.mjs';
import { runLend } from '../../plugins/codex/agent/lend.mjs';
import { fakeResponses } from '../helpers/codex-responses.mjs';
import { backendProject, latencies, markerCommand } from './lend-backend.mjs';
import { fakeProject } from './antigravity/fake-project-files.mjs';

const release = process.env.LEND_E2E_RELEASE;
const options = { skip: !release && '需要 LEND_E2E_RELEASE 指向 HVF 发布目录', timeout: 60000 };

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGNgZGJmYWVj5+BkgLMAAyAAW0bHO2sAAAAASUVORK5CYII=';
const linux = { machineName: '构建机', platform: 'linux', osVersion: 'Ubuntu 24.04', loginShell: '/bin/bash', root: '/home/u/repo' };
const sentence = '命令在构建机上执行（linux Ubuntu 24.04，shell：/bin/bash），工作区：/home/u/repo。';

function checkInstructions(t, body, environment) {
  const sent = JSON.stringify(body);
  assert.ok(sent.includes(environment ? sentence : '命令在项目机上执行。'));
  assert.match(sent, /原生文件工具只能访问工作区/);
  t.diagnostic(sent.match(/命令在[^。]+。/)[0]);
}

export async function fixture(t, environment, backend) {
  const root = await mkdtemp(join(tmpdir(), 'lend-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = backend?.claude ? await claudeProject(t) : backend ? await backendProject(t, root, backend) : await fakeProject(t, { 'note.txt': 'before\n', 'sample.png': Buffer.from(png, 'base64') });
  if (environment) {
    // Add the new handshake metadata without changing the shared legacy provider.
    const url = project.url;
    const proxy = await server(t, async (req, res) => {
      const body = await text(req);
      const response = await fetch(url + req.url, { method: 'POST', body });
      let data = await response.text();
      if (JSON.parse(body).method === 'initialize') {
        const message = JSON.parse(data);
        message.result._meta = { coda: { projectEnvironment: environment } };
        data = JSON.stringify(message);
      }
      res.writeHead(response.status, { 'content-type': 'application/json' }).end(data);
    });
    project.url = 'http://' + proxy;
  }
  const path = resolve(release, 'manifest.json');
  const sha256 = createHash('sha256').update(await readFile(path)).digest('hex');
  const directory = join(root, 'session');
  function start(plugin, env) {
    const pluginPath = resolve('plugins', plugin);
    const { contributes } = JSON.parse(readFileSync(join(pluginPath, 'package.json')));
    const child = spawn('/bin/sh', ['-c', contributes.agents[0].isolated.command], {
      env: { CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginPath, HOME: root,
        CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: project.callback ?? project.url, ...env },
    });
    let stderr = '';
    child.stderr.on('data', chunk => stderr += chunk);
    const closed = once(child, 'close');
    t.after(async () => { child.kill(); await closed; });
    if (project.run) return project.run(child, 'OFFLINE', () => stderr, closed);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const frames = [];
    async function until(matches) {
      for (;;) {
        const { value, done } = await lines.next();
        if (done) { await closed; assert.fail(stderr || 'entry exited'); }
        const frame = JSON.parse(value);
        frames.push(frame);
        if (matches(frame)) return frame;
      }
    }
    let next = 0;
    const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message,
      ...(project.handshake ? { params: project.handshake(message.method, message.params) } : {}) }) + '\n');
    async function ask(method, params) {
      const id = ++next;
      send({ id, method, params });
      const answer = await until(frame => !frame.method && frame.id === id);
      assert.ok(answer.result, JSON.stringify(answer.error) + stderr);
      return answer.result;
    }
    return { send, ask, until, frames, log: () => stderr, close: async () => { child.stdin.end(); assert.equal((await closed)[0], 0, stderr); } };
  }
  return { start, root, directory, path, sha256, project };
}

export async function server(t, respond, root) {
  let model;
  if (root) {
    const openssl = (...args) => execFileSync('openssl', args, { cwd: root, stdio: 'pipe' });
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-subj', '/CN=Test CA');
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key', '-out', 'csr', '-subj', '/CN=Server');
    await writeFile(join(root, 'ext'), 'subjectAltName=DNS:model.nocturne.test,IP:127.0.0.1');
    openssl('x509', '-req', '-in', 'csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-extfile', 'ext', '-out', 'cert');
    model = createHttpsServer({ key: await readFile(join(root, 'key')), cert: await readFile(join(root, 'cert')) }, respond);
  } else model = createServer(respond);
  model.keepAliveTimeout = 30000;
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.closeAllConnections(); model.close(); });
  return '127.0.0.1:' + model.address().port;
}

async function claudeProject(t) {
  const project = await fakeProject(t, { 'README.md': 'synthetic\n', 'src/index.js': 'export default 1\n' });
  const callback = await server(t, async (request, response) => {
    const body = await text(request);
    if (request.method !== 'POST') return response.writeHead(405).end();
    const { id, method, params } = JSON.parse(body);
    if (request.url !== '/') {
      const upstream = await fetch(project.url + request.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      const answer = await upstream.json().catch(() => null);
      if (method === 'initialize' && answer?.result)
        answer.result._meta = { coda: { projectEnvironment: { root: '/private/tmp/claude-lend-repo', platform: 'darwin', machineName: '构建机', loginShell: '/bin/bash' } } };
      return answer ? response.writeHead(upstream.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer)) : response.writeHead(upstream.status).end();
    }
    const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'controller', version: '1' } }
      : method === 'tools/list' ? { tools: [] } : {};
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  project.callback = 'http://' + callback;
  return project;
}

const codexOptions = {
  ...options, skip: options.skip || process.env.CODA_CODEX_TEST_LEND !== '1' && '需要 CODA_CODEX_TEST_LEND=1',
};

async function codex(t, commands, environment, refresh) {
  const key = 'sk-test-' + randomUUID();
  const f = await fixture(t, environment);
  const model = await fakeResponses(t, ['gpt-5.4'], () => {
    const cmd = commands.shift();
    if (typeof cmd !== 'string') return cmd;
    return { name: 'exec_command', arguments: { cmd, login: false, ...!environment && { shell: '/bin/bash' } } };
  }, {
    ...refresh && { '/oauth/token': refresh },
    '/backend-api/codex/analytics-events/events': {},
    '/backend-api/wham/settings/user': {},
    '/backend-api/wham/accounts/check': { account_ordering: ['offline'],
      accounts: [{ id: 'offline', plan_type: 'pro', workspace_backend_origin: 'https://chatgpt.com', account_routing_override: 'NO_CONSTRAINT' }] },
  });
  t.after(() => {
    const paths = model.seen.map(({ method, path }) => method + ' ' + path);
    t.diagnostic(JSON.stringify(paths));
    const allowed = ['POST /v1/responses', 'GET /backend-api/wham/accounts/check',
      'GET /backend-api/wham/settings/user', 'POST /backend-api/codex/analytics-events/events'];
    if (refresh !== undefined) allowed.push('POST /oauth/token');
    assert.deepEqual(paths.filter(path => !allowed.includes(path)), []);
  });
  const proxy = await server(t, (req, res) => {
    if (refresh === false && req.url === '/oauth/token') {
      model.seen.push({ method: req.method, path: req.url });
      return res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'refresh_token_expired' } }));
    }
    model.server.emit('request', req, res);
  }, f.root);
  await writeFile(join(f.root, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: key }));
  const connect = (env = {}) => f.start('codex', { CODEX_HOME: f.root, CODA_PLUGIN_STATE: join(f.root, 'state'), ...env, CODA_CODEX_TEST_LEND: '1', CODA_CODEX_TEST_MODEL: proxy,
    CODA_CODEX_TEST_TLS_ROOTS: join(f.root, 'ca.pem'),
    ...layerFixture(f.path, f.sha256) });
  const init = { protocolVersion: 1, clientCapabilities: {} };
  const session = { cwd: '/project', mcpServers: [] };
  async function close(app) {
    await app.close();
    assert.ok(!existsSync(join(f.directory, 'home/.codex/auth.json')));
    assert.ok(!existsSync(join(f.directory, 'snapshots')));
    assert.ok(!existsSync(join(f.directory, 'home/.codex/plugins/.remote-plugin-install-staging')));
  }
  return { f, key, model, connect, init, session, close };
}

function chatgptTokens(seconds, refresh, id = 'offline') {
  const jwt = claims => 'fake.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.fake';
  const access = jwt({ exp: Math.floor(Date.now() / 1000) + seconds, 'https://api.openai.com/auth': { chatgpt_account_id: id, chatgpt_user_id: 'user', chatgpt_plan_type: 'pro' } });
  return { access_token: access, id_token: jwt({ email: 'offline@example.com' }), refresh_token: refresh, account_id: id };
}

function login(f, tokens) {
  return writeFile(join(f.root, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', last_refresh: new Date().toISOString(), tokens }));
}

test('Antigravity saves HTTPS refreshes with both retained and rotated refresh tokens without Nocturne', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-refresh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let item = JSON.stringify({ auth_method: 'consumer', token: { access_token: 'expired', refresh_token: 'old' } });
  const keychain = { read: () => item, write: value => { item = value; } };
  const adapter = antigravityAdapter({ source: '/opt/test/agy', storage: { platform: 'darwin', homeDir: root, keychain } });
  const address = await server(t, async (req, res) => {
    const body = new URLSearchParams(await text(req));
    if (body.get('refresh_token') !== 'old') return res.writeHead(401).end();
    res.end(JSON.stringify(req.url === '/rotate' ? { access_token: 'second', refresh_token: 'rotated' } : { access_token: 'first' }));
  }, root);
  for (const [operationId, access_token, refresh_token] of [['keep', 'first', 'old'], ['rotate', 'second', 'rotated']]) {
    const { data, revision } = await adapter.readCredential();
    const login = JSON.parse(Buffer.from(data, 'base64'));
    const req = request('https://' + address + '/' + operationId, {
      method: 'POST', ca: await readFile(join(root, 'ca.pem')), servername: 'model.nocturne.test',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    req.end(new URLSearchParams({ grant_type: 'refresh_token', refresh_token: login.token.refresh_token }).toString());
    const [response] = await once(req, 'response');
    assert.equal(response.statusCode, 200);
    Object.assign(login.token, JSON.parse(await text(response)));
    const reply = await adapter.commitCredential({ id: 'agy-token', version: 'v1', operationId,
      expectedRevision: revision, data: Buffer.from(JSON.stringify(login)).toString('base64') });
    assert.equal(reply.result, 'committed');
    assert.deepEqual(JSON.parse(item), { auth_method: 'consumer', token: { access_token, refresh_token } });
  }
});

// Run the same private app-server requests without HVF. A model 401 makes the native
// guest ask the host to renew the login it was handed.
async function borrowed(t, mode, rejection) {
  const root = await mkdtemp(join(tmpdir(), 'codex-lend-'));
  const guest = prepareSealedRoot(join(root, 'guest'));
  const ids = ['offline', 'other'], rotated = chatgptTokens(7200, 'rotated');
  const model = await fakeResponses(t, [], undefined, {
    '/backend-api/wham/accounts/check': { account_ordering: ids, accounts: ids.map(id =>
      ({ id, plan_type: 'pro', workspace_backend_origin: 'https://chatgpt.com', account_routing_override: 'NO_CONSTRAINT' })) },
    '/backend-api/wham/settings/user': {},
    '/backend-api/codex/analytics-events/events': {},
    '/oauth/token': rotated,
  }, () => model.requests.filter(r => r.path === '/v1/responses').length === 1);
  const proxy = await server(t, (req, res) => {
    if (rejection && req.url === '/oauth/token')
      return res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: rejection } }));
    model.server.emit('request', req, res);
  }, root);
  const ca = join(root, 'ca.pem');
  t.mock.property(process, 'env', { HOME: root, CODEX_HOME: root, CODA_PLUGIN_STATE: root, CODA_CODEX_TEST_LEND: '1',
    CODA_CODEX_TEST_MODEL: proxy, CODA_CODEX_TEST_TLS_ROOTS: ca,
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'codex.accountHosting': mode, 'codex.multipleAccounts': mode === 'local' }) });
  const session = await lendSession();
  const plan = isolatedCommand({ root: guest, executable: nativeCodex(), host: { SSL_CERT_FILE: ca }, config: {
    ...borrowedConfig(), sandbox_mode: 'danger-full-access', cli_auth_credentials_store: 'ephemeral', chatgpt_base_url: 'https://' + proxy + '/backend-api',
    model: 'gpt-5.4', model_provider: 'offline',
    model_providers: { offline: { name: 'Offline', base_url: 'https://' + proxy + '/v1', wire_api: 'responses', requires_openai_auth: true } },
  } });
  const sent = [];
  let done, switchAccount;
  const connection = { sendRequest(method, params) { sent.push(params); return app.request(method, params); } };
  const app = new AppServer({ command: [plan.command, ...plan.args], cwd: plan.cwd, env: plan.env, async onMessage(message) {
    if (message.method === 'turn/completed') done.resolve(message.params.turn);
    if (message.method === 'account/chatgptAuthTokens/refresh') {
      await switchAccount?.();
      const result = await session.refresh(connection, message.params);
      sent.push(result);
      app.send({ id: message.id, result });
    }
  } });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  await app.initialize();
  const ready = method => session.ready(connection, { method });
  async function open() {
    await ready('account/read');
    await ready('thread/start');
    const { thread } = await app.request('thread/start', { cwd: plan.cwd });
    return async onRefresh => {
      switchAccount = onRefresh;
      done = Promise.withResolvers();
      await ready('turn/start');
      await app.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'offline' }] });
      const turn = await done.promise;
      assert.equal(turn.status, 'completed', JSON.stringify(turn.error));
      assert.ok(!existsSync(join(plan.env.CODEX_HOME, 'auth.json')));
    };
  }
  return { root, sent, ready, open, rotated, model, refresh: () => session.refresh(connection, { previousAccountId: 'offline' }) };
}

test('Codex Nocturne renews the active managed account over HTTPS and switches on the next turn', { timeout: 15000 }, async t => {
  const { root, open, sent, model, rotated } = await borrowed(t, 'local');
  const first = chatgptTokens(3600, 'holder-only'), other = chatgptTokens(3600, 'other-only', 'other');
  const state = paths().state, accounts = [];
  for (const tokens of [first, other]) {
    const id = identity(tokens.account_id), home = join(state, 'accounts', id);
    await mkdir(home, { recursive: true });
    await login({ root: home }, tokens);
    accounts.push({ identity: id, alias: tokens.account_id, instanceId: randomUUID() });
  }
  await writeFile(join(state, 'accounts.json'), JSON.stringify({ version: 1, accounts }));
  await login({ root }, chatgptTokens(-3600, 'obsolete'));
  const file = join(state, 'accounts', accounts[0].identity, 'auth.json');
  const before = JSON.parse(await readFile(file)).last_refresh;
  await choose(accounts[0].identity);
  const turn = await open();
  await turn(() => choose(accounts[1].identity));
  const after = JSON.parse(await readFile(file));
  assert.ok(Date.parse(after.last_refresh) > Date.parse(before));
  assert.equal(after.tokens.refresh_token, 'rotated');
  await turn();
  assert.deepEqual(model.requests.filter(r => r.path === '/v1/responses').map(r => r.authorization),
    [first, rotated, other].map(tokens => 'Bearer ' + tokens.access_token));
  assert.doesNotMatch(JSON.stringify(sent), /holder-only|other-only|rotated|obsolete/);
  await remove(accounts[1].identity);
  await assert.rejects(turn(), /未选定|已删除/);
});

test('Codex Nocturne signs in and renews through the remote centre without local credentials', { timeout: 15000 }, async t => {
  const { root, open, sent, ready, model, refresh } = await borrowed(t, 'remote');
  const calls = [], replies = [], access = [];
  let offline = false, rejected = false;
  const hub = new CodexHub({}, { at: {}, chosen: () => ({ id: 'managed', name: 'centre' }),
    leaseTokens(account, _, { refresh }) {
      if (rejected) throw new Error('refresh_token_invalidated PRIVATE');
      const login = chatgptTokens(refresh ? 7200 : 3600, 'centre-only');
      access.push(login.access_token);
      return { tokens: { accessToken: login.access_token, chatgptAccountId: login.account_id, refreshToken: login.refresh_token },
        generation: refresh ? 'second' : 'first', expiresAt: Date.now() + 3600000 };
    } });
  hub.running = true;
  const remote = new CodexRemote({ async openStream(_, method, { body }) {
    if (offline) throw new Error('offline');
    const request = JSON.parse(body);
    if (request.op === 'tokens') calls.push(request);
    const reply = await hub.tokens({ body: [Buffer.from(body)] });
    replies.push(await reply.clone().text());
    return reply;
  } });
  remote.entries.set('centre', { id: 'hub', location: 'centre' });
  const ipc = new AccountIpcServer(root, remote);
  await ipc.start();
  t.after(() => ipc.stop());
  const turn = await open();
  await turn();
  assert.deepEqual(calls, [{ op: 'tokens', account: 'managed', refresh: false },
    { op: 'tokens', account: 'managed', refresh: true, rejectedGeneration: 'first' }]);
  assert.deepEqual(model.requests.filter(r => r.path === '/v1/responses').map(r => r.authorization), access.map(token => 'Bearer ' + token));
  assert.doesNotMatch(JSON.stringify([calls, replies, sent, model.requests]), /centre-only|refresh_token|oauth\/token/);
  assert.ok(!existsSync(join(root, 'accounts')));
  offline = true;
  await assert.rejects(ready('thread/resume'), /托管机.*连不上/);
  offline = false;
  rejected = true;
  await assert.rejects(refresh(), /服务端拒绝刷新.*refresh_token_invalidated/);
  assert.doesNotMatch(replies.at(-1), /PRIVATE/);
});

test('Codex Nocturne distinguishes no selection and a permanent refresh rejection', async t => {
  const { root, ready } = await borrowed(t, 'host', 'refresh_token_reused');
  await login({ root }, chatgptTokens(-3600, 'spent'));
  await assert.rejects(ready('account/read'), /服务端拒绝刷新.*refresh_token_reused.*出借机重新登录/);
  await remove(identity('offline'));
  await assert.rejects(ready('turn/start'), /未选定/);
});

test('Codex Nocturne keeps a generic authentication error and its details', () => {
  const error = { code: -32000, message: 'Authentication required', data: { details: 'original reason' } };
  assert.deepEqual(borrowedError(error), { ...error, code: -32603, message: '出借的 Codex 认证失败：Authentication required' });
});

test('Codex refreshes an expired login over HTTPS and signs Nocturne in with only the new access token', codexOptions, async t => {
  const rotated = chatgptTokens(3600, 'rotated');
  const { f, model, connect, init, session, close } = await codex(t, [], undefined, rotated);
  await login(f, chatgptTokens(-3600, 'old'));
  const app = connect();
  await app.ask('initialize', init);
  const { sessionId } = await app.ask('session/new', session);
  const reply = await app.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'offline' }] });
  assert.equal(reply.stopReason, 'end_turn');
  await close(app);
  assert.deepEqual(model.requests.filter(r => r.path === '/oauth/token').map(r => JSON.parse(r.text).refresh_token), ['old']);
  assert.ok(model.seen.some(req => req.path === '/v1/responses' && req.authorization === 'Bearer ' + rotated.access_token));
  assert.deepEqual(JSON.parse(await readFile(join(f.root, 'auth.json'))).tokens, rotated);
});

test('Codex reports no managed selection without falling back to the host API key', codexOptions, async t => {
  const { connect, init, session } = await codex(t, []);
  const app = connect({ CODA_PLUGIN_SETTINGS: '{"codex.multipleAccounts":true}' });
  await app.ask('initialize', init);
  app.send({ id: 2, method: 'session/new', params: session });
  const { error } = await app.until(frame => frame.id === 2);
  assert.equal(error.code, -32603);
  assert.match(error.message, /未选定/);
  assert.doesNotMatch(error.message, /未登录|重新登录/);
});

test('Codex reports Nocturne preflight failures to the project', codexOptions, async t => {
  const { f, init } = await codex(t, []);
  const app = f.start('codex', { CODEX_HOME: f.root, CODA_CODEX_TEST_LEND: '1',
    ...layerFixture(f.path, '0'.repeat(64)) });
  app.send({ id: 1, method: 'initialize', params: init });
  const { error } = await app.until(frame => frame.id === 1);
  assert.equal(error.code, -32603);
  assert.match(error.message, /出借运行器制品清单摘要不符/);
});

test('Codex isolated ACP uses the local catalog without syncing ChatGPT plugins or apps', codexOptions, async t => {
  const { f, model, connect, init, session, close } = await codex(t, []);
  // An API key alone does not exercise ChatGPT's account plugin discovery.
  const tokens = chatgptTokens(3600, 'fake');
  await login(f, tokens);
  const app = connect();
  await app.ask('initialize', init);
  const { sessionId } = await app.ask('session/new', session);
  const reply = await app.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'offline' }] });
  assert.equal(reply.stopReason, 'end_turn');
  await close(app);
  const catalog = JSON.parse(await readFile(join(f.directory, 'home/.codex/model-catalog.json')));
  assert.ok(catalog.models.some(model => model.shell_type === 'unified_exec' && model.apply_patch_tool_type === 'freeform'));
  assert.ok(catalog.models.every(model => model.tool_mode === 'direct'));
  assert.ok(model.seen.some(req => req.path === '/backend-api/wham/accounts/check'));
  assert.ok(model.seen.some(req => req.path === '/v1/responses' && req.authorization === 'Bearer ' + tokens.access_token));
});

test('Codex cold starts a new Nocturne process and resumes the conversation without snapshots', codexOptions, async t => {
  const { f, model, connect, init, session, close } = await codex(t, []);
  const first = connect();
  await first.ask('initialize', init);
  const { sessionId } = await first.ask('session/new', session);
  const prompt = (app, text) => app.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  const marker = randomUUID();
  assert.equal((await prompt(first, marker)).stopReason, 'end_turn');
  await close(first);
  const [layer] = await readdir(join(f.directory, 'nocturne'));
  const record = JSON.parse(await readFile(join(f.directory, 'nocturne', layer, 'lend.json')));
  assert.equal(record.exit.code, 0);

  const second = connect();
  await second.ask('initialize', init);
  await second.ask('session/resume', { ...session, sessionId });
  assert.equal((await prompt(second, 'continue')).stopReason, 'end_turn');
  await close(second);
  const layers = await readdir(join(f.directory, 'nocturne'));
  assert.equal(layers.length, 2);
  const messages = model.requests.at(-1).body.input.filter(item => item.role === 'user')
    .flatMap(item => item.content.map(part => part.text));
  assert.deepEqual(messages.filter(text => !text.startsWith('<environment_context>')), [marker, 'continue']);
});

for (const environment of [linux, undefined]) test(`Codex isolated ACP runs project tools and loads the same thread after a cold start (${environment?.platform ?? 'legacy'})`, codexOptions, async t => {
  const cwd = environment?.root ?? '/workspace/view/ws';
  const marker = 'printf project-ok > marker.txt && cat result.txt';
  const image = { name: 'view_image', arguments: { path: cwd + '/sample.png' } };
  const { f, key, model, connect, init, session, close } = await codex(t,
    ['cat note.txt', 'printf written > result.txt', marker, image], environment);
  const first = connect();
  const hello = await first.ask('initialize', init);
  assert.deepEqual(hello.agentCapabilities._meta.coda.workspaceAccess, { mode: 'provider-mount', root: cwd });
  const { sessionId, models } = await first.ask('session/new', session);
  const modelId = models.availableModels[0].modelId;
  const [modelName] = modelId.split('[');
  await first.ask('session/set_mode', { sessionId, modeId: 'agent-full-access' });
  await first.ask('session/set_model', { sessionId, modelId });
  async function round(app, text, tokens) {
    const start = app.frames.length;
    const reply = await app.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    assert.equal(reply.usage.totalTokens, tokens);
    assert.equal(reply.stopReason, 'end_turn');
    assert.ok(app.frames.slice(start).some(frame => frame.params?.sessionId === sessionId && frame.params.update?.content?.text === 'Codex ran'));
    await close(app);
    t.diagnostic(`${sessionId} ${text} → ${reply.stopReason}, ${reply.usage.totalTokens} tokens`);
  }
  await round(first, 'first round', 75);
  checkInstructions(t, model.requests[0].body.input.filter(item => item.role === 'developer'), environment);
  const results = model.requests.at(-1).body.input.filter(item => item.type === 'function_call_output');
  assert.equal(results.pop().output[0].image_url, 'data:image/png;base64,' + png);
  assert.equal(results.length, 3);
  for (const result of results) assert.match(result.output, /exited with code 0/);
  assert.match(results[0].output, /before/);
  assert.match(results[2].output, /written/);
  assert.equal(await readFile(join(f.project.dir, 'result.txt'), 'utf8'), 'written');
  // Only a process spawned on the project machine writes its on-disk directory, separate from the guest mount.
  assert.ok(model.requests[0].body.input.some(item => JSON.stringify(item).includes(`<cwd>${cwd}</cwd>`)));
  const command = f.project.spawned.find(proc => proc.argv.includes(marker));
  assert.equal(command.cwd, '');
  if (environment) assert.equal(command.path, environment.loginShell);
  assert.equal(await readFile(join(f.project.dir, 'marker.txt'), 'utf8'), 'project-ok');

  const second = connect();
  assert.deepEqual(await second.ask('initialize', init), hello);
  const listed = await second.ask('session/list', { cwd: '/project' });
  assert.equal(listed.sessions.find(item => item.sessionId === sessionId)?.cwd, cwd);
  await second.ask('session/load', { ...session, sessionId });
  const steer = await second.ask('_session/steering', { sessionId, prompt: [{ type: 'text', text: 'idle' }] });
  assert.equal(steer.outcome, 'promptRequired');
  await second.ask('session/set_config_option', { sessionId, configId: 'model', value: modelName });
  await round(second, 'second round', 15);
  checkInstructions(t, model.requests.at(-1).body.input.filter(item => item.role === 'developer'), environment);
  assert.equal(model.requests.length, 6);
  assert.ok(model.requests.every(req => req.authorization === 'Bearer ' + key));
  assert.ok(model.requests.every(req => req.body.model === modelName));
  for (const layer of await readdir(join(f.directory, 'nocturne'))) {
    const audit = await readFile(join(f.directory, 'nocturne', layer, 'state/audit.jsonl'), 'utf8');
    const entries = audit.trim().split('\n').map(JSON.parse);
    assert.ok(!entries.some(e => e.op === 'credential-file'));
    assert.ok(!audit.includes(key));
  }
  assert.ok(!existsSync(join(f.directory, 'home/.codex/auth.json')));
  const sessions = join(f.directory, 'home/.codex/sessions');
  const file = (await readdir(sessions, { recursive: true })).find(name => name.endsWith(sessionId + '.jsonl'));
  const transcript = await readFile(join(sessions, file), 'utf8');
  assert.equal(JSON.parse(transcript.split('\n')[0]).payload.cwd, cwd);
  assert.match(transcript, /first round/);
  assert.match(transcript, /second round/);
  assert.doesNotMatch(transcript + JSON.stringify([model.requests, first.frames, second.frames]), /server[ _-]restart|turn_aborted|服务重启/i);
});

test('Codex isolated ACP resumes, asks for manual approval and cancels a turn', codexOptions, async t => {
  const command = 'printf approved > approved.txt';
  const { f, connect, init, session, close } = await codex(t, [null, command, 'printf cancelled > cancelled.txt']);
  const initial = connect();
  await initial.ask('initialize', init);
  const { sessionId } = await initial.ask('session/new', session);
  await initial.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'before resume' }] });
  await close(initial);
  const app = connect();
  await app.ask('initialize', init);
  await app.ask('session/resume', { ...session, sessionId });
  await app.ask('session/set_mode', { sessionId, modeId: 'manual' });
  app.send({ id: 'prompt', method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'manual' }] } });
  const permission = async () => {
    const frame = await app.until(frame => frame.method === 'session/request_permission' || frame.id === 'prompt');
    assert.equal(frame.method, 'session/request_permission', JSON.stringify(frame));
    return frame;
  };
  const first = await permission();
  const optionId = first.params.options.find(option => option.kind === 'allow_once').optionId;
  app.send({ id: first.id, result: { outcome: { outcome: 'selected', optionId } } });
  const second = await permission();
  assert.equal(await readFile(join(f.project.dir, 'approved.txt'), 'utf8'), 'approved');
  app.send({ method: 'session/cancel', params: { sessionId } });
  app.send({ id: second.id, result: { outcome: { outcome: 'cancelled' } } });
  const answer = await app.until(frame => frame.id === 'prompt');
  assert.equal(answer.result?.stopReason, 'cancelled', JSON.stringify(answer));
  assert.ok(!existsSync(join(f.project.dir, 'cancelled.txt')));
  const { sessions } = await app.ask('session/list', { cwd: '/project' });
  assert.ok(sessions.some(item => item.sessionId === sessionId));
  await app.ask('session/close', { sessionId });
  await close(app);
});

test('Codex reports a rejected token refresh without masking it as missing login', codexOptions, async t => {
  const { f, connect, init, session, model } = await codex(t, [], undefined, false);
  await login(f, chatgptTokens(-3600, 'expired'));
  const app = connect();
  await app.ask('initialize', init);
  app.send({ method: 'session/new', id: 2, params: session });
  const { error } = await app.until(frame => frame.id === 2);
  assert.ok(model.seen.some(req => req.path === '/oauth/token'));
  assert.equal(error.code, -32603);
  assert.match(error.message, /服务端拒绝刷新.*refresh_token_expired.*出借机重新登录/);
});

async function gemini(t, f, calls, options = {}) {
  const bodies = [], results = [];
  const proxy = await server(t, async (req, res) => {
    const body = JSON.parse(await text(req));
    bodies.push(body);
    const parts = body.contents?.at(-1)?.parts ?? [];
    results.push(...parts.filter(p => p.functionResponse).map(p => p.functionResponse.response));
    const call = calls.length && calls.shift();
    const reply = call ? { functionCall: call } : { text: 'OFFLINE' };
    const answer = { candidates: [{ content: { role: 'model', parts: [reply] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: 'fake' };
    const url = new URL(req.url, 'http://fake');
    if (url.searchParams.get('alt') === 'sse') return res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(answer) + '\r\n\r\n');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(url.pathname.endsWith('streamGenerateContent') ? [answer] : answer));
  }, f.root);
  return { connect: await agy(f, proxy, true, options), proxy, bodies, results };
}

for (const whole of [true, false]) for (const rtt of latencies) test(`Antigravity lend latency ${whole ? 'whole' : 'workspace'} RTT ${rtt} ms`, {
  skip: options.skip || !process.env.CODA_TEST_CODA_BACKEND && '需要 CODA_TEST_CODA_BACKEND'
    || !process.env.CODA_TEST_AGY && '需要 CODA_TEST_AGY',
  todo: whole && rtt === 1000 && process.env.LEND_E2E_BACKEND_GROUP === 'after'
    && '修复后实测整机 60.1 s 在 session/new 前超时，剩余耗时在 Agent 初始化和控制协议上；检出档已实测 31.3 s 完成，保留整机高延迟关卡；旧基线 >60 s',
  timeout: rtt === 3000 ? 300_000 : options.timeout,
}, async t => {
  const f = await fixture(t, undefined, { rtt, whole });
  const parentGit = join(f.project.checkout, '..', '.git');
  const stat = path => ({ name: 'call_mcp_tool', args: { ServerName: 'coda.workspace-files', ToolName: 'files__stat', Arguments: { path } } });
  const calls = [
    ...!whole ? [stat(join(f.root, 'outside.txt'))] : [],
    stat(join(f.project.checkout, '.hg')),
    stat(parentGit),
    { name: 'run_command', args: { CommandLine: markerCommand, toolSummary: 'Read marker', WaitMsBeforeAsync: 5000 } },
  ];
  const { connect, bodies, results } = await gemini(t, f, calls, { requestProjectRoot: whole });
  await connect();
  const observed = JSON.stringify({ bodies, results });
  assert.ok(f.project.metrics.stages.initialize, 'agy 会话打开阶段未完成');
  assert.ok(f.project.metrics.stages['session/new'], 'agy session/new 未完成');
  assert.equal(await readFile(join(f.project.checkout, 'executions.txt'), 'utf8'), 'ran\n');
  t.diagnostic(`假模型 marker 回显: ${observed.includes(f.project.marker) ? '是' : '否'}`);
  if (process.env.LEND_E2E_BACKEND_GROUP === 'after' && f.project.metrics.fixture !== 'legacy') {
    const reads = f.project.metrics.openingFileCalls;
    const parsed = call => {
      const outer = JSON.parse(call.result.body);
      const content = outer.result?.content?.[0]?.text;
      return content ? JSON.parse(content) : outer.result;
    };
    const config = reads.find(call => call.name === 'files__read' && call.path.endsWith('.codeium.yaml'));
    assert.ok(config, 'agy 打开期间没有读取 .codeium.yaml');
    assert.match(Buffer.from(parsed(config).data, 'base64').toString(), new RegExp(f.project.configMarker));
    const git = reads.find(call => call.path.endsWith('.git') || call.path.endsWith('.git/HEAD'));
    const parentGit = reads.find(call => (call.path.endsWith('/.git') || call.path.endsWith('/.git/HEAD'))
      && !call.path.includes('/checkout/.git'));
    const hg = reads.find(call => call.path.endsWith('.hg'));
    const providerRpcFiles = (await readdir(f.directory, { recursive: true }))
      .filter(path => path.endsWith('provider-rpc.jsonl'));
    const providerRpc = (await Promise.all(providerRpcFiles.map(async path =>
      readFile(join(f.directory, path), 'utf8'))))
      .flatMap(content => content.split('\n').filter(Boolean).map(line => JSON.parse(line)));
    const observations = [];
    const collectObservations = value => {
      if (Array.isArray(value)) return value.forEach(collectObservations);
      if (!value || typeof value !== 'object') return;
      if (typeof value.path === 'string' && value.operation === 'stat') observations.push(value);
      Object.values(value).forEach(collectObservations);
    };
    providerRpc.forEach(collectObservations);
    const surfacedHg = observations.find(observation => observation.path.endsWith('.hg')
      && ['surface', 'surface-build', 'network'].includes(observation.source));
    assert.ok(hg || surfacedHg, 'agy 打开期间没有探测项目内 .hg');
    if (whole) {
      assert.ok(git, 'agy 打开期间没有探测 .git');
      assert.notEqual(parsed(git).error, 'EACCES');
    }
    else if (parentGit) assert.equal(parsed(parentGit).error, 'EACCES');
    if (hg) assert.equal(parsed(hg).error, 'ENOENT');
    const executed = f.project.metrics.preparation?.executed;
    assert.deepEqual(executed, { write: 0, process: 0, approval: 0 });
  }
  const records = await Promise.all((await readdir(join(f.directory, 'nocturne'))).map(async layer =>
    JSON.parse(await readFile(join(f.directory, 'nocturne', layer, 'lend.json')))));
  const scopes = records.map(record => record.projectEnvironment?.fileScope).filter(Boolean);
  assert.equal(whole ? scopes.includes('project-root') : scopes.length === 0, true);
});

test('Antigravity calls the project Coda agents tool before and after idle restore', options, async t => {
  const f = await fixture(t, undefined, { coda: true });
  const { project } = f;
  const calls = [];
  const { connect, bodies, results } = await gemini(t, f, calls);
  const app = connect();
  await app.ask('initialize', project.handshake('initialize', { protocolVersion: 1, clientCapabilities: {} }));
  const { sessionId } = await app.ask('session/new', project.handshake('session/new', {}));
  async function prompt(turn) {
    const call = { name: 'call_mcp_tool', args: { ServerName: 'coda', ToolName: 'agents', Arguments: {} } };
    calls.push(call);
    project.setTurn(turn);
    const reply = await app.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'List agents ' + turn }] });
    project.setTurn(null);
    assert.equal(reply.stopReason, 'end_turn', app.log());
    assert.equal(results.length, 1, app.log());
    const { output } = results.shift();
    t.diagnostic(JSON.stringify({ functionCall: call }) + ' ' + output.slice(-145));
    assert.ok(output.includes(project.projectId), output);
  }
  await prompt('first');
  assert.ok(bodies.some(body => body.tools?.some(tool => tool.functionDeclarations?.some(fn => fn.name === 'call_mcp_tool'))));
  assert.deepEqual(JSON.parse(await readFile(join(f.directory, 'home/.gemini/config/mcp_config.json'))),
    { mcpServers: { coda: { url: 'http://mcp.lend.nocturne.test/coda' } } });
  const snapshot = join(f.directory, 'snapshots/saved.json');
  await t.waitFor(() => assert.ok(existsSync(snapshot), app.log()), { timeout: 10000 });
  const saved = JSON.parse(await readFile(snapshot));
  await prompt('second');
  await app.close();
  const audit = await readFile(join(f.directory, 'nocturne', saved.session, 'state/audit.jsonl'), 'utf8');
  assert.ok(audit.includes('"op":"restore"'));
});

for (const environment of [linux, undefined]) test(`Antigravity isolated command runs project tools, parks a live connection and resumes without restart (${environment?.platform ?? 'legacy'})`, options, async t => {
  const cwd = environment?.root ?? '/workspace/view/ws';
  const Path = cwd + '/note.txt';
  const calls = [{ name: 'read_file', args: { Path } },
    { name: 'edit_file', args: { Path, Target: 'before', Replacement: 'after' } },
    { name: 'run_command', args: { CommandLine: 'echo project-ok', toolSummary: 'Test command', WaitMsBeforeAsync: 5000 } }];
  const f = await fixture(t, environment);
  const { connect, bodies, results } = await gemini(t, f, calls);
  const init = { protocolVersion: 1, clientCapabilities: {} };
  const session = { cwd: '/project', mcpServers: [] };
  const first = connect();
  const hello = await first.ask('initialize', init);
  assert.deepEqual(hello.agentCapabilities._meta.coda.workspaceAccess, { mode: 'provider-mount', root: cwd });
  const { sessionId } = await first.ask('session/new', session);
  const prompt = async (app, text) => {
    const reply = await app.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    assert.equal(reply.stopReason, 'end_turn');
  };
  await prompt(first, 'first round');
  assert.match(JSON.stringify(results[0]), /before/);
  assert.equal(f.project.content('note.txt'), 'after\n');
  assert.match(JSON.stringify(results.at(-1)), /project-ok/);
  checkInstructions(t, bodies.map(body => body.systemInstruction), environment);
  assert.ok(f.project.calls.some(call => call.op === 'read' && call.path === 'note.txt'));
  const command = f.project.spawned.find(proc => proc.argv.includes('echo project-ok'));
  assert.equal(command.cwd, '');
  if (environment) assert.equal(command.path, environment.loginShell);
  await t.waitFor(() => assert.match(first.log(), /tcp-recent waived [1-9]/), { timeout: 10000 });
  await first.close();
  const saved = JSON.parse(await readFile(join(f.directory, 'snapshots/saved.json')));
  const second = connect();
  assert.deepEqual(await second.ask('initialize', init), hello);
  await second.ask('session/load', { ...session, sessionId });
  const start = bodies.length;
  await prompt(second, 'second round');
  checkInstructions(t, bodies.slice(start).map(body => body.systemInstruction), environment);
  await second.close();
  const audit = await readFile(join(f.directory, 'nocturne', saved.session, 'state/audit.jsonl'), 'utf8');
  assert.ok(audit.includes('"op":"restore"'));
  const transcript = await readFile(join(f.directory, 'home/.gemini/antigravity-cli/brain', sessionId, '.system_generated/logs/transcript.jsonl'), 'utf8');
  assert.match(transcript, /second round/);
  assert.ok(second.frames.some(frame => frame.params?.update?.content?.text === 'OFFLINE'));
  assert.doesNotMatch(transcript + JSON.stringify([bodies, first.frames, second.frames]), /server[ _-]restart|turn_aborted|服务重启/i);
});

async function agy(f, proxy, gemini, { requestProjectRoot = false } = {}) {
  const profile = join(f.root, 'profile.json'), login = join(f.root, 'token'), tlsRoots = join(f.root, 'ca.pem');
  if (!gemini) await writeFile(tlsRoots, '');
  await writeFile(login, JSON.stringify({ auth_method: 'consumer', token: { access_token: randomUUID(), expiry: '2099-01-01T00:00:00Z' } }));
  await writeFile(profile, JSON.stringify(gemini ? { settings: { modelProvider: 'gemini' },
    env: { GEMINI_API_KEY: 'fake-' + randomUUID(), GOOGLE_GEMINI_BASE_URL: 'https://model.nocturne.test:8080/gemini' },
    network: { tcpDefault: 'deny', tlsRoots, tcp: { 'model.nocturne.test:8080': proxy } } } : { network: { tcpDefault: 'deny', tlsRoots,
      tcp: Object.fromEntries(['daily-cloudcode-pa.googleapis.com', 'aicode.googleapis.com', 'oauth2.googleapis.com',
        'www.googleapis.com', 'lh3.googleusercontent.com'].map(host => [host + ':443', proxy])) } }));
  return (overrides = {}) => f.start('antigravity', { CODA_TOOLS: JSON.stringify({ agy: process.env.CODA_TEST_AGY }),
    ...resolveLayer().path === f.path ? {} : layerFixture(f.path, f.sha256),
    CODA_ANTIGRAVITY_TEST_PROFILE: profile, CODA_ANTIGRAVITY_TEST_LOGIN: login,
    ...requestProjectRoot && { CODA_ANTIGRAVITY_TEST_PROJECT_ROOT: '1' }, ...overrides });
}

test('Antigravity borrowed sessions preserve the native installation id in isolated homes', options, async t => {
  const f = await fixture(t);
  const id = 'ABCDEF12-3456-4789-abcd-ABCDEF123456';
  const nativeId = join(f.root, '.gemini/antigravity-cli/installation_id');
  await mkdir(join(f.root, '.gemini/antigravity-cli'), { recursive: true });
  await writeFile(nativeId, id, { mode: 0o600 });
  await writeFile(join(f.root, '.gemini/antigravity-cli/antigravity-oauth-token'), 'synthetic-token', { mode: 0o600 });
  await writeFile(join(f.root, 'credentials.json'), '{}', { mode: 0o600 });
  const model = await gemini(t, f, []);
  const connect = await agy(f, model.proxy, true);
  const first = connect({ CODA_ISOLATED_DIR: join(f.root, 'session-a'), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  const second = connect({ CODA_ISOLATED_DIR: join(f.root, 'session-b'), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  const init = { protocolVersion: 1, clientCapabilities: {} };
  const session = { cwd: '/project', mcpServers: [] };
  for (const app of [first, second]) {
    await app.ask('initialize', init);
    const { sessionId } = await app.ask('session/new', session);
    const reply = await app.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'offline' }] });
    assert.equal(reply.stopReason, 'end_turn', app.log());
  }
  const firstId = join(f.root, 'session-a/home/.gemini/antigravity-cli/installation_id');
  const secondId = join(f.root, 'session-b/home/.gemini/antigravity-cli/installation_id');
  assert.equal(await readFile(firstId, 'utf8'), id);
  assert.equal(await readFile(secondId, 'utf8'), id);
  await writeFile(firstId, 'changed-in-one-session');
  assert.equal(await readFile(secondId, 'utf8'), id);
  await first.close();
  await second.close();
  t.diagnostic('agy 1.6.1, loopback fake model, request-side installation identity not observed');
});

test('Antigravity login mode fetches the virtual token without creating a guest file', options, async t => {
  const f = await fixture(t);
  const proxy = await server(t, (_, res) => res.writeHead(401).end());
  const connect = await agy(f, proxy, false);
  const app = connect();
  await app.ask('initialize', { protocolVersion: 1, clientCapabilities: {} });
  app.send({ id: 2, method: 'session/new', params: { cwd: '/project', mcpServers: [] } });
  await app.until(frame => frame.id === 2);
  await app.close();
  const [name] = await readdir(join(f.directory, 'nocturne'));
  const audit = await readFile(join(f.directory, 'nocturne', name, 'state/audit.jsonl'), 'utf8');
  const token = 'home/.gemini/antigravity-cli/antigravity-oauth-token';
  assert.ok(audit.trim().split('\n').map(JSON.parse).some(e => e.op === 'credential-file' && e.target === token && e.result === 'fetched'));
  assert.ok(!existsSync(join(f.directory, token)));
});

test('real nocturne-lend carries Codex app-server notification frames unchanged from a guest echo process', options, async t => {
  const f = await fixture(t);
  t.mock.property(process, 'env', { CODA_CODEX_TEST_LEND: '1', CODEX_HOME: f.root });
  const adapter = codexAdapter({ source: '/bin/cat' });
  adapter.descriptor.harness = { source: adapter.descriptor.harness.source };
  adapter.descriptor.network = { tcpDefault: 'deny' };
  const output = new PassThrough(), stderr = new PassThrough();
  // Captured from the pinned native Codex 0.177.3 app-server with fakeResponses and a temporary auth.json.
  const input = await readFile(new URL('../fixtures/codex-offline-turn.jsonl', import.meta.url));
  const result = await runLend(adapter, { input: Readable.from([input]), output, stderr, manifest: { path: f.path, sha256: f.sha256 },
    directory: f.directory, callback: f.project.url });
  assert.equal(result.code, 0, stderr.read()?.toString());
  assert.deepEqual(output.read(), input);
});
