// The space node is a loopback fixture. HTTP ingress, attestation, directory sync, plugin hosts,
// project sessions, reverse MCP and execution receipts run on the pinned Core.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFrames, writeFrames } from '@coda-console/protocol/frames';
import { assertModelTools, captureEvidence, fakeResponses } from '../../helpers/codex-responses.mjs';
import { RUNTIME_GATEWAY, targetId } from '../../../plugins/friends/lib/agent-gateway.mjs';
import { KIND_AGENT_TARGETS } from '../../../plugins/friends/lib/rpc-format.mjs';
import { BRIDGE, RUNTIME } from '../../../plugins/friends/lib/agent-lending.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';

const core59 = process.env.FRIENDS_CORE59_BACKEND;
const namedModesCore = process.env.FRIENDS_CORE58_NAMED_MODES_BACKEND;
const core58 = namedModesCore ?? process.env.FRIENDS_CORE58_BACKEND;
const core = core59 ?? core58 ?? process.env.FRIENDS_CORE57_BACKEND;
const agy = core59 && process.platform === 'darwin' && process.env.CODA_TEST_AGY;
const realClaude = core59 && process.env.CODA_TEST_REAL_CLAUDE === '1';
const level = core59 ? 59 : core58 ? 58 : 57;
const pin = core59 ? '48056bb128975d9f7842379e5d383276889cdaa3' : namedModesCore ? '6af79d8d80f2f39e7dd29858a85a2b861ce3917f' : core58 ? 'cad2937556871c41f23d854ab514864f8709301c' : 'f00cc14497d3ac39f40071d3b72e37a91d968735';
const friendsPath = fileURLToPath(new URL('../../../plugins/friends', import.meta.url));
const claudePath = fileURLToPath(new URL('../../../plugins/claude', import.meta.url));
const scope = 'coda-space/shared-friends-test';
const kind = RUNTIME_GATEWAY;
const model = 'fixture-model';
const fixtureModels = core59 ? [
  { id: model, efforts: [{ id: 'low' }, { id: 'high', name: '高' }] },
  { id: 'effort-light', efforts: [{ id: 'low' }] },
  { id: 'effort-default-only', efforts: [] },
  { id: 'legacy-model' },
] : [{ id: model }];
const fixtureEfforts = core59 ? [{ id: 'medium' }] : [];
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

function claudeMessages(requests) {
  return createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) return res.writeHead(200).end();
    const request = await new Response(req).json();
    const message = { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model: request.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 17, output_tokens: 1 } };
    if (request.stream !== true)
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message,
        content: [{ type: 'text', text: 'fixture reply' }], stop_reason: 'end_turn' }));
    requests.push(request);
    const event = (type, data = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(event('message_start', { message })
      + event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'fixture reply' } })
      + event('content_block_stop', { index: 0 })
      + event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } })
      + event('message_stop'));
  });
}

async function verifyClaudeEfforts({ a, hub, record, target, models, defaultModel, requests, dir, wait, t }) {
  const agent = 'claude-sdk';
  await wait(() => a.service.agentResources.listed().some(row => row.gateway === record.id
    && row.agentTarget === 'coda://agents/' + target), 'Claude gateway catalog in project');
  const catalog = model => a.service.agentResources.catalog({ agent, agentTarget: target, model });
  await wait(() => catalog().models.length, 'project reads the populated Claude catalog');
  assert.equal(catalog().defaultModel, defaultModel);
  for (const model of models) assert.deepEqual(catalog(model.id).efforts, model.efforts);
  const withoutEffort = models.find(model => !model.efforts.length);
  assert.ok(withoutEffort, 'the CLI fixture includes a model without effort: ' + JSON.stringify(models));
  const selected = models.flatMap(model => model.efforts.map(({ id }) => ({ model, id })))
    .find(({ model, id }) => id !== 'medium' && models.some(other => other.efforts.length && !other.efforts.some(effort => effort.id === id)
      && other.id !== model.id));
  assert.ok(selected, 'real CLI offers models with different efforts: ' + JSON.stringify(models));
  const { model: rich, id: effort } = selected;
  const light = models.find(model => model.efforts.length && !model.efforts.some(item => item.id === effort));
  const work = join(dir, 'claude-work');
  await mkdir(work);
  const project = await a.api('/v1/projects', { name: 'Claude effort', path: work });
  const sent = text => requests.find(({ messages, tools }) => tools?.some(({ name }) => name === 'mcp__controller__workspace__read_file')
    && JSON.stringify(messages.findLast(message => message.role === 'user')?.content ?? '').includes(text));
  const wire = id => id.replace(/\[[^\]]+\]$/, '');
  async function complete(input, text) {
    await wait(() => {
      const operation = a.store.operation(input.operation.requestId);
      if (operation.stage === 'completed') return true;
      assert.ok(!['failed', 'unknown'].includes(operation.stage), JSON.stringify(operation));
    }, 'Claude turn completion');
    const request = sent(text);
    assert.ok(request, 'missing streamed request for ' + text);
    return request;
  }
  const start = (text, settings = {}) => a.api('/v1/threads', { requestId: randomUUID(), projectId: project.id, agent,
    settings: { agentTarget: target, ...settings }, checkout: { kind: 'original' }, text });
  const text = 'claude initial model default';
  const first = await start(text);
  assert.equal((await complete(first, text)).model, wire(defaultModel));
  const binding = a.store.participant(first.thread.participantId).binding;
  assert.deepEqual(binding.provider, { kind: 'gateway', gateway: record.id, machine: hub.id });
  const nativeId = a.store.participant(first.thread.participantId).sessionId;
  assert.ok(nativeId);
  const settingsPath = `/v1/threads/${first.thread.id}/settings`;
  const sleep = () => wait(async () => {
    const { stdout } = await promisify(execFile)('ps', ['-axww', '-o', 'command=']);
    return !stdout.split('\n').some(line => line.includes('--input-format') && line.includes(nativeId));
  }, 'Claude CLI retires before next turn');
  const next = async text => {
    await sleep();
    const input = await a.api(`/v1/threads/${first.thread.id}/messages`, { requestId: randomUUID(), text });
    return complete(input, text);
  };
  await assert.rejects(a.api(settingsPath, { model: light.id, effort }), { code: 'invalid_input' });
  await assert.rejects(a.api(settingsPath, { model: withoutEffort.id, effort }), { code: 'invalid_input' });
  await a.api(settingsPath, { model: rich.id, effort });
  const explicit = await next('claude explicit after sleep');
  assert.equal(explicit.model, wire(rich.id));
  assert.equal(explicit.output_config?.effort, effort);
  assert.equal(a.store.participant(first.thread.participantId).sessionId, nativeId);
  await a.api(settingsPath, { model: rich.id });
  const reset = await next('claude reset after sleep');
  const freshText = 'claude fresh default for rich model';
  const fresh = await complete(await start(freshText, { model: rich.id }), freshText);
  assert.equal(reset.model, wire(rich.id));
  assert.equal(reset.output_config?.effort, fresh.output_config?.effort);
  assert.notEqual(reset.output_config?.effort, effort);
  t.diagnostic(`real Claude CLI through Friends: default ${defaultModel}, explicit ${rich.id}/${effort}, reset ${reset.output_config?.effort ?? 'unset'}`);
}

async function antigravityFixture(dir, baseUrl) {
  const source = new URL('../../../plugins/antigravity/', import.meta.url);
  await cp(source, dir, { recursive: true, filter: path => !path.endsWith('/node_modules') });
  const manifest = JSON.parse(await readFile(join(dir, 'package.json')));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ ...manifest, main: 'fixture.mjs' }));
  await writeFile(join(dir, 'fixture.mjs'), `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { activate as runtime, deactivate, start } from ${JSON.stringify(new URL('friend-runtime.mjs', source).href)};
    export { deactivate };
    export const activate = coda => runtime(coda, { launch: run => start(run, {
      executable: () => ${JSON.stringify(agy)},
      login: async () => '{"token":{"refresh_token":"fixture-only"},"auth_method":"oauth-personal"}',
      spawnAgent(command, args, options) {
        writeFileSync(join(options.env.HOME, '.gemini', 'antigravity-cli', 'settings.json'), '{"modelProvider":"gemini"}');
        return spawn(command, args, { ...options, env: { ...options.env, GEMINI_API_KEY: 'fake-local-only',
          GOOGLE_GEMINI_BASE_URL: ${JSON.stringify(baseUrl)} } });
      },
    }) });
  `);
}

