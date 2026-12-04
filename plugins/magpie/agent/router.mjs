import { spawn, execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { limited, workspaceServer, MAX_BYTES } from './workspace.mjs';

const exec = promisify(execFile);
const methods = new Set(['initialize', 'ping', 'notifications/initialized', 'notifications/cancelled', 'tools/list', 'tools/call']);
const allowed = new Set(['workspace__read_file', 'workspace__write_file', 'workspace__bash']);

export async function startRouter(root, { command, approve, signal, signalOf, runShell }) {
  if (!command) throw new Error('本机 Magpie 不可用，请在插件页修复 Magpie');
  const directory = await mkdtemp(join(tmpdir(), 'coda-magpie-'));
  let workspace, child, exit;
  let closing;
  const close = () => closing ??= (async () => {
    workspace?.close();
    child?.kill();
    if (exit) {
      const force = setTimeout(() => child.kill('SIGKILL'), 2000).unref();
      try { await exit; } finally { clearTimeout(force); }
    }
    await rm(directory, { recursive: true, force: true });
  })();
  try {
    workspace = await workspaceServer(await realpath(root), approve, signal, signalOf, runShell);
    const port = await freePort();
    const address = '127.0.0.1:' + port;
    // This Magpie has only the session's workspace server and no access to the regular library.
    const env = {
      HOME: directory, XDG_CONFIG_HOME: join(directory, 'config'), XDG_CACHE_HOME: join(directory, 'cache'),
      XDG_DATA_HOME: join(directory, 'data'), XDG_STATE_HOME: join(directory, 'state'),
      PATH: '/usr/bin:/bin', MAGPIE_ADDR: address, MAGPIE_NO_ACCOUNTS: '1', MAGPIE_NO_STATS: '1',
    };
    const options = { cwd: directory, env, signal, timeout: 10_000 };
    await exec(command, ['library', 'mcp', 'add', 'workspace', workspace.url, 'agents=none', 'call-timeout=115', '--local'], options);
    await exec(command, ['library', 'mcp', 'router', 'on'], options);
    child = spawn(command, ['serve'], { cwd: directory, env, stdio: 'ignore' });
    let dead = false;
    exit = new Promise(resolve => {
      child.once('error', () => { dead = true; resolve(); });
      child.once('exit', () => { dead = true; resolve(); });
    });
    const base = 'http://' + address;
    const startup = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    while (true) {
      startup.throwIfAborted();
      if (dead) throw new Error('Magpie MCP Router 启动失败');
      const ready = await fetch(base + '/v1/models', { signal: startup }).catch(() => null);
      await ready?.body?.cancel();
      if (ready?.ok) break;
      await delay(50, undefined, { signal: startup });
    }
    const endpoint = base + '/mcp/magpie/hub';
    signal.addEventListener('abort', () => { void close().catch(() => {}); }, { once: true });
    signal.throwIfAborted();
    return { close, async request({ method, headers, body }, signal) {
      if (method === 'GET') return { status: 405, headers: { allow: 'POST, DELETE' }, body: '' };
      if (method !== 'DELETE' && method !== 'POST') throw new Error('无效的 MCP 方法');
      if (method === 'POST') {
        const message = JSON.parse(body);
        if (message?.jsonrpc !== '2.0' || !methods.has(message.method) || message.method === 'tools/call' && !allowed.has(message.params?.name))
          return {
            status: 200, headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32601, message: '工具没有授权' } }),
          };
      }
      const safe = Object.fromEntries(['mcp-session-id', 'mcp-protocol-version'].filter(key => typeof headers?.[key] === 'string').map(key => [key, headers[key]]));
      const response = await fetch(endpoint, { method, body: method === 'POST' ? body : undefined,
        headers: { ...safe, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, signal, redirect: 'error' });
      return { status: response.status, body: await limited(response.body, 2 * MAX_BYTES),
        headers: Object.fromEntries(['content-type', 'mcp-session-id', 'mcp-protocol-version'].filter(key => response.headers.has(key)).map(key => [key, response.headers.get(key)])) };
    } };
  } catch (error) { await close(); throw error; }
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
