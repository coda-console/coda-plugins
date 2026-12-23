import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, rm, rmdir, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeSession, retryBudget, UNREADY } from './agent/session.mjs';
import { followCatalog } from './agent/catalog.mjs';
import { registerRuntime } from './isolated-runtime.mjs';
import { layerUnready } from './agent/layer.mjs';
import { forgetSandbox, linuxNative } from './agent/linux.mjs';
import { lendIsolation } from './agent/policy.mjs';

const KIND = 'claude/friend-runtime@1';
const BRIDGE = 'friends/agent-bridge@1';
const ENTRY = fileURLToPath(new URL('./agent/entry.mjs', import.meta.url));
const id = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const MAX_MCP_BYTES = 1024 * 1024;
// Claude Code gives a server up once its start or its tool list fails. These requests change nothing on the controller, so one
// that meets a failure that may pass (the link, a gateway not up yet) is tried again for a while; a tool call never is, it may have run.
const STARTUP = new Set(['initialize', 'notifications/initialized', 'tools/list']);
const PASSING = new Set([502, 503, 504]);
const rpcMethod = body => { try { return JSON.parse(body).method; } catch { return undefined; } };
// Whether the controller's answer (JSON, or the events of a stream) is a JSON-RPC refusal of the method (-32601).
const refusal = body => {
  const messages = [];
  try { messages.push(JSON.parse(body)); } catch {
    for (const line of body.split('\n')) if (line.startsWith('data:')) try { messages.push(JSON.parse(line.slice(5))); } catch {}
  }
  return messages.some(message => message?.error?.code === -32601);
};
const mcpNames = names => [...new Set(Array.isArray(names) ? names : [])]
  .filter(name => typeof name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(name) && !['workspace', 'controller'].includes(name)).slice(0, 32);

let dispose;

