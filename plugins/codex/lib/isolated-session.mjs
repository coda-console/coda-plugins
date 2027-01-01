import { randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { projectContext } from '../agent/project-context.mjs';
import { networkEnv } from '../agent/isolated-config.mjs';

const ENTRY = fileURLToPath(new URL('../agent/isolated-entry.mjs', import.meta.url));
export const FRAME_BYTES = 2 * 1024 * 1024, MCP_BYTES = 1024 * 1024;
// A Codex session (thread) ID: a string that is a UUID, which also names its files, so nothing else is taken for one (nor
// converted to one, as an array of one is).
const SESSION_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
export const isSessionId = id => typeof id === 'string' && SESSION_ID.test(id);
export const SESSION_OPEN = new Set(['session/new', 'session/load', 'session/resume']);
export const SEALED_METHODS = new Set(['initialize', ...SESSION_OPEN, 'session/prompt', 'session/cancel', 'session/set_mode',
  'session/set_config_option', 'session/set_model', 'session/close', 'session/list', '_coda/wait/stop', '_session/steering']);
const adapterEnv = ['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'CODEX_HOME', 'OPENAI_API_KEY', 'CODA_PLUGIN_STATE',
  'CODA_PLUGIN_SETTINGS', 'CODA_MODEL_PROVIDERS', 'NODE_USE_ENV_PROXY', 'CODA_MCP_DISCOVERY_TIMEOUT_MS', ...networkEnv];

function negotiate(names) {
  // Core's workspace server runs on the project machine, outside the isolated CLI.
  return [...new Set(Array.isArray(names) ? names : [])]
    .filter(name => typeof name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(name) && name !== 'controller').slice(0, 32);
}

const mcpMethods = new Set(['initialize', 'ping', 'notifications/initialized', 'notifications/cancelled', 'tools/list', 'tools/call']);

// The native CLI gives a required MCP server up for good once its start or its tool list fails. Those requests change nothing on the
// project machine, so one that meets a failure that may pass (the link, a gateway not up yet) is tried again for a while; a tool
// call never is, it may have run.
const STARTUP = new Set(['initialize', 'notifications/initialized', 'tools/list']);
export const PASSING = new Set([502, 503, 504]);
const retryBudget = () => {
  const ms = Number.parseInt(process.env.CODA_MCP_RETRY_BUDGET_MS ?? '', 10);
  return ms >= 0 ? ms : 5_000;
};

// One deadline holds all the tries: a try in flight and the waits between them end with it, with the caller's connection, or with the
// session open (`owner`) the request came in under. The last failure's status is the answer once the budget is spent, without its body
// (the native CLI puts what it is told into its own error, and a server's words are not for it); and it is that open's (not whichever
// is under way by then) that the service it was for is recorded as given up on. So it is too once a try has met a failure that may pass
// (`passing`) and the caller goes before the budget is spent: the caller's own deadline has cut the tries short. Until it has an answer
// that is no such failure, it counts in the open's `retrying` for its service, which the open's answer may come before it gives up.
async function forwarded(forward, request, method, stop, owner) {
  if (!STARTUP.has(method)) return forward(request, stop.signal);
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(retryBudget()), ...owner ? [owner.ended.signal] : []]);
  const retrying = owner?.retrying, count = by => retrying?.set(request.server, (retrying.get(request.server) ?? 0) + by);
  let last, passing = false;
  const passed = () => { if (!passing) count(1); passing = true; };
  for (let wait = 100; !signal.aborted; wait *= 2) {
    try {
      last = await forward(request, signal);
      if (!PASSING.has(last.status)) {
        if (passing) count(-1);
        return last;
      }
      passed();
    } catch (error) {
      if (stop.signal.aborted) break;
      if (!signal.aborted) passed();
      last = error;
    }
    await delay(wait, undefined, { signal }).catch(() => {});
  }
  if ((passing || !stop.signal.aborted) && !owner?.ended.signal.aborted) owner?.exhausted.add(request.server);
  stop.signal.throwIfAborted();
  if (last instanceof Error) throw last;
  return { status: last.status, body: '' };
}

