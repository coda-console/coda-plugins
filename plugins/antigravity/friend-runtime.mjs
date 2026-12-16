import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readFrames } from '@coda-console/protocol/frames';
import { registerRuntime } from './isolated-runtime.mjs';
import { choices, LIMITS, modelOption, readCatalog } from './agent/catalog.mjs';
import { agyDigest, gateVerified, GUEST_CWD, launchCleanroom, layerRefusal, stopCleanroom, UNVERIFIED } from './agent/cleanroom.mjs';
import { endedError } from './agent/exit.mjs';
import { translateInstructions } from './agent/instructions.mjs';
import { cleanFiles, eagerTools, entryGone, killSealed, launchSealed, listedWhole, prepare, readLogin as readCredential, required, retryBudget, rpc,
  sealedCapabilities, sealedMessages, sendFrame, sendPrompt, supported, turnState } from './agent/sealed-runtime.mjs';
export { readLogin, signIn } from './agent/sealed-runtime.mjs';

const KIND = 'antigravity/friend-runtime@1', BRIDGE = 'friends/agent-bridge@1';
const MCP = fileURLToPath(new URL('./agent/friend-mcp.mjs', import.meta.url));
const RESOLVE_AGY = fileURLToPath(new URL('./scripts/resolve-agy.mjs', import.meta.url));
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const MAX_BYTES = 1024 * 1024;
const UNREADY = '出借端 Antigravity 的主控 MCP 工具未就绪';
const methods = new Set(['initialize', 'session/new', 'session/resume', 'session/prompt', 'session/set_config_option', 'session/cancel']);
// The project machine's workspace tools are the `workspace__` ones it lists; those (older ones list the first three) are what is exposed.
const mcpNames = names => [...new Set(Array.isArray(names) ? names : [])]
  .filter(name => typeof name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(name) && !['workspace', 'controller'].includes(name)).slice(0, 32);
let dispose;

