import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { activate, deactivate } from '../../../plugins/codex/main.mjs';
import { identity } from '../../../plugins/codex/scripts/manager.mjs';
import { AccountIpcServer } from '../../../plugins/codex/lib/ipc.mjs';
import { CodexHub } from '../../../plugins/codex/lib/hub.mjs';
import { CodexRemote } from '../../../plugins/codex/lib/remote.mjs';
import { fakeResponses } from '../../helpers/codex-responses.mjs';
import { discoverIsolatedCatalog, registerIsolated, KIND } from '../../../plugins/codex/lib/isolated-runtime.mjs';

const BRIDGE = 'friends/agent-bridge@1', rootAuthor = 'certified-root', machine = 'entry-machine';
const native = { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'codex', agent: 'codex' } };
const bridge = { kind: BRIDGE, id: randomUUID(), owner: TEST_OWNER, plugin: 'friends', spec: {} };
// coda/agent-runtime@1 is a Core protocol. These are its spec fields, including the
// per-model efforts accepted by Level 61 and the optional settlement owner added at Level 69.
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const label = { type: 'string', minLength: 1, maxLength: 200 };
const choices = { type: 'array', items: object({ id: label, name: label }, ['id']) };
const runtimeSpec = settlement => object({
  agent: { type: 'string', pattern: '^[a-z][a-z0-9-]*$' }, title: label, platform: label, isolated: { const: true },
  models: { type: 'array', items: object({ id: label, name: label, efforts: choices }, ['id']) },
  defaultModel: { type: 'string', maxLength: 200 }, efforts: choices,
  nativeAgent: { type: 'string', pattern: '^[0-9a-f-]{36}$' }, ...(settlement && { settlementOwner: label }),
}, ['agent', 'title', 'platform', 'models', 'defaultModel', 'efforts', 'isolated']);
const grant = { id: randomUUID(), from: 1, to: 10, limit: 3 };

async function catalogHost(t, settlement = true) {
  const state = await mkdtemp(join(tmpdir(), 'codex-catalog-test-'));
  const host = createMockCoda({ plugin: { id: 'codex', state }, records: [native],
    protocols: [{ name: KIND, spec: runtimeSpec(settlement) }] });
  t.after(async () => { host.close(); await rm(state, { recursive: true, force: true }); });
  return host.coda;
}

async function withService(coda, url, settings = {}) {
  const keyFile = join(coda.plugin.state, 'test-service-key');
  await writeFile(keyFile, 'test-service-key');
  const env = { HOME: coda.plugin.state, CODEX_HOME: coda.plugin.state,
    CODA_PLUGIN_STATE: coda.plugin.state, CODA_PLUGIN_SETTINGS: JSON.stringify({ ...settings, 'codex.modelProviders': url ? ['test/responses'] : [] }),
    CODA_MODEL_PROVIDERS: JSON.stringify({ 'test/responses': { api: 'openai-responses', url, keyFile } }) };
  coda.spawn = async (command, args, options) => {
    const child = spawn(command, args, { ...options, env });
    child.exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    await once(child, 'spawn');
    return child;
  };
}

