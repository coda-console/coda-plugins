import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readFrames } from '@coda-console/protocol/frames';
import { registerRuntime } from './isolated-runtime.mjs';
import { providerTools } from './agent/files-provider.mjs';
import { checkLayer, layerConfig, layerExit, startLayer } from './agent/layer.mjs';
import { choices, LIMITS, modelOption, readCatalog } from './agent/catalog.mjs';
import { translateInstructions } from './agent/instructions.mjs';
import { cleanFiles, killSealed, readLogin as readCredential, retryBudget, rpc, sealedCapabilities, sealedMessages, sendFrame,
  sendPrompt, supported, turnState } from './agent/sealed-runtime.mjs';
import { PARK_MS } from './agent/snapshot.mjs';
export { readLogin, signIn } from './agent/sealed-runtime.mjs';

const KIND = 'antigravity/friend-runtime@1';
const RESOLVE_AGY = fileURLToPath(new URL('./scripts/resolve-agy.mjs', import.meta.url));
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const MAX_BYTES = 1024 * 1024;
// What a borrower whose Coda predates the Layer lending is answered on the friend stream (`session`).
export const OUTDATED = 'Antigravity 出借已改为在 agent-layer 中运行，请借用方把 Coda 更新到支持 Layer 出借的版本';
const methods = new Set(['initialize', 'session/new', 'session/resume', 'session/prompt', 'session/set_config_option', 'session/cancel']);
// The project machine's file server for a Layer's workspace mount (`providerMcpNames`): the first it names, as a callback can name it.
const providerName = names => (Array.isArray(names) ? names : []).find(name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name));
let dispose;