async function router(names, forward, opening) {
  const path = '/' + randomUUID() + '/';
  const server = createServer(async (request, response) => {
    const owner = opening();
    if (request.method === 'GET' && request.url === path) return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([...names]));
    const name = request.url?.startsWith(path) && request.url.slice(path.length);
    if (!names.has(name)) return response.writeHead(404).end();
    if (request.method !== 'POST') return response.writeHead(405, { allow: 'POST' }).end();
    const stop = new AbortController();
    response.on('close', () => stop.abort());
    try {
      const parts = [];
      let bytes = 0;
      for await (const part of request) {
        bytes += part.length;
        if (bytes > MCP_BYTES) return response.writeHead(413).end();
        parts.push(part);
      }
      const body = Buffer.concat(parts).toString('utf8');
      const { id, method } = JSON.parse(body);
      if (!mcpMethods.has(method)) return response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: '隔离 MCP 只提供工具' } }));
      const headers = Object.fromEntries(['mcp-session-id', 'mcp-protocol-version', 'last-event-id']
        .filter(key => typeof request.headers[key] === 'string').map(key => [key, request.headers[key]]));
      const result = await forwarded(forward, { method: 'POST', server: name, headers, body }, method, stop, owner);
      stop.signal.throwIfAborted();
      const safe = Object.fromEntries(['content-type', 'mcp-session-id', 'mcp-protocol-version', 'allow']
        .filter(key => typeof result.headers?.[key] === 'string').map(key => [key, result.headers[key]]));
      response.writeHead(result.status, safe).end(result.body);
    } catch {
      if (!response.destroyed) response.writeHead(502).end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: 'http://127.0.0.1:' + server.address().port + path,
    close() { server.close(); server.closeAllConnections(); } };
}

async function stopGroup(child) {
  function signalGroup(signal) {
    try { process.kill(-child.pid, signal); return true; }
    catch (error) {
      if (error.code === 'ESRCH') return false;
      // Darwin can report EPERM for an exiting group. Keep treating it as live until ESRCH.
      if (error.code === 'EPERM') return true;
      throw error;
    }
  }
  signalGroup('SIGKILL');
  const deadline = new AbortController();
  try {
    await Promise.race([child.exited, delay(2_000, null, { signal: deadline.signal }).then(() => {
      throw new Error('Codex 隔离进程没有退出');
    })]);
  } finally { deadline.abort(); }
  const until = Date.now() + 2_000;
  while (signalGroup(0)) {
    if (Date.now() >= until) throw new Error('Codex 隔离进程组仍在运行');
    await delay(20);
  }
}