export async function activate(coda, { launch = start, readyMs, recheckLogin = readCredential } = {}) {
  const runs = new Map();
  const executable = signal => boundAgy(coda, signal);
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const root = await realpath(coda.plugin.state);
  const { id } = await coda.put({ kind: KIND, key: 'local' }, { spec: {} });
  const stream = await coda.stream(KIND, 'session', async (request, { caller, signal }) => {
    if (caller.plugin !== 'friends' || caller.friend) throw fail('forbidden', 'Antigravity 借用只接本机好友插件');
    const query = new URL(request.url).searchParams;
    const connection = query.get('connection'), grant = query.get('grant');
    if (!UUID.test(connection) || !UUID.test(grant)) throw fail('invalid_input', 'Antigravity 借用连接无效');
    if (request.method === 'POST') {
      const run = runs.get(connection);
      if (!run || run.grant !== grant || run.signal.aborted) throw fail('not_found', 'Antigravity 借用会话已断开');
      const frames = readFrames(request.body, { maxBytes: MAX_BYTES });
      try {
        const { value, done } = await frames.next();
        if (done || value?.jsonrpc !== '2.0' || !(await frames.next()).done)
          throw fail('invalid_input', '写入 Antigravity 须含一条 ACP 消息');
        await input(run, value).catch(error => { throw error.code ? error : fail('invalid_input', error.message); });
      } finally { await frames.return(); }
      return new Response(null, { status: 204 });
    }
    const participant = query.get('participant'), bridge = query.get('bridge');
    if (request.method !== 'GET' || !UUID.test(participant) || !UUID.test(bridge) || runs.has(connection))
      throw fail('invalid_input', 'Antigravity 借用参数无效或已连接');
    const stop = new AbortController(), live = AbortSignal.any([stop.signal, signal]);
    const directory = join(root, 'friend-sessions', grant, participant);

    const previous = [...runs.values()].find(item => item.directory === directory);
    if (previous?.signal.aborted) await previous.done.promise;
    live.throwIfAborted();
    if ([...runs.values()].some(item => item.directory === directory)) throw fail('conflict', '该好友会话已在运行');
    const forward = async (body, requestSignal) => {
      const answer = await coda.openStream({ kind: BRIDGE, id: bridge }, 'mcp-local', {
        method: 'POST', search: '?' + new URLSearchParams({ connection }),
        signal: AbortSignal.any([live, requestSignal]), body,
      });
      if (!answer.ok) throw new Error('好友 MCP 流已断开');
      return answer.json();
    };
    const native = await openRun({ directory, stop, signal: live, grant, forward, executable, fail, launch, readyMs,
      remember: run => runs.set(connection, run), forget: () => runs.delete(connection) });
    return new Response(coda.frames.write(native.output, { heartbeatMs: 15_000 }), { headers: { 'content-type': 'application/x-ndjson' } });
  });
  const forget = await coda.handle(KIND, 'forget', async ({ grant }, { caller }) => {
    if (caller.plugin !== 'friends' || caller.friend || !UUID.test(grant)) throw fail('forbidden', '无权清理 Antigravity 借用会话');
    const active = [...runs.values()].filter(run => run.grant === grant);
    for (const run of active) run.stop.abort();
    await Promise.all(active.map(run => run.done.promise));
    await rm(join(root, 'friend-sessions', grant), { recursive: true, force: true });
    return {};
  });
  const unverified = async signal => {
    const binary = await executable(signal);
    const agy = binary && await realpath(binary);
    return agy && !await gateVerified(agy, await agyDigest(agy, join(root, 'cleanroom-agy-sha256.json'))) ? UNVERIFIED : null;
  };
  // With the clean room experiment on, what the readiness says of it: a Layer that may not be started makes the catalog unavailable
  // (the launch refuses it, too), an agy the release gate did not verify is only said (cleanroom.mjs).
  const cleanroomStatus = async signal => {
    const settings = await coda.settings.get();
    if (settings['antigravity.cleanroom'] !== true) return { notice: null };
    const refused = await layerRefusal({ layer: settings['antigravity.cleanroomLayer'] || '', layerSha256: settings['antigravity.cleanroomLayerSha256'],
      layerCache: join(root, 'cleanroom-layer-sha256.json') });
    if (refused) return { failed: true, notice: refused };
    // What cannot be told of agy (not to be read) is logged and says nothing in the readiness; the launch fails on it itself.
    return { notice: await unverified(signal).catch(error => { console.warn(`净室实验：无法判断 agy 是否经门禁验证：${error.message}`); return null; }) };
  };
  const runtime = supported(process.platform) && await registerRuntime(coda, {
    agent: 'antigravity', title: 'Antigravity',
    async discoverCatalog(signal, previous) {
      // Once ACP supplied a catalog, recheck login without opening another agy session.
      const result = previous
        ? { ...previous, credentials: await recheckLogin(signal).then(token => token ? 'ready' : 'missing', () => 'error') }
        : await discoverCatalog(root, options => openRun({ ...options, executable, fail, launch }), signal);
      const status = await cleanroomStatus(signal);
      return { ...result, ...status, failed: result.failed || status.failed };
    },
  });
  dispose = () => {
    const discovery = runtime && runtime();
    for (const run of runs.values()) run.stop.abort();
    stream.dispose();
    forget.dispose();
    return discovery;
  };
  return id;
}

export function deactivate() {
  const close = dispose;
  dispose = undefined;
  return close?.();
}