test('activation probes and publishes bundled and configured models against the runtime schema', { timeout: 10_000 }, async t => {
  const coda = await catalogHost(t, false);
  const served = await fakeResponses(t, ['served-model', 'x'.repeat(201)]);
  await withService(coda, served.url);
  const updated = Promise.withResolvers(), puts = [];
  const put = coda.put;
  coda.put = async (ref, body) => {
    const record = await put(ref, body);
    if (ref.kind === KIND) {
      puts.push(record);
      if (record.spec.models.length) updated.resolve(record);
    }
    return record;
  };
  t.after(() => deactivate());
  await activate(coda);
  const { id, spec } = await updated.promise;
  assert.deepEqual(puts.map(record => record.id), [id, id]);
  assert.deepEqual(puts[0].spec.models, []);
  assert.equal(spec.nativeAgent, native.id);
  assert.equal(spec.defaultModel, 'gpt-6.3-astra');
  assert.deepEqual(spec.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  assert.deepEqual(spec.models.find(model => model.id === spec.defaultModel).efforts, spec.efforts);
  assert.deepEqual(spec.models.filter(model => model.id.startsWith('test/responses/')),
    [{ id: 'test/responses/served-model', name: 'served-model', efforts: [] }]);
  assert.equal(spec.settlementOwner, undefined);
  assert.deepEqual(served.seen, [{ method: 'GET', path: '/v1/models', authorization: 'Bearer test-service-key' }]);
  await assert.rejects(access(join(coda.plugin.state, 'service-models')), { code: 'ENOENT' });
});

test('restart preserves the published catalog while a probe is pending and after it fails', async t => {
  const coda = await catalogHost(t), probe = Promise.withResolvers(), started = Promise.withResolvers();
  const model = { id: 'old-model', efforts: [{ id: 'high' }] };
  await coda.put({ kind: KIND, key: 'local' }, { spec: { agent: 'codex', title: 'Old', platform: 'darwin', isolated: true,
    models: [model], defaultModel: model.id, efforts: [{ id: 'high' }] } });
  const dispose = await registerIsolated(coda, { platform: 'darwin', discoverCatalog: () => { started.resolve(); return probe.promise; } });
  await started.promise;
  const [published] = await coda.list(KIND);
  assert.deepEqual(published.spec, { agent: 'codex', title: 'Codex', platform: 'darwin', nativeAgent: native.id, isolated: true,
    models: [model], defaultModel: model.id, efforts: [{ id: 'high' }], settlementOwner: 'friends' });
  const error = t.mock.method(console, 'error', () => {});
  probe.reject(new Error('probe failed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(error.mock.calls[0].arguments[0], /probe failed/);
  assert.deepEqual(await coda.list(KIND), [published]);
  await dispose();
});

test('disposing the runtime cancels an in-flight native catalog probe and removes its scratch directory', { timeout: 10_000 }, async t => {
  const coda = await catalogHost(t);
  const requested = Promise.withResolvers(), disconnected = Promise.withResolvers();
  const served = createServer((request, response) => {
    assert.equal(request.url, '/v1/models');
    response.once('close', disconnected.resolve);
    requested.resolve();
  });
  await new Promise(resolve => served.listen(0, '127.0.0.1', resolve));
  t.after(() => { served.close(); served.closeAllConnections(); });
  await withService(coda, 'http://127.0.0.1:' + served.address().port + '/v1');
  const spawnProbe = coda.spawn;
  let directory;
  coda.spawn = (command, args, options) => { directory = options.cwd; return spawnProbe(command, args, options); };
  const dispose = await registerIsolated(coda, { discoverCatalog: signal => discoverIsolatedCatalog(coda, signal) });
  t.after(dispose);
  await requested.promise;
  await dispose();
  await disconnected.promise;
  await assert.rejects(access(directory), { code: 'ENOENT' });
  assert.deepEqual((await coda.list(KIND))[0].spec.models, []);
});

async function admission(t, { bridges, query }) {
  const state = await mkdtemp(join(tmpdir(), 'codex-isolated-grant-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const host = createMockCoda({ plugin: { id: 'codex', state }, records: [native, ...bridges] });
  const coda = { ...host.coda, query };
  t.after(await registerIsolated(coda, { platform: 'darwin' }));
  t.after(() => host.close());
  const [record] = await host.coda.list(KIND, { scope: 'local' });
  const peer = { rootAuthor, machine };
  return { host, coda, admit: () => host.contribute(KIND, 'execution-grant', {
    record: { kind: KIND, id: record.id }, caller: { plugin: 'friends', machine: 'gateway', role: 'backend', delegatedFriend: peer },
    principal: ['friend', rootAuthor, machine], participant: randomUUID(), authorizationId: null,
  }) };
}

test('a missing Friends bridge is temporary, not a revoked grant', async t => {
  const none = await admission(t, { bridges: [], query: async () => assert.fail('no bridge to ask') });
  await assert.rejects(none.admit(), { code: 'service_unavailable' });
  const gone = await admission(t, { bridges: [], query: async () => assert.fail('no bridge to ask') });
  gone.coda.list = async kind => { if (kind === BRIDGE) throw gone.host.coda.error('not_found', '没有好友桥'); return gone.host.coda.list(kind); };
  await assert.rejects(gone.admit(), { code: 'service_unavailable' });
});

test('a bridge record without its execution-grant handler yet is temporary, not a revoked grant', async t => {
  const f = await admission(t, { bridges: [bridge], query: async () => { throw f.host.coda.error('not_found', '处理器尚未登记'); } });
  await assert.rejects(f.admit(), { code: 'service_unavailable' });
});

test('temporary bridge errors propagate; only an explicit null or another subject revokes', async t => {
  let answer;
  const f = await admission(t, { bridges: [bridge], query: async () => { if (answer instanceof Error) throw answer; return answer; } });
  answer = f.host.coda.error('timeout', '好友桥超时');
  await assert.rejects(f.admit(), { code: 'timeout' });
  answer = f.host.coda.error('service_unavailable', '好友桥不可用');
  await assert.rejects(f.admit(), { code: 'service_unavailable' });
  answer = null;
  assert.equal(await f.admit(), null);
  answer = { ...grant, subject: { kind: 'rootAuthor', key: 'other' } };
  assert.equal(await f.admit(), null);
  answer = { ...grant, subject: { kind: 'rootAuthor', key: rootAuthor } };
  assert.ok(await f.admit());
});

test('Codex rechecks a new managed selection on a resource change without relisting bundled models', { timeout: 10_000 }, async t => {
  const state = await mkdtemp(join(tmpdir(), 'codex-selection-'));
  const host = createMockCoda({ plugin: { id: 'codex', state }, records: [native] });
  t.after(async () => { await deactivate(); await host.close(); await rm(state, { recursive: true, force: true }); });
  await withService(host.coda, null, { 'codex.multipleAccounts': true });
  const missing = Promise.withResolvers(), ready = Promise.withResolvers(), probes = [];
  await activate({ ...host.coda, spawn(command, args, options) {
    probes.push(args);
    return host.coda.spawn(command, args, options);
  }, async put(ref, body) {
    const result = await host.coda.put(ref, body);
    if (ref.kind === KIND) {
      const { credentials } = result.spec.readiness;
      if (credentials.state === 'missing') missing.resolve(result.spec);
      if (credentials.state === 'ready') ready.resolve(result.spec);
    }
    return result;
  } });
  const initial = await missing.promise;
  assert.ok(initial.models.length);
  const root = join(state, 'accounts'), account = identity('fixture'), home = join(root, 'accounts', account);
  await mkdir(home, { recursive: true });
  const payload = { exp: Date.now() / 1000 + 3600, 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } };
  const access_token = 'x.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.x';
  await writeFile(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token } }));
  await writeFile(join(root, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ identity: account, alias: 'fixture' }] }));
  await writeFile(join(root, 'selection.json'), JSON.stringify({ account }));
  await host.coda.put({ kind: 'coda/resource@1', key: 'accounts' }, { spec: { type: 'accounts', resources: [{}] } });
  assert.deepEqual((await ready.promise).models, initial.models);
  assert.deepEqual(probes.map(args => args.includes('--credentials-only')), [false, true]);
  await assert.rejects(access(join(root, 'locks')), { code: 'ENOENT' });
});

