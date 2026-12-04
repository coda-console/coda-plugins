import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { readFrames } from '@coda-console/protocol/frames';

const methods = new Set(['initialize', 'ping', 'notifications/initialized', 'notifications/cancelled', 'tools/list', 'tools/call']);
const reserved = new Set(['workspace', 'controller']);
const validName = /^[a-zA-Z0-9_-]{1,64}$/;
const limit = 1024 * 1024;

const reply = value => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
const error = (id, code, message) => reply({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const empty = status => ({ status, headers: {}, body: '' });

export function sessionMcp(servers, cwd, signal) {
  const configured = new Map(), running = new Map();
  for (const server of servers ?? []) {
    if (!server || typeof server.name !== 'string' || !validName.test(server.name) || reserved.has(server.name) || configured.has(server.name))
      throw new Error('会话 MCP 服务名称无效、重复或保留');
    if (typeof server.command === 'string' && server.command) configured.set(server.name, server);
    if (configured.size > 32) throw new Error('会话 MCP 服务过多');
  }
  const close = () => {
    for (const process of running.values()) process.close();
    running.clear();
  };
  signal.addEventListener('abort', close, { once: true });

  return { names: [...configured.keys()], close, async request({ server, method, body }, requestSignal) {
    if (!configured.has(server)) return empty(404);
    if (method === 'GET') return { ...empty(405), headers: { allow: 'POST, DELETE' } };
    if (method === 'DELETE') {
      running.get(server)?.close();
      running.delete(server);
      return empty(204);
    }
    if (method !== 'POST') return empty(405);
    const message = JSON.parse(body);
    if (message?.jsonrpc !== '2.0' || !methods.has(message.method)) return error(message?.id, -32601, '工具没有授权');
    const active = AbortSignal.any([signal, requestSignal]);
    active.throwIfAborted();
    let child = running.get(server);
    if (message.method === 'initialize') {
      child?.close();
      child = open(configured.get(server), cwd);
      running.set(server, child);
    }
    if (!child) return error(message.id, -32000, '会话 MCP 尚未初始化');
    try { return await child.send(message, active); }
    catch { return error(message.id, -32603, '项目机 MCP 请求失败或已取消'); }
  } };
}

function open({ command, args = [], env = [] }, cwd) {
  const child = spawn(command, args, { cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, ...Object.fromEntries(env.map(({ name, value }) => [name, value])) } });
  const pending = new Map();
  const failed = new Error('项目机 MCP 已关闭');
  let closed = false;
  const terminate = signal => { if (child.pid) try { process.kill(-child.pid, signal); } catch {} };
  const close = () => {
    if (closed) return;
    closed = true;
    for (const request of pending.values()) request.reject(failed);
    pending.clear();
    child.stdin.destroy();
    child.stdout.destroy();
    terminate('SIGTERM');
    setTimeout(() => terminate('SIGKILL'), 1000).unref();
  };
  child.once('error', close);
  child.once('close', close);
  child.stdin.on('error', close);
  const write = value => new Promise((resolve, reject) => {
    if (closed) return reject(failed);
    child.stdin.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve());
  });

  void (async () => {
    for await (const value of readFrames(Readable.toWeb(child.stdout), { maxBytes: limit })) {
      if (value?.jsonrpc !== '2.0' || !Object.hasOwn(value, 'id')) continue;
      if (value.method) {
        await write({ jsonrpc: '2.0', id: value.id, error: { code: -32601, message: '当前会话不接受服务端回调' } });
        continue;
      }
      pending.get(value.id)?.resolve(reply(value));
    }
  })().catch(close).finally(close);

  return { close, async send(message, signal) {
    signal.throwIfAborted();
    if (!Object.hasOwn(message, 'id')) {
      await write(message);
      if (message.method === 'notifications/cancelled')
        pending.get(message.params?.requestId)?.reject(new Error('MCP 调用已取消'));
      return empty(202);
    }
    if (!['string', 'number'].includes(typeof message.id)) return error(null, -32600, '无效的 MCP 请求 ID');
    if (pending.has(message.id)) return error(message.id, -32600, '请求 ID 已在使用');
    const wait = Promise.withResolvers();
    wait.promise.catch(() => {});
    pending.set(message.id, wait);
    const cancel = () => {
      wait.reject(signal.reason);
      void write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: message.id } }).catch(() => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await write(message);
      return await wait.promise;
    } finally {
      signal.removeEventListener('abort', cancel);
      pending.delete(message.id);
    }
  } };
}