// `fail` of the Core entry keeps the category (`failure`) for the JSON-RPC error's `data` it answers with, as an internal error (-32603):
// a service not available is no invalid parameter.
// Every service of the session is listed to agy within `readyMs` of its opening, or the opening fails as a passing unavailability.
// With `cleanroom` (cleanroom.mjs, the Core entry's experiment) agy is started by the clean room entry and nothing else.
export async function openRun({ directory, stop, signal: live, grant, forward, core = false, catalog = false, cleanroom = null, remember = () => {}, forget = () => {}, launch = start, executable, readyMs = retryBudget(10_000),
  fail = (code, message) => Object.assign(new Error(message), { rpcCode: -32603, failure: { code, effects: 'none' } }) }) {
  const run = { core, catalog, cleanroom, forward, readyMs, grant, directory, stop, signal: live, mcpNames: [], mcpTools: new Map(), workspaceTools: [], started: Promise.withResolvers(), done: Promise.withResolvers(), toolListSent: Promise.withResolvers(), toolsReady: false, configs: new Set(), go: new Map(), abandoned: new Set(), inflight: new Map(), selected: null };
  // agy's final upstream errors and retry notices, as agent/entry.mjs treats them (turns.mjs); it reads the transcript under `run.home`.
  run.probeStatus = { credentials: 'error', installed: false };
  run.turns = turnState(run);
  run.flush = []; // notices a new prompt let go of, to be passed on before the next message of agy
  remember(run);
  run.endCleanroom = () => stopCleanroom(run, true);
  // The clean room entry's process has exited, or the time to end it ran out (cleanroom.mjs): what was asked of it is settled then, not
  // when its stderr closes (a process of its own may hold that open for ever).
  run.over = Promise.withResolvers();
  run.started.promise.catch(() => {});
  const release = () => {
    run.router?.close();
    run.started.reject(live.reason);
    // The clean room entry is asked to end, so that it winds its session up (HOME, audit) itself.
    if (run.cleanroom) void stopCleanroom(run);
    else killSealed(run);
  };
  live.addEventListener('abort', release, { once: true });
  try {
    run.router = await loopback(run, forward);
    // A source once offered is looked for again after a passing failure: a session never goes on without it.
    run.discover = (name, session) => discoverTools(name, forward, live, true, session);
    run.fail = fail;
    live.throwIfAborted();
    run.launch = () => run.launching ??= (async () => {
      try {
        await launch(run, { executable });
        live.throwIfAborted();
        run.started.resolve(run.child);
        if (!core) void run.closed.then(() => stop.abort());
      } catch (error) {
        run.started.reject(error);
        if (!core) stop.abort(error);
        release();
        const issue = fail('service_unavailable', error.message);
        if (core) issue.rpcCode = error.rpcCode ?? -32603;
        throw issue;
      }
    })();
    const cleanup = (async () => {
      await new Promise(resolve => {
        if (live.aborted) resolve();
        else live.addEventListener('abort', resolve, { once: true });
      });
      try {
        await run.launching?.catch(() => {});
        await run.closed;
        await cleanFiles(run);
        await run.dispose?.();
        if (run.probe && run.scratch) await rm(run.directory, { recursive: true, force: true });
      } finally {
        forget();
        run.done.resolve();
      }
    })();
    cleanup.catch(() => {});
    async function* messages() {
      try {
        if (!core) yield { ready: true };
        await run.started.promise;
        for await (const value of sealedMessages(run, core ? 2 * MAX_BYTES : MAX_BYTES, '出借端不接受 ACP 工具回调')) {
          if (Object.hasOwn(run, 'initializeId') && value.id === run.initializeId && !value.method && value.result) {
            delete run.initializeId;
            sealedCapabilities(value.result);
            // A clean room session's HOME is a new one each time, gone with it: none can be resumed or loaded, in camel case or in
            // the snake case agy declares each capability in again.
            if (run.cleanroom) {
              const capabilities = value.result.agentCapabilities;
              capabilities.loadSession = false;
              if ('load_session' in capabilities) capabilities.load_session = false;
              for (const key of ['sessionCapabilities', 'session_capabilities']) {
                delete capabilities[key]?.resume;
                delete capabilities[key]?.load;
              }
            }
          }
          // An opening that failed for its tools was answered by that failure: whatever agy says of it is not passed on.
          if (!value.method && run.abandoned.has(value.id)) continue;
          const nativeId = value.id, opening = run.go.get(nativeId);
          if (opening && !value.method) {
            // The opening holds its place until a session is chosen or it fails: no other opening is sent while it waits for the tools.
            value.id = opening.clientId;
            if (value.error) {
              run.go.delete(nativeId);
              opening.refused.resolve(true);
            } else {
              // The answer waits for the tools of every service to be listed to agy; if they are not, `input` fails the opening instead,
              // unless the clean room entry ended, even once they were: the opening is then answered with why, below.
              const listed = !opening.listed || await opening.listed;
              if (run.failure) continue;
              if (!listed) {
                run.go.delete(nativeId);
                run.inflight.delete(nativeId);
                continue;
              }
              run.selected = opening.sessionId ?? value.result?.sessionId;
              run.go.delete(nativeId);
              value.result = { ...value.result, _meta: { coda: { friendMcpNames: run.mcpNames } } };
            }
          }
          const options = value.result?.configOptions ?? value.params?.update?.configOptions;
          if (Array.isArray(options)) run.configs = new Set(options.filter(option => option.category !== 'mode').map(option => option.id));
          if (!value.method) run.inflight.delete(nativeId);
          yield value;
        }
        // The clean room entry ended by itself, whatever its exit code: what agy was asked and did not answer is answered once with
        // why, a prompt as its session ended (as the local entry does), anything else as an unavailability. With nothing asked a
        // failed run fails.
        if (run.cleanroom && !live.aborted) {
          await Promise.race([run.closed, run.over.promise]);
          const failure = run.failure ?? '净室会话失败：退出码 0';
          const unavailable = { code: -32603, message: failure, data: { code: 'service_unavailable', effects: 'none' } };
          const answers = [...[...run.inflight.values()].map(id => [id, unavailable]), ...run.unanswered.map(id => [id, endedError(failure)])];
          for (const opening of run.go.values()) opening.refused.resolve(true);
          run.go.clear();
          if (!answers.length && run.failure) throw new Error(failure);
          for (const [id, error] of answers) yield { ...rpc, id, error };
        }
      } finally { if (!core) { stop.abort(); await cleanup; } }
    }
    return { probeStatus: run.probeStatus, output: messages(), done: cleanup, send: async value => {
      try { await input(run, value); } catch (error) {
        if (!core || live.aborted || error.code || error.rpcCode) throw error;
        if (!Object.hasOwn(value, 'id')) return;
        throw Object.assign(error, { rpcCode: (methods.has(value.method) || value.method === 'session/load') ? -32602 : -32601 });
      }
    } };
  } catch (error) {
    stop.abort();
    run.router?.close();
    try {
      await run.closed;
      await cleanFiles(run);
      await run.dispose?.();
    } finally {
      forget();
      run.done.resolve();
    }
    throw error;
  }
}