export async function openIsolated(coda, { directory, signal, stop, forward }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await realpath(directory), cwd = join(root, 'workspace');
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  // The session open under way: its request ID, the services the router gave up on during it (a startup request of theirs went
  // unanswered), how many startup requests of each are still being tried after a failure that may pass (`retrying`), and its end, which also ends the startup requests still being tried for it. Opens go one at a time, so the services
  // negotiated and the failures seen are those of that open alone; a request is its open's from the moment it comes in.
  let opening = null, providers;
  const finish = () => {
    const open = opening;
    opening = null;
    open?.ended.abort(new Error('开会话已有应答'));
    return open;
  };
  const names = new Set(), bridge = await router(names, forward, () => opening);
  let child;
  try {
    signal.throwIfAborted();
    // Only the Node adapter reads the host login, account bridge and model-service settings.
    const env = Object.fromEntries(adapterEnv.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
    child = await coda.spawn(process.execPath, [ENTRY, root, bridge.url], { cwd, env });
  } catch (error) {
    bridge.close();
    throw error;
  }
  child.stderr.resume();
  child.stdin.on('error', error => stop.abort(error));
  const done = (async () => {
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    finish();
    bridge.close();
    child.stdin.destroy();
    await stopGroup(child);
  })();
  done.catch(() => {});
  const write = value => new Promise((resolve, reject) =>
    child.stdin.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve()));
  async function* output() {
    for await (const value of coda.frames.read(Readable.toWeb(child.stdout), { maxBytes: FRAME_BYTES })) {
      if (value.method && Object.hasOwn(value, 'id')) {
        await write({ jsonrpc: '2.0', id: value.id, error: { code: -32601, message: '隔离 Codex 只通过反向 MCP 调用工具' } });
      } else if (value.params?.update?.sessionUpdate !== 'available_commands_update') {
        const answered = !value.method && opening?.id === value.id && finish();
        // An open the host may try again: the router gave up on the services, and the failure is the services' own (the adapter marks
        // what the native CLI or the historical discovery says of them). A sign-in, a refusal, bad parameters, or an error that says
        // what it is by its own data is not this, whatever the router saw.
        const marked = value.error?.data?._meta?.coda?.mcpUnavailable;
        const failed = name => answered.exhausted.has(name) || answered.retrying.get(name) > 0;
        const services = answered && (answered.exhausted.size > 0 || [...answered.retrying.keys()].some(failed))
          && value.error?.code === -32603 && Array.isArray(marked?.servers) && marked.servers.every(failed);
        yield services ? { ...value, error: { ...value.error, data: { code: 'service_unavailable', effects: 'none' } } } : value;
      }
    }
    signal.throwIfAborted();
    throw new Error('隔离 Codex 已停止输出');
  }
  return { done, output: output(), async send(value) {
    signal.throwIfAborted();
    const { method, id, params } = value;
    const invalid = (rpcCode, message) => Object.assign(new Error(message), { rpcCode });
    if (!SEALED_METHODS.has(method)) throw invalid(-32601, '隔离 Codex 不支持该方法');
    if (Object.hasOwn(params ?? {}, 'sessionId') && !isSessionId(params.sessionId))
      throw invalid(-32602, 'Codex 会话标识无效');
    if (SESSION_OPEN.has(method)) {
      // Without a request ID it is no request: nothing answers it, and nothing waits on it.
      if (typeof id !== 'string' && typeof id !== 'number') return;
      while (opening) await once(opening.ended.signal, 'abort');
      signal.throwIfAborted();
      opening = { id, exhausted: new Set(), retrying: new Map(), ended: new AbortController() };
      names.clear();
      for (const name of negotiate(params?._meta?.coda?.friendMcpNames)) names.add(name);
      const context = await projectContext(params?._meta?.coda?.providerMcpNames ?? providers, async (server, params) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params });
        const response = await forward({ method: 'POST', server, headers: { 'content-type': 'application/json' }, body },
          AbortSignal.any([signal, AbortSignal.timeout(retryBudget())]));
        if (response.status === 200) return JSON.parse(response.body).result;
      });
      value = { jsonrpc: '2.0', id, method, params: { cwd, mcpServers: [], projectContext: context, sessionId: params?.sessionId, systemPrompt: params?.systemPrompt,
        _meta: params?._meta?.['coda/sessionInstructions'] ? { 'coda/sessionInstructions': params._meta['coda/sessionInstructions'] } : undefined } };
    } else if (method === 'initialize') {
      providers = params?._meta?.coda?.providerMcpNames;
      // Of what Coda can do only this reaches the entry: that it takes usage as a turn goes.
      const liveUsage = params?.clientCapabilities?._meta?.coda?.liveUsage;
      value = { jsonrpc: '2.0', id, method, params: { protocolVersion: params?.protocolVersion, clientInfo: params?.clientInfo,
        ...(liveUsage && { clientCapabilities: { _meta: { coda: { liveUsage } } } }) } };
    } else if (method === 'session/list') {
      value = { jsonrpc: '2.0', id, method, params: { cwd, cursor: params?.cursor } };
    } else if (method === '_session/steering') {
      // Only session/prompt can open a new metered turn in Core.
      value = { ...value, params: { ...params, _meta: { steering: { idleBehavior: 'promptRequired' } } } };
    }
    await write(value);
  } };
}
