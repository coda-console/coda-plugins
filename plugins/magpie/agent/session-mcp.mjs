import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { readFrames } from '@coda-console/protocol/frames';

const methods = new Set(['initialize', 'ping', 'notifications/initialized', 'notifications/cancelled', 'tools/list', 'tools/call']);
const reserved = new Set(['workspace', 'controller']);
const validName = /^[a-zA-Z0-9_-]{1,64}$/;
const limit = 2 * 1024 * 1024;

const reply = value => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
const error = (id, code, message) => reply({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const empty = status => ({ status, headers: {}, body: '' });

export function sessionMcp(servers, cwd, signal) {
  const configured = new Map(), running = new Map();
  let codaInitialize, overflow = false;
  for (const server of Array.isArray(servers) ? servers : []) {
    if (!server || typeof server.command !== 'string' || !server.command) continue;
    const name = server.name;
    if (typeof name !== 'string' || !validName.test(name) || reserved.has(name) || configured.has(name)) {
      console.warn('跳过无效、重名或保留的好友会话 MCP 服务');
      continue;
    }
    if (configured.size >= 32) {
      if (!overflow) console.warn('好友会话 MCP 服务超过 32 个，其余服务未桥接');
      overflow = true;
      if (name !== 'coda') continue;
      configured.delete([...configured.keys()].at(-1));
    }
    configured.set(name, server);
  }
  const start = server => {
    const child = open(configured.get(server), cwd, () => {
      if (running.get(server) === child) running.delete(server);
    });
    running.set(server, child);
    return child;
  };
  const close = () => {
    for (const process of running.values()) process.close();
    running.clear();
  };
  signal.addEventListener('abort', close, { once: true });

  const retain = names => {
    for (const server of configured.keys()) {
      if (names.has(server)) continue;
      configured.delete(server);
      running.get(server)?.close();
    }
  };
  return { names: [...configured.keys()], close, retain, async request({ server, method, body }, requestSignal) {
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
    try {
      if (message.method === 'initialize') {
        child?.close();
        child = start(server);
        const result = await child.send(message, active);
        if (server === 'coda' && JSON.parse(result.body).result) codaInitialize = message;
        return result;
      }
      if (!child && server === 'coda' && codaInitialize && Object.hasOwn(message, 'id')) {
        child = start(server);
        const restarting = child;
        child.ready = (async () => {
          const result = await restarting.send(codaInitialize, signal);
          if (!JSON.parse(result.body).result) throw new Error('项目机 MCP 握手失败');
          await restarting.send({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal);
        })();
        child.ready.catch(() => restarting.close());
      }
      if (!child) return error(message.id, -32000, '会话 MCP 尚未初始化');
      await child.ready;
      return await child.send(message, active);
    } catch { return error(message.id, -32603, '项目机 MCP 请求失败或已取消'); }
  } };
}

function open({ command, args = [], env = [] }, cwd, onClose) {
  const child = spawn(command, args, { cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, ...Object.fromEntries(env.map(({ name, value }) => [name, value])) } });
  const pending = new Map();
  const failed = new Error('项目机 MCP 已关闭');
  let closed = false;
  const terminate = signal => { if (child.pid) try { process.kill(-child.pid, signal); } catch {} };
  const close = () => {
    if (closed) return;
    closed = true;
    onClose();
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
      const request = pending.get(value.id);
      if (request?.method === 'initialize' && value.result?.capabilities)
        value.result.capabilities = Object.hasOwn(value.result.capabilities, 'tools') ? { tools: {} } : {};
      request?.resolve(reply(value));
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
    pending.set(message.id, { ...wait, method: message.method });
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
