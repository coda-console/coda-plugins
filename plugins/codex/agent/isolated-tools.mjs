import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isSessionId } from '../lib/isolated-session.mjs';
import { readLines } from './lines.mjs';

// The project machine may grow the `workspace__` tools of its workspace service between a session and its resume: new tools, and
// optional parameters on the ones saved (its description may be reworded). Everything else, including every named MCP service
// whatever its tool names, must be what was saved, so nothing is revoked or narrowed.
const growsWorkspace = (server, tool) => server === 'workspace' && tool.name.startsWith('workspace__');
function sameTool(saved, now, server) {
  if (!growsWorkspace(server, saved)) return isDeepStrictEqual(saved, now);
  const { description: _, inputSchema: before = {}, ...rest } = saved, { description: __, inputSchema: after = {}, ...current } = now;
  const { properties: oldProperties = {}, required: oldRequired = [], ...oldSchema } = before;
  const { properties: newProperties = {}, required: newRequired = [], ...newSchema } = after;
  return isDeepStrictEqual(rest, current) && isDeepStrictEqual(oldSchema, newSchema)
    && isDeepStrictEqual([...oldRequired].sort(), [...newRequired].sort())
    && Object.entries(oldProperties).every(([name, schema]) => isDeepStrictEqual(schema, newProperties[name]));
}
const byName = list => new Map(list.map(item => [item.name, item]));
function resumable(saved, specs) {
  const now = byName(specs), before = byName(saved);
  return [...before.keys()].every(name => now.has(name)) && specs.every(spec => {
    const old = before.get(spec.name), was = byName(old?.tools ?? []), has = byName(spec.tools);
    return (!old || isDeepStrictEqual({ ...old, tools: 0 }, { ...spec, tools: 0 }))
      && [...was.keys()].every(name => has.has(name))
      && spec.tools.every(tool => was.has(tool.name) ? sameTool(was.get(tool.name), tool, spec.description) : growsWorkspace(spec.description, tool));
  });
}

// How long a tool call may take: Coda's own tools run remote commands of up to 10 minutes.
const CALL_TIMEOUT = 15 * 60_000;

// The tools a server lists, each with the `send` that calls it.
async function listTools(send, signal) {
  const tools = [];
  let cursor;
  for (let page = 0; page < 8; page++) {
    const { value } = await send('tools/list', cursor ? { cursor } : {}, signal);
    for (const { name, description, inputSchema } of value.tools) {
      if (typeof name !== 'string' || !/^[0-9A-Za-z_-]{1,128}$/.test(name)) continue;
      tools.push({ spec: { type: 'function', name, description: description ?? '', inputSchema }, send });
    }
    cursor = value.nextCursor;
    if (!cursor) return tools;
  }
  throw new Error('反向 MCP 工具列表分页超过限制');
}

