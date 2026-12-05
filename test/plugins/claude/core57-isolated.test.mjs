import assert from 'node:assert/strict';
import childProcess, { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { readFrames, writeFrames } from '@coda-console/protocol/frames';
import { activate, deactivate } from '../../../plugins/claude/friend-runtime.mjs';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { resolveFrom } from '../plugin.mjs';

const core58 = process.env.CODA_CORE_58;
const fixedCore = core58 ? '6af79d8d80f2f39e7dd29858a85a2b861ce3917f' : 'f00cc14497d3ac39f40071d3b72e37a91d968735';
const corePath = core58 ?? process.env.CODA_CORE_57;
const realIdle = process.env.CODA_CLAUDE_REAL_IDLE === '1';
const exec = promisify(execFile);
const rpc = { jsonrpc: '2.0' };
const kind = 'coda/agent-runtime@1';

function reply(res, model, write) {
  const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(event('message_start', { message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant',
    model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 17, output_tokens: 1 } } })
    + event('content_block_start', { index: 0, content_block: write
      ? { type: 'tool_use', id: 'toolu_' + randomUUID(), name: 'mcp__controller__workspace__write_file', input: {} }
      : { type: 'text', text: '' } })
    + event('content_block_delta', { index: 0, delta: write
      ? { type: 'input_json_delta', partial_json: JSON.stringify({ path: write + '.txt', text: write }) }
      : { type: 'text_delta', text: 'fixture reply' } })
    + event('content_block_stop', { index: 0 })
    + event('message_delta', { delta: { stop_reason: write ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } })
    + event('message_stop', {}));
}

