import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readFrames } from '@coda-console/protocol/frames';
import { createMockCoda, TEST_OWNER } from '../helpers/mock-coda.mjs';
import { probe } from '../helpers/nocturne-fixture.mjs';
import { registerRuntime as registerClaudeRuntime } from '../../plugins/claude/isolated-runtime.mjs';

const kind = 'coda/agent-runtime@1';
const uuid = { type: 'string', pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const protocol = {
  name: kind,
  streams: {
    'runtime-out': { shape: 'read', input: object({ participant: uuid, connection: uuid }) },
    'runtime-in': { shape: 'write', input: object({ connection: uuid }) },
  },
  operations: { forget: { input: object({ participant: uuid }), result: object({}) } },
};
const peer = { machine: randomUUID(), role: 'backend' };
peer.device = 'backend:' + peer.machine;
const friends = { machine: TEST_OWNER, plugin: 'friends' };
const frame = value => JSON.stringify(value) + '\n';

for (const plugin of ['claude', 'antigravity']) {
  test(`${plugin} publishes its Core-owned runtime and retains the Friends entry`, { timeout: 10000 }, async t => {
    if (plugin === 'antigravity') t.mock.property(process, 'platform', 'darwin');
    else {
      const sdk = new URL('./claude/fixture-sdk.mjs', import.meta.url).href;
      const hooks = registerHooks({ resolve(specifier, context, next) {
        if (specifier === '@anthropic-ai/claude-agent-sdk' && context.parentURL?.endsWith('/claude/friend-runtime.mjs'))
          return { url: sdk, shortCircuit: true };
        return next(specifier, context);
      } });
      t.after(() => hooks.deregister());
    }
    const { activate, deactivate } = await import(`../../plugins/${plugin}/friend-runtime.mjs`);
    const manifest = JSON.parse(await readFile(new URL(`../../plugins/${plugin}/package.json`, import.meta.url)));
    const state = await mkdtemp(join(tmpdir(), plugin + '-runtime-'));
    const host = createMockCoda({ plugin: { id: plugin, state, protocols: [protocol, ...manifest.contributes.protocols] } });
    const stopped = [];
    host.coda.isolated = { async stop(input) { stopped.push(input); } };
    const nativeSession = randomUUID();
    const launches = [];
    function launch(directory, url) {
      const closed = Promise.withResolvers();
      const stdout = new PassThrough(), stderr = new PassThrough();
      const child = { stdout, stderr, exited: closed.promise, kill() { stdout.end(); closed.resolve(); } };
      child.stdin = { async write(line, callback) {
        const { method, id, params } = JSON.parse(line);
        if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
          if (method !== 'session/new') assert.equal(params.sessionId, nativeSession);
          assert.equal(params.cwd, plugin === 'claude' ? '/project' : directory);
        }
        if (id !== undefined) stdout.write(frame({ jsonrpc: '2.0', id, result: { sessionId: nativeSession } }));
        callback?.();
      } };
      launches.push({ directory, url, child });
      return child;
    }
    host.coda.spawn = (_command, args, { cwd, env }) => {
      if (args[1] === '--forget-isolated') {
        return { stdout: new PassThrough(), stderr: new PassThrough(), exited: Promise.resolve({ code: 0 }) };
      }
      return launch(cwd, env.CODA_CLAUDE_FRIEND_MCP);
    };
    const old = await activate(host.coda, { launch: async run => {
      await mkdir(run.directory, { recursive: true });
      run.cwd = run.directory;
      run.child = launch(run.directory, run.router.url);
      run.closed = run.child.exited;
      run.signal.addEventListener('abort', () => run.child.kill(), { once: true });
    } });
    t.after(async () => {
      deactivate();
      await host.close();
      await Promise.all(launches.map(({ child }) => child.exited));
      await rm(state, { recursive: true, force: true });
    });
    const participant = randomUUID(), connection = randomUUID();
    const [entry] = await host.coda.list(kind);
    assert.equal(entry.spec.isolated, true);
    if (plugin === 'antigravity') {
      const { capabilities, readiness } = await probe(host, []);
      assert.equal(capabilities.isolation, 'os-sandbox');
      assert.equal(readiness.installed, false);
      assert.equal(readiness.catalog.state, 'error');
      assert.match(readiness.catalog.reason, /未安装/);
    }
    const ref = { kind, id: entry.id };
    const forget = caller => host.call(ref, 'forget', { participant }, { caller });
    const command = manifest.contributes.agents[0].isolated.command;
    assert.match(command, /agent\/isolated-entry\.mjs/);
    const legacy = await host.stream({ kind: plugin + '/friend-runtime@1', id: old }, 'session',
      new Request('http://runtime/?' + new URLSearchParams({ participant, connection, grant: randomUUID(), bridge: randomUUID() })), { caller: friends });
    const legacyRead = readFrames(legacy.body);
    assert.deepEqual((await legacyRead.next()).value, { ready: true });
    await legacyRead.return();

    for (const caller of [{ ...peer, role: 'client' }, { machine: TEST_OWNER, plugin: 'other' }])
      await assert.rejects(forget(caller), { code: 'forbidden' });
    // No Friends bridge is published here: the grant cannot be checked, which is not a refusal.
    await assert.rejects(forget({ friend: {} }), { code: 'service_unavailable' });
    assert.equal(stopped.length, 0);

    const scope = JSON.stringify(['core', peer.machine, entry.id]);
    const directory = join(state, 'isolated-sessions', createHash('sha256').update(scope).digest('hex'), participant);
    await mkdir(directory, { recursive: true });
    host.coda.isolated.stop = async input => {
      assert.ok((await stat(directory)).isDirectory());
      stopped.push(input);
    };
    const core = { machine: peer.machine, plugin: 'coda' };
    assert.deepEqual(await forget(core), {});
    assert.deepEqual(stopped, [{ runtime: entry.id, scope, participant }]);
    await assert.rejects(stat(directory), { code: 'ENOENT' });
  });
}

