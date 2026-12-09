// A packaged session (`CODA_AGENT_POLICY=packaged`, README「封装会话」): codex-acp runs in the isolated runtime of friends'
// borrowing (lib/isolated-session.mjs, isolated-entry.mjs), sealed the same way: its own HOME, CODEX_HOME, temporary and empty
// working directories under this plugin's state, a Seatbelt profile, no native tool, approvals never asked and a read-only
// sandbox whatever the mode. Its only tools are the stdio MCP servers the host gives as it opens the session: each runs here,
// outside the sandbox, and its tools reach the native CLI as the thread's dynamic tools (isolated-tools.mjs). Coda's session
// instructions (`systemPrompt`) become the thread's developer instructions, and nothing of the machine's Codex configuration does.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { readFrames } from '@coda-console/protocol/frames';
import { FRAME_BYTES, openIsolated } from '../lib/isolated-session.mjs';
import { INSTRUCTIONS, sessionInstructions } from './instructions.mjs';
import { readLines } from './lines.mjs';

const { CODA_PLUGIN_STATE: state } = process.env;
if (!state) {
  process.stderr.write('Coda 没有提供插件状态目录，封装 Codex 会话无法启动\n');
  process.exit(1);
}
const stop = new AbortController(), { signal } = stop;
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());

// The environment of a host's MCP server: this process's, less Coda's, and the server's own (its token).
const serverEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CODA_')));
// One stdio MCP server, spoken to as the runtime's loopback router forwards to it. The dynamic tools are listed again as each
// thread opens or resumes; the server is initialized once and later initializations are answered as it answered the first.
function stdioServer(command, args, env) {
  const child = spawn(command, args, { env: { ...serverEnv, ...Object.fromEntries(env.map(({ name, value }) => [name, value])) },
    stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map(), write = value => child.stdin.write(JSON.stringify(value) + '\n');
  let initialize, initialized = false;
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.on('close', () => { for (const [id, answer] of waiting) answer({ jsonrpc: '2.0', id, error: { code: -32000, message: 'MCP 服务已退出' } }); });
  readLines(child.stdout).on('line', line => {
    let message; try { message = JSON.parse(line); } catch { return; }
    if (message?.method) {
      if (Object.hasOwn(message, 'id')) write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: '封装 Codex 不接受 MCP 服务的请求' } });
    } else waiting.get(message?.id)?.(message);
  });
  const ask = (message, signal) => new Promise((resolve, reject) => {
    waiting.set(message.id, resolve);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    write(message);
  }).finally(() => waiting.delete(message.id));
  return {
    close: () => child.kill(),
    async forward(body, signal) {
      const message = JSON.parse(body);
      if (!Object.hasOwn(message, 'id')) {
        if (message.method !== 'notifications/initialized' || !initialized) write(message);
        initialized ||= message.method === 'notifications/initialized';
        return { status: 202, headers: {}, body: '' };
      }
      const reply = message.method !== 'initialize' ? await ask(message, signal)
        : { ...await (initialize ??= ask(message, signal).catch(error => { initialize = null; throw error; })), id: message.id };
      return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(reply) };
    },
  };
}
// The servers of the session as it last opened: what an open gives replaces what the one before gave.
const running = new Map();
function grant(mcpServers) {
  for (const server of running.values()) server.close();
  running.clear();
  for (const { name, command, args = [], env = [] } of Array.isArray(mcpServers) ? mcpServers : [])
    if (typeof command === 'string') running.set(name, stdioServer(command, args, env));
  return [...running.keys()];
}

const processHost = {
  frames: { read: readFrames },
  async spawn(command, args, options) {
    const child = spawn(command, args, { ...options, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.exited = new Promise(resolve => child.once('close', resolve));
    await once(child, 'spawn');
    return child;
  },
};
let native;
try {
  native = await openIsolated(processHost, {
    directory: join(state, 'packaged'), stop, signal, servers: params => grant(params?.mcpServers),
    forward: ({ server, body }, requestSignal) => running.get(server).forward(body, AbortSignal.any([signal, requestSignal])),
  });
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
async function emit(message) {
  if (!process.stdout.write(JSON.stringify(message) + '\n')) await once(process.stdout, 'drain', { signal });
}
// Coda's session instructions, as the native entry takes them (waits.mjs).
function instructed(message) {
  if (!['session/new', 'session/load', 'session/resume'].includes(message.method)) return message;
  let instructions;
  try { instructions = sessionInstructions(message.params?.systemPrompt); }
  catch (error) { throw Object.assign(error, { rpcCode: -32602 }); }
  return instructions ? { ...message, params: { ...message.params, _meta: { ...message.params._meta, [INSTRUCTIONS]: instructions } } } : message;
}
const input = async () => {
  for await (const message of readFrames(Readable.toWeb(process.stdin), { maxBytes: FRAME_BYTES })) {
    try { await native.send(instructed(message)); }
    catch (error) {
      if (!error.rpcCode) throw error;
      if (Object.hasOwn(message, 'id'))
        await emit({ jsonrpc: '2.0', id: message.id, error: { code: error.rpcCode, message: error.message } });
    }
  }
};
// The answer to `initialize` says the session takes instructions.
const announced = ({ result, ...message }) => ({ ...message, result: { ...result, agentCapabilities: { ...result.agentCapabilities,
  sessionCapabilities: { ...result.agentCapabilities.sessionCapabilities, systemPrompt: {} } } } });
try {
  await Promise.race([input(), (async () => {
    for await (const message of native.output) await emit(message.result?.agentCapabilities ? announced(message) : message);
  })()]);
} finally {
  stop.abort();
  process.stdin.destroy();
  grant([]);
  await native.done;
}
