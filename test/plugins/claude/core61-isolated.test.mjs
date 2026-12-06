import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFrames } from '@coda-console/protocol/frames';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';
import { targetId } from '../../../plugins/friends/lib/agent-gateway.mjs';

const core = process.env.CODA_CORE_CHECKOUT;
const plugins = fileURLToPath(new URL('../../../plugins/', import.meta.url));
const fromCore = path => import(pathToFileURL(join(core, path)));

const listen = async server => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
};
const close = server => {
  server.closeAllConnections();
  return new Promise(resolve => server.close(resolve));
};

test('a signed friend borrows Claude, looks up the receipt and resumes through the Core gateway',
  { skip: !core && 'set CODA_CORE_CHECKOUT to a Core 61 checkout with backend dependencies installed', timeout: 90_000 }, async t => {
  const [{ start }, { readPlugin }, { productServer }, { generateIdentity, signBinding, signCert },
    { borrowerExecutionProof, executionHash, readExecutionFrame }, { until }] = await Promise.all([
    fromCore('backend/test/server.mjs'), fromCore('backend/src/components/plugins/plugin-rules.mjs'), fromCore('backend/src/transport/http.mjs'),
    fromCore('backend/src/domain/accord.mjs'), fromCore('backend/src/components/session-config/runtime-executions.mjs'), fromCore('backend/test/until.mjs'),
  ]);
  // Session hosts use Unix sockets with a length limit, including when this test runs under a workflow runner.
  const dir = await mkdtemp('/tmp/coda-bc-');
  const stop = new AbortController(), requested = [], cleanup = [];
  t.after(async () => {
    stop.abort();
    for (const dispose of cleanup.reverse()) await dispose();
    await rm(dir, { force: true, recursive: true });
  });
  const api = createServer(async (request, response) => {
    if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) return response.end('{}');
    const body = await new Response(Readable.toWeb(request)).json(), model = body.model;
    if (body.stream !== true) return response.end(JSON.stringify({ id: 'msg_fixture', type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    requested.push(body);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    event('message_start', { message: { id: 'msg_fixture', type: 'message', role: 'assistant', model, content: [],
      stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'borrowed Claude reply' } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
    event('message_stop', {});
    response.end();
  });
  for (const name of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE_CODE_|CODA_CLAUDE_)/.test(name)) delete process.env[name];
  Object.assign(process.env, { ANTHROPIC_API_KEY: 'local-fixture-key', ANTHROPIC_BASE_URL: await listen(api),
    CLAUDE_CONFIG_DIR: join(dir, 'claude-config'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' });
  cleanup.push(() => close(api));

  const friendsPath = process.env.CODA_FRIENDS_BEFORE ?? join(plugins, 'friends');
  const catalog = new Map([['friends', friendsPath], ['claude', join(plugins, 'claude')]]
    .map(([id, path]) => [id, readPlugin(path, { kind: 'builtin' })]));
  const app = await start({ root: join(dir, 'state'), plugins: { catalog } });
  cleanup.push(() => app.close());
  const { service } = app;
  for (const id of catalog.keys()) service.plugins.install(id);
  const root = generateIdentity(), identity = generateIdentity(), now = Date.now();
  const scope = 'coda-space/claude-smoke', node = 'borrower', device = 'node:' + node;
  service.friends.friendScope = () => scope;
  const friend = { friend: true, client: device, device, node, scope };
  const cert = signCert({ key: identity.author, from: now - 1, until: now + 120_000 }, root.privateKey);
  const binding = signBinding({ author: root.author, id: node, endpoint: node, scope, version: now, cert }, identity.privateKey);
  service.friends.acceptBinding(friend, { binding });

  const gatewayKind = 'coda/agent-runtime-gateway@1', runtimeKind = 'coda/agent-runtime@1';
  let gateway, runtime;
  await until(() => (gateway = service.protocols.list(gatewayKind).find(one => one.provider === 'friends' || one.plugin === 'friends'))
    && (runtime = service.protocols.list(runtimeKind).find(one => one.spec.agent === 'claude-sdk' && one.spec.nativeAgent)));
  const store = createRpcStore(service.plugins.stateDir('friends'));
  const lender = service.friends.identity.author;
  const { entry: grant } = await store.addAgentGrant({ holder: { machine: lender }, agent: runtime.spec.nativeAgent,
    subject: { kind: 'rootAuthor', key: root.author }, createdAt: now, friendMcp: true });
  const target = targetId(lender, grant.id + '\0' + runtime.id);

  const server = productServer(service, {}, async () => friend), url = await listen(server);
  cleanup.push(() => close(server));
  const participant = randomUUID();
  let connection = randomUUID();
  const stream = (name, input) => url + '/v1/records/' + gatewayKind + '/' + gateway.id + '/streams/' + name + '?'
    + new URLSearchParams({ target, ...input });
  let frames;
  async function open() {
    const output = await fetch(stream('runtime-out', { participant, connection }), { signal: stop.signal });
    assert.equal(output.status, 200, output.status === 200 ? undefined : await output.text());
    frames = readFrames(output.body);
    await next(frame => frame.ready);
  }
  const next = async predicate => {
    for (;;) {
      const { value, done } = await frames.next();
      assert.equal(done, false, 'the borrowed runtime output closed');
      if (predicate(value)) return value;
    }
  };
  const rpc = { jsonrpc: '2.0' };
  const send = async (acp, execution) => {
    const response = await fetch(stream('runtime-in', { connection }), { method: 'POST', signal: stop.signal,
      headers: { 'content-type': 'application/x-ndjson' }, body: JSON.stringify({ acp: { ...rpc, ...acp }, ...(execution ? { execution } : {}) }) + '\n' });
    assert.equal(response.status, 204, response.status === 204 ? undefined : await response.text());
  };
  await open();
  await send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
  assert.equal((await next(frame => frame.acp?.id === 1)).acp.result.protocolVersion, 1);
  await send({ id: 2, method: 'session/new', params: { cwd: '/project', mcpServers: [] } });
  const created = (await next(frame => frame.acp?.id === 2)).acp;
  assert.ok(created.result?.sessionId, JSON.stringify(created));
  const acp = { ...rpc, id: randomUUID(), method: 'session/prompt',
    params: { sessionId: created.result.sessionId, prompt: [{ type: 'text', text: 'borrower smoke test' }] } };
  const turnId = randomUUID(), bindingForPrompt = { executionId: acp.id, participantId: participant, turnId, promptHash: executionHash(acp) };
  const proof = type => borrowerExecutionProof({ identity, certInfo: () => ({ root: root.author, cert }) }, type, runtime.id, bindingForPrompt, Date.now());
  await send(acp, { turnId, proof: proof('prompt') });
  let reply = '';
  const terminal = await next(({ acp: message }) => {
    if (message?.params?.update?.sessionUpdate === 'agent_message_chunk') reply += message.params.update.content.text;
    return message?.id === acp.id;
  });
  assert.equal(terminal.acp.result?.stopReason, 'end_turn', JSON.stringify(terminal));
  assert.equal(terminal.execution.fact.state, 'completed');
  assert.match(reply, /borrowed Claude reply/);
  assert.ok(requested.some(one => JSON.stringify(one.messages).includes('borrower smoke test')));
  const lookup = await fetch(stream('runtime-result', { participant, executionId: acp.id }), { method: 'POST', signal: stop.signal,
    headers: { 'content-type': 'application/x-ndjson' }, body: JSON.stringify({ turnId, promptHash: bindingForPrompt.promptHash, proof: proof('lookup') }) + '\n' });
  assert.equal(lookup.status, 200, lookup.status === 200 ? undefined : await lookup.text());
  const executions = service.protocolCalls.runtimeExecutions;
  const receiptRoute = { providerId: runtime.id, providerAuthor: lender, principal: JSON.stringify(['friend', root.author, identity.author]) };
  const liveFact = executions.accept(receiptRoute, bindingForPrompt, terminal.execution, terminal.acp);
  const lookedUp = executions.accept(receiptRoute, bindingForPrompt, await readExecutionFrame(lookup.body));
  assert.deepEqual(lookedUp, liveFact);
  await frames.return();
  await until(() => service.protocolCalls.isolatedRuntimes.dirs().length === 0);
  connection = randomUUID();
  await open();
  await send({ id: 3, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
  assert.equal((await next(frame => frame.acp?.id === 3)).acp.result?.protocolVersion, 1);
  await send({ id: 4, method: 'session/load', params: { sessionId: created.result.sessionId, cwd: '/project', mcpServers: [] } });
  const loaded = (await next(frame => frame.acp?.id === 4)).acp;
  assert.ok(loaded.result, JSON.stringify(loaded));
  await frames.return();
});
