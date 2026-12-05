// The space node is a loopback fixture. HTTP ingress, attestation, directory sync, plugin hosts,
// project sessions, reverse MCP and execution receipts run on the pinned Core.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFrames, writeFrames } from '@coda-console/protocol/frames';
import { RUNTIME_GATEWAY, targetId } from '../../../plugins/friends/lib/agent-gateway.mjs';
import { BRIDGE, RUNTIME } from '../../../plugins/friends/lib/agent-lending.mjs';

const pin = 'f00cc14497d3ac39f40071d3b72e37a91d968735';
const core = process.env.FRIENDS_CORE57_BACKEND;
const friendsPath = fileURLToPath(new URL('../../../plugins/friends', import.meta.url));
const scope = 'coda-space/shared-friends-test';
const kind = RUNTIME_GATEWAY;
const model = 'fixture-model';
const ndjson = { 'content-type': 'application/x-ndjson' };

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function answered(response) {
  if (response.ok) return response;
  const { error } = await response.json();
  throw Object.assign(new Error(error.message), error);
}

async function nativeFixture(dir, id = 'gateway-test-agent') {
  const lend = id === 'claude', compatibility = 'claude/friend-runtime@1';
  await mkdir(dir);
  if (lend) await copyFile(new URL('../../../plugins/claude/isolated-runtime.mjs', import.meta.url), join(dir, 'isolated-runtime.mjs'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: id, version: '1.0.0', main: 'main.mjs', engines: { coda: 57 },
    uses: lend ? { 'coda/agent@1': ['read'] } : { [kind]: ['runtime'] },
    ...(lend ? { optionalUses: { [BRIDGE]: ['execution-grant'] } } : {}),
    contributes: {
      protocolImplementations: [RUNTIME, ...(lend ? [compatibility] : [])],
      ...(lend ? { protocols: [{ name: compatibility, title: 'Friend fixture', spec: { type: 'object' }, status: { type: 'object' },
        permissions: { session: { title: 'Fixture ACP', streams: ['session'], operations: ['forget'], read: true } },
        streams: { session: { shape: 'http', subprotocol: 'fixture/1', input: { type: 'object', additionalProperties: true } } },
        operations: { forget: { input: { type: 'object' }, result: { type: 'object' } } } }] } : {}),
      friendStreams: [{ kind: RUNTIME, streams: ['runtime-out', 'runtime-in', 'runtime-result'] }],
      agents: [{ id: 'claude-sdk', displayName: 'Fixture', command: 'true', modes: { safe: [], default: 'manual', manual: 'review-writes', auto: null, full: null }, icon: { light: 'icon.pdf', template: true } }],
    },
  }));
  await writeFile(join(dir, 'icon.pdf'), '%PDF-1.4\n%%EOF\n');
  await writeFile(join(dir, 'main.mjs'), `
    import { basename } from 'node:path';
    ${lend ? "import { registerRuntime } from './isolated-runtime.mjs';" : ''}
    export async function activate(coda) {
      coda.protocols.register('fixture', 'unauthorized', async ({ record, name, search }) => {
        try {
          if (name === 'catalog') await coda.query(record, name, {});
          else {
            const response = await coda.openStream(record, name, {
              search, ...(name === 'runtime-out' ? {} : { body: '\\n' }),
              headers: { 'coda-core-origin': 'forged', 'coda-stream-origin': 'forged' },
            });
            await response.body?.cancel();
          }
        } catch (error) { return error.code; }
        return 'accepted';
      });
      ${lend ? `
      const kind = '${RUNTIME}', connections = new Map(), addresses = new Map(), prompts = [], replies = new Map(), cancelled = [];
      await coda.handle('${compatibility}', 'forget', () => ({}));
      await coda.stream('${compatibility}', 'session', () => new Response('legacy session'));
      await coda.put({ kind: '${compatibility}', key: 'legacy' }, { spec: {} });
      coda.protocols.register('fixture', 'publish', ({ nativeAgent }) => coda.put({ kind, key: 'local' }, {
        spec: { nativeAgent, agent: 'claude-sdk', title: 'Shared friend', models: [{ id: '${model}' }], defaultModel: '${model}',
          efforts: [], platform: 'fixture', isolated: true }, status: {},
      }));
      coda.protocols.register('fixture', 'control', ({ callback, end, drop } = {}) => {
        const prompt = prompts.find(p => p.id === (callback?.id ?? end ?? drop));
        if (callback) void connections.get(prompt.connection).forward({ method: 'POST', server: 'workspace',
          body: JSON.stringify({ jsonrpc: '2.0', id: callback.key, method: 'tools/call',
            params: { name: callback.name, arguments: callback.args } }) }, new AbortController().signal)
          .then(answer => replies.set(callback.key, JSON.parse(answer.body))).catch(() => {});
        if (end) connections.get(prompt.connection).answer(end, { stopReason: 'end_turn', usage: { inputTokens: 3 } });
        if (drop) connections.get(prompt.connection).stop.abort();
        return { prompts, replies: [...replies], cancelled };
      });
      await registerRuntime({
        ...coda,
        stream: (kind, name, handler) => coda.stream(kind, name, (request, ctx) => {
          if (name === 'runtime-out') addresses.set(ctx.input.participant, ctx.input.connection);
          return handler(request, ctx);
        }),
      }, {
        agent: 'claude-sdk', title: 'Shared friend',
        async open({ directory, forward, stop }) {
          const participant = basename(directory), connection = addresses.get(participant);
          let output;
          const stream = new ReadableStream({ start(controller) { output = controller; } });
          const answer = (id, result) => output.enqueue({ jsonrpc: '2.0', id, result });
          const done = new Promise(resolve => stop.signal.addEventListener('abort', () => {
            connections.delete(connection);
            output.close();
            resolve();
          }, { once: true }));
          connections.set(connection, { answer, forward, stop });
          return { output: stream, done, async send(acp) {
            if (acp.method === 'session/prompt') {
              prompts.push({ id: acp.id, connection, session: acp.params.sessionId,
                text: acp.params.prompt.filter(part => part.type === 'text').map(part => part.text).join(' ') });
            } else if (acp.method === 'session/cancel') {
              cancelled.push(connection);
              answer(prompts.findLast(p => p.connection === connection).id, { stopReason: 'cancelled' });
            } else if (acp.id) {
              const models = { currentModelId: '${model}', availableModels: [{ modelId: '${model}', name: 'Fixture' }] };
              answer(acp.id, acp.method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
                : acp.method === 'session/new' ? { sessionId: participant, models } : { models });
            }
          } };
        },
      });` : ''}

    }
  `);
}