// Native MCP registration in 0.172.0 also exposes resource tools. Register the negotiated
// tool schemas through app-server's dynamic tool API and leave its MCP registry empty.
export function reverseTools(root, router) {
  async function discover(server, signal) {
    const url = router + server, headers = { 'content-type': 'application/json' };
    async function send(method, params, signal) {
      const id = method === 'notifications/initialized' ? undefined : randomUUID();
      const response = await fetch(url, { method: 'POST', headers, signal,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
      if (response.status === 202 && id === undefined) return;
      if (!response.ok) throw new Error('反向 MCP 请求失败');
      const message = await response.json();
      if (message.id !== id || !message.result) throw new Error('反向 MCP 请求没有结果');
      return { value: message.result, session: response.headers.get('mcp-session-id') };
    }
    const { value, session } = await send('initialize', { protocolVersion: '2025-03-26', capabilities: {},
      clientInfo: { name: 'coda-isolated-codex', version: '1' } }, signal);
    if (session) headers['mcp-session-id'] = session;
    headers['mcp-protocol-version'] = value.protocolVersion;
    await send('notifications/initialized', {}, signal);
    return listTools(send, signal);
  }
  return dynamicTools(root, async signal => {
    const names = await (await fetch(router, { signal })).json();
    names.sort();
    const servers = [];
    for (let i = 0; i < names.length; i += 8) {
      servers.push(...await Promise.all(names.slice(i, i + 8).map(async server => ({ server, tools: await discover(server, signal) }))));
    }
    return servers;
  });
}

// How long a stdio MCP server that is stopped has to end, once its input is closed and it is asked to, before it is killed.
const STOP_GRACE = 2_000;
// What a host's stdio MCP server inherits of this process's environment, as the MCP SDK has it; its own `env` adds to it.
const INHERITED = ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER'];
// A stdio MCP server the host gives a packaged session (ACP `McpServerStdio`), run outside Codex's sandbox as the host's own
// tool, in the session's directory. Its requests of the client are not served (a ping is answered). Once it exits, fails, its
// pipe breaks, its output ends or it is closed, it is over for good: what waits on it and whatever is sent after fails at once with why,
// and the process, if it still runs, is stopped: its input closed and SIGTERM, then SIGKILL once it outlives a grace period.
async function stdioServer({ name, command, args = [], env = [] }, cwd, signal) {
  const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], env: {
    ...Object.fromEntries(INHERITED.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])),
    ...Object.fromEntries(env.map(variable => [variable.name, variable.value])) } });
  const pending = new Map();
  let next = 0, ended = null, stopping = false;
  const stop = () => {
    if (stopping || child.exitCode !== null || child.signalCode !== null) return;
    stopping = true;
    child.stdin.end();
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE).unref();
    child.once('exit', () => clearTimeout(timer));
  };
  const end = error => {
    if (ended) return;
    ended = error;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
    stop();
  };
  const write = message => {
    if (!ended) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n', error => error && end(new Error(`MCP 服务 ${name} 的管道已断开`)));
  };
  child.stdin.on('error', () => end(new Error(`MCP 服务 ${name} 的管道已断开`)));
  child.once('error', error => end(new Error(`MCP 服务 ${name} 无法运行：${error.message}`)));
  child.once('exit', () => end(new Error(`MCP 服务 ${name} 已退出`)));
  readLines(child.stdout).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.method && Object.hasOwn(message, 'id'))
      return write({ id: message.id, ...message.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Method not found' } } });
    const waiter = pending.get(message?.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(String(message.error.message)));
    else waiter.resolve({ value: message.result });
  }).on('close', () => end(new Error(`MCP 服务 ${name} 的输出已关闭`)));
  function send(method, params, signal) {
    if (method.startsWith('notifications/')) return void write({ method, params });
    if (ended) return Promise.reject(ended);
    const id = ++next;
    return new Promise((resolve, reject) => {
      const abort = () => {
        pending.delete(id);
        write({ method: 'notifications/cancelled', params: { requestId: id } });
        reject(signal.reason);
      };
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
      const settle = then => value => { signal?.removeEventListener('abort', abort); then(value); };
      pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      write({ id, method, params });
    });
  }
  try {
    await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'coda-packaged-codex', version: '1' } }, signal);
  } catch (error) {
    end(error);
    throw new Error(`MCP 服务 ${name} 无法启动：${error.message}`);
  }
  send('notifications/initialized', {});
  return { name, send, close: () => end(new Error(`MCP 服务 ${name} 已关闭`)) };
}

// What a packaged session takes of the host's MCP services: stdio servers only, each named once; throws on anything else.
export function checkServers(list) {
  if (!Array.isArray(list) || list.some(server => typeof server?.command !== 'string' || server.type && server.type !== 'stdio'))
    throw new Error('封装 Codex 只接受宿主交来的 stdio MCP 服务');
  if (list.some(server => !/^[a-zA-Z0-9_-]{1,64}$/.test(server.name)) || new Set(list.map(server => server.name)).size !== list.length)
    throw new Error('MCP 服务名无效或重复');
  // As `stdioServer` takes them: arguments are strings, the environment ACP's `{ name, value }` strings.
  if (list.some(({ args = [], env = [] }) => !Array.isArray(args) || args.some(arg => typeof arg !== 'string')
    || !Array.isArray(env) || env.some(variable => typeof variable?.name !== 'string' || typeof variable.value !== 'string')))
    throw new Error('MCP 服务的 args 或 env 无效');
}

// The packaged session's tools: the stdio MCP servers the host gives as a session opens. The openings are one at a time (the
// entry holds the next until one is answered): each `stage`s a set of its own (checked before anything starts; one that fails
// to start stops those started before it), which its threads are opened with, their calls staged with it, while a thread
// `restored` meanwhile (the session open, resumed by codex-acp on an app-server restarted for a model service, whatever the
// opening names) goes on with the set kept, its calls taking effect at once; `settle` keeps it and
// those calls once the session opened, stopping the set before, or stops it if the opening failed, the set and the calls before
// untouched (a thread resumed before the opening failed goes on calling the services it had). `release` stops the set kept and forgets
// the tools of the session that closed, leaving an opening under way its own; `close` stops them all as the process ends.
export function stdioTools(root) {
  let staged = null, kept = null;
  const setOf = restored => restored ? kept : staged ?? kept;
  const tools = dynamicTools(root, async (signal, restored) => Promise.all((await setOf(restored)?.servers ?? [])
    .map(async server => ({ server: server.name, tools: await listTools(server.send, signal) }))),
  (commit, restored) => !restored && !!staged?.commits.push(commit));
  function start(list, cwd) {
    checkServers(list);
    const started = [];
    let stopped = false;
    const servers = (async () => {
      const signal = AbortSignal.timeout(10_000);
      try {
        for (const each of list) {
          if (stopped) break;
          started.push(await stdioServer(each, cwd, signal));
          if (stopped) started.at(-1).close();
        }
        return started;
      } catch (error) {
        for (const server of started) server.close();
        throw error;
      }
    })();
    servers.catch(() => {});
    return { servers, commits: [], close() { stopped = true; for (const server of started) server.close(); } };
  }
  return { ...tools,
    stage(list, cwd) { return staged = start(list, cwd); },
    settle(set, opened) {
      if (staged === set) staged = null;
      if (!opened) return set.close();
      for (const commit of set.commits.splice(0)) commit();
      if (kept !== set) kept?.close();
      kept = set;
    },
    release(threadId) {
      kept?.close();
      kept = null;
      tools.forget(threadId);
    },
    close() {
      for (const set of [staged, kept]) set?.close();
      staged = kept = null;
    },
  };
}