async function nativeFixture(dir, id = 'gateway-test-agent') {
  const lend = id === 'claude', compatibility = 'claude/friend-runtime@1';
  await mkdir(dir);
  const forget = lend && JSON.parse(await readFile(new URL('../../../plugins/claude/package.json', import.meta.url))).contributes
    .protocols.find(protocol => protocol.name === compatibility).operations['forget-isolated'];
  if (lend) await copyFile(new URL('../../../plugins/claude/isolated-runtime.mjs', import.meta.url), join(dir, 'isolated-runtime.mjs'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: id, version: '1.0.0', main: 'main.mjs', engines: { coda: 57 },
    uses: lend ? { 'coda/agent@1': ['read'], [RUNTIME]: ['runtime'] } : { [kind]: ['runtime'] },
    ...(lend ? { optionalUses: { [BRIDGE]: ['execution-grant'] } } : {}),
    contributes: {
      protocolImplementations: [RUNTIME, ...(lend ? [compatibility] : [])],
      ...(lend ? { protocols: [{ name: compatibility, title: 'Friend fixture', spec: { type: 'object' }, status: { type: 'object' },
        permissions: { session: { title: 'Fixture ACP', streams: ['session'], operations: ['forget', 'forget-isolated'], read: true } },
        streams: { session: { shape: 'http', subprotocol: 'fixture/1', input: { type: 'object', additionalProperties: true } } },
        operations: { forget: { input: { type: 'object' }, result: { type: 'object' } }, 'forget-isolated': forget } }] } : {}),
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
      let secondHop, secondHopResult;
      const kind = '${RUNTIME}', connections = new Map(), addresses = new Map(), prompts = [], replies = new Map(), cancelled = [], directories = [], forgotten = [];
      await coda.handle('${compatibility}', 'forget', () => ({}));
      await coda.stream('${compatibility}', 'session', () => new Response('legacy session'));
      await coda.put({ kind: '${compatibility}', key: 'legacy' }, { spec: {} });
      coda.protocols.register('fixture', 'publish', ({ nativeAgent }) => coda.put({ kind, key: 'local' }, {
        spec: { nativeAgent, agent: 'claude-sdk', title: 'Shared friend', models: ${JSON.stringify(fixtureModels)}, defaultModel: '${model}',
          efforts: ${JSON.stringify(fixtureEfforts)}, platform: 'fixture', isolated: true }, status: {},
      }));
      coda.protocols.register('fixture', 'control', ({ callback, end, drop, probe } = {}) => {
        if (probe) secondHop = probe;
        const prompt = prompts.find(p => p.id === (callback?.id ?? end ?? drop));
        if (callback) void connections.get(prompt.connection).forward({ method: 'POST', server: 'workspace',
          body: JSON.stringify({ jsonrpc: '2.0', id: callback.key, method: 'tools/call',
            params: { name: callback.name, arguments: callback.args } }) }, new AbortController().signal)
          .then(answer => replies.set(callback.key, JSON.parse(answer.body))).catch(() => {});
        if (end) connections.get(prompt.connection).answer(end, { stopReason: 'end_turn', usage: { inputTokens: 3 } });
        if (drop) connections.get(prompt.connection).stop.abort();
        return { prompts, replies: [...replies], cancelled, directories, forgotten, connections: connections.size, secondHopResult };
      });
      await registerRuntime({
        ...coda,
        stream: (kind, name, handler) => coda.stream(kind, name, async (request, ctx) => {
          if (name === 'runtime-out') {
            addresses.set(ctx.input.participant, ctx.input.connection);
            if (secondHop) {
              const { record, owner } = secondHop;
              secondHop = null;
              try {
                const response = await coda.openStream(record, name, { search: new URL(request.url).search, delegateFriend: owner });
                await response.body?.cancel();
                secondHopResult = 'accepted';
              } catch (error) { secondHopResult = error.code; }
            }
          }
          return handler(request, ctx);
        }),
      }, {
        agent: 'claude-sdk', title: 'Shared friend',
        async remove(directory) { forgotten.push(directory); },
        async open({ directory, forward, stop, signal }) {
          const participant = basename(directory), connection = addresses.get(participant);
          directories.push(directory);
          let output, cancelledOutput = false;
          const stream = new ReadableStream({
            start(controller) { output = controller; },
            cancel() { cancelledOutput = true; },
          });
          const answer = (id, result) => output.enqueue({ jsonrpc: '2.0', id, result });
          const done = new Promise(resolve => signal.addEventListener('abort', () => {
            connections.delete(connection);
            if (!cancelledOutput) output.close();
            resolve();
          }, { once: true }));
          connections.set(connection, { answer, forward, stop });
          return { output: stream, done, emitted() {}, settled() {}, async send(acp) {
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

test(`pinned Core ${level} loads Friends and runs an existing grant across two project machines`, { skip: !core, timeout: realClaude ? 60_000 : 30_000 }, async t => {
  assert.equal(execFileSync('git', ['-C', core, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), pin);
  const load = path => import(pathToFileURL(join(core, path)).href);
  const [{ start }, { productServer }, { crossingOf }, { readPlugin }, { generateIdentity, signBinding, signCert },
    { ContractError }, { API_LEVEL, ownIncompatibility }, { until }, { borrowerExecutionProof, executionHash, readExecutionFrame }, { executionRoute }] = await Promise.all([
    'test/server.mjs', 'src/transport/http.mjs', 'src/crossing/index.mjs', 'src/components/plugins/plugin-rules.mjs',
    'src/domain/accord.mjs', 'src/domain/errors.mjs', 'src/components/plugins/plugin-extensions.mjs', 'test/until.mjs',
    'src/components/session-config/runtime-executions.mjs', 'src/components/session-config/remote-runtime.mjs',
  ].map(load));
  assert.equal(API_LEVEL, level);

  const dir = await mkdtemp(join(tmpdir(), 'friends-core57-'));
  const hosts = [], servers = [];
  const claudeEnv = /^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR)/;
  const savedEnv = Object.entries(process.env).filter(([key]) => claudeEnv.test(key));
  const clearClaudeEnv = () => { for (const key of Object.keys(process.env)) if (claudeEnv.test(key)) delete process.env[key]; };
  t.after(async () => {
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    await Promise.all(hosts.map(host => host.close({ stopSessions: true })));
    await rm(dir, { recursive: true, force: true });
    if (realClaude) { clearClaudeEnv(); Object.assign(process.env, Object.fromEntries(savedEnv)); }
  });
  const fixturePath = join(dir, 'fixture');
  await nativeFixture(fixturePath);
  const lenderFixture = realClaude ? claudePath : join(dir, 'claude');
  const claudeRequests = [];
  if (realClaude) {
    const server = claudeMessages(claudeRequests);
    servers.push(server);
    clearClaudeEnv();
    Object.assign(process.env, { ANTHROPIC_API_KEY: 'local-fixture-key', ANTHROPIC_BASE_URL: await listen(server),
      CLAUDE_CONFIG_DIR: join(dir, 'claude-config'), ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5-20251001' });
  } else await nativeFixture(lenderFixture, 'claude');
  const agyRequests = [], agyFixture = join(dir, 'antigravity');
  if (agy) {
    const mock = createServer(async (req, res) => {
      const body = await new Response(req).json();
      agyRequests.push({ url: req.url, body });
      const candidate = { content: { role: 'model', parts: [{ text: 'fixture reply' }] }, finishReason: 'STOP', index: 0 };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify({ candidates: [candidate] }) + '\n\n');
    });
    servers.push(mock);
    await antigravityFixture(agyFixture, await listen(mock));
  }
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
    boot('lender', [actual(), readPlugin(lenderFixture, { kind: 'builtin' }),
      ...(agy ? [readPlugin(agyFixture, { kind: 'builtin' })] : [])]),
    boot('hub', [actual()]), boot('project-a', [fixture()]), boot('project-b', [actual()]),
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
  const { agentResourceId } = await load('src/components/session-config/agent-resources.mjs');
  const resource = agentResourceId(lender.id, 'claude-sdk');
  const author = lender.service.friends.identity.author;
  const root = { kind: 'rootAuthor', key: identity.author };
  const { entry: existing } = await createRpcStore(lender.service.plugins.stateDir('friends')).addAgentGrant({
    holder: { machine: author }, subject: root, agent: resource, label: '原网关', createdAt: now, friendMcp: true,
  });
  link(hub);
  await Promise.all([lender.service.plugins.install('claude'), a.service.plugins.install('gateway-test-agent')]);
  await lender.service.views.pluginHost.module('claude');
  assert.equal(lender.service.protocols.list(RUNTIME)[0].spec.nativeAgent, resource);
  const { id: providerId } = realClaude ? lender.service.protocols.list(RUNTIME)[0]
    : await lender.service.views.pluginHost.contribute('claude', 'fixture', 'publish', { nativeAgent: resource });
  await lender.service.plugins.install('friends');
  const self = (operation, input = {}) => lender.service.views.pluginHost.querySelf('friends', 'agents.' + operation, input);
  const runtimeTarget = ({ grant }) => targetId(author, grant + '\0' + providerId);
  async function installGateway(machine) {
    await machine.service.plugins.install('friends');
    return until(() => machine.service.protocols.list(kind)[0], 'Friends original record');
  }

  await until(() => lender.service.protocols.list(kind)[0] && lender.service.protocols.list(BRIDGE)[0], 'lender gateway and bridge');
  const initialGrant = (await self('list')).grants.find(row => row.grant === existing.id);
  assert.equal(initialGrant?.label, '原网关');
  const target = runtimeTarget(initialGrant);
  const original = await installGateway(hub);
  const record = { kind, id: original.id };
  await Promise.all(space.map(({ service }) => service.recordDirectoryHost.follow()));
  const catalog = (machine, owner = hub.id, ref = record) =>
    machine.service.protocolCalls.query(ref, 'catalog', {}, randomUUID(), { parent: ref, owner }).then(({ result }) => result);
  const gatewayOffer = async machine => (await catalog(machine)).targets.find(item => item.id === target);
  if (realClaude) {
    const wait = async (check, what) => until(() => { t.signal.throwIfAborted(); return check(); }, what);
    const provider = await wait(() => {
      const entry = lender.service.protocols.get(RUNTIME, providerId);
      return entry?.spec.models.length && entry;
    }, 'Claude discovery publishes model names');
    await Promise.all([a, b].map(machine => wait(async () => {
      const offered = await gatewayOffer(machine).catch(() => undefined);
      if (!offered?.models.length) return false;
      assert.deepEqual(offered.models, provider.spec.models);
      return true;
    }, 'existing Claude grant reaches ' + machine.name)));
    assert.ok(provider.spec.models.every(model => Array.isArray(model.efforts)), 'Claude catalog omits per-model effort lists');
    await verifyClaudeEfforts({ a, hub, record, target, models: provider.spec.models, defaultModel: provider.spec.defaultModel,
      requests: claudeRequests, dir, wait, t });
    return;
  }
  if (core59) {
    const published = await until(() => hub.service.friends.read(KIND_AGENT_TARGETS).flatMap(({ record }) => record.body.agents)
      .find(offer => offer.grant === existing.id)?.spec.isolatedRuntime, 'signed offer reaches the Friends gateway');
    assert.deepEqual(published.models, fixtureModels);
    t.diagnostic('signed offer received with per-model effort data intact');
  }
  await until(() => {
    t.signal.throwIfAborted();
    return gatewayOffer(hub);
  }, 'signed offer on its original gateway');
  for (const machine of [a, b]) {
    const projection = await until(() => machine.service.protocolMirror.copy(kind, original.id), 'Friends gateway projection');
    await until(() => hub.service.callKernelHost.delegationKeyOf(machine.id) === machine.service.friends.delegationKey(), 'project Core verification key');
    assert.deepEqual((await gatewayOffer(machine))?.runtime, { id: providerId, author });
    assert.equal(machine.service.protocols.get(kind, original.id), null);
    assert.equal(projection.owner, hub.id);
    await until(() => machine.service.agentResources.listed().some(entry => entry.gateway === original.id), 'signed Friends catalog');
    const resource = (await gatewayOffer(machine));
    assert.deepEqual(resource.models, fixtureModels);
    assert.deepEqual(resource.efforts, fixtureEfforts);
    assert.equal(resource.defaultModel, model);
    const choices = machine.service.agentResources.catalog({ agent: 'claude-sdk', agentTarget: target });
    assert.equal(choices.current.model, model);
    assert.deepEqual(choices.models.map(({ id }) => id), fixtureModels.map(({ id }) => id));
    if (core59) {
      const effortsFor = model => machine.service.agentResources.catalog({ agent: 'claude-sdk', agentTarget: target, model }).efforts;
      assert.deepEqual(effortsFor(undefined), fixtureModels[0].efforts);
      assert.deepEqual(effortsFor('effort-light'), fixtureModels[1].efforts);
      assert.deepEqual(effortsFor('effort-default-only'), []);
      assert.deepEqual(effortsFor('legacy-model'), fixtureEfforts);
    }
    if (namedModesCore || core59) {
      assert.deepEqual(choices.modes, [{ id: 'review-writes', name: '人工审批' }]);
      assert.equal(choices.tiers.auto, null);
    }
  }
  if (!core59) {
    const nextClaude = readPlugin(claudePath, { kind: 'builtin' });
    const problem = ownIncompatibility(nextClaude, { level });
    assert.equal(problem?.need, 'coda');
    assert.equal(problem.missing.level, 59);
  }
  for (const plugin of ['friends', ...(core59 ? ['claude', 'antigravity'] : [])]) {
    const path = fileURLToPath(new URL(`../../../plugins/${plugin}`, import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [join(core, 'src/adapters/coda/plugin-check.mjs'),
      hub.service.mcpSocket, 'check', path, '--manifest', '--json']);
    const realCheck = JSON.parse(stdout);
    assert.equal(realCheck.ok, true, realCheck.text);
    t.diagnostic(`Core ${level} plugin_check ${plugin}: ${JSON.stringify(realCheck.summary)}`);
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

  const revokedExisting = await self('revoke', { grant: existing.id });
  assert.ok(Number.isSafeInteger(revokedExisting.revokedAt));
  assert.equal(revokedExisting.cleanup, undefined, revokedExisting.cleanupError);
  resync();
  await until(async () => !(await offers(hub)).targets.some(row => row.id === target), 'existing grant withdrawn');
  await denied(runtimeOut(hub.name, target));

  if (agy) {
    const agent = 'antigravity', native = agentResourceId(lender.id, agent);
    const { entry: grant } = await createRpcStore(lender.service.plugins.stateDir('friends')).addAgentGrant({
      holder: { machine: author }, subject: root, agent: native, label: 'Antigravity', createdAt: now, friendMcp: true,
    });
    await lender.service.plugins.install('antigravity');
    const provider = await until(() => lender.service.protocols.list(RUNTIME)
      .find(entry => entry.spec.nativeAgent === native && entry.spec.models.length), 'actual Antigravity catalog');
    const agentTarget = targetId(author, grant.id + '\0' + provider.id);
    const choices = model => a.service.agentResources.catalog({ agent, agentTarget, model });
    resync();
    await until(() => a.service.agentResources.listed().some(row => row.agentTarget === 'coda://agents/' + agentTarget)
      && choices().models.length, 'Antigravity catalog through existing Friends grant');
    const { models, defaultModel } = provider.spec;
    assert.equal(choices().defaultModel, defaultModel);
    const rich = models.find(model => model.efforts.some(effort => effort.id === 'xhigh'));
    const light = models.find(model => model.efforts.length && !model.efforts.some(effort => effort.id === 'xhigh'));
    assert.ok(rich && light, 'fixture agy should expose two sets of effort levels');
    assert.deepEqual(choices(rich.id).efforts, rich.efforts);
    assert.deepEqual(choices(light.id).efforts, light.efforts);
    const sent = text => agyRequests.find(({ body }) => body.tools?.some(group => group.functionDeclarations?.length)
      && JSON.stringify(body.contents).includes(text));
    const thinking = text => sent(text)?.body.generationConfig?.thinkingConfig?.thinkingLevel;
    const startAgy = async (text, selection = {}) => {
      const run = await a.api('/v1/threads', { requestId: randomUUID(), projectId: a.project.id, agent,
        settings: { agentTarget, ...selection }, checkout: { kind: 'original' }, text });
      await stage(a, run, 'completed');
      assert.ok(sent(text), 'missing model request for ' + text);
      return run;
    };
    const text = 'antigravity model default';
    const run = await startAgy(text);
    assert.ok(sent(text)?.url.includes(defaultModel), JSON.stringify(sent(text)?.url));
    const session = a.store.participant(run.thread.participantId).sessionId;
    const sleep = async () => {
      await until(() => !a.service.working(run.thread.id), 'Antigravity at rest');
      assert.equal(await a.service.upkeep.stopProcessOf(run.thread.id), 'stopped');
      assert.equal(a.service.runs.has(run.thread.id), false);
    };
    const settingsPath = `/v1/threads/${run.thread.id}/settings`;
    await assert.rejects(a.api(settingsPath, { model: light.id, effort: 'xhigh' }), { code: 'invalid_input' });
    await a.api(settingsPath, { model: rich.id, effort: 'xhigh' });
    await sleep();
    const selected = 'antigravity selected effort';
    await stage(a, await next(a, run.thread, selected), 'completed');
    assert.ok(sent(selected)?.url.includes(rich.id), JSON.stringify(sent(selected)?.url));
    assert.equal(thinking(selected), 'XHIGH');
    assert.equal(a.store.participant(run.thread.participantId).sessionId, session);
    const cleared = 'antigravity switched model default';
    await a.api(settingsPath, { model: light.id });
    await sleep();
    await stage(a, await next(a, run.thread, cleared), 'completed');
    assert.ok(sent(cleared)?.url.includes(light.id), JSON.stringify(sent(cleared)?.url));
    const fresh = 'antigravity fresh light default';
    await startAgy(fresh, { model: light.id });
    assert.equal(thinking(cleared), thinking(fresh));
    assert.notEqual(thinking(cleared), 'XHIGH');
    t.diagnostic(`actual agy through Friends: default ${defaultModel}, selected ${rich.id} / XHIGH, switched ${light.id} / ${thinking(cleared)}`);
  }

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

test(`Core ${level} delegates two lender-space ingresses to one native resource and authorization`, { skip: !core, timeout: 30_000 }, async t => {
  assert.equal(execFileSync('git', ['-C', core, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), pin);
  const load = path => import(pathToFileURL(join(core, path)).href);
  const [{ start }, { productServer }, { crossingOf }, { readPlugin }, { generateIdentity, signBinding, signCert },
    { until }, { agentResourceId }, { executionHash, borrowerExecutionProof, readExecutionFrame }, { STREAM_ORIGIN, originHeader }] = await Promise.all([
    'test/server.mjs', 'src/transport/http.mjs', 'src/crossing/index.mjs', 'src/components/plugins/plugin-rules.mjs',
    'src/domain/accord.mjs', 'test/until.mjs', 'src/components/session-config/agent-resources.mjs',
    'src/components/session-config/runtime-executions.mjs', 'src/adapters/http-stream.mjs',
  ].map(load));
  const dir = await mkdtemp(join(tmpdir(), 'friends-core57-space-'));
  const servers = [], hosts = [], ingress = new Map(), calls = [];
  t.after(async () => {
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    await Promise.all(hosts.map(host => host.close({ stopSessions: true })));
    await rm(dir, { recursive: true, force: true });
  });
  const fixturePath = join(dir, 'claude');
  await nativeFixture(fixturePath, 'claude');
  const now = 6, root = generateIdentity();
  const subject = { kind: 'rootAuthor', key: root.author };
  const borrowers = await Promise.all(['one', 'two'].map(async name => {
    const host = await start({ root: join(dir, name), now: () => now, space: false,
      plugins: { catalog: new Map([['friends', readPlugin(friendsPath, { kind: 'builtin' })]]) } });
    hosts.push(host);
    const { service, store, connection } = host, { identity } = service.friends;
    service.friends.friendScope = () => scope;
    const cert = signCert({ key: identity.author, from: 0, until: 100 }, root.privateKey);
    service.friends.setCert({ root: root.author, cert });
    const api = async (path, value) => (await answered(await fetch(`http://127.0.0.1:${connection.port}${path}`, {
      method: value === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
      body: value === undefined ? undefined : JSON.stringify(value),
    }))).json();
    return { name, service, store, identity, cert, api, certInfo: () => service.friends.certInfo() };
  }));
  const friend = name => ({ friend: true, node: name, device: 'node:' + name, scope });
  async function boot(name) {
    const isHolder = name === 'B', friends = readPlugin(friendsPath, { kind: 'builtin' });
    const catalog = new Map([['friends', friends], ...(isHolder ? [['claude', readPlugin(fixturePath, { kind: 'builtin' })]] : [])]);
    const host = await start({ root: join(dir, name), now: () => now, space: false, plugins: { catalog } });
    hosts.push(host);
    const { service } = host, id = service.serviceID;
    service.friends.friendScope = () => scope;
    const self = (operation, input = {}) => service.views.pluginHost.querySelf('friends', 'agents.' + operation, input);
    service.directoryRecords.own('machines', () => [{ name: id, spec: { name, delegationKey: service.friends.delegationKey() } }]);
    if (!isHolder) {
      const borrower = borrowers[name === 'A' ? 0 : 1];
      service.friends.acceptBinding(friend(borrower.name), { binding: signBinding({
        author: root.author, id: borrower.name, version: now, scope, endpoint: borrower.name, cert: borrower.cert,
      }, borrower.identity.privateKey) });
    }
    const server = productServer(service, {}, req => {
      const sender = req.headers['test-backend'];
      if (sender) assert.ok(ingress.has(sender) && sender !== id);
      return sender ? { backend: sender, device: 'backend:' + sender, space: scope }
        : friend(req.headers['test-friend']);
    });
    servers.push(server);
    const url = await listen(server);
    ingress.set(id, url);
    return { id, service, self, name, url };
  }
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(boot));
  const space = [a, b, c];
  for (const { service, id } of space) {
    const request = async ({ owner }, path, { method, headers, body, signal }) => {
      if (path.startsWith('/v1/delegated/')) calls.push({ owner, id, path, method, headers });
      return answered(await fetch(ingress.get(owner) + path, { method, headers: { ...headers, 'test-backend': id },
        body, signal, ...(body ? { duplex: 'half' } : {}) }));
    };
    service.crossingModule = crossingOf({
      backends: async () => space.map(({ id: owner, name }) => ({ owner, name })),
      exchange: async (method, holder, path, { body, headers, signal }) => (await request(holder, path, {
        method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers }, signal,
      })).json(),
      open: request,
    }, (owner, subject) => service.friends.coreClaim(owner, subject, id));
  }
  await Promise.all([...space.map(({ service }) => service.plugins.install('friends')), b.service.plugins.install('claude')]);
  await b.service.views.pluginHost.module('claude');
  const agent = agentResourceId(b.id, 'claude-sdk'), author = b.service.friends.identity.author;
  const runtime = b.service.protocols.list(RUNTIME).find(entry => entry.spec.nativeAgent === agent);
  assert.ok(runtime);
  const publish = nativeAgent => b.service.views.pluginHost.contribute('claude', 'fixture', 'publish', { nativeAgent });
  await assert.rejects(publish(agentResourceId(a.id, 'claude-sdk')), /运行时须绑定本机原生 Agent 记录/);
  await Promise.all(space.map(({ service }) => service.recordDirectoryHost.follow()));
  await until(async () => (await a.self('targets')).some(row => row.id === agent && row.holder === b.id), 'remote native resource in A picker');
  await until(() => b.service.protocolMirror.copy(BRIDGE, a.service.protocols.list(BRIDGE)[0]?.id)?.spec.author, 'A management entry at B');
  await until(() => b.service.callKernelHost.delegationKeyOf(a.id) && b.service.callKernelHost.delegationKeyOf(c.id), 'ingress delegation keys');

  const quota = { from: 0, to: 10, limit: 3 };
  assert.deepEqual(b.service.friends.entries.size, 0);
  async function fromView(machine, operation, input) {
    const host = machine.service.views.pluginHost;
    const { instance } = await host.open('friends', 'friends');
    const rid = 'n1';
    try {
      host.send('friends', instance, { message: { type: 'agents.' + operation, rid, ...input } });
      const { messages } = await host.poll('friends', instance, 0);
      const reply = messages.find(item => item.message?.rid === rid)?.message;
      assert.equal(reply?.type, 'reply');
      assert.equal(reply.ok, true, reply.error);
      return reply.value;
    } finally { host.stop('friends', instance); }
  }
  const create = { agent, subject, label: 'From A' };
  const grant = await fromView(a, 'grant', { ...create, holder: b.id });
  const grantId = grant.grant;
  assert.equal((await a.self('grant', { ...create, grant: grantId })).grant, grantId);
  assert.equal(grant.holder, b.id);
  const ledger = name => join(dir, name, 'plugins', 'friends', 'rpc', 'grants.json');
  for (const entrance of ['A', 'C']) await assert.rejects(readFile(ledger(entrance)), { code: 'ENOENT' });
  assert.match(await readFile(ledger('B'), 'utf8'), new RegExp(grantId));
  const mutation = { agent, holder: b.id, grant: grant.grant };
  const target = targetId(author, grant.grant + '\0' + runtime.id);
  assert.equal((await c.self('list')).grants.find(row => row.grant === grant.grant)?.label, 'From A');
  assert.equal((await fromView(c, 'edit', { ...mutation, label: 'From C', quota })).grant, grant.grant);
  assert.deepEqual((await b.self('list')).grants.find(row => row.grant === grant.grant)?.quota, quota);
  await assert.rejects(c.self('revoke', { ...mutation, agent: randomUUID() }), { code: 'not_found' });
  for (const machine of [a, c]) {
    await until(() => machine.service.protocolMirror.copy(BRIDGE, b.service.protocols.list(BRIDGE)[0].id)
      ?.status.offers?.find(offer => offer.grant === grant.grant)?.label === 'From C', 'B summary on ' + machine.name);
    assert.equal(machine.service.protocols.list(BRIDGE)[0].status.offers.length, 0);
  }

  const control = (args = {}) => b.service.views.pluginHost.contribute('claude', 'fixture', 'control', args);
  const projectRuns = await Promise.all(borrowers.map(async (borrower, i) => {
    const { service, store, api, name } = borrower, entry = [a, c][i];
    const identity = entry.service.friends.identity;
    const applied = () => entry.service.friends.read(KIND_AGENT_TARGETS)
      .some(({ record }) => record.body.agents.some(offer => offer.grant === grant.grant && offer.label === 'From C'));
    await until(applied, 'entry signed B offer');
    service.friends.acceptBinding(friend(entry.name), { binding: signBinding({
      author: identity.author, id: entry.name, version: now, scope, endpoint: entry.name,
    }, identity.privateKey) });
    const dial = '/dial/100.64.0.4';
    const outgoing = async (path, options) => answered(await fetch(entry.url + path.slice(dial.length), {
      ...options, headers: { ...options.headers, 'test-friend': name }, ...(options.body ? { duplex: 'half' } : {}),
    }));
    service.crossingModule = crossingOf({
      backends: async () => [],
      async call(method, path, { body } = {}) {
        if (path === '/status') return { node: name };
        if (path === '/peers') return { peers: [{ node: entry.name, ip: '100.64.0.4' }] };
        assert.equal(path, dial + '/v1/directory');
        return (await outgoing(path, { method, body: JSON.stringify(body) })).json();
      },
      async fetch(path, options) {
        const response = await outgoing(path, options);
        return { status: response.status, headers: Object.fromEntries(response.headers),
          stream: response.body ? Readable.fromWeb(response.body) : Readable.from([]) };
      },
    });
    await service.recordDirectoryHost.follow();
    await until(() => service.friends.read(KIND_AGENT_TARGETS).some(({ record }) => record.body.agents.some(offer => offer.grant === grant.grant)),
      'borrower received signed offer');
    await service.plugins.install('friends');
    await until(() => service.agentResources.listed().some(row => row.agentTarget === 'coda://agents/' + target), 'borrower discovered B');
    const work = join(dir, name + '-work');
    await mkdir(work);
    const project = await api('/v1/projects', { name, path: work });
    const run = await api('/v1/threads', { requestId: randomUUID(), projectId: project.id, agent: 'claude-sdk',
      settings: { agentTarget: target, mode: 'review-writes' }, checkout: { kind: 'original' }, text: 'cross-space-project-' + name });
    const prompt = await until(async () => (await control()).prompts.find(row => row.text.endsWith('cross-space-project-' + name)), 'project prompt');
    const key = randomUUID();
    await control({ callback: { id: prompt.id, key, name: 'workspace__write_file', args: { path: 'approved.txt', text: name } } });
    const request = await until(() => store.one("SELECT id FROM requests WHERE thread_id = ? AND kind = 'permission' AND state = 'pending'",
      run.thread.id), 'approval stays on ' + name);
    for (const peer of borrowers.filter(one => one !== borrower)) assert.equal(peer.store.one('SELECT id FROM requests WHERE id = ?', request.id), null);
    await assert.rejects(readFile(join(work, 'approved.txt')), { code: 'ENOENT' });
    await api(`/v1/threads/${run.thread.id}/requests/${request.id}`,
      { submissionId: randomUUID(), answer: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    const reply = await until(async () => new Map((await control()).replies).get(key), 'cross-space MCP acknowledgement');
    assert.equal(Boolean(reply.result.isError), false);
    assert.equal(await readFile(join(work, 'approved.txt'), 'utf8'), name);
    return { api, store, run, prompt };
  }));
  const [left, right] = projectRuns;
  const cancelPath = `/v1/threads/${left.run.thread.id}/cancel`;
  const { fingerprint } = await left.api(cancelPath);
  await left.api(cancelPath, { fingerprint });
  await until(() => left.store.turn(left.store.input(left.run.input.id).turnId)?.stopReason === 'cancelled', 'cancel acknowledged on first project');
  assert.notEqual(right.store.operation(right.run.operation.requestId).stage, 'unknown');
  await control({ drop: right.prompt.id });
  await until(() => right.store.operation(right.run.operation.requestId).stage === 'unknown', 'disconnect reported on second project');
  await control({ drop: left.prompt.id });
  await until(async () => (await control()).connections === 0, 'project connections drained');

  const routes = [a, c].map((machine, i) => {
    const gateway = machine.service.protocols.list(kind)[0].id, borrower = borrowers[i];
    const open = (name, input, frame, options = {}, signal) => fetch(machine.url + `/v1/records/${kind}/${gateway}/streams/${name}?`
      + new URLSearchParams({ target, ...input }), {
        method: name === 'runtime-out' ? 'GET' : 'POST', signal, body: frame && JSON.stringify(frame) + '\n',
        headers: { ...ndjson, 'test-friend': borrower.name, ...options },
      });
    const connect = async (participant, connection = randomUUID()) => {
      const stop = new AbortController();
      t.after(() => stop.abort());
      const frames = readFrames((await answered(await open('runtime-out', { participant, connection }, undefined, {}, stop.signal))).body);
      assert.deepEqual((await frames.next()).value, { ready: true });
      return { connection, frames, participant, open, borrower, stop };
    };
    return { open, connect };
  });
  const participant = randomUUID();
  await control({ probe: { record: { kind: RUNTIME, id: runtime.id }, owner: b.id } });
  const first = await routes[0].connect(participant);
  assert.equal((await control()).secondHopResult, 'forbidden');
  await until(async () => (await control()).connections === 1, 'first native connection');
  const none = await routes[1].open('runtime-in', { connection: first.connection }, { acp: { jsonrpc: '2.0', method: 'session/cancel' } });
  assert.equal((await none.json()).error.code, 'forbidden');
  first.stop.abort();
  await first.frames.return();
  await until(async () => (await control()).connections === 0, 'first native disconnect');
  const resumed = await routes[1].connect(participant);
  const opened = await until(async () => (await control()).directories.length >= 4 && control(), 'same participant across two ingresses');
  assert.equal(opened.directories.at(-2), opened.directories.at(-1));

  const other = await routes[0].connect(randomUUID());
  function prompt(link) {
    const acp = { jsonrpc: '2.0', id: randomUUID(), method: 'session/prompt', params: { sessionId: link.participant, prompt: [] } };
    const binding = { executionId: acp.id, participantId: link.participant, turnId: randomUUID(), promptHash: executionHash(acp) };
    const proof = borrowerExecutionProof(link.borrower, 'prompt', runtime.id, binding, now);
    const frame = { acp, execution: { proof, turnId: binding.turnId } };
    return { acp, binding, send: () => link.open('runtime-in', { connection: link.connection }, frame) };
  }
  const turns = [prompt(resumed), prompt(other)];
  const answers = await Promise.all(turns.map(turn => turn.send()));
  assert.deepEqual(answers.map(response => response.status).sort(), [200, 204]);
  const lost = answers.findIndex(response => response.status === 200), won = 1 - lost;
  assert.equal((await readExecutionFrame(answers[lost].body)).fact.state, 'not_started');
  const retry = await turns[won].send();
  assert.equal((await readExecutionFrame(retry.body)).fact.state, 'running');
  const active = [resumed, other][won], { acp, binding } = turns[won];
  await until(async () => (await control()).prompts.find(row => row.id === acp.id), 'one native prompt');
  await control({ callback: { id: acp.id, key: 1, name: 'workspace__read_file', args: { path: 'source.txt' } } });
  const { value: call } = await active.frames.next();
  assert.equal(call.request.server, 'workspace');
  assert.equal((await active.open('runtime-in', { connection: active.connection },
    { mcpResult: call.mcp, result: { status: 200, headers: {}, body: JSON.stringify({ result: active.borrower.name }) } })).status, 204);
  assert.deepEqual(await until(async () => new Map((await control()).replies).get(1), 'callback round trip'), { result: active.borrower.name });
  await control({ end: acp.id });
  const { value: receipt } = await active.frames.next();
  assert.equal(receipt.execution.proof.author, author);
  assert.equal(receipt.execution.fact.authorizationId, grant.grant);
  assert.equal(receipt.execution.fact.state, 'completed');

  const address = { participant: active.participant, executionId: acp.id };
  const lookup = { turnId: binding.turnId, promptHash: binding.promptHash,
    proof: borrowerExecutionProof(active.borrower, 'lookup', runtime.id, binding, now) };
  // The execution proof belongs to the original project, independent of the authenticated entry.
  assert.deepEqual((await readExecutionFrame((await answered(await routes[won].open('runtime-result', address, lookup))).body)).fact,
    receipt.execution.fact);

  const forwarded = calls.find(call => call.owner === b.id && call.path.includes('runtime-out'));
  assert.ok(forwarded?.headers['coda-friend-delegation']);
  const deny = async (url, headers) => {
    const response = await fetch(url, { headers });
    assert.equal((await response.json()).error.code, 'forbidden');
  };
  const naked = forwarded.path.replace('/v1/delegated/records', '/v1/records');
  await deny(b.url + naked, { 'test-backend': a.id, [STREAM_ORIGIN]: originHeader({ plugin: 'friends' }) });
  await deny(b.url + forwarded.path, { ...forwarded.headers, 'test-backend': a.id, 'coda-friend-delegation': 'forged' });
  await deny(b.url + forwarded.path + '&rootAuthor=' + root.author, { ...forwarded.headers, 'test-backend': forwarded.id });

  const revoked = await fromView(c, 'revoke', mutation);
  assert.ok(Number.isSafeInteger(revoked.revokedAt));
  assert.equal((await (await turns[won].send()).json()).error.code, 'forbidden');
  assert.equal((await (await routes[won].open('runtime-result', address, lookup)).json()).error.code, 'forbidden');
  for (const link of [resumed, other]) {
    assert.equal(await link.frames.next().then(result => result.done, () => true), true);
    const response = await link.open('runtime-in', { connection: link.connection }, { acp: { jsonrpc: '2.0', method: 'session/cancel' } });
    assert.equal((await response.json()).error.code, 'forbidden');
  }
  for (let i = 0; i < routes.length; i++) {
    const denied = await routes[i].open('runtime-out', { participant: randomUUID(), connection: randomUUID() });
    assert.equal((await denied.json()).error.code, 'forbidden');
    await until(() => [a, c][i].service.protocolMirror.copy(BRIDGE, b.service.protocols.list(BRIDGE)[0].id)?.status.offers?.length === 0,
      'revoked projection');
  }
  assert.equal((await c.self('revoke', mutation)).revokedAt, revoked.revokedAt);
  const { forgotten, directories } = await control();
  assert.deepEqual(new Set(forgotten), new Set(directories));
  assert.equal(forgotten.length, 8);
  assert.deepEqual((await a.self('list')).grants.filter(row => row.grant === grant.grant).map(row => row.revokedAt), [revoked.revokedAt]);
});

test(`Core ${level} lends native Codex through the real Friends gateway and forgets it on revoke`,
  { skip: !core || process.platform !== 'darwin', timeout: 30_000 }, async t => {
    assert.equal(execFileSync('git', ['-C', core, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), pin);
    const load = file => import(pathToFileURL(join(core, file)).href);
    const [{ start }, { productServer }, { crossingOf }, { readPlugin }, { generateIdentity, signBinding, signCert },
      { until }, { agentResourceId }, { borrowerExecutionProof, executionHash, readExecutionFrame }] = await Promise.all([
      'test/server.mjs', 'src/transport/http.mjs', 'src/crossing/index.mjs', 'src/components/plugins/plugin-rules.mjs',
      'src/domain/accord.mjs', 'test/until.mjs', 'src/components/session-config/agent-resources.mjs',
      'src/components/session-config/runtime-executions.mjs',
    ].map(load));
    const dir = await mkdtemp('/tmp/coda-codex57-');
    const hosts = [], servers = [];
    const stop = new AbortController();
    t.after(async () => {
      stop.abort();
      for (const server of servers) { server.closeAllConnections(); server.close(); }
      await Promise.all(hosts.map(host => host.close({ stopSessions: true })));
      await rm(dir, { recursive: true, force: true });
    });
    let writeRequested = false;
    const { url: modelUrl, requests } = await fakeResponses(t, ['gpt-6.2-sol'], body => {
      if (!writeRequested && JSON.stringify(body.input).includes('write the project fixture')) {
        writeRequested = true;
        return { namespace: 'coda_workspace', name: 'workspace__write_file', arguments: { path: 'approved.txt', text: 'from native Codex' } };
      }
    });
    const probe = join(dir, 'probe');
    await mkdir(probe);
    await writeFile(join(probe, 'package.json'), JSON.stringify({ name: 'probe', version: '1.0.0', engines: { coda: 57 },
      contributes: { modelProviders: [{ id: 'responses', title: 'Probe', api: 'openai-responses', scope: 'local' }] } }));
    const codex = fileURLToPath(new URL('../../../plugins/codex', import.meta.url));
    const now = 6, root = generateIdentity();
    const friendsPlugin = readPlugin(friendsPath, { kind: 'builtin' });
    const client = await start({ root: join(dir, 'borrower'), now: () => now, space: false,
      plugins: { catalog: new Map([['friends', friendsPlugin]]) } });
    hosts.push(client);
    const borrower = client.service.friends, borrowerIdentity = borrower.identity;
    borrower.friendScope = () => scope;
    const cert = signCert({ key: borrowerIdentity.author, from: 0, until: 100 }, root.privateKey);
    borrower.setCert({ root: root.author, cert });
    const friend = { friend: true, node: 'borrower', device: 'node:borrower', scope };
    const ingress = new Map(), delegated = [];
    async function boot(name, paths) {
      const plugins = paths.map(path => readPlugin(path, { kind: 'builtin' }));
      const host = await start({ root: join(dir, name), now: () => now, space: false,
        plugins: { catalog: new Map(plugins.map(plugin => [plugin.id, plugin])) } });
      hosts.push(host);
      const { service } = host, id = service.serviceID;
      service.friends.friendScope = () => scope;
      service.directoryRecords.own('machines', () => [{ name: id, spec: { name, delegationKey: service.friends.delegationKey() } }]);
      const server = productServer(service, {}, req => {
        const backend = req.headers['test-backend'];
        if (backend) {
          assert.ok(ingress.has(backend) && backend !== id);
          return { backend, device: 'backend:' + backend, space: scope };
        }
        assert.equal(name, 'entry');
        return friend;
      });
      servers.push(server);
      const url = await listen(server);
      ingress.set(id, url);
      return { id, url, name, service, self: (operation, input = {}) => service.views.pluginHost.querySelf('friends', 'agents.' + operation, input) };
    }
    const holder = await boot('holder', [friendsPath, codex, probe]);
    const entry = await boot('entry', [friendsPath]);
    const space = [entry, holder];
    for (const { service, id } of space) {
      const request = async ({ owner }, path, { method, headers, body, signal }) => {
        if (path.startsWith('/v1/delegated/records/')) delegated.push({ path, signed: Boolean(headers['coda-friend-delegation']) });
        return answered(await fetch(ingress.get(owner) + path, { method, headers: { ...headers, 'test-backend': id },
          body, signal, ...(body ? { duplex: 'half' } : {}) }));
      };
      service.crossingModule = crossingOf({
        backends: async () => space.map(({ id: owner, name }) => ({ owner, name })),
        exchange: async (method, target, path, { body, headers, signal }) => (await request(target, path, {
          method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers }, signal,
        })).json(),
        open: request,
      }, (owner, subject) => service.friends.coreClaim(owner, subject, id));
    }
    entry.service.friends.acceptBinding(friend, { binding: signBinding({ author: root.author, id: friend.node,
      version: now, scope, endpoint: friend.node, cert }, borrowerIdentity.privateKey) });
    await Promise.all([entry.service.plugins.install('friends'), holder.service.plugins.install('friends'), holder.service.plugins.install('probe')]);
    const models = holder.service.plugins.models;
    const modelService = models.registerLocal('probe', 'responses', { url: modelUrl });
    await models.listening();
    await holder.service.plugins.install('codex');
    holder.service.plugins.setSettings('codex', { 'codex.modelProviders': { value: [modelService.name] } });
    await holder.service.views.pluginHost.module('codex');
    const agent = agentResourceId(holder.id, 'codex'), author = holder.service.friends.identity.author;
    const runtime = holder.service.protocols.list(RUNTIME).find(record => record.spec.nativeAgent === agent);
    assert.ok(runtime);
    assert.equal(runtime.spec.platform, 'darwin');
    await Promise.all(space.map(({ service }) => service.recordDirectoryHost.follow()));
    await until(async () => (await entry.self('targets')).some(row => row.id === agent && row.holder === holder.id), 'Codex in entry picker');
    await until(() => holder.service.protocolMirror.copy(BRIDGE, entry.service.protocols.list(BRIDGE)[0]?.id)?.spec.author, 'entry bridge at holder');
    await until(() => holder.service.callKernelHost.delegationKeyOf(entry.id), 'entry delegation key at holder');
    const subject = { kind: 'rootAuthor', key: root.author }, quota = { from: 0, to: 10, limit: 2 };
    const grant = await entry.self('grant', { agent, subject, quota, label: 'Codex test' });
    assert.equal(grant.holder, holder.id);
    assert.deepEqual((await holder.self('list')).grants.find(row => row.grant === grant.grant)?.quota, quota);
    const offer = await until(() => entry.service.friends.read(KIND_AGENT_TARGETS)
      .flatMap(({ record }) => record.body.agents).find(item => item.grant === grant.grant), 'signed Codex offer');
    assert.equal(offer.spec.delegatedRuntime, true);
    assert.equal(offer.spec.isolatedOnly, true);
    const target = targetId(author, grant.grant + '\0' + runtime.id);
    const entryIdentity = entry.service.friends.identity;
    borrower.acceptBinding({ ...friend, node: entry.name, device: 'node:' + entry.name }, { binding: signBinding({
      author: entryIdentity.author, id: entry.name, version: now, scope, endpoint: entry.name,
    }, entryIdentity.privateKey) });
    const dial = '/dial/100.64.0.4';
    client.service.crossingModule = crossingOf({
      backends: async () => [],
      async call(method, path, { body } = {}) {
        if (path === '/status') return { node: friend.node };
        if (path === '/peers') return { peers: [{ node: entry.name, ip: '100.64.0.4' }] };
        assert.equal(path, dial + '/v1/directory');
        return (await answered(await fetch(entry.url + '/v1/directory', { method, body: JSON.stringify(body) }))).json();
      },
      async fetch(path, options) {
        assert.ok(path.startsWith(dial + '/'));
        const response = await answered(await fetch(entry.url + path.slice(dial.length), {
          ...options, ...(options.body ? { duplex: 'half' } : {}),
        }));
        return { status: response.status, headers: Object.fromEntries(response.headers),
          stream: response.body ? Readable.fromWeb(response.body) : Readable.from([]) };
      },
    });
    await client.service.recordDirectoryHost.follow();
    await client.service.plugins.install('friends');
    await until(() => client.service.agentResources.listed().some(row => row.agentTarget === 'coda://agents/' + target),
      'signed Codex offer in borrower catalog');
    const api = async (path, value) => (await answered(await fetch(`http://127.0.0.1:${client.connection.port}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${client.connection.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(value),
    }))).json();
    const work = join(dir, 'project');
    await mkdir(work);
    const project = await api('/v1/projects', { name: 'Codex project', path: work });
    const run = await api('/v1/threads', { requestId: randomUUID(), projectId: project.id, agent: 'codex',
      settings: { agentTarget: target, mode: 'manual' }, checkout: { kind: 'original' }, text: 'write the project fixture' });
    const request = await until(() => {
      const operation = client.store.operation(run.operation.requestId);
      assert.ok(!['failed', 'unknown', 'completed'].includes(operation.stage), JSON.stringify(operation));
      return client.store.one("SELECT id FROM requests WHERE thread_id = ? AND kind = 'permission' AND state = 'pending'", run.thread.id);
    }, 'native Codex callback approval on project machine');
    assert.equal(requests.length, 1);
    assert.equal(holder.service.store.one('SELECT id FROM requests WHERE id = ?', request.id), null);
    assert.equal(entry.service.store.one('SELECT id FROM requests WHERE id = ?', request.id), null);
    await assert.rejects(readFile(join(work, 'approved.txt')), { code: 'ENOENT' });
    await api(`/v1/threads/${run.thread.id}/requests/${request.id}`,
      { submissionId: randomUUID(), answer: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    await until(() => client.store.operation(run.operation.requestId).stage === 'completed', 'project Codex completed');
    assert.equal(await readFile(join(work, 'approved.txt'), 'utf8'), 'from native Codex');
    assert.equal(requests.length, 2);
    assert.ok(requests[1].body.input.some(item => item.type === 'function_call_output' && item.call_id === 'call_1'));
    captureEvidence(t, 'Core 57 project callback and approved result', requests);
    const codaTools = ['agents', 'cancel', 'plugin_check', 'read_thread', 'read_tool_call', 'search', 'send',
      'spawn', 'status', 'stop_waiting', 'withdraw_proposal', 'workflow_cancel', 'workflow_check', 'workflow_list',
      'workflow_renew', 'workflow_resume', 'workflow_run', 'workflow_status', 'workflow_task'];
    assertModelTools(requests, ['namespace:coda_coda', ...codaTools.map(name => 'coda_coda.' + name),
      'namespace:coda_workspace', 'coda_workspace.workspace__bash', 'coda_workspace.workspace__read_file',
      'coda_workspace.workspace__write_file']);
    const gateway = entry.service.protocols.list(kind)[0].id;
    const participant = randomUUID(), connection = randomUUID();
    const open = (name, input, frame) => fetch(entry.url + `/v1/records/${kind}/${gateway}/streams/${name}?`
      + new URLSearchParams({ target, ...input }), { method: frame ? 'POST' : 'GET', body: frame && JSON.stringify(frame) + '\n',
        headers: ndjson, signal: stop.signal });
    const output = readFrames((await answered(await open('runtime-out', { participant, connection }))).body);
    assert.deepEqual((await output.next()).value, { ready: true });
    assert.ok(delegated.some(call => call.signed && call.path.includes('/streams/runtime-out')));
    const ledger = new DatabaseSync(join(dir, 'holder', 'plugins', 'friends', 'rpc', 'agent-participants.sqlite'), { readOnly: true });
    const bound = ledger.prepare('SELECT isolation_json FROM participants WHERE participant = ? AND delegated = 1').all(participant);
    ledger.close();
    assert.ok(bound.map(row => JSON.parse(row.isolation_json)).some(isolation =>
      isolation.rootAuthor === root.author && isolation.machine === borrowerIdentity.author));
    const message = (method, params) => ({ jsonrpc: '2.0', id: randomUUID(), method, params });
    const send = frame => open('runtime-in', { connection }, frame);
    async function reply(id) {
      for (;;) {
        const { value: frame, done } = await output.next();
        assert.equal(done, false, 'Codex runtime stream ended');
        assert.equal(frame.error, undefined, JSON.stringify(frame));
        if (frame.acp?.id === id) return frame;
      }
    }
    async function acp(method, params) {
      const request = message(method, params);
      assert.equal((await answered(await send({ acp: request }))).status, 204);
      const { acp } = await reply(request.id);
      assert.ok(acp.result, JSON.stringify(acp));
      return acp.result;
    }
    await acp('initialize', { protocolVersion: 1, clientInfo: { name: 'test', version: '1' } });
    const { sessionId } = await acp('session/new', { cwd: '/project', mcpServers: [] });
    function prompt(text) {
      const acp = message('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      const binding = { executionId: acp.id, participantId: participant, turnId: randomUUID(), promptHash: executionHash(acp) };
      const proof = borrowerExecutionProof(borrower, 'prompt', runtime.id, binding, now);
      return { binding, send: () => send({ acp, execution: { turnId: binding.turnId, proof } }) };
    }
    const first = prompt('open one turn');
    assert.equal((await answered(await first.send())).status, 204);
    const accepted = await reply(first.binding.executionId);
    assert.equal(accepted.acp.result.stopReason, 'end_turn');
    assert.equal(accepted.execution.proof.author, author);
    assert.equal(accepted.execution.fact.authorizationId, grant.grant);
    const executions = client.service.sessionConfig.runtimeExecutions;
    const route = { providerId: runtime.id, providerAuthor: author, principal: JSON.stringify(['friend', root.author, borrowerIdentity.author]) };
    assert.equal(executions.accept(route, first.binding, accepted.execution, accepted.acp).state, 'completed');
    const retry = await answered(await first.send());
    assert.equal(retry.status, 200);
    const duplicate = await readExecutionFrame(retry.body);
    assert.deepEqual(executions.accept(route, first.binding, duplicate), accepted.execution.fact);
    assert.equal(requests.length, 3);
    const denied = prompt('must never reach Codex');
    const refusal = await answered(await denied.send());
    assert.equal(refusal.status, 200);
    const receipt = await readExecutionFrame(refusal.body);
    assert.equal(executions.accept(route, denied.binding, receipt).state, 'not_started');
    assert.equal(receipt.fact.authorizationId, grant.grant);
    assert.equal(receipt.proof.author, author);
    assert.equal(requests.length, 3);
    captureEvidence(t, 'Core 57 signed runtime prompt; replay and quota denial added zero requests', requests.slice(2));
    assertModelTools(requests.slice(2), []);
    const { executionId, turnId, promptHash } = first.binding;
    const lookup = () => open('runtime-result', { participant, executionId }, { turnId, promptHash,
      proof: borrowerExecutionProof(borrower, 'lookup', runtime.id, first.binding, now) });
    const recovered = await readExecutionFrame((await answered(await lookup())).body);
    assert.deepEqual(executions.accept(route, first.binding, recovered), accepted.execution.fact);
    assert.ok(delegated.some(call => call.signed && call.path.includes('/streams/runtime-result')));
    const { stdout } = await promisify(execFile)(process.execPath, [join(core, 'src/adapters/coda/plugin-check.mjs'),
      holder.service.mcpSocket, 'check', codex, '--manifest', '--json']);
    const check = JSON.parse(stdout);
    assert.equal(check.ok, true, check.text);
    t.diagnostic(`Core ${level} plugin_check codex: ` + JSON.stringify(check.summary));
    const sessions = join(dir, 'holder', 'plugins', 'codex', 'isolated-sessions');
    const [identityDirectory] = await readdir(sessions);
    const participantDirectory = join(sessions, identityDirectory, participant);
    const executable = fileURLToPath(new URL('../../../plugins/codex/agent/isolated-entry.mjs', import.meta.url));
    const processList = () => execFileSync('/bin/ps', ['-axo', 'pgid=,command='], { encoding: 'utf8' }).split('\n');
    const isolatedGroups = processList().filter(line => line.includes(executable) &&
      [participant, run.thread.participantId].some(id => line.includes(id)));
    assert.equal(isolatedGroups.length, 2);
    const pgids = isolatedGroups.map(line => Number(line.trim().split(/\s+/)[0]));
    for (const pgid of pgids)
      assert.ok(processList().some(line => line.trim().startsWith(pgid + ' ') && line.includes('/bin/codex app-server')));
    const revoked = await entry.self('revoke', { agent, holder: holder.id, grant: grant.grant });
    assert.ok(revoked.revokedAt);
    assert.equal(revoked.cleanup, undefined, revoked.cleanupError);
    await assert.rejects(readdir(participantDirectory), { code: 'ENOENT' });
    await assert.rejects(readdir(join(sessions, identityDirectory, run.thread.participantId)), { code: 'ENOENT' });
    for (const pgid of pgids) assert.throws(() => process.kill(-pgid, 0), { code: 'ESRCH' });
    t.diagnostic('Core 57 revocation: 2 native process groups, 0 surviving PIDs');
    assert.equal((await (await lookup()).json()).error.code, 'forbidden');
    assert.equal(await output.next().then(result => result.done, () => true), true);
    const again = await holder.self('revoke', { grant: grant.grant });
    assert.equal(again.revokedAt, revoked.revokedAt);
    assert.equal(again.cleanup, undefined, again.cleanupError);
  });