async function discoverCatalog(root, open, cancellation) {
  const stop = new AbortController();
  const signal = AbortSignal.any([cancellation, stop.signal, AbortSignal.timeout(LIMITS.collect)]);
  const directory = await mkdtemp(join(root, 'catalog-probe-'));
  let native, agentCapabilities, callId = 0;
  try {
    native = await open({ directory, stop, signal, core: true, catalog: true, forward: () => ({ status: 403, body: '' }) });
    async function call(method, params) {
      const id = ++callId;
      await native.send({ ...rpc, id, method, params });
      for (;;) {
        const frame = await native.output.next();
        signal.throwIfAborted();
        if (frame.done) throw new Error('Antigravity 目录探测提前结束');
        if (frame.value.id !== id || frame.value.method) continue;
        if (frame.value.error) throw new Error(frame.value.error.message);
        if (method === 'initialize') agentCapabilities = frame.value.result.agentCapabilities;
        return frame.value.result;
      }
    }
    const { initial, byModel } = await readCatalog(call, { _meta: { coda: { probe: true } } });
    const model = modelOption(initial.configOptions);
    const named = ({ value: id, name }) => ({ id, ...(name ? { name } : {}) });
    const models = choices(model).map(choice => {
      const effort = byModel[choice.value].find(option => option?.category === 'thought_level' && option.type === 'select');
      return { ...named(choice), efforts: choices(effort).map(named) };
    });
    return { models, defaultModel: model.currentValue, agentCapabilities, credentials: 'ready', installed: true };
  } catch {
    return { models: [], failed: true, agentCapabilities, ...native?.probeStatus };
  } finally {
    stop.abort();
    await native?.done;
    await native?.output.return();
    await rm(directory, { recursive: true, force: true });
  }
}