test('bundled Codex models do not establish login and only a live Responses catalog counts', async t => {
  const coda = await catalogHost(t);
  const signal = new AbortController().signal;
  for (const models of [[], ['served-model']]) {
    const served = await fakeResponses(t, models);
    await withService(coda, served.url, { 'codex.multipleAccounts': true });
    const result = await discoverIsolatedCatalog(coda, signal);
    assert.ok(result.models.length);
    assert.equal(result.credentials, models.length ? 'ready' : 'missing');
    await assert.rejects(access(join(coda.plugin.state, 'accounts')), { code: 'ENOENT' });
  }
});

for (const mode of ['local', 'host', 'remote']) test(`the ${mode} catalog verifies the selected login without leasing or renewing it`, async t => {
  const coda = await catalogHost(t), served = await fakeResponses(t, []);
  await withService(coda, served.url, { 'codex.multipleAccounts': true, 'codex.accountHosting': mode });
  const holder = mode === 'remote' ? await catalogHost(t) : coda;
  const state = join(holder.plugin.state, 'accounts'), account = identity('fixture');
  const home = join(state, 'accounts', account);
  await mkdir(home, { recursive: true });
  await writeFile(join(state, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ identity: account, alias: 'fixture' }] }));
  await writeFile(join(state, 'selection.json'), JSON.stringify({ account }));
  if (mode !== 'local') {
    const hub = new CodexHub(holder);
    await hub.start();
    const remote = new CodexRemote({ openStream: (_, name, options) => hub.tokens(new Request('http://fixture/', options)) });
    remote.entries.set('holder', { id: 'pool', owner: 'holder' });
    const ipc = new AccountIpcServer(coda.plugin.state, mode === 'remote' ? remote : hub);
    await ipc.start();
    t.after(async () => { await ipc.stop(); await hub.stop(); });
  }
  const probe = async () => (await discoverIsolatedCatalog(coda, new AbortController().signal)).credentials;
  assert.ok(['missing', 'error'].includes(await probe()), 'the selected account has no auth.json');
  const login = async (id, exp) => {
    const payload = { exp, 'https://api.openai.com/auth': { chatgpt_account_id: id } };
    const access_token = 'x.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.x';
    await writeFile(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token } }));
    return probe();
  };
  const later = Date.now() / 1000 + 3600;
  assert.notEqual(await login('other', later), 'ready');
  assert.notEqual(await login('fixture', 1), 'ready');
  assert.equal(await login('fixture', later), 'ready');
  await assert.rejects(access(join(state, 'locks')), { code: 'ENOENT' });
});
