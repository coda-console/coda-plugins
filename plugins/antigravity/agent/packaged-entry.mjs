import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { addAbortListener } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { readFrames } from '@coda-console/protocol/frames';
import { agyTool } from '../scripts/agy.mjs';
import { LIMITS, readCatalog, values } from './catalog.mjs';
import { endedError } from './exit.mjs';
import { translateInstructions } from './instructions.mjs';
import { codaMcpDescriptor } from './mcp-policy.mjs';
import { connectCodaMcp } from './packaged-mcp.mjs';
import { PREFIX, Probes, probeMark } from './probe.mjs';
import { cleanFiles, killSealed, launchSealed, layout, prepare, privateDirectory, readLogin, retryBudget, rpc,
  sealedCapabilities, sealedMessages, sendFrame, sendPrompt, supported, turnState } from './sealed-runtime.mjs';
import { toldAsItGoes } from './usage.mjs';

const MAX_BYTES = 16 * 1024 * 1024;
const full = { id: 'full', name: '全部放行' };
const sessionKey = value => typeof value === 'string' && /^[a-zA-Z0-9][\w.-]{0,199}$/.test(value);
const error = (message, code = -32603) => Object.assign(new Error(message), { rpcCode: code });
const invalid = message => error(message, -32602);
const respond = (id, reply) => { if (id !== undefined) emit({ ...rpc, id, ...reply }); };
const write = message => process.stdout.write(JSON.stringify(message) + '\n');
const emit = message => { write(message); live.written(message); };
// What the turn uses, told as it goes to a Coda that takes it (usage.mjs); each CLI has its own turns.
const live = toldAsItGoes({ read: sessionId => active?.id === sessionId ? active.proc.turns.unsaid(sessionId) : null, settled: sessionId => active?.proc.turns.settled(sessionId), write });
const report = (id, issue) => respond(id, { error: { code: issue.rpcCode ?? -32603, message: issue.rpcCode ? issue.message : 'Antigravity 封装运行暂不可用',
  ...(issue.data && { data: issue.data }) } });

const stop = new AbortController();
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());
process.stdin.once('end', () => stop.abort());
const binary = agyTool();
const probes = new Probes();
let lease, initialized = false, catalog, active;
let serial = Promise.resolve();
const enqueue = job => {
  const task = serial.then(job);
  serial = task.catch(() => {});
  return task;
};

async function reserveDirectory() {
  const { CODA_SESSION_TMP, CODA_PLUGIN_STATE, CODA_THREAD_ID } = process.env;
  const persistent = isAbsolute(CODA_SESSION_TMP ?? '') ? join(CODA_SESSION_TMP, 'antigravity-packaged')
    : isAbsolute(CODA_PLUGIN_STATE ?? '') && CODA_THREAD_ID
      ? join(await privateDirectory(join(CODA_PLUGIN_STATE, 'antigravity-packaged')), createHash('sha256').update(CODA_THREAD_ID).digest('hex'))
      : null;
  const directory = persistent ? await privateDirectory(persistent) : await mkdtemp(join(tmpdir(), 'agy-packaged-'));
  if (!persistent) return { directory, close: () => rm(directory, { recursive: true, force: true }) };
  const owner = join(directory, 'owner-' + process.pid);
  // Publish each contender before checking for another live owner. Only a sole owner may clear stale files.
  await mkdir(owner, { mode: 0o700 });
  const close = () => rm(owner, { recursive: true, force: true });
  try {
    const entries = await readdir(directory);
    for (const name of entries) {
      const match = /^owner-([1-9]\d*)$/.exec(name);
      if (!match || join(directory, name) === owner) continue;
      try { process.kill(Number(match[1]), 0); }
      catch (issue) {
        if (issue.code !== 'ESRCH') throw issue;
        await rm(join(directory, name), { recursive: true, force: true });
        continue;
      }
      throw error('Antigravity 封装目录正在使用');
    }
    await cleanFiles(await layout(directory));
    await Promise.all(entries.filter(name => name.startsWith('process-') || name.startsWith('probe-')).map(name =>
      rm(join(directory, name), { recursive: true, force: true })));
    return { directory, close };
  } catch (issue) {
    await close();
    throw issue;
  }
}