// The shared host has no CODA_TOOLS. Coda gives the binding to processes it starts for this plugin.
async function boundAgy(coda, signal) {
  const child = await coda.spawn(process.execPath, [RESOLVE_AGY]);
  using abort = addAbortListener(signal, () => child.kill());
  child.stderr.resume();
  const [output, { code }] = await Promise.all([text(child.stdout), child.exited]);
  signal.throwIfAborted();
  if (code !== 0) throw new Error('无法读取出借机上的 Antigravity CLI 绑定');
  return JSON.parse(output);
}

export async function start(run, { executable, login = readCredential, spawnAgent, platform = process.platform }) {
  if (!supported(platform)) throw new Error('Antigravity 只能在 macOS 或 Linux 的出借端借出');
  const binary = await executable(run.signal);
  if (!binary) throw new Error('出借机没有可用的 Antigravity CLI');
  const agy = await realpath(binary).catch(() => { throw new Error('出借机没有可用的 Antigravity CLI'); });
  run.probeStatus.installed = true;
  // The clean room has no login: its model relay answers for it.
  const token = run.cleanroom ? null : await login(run.signal);
  run.probeStatus.credentials = token ? 'ready' : 'missing';
  if (!token && !run.cleanroom) throw Object.assign(new Error('出借机的 Antigravity 登录不可用，请在出借机检查登录'), { rpcCode: -32000 });
  run.signal.throwIfAborted();
  if (!run.catalog && run.workspaceMode !== 'off') {
    try {
      run.workspaceTools.push(...(await run.discover()).filter(name => name.startsWith('workspace__')));
    } catch (error) {
      if (!error.refused) throw new Error('出借端暂时未能发现主控的 workspace 工具', { cause: error });
    }
    if (run.workspaceMode === 'required' && !run.workspaceTools.length)
      throw new Error('主控未提供会话所需的 workspace 工具');
  }
  run.signal.throwIfAborted();
  if (run.cleanroom) return launchCleanroom(run, agy);
  const node = await realpath(process.execPath);
  const shim = await realpath(MCP);
  // The shims try the controller again within the budget set here, if one is.
  const budget = retryBudget(0), env = budget ? { env: { CODA_MCP_RETRY_BUDGET_MS: String(budget) } } : {};
  await prepare(run, { kind: 'friend', token, mcpServers: {
    ...(run.workspaceTools.length ? { workspace: { command: node, args: [shim, run.router.url, ...run.workspaceTools], tools: eagerTools(run.workspaceTools), ...env } } : {}),
    ...Object.fromEntries([...run.mcpTools].map(([name, names]) => [name, {
      command: node, args: [shim, run.router.url + '/' + name, ...names], tools: eagerTools(names), ...env,
    }])),
  } });
  await launchSealed(run, agy, { spawnAgent }).catch(() => { throw new Error('出借机无法在隔离环境启动 Antigravity'); });
}