// `systemRunner`: forgetSandbox's, for tests.
export async function activate(coda, { systemRunner } = {}) {
  const sessions = new Map();
  // Core's last sandbox snapshot.
  let sandboxes = [];
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const { id: runtime } = await coda.put({ kind: KIND, key: 'local' }, { spec: {} });
  // entry.mjs has no sandbox.
  async function refuseUnsandboxed() {
    if (lendIsolation(await coda.settings.get()) === 'nocturne')
      throw fail('conflict', '出借机的出借隔离方式为「Nocturne 系统沙箱」，旧的好友借用入口不经过沙箱，已拒绝打开');
  }
  const installed = await coda.stream(KIND, 'session', async (request, { caller, signal }) => {
    if (caller.plugin !== 'friends' || caller.friend) throw fail('forbidden', 'Claude 借用只接本机好友插件');
    const url = new URL(request.url);
    const connection = url.searchParams.get('connection');
    if (!id.test(connection)) throw fail('invalid_input', 'Claude 借用连接无效');
    if (request.method === 'POST') {
      const run = sessions.get(connection);
      if (!run || run.signal.aborted) throw fail('not_found', 'Claude 借用会话已断开');
      const frames = coda.frames.read(request.body);
      try {
        const { value, done } = await frames.next();
        if (done || value.jsonrpc !== '2.0' || !(await frames.next()).done)
          throw fail('invalid_input', '写入 Claude 须含一条 ACP 消息');
        run.signal.throwIfAborted();
        if (value.method === 'session/new' || value.method === 'session/load') {
          await refuseUnsandboxed();
          run.names = new Set(negotiate(value));
        }
        await run.child.stdin.write(JSON.stringify(value) + '\n');
      } finally { await frames.return(); }
      return new Response(null, { status: 204 });
    }
    await refuseUnsandboxed();
    const grant = url.searchParams.get('grant'), participant = url.searchParams.get('participant');
    const bridge = url.searchParams.get('bridge');
    if (!id.test(grant) || !id.test(participant) || !id.test(bridge) || sessions.has(connection))
      throw fail('invalid_input', 'Claude 借用参数无效或已连接');
    const stop = new AbortController(), live = AbortSignal.any([signal, stop.signal]);
    const run = { signal: live, names: new Set() };
    const directory = join(coda.plugin.state, 'friend-sessions', grant, participant);
    if ([...sessions.values()].some(active => active.directory === directory)) throw fail('conflict', '该好友会话已在运行');
    run.directory = directory;
    sessions.set(connection, run);
    try {
      await launch(coda, run, directory, async ({ method, headers, body, server }, callSignal) => {
        const search = '?' + new URLSearchParams({ connection });
        return coda.openStream({ kind: BRIDGE, id: bridge }, 'mcp-local', {
          method: 'POST', search, signal: AbortSignal.any([live, callSignal]),
          body: JSON.stringify({ method, headers, body, ...(server ? { server } : {}) }),
        });
      });
    } catch (error) {
      sessions.delete(connection);
      run.router?.close();
      run.child?.kill();
      if (!run.child) await rmdir(directory).catch(() => {});
      throw error;
    }
    const release = () => {
      if (sessions.get(connection) === run) sessions.delete(connection);
      run.router.close();
      run.child.kill();
    };
    live.addEventListener('abort', release, { once: true });
    run.child.stderr.resume();
    run.child.exited.finally(() => {
      stop.abort();
      // Catalog probes have no conversation or project files. Remove their empty scratch directory.
      if (![...sessions.values()].some(active => active.directory === directory)) void rmdir(directory).catch(() => {});
    }).catch(() => {});
    // ACP output goes through the existing authenticated read stream.
    const output = coda.frames.read(Readable.toWeb(run.child.stdout));
    async function* messages() {
      yield { ready: true };
      for await (const value of output) yield refusedAsSuch(value, run.router.trouble);
    }
    return new Response(coda.frames.write(messages(), { heartbeatMs: 15_000 }), { headers: { 'content-type': 'application/x-ndjson' } });
  });
  async function remove(directory) {
    const exists = await stat(directory).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!exists) return;
    if (linuxNative()) await forgetSandbox(directory, sandboxes, systemRunner).catch(() => { throw fail('service_unavailable', '无法清理 Nocturne 里的 Claude 会话'); });
    // Forget pre-upgrade SDK history first. The private layout is entirely inside directory.
    const child = await coda.spawn(process.execPath, [ENTRY, '--forget-isolated'], { cwd: directory });
    child.stdout.resume();
    child.stderr.resume();
    const { code } = await child.exited;
    if (code !== 0) throw fail('service_unavailable', '无法清理 Claude 原生会话');
    await rm(directory, { recursive: true, force: true });
  }
  const cleanup = await coda.handle(KIND, 'forget', async ({ grant }, { caller }) => {
    if (caller.plugin !== 'friends' || caller.friend || !id.test(grant)) throw fail('forbidden', '无权清理 Claude 借用会话');
    const root = join(coda.plugin.state, 'friend-sessions', grant);
    const participants = await readdir(root, { withFileTypes: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    for (const entry of participants) if (entry.isDirectory() && id.test(entry.name)) await remove(join(root, entry.name));
    await rm(root, { recursive: true, force: true });
    return {};
  });
  // The public model catalog the lending catalog was made with, followed to have it made again when that changes.
  let followed;
  const isolated = await registerRuntime(coda, {
    agent: 'claude-sdk', title: 'Claude SDK',
    remove,
    discoverCatalog: signal => discoverCatalog(coda.plugin.state, signal, followed.madeOf),
    watch(changed) {
      followed = followCatalog(coda.plugin.state, changed);
      return followed.stop;
    },
    offered(candidates) { sandboxes = candidates; },
    probeLayer: (candidates, signal) => layerUnready(candidates, signal, { ...process.env, CODA_PLUGIN_STATE: coda.plugin.state }),
  });
  dispose = () => { installed.dispose(); cleanup.dispose(); return isolated(); };
  return runtime;
}

export function deactivate() {
  const closed = dispose?.();
  dispose = undefined;
  return closed;
}

function modelCatalog(session) {
  const models = session.models.filter(({ id }) => [...id].length <= 200)
    .map(({ id, name, efforts }) => ({ id, name: [...name].slice(0, 200).join(''),
      efforts: efforts.map(effort => ({ id: effort, name: effort })) }));
  const preferred = session.models[0]?.id;
  return { models, defaultModel: models.some(model => model.id === preferred) ? preferred : '' };
}

async function discoverCatalog(state, stop, madeOf) {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const signal = AbortSignal.any([stop, AbortSignal.timeout(15_000)]);
  signal.throwIfAborted();
  const directory = await mkdtemp(join(state, 'model-catalog-'));
  const session = new ClaudeSession({ sdk, env: { ...process.env, CODA_PLUGIN_STATE: state },
    borrowed: { directory, isolated: { signal, suspend() {} } } });
  const abort = () => { void session.close().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    let catalog;
    try {
      signal.throwIfAborted();
      await session.open({ cwd: directory });
      catalog = { ...modelCatalog(session), partial: session.catalogMissed };
      if (session.catalog) madeOf(session.catalog);
    } catch {
      catalog = { models: [], failed: true };
    }
    return { ...catalog, credentials: session.credentials ?? 'error' };
  } finally {
    signal.removeEventListener('abort', abort);
    try { await session.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}

// `isolation`: the session's (session.mjs), as this process was given it unless a test says.
export async function openIsolated({ directory, layout, signal, stop, forward, idle, layer, isolation }, state) {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const input = new TransformStream(), output = new TransformStream();
  const writer = input.writable.getWriter(), reader = output.readable.getReader(), pending = new Set();
  const done = Promise.withResolvers();
  // The session ended by itself (`ending`, its error) while requests were in flight: the link is stopped once their answers (a
  // refusal, as the session says why it ended) have been given out, or after a second if they never are.
  let ending, grace;
  const ended = error => {
    if (!pending.size || signal.aborted) return stop.abort(error);
    ending = { error };
    grace = setTimeout(() => stop.abort(error), 1000).unref();
  };
  const router = await loopback(name => session.borrowed.names?.includes(name), async ({ server, ...request }, callSignal) =>
    Response.json(await forward({ ...request, ...(server ? { server } : {}) }, callSignal)),
  () => session.advanceIsolated());
  const session = new ClaudeSession({ sdk, env: { ...process.env, CODA_PLUGIN_STATE: state },
    isolation, layout, borrowed: { directory, probeRoot: true, server: { type: 'http', url: router.url }, trouble: router.trouble, layer,
      // The project machine's facts come with a provider's handshake, straight from the controller: never a server of Claude's.
      async initializeProvider(server, params) {
        const body = JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'initialize', params });
        const response = await forward({ method: 'POST', server, headers: { 'content-type': 'application/json' }, body },
          AbortSignal.any([signal, AbortSignal.timeout(retryBudget(process.env, 5000))]));
        if (response.status === 200) return JSON.parse(response.body).result;
      }, isolated: {
      signal,
      settled: () => idle() && pending.size === 0 && router.idle(),
      suspend: router.suspend, resume: router.resume,
    } }, onEnded: ended });
  const connection = session.connect({ readable: input.readable, writable: output.writable });
  const release = () => {
    clearTimeout(grace);
    router.close();
    void writer.abort().catch(() => {});
    void reader.cancel().catch(() => {});
    session.close().then(done.resolve, done.reject);
  };
  signal.addEventListener('abort', release, { once: true });
  if (signal.aborted) release();
  connection.closed.then(() => stop.abort(), error => stop.abort(error));
  async function* messages() {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      yield value;
    }
  }
  return { output: messages(), done: done.promise,
    emitted(value) {
      if (value.method || !pending.delete(value.id)) return;
      if (ending && !pending.size) stop.abort(ending.error);
      else session.advanceIsolated();
    },
    async send(value) {
      if (value.method === 'session/load' && !id.test(value.params?.sessionId))
        throw Object.assign(new Error('Claude 会话标识无效'), { rpcCode: -32602 });
      if (value.method && value.id !== undefined) {
        if (pending.size >= 64) throw Object.assign(new Error('等待执行的 ACP 请求过多'), { rpcCode: -32000 });
        pending.add(value.id);
      }
      if (value.method === 'session/new' || value.method === 'session/load') negotiate(value);
      await writer.write(value);
    },
  };
}