function nativeFailure(method, { code, message = '' } = {}) {
  if (/certificate|\btls\b|\bx509\b|self.signed/i.test(message)) return error('Antigravity 无法验证网络连接的证书');
  if (/\bmcp\b|tools?.*(not ready|discovery)/i.test(message)) return error('封装会话的 Coda MCP 工具暂不可用');
  if (/network|connection|timed? ?out|ENOTFOUND|ECONN|no such host|unavailable|proxy/i.test(message)) return error('Antigravity 网络或服务暂不可用');
  if (method !== 'session/prompt' && (code === -32000 || /not (logged|signed) in|login required|no (oauth token|credentials)/i.test(message)))
    return error('Antigravity 尚未登录，请在运行机登录', -32000);
  if ((method === 'session/load' || method === 'session/resume') && (code === -32002 || /(?:conversation|session) .*not found/i.test(message)))
    return error('Antigravity 会话不存在', -32002);
  return error('Antigravity ' + method + ' 执行失败');
}

async function login(signal) {
  if (!supported(process.platform)) throw error('Antigravity 封装会话只支持 macOS 和 Linux');
  const token = await readLogin(signal).catch(issue => { signal.throwIfAborted(); throw error(issue.message); });
  if (!token) throw error('Antigravity 尚未登录，请在运行机登录', -32000);
  return token;
}

async function native(directory, token, signal, mcp, receive = () => {}) {
  const run = { directory, signal, flush: [], workspaceMode: 'off' };
  run.turns = turnState(run);
  run.turns.changed = sessionId => live.changed(sessionId);
  const pending = new Map();
  let next = 0, stderr = '', reading, ended = false;
  const kill = () => killSealed(run);
  signal.addEventListener('abort', kill, { once: true });
  const close = async () => {
    signal.removeEventListener('abort', kill);
    kill();
    await run.closed;
    await reading;
    await cleanFiles(run);
  };
  try {
    if (!binary) throw error('Coda 没有交来 Antigravity CLI 的路径');
    const executable = await realpath(binary).catch(() => { throw error('Antigravity CLI 路径不可用'); });
    await prepare(run, { kind: 'packaged', token, mcpServers: mcp ? { coda: mcp.config } : {} });
    await launchSealed(run, executable, { stderr: 'pipe' }).catch(() => {
      signal.throwIfAborted();
      throw error('无法启动 Antigravity CLI');
    });
    run.child.once('exit', kill);
    run.child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
    reading = (async () => {
      try {
        for await (const frame of sealedMessages(run, MAX_BYTES, '封装会话拒绝 ACP 工具及权限回调')) {
          if (frame.method) { receive(frame); continue; }
          const waiter = pending.get(frame.id);
          if (waiter) waiter.resolve(frame);
        }
      } catch {} finally {
        kill();
        await run.closed;
        ended = true;
        for (const [id, waiter] of pending) waiter.reject(Object.assign(nativeFailure(waiter.method, { message: stderr }),
          waiter.method === 'session/prompt' && run.turns.pendingIds().includes(id) && { lost: run.turns.lost(id, endedError('Antigravity 进程意外退出')).error }));
        run.turns.clear();
      }
    })();
    async function call(method, params, requestSignal = signal) {
      requestSignal.throwIfAborted();
      if (ended) throw nativeFailure(method, { message: stderr });
      const id = ++next, got = Promise.withResolvers();
      pending.set(id, { ...got, method });
      run.turns.heard({ method, id, params });
      using aborted = addAbortListener(requestSignal, () => got.reject(requestSignal.reason));
      got.promise.catch(() => {});
      try {
        if (method === 'session/prompt') await sendPrompt(run, id, params.sessionId, params.prompt);
        else await sendFrame(run.child.stdin, { ...rpc, id, method, params });
        const frame = await got.promise;
        if (frame.error) {
          if (method === 'session/prompt') throw Object.assign(error(frame.error.message), { data: frame.error.data });
          throw nativeFailure(method, frame.error);
        }
        return frame.result;
      } catch (issue) {
        if (ended && method === 'session/prompt' && !issue.data && !signal.aborted) {
          const failure = issue.lost ?? endedError('Antigravity 进程意外退出');
          throw Object.assign(error(failure.message), { data: failure.data });
        }
        throw issue;
      } finally { pending.delete(id); }
    }
    return { cwd: run.cwd, call, cancel: sessionId => sendFrame(run.child.stdin, { ...rpc, method: 'session/cancel', params: { sessionId } }),
      close, ended: reading, turns: run.turns };
  } catch (issue) {
    await close();
    throw issue;
  }
}

