import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';

export async function listen(t, handle) {
  const server = createServer(handle);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

// CODA_TEST_CODA_BACKEND points to a Coda backend/ with its dependencies installed.
export async function backendProject(t, scratch, { git, coda } = {}) {
  const backend = process.env.CODA_TEST_CODA_BACKEND;
  assert.ok(backend, '需要 CODA_TEST_CODA_BACKEND 指向当前 Coda 的 backend 目录');
  const load = path => import(resolve(backend, 'src', path));
  const { isolatedCallback, isolatedHandshake } = await load('components/session-config/isolated-adapter.mjs');
  const { openRemoteMcp } = await load('components/session-config/remote-mcp.mjs');
  const { WorkspaceCommands } = await load('components/session-config/workspace-commands.mjs');
  const { ProcessStart } = await load('adapters/process-start.mjs');
  const { ProcessWatch } = await load('adapters/process-watch.mjs');
  const { Clock } = await load('adapters/clock.mjs');

  const checkout = join(scratch, 'checkout');
  await mkdir(checkout);
  await writeFile(join(checkout, 'marker.txt'), 'first line\nCONTROLLER_SEARCH_42\n');
  const env = { HOME: scratch, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' };
  if (git) {
    execFileSync('git', ['init', '-q'], { cwd: checkout, env });
    execFileSync('git', ['add', 'marker.txt'], { cwd: checkout, env });
    execFileSync('git', ['commit', '-qm', 'marker'], { cwd: checkout, env: { ...env,
      GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } });
  }

  let hostCoda, localCoda, project;
  if (coda) {
    // The backend's own test host, SQLite store and MCP shim. Keep the Unix socket path short on macOS.
    const { start } = await import(resolve(backend, 'test/application.mjs'));
    const { fixtureAgents } = await import(resolve(backend, 'test/shipped-plugins.mjs'));
    const { mcpSocket } = await load('transport/mcp-socket.mjs');
    const root = await mkdtemp('/private/tmp/lend-coda-');
    // A temporary database alone does not isolate startup probes of the user's accounts.
    const agents = fixtureAgents();
    for (const plugin of agents.plugins.catalog.values()) plugin.records = [];
    const host = await start({ root, ...agents });
    const { service, store } = host;
    const socket = await mcpSocket(service, service.mcpSocket);
    t.after(async () => { socket.close(); await host.close(); await rm(root, { recursive: true, force: true }); });
    project = await service.createProject({ name: 'LayerProject', path: checkout });
    const { thread } = service.first({ requestId: randomUUID(), projectId: project.id, agent: 'kimi',
      checkout: { kind: 'original' }, text: 'controlled-hold' });
    await t.waitFor(() => assert.ok(service.runs.has(thread.id)));
    const servers = service.sessionConfig.mcpServers(store.thread(thread.id));
    hostCoda = servers({ remote: true }).find(server => server.name === 'coda');
    // The same session's server as an agent run on this machine is given it (session/new `mcpServers`).
    localCoda = servers().find(server => server.name === 'coda');
  }

  const liveness = new ProcessWatch({ every: 100 });
  const manager = new WorkspaceCommands({ stateDir: join(scratch, 'commands'), packageRoot: backend,
    start: new ProcessStart({}), clock: new Clock(), liveness });
  const modes = ['full'];
  const state = { active: true, checkout, participant: 'p', connectionGeneration: 'g', epoch: 0, selected: 'full',
    parent: modes, policy: modes, grant: modes, supported: modes, allows: () => true };
  const bridge = await openRemoteMcp({ binding: { mode: 'remote-mcp' }, participant: 'p', connectionGeneration: 'g',
    checkout, env, hostCoda, current: () => state, commands: { manager, threadId: 't1', origin: () => null } });
  t.after(async () => { bridge.close(); await manager.stopForThread('t1', 'test over'); manager.close(); liveness.close(); });
  let turn;
  const callback = await listen(t, async (request, response) => {
    const server = request.url.slice(1) || undefined;
    const body = await text(request);
    const answer = await isolatedCallback({ method: request.method, server, body }, bridge, t.signal,
      () => !!turn, undefined, () => ({ gen: 1, turn }));
    response.writeHead(answer.status, answer.headers).end(answer.body);
  });
  const handshake = (method, params) => isolatedHandshake({ method, params }, bridge).params;
  return { checkout, projectId: project?.id, localCoda, callback, handshake, setTurn(id) { turn = id; } };
}