test('Claude retries an empty startup catalog after an authorized connection and keeps the published models', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const agent = 'claude-sdk';
  const host = createMockCoda({ plugin: { id: 'claude', protocols: [protocol] }, records: [
    { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'claude', agent } },
  ] });
  t.after(() => host.close());
  const model = { id: 'fixture-model', efforts: [{ id: 'high' }] };
  let probes = 0;
  const dispose = await registerClaudeRuntime(host.coda, { agent, title: 'Claude', async discoverCatalog() {
    if (++probes < 3) return { models: [] };
    return { models: [model], defaultModel: model.id };
  } });
  t.after(dispose);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  const [entry] = await host.coda.list(kind), record = { kind, id: entry.id };
  const request = { record, caller: peer, principal: ['backend', peer.machine], participant: randomUUID(), authorizationId: null };
  const admit = value => host.contribute(kind, 'execution-grant', value);
  assert.equal(probes, 1);
  assert.deepEqual(entry.spec.models, []);
  assert.equal(await admit({ ...request, caller: { ...peer, role: 'client' } }), null);
  assert.equal(probes, 1);
  await Promise.all([admit(request), admit(request)]);
  await settle();
  assert.equal(probes, 2);
  assert.ok(await admit(request));
  assert.equal(probes, 2);
  t.mock.timers.tick(30_000);
  assert.ok(await admit(request));
  await settle();
  const [published] = await host.coda.list(kind);
  assert.deepEqual(published.spec.models, [model]);
  assert.equal(published.spec.defaultModel, model.id);
  t.mock.timers.tick(30_000);
  assert.ok(await admit(request));
  assert.equal(probes, 3);
});