const hello = { protocolVersion: 1, clientCapabilities: {} };
async function inProbe(action) {
  const directory = await mkdtemp(join(lease.directory, 'probe-'));
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(LIMITS.collect)]);
  let proc;
  try {
    proc = await native(directory, await login(signal), signal);
    return await action(proc, signal);
  } finally {
    try { await proc?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}

function project(value, previous) {
  const list = value.configOptions ?? previous ?? [];
  const nativeMode = list.find(option => option.category === 'mode' || option.id === 'mode');
  value.configOptions = [
    { id: nativeMode?.id ?? 'mode', name: nativeMode?.name ?? '工作模式', category: 'mode', type: 'select',
      currentValue: full.id, options: [{ value: full.id, name: full.name }] },
    ...list.filter(option => ['model', 'thought_level'].includes(option.category) && option.id !== nativeMode?.id),
  ];
  value.modes = { currentModeId: full.id, availableModes: [full] };
  return value;
}

async function initialize(params) {
  if (initialized) throw invalid('Antigravity 已初始化');
  lease ??= await reserveDirectory();
  const result = await inProbe(proc => proc.call('initialize', { ...hello, protocolVersion: params.protocolVersion ?? 1 }));
  const capabilities = sealedCapabilities(result).agentCapabilities;
  // Only the capabilities handled by this entry are advertised.
  initialized = true;
  return { ...result, agentCapabilities: { loadSession: true,
    promptCapabilities: { image: capabilities.promptCapabilities?.image === true },
    ...(capabilities.sessionCapabilities?.systemPrompt && { sessionCapabilities: { systemPrompt: {} } }),
    _meta: { coda: { probe: {} } } } };
}

async function configurationProbe() {
  catalog ??= await inProbe(async (proc, signal) => {
    const { initial, byModel } = await readCatalog((method, params) => proc.call(method, params, signal),
      { cwd: proc.cwd, mcpServers: [] });
    return { initial: project(initial), byModel: Object.fromEntries(Object.entries(byModel).map(([id, configOptions]) =>
      [id, project({ configOptions }).configOptions])) };
  });
  return probes.open(catalog);
}

async function open(method, params) {
  const args = { mcpServers: [], systemPrompt: params.systemPrompt };
  try { translateInstructions(args); } catch (issue) { throw invalid(issue.message); }
  const probe = probeMark(params);
  if (probe !== undefined) {
    if (!probe || method !== 'session/new') throw invalid('无效的 Antigravity 配置探测');
    return configurationProbe();
  }
  if (method !== 'session/new') {
    if (!sessionKey(params.sessionId)) throw invalid('无效的 Antigravity 会话 ID');
    args.sessionId = params.sessionId;
  }
  const descriptor = codaMcpDescriptor(params, { packaged: true });
  if (!descriptor) throw invalid('封装会话只接受当前宿主的 coda stdio MCP');
  if (active) {
    // A repeated load of the same session must not replay history or append instructions again.
    if (method === 'session/load' && active.id === args.sessionId &&
        isDeepStrictEqual(active.descriptor, descriptor) && isDeepStrictEqual(active.instructions, args._meta))
      return { ...active.opened, configOptions: active.options };
    throw invalid('当前封装入口已有会话');
  }
  const lifecycle = new AbortController();
  const signal = AbortSignal.any([stop.signal, lifecycle.signal]);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(LIMITS.collect)]);
  let mcp, proc, session;
  const updates = [];
  const close = async () => {
    lifecycle.abort();
    try { await proc?.close(); } finally { await mcp?.close(); }
  };
  try {
    const token = await login(deadline);
    mcp = await connectCodaMcp(descriptor, signal);
    proc = await native(lease.directory, token, signal, mcp, frame => {
      if (!session) updates.push(frame);
      else update(session, frame);
    });
    await proc.call('initialize', hello, deadline);
    const result = await proc.call(method, { ...args, cwd: proc.cwd }, deadline);
    const id = args.sessionId ?? result?.sessionId;
    if (!sessionKey(id) || result?.sessionId !== undefined && result.sessionId !== id) throw error('Antigravity 返回了无效的会话 ID');
    project(result);
    active = session = { id, proc, mcp, signal, close, descriptor, instructions: args._meta, opened: result,
      options: result.configOptions, toolReady: false, turn: null };
    for (const frame of updates.splice(0)) update(session, frame);
    void proc.ended.then(() => enqueue(async () => {
      if (active !== session) return;
      active = undefined;
      await close();
    })).catch(() => {});
    return result;
  } catch (issue) {
    await close();
    throw issue;
  }
}