async function input(run, value) {
  const { id, params = {} } = value;
  const method = value.method === 'session/load' ? 'session/resume' : value.method;
  const reject = message => { throw new Error(message); };
  if (run.core && !method) return; // Core answers unsupported server callbacks.
  if (!methods.has(method)) return reject('这次 Antigravity 好友会话不支持该操作');
  if (method === 'initialize') {
    if (run.initializing) return reject('Antigravity 已初始化');
    run.initializing = true;
    run.initializeId = id;
    // Eager MCP tools avoid exposing the CLI's native file reader for lazy tool schemas.
    const names = params._meta?.coda?.friendMcpNames;
    run.workspaceMode = !Array.isArray(names) ? 'legacy' : names.includes('workspace') ? 'required' : 'off';
    const offered = mcpNames(names);
    for (let offset = 0; offset < offered.length; offset += 8) {
      const discovered = await Promise.all(offered.slice(offset, offset + 8).map(async name => {
        try { return [name, await run.discover(name)]; } catch (error) {
          run.signal.throwIfAborted();
          // Nothing has begun: the link is opened again later, as one whose agent did not start.
          if (!error.refused) throw run.fail('service_unavailable', `出借端暂时未能发现主控的 ${name} 工具`);
          return [name, []];
        }
      }));
      run.signal.throwIfAborted();
      for (const [name, names] of discovered) {
        if (!names.length) continue;
        run.mcpNames.push(name);
        run.mcpTools.set(name, names);
      }
    }
    await run.launch();
    // The clean room entry may refuse once started: its exit answers initialize then (openRun), not this write.
    return send(run, { ...rpc, id, method, params: { protocolVersion: 1, clientCapabilities: {} } }).catch(error => { if (!run.cleanroom) throw error; });
  }
  if (!run.child) return reject('Antigravity 尚未初始化');
  if (method === 'session/new' || method === 'session/resume') {
    if (run.cleanroom && method === 'session/resume') return reject('净室会话不能恢复');
    const sessionId = method === 'session/resume' ? params.sessionId : undefined;
    if (run.selected || run.go.size || method === 'session/resume' && !UUID.test(sessionId)) return reject('Antigravity 会话不匹配');
    const config = { cwd: run.cleanroom ? GUEST_CWD : run.cwd, mcpServers: [], ...(sessionId ? { sessionId } : {}), systemPrompt: params.systemPrompt };
    translateInstructions(config);
    run.probe = method === 'session/new' && params._meta?.coda?.probe === true;
    // agy is asked under an id of its own: the client may use its id again for another request once an opening has failed.
    const nativeId = randomUUID();
    const opening = { clientId: id, sessionId, listed: run.probe || run.catalog ? null : toolsListed(run), refused: Promise.withResolvers() };
    run.go.set(nativeId, opening);
    await send(run, { ...rpc, id: nativeId, method, params: config }, id);
    // agy starts and lists every configured service as it opens the session, with no prompt: the opening is answered only when it has.
    if (opening.listed && !await Promise.race([opening.listed, opening.refused.promise])) {
      run.signal.throwIfAborted();
      if (run.failure) return; // answered as the clean room entry ended (openRun)
      run.go.delete(nativeId);
      run.inflight.delete(nativeId);
      run.abandoned.add(nativeId);
      // The clean room's tools refused: none will be listed in this run, so the entry ends once this is answered (isolated-entry.mjs).
      throw Object.assign(run.fail('service_unavailable', UNREADY), run.toolsFailed ? { fatal: true } : {});
    }
    return;
  }
  if (!run.selected || run.selected !== params.sessionId) return reject('Antigravity 会话不匹配');
  if (method === 'session/prompt') {
    if (run.probe) return reject('模型目录探测不能发送消息');
    // Wait for every nonempty service. Already listed: nothing is awaited, so that a cancel sent right
    // after the prompt cannot overtake it.
    if (!run.toolsReady && !await toolsListed(run)) {
      run.signal.throwIfAborted();
      // Nothing was passed to agy: the turn is sent again as one not accepted.
      throw run.core ? Object.assign(new Error(UNREADY), { rpcCode: -32603,
        failure: { _meta: { coda: { failure: { kind: 'service_unavailable', input: 'not_accepted' } } } } }) : run.fail('service_unavailable', UNREADY);
    }
    const prompt = Array.isArray(params.prompt) ? params.prompt.filter(item => item?.type === 'text' || item?.type === 'image') : [];
    return sendPrompt(run, id, run.selected, prompt);
  }
  if (method === 'session/set_config_option') {
    const { configId, value } = params;
    if (!run.configs.has(configId) || typeof value !== 'string') return reject('该 Antigravity 配置不可用');
    return send(run, { ...rpc, id, method, params: { sessionId: run.selected, configId, value } });
  }
  return send(run, { ...rpc, method, params: { sessionId: run.selected } });
}