// The schemas of `servers` (`signal`, and whether the thread is `restored` → [{ server, tools }]) as one namespace a server, given
// on a thread's start and checked against what was given on its resume; and the calls Codex makes of them, sent on to their
// server. A thread's calls take effect as it opens, unless `defer` (told whether it is `restored` too) takes their commit to make later.
export function dynamicTools(root, servers, defer = () => false) {
  const registered = new Map();
  const manifests = join(root, 'tool-manifests');
  mkdirSync(manifests, { recursive: true, mode: 0o700 });

  async function prepare(restored) {
    const signal = AbortSignal.timeout(10_000);
    const calls = new Map(), specs = [];
    for (const { server, tools } of await servers(signal, restored)) {
      if (!tools.length) continue;
      const namespace = server.length <= 59 ? 'coda_' + server : 'codaLong_' + createHash('sha256').update(server).digest('hex').slice(0, 32);
      const sorted = tools.sort((a, b) => a.spec.name.localeCompare(b.spec.name));
      specs.push({ type: 'namespace', name: namespace, description: server, tools: sorted.map(tool => tool.spec) });
      for (const { spec, send } of sorted) calls.set(JSON.stringify([namespace, spec.name]), send);
    }
    return { specs, calls };
  }

  return {
    async thread(params, resume, request, restored = false) {
      // A thread's ID names its manifest: nothing else is read as one.
      if (resume && !isSessionId(params.threadId)) throw new Error('Codex 会话标识无效');
      const { specs, calls } = await prepare(restored);
      if (resume) {
        // The CLI restores the dynamic schemas from its transcript on resume. Require the same
        // negotiated contract before reopening so revoked tools cannot reappear from that transcript.
        const saved = JSON.parse(readFileSync(join(manifests, params.threadId + '.json'), 'utf8'));
        if (!resumable(saved, specs)) throw new Error('反向 MCP 工具列表已变更，无法恢复隔离会话');
      }
      const result = await request(resume ? params : { ...params, dynamicTools: specs });
      if (!resume) writeFileSync(join(manifests, result.thread.id + '.json'), JSON.stringify(specs), { mode: 0o600 });
      const commit = () => registered.set(result.thread.id, calls);
      if (!defer(commit, restored)) commit();
      return result;
    },
    forget(threadId) { registered.delete(threadId); },
    async call({ threadId, namespace, tool, arguments: args }, token) {
      const send = registered.get(threadId)?.get(JSON.stringify([namespace, tool]));
      if (!send) return { success: false, contentItems: [{ type: 'inputText', text: '工具未协商' }] };
      const abort = new AbortController();
      const subscription = token.onCancellationRequested(() => abort.abort());
      try {
        if (token.isCancellationRequested) abort.abort();
        const { value } = await send('tools/call', { name: tool, arguments: args }, AbortSignal.any([abort.signal, AbortSignal.timeout(CALL_TIMEOUT)]));
        const contentItems = (value.content ?? []).map(item => {
          if (item.type === 'image') return { type: 'inputImage', imageUrl: `data:${item.mimeType};base64,${item.data}` };
          if (item.type === 'audio') return { type: 'inputAudio', audioUrl: `data:${item.mimeType};base64,${item.data}` };
          return { type: 'inputText', text: item.type === 'text' ? item.text : JSON.stringify(item) };
        });
        if (value.structuredContent !== undefined) contentItems.push({ type: 'inputText', text: JSON.stringify(value.structuredContent) });
        return { success: !value.isError, contentItems };
      } catch {
        return { success: false, contentItems: [{ type: 'inputText', text: '反向 MCP 请求失败或已取消' }] };
      } finally { subscription.dispose(); }
    },
  };
}
