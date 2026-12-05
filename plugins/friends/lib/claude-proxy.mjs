import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { readFrames } from '@coda-console/protocol/frames';
import { BRIDGE } from './agent-lending.mjs';
import { borrowSessionV2, createBorrowerBudget, probeSessionV2, SOCKET_FRAME_BYTES } from './session-v2-borrower.mjs';

const ACCORD = { kind: 'coda/accord@1', id: 'local' };
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const MAX_FRAME = 2 * 1024 * 1024;
export const ADDRESS = 'claude-proxy.sock-path';

export function createAgentProxy(coda, { targets, bridge, refresh, now = Date.now, timers = globalThis }) {
  const connections = new Set(), sessions = new Map();
  const serving = new Set(), reserve = createBorrowerBudget();
  let server, directory;
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });

  function open(route, name, params, signal, body, path = '') {
    return coda.openStream(ACCORD, 'friend', {
      suffix: `/${[route.channel, route.scope, BRIDGE, route.bridge].map(encodeURIComponent).join('/')}/streams/${name}${path}`,
      search: '?' + new URLSearchParams({ grant: route.grant, ...params }), signal,
      ...(body === undefined ? {} : { body }),
      ...(path && body !== undefined ? { method: 'POST', headers: { 'content-type': 'application/json' } } : {}),
    });
  }

  async function serve(socket) {
    connections.add(socket);
    const stop = new AbortController(), signal = stop.signal;
    let sessionV2 = false;
    socket.on('error', () => {});
    socket.once('close', () => { connections.delete(socket); stop.abort(new Error('本机 Agent 已断开')); });
    const send = frame => new Promise((resolve, reject) => {
      if (socket.destroyed) return reject(new Error('本机 Agent 已断开'));
      const wire = JSON.stringify(frame) + '\n';
      if (sessionV2 && Buffer.byteLength(wire) > SOCKET_FRAME_BYTES) return reject(new Error('本机 Agent 帧超过字节上限'));
      const timer = sessionV2 ? timers.setTimeout(() => socket.destroy(), 15_000) : undefined;
      socket.write(wire, error => {
        timers.clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      });
    });
    const receive = readFrames(Readable.toWeb(socket), { maxBytes: SOCKET_FRAME_BYTES - 1 });
    const connection = randomUUID(), run = { signal, send, waiting: new Map() };
    let name = 'Agent';
    try {
      await refresh();
      signal.throwIfAborted();
      const from = targets();
      await send({ targets: [...from.values()].map(({ id, location, agent }) => ({ id, location, ...(agent ? { agent } : {}) })) });
      const { value, done } = await receive.next();
      if (done) return;
      const route = targets().get(value.target);
      if (!route || !UUID.test(value.participant)) throw new Error('好友 Agent 不可用或授权已撤销');
      run.route = route;
      name = route.agent === 'antigravity' ? 'Antigravity' : 'Claude';
      const v2 = (path, params, signal, body) => open(route, 'session-v2', params, signal, body, path);
      // 根身份授权经 ACP 桥委托给宿主验签，session-v2 只接受机器授权。
      const caps = route.root ? null : await probeSessionV2(v2, signal, timers);
      if (caps) {
        sessionV2 = true;
        await borrowSessionV2({ open: v2, caps, participant: value.participant, socketSignal: signal, send, receive,
          ready: () => { run.opened = true; }, reserve, now, timers });
        return;
      }
      const callback = bridge();
      if (!callback) throw new Error('好友 Agent 不可用或授权已撤销');
      sessions.set(connection, run);
      const upstream = await open(route, 'acp-out', { participant: value.participant, connection, callback }, signal);
      if (!upstream.ok || !upstream.body) {
        const problem = await upstream.json().catch(() => null);
        throw new Error(problem?.message ?? problem?.error?.message ?? `出借端无法启动 ${name}，请检查好友授权与插件状态`);
      }
      const output = readFrames(upstream.body, { maxBytes: MAX_FRAME });
      const { value: hello } = await output.next();
      if (hello?.ready !== true) throw new Error(hello?.error ?? `出借端 ${name} 未就绪`);
      run.opened = true;
      await send({ ready: true });
      const down = (async () => {
        for await (const frame of output) await send({ acp: frame });
        throw new Error('会话流已结束');
      })();
      const failedWrite = Promise.withResolvers();
      let writing = Promise.resolve(), queued = 0;
      const up = (async () => {
        for await (const frame of receive) {
          if (frame.mcpResult) {
            run.waiting.get(frame.mcpResult)?.resolve(frame.result);
            continue;
          }
          if (frame.acp?.jsonrpc !== '2.0') throw new Error('无效的 ACP 消息');
          if (queued >= 64) throw new Error('好友 Agent 的 ACP 请求过多');
          queued++;
          // An ACP request may open MCP callbacks before it answers. Keep ACP writes ordered
          // while reading their MCP replies from the same socket.
          writing = writing.then(async () => {
            signal.throwIfAborted();
            const written = await open(route, 'acp-in', { connection }, signal, JSON.stringify(frame.acp) + '\n');
            await written.body?.cancel();
            if (written.status !== 204) throw new Error(`出借端 ${name} 拒绝接收消息`);
          }).finally(() => { queued--; });
          writing.catch(failedWrite.reject);
        }
      })();
      await Promise.race([up, down, failedWrite.promise]);
    } catch (error) {
      const reason = run.opened ? `出借端 ${name} 已断开或授权已撤销（${error.message}）` : error.message;
      if (!signal.aborted) await send({ error: reason }).catch(() => {});
    } finally {
      sessions.delete(connection);
      stop.abort(new Error('好友 Agent 会话已结束'));
      await receive.return();
      socket.end();
    }
  }

  async function reverseMcp(request, { caller, signal }) {
    const connection = new URL(request.url).searchParams.get('connection');
    const run = sessions.get(connection), peer = caller.friend;
    if (!run || !peer || peer.machine !== run.route.machine || request.method !== 'POST' || run.signal.aborted)
      throw fail('forbidden', '这次会话没有 MCP 回调授权');
    if (run.waiting.size >= 16) throw fail('conflict', '本次会话的 MCP 请求过多');
    const call = randomUUID(), answer = Promise.withResolvers(), both = AbortSignal.any([signal, run.signal]);
    const abort = () => {
      answer.reject(both.reason);
      void run.send({ mcpCancel: call }).catch(() => {});
    };
    answer.promise.catch(() => {});
    both.addEventListener('abort', abort, { once: true });
    run.waiting.set(call, answer);
    try {
      const parts = [];
      let size = 0;
      for await (const bytes of request.body ?? []) {
        size += bytes.length;
        if (size > MAX_FRAME) throw fail('too_large', 'MCP 请求过大');
        parts.push(bytes);
      }
      const asked = JSON.parse(Buffer.concat(parts).toString('utf8'));
      both.throwIfAborted();
      await run.send({ mcp: call, request: asked });
      const result = await answer.promise;
      both.throwIfAborted();
      if (!result) throw fail('interrupted', '主控 MCP 已停止');
      return Response.json(result);
    } finally {
      both.removeEventListener('abort', abort);
      run.waiting.delete(call);
    }
  }

  return {
    reverseMcp,
    async start() {
      directory = await mkdtemp(join(tmpdir(), 'coda-friends-claude-'));
      const socket = join(directory, 'agent.sock');
      server = createServer(connection => {
        const done = serve(connection);
        serving.add(done);
        const remove = () => serving.delete(done);
        void done.then(remove, remove);
      });
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
      server.unref();
      await chmod(socket, 0o600);
      const address = join(coda.plugin.state, ADDRESS), temporary = address + '.' + randomUUID();
      await writeFile(temporary, socket, { mode: 0o600 });
      await rename(temporary, address);
    },
    async stop() {
      for (const connection of connections) connection.destroy();
      if (server?.listening) await new Promise(resolve => server.close(resolve));
      await Promise.allSettled(serving);
      if (directory) await rm(directory, { recursive: true, force: true });
    },
  };
}