// The entry's servers not up in time are the controller's refusal where the loopback has met one: it may have met it after the
// entry was last told.
function refusedAsSuch(value, trouble) {
  const { error } = value;
  if (!error?.message?.startsWith(UNREADY) || (error.data?.code ?? error.data?._meta?.coda?.failure?.kind) !== 'service_unavailable') return value;
  const name = [...trouble].find(([, state]) => state === 'refused')?.[0];
  return name ? { ...value, error: { code: error.code, message: `主控拒绝了 MCP 服务 ${name}` } } : value;
}

function negotiate(value) {
  const meta = value.params?._meta;
  const names = mcpNames(meta?.coda?.friendMcpNames);
  if (Array.isArray(meta?.coda?.friendMcpNames)) {
    const offered = meta.coda.friendMcpNames.includes('workspace') ? ['workspace', ...names] : names;
    value.params = { ...value.params, _meta: { ...meta, coda: { ...meta.coda, friendMcpNames: offered } } };
  }
  return names;
}

async function launch(coda, run, directory, forward) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  run.router = await loopback(name => run.names.has(name), forward);
  run.signal.throwIfAborted();
  run.child = await coda.spawn(process.execPath, [ENTRY], {
    cwd: directory, env: { CODA_CLAUDE_FRIEND_MCP: run.router.url },
  });
  run.signal.throwIfAborted();
}

