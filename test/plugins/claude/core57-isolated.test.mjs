import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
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

const fixedCore = 'f00cc14497d3ac39f40071d3b72e37a91d968735';
const corePath = process.env.CODA_CORE_57;
const exec = promisify(execFile);
const rpc = { jsonrpc: '2.0' };
const kind = 'coda/agent-runtime@1';

function reply(res, model) {
  const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(event('message_start', { message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant',
    model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 17, output_tokens: 1 } } })
    + event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'fixture reply' } })
    + event('content_block_stop', { index: 0 })
    + event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } })
    + event('message_stop', {}));
}

test('Core 57 keeps the ledger and connection while SDK 0.3.333 retires and resumes real CLI PIDs',
  { skip: !corePath && 'set CODA_CORE_57 to the pinned Core checkout', timeout: 25_000 }, async t => {
    assert.equal((await exec('git', ['-C', corePath, 'rev-parse', 'HEAD'])).stdout.trim(), fixedCore);
    const load = path => import(pathToFileURL(join(corePath, 'backend/src', path)));
    const [{ HOST_PROTOCOLS }, { RuntimeExecutions, readExecutionFrame, executionHash, borrowerExecutionProof },
      { ProductStore }, { generateIdentity, signCert }, { openRemoteMcp }] = await Promise.all([
      load('application/host-protocols.mjs'), load('components/session-config/runtime-executions.mjs'),
      load('storage/product-store.mjs'), load('domain/accord.mjs'), load('components/session-config/remote-mcp.mjs'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'claude-core57-isolated-'));
    const store = new ProductStore(join(directory, 'product.sqlite'));
    const borrowerStore = new ProductStore(join(directory, 'borrower.sqlite'));
    const manifest = JSON.parse(await readFile(new URL('../../../plugins/claude/package.json', import.meta.url)));
    const bridge = 'friends/agent-bridge@1';
    const host = createMockCoda({ plugin: { id: 'claude', state: directory,
      protocols: [{ ...HOST_PROTOCOLS.find(protocol => protocol.kind === kind), name: kind }, ...manifest.contributes.protocols] },
      records: [{ kind: bridge, id: randomUUID(), owner: TEST_OWNER, plugin: 'friends', spec: {} }] });
    const root = generateIdentity(), borrowerIdentity = generateIdentity(), identity = generateIdentity();
    const cert = signCert({ key: borrowerIdentity.author, from: 0, until: Number.MAX_SAFE_INTEGER }, root.privateKey);
    const friends = { identity: borrowerIdentity, certInfo: () => ({ root: root.author, cert }) };
    const peer = { rootAuthor: root.author, machine: borrowerIdentity.author };
    const caller = { machine: 'test-relay', role: 'backend', delegatedFriend: peer };
    const grantId = randomUUID();
    let limit = 2, revoked = false;
    host.coda.query = async (record, operation, { authorizationId }) => {
      assert.equal(record.kind, bridge);
      assert.equal(operation, 'execution-grant');
      assert.ok(authorizationId === null || authorizationId === grantId);
      if (!revoked) return { id: grantId, from: 0, to: Number.MAX_SAFE_INTEGER, limit, subject: { kind: 'machine', key: peer.machine }, isolation: peer };
    };
    const requests = [];
    let blocked;
    const api = createServer(async (req, res) => {
      if (!req.url.startsWith('/v1/messages') || req.method !== 'POST') return res.writeHead(200).end();
      const body = await new Response(Readable.toWeb(req)).json();
      requests.push(body);
      if (JSON.stringify(body.messages.at(-1)).includes('forget while running')) {
        blocked = res;
        return;
      }
      reply(res, body.model);
    });
    await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
    const env = { ...process.env };
    for (const name of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR)/.test(name)) delete process.env[name];
    Object.assign(process.env, { ANTHROPIC_API_KEY: 'local-fixture-key', ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + api.address().port,
      CLAUDE_CONFIG_DIR: join(directory, 'config') });
    const stop = new AbortController();
    let frames, pump, nativeId, removedDirectory, workspace;
    const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')));
    const processes = async () => {
      const { stdout } = await exec('ps', ['-axww', '-o', 'pid=,command=']);
      return stdout.split('\n').filter(line => line.includes('--input-format') && line.includes(nativeId))
        .map(line => ({ pid: Number(line.trim().split(/\s+/, 1)[0]), command: line }));
    };
    host.coda.spawn = async (command, args, { cwd }) => {
      assert.equal(args[1], '--forget-isolated');
      assert.deepEqual(await processes(), [], 'forget must wait for the actual Claude PID');
      assert.ok(await sdk.getSessionInfo(nativeId, { dir: cwd }));
      removedDirectory = cwd;
      const child = execFile(command, args, { cwd });
      return { stdout: child.stdout, stderr: child.stderr, exited: new Promise(resolve => child.once('close', code => resolve({ code }))) };
    };
    t.after(async () => {
      stop.abort();
      deactivate();
      workspace?.close();
      await pump?.catch(() => {});
      api.closeAllConnections();
      api.close();
      await store.close();
      await borrowerStore.close();
      await rm(directory, { recursive: true, force: true });
      for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
      Object.assign(process.env, env);
    });

    await activate(host.coda);
    const [{ id }] = await host.coda.list(kind);
    const record = { kind, id }, participant = randomUUID(), connection = randomUUID();
    const checkout = join(directory, 'checkout');
    await mkdir(checkout);
    const mode = ['safe'];
    workspace = await openRemoteMcp({ binding: { mode: 'remote-mcp' }, participant, connectionGeneration: 1, checkout,
      current: () => ({ active: !revoked, participant, connectionGeneration: 1, checkout, epoch: 1,
        selected: 'safe', parent: mode, policy: mode, grant: mode, supported: mode, allows: () => true }) });
    const lend = new RuntimeExecutions({ store, now: Date.now, identity: () => identity,
      grant: (record, caller, principal, participant, authorizationId) =>
        host.contribute(kind, 'execution-grant', { record, caller, principal: JSON.parse(principal), participant, authorizationId }) });
    const borrow = new RuntimeExecutions({ store: borrowerStore, now: Date.now, identity: () => borrowerIdentity });
    const route = { providerId: id, providerAuthor: identity.author, principal: JSON.stringify(['friend', root.author, borrowerIdentity.author]) };
    const bindingOf = ({ acp, execution }) => ({ executionId: acp.id, participantId: participant, turnId: execution.turnId, promptHash: executionHash(acp) });
    let lookupsForwarded = 0;
    const invoke = (name, input, frame) => lend.stream(record, name,
      { input, caller, signal: stop.signal, ...(frame && { body: writeFrames([frame]) }) }, exchange => {
        if (name === 'runtime-result') lookupsForwarded++;
        const url = 'http://runtime/?' + new URLSearchParams(input);
        return host.stream(record, name, new Request(url, { signal: stop.signal,
          ...(exchange.body && { method: 'POST', body: exchange.body, duplex: 'half' }) }), { caller });
      });
    frames = readFrames((await invoke('runtime-out', { participant, connection })).body);
    assert.deepEqual((await frames.next()).value, { ready: true });
    const pending = new Map(), updates = [], mcp = [];
    let staleCallback, compactPid;
    const post = frame => invoke('runtime-in', { connection }, frame);
    pump = (async () => {
      for await (const frame of frames) {
        if (frame.mcp) {
          mcp.push(frame);
          const message = JSON.parse(frame.request.body);
          const result = message.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} },
            serverInfo: { name: 'test', version: '1' } } : { tools: [] };
          if (staleCallback) {
            assert.ok(frame.mcp > staleCallback);
            const [proc] = await processes();
            assert.ok(proc);
            compactPid = proc.pid;
            assert.equal((await post({ mcpResult: staleCallback, result: { status: 500, body: 'stale response' } })).status, 204);
            staleCallback = null;
          }
          const response = message.id === undefined ? null : frame.request.server ? { ...rpc, id: message.id, result }
            : await workspace.call('workspace', message, stop.signal);
          assert.equal((await post({ mcpResult: frame.mcp, result: { status: response === null ? 202 : 200,
            headers: { 'content-type': 'application/json' }, body: JSON.stringify(response) } })).status, 204);
        } else if (frame.acp?.method) updates.push(frame.acp);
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
    const waitForExit = pid => until(() => {
      try { process.kill(pid, 0); } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        return true;
      }
      return false;
    });

    const handshake = (await call('initialize', { protocolVersion: 1 })).response.acp.result;
    assert.equal(handshake.agentInfo.version, '0.3.333');
    assert.equal(handshake.agentCapabilities._meta.coda.compact, undefined);
    const opened = (await call('session/new', { cwd: '/project', mcpServers: [],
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
    const { sent, response } = await turn('remember sentinel-u7r');
    assert.equal(response.acp.result.stopReason, 'end_turn');
    assert.equal(response.execution.fact.state, 'completed');
    await waitForExit(first.pid);
    assert.equal((await call('_coda/session/state', { sessionId: nativeId })).response.acp.result.execution, 'idle');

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

    limit++;
    const active = turn('forget while running');
    await until(() => blocked);
    const [resumed] = await processes();
    assert.ok(resumed);
    t.diagnostic('resumed Claude CLI PID ' + resumed.pid);
    assert.match(resumed.command, new RegExp('--resume[= ]' + nativeId));
    assert.ok(resumed.command.includes(configPath));
    assert.equal(await readFile(configPath, 'utf8'), config);
    assert.ok(JSON.stringify(requests.at(-1).messages).includes('remember sentinel-u7r'));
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
  });