test(`Core ${core58 ? 58 : 57} keeps the ledger and connection while SDK 0.3.333 retires and resumes real CLI PIDs`,
  { skip: !corePath && 'set CODA_CORE_57 or CODA_CORE_58 to its pinned checkout', timeout: realIdle ? 180_000 : 45_000 }, async t => {
    assert.equal((await exec('git', ['-C', corePath, 'rev-parse', 'HEAD'])).stdout.trim(), fixedCore);
    const load = path => import(pathToFileURL(join(corePath, 'backend/src', path)));
    const [{ HOST_PROTOCOLS }, { RuntimeExecutions, readExecutionFrame, executionHash, borrowerExecutionProof },
      { ProductStore }, { generateIdentity, signCert }, { openRemoteMcp },
      { idleLimit, STREAM_IDLE }, { Clock }] = await Promise.all([
      load('application/host-protocols.mjs'), load('components/session-config/runtime-executions.mjs'),
      load('storage/product-store.mjs'), load('domain/accord.mjs'), load('components/session-config/remote-mcp.mjs'),
      load('adapters/http-stream.mjs'), load('adapters/clock.mjs'),
    ]);
    const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')));
    const directory = await mkdtemp(join(tmpdir(), 'claude-core57-isolated-'));
    const store = new ProductStore(join(directory, 'product.sqlite'));
    const borrowerStore = new ProductStore(join(directory, 'borrower.sqlite'));
    const manifest = JSON.parse(await readFile(new URL('../../../plugins/claude/package.json', import.meta.url)));
    const bridge = 'friends/agent-bridge@1';
    const host = createMockCoda({ plugin: { id: 'claude', state: directory,
      protocols: [{ ...HOST_PROTOCOLS.find(protocol => protocol.kind === kind), name: kind }, ...manifest.contributes.protocols] },
      records: [
        { kind: bridge, id: randomUUID(), owner: TEST_OWNER, plugin: 'friends', spec: {} },
        { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'claude', agent: 'claude-sdk' } },
      ] });
    const root = generateIdentity(), borrowerIdentity = generateIdentity(), identity = generateIdentity();
    const cert = signCert({ key: borrowerIdentity.author, from: 0, until: Number.MAX_SAFE_INTEGER }, root.privateKey);
    const friends = { identity: borrowerIdentity, certInfo: () => ({ root: root.author, cert }) };
    const peer = { rootAuthor: root.author, machine: borrowerIdentity.author };
    const caller = { machine: 'test-relay', role: 'backend', delegatedFriend: peer };
    const grantId = randomUUID();
    let limit = 3, revoked = false;
    const revokedParticipants = new Set();
    host.coda.query = async (record, operation, { authorizationId, participant }) => {
      assert.equal(record.kind, bridge);
      assert.equal(operation, 'execution-grant');
      assert.ok(authorizationId === null || authorizationId === grantId);
      if (!revoked && !revokedParticipants.has(participant)) return { id: grantId, from: 0, to: Number.MAX_SAFE_INTEGER, limit, subject: { kind: 'machine', key: peer.machine }, isolation: peer };
    };
    const requests = [], validationRequests = [];
    let blocked, blockNext = false;
    const parallelRequests = new Map();
    const api = createServer(async (req, res) => {
      if (!req.url.startsWith('/v1/messages') || req.method !== 'POST') return res.writeHead(200).end();
      const body = await new Response(Readable.toWeb(req)).json();
      if (body.stream !== true) {
        validationRequests.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: 'msg_' + randomUUID(), type: 'message', role: 'assistant',
          model: body.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      requests.push(body);
      const latest = body.messages.findLast(entry => entry.role === 'user')?.content;
      const text = typeof latest === 'string' ? latest : latest?.filter(block => block.type === 'text').map(block => block.text).join('\n');
      const named = text?.match(/\b(?:parallel-[a-z0-9-]+|write-[12])\b/)?.[0];
      if (blockNext && body.stream) {
        blockNext = false;
        blocked = res;
        return;
      }
      if (named?.startsWith('parallel-')) {
        parallelRequests.set(named, { res, model: body.model });
        return;
      }
      reply(res, body.model, named);
    });
    await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
    const env = { ...process.env };
    for (const name of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR)/.test(name)) delete process.env[name];
    Object.assign(process.env, { ANTHROPIC_API_KEY: 'local-fixture-key', ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + api.address().port,
      CLAUDE_CONFIG_DIR: join(directory, 'config') });
    const stop = new AbortController();
    let frames, pump, nativeId, removedDirectory, workspace;
    let peak = 0, holdStartup = false, startupPid;
    const allPids = new Set(), launchPids = [], nativeExits = [];
    const alive = pid => {
      try { process.kill(pid, 0); return true; } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        return false;
      }
    };
    const spawn = childProcess.spawn;
    const spawnMock = t.mock.method(childProcess, 'spawn', (command, args, options) => {
      const isolated = args.includes('--strict-mcp-config');
      if (isolated) peak = Math.max(peak, [...allPids].filter(alive).length + 1);
      const child = spawn(command, args, options);
      if (isolated) {
        allPids.add(child.pid);
        launchPids.push(child.pid);
        nativeExits.push(new Promise(resolve => child.once('close', resolve)));
        if (holdStartup) {
          process.kill(child.pid, 'SIGSTOP');
          startupPid = child.pid;
          holdStartup = false;
        }
      }
      return child;
    });
    syncBuiltinESMExports();
    const otherPumps = [];
    const processes = async () => {
      const { stdout } = await exec('ps', ['-axww', '-o', 'pid=,command=']);
      return stdout.split('\n').filter(line => line.includes('--input-format') && line.includes(nativeId))
        .map(line => ({ pid: Number(line.trim().split(/\s+/, 1)[0]), command: line }));
    };
    host.coda.spawn = async (command, args, { cwd }) => {
      assert.equal(args[1], '--forget-isolated');
      if (removedDirectory === undefined) {
        assert.deepEqual(await processes(), [], 'forget must wait for the actual Claude PID');
        assert.ok(await sdk.getSessionInfo(nativeId, { dir: cwd }));
        removedDirectory = cwd;
      }
      const child = execFile(command, args, { cwd });
      return { stdout: child.stdout, stderr: child.stderr, exited: new Promise(resolve => child.once('close', code => resolve({ code }))) };
    };
    t.after(async () => {
      if (startupPid && alive(startupPid)) process.kill(startupPid, 'SIGCONT');
      stop.abort();
      deactivate();
      workspace?.close();
      await pump?.catch(() => {});
      await Promise.allSettled(otherPumps);
      await Promise.all(nativeExits);
      spawnMock.mock.restore();
      syncBuiltinESMExports();
      api.closeAllConnections();
      api.close();
      await store.close();
      await borrowerStore.close();
      await rm(directory, { recursive: true, force: true });
      for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
      Object.assign(process.env, env);
    });

    if (!realIdle) t.mock.timers.enable({ apis: ['setInterval'] });
    let virtualNow = 0, heartbeats = 0;
    const virtualClock = new Clock(() => virtualNow), wallClock = new Clock();
    const timedOut = error => stop.abort(error);
    const virtualLimit = idleLimit(virtualClock, timedOut), wallLimit = idleLimit(wallClock, timedOut);
    t.after(() => { virtualClock.close(); wallClock.close(); });
    const heartbeat = () => {
      heartbeats++;
      virtualNow += 15_000;
      virtualClock.fire();
      virtualLimit.renew();
    };
    assert.equal(STREAM_IDLE, 120_000);
    const silentClock = new Clock(() => virtualNow);
    let silent;
    idleLimit(silentClock, error => { silent = error; });
    t.after(() => silentClock.close());
    await activate(host.coda);
    let runtime;
    for (let i = 0; i < 80; i++) {
      [runtime] = await host.coda.list(kind);
      if (runtime.spec.models.length) break;
      await delay(100, undefined, { signal: t.signal });
    }
    const { id, spec: catalog } = runtime;
    assert.ok(catalog.models.length > 1, 'isolated runtime publishes the lender model catalog before the first borrowed session');
    assert.ok(catalog.models.some(model => model.id === catalog.defaultModel));
    assert.ok(launchPids.length > 0 && launchPids.every(pid => !alive(pid)), 'catalog probe exits before publication');
    assert.equal(requests.length + validationRequests.length, 0, 'model discovery sends no model prompt');
    const record = { kind, id }, participant = randomUUID(), connection = randomUUID();
    const checkout = join(directory, 'checkout');
    await mkdir(checkout);
    const mode = ['manual'];
    let approvals = 0, mainConnections = 0;
    const connectionGeneration = 1;
    const openWorkspace = participant => openRemoteMcp({ binding: { mode: 'remote-mcp' }, participant, connectionGeneration, checkout,
      current: () => ({ active: !revoked, participant, connectionGeneration, checkout, epoch: 1,
        selected: 'manual', parent: mode, policy: mode, grant: mode, supported: mode, allows: () => true }),
      approve: async operation => {
        assert.equal(operation.name, 'workspace__write_file');
        assert.ok(operation.remember);
        approvals++;
        return 'session';
      },
    });
    workspace = await openWorkspace(participant);
    const lend = new RuntimeExecutions({ store, now: Date.now, identity: () => identity,
      grant: (record, caller, principal, participant, authorizationId) =>
        host.contribute(kind, 'execution-grant', { record, caller, principal: JSON.parse(principal), participant, authorizationId }) });
    const borrow = new RuntimeExecutions({ store: borrowerStore, now: Date.now, identity: () => borrowerIdentity });
    const route = { providerId: id, providerAuthor: identity.author, principal: JSON.stringify(['friend', root.author, borrowerIdentity.author]) };
    const bindingOf = ({ acp, execution }, participantId = participant) => ({
      executionId: acp.id, participantId, turnId: execution.turnId, promptHash: executionHash(acp),
    });
    let lookupsForwarded = 0;
    const blanks = new Map();
    const invoke = (name, input, frame) => lend.stream(record, name,
      { input, caller, signal: stop.signal, ...(frame && { body: writeFrames([frame]) }) }, async exchange => {
        if (name === 'runtime-out' && input.participant === participant) mainConnections++;
        if (name === 'runtime-result') lookupsForwarded++;
        const url = 'http://runtime/?' + new URLSearchParams(input);
        const response = await host.stream(record, name, new Request(url, { signal: stop.signal,
          ...(exchange.body && { method: 'POST', body: exchange.body, duplex: 'half' }) }), { caller });
        if (name !== 'runtime-out') return response;
        const body = response.body.pipeThrough(new TransformStream({ transform(bytes, controller) {
          if (input.connection === connection) wallLimit.renew();
          if (bytes.length === 1 && bytes[0] === 10) {
            blanks.set(input.connection, (blanks.get(input.connection) ?? 0) + 1);
            if (input.connection === connection) heartbeat();
          }
          controller.enqueue(bytes);
        } }));
        return new Response(body, { headers: response.headers, status: response.status });
      });
    frames = readFrames((await invoke('runtime-out', { participant, connection })).body);
    assert.deepEqual((await frames.next()).value, { ready: true });
    const pending = new Map(), updates = [], mcp = [];
    let staleCallback, compactPid;
    async function respond(frame, bridge, post) {
      const message = JSON.parse(frame.request.body);
      const result = message.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} },
        serverInfo: { name: 'test', version: '1' } } : { tools: [] };
      const response = message.id === undefined ? null : frame.request.server ? { ...rpc, id: message.id, result }
        : await bridge.call('workspace', message, stop.signal);
      assert.equal((await post({ mcpResult: frame.mcp, result: { status: response === null ? 202 : 200,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(response) } })).status, 204);
    }
    const post = frame => invoke('runtime-in', { connection }, frame);
    pump = (async () => {
      for await (const frame of frames) {
        if (frame.mcp) {
          mcp.push(frame);
          if (staleCallback) {
            assert.ok(frame.mcp > staleCallback);
            const [proc] = await processes();
            assert.ok(proc);
            compactPid = proc.pid;
            assert.equal((await post({ mcpResult: staleCallback, result: { status: 500, body: 'stale response' } })).status, 204);
            staleCallback = null;
          }
          await respond(frame, workspace, post);
        } else if (frame.mcpCancel) continue;
        else if (frame.acp?.method) updates.push(frame.acp);
        else {
          const wait = pending.get(frame.acp?.id);
          assert.ok(wait, JSON.stringify(frame));
          pending.delete(frame.acp.id);
          wait.resolve(frame);
        }
      }
    })();
    const call = async (method, params, execution) => {
      const acp = { ...rpc, id: randomUUID(), method, params };
      const wait = Promise.withResolvers();
      pending.set(acp.id, wait);
      const sent = { acp };
      let binding;
      if (execution) {
        sent.execution = { turnId: randomUUID() };
        binding = bindingOf(sent);
        sent.execution.proof = borrowerExecutionProof(friends, 'prompt', id, binding, Date.now());
        borrow.pending(route, binding);
      }
      const wrote = await post(sent);
      if (wrote.status === 200) {
        pending.delete(acp.id);
        const receipt = await readExecutionFrame(wrote.body);
        assert.equal(borrow.accept(route, binding, receipt).state, 'not_started');
        return { denied: receipt.fact };
      }
      assert.equal(wrote.status, 204);
      const response = await Promise.race([wait.promise, pump.then(() => assert.fail('runtime-out closed'))]);
      if (binding) borrow.accept(route, binding, response.execution, response.acp);
      return { sent, response };
    };
    const until = async check => {
      while (!await check()) await delay(15, undefined, { signal: t.signal });
    };
    const waitForExit = pid => until(() => !alive(pid));

    const handshake = (await call('initialize', { protocolVersion: 1 })).response.acp.result;
    assert.equal(handshake.agentInfo.version, '0.3.333');
    assert.equal(handshake.agentCapabilities._meta.coda.compact, undefined);
    const opened = (await call('session/new', { cwd: '/project', mcpServers: [],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'system sentinel-17b' }] },
      _meta: { coda: { friendMcpNames: ['fixture', 'fixture', '../invalid', 'controller'] } } })).response.acp;
    assert.ok(opened.result, JSON.stringify(opened.error));
    nativeId = opened.result.sessionId;
    assert.deepEqual(opened.result._meta.coda.friendMcpNames, ['fixture']);
    const [first] = await processes();
    assert.ok(first);
    t.diagnostic('first Claude CLI PID ' + first.pid);
    assert.match(first.command, /--strict-mcp-config/);
    assert.match(first.command, /--disable-slash-commands/);
    assert.match(first.command, new RegExp('--session-id=' + nativeId));
    const configPath = first.command.match(/--mcp-config[= ]([^ ]+)/)[1];
    const config = await readFile(configPath, 'utf8');
    assert.deepEqual(Object.keys(JSON.parse(config).mcpServers), ['controller', 'fixture']);

    const turn = text => call('session/prompt', { sessionId: nativeId, prompt: [{ type: 'text', text }] }, true);
    const { sent, response } = await turn('write-1');
    const firstRequest = requests[0];
    const wireModel = id => id.replace(/\[[^\]]+\]$/, '');
    assert.equal(firstRequest.model, wireModel(catalog.defaultModel));
    assert.match(JSON.stringify(firstRequest.system), /system sentinel-17b/);
    assert.equal(await readFile(join(checkout, 'write-1.txt'), 'utf8'), 'write-1');
    assert.equal(approvals, 1);
    assert.equal(response.acp.result.stopReason, 'end_turn');
    assert.equal(response.execution.fact.state, 'completed');
    await waitForExit(first.pid);
    assert.equal((await call('_coda/session/state', { sessionId: nativeId })).response.acp.result.execution, 'idle');

    const since = performance.now();
    if (realIdle) await delay(STREAM_IDLE + 1_000, undefined, { signal: t.signal });
    else for (let n = 1; n <= 9; n++) {
      t.mock.timers.tick(15_000);
      await until(() => heartbeats >= n);
    }
    silentClock.fire();
    assert.equal(silent?.code, 'timeout', 'Core must expire a stream with zero bytes');
    assert.ok(heartbeats >= 8);
    assert.ok(virtualNow >= STREAM_IDLE);
    stop.signal.throwIfAborted();
    assert.deepEqual(await processes(), []);
    const { stdout: processList } = await exec('ps', ['-axww', '-o', 'ppid=,command=']);
    assert.ok(!processList.split('\n').some(line => line.trim().startsWith(process.pid + ' ') && line.includes('/agent/entry.mjs')));
    t.diagnostic(`blank heartbeats ${heartbeats}, Core clock ${virtualNow} ms, wall idle ${Math.floor(performance.now() - since)} ms`);

    const firstBinding = bindingOf(sent);
    const result = await invoke('runtime-result', { participant, executionId: sent.acp.id }, {
      turnId: firstBinding.turnId, promptHash: firstBinding.promptHash,
      proof: borrowerExecutionProof(friends, 'lookup', id, firstBinding, Date.now()),
    });
    assert.equal(borrow.accept(route, firstBinding, await readExecutionFrame(result.body)).state, 'completed');
    const replay = await readExecutionFrame((await post(sent)).body);
    assert.equal(replay.fact.state, 'completed');
    assert.equal(lookupsForwarded, 0);

    const compact = (await call('_coda/session/compact', { sessionId: nativeId })).response.acp.result;
    assert.equal(compact.compacted, false);
    assert.match(compact.reason, /无法使用 \/compact/);
    assert.equal((await call('session/set_mode', { sessionId: nativeId, modeId: 'default' })).response.acp.error.code, -32602);
    assert.ok((await call('session/set_mode', { sessionId: nativeId, modeId: 'dontAsk' })).response.acp.result);
    assert.deepEqual(await processes(), []);
    assert.equal((await post({ acp: { ...rpc, method: 'session/cancel', params: { sessionId: nativeId } } })).status, 204);
    assert.deepEqual(await processes(), []);

    const nextModel = catalog.models.find(model => wireModel(model.id) !== firstRequest.model);
    assert.ok(nextModel);
    const switched = (await call('session/set_config_option', { sessionId: nativeId, configId: 'model', value: nextModel.id })).response.acp.result;
    assert.equal(switched.configOptions.find(option => option.id === 'model').currentValue, nextModel.id);
    const effort = switched.configOptions.find(option => option.id === 'effort');
    const nextEffort = effort.options.find(option => !['default', firstRequest.output_config?.effort].includes(option.value)).value;
    assert.ok((await call('session/set_config_option', { sessionId: nativeId, configId: 'effort', value: nextEffort })).response.acp.result);
    assert.deepEqual(await processes(), []);
    const beforeResume = requests.length;
    assert.equal((await turn('write-2')).response.acp.result.stopReason, 'end_turn');
    const resumedRequest = requests[beforeResume];
    assert.match(JSON.stringify(resumedRequest.system), /system sentinel-17b/);
    assert.deepEqual(resumedRequest.tools, firstRequest.tools);
    assert.match(JSON.stringify(resumedRequest.messages), /write-1/);
    assert.equal(resumedRequest.model, wireModel(nextModel.id));
    assert.equal(resumedRequest.output_config.effort, nextEffort);
    assert.equal(await readFile(join(checkout, 'write-2.txt'), 'utf8'), 'write-2');
    assert.equal(approvals, 1);
    assert.equal(mainConnections, 1, 'both writes used the original Core connection and MCP generation');
    await waitForExit(launchPids.at(-1));

    const beforeCompact = requests.length;
    staleCallback = mcp[0].mcp;
    const direct = await turn('/compact');
    assert.equal(direct.response.acp.result.stopReason, 'end_turn');
    assert.ok(updates.some(({ params }) => params.update?.content?.text?.includes("/compact isn't available in this environment.")));
    assert.equal(requests.length, beforeCompact, 'disabled /compact did not call the model');
    assert.equal(staleCallback, null);
    await waitForExit(compactPid);
    assert.equal((await turn('over grant')).denied.state, 'not_started');
    assert.deepEqual(await processes(), []);

    limit += 3;
    holdStartup = true;
    const duringStartup = turn('cancel during startup');
    await until(() => startupPid);
    assert.ok(alive(startupPid));
    assert.equal((await post({ acp: { ...rpc, method: 'session/cancel', params: { sessionId: nativeId } } })).status, 204);
    assert.equal((await duringStartup).response.acp.result.stopReason, 'cancelled');
    if (alive(startupPid)) process.kill(startupPid, 'SIGCONT');
    await waitForExit(startupPid);
    startupPid = undefined;
    assert.ok(!requests.some(request => JSON.stringify(request.messages).includes('cancel during startup')));
    blockNext = true;
    const duringRun = turn('cancel while running');
    await until(() => blocked);
    const runningPid = launchPids.at(-1);
    assert.equal((await post({ acp: { ...rpc, method: 'session/cancel', params: { sessionId: nativeId } } })).status, 204);
    assert.equal((await duringRun).response.acp.result.stopReason, 'cancelled');
    await waitForExit(runningPid);
    blocked = null;

    blockNext = true;
    const active = turn('forget while running');
    await until(() => blocked);
    const [resumed] = await processes();
    assert.ok(resumed);
    t.diagnostic('resumed Claude CLI PID ' + resumed.pid);
    assert.match(resumed.command, new RegExp('--resume[= ]' + nativeId));
    assert.ok(resumed.command.includes(configPath));
    assert.equal(await readFile(configPath, 'utf8'), config);
    assert.ok(JSON.stringify(requests.at(-1).messages).includes('write-1'));
    assert.ok(mcp.some(frame => frame.request.server === 'fixture'));
    assert.equal(updates.filter(({ params }) => params.update?.sessionUpdate === 'session_info_update').length, 0);
    const interrupted = assert.rejects(active, /runtime-out closed/);
    revoked = true;
    const [friendRuntime] = await host.coda.list('claude/friend-runtime@1');
    const forget = () => host.call({ kind: 'claude/friend-runtime@1', id: friendRuntime.id }, 'forget-isolated',
      { runtime: id, participant, peer }, { caller: { machine: TEST_OWNER, plugin: 'friends' } });
    assert.deepEqual(await forget(), {});
    assert.deepEqual(await forget(), {});
    await interrupted;
    assert.throws(() => process.kill(resumed.pid, 0), { code: 'ESRCH' });
    await assert.rejects(stat(configPath), { code: 'ENOENT' });
    await assert.rejects(stat(removedDirectory), { code: 'ENOENT' });
    assert.equal(await sdk.getSessionInfo(nativeId, { dir: removedDirectory }), undefined);
    await pump;
    wallLimit.end();
    assert.equal(peak, 1);
    revoked = false;

    await host.setSettings({ 'claude.maxConcurrent': 1 });
    limit = 100;
    async function openParallel() {
      const participant = randomUUID(), connection = randomUUID();
      const bridge = await openWorkspace(participant);
      t.after(() => bridge.close());
      const frames = readFrames((await invoke('runtime-out', { participant, connection })).body);
      assert.deepEqual((await frames.next()).value, { ready: true });
      const pending = new Map();
      const post = frame => invoke('runtime-in', { connection }, frame);
      const done = (async () => {
        for await (const frame of frames) {
          if (frame.mcp) await respond(frame, bridge, post);
          else if (frame.acp?.id && !frame.acp.method) {
            pending.get(frame.acp.id).resolve(frame);
            pending.delete(frame.acp.id);
          }
        }
      })();
      done.catch(() => {});
      otherPumps.push(done);
      async function send(method, params, prompt = false) {
        const acp = { ...rpc, method, id: randomUUID(), params };
        const sent = { acp };
        if (prompt) {
          sent.execution = { turnId: randomUUID() };
          const binding = bindingOf(sent, participant);
          sent.execution.proof = borrowerExecutionProof(friends, 'prompt', id, binding, Date.now());
        }
        const wait = Promise.withResolvers();
        pending.set(acp.id, wait);
        assert.equal((await post(sent)).status, 204);
        const response = Promise.race([wait.promise, done.then(() => { throw new Error('runtime-out closed'); })]);
        response.catch(() => {});
        return { sent, response };
      }
      assert.ok((await (await send('initialize', { protocolVersion: 1 })).response).acp.result);
      const { acp } = await (await send('session/new', { cwd: '/project' })).response;
      assert.ok(acp.result, JSON.stringify(acp.error));
      const { sessionId } = acp.result;
      return { participant, connection, post, sessionId,
        state: async () => (await (await send('_coda/session/state', { sessionId })).response).acp.result.execution,
        turn: text => send('session/prompt',
        { sessionId, prompt: [{ type: 'text', text }] }, true) };
    }

    const links = await Promise.all(Array.from({ length: 4 }, openParallel));
    await until(() => ![...allPids].some(alive));
    const startCount = launchPids.length;
    const beforeQueue = links.map(link => blanks.get(link.connection) ?? 0);
    const turns = [await links[0].turn('parallel-0')];
    await until(() => parallelRequests.has('parallel-0'));
    for (const [n, link] of links.entries()) {
      if (n === 0) continue;
      turns.push(await link.turn('parallel-' + n));
      await until(async () => await link.state() === 'unknown');
      // A stale callback result remains harmless while the prompt is waiting.
      assert.equal((await link.post({ mcpResult: 1, result: { status: 500, body: 'old response' } })).status, 204);
    }
    const rejected = assert.rejects(turns[2].response, /runtime-out closed/);
    assert.equal(parallelRequests.size, 1);
    assert.equal(launchPids.length - startCount, 1);
    const [firstParallelPid] = launchPids.slice(startCount);
    assert.ok(alive(firstParallelPid));

    const [, cancelled, removed] = links;
    const cancelAt = performance.now();
    assert.equal((await cancelled.post({ acp: { ...rpc, method: 'session/cancel', params: { sessionId: cancelled.sessionId } } })).status, 204);
    const cancel = await turns[1].response;
    assert.equal(cancel.acp.result.stopReason, 'cancelled');
    assert.equal(cancel.execution.fact.state, 'cancelled');
    assert.equal((await readExecutionFrame((await cancelled.post(turns[1].sent)).body)).fact.state, 'cancelled');
    assert.ok(alive(firstParallelPid), 'queued cancel settled while the slot was still occupied');
    t.diagnostic(`queued cancellation ${Math.ceil(performance.now() - cancelAt)} ms while PID ${firstParallelPid} remained active`);

    if (!realIdle) t.mock.timers.tick(15_000);
    await until(() => links.every((link, n) => (blanks.get(link.connection) ?? 0) > beforeQueue[n]));
    assert.equal(launchPids.length - startCount, 1);
    revokedParticipants.add(removed.participant);
    assert.deepEqual(await host.call({ kind: 'claude/friend-runtime@1', id: friendRuntime.id }, 'forget-isolated',
      { runtime: id, participant: removed.participant, peer }, { caller: { machine: TEST_OWNER, plugin: 'friends' } }), {});
    await rejected;
    await assert.rejects(invoke('runtime-out', { participant: removed.participant, connection: randomUUID() }), { code: 'forbidden' });

    const finish = text => { const { res, model } = parallelRequests.get(text); reply(res, model); };
    finish('parallel-0');
    assert.equal((await turns[0].response).acp.result.stopReason, 'end_turn');
    await until(() => parallelRequests.has('parallel-3'));
    assert.equal(alive(firstParallelPid), false);
    const lastParallelPid = launchPids.at(-1);
    finish('parallel-3');
    assert.equal((await turns[3].response).acp.result.stopReason, 'end_turn');
    await waitForExit(lastParallelPid);
    assert.deepEqual([...parallelRequests.keys()], ['parallel-0', 'parallel-3']);
    assert.equal(launchPids.length - startCount, 2);
    assert.equal(peak, 1);
    assert.deepEqual([...allPids].filter(alive), []);
    t.diagnostic(`4 concurrent prompts, real Claude PIDs ${firstParallelPid}, ${lastParallelPid}, peak ${peak}, 0 live`);

    await host.setSettings({ 'claude.maxConcurrent': '1' });
    const invalid = await (await cancelled.turn('invalid setting')).response;
    assert.match(invalid.acp.error.message, /claude.maxConcurrent/);
    assert.equal(launchPids.length - startCount, 2);
    await host.setSettings({ 'claude.maxConcurrent': 1 });

    const crash = await cancelled.turn('parallel-crash');
    const crashClosed = assert.rejects(crash.response, /runtime-out closed/);
    await until(() => parallelRequests.has('parallel-crash'));
    const killed = launchPids.at(-1);
    const survivor = await links[3].turn('parallel-survivor');
    process.kill(killed, 'SIGKILL');
    await crashClosed;
    await until(() => parallelRequests.has('parallel-survivor'));
    assert.equal(alive(killed), false);
    finish('parallel-survivor');
    assert.equal((await survivor.response).acp.result.stopReason, 'end_turn');
    await until(() => ![...allPids].some(alive));
    assert.equal(peak, 1);
    t.diagnostic(`unexpected exit PID ${killed} released the slot, 0 live after recovery`);
  });
