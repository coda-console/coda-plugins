// Opt-in: CODA_TEST_AGY and CODA_TEST_CODA_BACKEND (Coda's backend/ with its dependencies installed).
// Real ordinary ACP, stdio shim, socket, read_thread and temporary SQLite. Only the model is on loopback.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { AgentProcess } from '../../helpers/agent.mjs';
import { manifest } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';

const agy = process.env.CODA_TEST_AGY, backend = process.env.CODA_TEST_CODA_BACKEND;
test('ordinary agy keeps Coda through large pages, empty messages and a failed call, including the next prompt', {
  skip: !agy || !backend, timeout: 60000,
}, async t => {
  const { start } = await import(resolve(backend, 'test/application.mjs'));
  const { fixtureAgents, registerProject } = await import(resolve(backend, 'test/shipped-plugins.mjs'));
  const { mcpSocket } = await import(resolve(backend, 'src/transport/mcp-socket.mjs'));
  const dir = await realpath(await mkdtemp('/tmp/agy-read-'));
  const home = join(dir, 'home'), settings = join(home, '.gemini/antigravity-cli');
  let app, socket, model, child;
  t.after(async () => {
    if (child) { await child.terminate(1500); child.kill(); }
    model?.closeAllConnections(); model?.close();
    socket?.close(); await app?.close();
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(settings, { recursive: true });
  await writeFile(join(settings, 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }));
  const agents = fixtureAgents();
  for (const plugin of agents.plugins.catalog.values()) plugin.records = [];
  app = await start({ root: join(dir, 'state'), ...agents });
  const { service, store } = app;
  const project = await registerProject(service, home, 'Fixture');
  const config = service.sessionConfig;
  config.mcpSocket = join(dir, 'mcp.sock');
  socket = await mcpSocket(service, config.mcpSocket);
  const base = { projectId: project.id, agent: 'kimi', checkout: { kind: 'original' } };
  const { thread } = store.acceptFirstMessage({ ...base, requestId: 'target', settings: {}, text: '', quotes: ['quoted'] });
  const reference = 'coda://threads/' + thread.id;
  for (let i = 0; i < 7; i++) store.saveItem({ threadId: thread.id, kind: 'agent_message', text: '文'.repeat(10600) });
  store.saveItem({ threadId: thread.id, kind: 'agent_message', text: 'latest' });
  // Use the host descriptor and identity issued to this disposable session, just as in a normal ACP launch.
  const launches = new Map(), link = config.hostLink;
  config.hostLink = { ...link, launch(options) {
    launches.set(options.env.CODA_THREAD_ID, options.env.CODA_TOKEN);
    return link.launch(options);
  } };
  const { thread: caller } = service.first({ ...base, requestId: 'caller', text: 'controlled-hold' });
  await t.waitFor(() => assert.ok(launches.get(caller.id)), { timeout: 15000 });
  const token = launches.get(caller.id);
  const mcpServers = config.mcpServers(store.thread(caller.id), token)();
  const role = process.env.CODA_TEST_AGY_HOST_ROLE;
  if (role) mcpServers[0].args.splice(0, 1, role, 'mcp-shim');
  const tool = service.tool.bind(service);
  service.tool = (id, name, args, options) => {
    if (name === 'read_thread' && args.limit === 2) throw new Error('fixture failure');
    return tool(id, name, args, options);
  };

  const results = [], available = [], permissions = [];
  let batches;
  model = createServer(async (request, response) => {
    if (!request.url.startsWith('/')) return response.writeHead(403).end();
    const body = await new Response(request).json();
    const names = body.tools?.flatMap(group => group.functionDeclarations?.map(fn => fn.name) ?? []) ?? [];
    let parts = [{ text: 'offline' }];
    if (names.length) {
      available.push(names.includes('call_mcp_tool'));
      for (const part of body.contents.at(-1).parts) if (part.functionResponse) results.push(part.functionResponse.response);
      // agy lists the current per-open server name in the model's system instruction.
      const server = JSON.stringify(body.systemInstruction)?.match(/coda[0-9a-f]{16}/)?.[0] ?? 'coda';
      const batch = batches.shift();
      if (batch) parts = batch.map(args => ({ functionCall: { name: 'call_mcp_tool',
        args: { ServerName: server, ToolName: 'read_thread', Arguments: { reference, ...args } } } }));
    }
    const answer = { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(answer) + '\n\n');
  });
  model.on('connect', (_, client) => client.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const url = 'http://127.0.0.1:' + model.address().port;
  const env = { HOME: home, PATH: '/usr/bin:/bin', AGY_CLI_DISABLE_AUTO_UPDATE: 'true', CODA_TOOLS: JSON.stringify({ agy }),
    CODA_TOKEN: token, CODA_THREAD_ID: caller.id,
    CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('antigravity'), GEMINI_API_KEY: 'fake-local-only',
    GOOGLE_GEMINI_BASE_URL: url, HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url, NO_PROXY: '127.0.0.1' };
  t.diagnostic('agy ' + execFileSync(agy, ['--version'], { env, encoding: 'utf8' }).trim());
  child = new AgentProcess({ command: manifest('antigravity').contributes.agents[0].command, cwd: home, env,
    onMessage: ({ id, method, params }) => {
      if (method !== 'session/request_permission') return;
      permissions.push(params.toolCall);
      const optionId = params.options.find(o => o.kind === 'allow_once').optionId;
      child.respond(id, { outcome: { outcome: 'selected', optionId } });
    } });
  const call = async (method, params) => {
    const reply = await child.request(method, params, { timeout: 12000 });
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return reply.result;
  };
  await call('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await call('session/new', { cwd: home, mcpServers });
  const latest = [{ limit: 1 }];
  for (const turn of [
    [[{ limit: 8 }], [{}, { tools: true, limit: 200 }], latest], // large control, same batch including the empty row, then another read
    [[{ limit: 2 }], latest], // even an unexpected handler error must stay local to its call
    [latest],
  ]) {
    batches = turn;
    const first = available.length;
    await call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'read fixture' }] });
    t.diagnostic('call_mcp_tool present at prompt start: ' + available[first]);
  }
  const pages = [];
  for (const { output, error } of results) {
    const file = /file:\/\/[^\s]+/.exec(output)?.[0];
    const text = file ? await readFile(new URL(file), 'utf8') : output;
    t.diagnostic(error ?? ('page bytes: ' + Buffer.byteLength(text)));
    pages.push(text && JSON.parse(text));
  }
  assert.ok(available.every(Boolean));
  assert.deepEqual(pages.map(page => page?.messages.length), [8, 9, 9, 1, undefined, 1, 1]);
  assert.ok(Buffer.byteLength(JSON.stringify(pages[0])) > 200 * 1024);
  assert.equal(pages[1].messages[0].text, '');
  assert.match(results[4].error, /Internal error/);
  assert.equal(pages.at(-1).messages[0].text, 'latest');
  // Default mode forwards the real frame that Auto must recognize.
  const [permission] = permissions;
  assert.equal(permission.name, 'call_mcp_tool');
  assert.match(permission.args.ServerName, /^coda[0-9a-f]{16}$/);
  assert.equal(permission.args.ToolName, 'read_thread');
  assert.deepEqual(permission.rawInput, permission.args);
});