// A request agy is sent is in flight (`run.inflight`, by its ID to agy, to the ID it is answered to with) until agy first answers it.
async function send(run, message, answerTo = message.id) {
  run.signal.throwIfAborted();
  if (Object.hasOwn(message, 'id')) run.inflight.set(message.id, answerTo);
  return sendFrame(run.child.stdin, message).catch(error => { if (!entryGone(run, error)) throw error; });
}

// Whether the tools of every service in agy's configuration have been listed to it, within `run.readyMs` (false: not in time).
async function toolsListed(run) {
  if (run.toolsReady) return true;
  // With no tool to list there is nothing to wait for.
  if (!required(run).length) return run.toolsReady = true;
  const signal = AbortSignal.any([run.signal, AbortSignal.timeout(run.readyMs)]);
  const aborted = Promise.withResolvers();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    await Promise.race([run.toolListSent.promise, aborted.promise]);
    // The CLI registers the declarations asynchronously after the local stdio tool lists are delivered.
    await delay(150, undefined, { signal });
    return run.toolsReady = true;
  } catch {
    return false;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

// A named source's tools as the project machine lists them (none given: the workspace's), within one budget (retryBudget). A
// failure is logged with its stage and kind; with `again`, one that may pass (not a refusal of the source) is tried again
// within the budget, waiting longer each time. `session` is given the tools listed and the headers of the session they were in.
async function discoverTools(server, forward, deadline, again = false, session = {}) {
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(retryBudget(10_000))]), began = Date.now();
  for (let tries = 0; ; tries++) {
    try { return await listTools(server, forward, signal, session); } catch (error) {
      deadline.throwIfAborted();
      const kind = signal.aborted ? '超时' : error.kind ?? '传输失败';
      console.warn(`好友会话 MCP 未能在出借端发现工具：${server ?? 'workspace'}（${error.stage ?? '握手'}，${Date.now() - began} ms，${kind}）`);
      if (!again || error.refused || signal.aborted) throw error;
      try { await delay(150 * 2 ** tries, undefined, { signal }); } catch { deadline.throwIfAborted(); throw error; }
    }
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const failed = (kind, extra) => Object.assign(new Error('主控 MCP 未就绪'), { kind, ...extra });

// The source's whole list or a failure: one that is not an answer, or that goes on past 8 pages or 512 tools, lists nothing.
async function listTools(server, forward, signal, session) {
  const headers = session.headers = {};
  const send = async (method, params, id) => {
    const stage = method === 'tools/list' ? '列表' : '握手';
    const body = JSON.stringify({ ...rpc, method, params, id });
    let response;
    try { response = await forward(JSON.stringify({ server, method: 'POST', headers, body }), signal); }
    catch (error) { throw failed(signal.aborted ? '超时' : '传输失败', { stage, cause: error }); }
    if (response.status === 202 && id === undefined) return null;
    if (response.status !== 200) throw failed(`HTTP ${response.status}`, { stage });
    // A session the source starts is carried by every request after it; its answers may come as events.
    const header = name => Object.entries(response.headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
    const session = header('mcp-session-id');
    if (typeof session === 'string' && session) headers['mcp-session-id'] = session;
    let answer;
    try {
      answer = /text\/event-stream/.test(header('content-type'))
        ? response.body.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5))).find(value => value?.id === id)
        : JSON.parse(response.body);
    } catch { throw failed('回包无效', { stage: '回包' }); }
    if (answer?.id !== id) throw failed('回包无效', { stage: '回包' });
    // The project machine refuses a source it does not grant this session with -32601.
    if (answer.error) throw failed(`JSON-RPC ${answer.error.code}`, { stage, refused: answer.error.code === -32601 });
    return answer.result;
  };
  const initialized = await send('initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'coda-friend', version: '1' },
  }, 1);
  if (!isObject(initialized) || typeof initialized.protocolVersion !== 'string' || !initialized.protocolVersion)
    throw failed('回包无效', { stage: '回包' });
  headers['mcp-protocol-version'] = initialized.protocolVersion;
  await send('notifications/initialized', {});
  const names = new Set();
  session.tools = [];
  let cursor;
  for (let page = 0; ; page++) {
    const list = await send('tools/list', cursor ? { cursor } : {}, 2 + page);
    if (!isObject(list) || !Array.isArray(list.tools)) throw failed('回包无效', { stage: '列表' });
    for (const tool of list.tools) {
      // A list with an entry that is no named tool is no answer: it is not taken short of that entry.
      if (!isObject(tool) || typeof tool.name !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(tool.name)) throw failed('回包无效', { stage: '列表' });
      const { name } = tool;
      if (names.has(name)) continue;
      if (names.size === 512) throw failed('列表超出上限', { stage: '列表' });
      names.add(name);
      session.tools.push(tool);
    }
    cursor = list.nextCursor;
    if (cursor === undefined || cursor === null || cursor === '') return [...names];
    if (typeof cursor !== 'string') throw failed('回包无效', { stage: '列表' });
    if (page === 7 || names.size === 512) throw failed('列表超出上限', { stage: '列表' });
  }
}