test('pinned Core 57 shares the Friends original gateway, execution quotas and receipts across two project machines', { skip: !core, timeout: 30_000 }, async t => {
  assert.equal(execFileSync('git', ['-C', core, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), pin);
  const load = path => import(pathToFileURL(join(core, path)).href);
  const [{ start }, { productServer }, { crossingOf }, { readPlugin }, { generateIdentity, signBinding, signCert },
    { ContractError }, { API_LEVEL }, { until }, { borrowerExecutionProof, executionHash, readExecutionFrame }, { executionRoute }] = await Promise.all([
    'test/server.mjs', 'src/transport/http.mjs', 'src/crossing/index.mjs', 'src/components/plugins/plugin-rules.mjs',
    'src/domain/accord.mjs', 'src/domain/errors.mjs', 'src/components/plugins/plugin-extensions.mjs', 'test/until.mjs',
    'src/components/session-config/runtime-executions.mjs', 'src/components/session-config/remote-runtime.mjs',
  ].map(load));
  assert.equal(API_LEVEL, 57);

  const dir = await mkdtemp(join(tmpdir(), 'friends-core57-'));
  const hosts = [], servers = [];
  t.after(async () => {
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    await Promise.all(hosts.map(host => host.close({ stopSessions: true })));
    await rm(dir, { recursive: true, force: true });
  });
  const fixturePath = join(dir, 'fixture');
  await nativeFixture(fixturePath);
  const lenderFixture = join(dir, 'claude');
  await nativeFixture(lenderFixture, 'claude');
  const actual = () => readPlugin(friendsPath, { kind: 'builtin' });
  const fixture = () => readPlugin(fixturePath, { kind: 'builtin' });
  let now = 2;
  const identity = generateIdentity();
  async function boot(name, plugins = []) {
    const host = await start({ root: join(dir, name), now: () => now, space: false,
      plugins: { catalog: new Map(plugins.map(plugin => [plugin.id, plugin])) } });
    hosts.push(host);
    const { service, store, connection } = host;
    store.now = service.now;
    assert.equal(store.schemaVersion(), 277);
    service.friends.friendScope = () => scope;
    const api = async (path, value) => (await answered(await fetch(`http://127.0.0.1:${connection.port}${path}`, {
      method: value === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: value === undefined ? undefined : JSON.stringify(value),
    }))).json();
    return { service, store, api, connection, name, id: service.serviceID };
  }
  const [lender, hub, a, b] = await Promise.all([
    boot('lender', [actual(), readPlugin(lenderFixture, { kind: 'builtin' })]), boot('hub', [actual()]), boot('project-a', [fixture()]), boot('project-b', [actual()]),
  ]);
  const space = [hub, a, b], peers = new Map(), serversById = new Map(), offline = new Set(), forwarded = [], wire = new Map();
  const friend = node => ({ friend: true, node, device: 'node:' + node, scope });
  function bind(receiver, sender, node, cert) {
    const machine = sender.service.friends.identity;
    receiver.service.friends.acceptBinding(friend(node), {
      binding: signBinding({ author: cert ? identity.author : machine.author, id: node, version: now, scope, endpoint: node, cert }, machine.privateKey),
    });
  }
  const certOf = machine => signCert({ key: machine.service.friends.identity.author, from: 0, until: 100 }, identity.privateKey);
  function link(machine) {
    const node = machine.name;
    peers.set(machine.id, node);
    bind(machine, lender, lender.name);
    bind(lender, machine, node, certOf(machine));
  }
  for (const machine of space) machine.service.friends.setCert({ root: identity.author, cert: certOf(machine) });
  const localUrl = async (machine, admit) => {
    const server = productServer(machine.service, {}, admit);
    servers.push(server);
    return listen(server);
  };
  const friendURL = await localUrl(lender, req => {
    const node = req.headers['test-node'];
    assert.ok([...peers.values()].includes(node));
    return friend(node);
  });
  const intruder = await localUrl(hub, req => ({
    stranger: { backend: 'stranger', device: 'backend:stranger', space: scope },
    client: { device: 'client' },
    'other-space': { backend: req.headers['test-sender'], device: 'backend:' + req.headers['test-sender'], space: 'other-space' },
    'valid-peer': { backend: req.headers['test-sender'], device: 'backend:' + req.headers['test-sender'], space },
    friend: friend('unbound'),
  })[req.headers['test-node']]);
  for (const machine of [...space, lender]) {
    const { service, id } = machine;
    service.directoryRecords.own('machines', () => [{ name: id, spec: { name: machine.name, delegationKey: service.friends.delegationKey() } }]);
    serversById.set(id, await localUrl(machine, req => {
      const backend = req.headers['test-node'];
      assert.ok(space.some(peer => peer.id === backend && backend !== id));
      return { backend, device: 'backend:' + backend, space: scope };
    }));
    const request = async ({ owner }, path, options) => {
      if (offline.has(owner)) throw new ContractError('peer_offline', 'original gateway offline');
      const { method, headers, body, signal } = options;
      if (owner === hub.id && headers?.['coda-core-origin'])
        wire.set(path.split('?')[0], { id, path, method, claim: headers['coda-core-origin'], ...(path === '/v1/calls' ? { body } : {}) });
      return answered(await fetch(serversById.get(owner) + path, {
        method, headers: { ...headers, 'test-node': id }, body, signal, ...(body ? { duplex: 'half' } : {}),
      }));
    };
    service.crossingModule = crossingOf({
      backends: async () => space.map(({ id: owner, name }) => ({ owner, name })),
      exchange: async (method, holder, path, { body, headers, signal }) => (await request(holder, path, {
        method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers }, signal,
      })).json(),
      open: request,
      async call(method, path, { body } = {}) {
        if (path === '/status') return { node: peers.get(id) };
        if (path === '/peers') return { peers: [{ node: lender.name, ip: '100.64.0.4' }] };
        assert.equal(path, '/dial/100.64.0.4/v1/directory');
        return (await answered(await fetch(friendURL + '/v1/directory', { method, headers: { 'test-node': peers.get(id) }, body: JSON.stringify(body) }))).json();
      },
      async fetch(path, { method, body, signal, headers }) {
        const prefix = '/dial/100.64.0.4';
        assert.ok(path.startsWith(prefix + '/'));
        const route = path.slice(prefix.length);
        forwarded.push({ id, route });
        const response = await answered(await fetch(friendURL + route, { method, body, signal,
          headers: { ...headers, 'test-node': peers.get(id) }, ...(body ? { duplex: 'half' } : {}) }));
        return { status: response.status, headers: Object.fromEntries(response.headers),
          stream: response.body ? Readable.fromWeb(response.body) : Readable.from([]) };
      },
    }, (owner, subject) => service.friends.coreClaim(owner, subject, id));
  }
  const control = (args = {}) => lender.service.views.pluginHost.contribute('claude', 'fixture', 'control', args);
  await Promise.all([lender.service.plugins.install('claude'), lender.service.plugins.install('friends'),
    a.service.plugins.install('gateway-test-agent')]);
  const { agentResourceId } = await load('src/components/session-config/agent-resources.mjs');
  const resource = agentResourceId(lender.id, 'claude-sdk');
  await lender.service.views.pluginHost.module('claude');
  assert.equal(lender.service.protocols.list(RUNTIME)[0].spec.nativeAgent, resource);
  const { id: providerId } = await lender.service.views.pluginHost.contribute('claude', 'fixture', 'publish', { nativeAgent: resource });
  const author = lender.service.friends.identity.author;
  const self = (operation, input = {}) => lender.service.views.pluginHost.querySelf('friends', 'agents.' + operation, input);
  const root = { kind: 'rootAuthor', key: identity.author };
  const runtimeTarget = ({ grant }) => targetId(author, grant + '\0' + providerId);
  async function installGateway(machine) {
    await machine.service.plugins.install('friends');
    return until(() => machine.service.protocols.list(kind)[0], 'Friends original record');
  }

  link(hub);
  await until(() => lender.service.protocols.list(kind)[0] && lender.service.protocols.list(BRIDGE)[0], 'lender gateway and bridge');
  const initialGrant = await until(async () => {
    try { return await self('grant', { subject: root, agent: resource, label: '原网关' }); }
    catch (error) { if (error.code !== 'invalid_input') throw error; }
  }, 'certified friend grant');
  const target = runtimeTarget(initialGrant);
  const original = await installGateway(hub);
  const record = { kind, id: original.id };
  await Promise.all(space.map(({ service }) => service.recordDirectoryHost.follow()));
  const catalog = (machine, owner = hub.id, ref = record) =>
    machine.service.protocolCalls.query(ref, 'catalog', {}, randomUUID(), { parent: ref, owner }).then(({ result }) => result);
  const gatewayOffer = async machine => (await catalog(machine)).targets.find(item => item.id === target);
  await until(() => gatewayOffer(hub), 'signed offer on its original gateway');
  for (const machine of [a, b]) {
    const projection = await until(() => machine.service.protocolMirror.copy(kind, original.id), 'Friends gateway projection');
    await until(() => hub.service.callKernelHost.delegationKeyOf(machine.id) === machine.service.friends.delegationKey(), 'project Core verification key');
    assert.deepEqual((await gatewayOffer(machine))?.runtime, { id: providerId, author });
    assert.equal(machine.service.protocols.get(kind, original.id), null);
    assert.equal(projection.owner, hub.id);
    await until(() => machine.service.agentResources.listed().some(entry => entry.gateway === original.id), 'signed Friends catalog');
  }
  for (const plugin of ['friends', 'claude', 'antigravity']) {
    const path = fileURLToPath(new URL(`../../../plugins/${plugin}`, import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [join(core, 'src/adapters/coda/plugin-check.mjs'),
      hub.service.mcpSocket, 'check', path, '--manifest', '--json']);
    const realCheck = JSON.parse(stdout);
    assert.equal(realCheck.ok, true, realCheck.text);
    t.diagnostic(`Core 57 plugin_check ${plugin}: ${JSON.stringify(realCheck.summary)}`);
  }

  const agent = 'claude-sdk';
  for (const machine of [a, b]) {
    const work = join(dir, machine.name + '-work');
    await mkdir(work);
    await writeFile(join(work, 'source.txt'), machine.name);
    machine.work = work;
    machine.project = await machine.api('/v1/projects', { name: machine.name, path: work });
  }
  const first = (machine, text = machine.name, agentTarget = target) => machine.api('/v1/threads', { requestId: randomUUID(), projectId: machine.project.id, agent,
    settings: { agentTarget, mode: 'review-writes' }, checkout: { kind: 'original' }, text });
  const next = (machine, thread, text) => machine.api(`/v1/threads/${thread.id}/messages`, { requestId: randomUUID(), text });
  const promptAt = (machine, input, text) => until(async () => {
    const found = (await control()).prompts.find(p => p.text.endsWith(text));
    const operation = machine.store.operation(input.operation.requestId);
    if (!found) assert.ok(!['failed', 'unknown'].includes(operation.stage), JSON.stringify(operation));
    return found;
  }, 'prompt ' + text);
  const stage = (machine, input, expected) => until(() => {
    const operation = machine.store.operation(input.operation.requestId);
    if (operation.stage === expected) return true;
    assert.ok(!['completed', 'failed', 'unknown'].includes(operation.stage), JSON.stringify(operation));
  }, () => JSON.stringify(machine.store.operation(input.operation.requestId)));
  const [inputA, inputB] = await Promise.all([first(a), first(b)]);
  const runs = await Promise.all([[a, inputA], [b, inputB]].map(async ([machine, input]) => {
    const prompt = await promptAt(machine, input, machine.name), { thread } = input;
    const binding = machine.store.participant(thread.participantId).binding;
    assert.deepEqual(binding, { version: 1, mode: 'remote-mcp', agent, target,
      provider: { kind: 'gateway', gateway: original.id, machine: hub.id }, runtime: { id: providerId, author } });
    const callback = async (name, args) => {
      const key = randomUUID();
      await control({ callback: { id: prompt.id, key, name: 'workspace__' + name, args } });
      return () => until(async () => new Map((await control()).replies).get(key), 'MCP reply ' + key);
    };
  const read = await callback('read_file', { path: 'source.txt' });
    assert.equal((await read()).result.content[0].text, machine.name);
  const write = await callback('write_file', { path: 'draft.txt', text: machine.name });
    const request = await until(() => machine.store.one("SELECT id FROM requests WHERE thread_id = ? AND kind = 'permission' AND state = 'pending'", thread.id),
      'approval ' + machine.name);
    for (const peer of [lender, ...space].filter(peer => peer !== machine)) {
      assert.equal(peer.store.one('SELECT id FROM requests WHERE id = ?', request.id), null);
      assert.equal(peer.store.one('SELECT id FROM threads WHERE id = ?', thread.id), null);
    }
    await assert.rejects(readFile(join(machine.work, 'draft.txt')), { code: 'ENOENT' });
    await machine.api(`/v1/threads/${thread.id}/requests/${request.id}`,
      { submissionId: randomUUID(), answer: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    assert.equal(Boolean((await write()).result.isError), false);
    assert.equal(await readFile(join(machine.work, 'draft.txt'), 'utf8'), machine.name);
    return { machine, input, prompt, binding };
  }));

  await assert.rejects(b.service.protocolCalls.open(record, 'runtime-in', { method: 'POST', owner: hub.id,
    search: '?' + new URLSearchParams({ target, connection: runs[0].prompt.connection }), headers: ndjson,
    signal: new AbortController().signal, caller: {}, body: writeFrames([{ probe: true }]),
  }), { code: 'forbidden' });
  const cancelPath = `/v1/threads/${inputA.thread.id}/cancel`;
  const { fingerprint } = await a.api(cancelPath);
  await a.api(cancelPath, { fingerprint });
  await until(async () => (await control()).cancelled.length === 1, 'native cancellation');
  assert.deepEqual((await control()).cancelled, [runs[0].prompt.connection]);
  await until(() => a.store.turn(a.store.input(inputA.input.id).turnId).stopReason === 'cancelled', 'project cancellation receipt');
  assert.notEqual(b.store.operation(inputB.operation.requestId).stage, 'unknown');
  await control({ drop: runs[1].prompt.id });
  await stage(b, inputB, 'unknown');
  assert.notEqual(a.store.operation(inputA.operation.requestId).stage, 'unknown');

  link(b);
  const alternate = await installGateway(b);
  const alternateRef = { kind, id: alternate.id };
  const choices = machine => machine.service.agentResources.listed().filter(row => row.agentTarget === 'coda://agents/' + target);
  await until(() => choices(b)[0]?.gateway === alternate.id && a.service.protocolMirror.copy(kind, alternate.id), 'alternate gateway');
  await until(() => a.service.agentResources.gateways.get(alternate.id)?.targets.length, 'alternate authenticated catalog');
  assert.deepEqual(choices(b).map(row => row.gateway), [alternate.id]);
  assert.deepEqual(choices(a).map(row => row.gateway), [hub.id < b.id ? original.id : alternate.id]);
  assert.deepEqual((await catalog(b, b.id, alternateRef)).targets[0].runtime, { id: providerId, author });
  assert.equal(b.service.agentResources.runtimeTarget(runs[1].binding).gateway, original.id);

  const execution = { providerId, executionId: runs[1].prompt.id };
  const usage = { kind: 'coda/usage@1', id: 'local' };
  const lookup = refresh => b.service.protocolCalls.query(usage, 'execution',
    { ...execution, refresh }, randomUUID(), { parent: usage }).then(({ result }) => result.fact);
  assert.equal((await lookup(false)).state, 'pending');
  offline.add(hub.id);
  await assert.rejects(lookup(true), { code: 'peer_offline' });
  const savedThread = b.store.thread(inputB.thread.id);
  await assert.rejects(b.service.agentRun(savedThread, b.store.checkout(savedThread.checkoutId)), { code: 'peer_offline' });
  offline.delete(hub.id);
  assert.equal((await lookup(true)).state, 'unknown');
  const resumeAt = forwarded.length;
  const resumed = await next(b, inputB.thread, 'resumed');
  const resumedPrompt = await promptAt(b, resumed, 'resumed');
  assert.equal(resumedPrompt.session, runs[1].prompt.session);
  assert.ok(forwarded.length > resumeAt);
  assert.ok(forwarded.slice(resumeAt).every(call => call.id === hub.id));
  assert.deepEqual(b.store.participant(inputB.thread.participantId).binding, runs[1].binding);
  await control({ end: resumedPrompt.id });
  await stage(b, resumed, 'completed');

  const fresh = await first(b, 'new through local gateway');
  const freshPrompt = await promptAt(b, fresh, 'new through local gateway');
  assert.equal(b.store.participant(fresh.thread.participantId).binding.provider.gateway, alternate.id);
  await control({ end: freshPrompt.id });
  await stage(b, fresh, 'completed');

  const participant = randomUUID(), connection = randomUUID();
  const addresses = { 'runtime-out': { participant, connection }, 'runtime-in': { connection },
    'runtime-result': { participant, executionId: randomUUID() } };
  const before = forwarded.length;
  const ordinary = (name, search) => a.service.views.pluginHost.contribute('gateway-test-agent', 'fixture', 'unauthorized', { record, name, search });
  assert.equal(await ordinary('catalog'), 'forbidden');
  for (const [name, address] of Object.entries(addresses)) {
    const search = '?' + new URLSearchParams({ target, ...address });
    assert.equal(await ordinary(name, search), 'forbidden');
    const path = `/v1/records/${kind}/${record.id}/streams/${name}`;
    const response = await fetch(`http://127.0.0.1:${a.connection.port}` + path + search, {
      method: name === 'runtime-out' ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${a.connection.token}`, 'coda-core-origin': 'forged' },
      ...(name === 'runtime-out' ? {} : { body: '{}\n' }),
    });
    assert.equal((await response.json()).error.code, 'forbidden');
  }
  assert.deepEqual([...wire.keys()].map(path => path.split('/').at(-1)).sort(),
    ['calls', 'runtime-in', 'runtime-out', 'runtime-result']);
  for (const { id, path, method, body, claim } of wire.values()) {
    const catalog = path === '/v1/calls';
    const send = (node, header, destination = path, content = body) => fetch(intruder + destination, {
      method, body: method === 'GET' ? undefined : content ?? '{}\n',
      headers: { 'test-node': node, 'test-sender': id, ...(catalog ? { 'content-type': 'application/json' } : ndjson),
        ...(header ? { 'coda-core-origin': header } : {}) },
    });
    for (const node of ['stranger', 'client', 'other-space', 'friend']) {
      const response = await send(node, claim);
      assert.ok(!response.ok, node + ' reached ' + path);
      await response.body?.cancel();
    }
    const signed = JSON.parse(Buffer.from(claim, 'base64url'));
    const corrupt = Buffer.from(JSON.stringify({ ...signed, signature: '0'.repeat(128) })).toString('base64url');
    for (const header of [undefined, corrupt]) {
      const response = await send('valid-peer', header);
      assert.equal((await response.json()).error.code, 'forbidden');
    }
    const spoof = catalog
      ? await send('valid-peer', claim, path, JSON.stringify({ ...JSON.parse(body), caller: { core: true, machine: id } }))
      : await send('valid-peer', claim, path + '&core=true&machine=' + encodeURIComponent(id));
    assert.ok(!spoof.ok, 'self-reported caller reached ' + path);
    await spoof.body?.cancel();
  }
  assert.equal(forwarded.length, before);
  // A real signed root directory is visible to both independently bound machines.
  const machine = { kind: 'machine', key: hub.service.friends.identity.author };
  const rootOne = await self('grant', { subject: root, agent: resource, label: '审阅', quota: { from: 2, to: 5, limit: 2 } });
  const rootTwo = await self('grant', { subject: root, agent: resource, label: '审阅' });
  const machineOnly = await self('grant', { subject: machine, agent: resource, label: '只给网关' });
  assert.deepEqual([rootOne.status, rootTwo.status, machineOnly.status], ['available', 'available', 'available'],
    JSON.stringify({ rootOne, rootTwo, machineOnly }));
  const ids = [rootOne, rootTwo, machineOnly].map(runtimeTarget);
  assert.equal(new Set(ids).size, 3);
  const resync = () => { for (const borrower of [hub, b]) borrower.service.recordDirectoryHost.resyncFriend('node:' + lender.name); };
  resync();
  const offers = (borrower, originalRef = record) => catalog(borrower, borrower.id, originalRef);
  await until(async () => (await offers(hub)).targets.filter(row => ids.includes(row.id)).length === 3, 'signed v2 catalog on root machine');
  const hubRows = new Map((await offers(hub)).targets.map(row => [row.id, row]));
  assert.deepEqual(ids.map(id => hubRows.get(id).title), [`审阅 · ${ids[0].slice(0, 8)}`, `审阅 · ${ids[1].slice(0, 8)}`, '只给网关']);
  assert.deepEqual(hubRows.get(ids[0]).runtime, { id: providerId, author });
  assert.equal((await offers(b, alternateRef)).targets.some(row => row.id === ids[2]), false);
  await until(async () => (await offers(b, alternateRef)).targets.filter(row => ids.slice(0, 2).includes(row.id)).length === 2, 'signed v2 catalog on second root machine');

  const edited = await self('edit', { grant: rootTwo.grant, label: '' });
  resync();
  assert.equal(edited.target, rootTwo.target);
  const lenderName = lender.service.protocols.get('coda/machine@1', lender.id).spec.name;
  await until(async () => (await offers(hub)).targets.find(row => row.id === ids[1])?.title === `Fixture · ${lenderName}`, 'gateway fallback name');

  // The borrowed v2 runtime relays through the real friend ingress and a host-approved local delegation to the native provider.
  const viaRoot = await first(a, 'v2 root prompt', ids[0]);
  const rootPrompt = await promptAt(a, viaRoot, 'v2 root prompt');
  await control({ end: rootPrompt.id });
  await stage(a, viaRoot, 'completed');
  const rechecked = await a.service.protocolCalls.query(usage, 'execution',
    { providerId, executionId: rootPrompt.id, refresh: true }, randomUUID(), { parent: usage });
  assert.equal(rechecked.result.fact.state, 'completed');
  assert.equal(rechecked.result.fact.authorizationId, rootOne.grant);
  assert.deepEqual(rechecked.result.fact.usage, { input: 3 });

  const gatewayRef = lender.service.protocols.list(kind)[0];
  const bridgeRef = lender.service.protocols.list(BRIDGE)[0];
  const openFriend = (node, ref, name, input, { headers, body } = {}) => fetch(friendURL + `/v1/records/${ref.kind}/${ref.id}/streams/${name}?` + new URLSearchParams(input),
    { method: body === undefined ? 'GET' : 'POST', headers: { 'test-node': node, ...headers }, body });
  const runtimeOut = (node, id, options, participant = randomUUID()) =>
    openFriend(node, gatewayRef, 'runtime-out', { target: id, participant, connection: randomUUID() }, options);
  const acpOut = (node, grant, extra) => openFriend(node, bridgeRef, 'acp-out', { grant, participant: randomUUID(), connection: randomUUID(), callback: randomUUID(), ...extra });
  for (const borrower of [hub, b]) {
    const direct = await answered(await runtimeOut(borrower.name, ids[1]));
    await direct.body.cancel();
    const delegated = await answered(await acpOut(borrower.name, rootTwo.grant));
    assert.equal(await delegated.text(), 'legacy session');
  }
  const denied = async (request, code = 'forbidden') => {
    const response = await request;
    assert.equal(response.ok, false);
    assert.equal((await response.json()).error.code, code);
  };
  await denied(runtimeOut(b.name, ids[2]));

  const bare = generateIdentity();
  peers.set('bare', 'bare');
  lender.service.friends.acceptBinding(friend('bare'), { binding: signBinding({
    author: bare.author, id: 'bare', version: now, scope, endpoint: 'bare',
  }, bare.privateKey) });
  await denied(runtimeOut('bare', ids[1]));
  await denied(acpOut('bare', rootTwo.grant));
  const forged = { rootAuthor: identity.author, delegatedFriend: { rootAuthor: identity.author } };
  const spoofHeaders = { 'x-coda-caller': Buffer.from(JSON.stringify({ friend: forged })).toString('base64url') };
  await denied(runtimeOut('bare', ids[1], { headers: spoofHeaders }));
  await denied(acpOut('bare', rootTwo.grant, { rootAuthor: identity.author }), 'invalid_input');
  await denied(openFriend('bare', gatewayRef, 'runtime-in', { target: ids[1], connection: randomUUID() },
    { body: JSON.stringify(forged) + '\n', headers: ndjson }));
  await denied(runtimeOut('bare', ids[1], { headers: { 'coda-friend-delegation': 'forged' } }));

  const runtimeRef = { kind: RUNTIME, id: providerId };
  await denied(openFriend('bare', runtimeRef, 'runtime-out', { participant: randomUUID(), connection: randomUUID() }, { headers: spoofHeaders }));
  await denied(openFriend(hub.name, runtimeRef, 'runtime-out', { participant: randomUUID(), connection: randomUUID(), rootAuthor: identity.author }), 'invalid_input');
  await denied(fetch(`http://127.0.0.1:${lender.connection.port}/v1/records/${RUNTIME}/${providerId}/streams/runtime-out?`
    + new URLSearchParams({ participant: randomUUID(), connection: randomUUID() }), { headers: { 'coda-friend-delegation': 'forged',
    authorization: `Bearer ${lender.connection.token}` } }));
  await denied(acpOut(hub.name, rootOne.grant));

  const readUsage = (borrower, operation, input) => borrower.service.protocolCalls.query(usage, operation, input, randomUUID(), { parent: usage })
    .then(({ result }) => result);
  async function contender(borrower) {
    const connection = randomUUID(), participant = randomUUID(), stop = new AbortController();
    t.after(() => stop.abort());
    const call = (name, values, frame) => borrower.service.protocolCalls.open(record, name, {
      method: frame ? 'POST' : 'GET', owner: hub.id, caller: {}, signal: stop.signal, headers: ndjson,
      search: '?' + new URLSearchParams({ target: ids[0], ...values }), ...(frame ? { body: writeFrames([frame]) } : {}),
    });
    const response = await call('runtime-out', { participant, connection });
    const out = readFrames(response.body);
    assert.deepEqual((await out.next()).value, { ready: true });
    const acp = { jsonrpc: '2.0', id: randomUUID(), method: 'session/prompt', params: { sessionId: participant, prompt: [] } };
    const binding = { executionId: acp.id, participantId: participant, turnId: randomUUID(), promptHash: executionHash(acp) };
    const proof = borrowerExecutionProof(borrower.service.friends, 'prompt', providerId, binding, now);
    const send = () => call('runtime-in', { connection }, { acp, execution: { proof, turnId: binding.turnId } });
    const forge = () => call('runtime-in', { connection }, {
      acp, execution: { turnId: binding.turnId, proof: { ...proof, sig: '0'.repeat(128) } },
    });
    const route = executionRoute({ provider: { kind: 'gateway', gateway: original.id, machine: hub.id },
      runtime: { id: providerId, author }, target: ids[0] }, borrower.id, borrower.service.friends);
    const ledger = borrower.service.sessionConfig.runtimeExecutions;
    ledger.pending(route, binding);
    return { borrower, send, forge, binding, stop, out, key: { providerId, executionId: acp.id },
      accept: receipt => ledger.accept(route, binding, receipt) };
  }
  const race = await Promise.all([contender(a), contender(b)]);
  const beforeRace = (await control()).prompts.length;
  await assert.rejects(race[0].forge(), { code: 'forbidden' });
  assert.equal((await control()).prompts.length, beforeRace);
  const answers = await Promise.all(race.map(one => one.send()));
  assert.deepEqual(answers.map(response => response.status).sort(), [200, 204]);
  const winner = race[answers.findIndex(response => response.status === 204)];
  const resultAddress = { participant: winner.binding.participantId, executionId: winner.binding.executionId };
  const resultOptions = () => {
    const proof = borrowerExecutionProof(winner.borrower.service.friends, 'lookup', providerId, winner.binding, now);
    return { headers: ndjson, body: JSON.stringify({ turnId: winner.binding.turnId, promptHash: winner.binding.promptHash, proof }) + '\n' };
  };
  const losingIndex = answers.findIndex(response => response.status === 200), loser = race[losingIndex];
  const rejected = loser.accept(await readExecutionFrame(answers[losingIndex].body));
  assert.equal(rejected.state, 'not_started');
  assert.equal(rejected.startedAt, null);
  assert.equal(rejected.authorizationId, rootOne.grant);
  await until(async () => (await control()).prompts.length === beforeRace + 1, 'one native prompt from the race');
  assert.equal((await control()).prompts.at(-1).id, winner.key.executionId);
  const duplicate = await winner.send();
  assert.equal(duplicate.status, 200);
  assert.equal((await readExecutionFrame(duplicate.body)).fact.state, 'running');
  await control({ end: winner.key.executionId });
  const { value: terminal } = await winner.out.next();
  assert.equal(terminal.execution.fact.state, 'completed');
  assert.equal(terminal.execution.fact.authorizationId, rootOne.grant);
  const charged = (await readUsage(lender, 'executions', {})).facts.filter(fact => fact.authorizationId === rootOne.grant && fact.startedAt !== null);
  assert.equal(charged.length, 2);
  assert.equal((await control()).prompts.length, beforeRace + 1);
  for (const one of race) {
    one.stop.abort();
    await one.out.return().catch(() => {});
  }

  // The lender and borrowing copy appear together in the space usage API.
  space.push(lender);
  await Promise.all(space.map(({ service }) => service.recordDirectoryHost.follow()));
  await until(() => winner.borrower.service.directoryRecords.list('machines').some(row => row.owner === lender.id), 'lender usage peer');
  const winnerFacts = page => page.facts.filter(row => row.providerId === providerId && row.executionId === winner.key.executionId);
  const usageBefore = await readUsage(winner.borrower, 'space-executions', {});
  assert.deepEqual(winnerFacts(usageBefore).map(row => row.state), ['completed']);
  assert.equal((await readUsage(winner.borrower, 'execution', winner.key)).fact.state, 'pending');
  offline.add(hub.id);
  await assert.rejects(readUsage(winner.borrower, 'execution', { ...winner.key, refresh: true }), { code: 'peer_offline' });
  offline.delete(hub.id);
  const refreshed = await readUsage(winner.borrower, 'execution', { ...winner.key, refresh: true });
  assert.deepEqual(refreshed.fact, terminal.execution.fact);
  assert.deepEqual(winnerFacts(await readUsage(winner.borrower, 'executions', {})), [refreshed.fact]);
  assert.deepEqual(winnerFacts(await readUsage(lender, 'executions', {})), [refreshed.fact]);
  assert.deepEqual(winnerFacts(await readUsage(winner.borrower, 'space-executions', {})), winnerFacts(usageBefore));
  assert.equal((await control()).prompts.length, beforeRace + 1);

  now = 5;
  await denied(runtimeOut(hub.name, ids[0])); // to is excluded.
  const total = (await readUsage(lender, 'executions', {})).facts.filter(fact => fact.providerId === providerId && fact.startedAt !== null).length;
  const editedQuota = { from: 6, to: 10, limit: 1, totalLimit: total };
  assert.deepEqual((await self('edit', { grant: rootOne.grant, quota: editedQuota })).quota, editedQuota);
  await denied(runtimeOut(hub.name, ids[0])); // before from.
  now = 6;
  const afterEdit = await answered(await openFriend(hub.name, gatewayRef, 'runtime-result', { target: ids[0], ...resultAddress }, resultOptions()));
  assert.deepEqual((await readExecutionFrame(afterEdit.body)).fact, terminal.execution.fact);
  const capped = await contender(a);
  const cappedResponse = await capped.send();
  assert.equal(cappedResponse.status, 200);
  assert.equal(capped.accept(await readExecutionFrame(cappedResponse.body)).state, 'not_started');
  assert.equal((await control()).prompts.length, beforeRace + 1);
  assert.equal((await self('list')).grants.find(row => row.grant === rootTwo.grant).quota, undefined);
  await self('edit', { grant: rootOne.grant, quota: { ...editedQuota, totalLimit: total + 1 } });
  const extra = await contender(b);
  assert.equal((await extra.send()).status, 204);
  await until(async () => (await control()).prompts.length === beforeRace + 2, 'raised cumulative cap');
  for (const one of [capped, extra]) {
    one.stop.abort();
    await one.out.return().catch(() => {});
  }

  const active = (await answered(await runtimeOut(hub.name, ids[0]))).body.getReader();
  assert.match(new TextDecoder().decode((await active.read()).value), /"ready":true/);
  await self('revoke', { grant: rootOne.grant });
  resync();
  assert.equal(await active.read().then(result => result.done, () => true), true);
  await until(async () => !(await offers(hub)).targets.some(row => row.id === ids[0]), 'one target withdrawn');
  await denied(runtimeOut(hub.name, ids[0]));
  await denied(openFriend(hub.name, gatewayRef, 'runtime-result', { target: ids[0], ...resultAddress }, resultOptions()));
  await denied(openFriend(hub.name, runtimeRef, 'runtime-result', resultAddress, resultOptions()));
  await denied(runtimeOut(hub.name, ids[1], undefined, viaRoot.thread.participantId));
  await denied(openFriend(hub.name, gatewayRef, 'runtime-result',
    { target: ids[1], participant: viaRoot.thread.participantId, executionId: rootPrompt.id },
    { body: '{}\n', headers: ndjson }));
  await denied(acpOut(hub.name, rootOne.grant));
  await (await answered(await runtimeOut(hub.name, ids[1]))).body.cancel();
  await (await answered(await runtimeOut(hub.name, ids[2]))).body.cancel();

  // Old machine-only directory entries address the runtime directly, without the v2 participant mapping.
  const legacy = await self('grant', { machine: machine.key, agent: resource });
  const oldAddress = { participant: randomUUID(), connection: randomUUID() };
  const oldStream = await answered(await openFriend(hub.name, runtimeRef, 'runtime-out', oldAddress));
  const oldFrames = readFrames(oldStream.body);
  try {
    assert.deepEqual((await oldFrames.next()).value, { ready: true });
    const acp = { jsonrpc: '2.0', id: randomUUID(), method: 'session/prompt', params: { sessionId: oldAddress.participant, prompt: [] } };
    const original = { acp, execution: { turnId: randomUUID() } };
    assert.equal((await openFriend(hub.name, runtimeRef, 'runtime-in', { connection: oldAddress.connection },
      { headers: ndjson, body: JSON.stringify(original) + '\n' })).status, 204);
    await until(async () => (await control()).prompts.some(row => row.id === acp.id), 'old direct friend prompt');
    await control({ end: acp.id });
    const { value: oldReceipt } = await oldFrames.next();
    assert.equal(oldReceipt.execution.fact.authorizationId, legacy.grant);
    assert.equal(oldReceipt.execution.fact.state, 'completed');
  } finally { await oldFrames.return(); }

  const entry = lender.service.friends.entries.get('node:' + b.name), valid = entry.binding;
  // Simulate a corrupted cached cert to exercise the ingress re-verification, even after a binding has been accepted.
  entry.binding = { ...valid, cert: { ...valid.cert, sig: '0'.repeat(128) } };
  assert.equal((await runtimeOut(b.name, ids[1])).status, 404);
  assert.ok(!(await acpOut(b.name, rootTwo.grant)).ok);
  entry.binding = valid;
  now = 101;
  assert.equal((await runtimeOut(b.name, ids[1])).status, 404);
  assert.ok(!(await acpOut(b.name, rootTwo.grant)).ok);

});