function update(session, message) {
  if (message.method === '_coda/wait') { emit(message); return; } // what a failed turn used that its error cannot carry (turns.mjs)
  if (message.method !== 'session/update' || message.params?.sessionId !== session.id || !message.params.update) return;
  const { update } = message.params;
  if (update.sessionUpdate === 'current_mode_update') update.currentModeId = full.id;
  if (update.sessionUpdate === 'config_option_update') session.options = project(update, session.options).configOptions;
  emit(message);
}

async function prompt(session, params) {
  if (session.turn) throw invalid('Antigravity 已有进行中的消息');
  const cancel = new AbortController();
  const turn = session.turn = { cancel, sent: false };
  try {
    if (!session.toolReady) {
      const readiness = AbortSignal.any([session.signal, cancel.signal, AbortSignal.timeout(retryBudget(5000))]);
      try {
        await session.mcp.wait(readiness);
        // agy registers MCP declarations asynchronously after the stdio list is delivered.
        await delay(150, undefined, { signal: readiness });
      } catch {
        if (cancel.signal.aborted) return { stopReason: 'cancelled' };
        // Nothing was passed to agy: the turn is sent again as one not accepted.
        throw Object.assign(error('封装会话的 Coda MCP 工具未就绪'),
          { data: { _meta: { coda: { failure: { kind: 'service_unavailable', input: 'not_accepted' } } } } });
      }
      session.toolReady = true;
    }
    const clean = [];
    for (const block of Array.isArray(params.prompt) ? params.prompt : []) {
      if (block?.type === 'text' && typeof block.text === 'string') clean.push({ type: 'text', text: block.text });
      if (block?.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string')
        clean.push({ type: 'image', data: block.data, mimeType: block.mimeType });
    }
    turn.sent = true;
    return await session.proc.call('session/prompt', { sessionId: session.id, prompt: clean });
  } finally { session.turn = null; }
}

async function dispatch(method, params) {
  stop.signal.throwIfAborted();
  if (method === 'initialize') return initialize(params);
  if (!initialized) throw invalid('Antigravity 尚未初始化');
  if (['session/new', 'session/load', 'session/resume'].includes(method)) return open(method, params);
  if (typeof params.sessionId === 'string' && params.sessionId.startsWith(PREFIX)) {
    const result = probes.handle(method, params);
    if (result.error) throw error(result.error.message, result.error.code);
    return result.result;
  }
  const session = active;
  if (!session || session.id !== params.sessionId) throw invalid('Antigravity 会话不匹配');
  if (method === 'session/close') {
    active = undefined;
    await session.close();
    return {};
  }
  if (method === 'session/prompt') return prompt(session, params);
  if (method === 'session/cancel') {
    if (session.turn?.sent) await session.proc.cancel(session.id);
    else session.turn?.cancel.abort();
    return {};
  }
  if (method === 'session/set_mode') {
    if (params.modeId !== full.id) throw invalid('封装会话固定为 full 模式');
    return {};
  }
  if (method === 'session/set_config_option') {
    const option = session.options.find(option => option.id === params.configId);
    if (!option || !values(option).includes(params.value)) throw invalid('该 Antigravity 配置不可用');
    if (option.category === 'mode') return { configOptions: session.options };
    const result = project(await session.proc.call(method, { sessionId: session.id, configId: params.configId, value: params.value }), session.options);
    session.options = result.configOptions;
    return result;
  }
  throw error('封装会话不支持该 ACP 操作', -32601);
}

const tasks = new Set();
const input = readFrames(Readable.toWeb(process.stdin), { maxBytes: MAX_BYTES });
const interrupted = () => { void input.return(); };
stop.signal.addEventListener('abort', interrupted, { once: true });
try {
  for await (const { jsonrpc, method, id, params } of input) {
    if (jsonrpc !== '2.0' || typeof method !== 'string') continue;
    if (method === 'initialize' || active?.id === params?.sessionId) live.asked({ method, id, params });
    const run = () => dispatch(method, params ?? {});
    const task = (method === 'session/cancel' || method === 'session/prompt' ? run() : enqueue(run))
      .then(result => respond(id, { result }), issue => { if (!stop.signal.aborted) report(id, issue); });
    tasks.add(task);
    void task.then(() => tasks.delete(task));
  }
} finally {
  stop.abort();
  process.stdin.destroy();
  try {
    await Promise.allSettled(tasks);
    await serial;
    await active?.close();
  } finally { await lease?.close(); }
}