test('Claude forget removes the SDK transcript for the isolated directory only', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-isolated-transcript-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  const entry = fileURLToPath(new URL('../../plugins/claude/agent/entry.mjs', import.meta.url));
  async function fixture(name) {
    const cwd = join(root, name), sessionId = randomUUID();
    const project = join(config, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    await mkdir(cwd);
    await mkdir(project, { recursive: true });
    const transcript = join(project, sessionId + '.jsonl');
    await writeFile(transcript, frame({ type: 'user', uuid: randomUUID(), sessionId, cwd,
      timestamp: new Date().toISOString(), message: { role: 'user', content: 'fixture' } }));
    return { cwd, transcript };
  }
  const own = await fixture('own'), other = await fixture('other');
  for (let replay = 0; replay < 2; replay++) {
    await promisify(execFile)(process.execPath, [entry, '--forget-isolated'], {
      cwd: own.cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: config },
    });
    await assert.rejects(stat(own.transcript), { code: 'ENOENT' });
    assert.ok((await stat(other.transcript)).isFile());
  }
});

// 红包结算：三家原生适配器发布隔离运行时都声明结算归好友插件；好友桥答的执行授权里的 maxInflight、settlementRevision、requireSettlement、
// denied 原样交给 Core，subject 与 isolation 照旧拿掉、scope 照旧按隔离身份给，普通授权不变。
const R = `ed25519:${'a'.repeat(64)}`, M = `ed25519:${'b'.repeat(64)}`, M2 = `ed25519:${'c'.repeat(64)}`;
const G = randomUUID(), subject = { kind: 'rootAuthor', key: R };
const packetAnswers = [
  { subject, id: G, from: 0, to: 9_000_000_000_000, limit: Number.MAX_SAFE_INTEGER, maxInflight: 1, settlementRevision: 4, requireSettlement: true, isolation: { machine: M2, rootAuthor: R } },
  { subject, id: G, from: 0, to: 9_000_000_000_000, limit: 0, denied: { code: 'usage_unavailable', message: '红包有待核算的轮次，暂停开新轮' }, isolation: { machine: M2, rootAuthor: R } },
  { subject, id: G, from: 1, to: 10, limit: 3, totalLimit: 5 },
];
const passed = ({ subject: _, isolation: __, ...grant }) => grant;
for (const [plugin, agent] of [['claude', 'claude-sdk'], ['antigravity', 'antigravity']]) {
  test(`${plugin} declares Friends as the settlement owner and passes packet grant fields to Core unchanged`, async t => {
    const { registerRuntime } = await import(`../../plugins/${plugin}/isolated-runtime.mjs`);
    const native = { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin, agent } };
    const bridge = { kind: 'friends/agent-bridge@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'friends', spec: {} };
    const host = createMockCoda({ plugin: { id: plugin }, records: [native, bridge], protocols: [protocol] });
    let answer;
    const coda = { ...host.coda, query: async (_ref, operation) => (assert.equal(operation, 'execution-grant'), structuredClone(answer)) };
    const dispose = await registerRuntime(coda, { agent, title: plugin });
    t.after(async () => { await dispose(); await host.close(); });
    const [entry] = await host.coda.list(kind, { scope: 'local' });
    assert.equal(entry.spec.settlementOwner, 'friends');
    assert.equal(entry.spec.nativeAgent, native.id);
    const admit = () => host.contribute(kind, 'execution-grant', { record: { kind, id: entry.id }, caller: { delegatedFriend: { rootAuthor: R, machine: M } },
      principal: ['friend', R, M], participant: randomUUID(), authorizationId: null });
    for (answer of packetAnswers) {
      const scope = JSON.stringify(['friend', R, answer.isolation?.machine ?? M, entry.id]);
      assert.deepEqual(await admit(), { ...passed(answer), scope });
    }
  });
}