async function loopback(hasServer, forward, settled) {
  const path = '/' + randomUUID();
  let lease = new AbortController();
  // What the last startup request of each server (`controller` at the root) met: the controller's refusal (`refused`), or a
  // passing failure still there once its tries were spent (`unavailable`); nothing once one went through.
  const trouble = new Map();
  // The entry of a Friends stream's session runs in a process of its own: it is told at `?trouble` (which no server's route is)
  // what was met so far, as one `{ snapshot }` line however little, then each change as it comes, one `{ name, state }` line
  // each (`state` null: nothing).
  const watchers = new Set();
  const tell = (name, state) => { for (const watcher of watchers) watcher.write(JSON.stringify({ name, state }) + '\n'); };
  const busy = new Set();
  const server = createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === path + '?trouble') {
      response.writeHead(200, { 'content-type': 'application/x-ndjson' });
      response.write(JSON.stringify({ snapshot: Object.fromEntries(trouble) }) + '\n');
      watchers.add(response);
      return response.once('close', () => watchers.delete(response));
    }
    const name = request.url?.startsWith(path + '/') ? request.url.slice(path.length + 1) : null;
    if (!(request.url === path || hasServer(name)) || !['POST', 'GET', 'DELETE'].includes(request.method)) return response.writeHead(404).end();
    if (lease.signal.aborted) return response.writeHead(503).end();
    const stop = new AbortController();
    const signal = AbortSignal.any([lease.signal, stop.signal]);
    busy.add(response);
    response.once('close', () => { stop.abort(); busy.delete(response); settled?.(); });
    try {
      const parts = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_MCP_BYTES) return response.writeHead(413).end();
        parts.push(chunk);
      }
      const headers = Object.fromEntries(['mcp-session-id', 'mcp-protocol-version', 'last-event-id']
        .filter(name => typeof request.headers[name] === 'string').map(name => [name, request.headers[name]]));
      signal.throwIfAborted();
      const body = Buffer.concat(parts).toString('utf8');
      const startup = request.method === 'POST' && STARTUP.has(rpcMethod(body));
      // One deadline holds all the tries: a try in flight and the waits between them end with it.
      const deadline = startup ? AbortSignal.any([signal, AbortSignal.timeout(retryBudget(process.env, 5000))]) : signal;
      let result;
      for (let wait = 100; ; wait *= 2) {
        try {
          const upstream = await forward({ method: request.method, headers, body, server: name }, deadline);
          if (!upstream.ok) throw new Error('好友流拒绝了 MCP 请求');
          result = await upstream.json();
          if (!Number.isInteger(result.status) || result.status < 200 || result.status > 599 || typeof result.body !== 'string')
            throw new Error('无效的主控 MCP 回应');
          if (!startup || !PASSING.has(result.status)) break;
        } catch (error) {
          if (!startup || signal.aborted) throw error;
          result = error;
        }
        await delay(wait, undefined, { signal: deadline }).catch(() => {});
        if (deadline.aborted) break;
      }
      signal.throwIfAborted();
      if (startup) {
        const passing = result instanceof Error || PASSING.has(result.status);
        const state = passing ? 'unavailable' : result.status === 200 && refusal(result.body) ? 'refused' : null;
        if (state) trouble.set(name ?? 'controller', state); else trouble.delete(name ?? 'controller');
        tell(name ?? 'controller', state);
        if (result instanceof Error) throw result;
        // The last failure's status alone: Claude Code puts what it is told into its own error.
        if (passing) return response.writeHead(result.status).end();
      }
      const incoming = Object.fromEntries(['content-type', 'mcp-session-id', 'mcp-protocol-version', 'allow'].filter(name =>
        typeof result.headers?.[name] === 'string').map(name => [name, result.headers[name]]));
      response.writeHead(result.status, incoming).end(result.body);
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end('主控 MCP 已断开');
    }
  });
  server.requestTimeout = 0;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  function suspend() { lease.abort(); server.closeAllConnections(); }
  return { url: 'http://127.0.0.1:' + server.address().port + path, trouble,
    idle: () => busy.size === 0, suspend, resume() { lease = new AbortController(); },
    close() { suspend(); server.close(); } };
}
