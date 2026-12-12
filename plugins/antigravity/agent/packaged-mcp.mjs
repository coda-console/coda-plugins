// Keep discovery and calls on one host shim connection. agy gets the same MCP pages that supplied the eager names.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { addAbortListener, once } from 'node:events';
import { createServer } from 'node:net';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { readFrames } from '@coda-console/protocol/frames';
import { eagerTools, retryBudget, rpc, sendFrame } from './sealed-runtime.mjs';
import { fileURLToPath } from 'node:url';

const relayFile = fileURLToPath(new URL('./packaged-mcp-stdio.mjs', import.meta.url));
const frames = stream => readFrames(Readable.toWeb(stream), { maxBytes: 16 * 1024 * 1024 });
// What fails the opening is a passing unavailability: nothing was done, the opening may be made again.
const unavailable = () => Object.assign(new Error('封装会话的 Coda MCP 工具暂不可用'),
  { rpcCode: -32603, data: { code: 'service_unavailable', effects: 'none' } });

export async function connectCodaMcp({ server: descriptor, grants }, signal) {
  const child = spawn(descriptor.command, descriptor.args, { stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin', CODA_TOKEN: descriptor.env[0].value } });
  child.stdin.on('error', () => {});
  child.on('error', () => {});
  const closed = new Promise(resolve => child.once('close', resolve));
  const ready = Promise.withResolvers(), lost = Promise.withResolvers();
  const discovery = new Map(), clients = new Set(), calls = new Map();
  let next = 0, server, initialized, pages, names, ended = false;
  const key = randomUUID();
  const close = () => {
    for (const client of clients) client.destroy();
    server?.close();
    child.kill('SIGKILL');
    return closed;
  };

  async function readHost() {
    try {
      for await (const message of frames(child.stdout)) {
        const found = discovery.get(message.id);
        if (found) { found(message); continue; }
        const call = calls.get(message.id);
        if (call) {
          calls.delete(message.id);
          call.ids.delete(call.id);
          void sendFrame(call.client, { ...message, id: call.id }).catch(() => call.client.destroy());
        } else if (message.method && message.id === undefined) {
          for (const client of clients) if (client.authenticated)
            void sendFrame(client, message).catch(() => client.destroy());
        }
      }
    } catch {} finally {
      ended = true;
      lost.resolve();
      for (const client of clients) client.destroy();
    }
  }
  const reading = readHost();
  const abort = () => { void close(); };
  signal.addEventListener('abort', abort, { once: true });
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(retryBudget(9000))]);
  const request = async (method, params) => {
    deadline.throwIfAborted();
    const id = ++next, got = Promise.withResolvers();
    discovery.set(id, got.resolve);
    try {
      await sendFrame(child.stdin, { ...rpc, id, method, params });
      const result = await Promise.race([got.promise, lost.promise]);
      if (!result?.result || result.error || result.jsonrpc !== '2.0') throw unavailable();
      return result.result;
    } finally { discovery.delete(id); }
  };
  const expire = () => { void close(); };
  deadline.addEventListener('abort', expire, { once: true });

  async function list() {
    const result = new Map();
    let cursor;
    for (let n = 0; n < 32; n++) {
      const page = await request('tools/list', cursor === undefined ? {} : { cursor });
      if (!Array.isArray(page.tools) || page.tools.some(tool => typeof tool?.name !== 'string' || !tool.name ||
        !tool.inputSchema || typeof tool.inputSchema !== 'object' || Array.isArray(tool.inputSchema))) throw unavailable();
      result.set(cursor, page);
      cursor = page.nextCursor ?? undefined;
      if (cursor === undefined) return result;
      if (typeof cursor !== 'string' || !cursor || result.has(cursor)) throw unavailable();
    }
    throw unavailable();
  }

  async function serve(client) {
    clients.add(client);
    const ids = new Map(), remaining = new Set(pages.keys()), receipt = randomUUID();
    client.on('error', () => {});
    try {
      for await (const message of frames(client)) {
        if (!client.authenticated) {
          if (message.key !== key) return;
          client.authenticated = true;
          continue;
        }
        if (!remaining.size && message.flushed === receipt) {
          ready.resolve();
          continue;
        }
        const { id, method, params } = message;
        if (method === 'notifications/cancelled') {
          const requestId = ids.get(params?.requestId);
          if (requestId !== undefined) await sendFrame(child.stdin, { ...message, params: { ...params, requestId } });
        } else if (id === undefined || method === 'notifications/initialized') {
          continue;
        } else if (method === 'initialize') {
          await sendFrame(client, { ...rpc, id, result: initialized });
        } else if (method === 'ping') {
          await sendFrame(client, { ...rpc, id, result: {} });
        } else if (method === 'tools/list') {
          const cursor = params?.cursor ?? undefined, page = pages.get(cursor);
          if (!page) {
            await sendFrame(client, { ...rpc, id, error: { code: -32602, message: '无效的工具列表游标' } });
            continue;
          }
          await sendFrame(client, { ...rpc, id, result: page });
          // The relay echoes this marker only after every preceding stdout write has completed.
          if (remaining.delete(cursor) && !remaining.size) await sendFrame(client, { flush: receipt });
        } else if (method === 'tools/call') {
          if (!names.has(params?.name)) {
            await sendFrame(client, { ...rpc, id, error: { code: -32602, message: '工具不在允许范围内' } });
            continue;
          }
          const forwarded = ++next;
          ids.set(id, forwarded);
          calls.set(forwarded, { client, id, ids });
          await sendFrame(child.stdin, { ...message, id: forwarded });
        } else {
          await sendFrame(client, { ...rpc, id, error: { code: -32601, message: '封装会话不支持该 MCP 方法' } });
        }
      }
    } catch {} finally {
      clients.delete(client);
      client.destroy();
      for (const forwarded of ids.values()) {
        calls.delete(forwarded);
        if (!signal.aborted) void sendFrame(child.stdin,
          { ...rpc, method: 'notifications/cancelled', params: { requestId: forwarded } }).catch(() => {});
      }
    }
  }

  try {
    initialized = await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'coda-packaged', version: '1' } });
    if (typeof initialized.protocolVersion !== 'string') throw unavailable();
    await sendFrame(child.stdin, { ...rpc, method: 'notifications/initialized' });
    // --tool lists only Coda's built-ins. Start the recheck window after the first valid
    // list, since the shim can already have spent 1.5s waiting for plugin tools.
    const builtins = new Set(grants);
    let recheckUntil;
    for (;;) {
      try {
        pages = await list();
        names = new Set([...pages.values()].flatMap(page => page.tools.map(tool => tool.name)));
        if (names.size > builtins.size && builtins.isSubsetOf(names)) break;
        recheckUntil ??= Date.now() + 1600;
        if (Date.now() >= recheckUntil) break;
      } catch {
        if (deadline.aborted || ended) throw unavailable();
      }
      await delay(150, undefined, { signal: deadline });
    }
    deadline.throwIfAborted();
    server = createServer(client => void serve(client));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal: deadline });
    signal.throwIfAborted();
    return { config: { command: process.execPath, args: [relayFile, String(server.address().port), key], tools: eagerTools([...names]) },
      async wait(signal) {
        if (ended) throw unavailable();
        signal.throwIfAborted();
        const cancelled = Promise.withResolvers();
        using stop = addAbortListener(signal, () => cancelled.resolve(false));
        if (!await Promise.race([ready.promise.then(() => true), lost.promise.then(() => false), cancelled.promise])) throw unavailable();
      },
      async close() { signal.removeEventListener('abort', abort); await close(); await reading; },
    };
  } catch {
    signal.removeEventListener('abort', abort);
    await close();
    await reading;
    signal.throwIfAborted();
    throw unavailable();
  } finally {
    deadline.removeEventListener('abort', expire);
  }
}