test('codex declares Friends as the settlement owner and passes packet grant fields to Core unchanged', async t => {
  const { registerIsolated } = await import('../../plugins/codex/lib/isolated-runtime.mjs');
  const native = { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'codex', agent: 'codex' } };
  const bridge = { kind: 'friends/agent-bridge@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'friends', spec: {} };
  const host = createMockCoda({ plugin: { id: 'codex', state: await mkdtemp(join(tmpdir(), 'codex-settle-')) }, records: [native, bridge], protocols: [protocol] });
  let answer;
  host.coda.query = async (_ref, operation) => (assert.equal(operation, 'execution-grant'), structuredClone(answer));
  const stop = await registerIsolated(host.coda, { platform: 'darwin' });
  t.after(async () => { await stop(); host.close(); await rm(host.coda.plugin.state, { recursive: true, force: true }); });
  const [entry] = await host.coda.list(kind, { scope: 'local' });
  assert.equal(entry.spec.settlementOwner, 'friends');
  const caller = { plugin: 'friends', machine: 'gateway', role: 'backend', delegatedFriend: { rootAuthor: R, machine: M } };
  for (answer of packetAnswers) {
    const got = await host.contribute(kind, 'execution-grant', { record: { kind, id: entry.id }, caller, principal: ['friend', R, M], participant: randomUUID(), authorizationId: null });
    assert.deepEqual(got, { ...passed(answer), scope: JSON.stringify(['friend', R, answer.isolation?.machine ?? M]) });
  }
});

// 旧宿主（Level 61–68）的 coda/agent-runtime@1 schema 不认 settlementOwner，整条 invalid_input 拒收；
// 三家适配器都退回不带它发布，隔离运行时照常上线，普通借用不受影响。
function legacySchema(coda) {
  const put = coda.put.bind(coda), refused = [];
  coda.put = async (ref, value) => {
    if (ref.kind === kind && 'settlementOwner' in value.spec) {
      refused.push(value.spec);
      throw Object.assign(new Error('additionalProperties'), { code: 'invalid_input' });
    }
    return put(ref, value);
  };
  return refused;
}
for (const [plugin, agent] of [['claude', 'claude-sdk'], ['antigravity', 'antigravity']]) {
  test(`${plugin} falls back to publishing without settlementOwner when an older host rejects it`, async t => {
    const { registerRuntime } = await import(`../../plugins/${plugin}/isolated-runtime.mjs`);
    const native = { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin, agent } };
    const host = createMockCoda({ plugin: { id: plugin }, records: [native], protocols: [protocol] });
    const refused = legacySchema(host.coda);
    const dispose = await registerRuntime(host.coda, { agent, title: plugin,
      discoverCatalog: async () => ({ models: [{ id: 'm', title: 'M' }], defaultModel: 'm', efforts: [] }) });
    t.after(async () => { await dispose(); await host.close(); });
    if (plugin === 'antigravity') await probe(host, [{ provider: 'nocturne', spec: { interface: 'lend@1' } }]);
    else await t.waitFor(async () => assert.equal((await host.coda.list(kind))[0].spec.defaultModel, 'm'));
    const [entry] = await host.coda.list(kind, { scope: 'local' });
    assert.equal(entry.spec.nativeAgent, native.id);
    assert.equal(entry.spec.defaultModel, 'm', '模型目录更新同样走降级发布');
    assert.equal('settlementOwner' in entry.spec, false);
    assert.deepEqual(refused.map(spec => [!!spec.capabilities, !!spec.readiness]), [[true, true], [false, false]],
      '先仅移除元数据，结算字段也被拒收后，更新目录沿用旧格式');
  });
}

test('codex falls back to publishing without settlementOwner when an older host rejects it', async t => {
  const { registerIsolated } = await import('../../plugins/codex/lib/isolated-runtime.mjs');
  const native = { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'codex', agent: 'codex' } };
  const host = createMockCoda({ plugin: { id: 'codex', state: await mkdtemp(join(tmpdir(), 'codex-legacy-')) }, records: [native], protocols: [protocol] });
  const refused = legacySchema(host.coda);
  const stop = await registerIsolated(host.coda, { platform: 'darwin' });
  t.after(async () => { await stop(); host.close(); await rm(host.coda.plugin.state, { recursive: true, force: true }); });
  const [entry] = await host.coda.list(kind, { scope: 'local' });
  assert.equal(entry.spec.nativeAgent, native.id);
  assert.equal('settlementOwner' in entry.spec, false);
  assert.deepEqual(refused.map(spec => [!!spec.capabilities, !!spec.readiness]), [[true, true], [false, false]]);
});