// Serves agy's stdio shims of the workspace (at the root) and of each named source (under its name): a POST is a request of agy to the
// controller; a PUT is the shim telling the tool names it has written to agy of a `tools/list` page, and whether that page ended the list
// (friend-mcp.mjs). Those, and not what the controller answered, are the tools listed to agy: the run's tools are listed once every
// service has had all its tools so delivered and its list so written to its last page.
async function loopback(run, forward) {
  const path = '/' + randomUUID();
  // The tool names each service's shim has written to agy, and the services whose last page so written was the end of their list.
  const delivered = new Map(), finished = new Set();
  const server = createServer(async (request, response) => {
    const name = request.url?.startsWith(path + '/') ? request.url.slice(path.length + 1) : null;
    if (!['POST', 'PUT'].includes(request.method) || !(request.url === path || run.mcpNames.includes(name))) return response.writeHead(404).end();
    const stop = new AbortController();
    response.once('close', () => stop.abort());
    try {
      let size = 0;
      const parts = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_BYTES) return response.writeHead(413).end();
        parts.push(chunk);
      }
      const body = Buffer.concat(parts).toString('utf8');
      if (request.method === 'PUT') {
        const service = name ?? 'workspace', told = JSON.parse(body);
        const seen = delivered.get(service) ?? new Set();
        delivered.set(service, seen);
        for (const tool of told.delivered) seen.add(tool);
        if (told.done === true) finished.add(service);
        else if (told.done === false) finished.delete(service);
        if (listedWhole(run, delivered, finished)) run.toolListSent.resolve();
        return response.writeHead(204).end();
      }
      const command = JSON.parse(body);
      const headers = Object.fromEntries(['mcp-session-id', 'mcp-protocol-version']
        .filter(name => typeof request.headers[name] === 'string').map(name => [name, request.headers[name]]));
      const result = await forward(JSON.stringify({ method: 'POST', headers, body, ...(name ? { server: name } : {}) }), stop.signal);
      if (!Number.isInteger(result.status) || result.status < 200 || result.status > 599 || typeof result.body !== 'string')
        throw new Error('主控 MCP 应答不完整');
      const incoming = Object.fromEntries(['content-type', 'mcp-session-id']
        .filter(name => typeof result.headers?.[name] === 'string').map(name => [name, result.headers[name]]));
      response.writeHead(result.status, incoming).end(result.body);
    } catch { response.writeHead(502).end('主控 MCP 已断开'); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: 'http://127.0.0.1:' + server.address().port + path, close() { server.closeAllConnections(); server.close(); } };
}