// A lent agy runs only in agent-layer, through Core's isolated runtime (`coda/agent-runtime@1`, agent/isolated-entry.mjs).
// The friend stream (`session`) is what borrowers whose Coda predates that still open: no agy, Layer or anything else is started
// for it; the first request it is written is answered with the error OUTDATED and the stream ends. `probeLaunch` starts the
// catalog probe's agy, in agent-layer as lent sessions run.
export async function activate(coda, { probeLaunch = startLayer, recheckLogin = readCredential,
  layerReady = async () => {
    const config = layerConfig(await coda.settings.get());
    return { ...await checkLayer(config), config };
  } } = {}) {
  const links = new Map();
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
      const link = links.get(connection);
      if (!link || link.grant !== grant || link.stop.signal.aborted) throw fail('not_found', 'Antigravity 借用会话已断开');
      const frames = readFrames(request.body, { maxBytes: MAX_BYTES });
      try {
        const { value, done } = await frames.next();
        if (done || value?.jsonrpc !== '2.0' || !(await frames.next()).done)
          throw fail('invalid_input', '写入 Antigravity 须含一条 ACP 消息');
        if (value.method && Object.hasOwn(value, 'id')) link.asked.resolve(value.id);
      } finally { await frames.return(); }
      return new Response(null, { status: 204 });
    }
    const participant = query.get('participant'), bridge = query.get('bridge');
    if (request.method !== 'GET' || !UUID.test(participant) || !UUID.test(bridge) || links.has(connection))
      throw fail('invalid_input', 'Antigravity 借用参数无效或已连接');
    const link = { grant, stop: new AbortController(), asked: Promise.withResolvers() };
    const live = AbortSignal.any([link.stop.signal, signal]);
    links.set(connection, link);
    async function* refusal() {
      try {
        yield { ready: true };
        const ended = new Promise(resolve => { if (live.aborted) resolve(); else live.addEventListener('abort', resolve, { once: true }); });
        const asked = await Promise.race([link.asked.promise.then(id => ({ id })), ended]);
        if (asked) yield { ...rpc, id: asked.id, error: { code: -32603, message: OUTDATED } };
      } finally { links.delete(connection); }
    }
    return new Response(coda.frames.write(refusal(), { heartbeatMs: 15_000 }), { headers: { 'content-type': 'application/x-ndjson' } });
  });
  // The friend sessions of a grant: the links of its friend stream end, and what earlier versions kept of it goes.
  const forget = await coda.handle(KIND, 'forget', async ({ grant }, { caller }) => {
    if (caller.plugin !== 'friends' || caller.friend || !UUID.test(grant)) throw fail('forbidden', '无权清理 Antigravity 借用会话');
    for (const link of links.values()) if (link.grant === grant) link.stop.abort();
    await rm(join(root, 'friend-sessions', grant), { recursive: true, force: true });
    return {};
  });
  const runtime = supported(process.platform) && await registerRuntime(coda, {
    agent: 'antigravity', title: 'Antigravity',
    async discoverCatalog(signal, previous) {
      // Lent sessions run in agent-layer, and so is the runtime judged: a usable Layer, then the catalog agy reads in its guest,
      // logged in with the token it fetched through the Layer's credential bridge.
      const layer = await layerReady();
      signal.throwIfAborted();
      if (!layer.ok) return { models: [], failed: true, installed: false, reason: layer.reason };
      // Once that Layer supplied a catalog, recheck login without opening another agy session.
      if (previous && previous.layer === layer.config?.sha256) {
        const credentials = await recheckLogin(signal).then(token => token ? 'ready' : 'missing', () => 'error');
        return { ...previous, credentials };
      }
      const result = await discoverCatalog(root, options => openRun({ ...options, executable, fail,
        launch: (run, started) => probeLaunch(run, { ...started, layer: layer.config }) }), signal);
      if (result.credentials === 'error') result.credentialsReason = 'Layer 路径未取到登录令牌';
      return { ...result, layer: layer.config?.sha256 };
    },
  });
  dispose = () => {
    const discovery = runtime && runtime();
    for (const link of links.values()) link.stop.abort();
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

// `fail` keeps the category (`failure`) for the JSON-RPC error's `data` the Core entry answers with, as an internal error (-32603):
// a service not available is no invalid parameter.
// agy runs in agent-layer (`launch`, agent/layer.mjs startLayer) and is offered nothing of MCP: the project machine's files, where
// it offers them, are the Layer's workspace mount, served through `forward`; requests still pending when the Layer exits are
// answered with the error of its exit.
export async function openRun({ directory, stop, signal: live, forward, catalog = false, remember = () => {}, launch = startLayer, executable,
  fail = (code, message) => Object.assign(new Error(message), { rpcCode: -32603, failure: { code, effects: 'none' } }) }) {
  // `chosen`: each configuration the client set on the connection and agy took, its last value, in the order last set; `setting`:
  // the client's sets not yet answered, by request id.
  const run = { catalog, directory, forward, stop, signal: live, workspaceMode: 'off', done: Promise.withResolvers(), configs: new Set(), go: new Map(), selected: null,
    internal: new Map(), chosen: new Map(), setting: new Map() };
  const pending = new Set();
  // agy's final upstream errors and retry notices, as agent/entry.mjs treats them (turns.mjs); it reads the transcript under `run.home`.
  run.probeStatus = { credentials: 'error', installed: false };
  run.turns = turnState(run);
  run.flush = []; // notices a new prompt let go of, to be passed on before the next message of agy
  remember(run);
  const started = Promise.withResolvers();
  started.promise.catch(() => {});
  // A Layer that can be saved (agent/snapshot.mjs; never a catalog probe's) is saved while the connection rests, before Core
  // lets the connection go: PARK_MS after the last message either way with nothing unanswered, the Layer saves the session and
  // goes (`run.park`, true once it goes). The next request of the connection brings the next Layer (`awake`), and only once it
  // is ready does the request go on: restored, or cold and reopened.
  let idle;
  const rest = () => {
    clearTimeout(idle);
    if (run.park && !run.probe && !pending.size && !run.parking && !live.aborted) idle = setTimeout(() => {
      run.parking = run.park().then(gone => {
        if (!gone) run.parking = undefined;
        return gone;
      });
    }, PARK_MS);
  };
  // The Layers of the connection one after another: each next one handed to the reading of the output (frames) once woken, none
  // (null) as the connection goes. `run.drained` is settled once the output of the one being read has been read to its end.
  const queue = [];
  let take;
  const following = child => { if (take) take(child); else queue.push(child); take = undefined; };
  const followed = () => queue.length ? Promise.resolve(queue.shift()) : new Promise(resolve => { take = resolve; });
  // The adapter's own requests of a Layer (reopen) are refused once its output has ended or the connection goes.
  const refuseInternal = reason => {
    for (const answer of run.internal.values()) answer.reject(new Error(reason));
    run.internal.clear();
  };
  const waited = promise => new Promise((resolve, reject) => {
    if (live.aborted) return reject(live.reason);
    live.addEventListener('abort', () => reject(live.reason), { once: true });
    promise.then(resolve, reject);
  });
  // agy, cold again after a snapshot that could not be restored, is opened as the connection had it: initialized, its session
  // resumed and given again what the client chose of its configuration where the resume has another value (agy cold starts from
  // its defaults; a model set again may change the thinking level, so each is compared with the latest answer), under ids of the
  // adapter's own whose answers go no further (messages). One refused fails the reopening: the request does not go on.
  const reopen = async () => {
    const ask = async (method, params) => {
      const id = randomUUID(), answer = Promise.withResolvers();
      answer.promise.catch(() => {});
      run.internal.set(id, answer);
      await send(run, { ...rpc, id, method, params });
      const { result, error } = await answer.promise;
      if (error) throw new Error(error.message);
      return result;
    };
    await ask('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (!run.selected) return;
    let options = (await ask('session/resume', { ...run.opened, sessionId: run.selected }))?.configOptions;
    for (const [configId, value] of run.chosen) {
      if (options?.find(option => option.id === configId)?.currentValue === value) continue;
      options = (await ask('session/set_config_option', { sessionId: run.selected, configId, value }))?.configOptions ?? options;
    }
  };
  // The next Layer, once the one before has gone (its output read to its end, its process reaped). One that cannot be reopened is
  // ended, the request told why, and the next request tries again; requests go to agy only once it is ready.
  const wake = async () => {
    await waited(run.drained.promise);
    await waited(run.closed);
    try {
      const restored = await run.wake();
      following(run.child);
      if (!restored) await reopen();
    } catch (error) {
      // Cut short by the connection going (its own requests refused as it went): the request ends as the connection does.
      if (live.aborted) throw live.reason;
      run.child.kill('SIGTERM');
      throw fail('service_unavailable', `Antigravity 未能重新打开会话：${error.message}`);
    }
    run.parking = undefined;
  };
  run.awake = async () => {
    clearTimeout(idle);
    if (!run.parking || !(await run.parking)) return;
    run.waking ??= wake().finally(() => { run.waking = undefined; });
    await run.waking;
  };
  // As the connection goes, a save under way is let end (within its budget), a Layer being brought back let come up or fail, and
  // whatever Layer is there ended as before; a Layer saved is gone already.
  const release = () => {
    started.reject(live.reason);
    clearTimeout(idle);
    following(null);
    refuseInternal('连接已结束');
    run.released ??= (async () => {
      if (run.unsaved && !run.probe) console.error(`Antigravity 空闲存盘未进行，按冷恢复结束 Layer：${run.unsaved}`);
      await run.parking;
      await run.waking?.catch(() => {});
    })().finally(() => killSealed(run));
  };
  live.addEventListener('abort', release, { once: true });
  try {
    run.fail = fail;
    live.throwIfAborted();
    run.launch = () => run.launching ??= (async () => {
      try {
        await launch(run, { executable });
        live.throwIfAborted();
        started.resolve(run.child);
      } catch (error) {
        started.reject(error);
        release();
        throw Object.assign(fail('service_unavailable', error.message), { rpcCode: error.rpcCode ?? -32603 });
      }
    })();
    const cleanup = (async () => {
      await new Promise(resolve => {
        if (live.aborted) resolve();
        else live.addEventListener('abort', resolve, { once: true });
      });
      try {
        await run.launching?.catch(() => {});
        await run.released;
        await run.waking?.catch(() => {});
        await run.closed;
        await run.settled;
        await cleanFiles(run);
        if (run.probe && run.scratch) await rm(run.directory, { recursive: true, force: true });
      } finally {
        run.done.resolve();
      }
    })();
    cleanup.catch(() => {});
    // agy restored from a snapshot was initialized by the first connection: its answer then, kept with the snapshot, is this
    // connection's (input).
    // The output is read Layer by Layer: after one saved (or ended by a save that failed, or by a wake that did), the next.
    async function* frames() {
      await started.promise;
      if (run.restored) yield { ...rpc, id: run.initializeId, result: structuredClone(run.initialized) };
      for (let child = run.child; child; child = await followed()) {
        const drained = run.drained = Promise.withResolvers();
        try {
          yield* sealedMessages(run, 2 * MAX_BYTES, '出借端不接受 ACP 工具回调', child);
        } finally {
          refuseInternal('Layer 在应答之前退出');
          drained.resolve();
        }
        if (!run.parking || !(await run.parking)) return;
      }
    }
    async function* messages() {
      for await (const value of frames()) {
        const internal = !value.method && run.internal.get(value.id);
        if (internal) {
          run.internal.delete(value.id);
          internal.resolve(value);
          continue;
        }
        if (Object.hasOwn(run, 'initializeId') && value.id === run.initializeId && !value.method && value.result) {
          delete run.initializeId;
          run.initialized ??= structuredClone(value.result);
          const { agentCapabilities } = sealedCapabilities(value.result);
          // The project machine's workspace is a mount, agy's working directory (startLayer): declared, so that the project machine
          // gives agy instructions for working in it, not those of a workspace MCP.
          if (run.files) {
            const meta = agentCapabilities._meta ??= {};
            meta.coda = { ...meta.coda, workspaceAccess: { mode: 'provider-mount', root: run.guestCwd } };
          }
        }
        const nativeId = value.id, opening = run.go.get(nativeId);
        if (opening && !value.method) {
          run.go.delete(nativeId);
          value.id = opening.clientId;
          if (!value.error) {
            run.selected = opening.sessionId ?? value.result?.sessionId;
            // agy is given no MCP service.
            value.result = { ...value.result, _meta: { coda: { friendMcpNames: [] } } };
          }
        }
        const set = !value.method && run.setting.get(value.id);
        if (set) {
          run.setting.delete(value.id);
          if (!value.error) {
            run.chosen.delete(set.configId);
            run.chosen.set(set.configId, set.value);
          }
        }
        const options = value.result?.configOptions ?? value.params?.update?.configOptions;
        if (Array.isArray(options)) run.configs = new Set(options.filter(option => option.category !== 'mode').map(option => option.id));
        if (!value.method) pending.delete(value.id);
        rest();
        yield value;
      }
      const error = pending.size && !live.aborted && layerExit(await run.closed);
      if (error) for (const id of pending) yield { ...rpc, id, error };
    }
    return { probeStatus: run.probeStatus, output: messages(), done: cleanup, send: async value => {
      const asked = value.method && Object.hasOwn(value, 'id');
      if (asked) pending.add(value.id);
      clearTimeout(idle);
      try { await input(run, value); rest(); } catch (error) {
        // Written as the Layer went away: its exit answers the request.
        if (asked && !error.rpcCode && run.child && !run.child.stdin.writable && !live.aborted) return;
        if (asked) pending.delete(value.id);
        if (live.aborted || error.code || error.rpcCode) throw error;
        if (!Object.hasOwn(value, 'id')) return;
        throw Object.assign(error, { rpcCode: (methods.has(value.method) || value.method === 'session/load') ? -32602 : -32601 });
      }
    } };
  } catch (error) {
    stop.abort();
    try {
      await run.closed;
      await cleanFiles(run);
    } finally {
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
    return { models, defaultModel: model.currentValue, agentCapabilities, credentials: native.probeStatus.credentials, installed: true };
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

async function input(run, value) {
  const { id, params = {} } = value;
  const method = value.method === 'session/load' ? 'session/resume' : value.method;
  const reject = message => { throw new Error(message); };
  if (!method) return; // Core answers unsupported server callbacks.
  if (!methods.has(method)) return reject('这次 Antigravity 好友会话不支持该操作');
  if (method === 'initialize') {
    if (run.initializing) return reject('Antigravity 已初始化');
    run.initializing = true;
    run.initializeId = id;
    run.provider = providerName(params._meta?.coda?.providerMcpNames);
    if (!run.catalog) await providerReady(run);
    await run.launch();
    if (run.restored) return;
    return send(run, { ...rpc, id, method, params: { protocolVersion: 1, clientCapabilities: {} } });
  }
  if (!run.child) return reject('Antigravity 尚未初始化');
  await run.awake();
  if (method === 'session/new' || method === 'session/resume') {
    const sessionId = method === 'session/resume' ? params.sessionId : undefined;
    if (run.selected || run.go.size || method === 'session/resume' && !UUID.test(sessionId)) return reject('Antigravity 会话不匹配');
    const config = { cwd: run.guestCwd ?? run.cwd, mcpServers: [], ...(sessionId ? { sessionId } : {}), systemPrompt: params.systemPrompt };
    translateInstructions(config);
    run.opened = config;
    run.probe = method === 'session/new' && params._meta?.coda?.probe === true;
    // agy is asked under an id of its own: the client may use its id again for another request once an opening has failed.
    const nativeId = randomUUID();
    run.go.set(nativeId, { clientId: id, sessionId });
    return send(run, { ...rpc, id: nativeId, method, params: config });
  }
  if (!run.selected || run.selected !== params.sessionId) return reject('Antigravity 会话不匹配');
  if (method === 'session/prompt') {
    if (run.probe) return reject('模型目录探测不能发送消息');
    const prompt = Array.isArray(params.prompt) ? params.prompt.filter(item => item?.type === 'text' || item?.type === 'image') : [];
    return sendPrompt(run, id, run.selected, prompt);
  }
  if (method === 'session/set_config_option') {
    const { configId, value } = params;
    if (!run.configs.has(configId) || typeof value !== 'string') return reject('该 Antigravity 配置不可用');
    run.setting.set(id, { configId, value });
    return send(run, { ...rpc, id, method, params: { sessionId: run.selected, configId, value } });
  }
  // The cancel ends the turn's file operations first: none waiting or arriving is sent to the project machine after it.
  run.files?.cancel();
  return send(run, { ...rpc, method, params: { sessionId: run.selected } });
}

async function send(run, message) {
  run.signal.throwIfAborted();
  return sendFrame(run.child.stdin, message);
}

// A lent session's Layer has the project machine's provider tools (files-provider.mjs) for its workspace and commands, and nothing
// else of it: a project machine that names no provider, or lists one short of what the adapter needs, is told so as the session
// starts (its Coda is older than the Layer lending), before any Layer runs, not once its calls are refused. One that lists no start
// of a process (safe mode, a narrower grant) lends with no commands (`run.commands`).
async function providerReady(run) {
  const outdated = missing => run.fail('invalid_state', `项目机的 Coda 需要更新：${missing}，不能借用在 Layer 里运行的 Antigravity`);
  if (!run.provider) throw outdated('没有提供工作区文件与命令的提供方工具');
  let tools;
  try { tools = await discoverTools(run.provider, run.forward, run.signal, true); } catch {
    run.signal.throwIfAborted();
    throw run.fail('service_unavailable', '出借端暂时未能列出项目机的提供方工具');
  }
  const { gaps, commands } = providerTools(tools);
  if (gaps.length) throw outdated(`提供方工具缺少 ${gaps.join('、')}`);
  run.commands = commands;
}

// A named source's tools as the project machine lists them (none given: the workspace's), within one budget (retryBudget). A
// failure is logged with its stage and kind; with `again`, one that may pass (not a refusal of the source) is tried again
// within the budget, waiting longer each time.
async function discoverTools(server, forward, deadline, again = false) {
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(retryBudget(10_000))]), began = Date.now();
  for (let tries = 0; ; tries++) {
    try { return await listTools(server, forward, signal); } catch (error) {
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

// The source's whole list (each tool as listed) or a failure: one that is not an answer, or that goes on past 8 pages or 512 tools, lists nothing.
async function listTools(server, forward, signal) {
  const headers = {};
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
  const tools = new Map();
  let cursor;
  for (let page = 0; ; page++) {
    const list = await send('tools/list', cursor ? { cursor } : {}, 2 + page);
    if (!isObject(list) || !Array.isArray(list.tools)) throw failed('回包无效', { stage: '列表' });
    for (const tool of list.tools) {
      // A list with an entry that is no named tool is no answer: it is not taken short of that entry.
      if (!isObject(tool) || typeof tool.name !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(tool.name)) throw failed('回包无效', { stage: '列表' });
      const { name } = tool;
      if (tools.has(name)) continue;
      if (tools.size === 512) throw failed('列表超出上限', { stage: '列表' });
      tools.set(name, tool);
    }
    cursor = list.nextCursor;
    if (cursor === undefined || cursor === null || cursor === '') return [...tools.values()];
    if (typeof cursor !== 'string') throw failed('回包无效', { stage: '列表' });
    if (page === 7 || tools.size === 512) throw failed('列表超出上限', { stage: '列表' });
  }
}
