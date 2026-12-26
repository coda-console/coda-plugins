import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { tcpProxy } from '../helpers/tcp-proxy.mjs';

export async function listen(t, handle) {
  const server = createServer(handle);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

// CODA_TEST_CODA_BACKEND points to a Coda backend/ with its dependencies installed.
export async function backendProject(t, scratch, { git, coda, rtt, whole = false, legacy = process.env.LEND_E2E_FIXTURE === 'legacy' } = {}) {
  const backend = process.env.CODA_TEST_CODA_BACKEND;
  assert.ok(backend, '需要 CODA_TEST_CODA_BACKEND 指向当前 Coda 的 backend 目录');
  const load = path => import(resolve(backend, 'src', path));
  const { isolatedCallback, isolatedHandshake } = await load('components/session-config/isolated-adapter.mjs');
  const { PreparationGrant } = await load('orchestration/service.mjs').catch(() => ({}));
  const { openRemoteMcp } = await load('components/session-config/remote-mcp.mjs');
  const { grantAllows } = await load('components/session-config/isolated-grants.mjs');
  const { WorkspaceCommands } = await load('components/session-config/workspace-commands.mjs');
  const { ProcessStart } = await load('adapters/process-start.mjs');
  const { ProcessWatch } = await load('adapters/process-watch.mjs');
  const { Clock } = await load('adapters/clock.mjs');

  const repository = join(scratch, 'repository');
  const checkout = legacy ? join(scratch, 'checkout') : join(repository, 'checkout');
  await mkdir(checkout, { recursive: true });
  const marker = 'CONTROLLER_SEARCH_' + randomUUID().slice(0, 8);
  const configMarker = 'CODEIUM_CONFIG_' + randomUUID().slice(0, 8);
  await writeFile(join(checkout, 'marker.txt'), `first line\n${marker}\n`);
  await writeFile(join(scratch, 'outside.txt'), 'outside fixture\n');
  const env = { HOME: scratch, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' };
  const useGit = git || rtt !== undefined;
  if (useGit) {
    const gitRoot = legacy ? checkout : repository;
    execFileSync('git', ['init', '-q'], { cwd: gitRoot, env });
    execFileSync('git', ['add', '.'], { cwd: gitRoot, env });
    execFileSync('git', ['commit', '-qm', 'marker'], { cwd: gitRoot, env: { ...env,
      GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } });
    if (!legacy) {
      const worktreeGit = join(scratch, 'worktree-git', 'project');
      await mkdir(worktreeGit, { recursive: true });
      await writeFile(join(checkout, '.git'), `gitdir: ${worktreeGit}\n`);
      await writeFile(join(checkout, '.codeium.yaml'), `startup_marker: ${configMarker}\n`);
    }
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
  const modes = legacy ? ['full'] : ['safe', 'manual', 'auto', 'full'];
  const targetRecord = { id: randomUUID(), owner: 'lender', remoteMcp: true, body: { agent: 'antigravity' } };
  const target = targetRecord.id;
  const sameSpace = whole || coda;
  const binding = legacy ? { mode: 'remote-mcp' } : { version: 1, mode: 'remote-mcp', agent: 'antigravity', target,
    provider: sameSpace ? { kind: 'space', machine: 'lender' } : { kind: 'gateway', gateway: randomUUID(), machine: 'lender' },
    ...sameSpace ? {} : { runtime: { id: target } } };
  const state = { active: true, checkout, participant: 'p', connectionGeneration: 'g', epoch: 0, selected: 'full',
    parent: modes, policy: modes, grant: modes, supported: modes,
    target: targetRecord, targetRecord, allows: legacy ? () => true : grantAllows({ tools: new Map(), servers: new Map() }, () => null, () => null) };
  // The engine looks at the workspace root before the guest starts, with no turn going, as Coda allows while it opens a borrowed session.
  const preparing = !legacy && PreparationGrant ? new PreparationGrant(() => true, () => {}) : null;
  const bridgeOptions = { binding, participant: 'p', connectionGeneration: 'g', checkout, env, hostCoda, preparing,
    current: () => state, commands: { manager, threadId: 't1', origin: () => null } };
  const openBridge = extra => openRemoteMcp({ ...bridgeOptions, ...extra });
  t.after(async () => { await manager.stopForThread('t1', 'test over'); manager.close(); liveness.close(); });
  if (rtt !== undefined) return latencyProject(t, load, openBridge, isolatedCallback, checkout, rtt, sameSpace, target,
    { marker, configMarker, legacy, auditRoot: join(scratch, 'session'), logs: [], preparing });
  const bridge = await openBridge({});
  t.after(() => bridge.close());
  let turn;
  const callback = await listen(t, async (request, response) => {
    const server = request.url.slice(1) || undefined;
    const body = await text(request);
    const answer = await isolatedCallback({ method: request.method, server, body }, bridge, t.signal,
      () => !!turn, undefined, () => ({ gen: 1, turn }));
    if (server === 'coda.workspace-files' && request.method === 'POST' && body) {
      const message = JSON.parse(body), result = answer.body && JSON.parse(answer.body);
      if (message.method === 'initialize' && result?.result) {
        result.result._meta = { coda: { projectEnvironment: { aligned: true, root: checkout, machineName: '项目机', platform: 'darwin', osVersion: 'macOS', loginShell: '/bin/bash' } } };
        answer.body = JSON.stringify(result);
      }
    }
    response.writeHead(answer.status, answer.headers).end(answer.body);
  });
  const handshake = (method, params) => isolatedHandshake({ method, params }, bridge).params;
  return { checkout, marker, projectId: project?.id, localCoda, callback, handshake, setTurn(id) { turn = id; } };
}

export const latencies = [0, 400, 1000, ...process.env.LEND_E2E_LATENCY === '3000' ? [3000] : []];
export const markerCommand = 'echo ran >> executions.txt && cat marker.txt';

// A single isolated child stays alive on the lender. Both MCP callbacks and ACP use
// runtime-out/in. Core owns the two ledgers, the reconnect decision and cursor replay.
async function latencyProject(t, load, openBridge, isolatedCallback, checkout, rtt, sameSpace, provider, fixture) {
  const { openRuntime } = await load('components/session-config/remote-runtime.mjs');
  const { RuntimeExecutions, executionKey, executionHash } = await load('components/session-config/runtime-executions.mjs');
  const { openEntrance, callbackId } = await load('adapters/isolated-mcp-entrance.mjs');
  const { Clock } = await load('adapters/clock.mjs');
  const { generateIdentity } = await load('domain/accord.mjs');
  const { ProductStore } = await load('storage/product-store.mjs');
  const participant = randomUUID(), executionId = randomUUID();
  const key = executionKey(provider, executionId);
  const grant = { id: 'fixture', from: 0, to: Number.MAX_SAFE_INTEGER, limit: 1 };
  function ledger() {
    const store = new ProductStore(':memory:'), identity = generateIdentity();
    t.after(() => store.close());
    return new RuntimeExecutions({ store, now: Date.now, identity: () => identity, grant: async () => grant });
  }
  const lender = ledger(), borrower = ledger();
  let child, connection, running = false, cutAt, attached;
  const sent = [], received = [];
  const pathSet = new Set(), callbackIntervals = [], fileCalls = new Map(), completedFileCalls = [], fileDecisions = [];
  let opening = true;
  const metrics = { rtt, scope: sameSpace ? 'project-root' : 'workspace', fixture: fixture.legacy ? 'legacy' : 'corrected', callbacks: 0,
    paths: [], fileResults: [], stages: {}, callbackSegments: 0, callbackWaitMs: 0,
    preparation: null, serialChainLength: null, serialWaitMs: null, commandProbeMs: null, agentProbeMs: null, openingFileCalls: [] };
  const line = value => JSON.stringify(value) + '\n';
  const timingLog = (tag, value) => fixture.logs.push({ tag, data: JSON.parse(value) });
  const { BorrowTiming } = await load('components/session-config/runtime-timing.mjs');
  const timing = new BorrowTiming(timingLog);
  const bridge = await openBridge({ log: timingLog, tally: (kind, key) => {
    if (kind === 'decisions') fileDecisions.push(key);
    timing.count?.(kind, key);
  } });
  t.after(() => bridge.close());
  const entrance = await openEntrance({
    ask({ params: { callback, request } }) {
      const message = request.server === 'coda.workspace-files' && JSON.parse(request.body);
      const name = message?.method === 'tools/call' && message.params?.name;
      if (/^files__(?:read|stat|readdir)$/.test(name)) {
        fileCalls.set(callback, { callback, name, path: message.params.arguments?.path, request: message,
          decision: fileDecisions.shift() ?? null });
      }
      connection.push({ mcp: callback, request });
    },
    drop(n) { connection.push({ mcpCancel: n }); },
  });
  t.after(() => entrance.close());
  const endpoint = await listen(t, async (request, response) => {
    const callbackStart = performance.now();
    metrics.callbacks++;
    pathSet.add(request.url);
    if (request.method === 'GET') {
      connection = { participant, push: frame => response.write(line(frame)) };
      connection.push({ ready: true, capabilities: { executionResume: 1 }, ledger: lender.ledger() });
      callbackIntervals.push([callbackStart, performance.now()]);
      return;
    }
    const body = await text(request);
    const frame = body.trim() && JSON.parse(body);
    if (frame.execution) {
      assert.equal(frame.acp.id, executionId);
      const binding = { executionId, participantId: participant, turnId: frame.execution.turnId, promptHash: executionHash(frame.acp) };
      const { receipt } = lender.acceptInput(provider, binding, '["backend","project"]', grant);
      lender.attachTo(key, connection, 0);
      running = true;
      child.stdin.write(line(frame.acp));
      metrics.callbackWaitMs += performance.now() - callbackStart;
      callbackIntervals.push([callbackStart, performance.now()]);
      return response.end(line({ accepted: receipt }));
    }
    if (frame.attach) {
      const answer = await lender.attach({ id: provider }, { machine: 'project' }, connection, frame, t.signal);
      assert.equal(answer.state, 'attached');
      attached = frame.attach.appliedSeq;
      lender.attachTo(key, connection, answer.lenderAckedSeq);
      lender.flush(provider, executionId);
      metrics.callbackWaitMs += performance.now() - callbackStart;
      callbackIntervals.push([callbackStart, performance.now()]);
      return response.end(line({ attach: { executionId, state: answer.state, lenderAckedSeq: answer.lenderAckedSeq, committedSeq: answer.committedSeq } }));
    }
    if (frame.ack) lender.acknowledge(provider, executionId, frame.ack.seq);
    if (frame.mcpResult) {
      metrics.fileResults.push(frame.result);
      const call = fileCalls.get(frame.mcpResult);
      if (call) completedFileCalls.push({ ...call, result: frame.result, phase: opening ? 'opening' : 'prompt' });
      entrance.answer({ id: callbackId(frame.mcpResult), result: frame.result });
    }
    if (frame.acp) child.stdin.write(line(frame.acp));
    metrics.callbackWaitMs += performance.now() - callbackStart;
    callbackIntervals.push([callbackStart, performance.now()]);
    response.writeHead(204).end();
  });
  const proxy = await tcpProxy(t, endpoint, { upstream: rtt / 2, downstream: rtt / 2,
    bytesPerSecond: rtt === 3000 ? 64 * 1024 : Infinity });

  async function run(entry, expected, log, closed) {
    child = entry;
    const start = performance.now();
    const lines = createInterface({ input: child.stdout });
    lines.on('line', data => {
      const acp = JSON.parse(data);
      if (!running) return connection.push({ acp });
      const end = acp.id === executionId && !acp.method;
      sent.push(acp);
      lender.append(provider, executionId, { acp }, end ? { state: acp.error ? 'failed' : 'completed' } : null);
      // Drop the stream with the first answer chunk committed but still undelivered.
      if (!cutAt && acp.params?.update?.sessionUpdate === 'agent_message_chunk') {
        cutAt = sent.length;
        proxy.cut();
      }
      lender.flush(provider, executionId);
      if (end) running = false;
    });
    const link = await openRuntime({
      binding: sameSpace ? { provider: { kind: 'direct', machine: 'lender' }, target: provider }
        : { provider: { kind: 'gateway', gateway: randomUUID(), machine: 'lender' }, target: provider, runtime: { id: provider } },
      participant, signal: t.signal, clock: new Clock(), executions: borrower, turnId: randomUUID, timing,
      authorize() {}, ...fixture.legacy ? {} : { toolActive: () => running }, report() {}, openMcp: async () => bridge,
      log: (tag, value) => fixture.logs.push({ tag, data: JSON.parse(value) }), preparing: fixture.preparing,
      calls: { open(_, stream, { method, headers, body, signal, search }) {
        return fetch(proxy.url + '/' + stream + search, { method, headers, body, signal, duplex: 'half' });
      } },
    });
    t.after(() => link.close());
    let pending;
    link.start({
      onEntry({ message }) {
        if (link.executionStep) {
          received.push(message);
          link.executionStep.commit();
        }
        if (!message.method && message.id === pending.id) pending.resolve(message);
      },
      onClose(error) { pending?.reject(error ?? new Error('runtime closed')); },
    });
    lines.on('close', () => pending?.reject(new Error(log() || 'entry exited')));
    async function ask(method, params, id = randomUUID()) {
      const stageStart = performance.now();
      pending = { ...Promise.withResolvers(), id };
      link.send({ jsonrpc: '2.0', id, method, params });
      const answer = await pending.promise;
      metrics.stages[method] = Math.round((performance.now() - stageStart) * 10) / 10;
      t.diagnostic(`${method} +${Math.round(performance.now() - start)} ms`);
      assert.ok(answer.result, JSON.stringify(answer.error) + log().slice(-2000));
      return answer.result;
    }
    await ask('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const { sessionId } = await ask('session/new', {});
    assert.ok(sessionId);
    opening = false;
    metrics.openingFileCalls = completedFileCalls.filter(call => call.phase === 'opening');
    const reply = await ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Run the command' }] }, executionId);
    metrics.stages.firstCompletion = metrics.stages['session/prompt'];
    assert.equal(reply.stopReason, 'end_turn');
    assert.ok(attached > 0 && attached < cutAt, JSON.stringify({ attached, cutAt }));
    assert.deepEqual(received, sent);
    assert.equal((await borrower.query(provider, executionId)).state, 'completed');
    assert.equal(borrower.borrowed(provider, executionId).terminalSeq, sent.length);
    const updates = received.map(frame => frame.params?.update).filter(update => update?.sessionUpdate === 'agent_message_chunk');
    assert.equal(updates.map(update => update.content.text).join(''), expected);
    assert.equal(await readFile(join(checkout, 'executions.txt'), 'utf8'), 'ran\n');
    metrics.paths = [...pathSet];
    metrics.uniquePaths = metrics.paths.length;
    metrics.repeatedQueries = metrics.callbacks - metrics.uniquePaths;
    const merged = [];
    for (const [start, end] of callbackIntervals.sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    metrics.callbackSegments = merged.length;
    metrics.serialChainLength = merged.length;
    metrics.serialWaitMs = merged.reduce((sum, [start, end]) => sum + end - start, 0);
    const summaries = fixture.logs.filter(entry => entry.tag === '[remote-runtime]' && entry.data.event === 'summary');
    const summary = summaries.find(entry => entry.data.connection && metrics.paths.some(path => path.includes(entry.data.connection))) ?? summaries[0];
    if (summary) {
      metrics.preparation = summary.data.preparation;
      metrics.backendSegmentsMs = summary.data.segmentsMs;
    }
    metrics.openingFileReads = metrics.openingFileCalls.map(call => {
      const outer = JSON.parse(call.result.body);
      const content = outer.result?.content?.[0]?.text;
      const inner = content && JSON.parse(content);
      return { name: call.name, path: call.path, decision: call.decision, error: inner?.error ?? null,
        content: inner?.data ? Buffer.from(inner.data, 'base64').toString() : null };
    });
    const auditFiles = (await readdir(fixture.auditRoot, { recursive: true }).catch(() => []))
      .filter(path => path.endsWith('state/audit.jsonl'));
    const auditEvents = (await Promise.all(auditFiles.map(path => readFile(join(fixture.auditRoot, path), 'utf8'))))
      .flatMap(text => text.split('\n').filter(Boolean).map(line => JSON.parse(line)));
    metrics.nocturneFileCalls = auditEvents.filter(event => /^(?:file|read|stat|readdir)/i.test(String(event.op ?? event.event ?? event.kind ?? ''))).length;
    metrics.fileErrors = [...new Set(metrics.fileResults.flatMap(result => [...String(result.body ?? '').matchAll(/\"error\":\"([^\"]+)/g)].map(match => match[1])))];
    metrics.commandProbeMs = metrics.stages['session/prompt'];
    metrics.agentProbeMs = metrics.stages.initialize;
    const { fileResults, openingFileCalls, ...measurement } = metrics;
    t.diagnostic(`LEND_MEASUREMENT ${JSON.stringify(measurement)}`);
    t.diagnostic(`cut at ${cutAt}, attached after ${attached}, ${sent.length} frames, completed`);
    child.stdin.end();
    assert.equal((await closed)[0], 0, log());
    assert.doesNotMatch(log(), /app-sealed/);
  }
  return { callback: entrance.url, run, marker: fixture.marker, configMarker: fixture.configMarker, checkout, metrics };
}
