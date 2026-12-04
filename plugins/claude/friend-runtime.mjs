import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rm, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const KIND = 'claude/friend-runtime@1';
const BRIDGE = 'friends/agent-bridge@1';
const ENTRY = fileURLToPath(new URL('./agent/entry.mjs', import.meta.url));
const id = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const MAX_MCP_BYTES = 1024 * 1024;
const mcpNames = names => [...new Set(Array.isArray(names) ? names : [])]
  .filter(name => typeof name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(name) && !['workspace', 'controller'].includes(name)).slice(0, 32);

let dispose;

export async function activate(coda) {
  const sessions = new Map();
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const { id: runtime } = await coda.put({ kind: KIND, key: 'local' }, { spec: {} });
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
          const names = mcpNames(value.params?._meta?.coda?.friendMcpNames);
          run.names.clear();
          for (const name of names) run.names.add(name);
          const meta = value.params?._meta;
          value.params = { ...value.params, _meta: { ...meta, coda: { ...meta?.coda, friendMcpNames: names } } };
        }
        await run.child.stdin.write(JSON.stringify(value) + '\n');
      } finally { await frames.return(); }
      return new Response(null, { status: 204 });
    }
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
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await chmod(directory, 0o700);
      run.router = await loopback(run.names, async ({ method, headers, body, server }, callSignal) => {
        const search = '?' + new URLSearchParams({ connection });
        return coda.openStream({ kind: BRIDGE, id: bridge }, 'mcp-local', {
          method: 'POST', search, signal: AbortSignal.any([live, callSignal]),
          body: JSON.stringify({ method, headers, body, ...(server ? { server } : {}) }),
        });
      });
      live.throwIfAborted();
      run.child = await coda.spawn(process.execPath, [ENTRY], {
        cwd: directory, env: { CODA_CLAUDE_FRIEND_MCP: run.router.url },
      });
      live.throwIfAborted();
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
    async function* messages() { yield { ready: true }; yield* output; }
    return new Response(coda.frames.write(messages(), { heartbeatMs: 15_000 }), { headers: { 'content-type': 'application/x-ndjson' } });
  });
  const cleanup = await coda.handle(KIND, 'forget', async ({ grant }, { caller }) => {
    if (caller.plugin !== 'friends' || caller.friend || !id.test(grant)) throw fail('forbidden', '无权清理 Claude 借用会话');
    await rm(join(coda.plugin.state, 'friend-sessions', grant), { recursive: true, force: true });
    return {};
  });
  dispose = () => { installed.dispose(); cleanup.dispose(); };
  return runtime;
}

export function deactivate() { dispose?.(); dispose = undefined; }

async function loopback(names, forward) {
  const path = '/' + randomUUID();
  const server = createServer(async (request, response) => {
    const name = request.url?.startsWith(path + '/') ? request.url.slice(path.length + 1) : null;
    if (!(request.url === path || names.has(name)) || !['POST', 'GET', 'DELETE'].includes(request.method)) return response.writeHead(404).end();
    const stop = new AbortController();
    response.once('close', () => stop.abort());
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
      const upstream = await forward({ method: request.method, headers, body: Buffer.concat(parts).toString('utf8'), server: name }, stop.signal);
      if (!upstream.ok) throw new Error('好友流拒绝了 MCP 请求');
      const result = await upstream.json();
      stop.signal.throwIfAborted();
      if (!Number.isInteger(result.status) || result.status < 200 || result.status > 599 || typeof result.body !== 'string')
        throw new Error('无效的主控 MCP 回应');
      const incoming = Object.fromEntries(['content-type', 'mcp-session-id', 'mcp-protocol-version', 'allow'].filter(name =>
        typeof result.headers?.[name] === 'string').map(name => [name, result.headers[name]]));
      response.writeHead(result.status, incoming).end(result.body);
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end('主控 MCP 已断开');
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: 'http://127.0.0.1:' + server.address().port + path, close() { server.closeAllConnections(); server.close(); } };
}
