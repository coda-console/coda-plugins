import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { readFrames } from '@coda-console/protocol/frames';
import { Turns } from './turns.mjs';

const exec = promisify(execFile);
const MAX_BYTES = 1024 * 1024;
const proxy = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];
const network = [...proxy, ...proxy.map(key => key.toLowerCase()), 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'];
const presets = {
  friend: ['Coda friend agent', 'Use the workspace MCP tools with project-relative paths. All project files and commands are on the controller.'],
  packaged: ['Coda packaged agent', 'Use only the MCP tools granted by Coda. The local workspace is private and empty.'],
};
export const rpc = { jsonrpc: '2.0' };
export const supported = platform => platform === 'darwin' || platform === 'linux';
// How long the controller's MCP tools are waited for: `CODA_MCP_RETRY_BUDGET_MS` (ms) where set, else `fallback`.
export const retryBudget = fallback => {
  const ms = Number.parseInt(process.env.CODA_MCP_RETRY_BUDGET_MS ?? '', 10);
  return ms > 0 ? ms : fallback;
};

export function signIn(text) {
  const prefix = 'go-keyring-base64:';
  if (typeof text !== 'string') return null;
  text = text.trim();
  if (text.startsWith(prefix)) text = Buffer.from(text.slice(prefix.length), 'base64').toString('utf8');
  let body;
  try { body = JSON.parse(text); } catch { return null; }
  const present = value => typeof value === 'string' && value.length > 0;
  return present(body?.auth_method) && (present(body?.token?.access_token) || present(body?.token?.refresh_token)) ? text : null;
}

export async function readLogin(signal, { platform = process.platform, homeDir = homedir(), run = exec, readFile: read = readFile } = {}) {
  let failed;
  const attempt = async (get, missing, message) => {
    try {
      const credential = await get();
      signal.throwIfAborted();
      const token = signIn(credential);
      if (!token) failed ??= new Error(message);
      return token;
    } catch (error) {
      signal.throwIfAborted();
      if (!missing(error)) failed ??= new Error(message);
      return null;
    }
  };
  const file = () => attempt(() => read(join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'),
    error => error.code === 'ENOENT', '无法读取 Antigravity 凭据文件');
  const ask = async (command, args) => (await run(command, args, { timeout: 5000, maxBuffer: MAX_BYTES, signal })).stdout;
  let token;
  if (platform === 'darwin') {
    token = await attempt(() => ask('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w']),
      error => error.code === 44, '无法读取 Antigravity 钥匙串') ?? await file();
  } else if (platform === 'linux') {
    token = await file() ?? await attempt(() => ask('secret-tool', ['lookup', 'service', 'gemini', 'username', 'antigravity']),
      error => error.code === 'ENOENT' || error.code === 1 && !String(error.stderr ?? '').trim(), '无法读取 Antigravity Secret Service');
  }
  if (!token && failed) throw failed;
  return token ?? null;
}

export async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077))
    throw new Error('Antigravity 私有目录的归属或权限不正确');
  return realpath(path);
}

export async function layout(path) {
  const directory = await privateDirectory(path);
  const home = await privateDirectory(join(directory, 'home'));
  const gemini = await privateDirectory(join(home, '.gemini'));
  const config = await privateDirectory(join(gemini, 'config'));
  const data = await privateDirectory(join(gemini, 'antigravity-cli'));
  return { directory, home, config, data, cwd: join(directory, 'workspace'),
    mcpFile: join(config, 'mcp_config.json'), tokenFile: join(data, 'antigravity-oauth-token') };
}

export async function cleanFiles({ cwd, mcpFile, tokenFile, scratch }) {
  await Promise.all([mcpFile, tokenFile].filter(Boolean).map(file => rm(file, { force: true }))
    .concat([cwd, scratch].filter(Boolean).map(path => rm(path, { recursive: true, force: true }))));
}

export async function prepare(run, { kind, token, mcpServers = {} }) {
  const { directory, home, config, data, cwd, mcpFile, tokenFile } = Object.assign(run, await layout(run.directory));
  await cleanFiles(run);
  await privateDirectory(cwd);
  const scratch = run.scratch = await mkdtemp(join(directory, 'process-'));
  const preset = run.preset = 'coda-' + kind;
  const [description, instructions] = presets[kind];
  const prompt = kind === 'friend' && !mcpServers.workspace ? 'Use only the MCP tools granted by Coda.' : instructions;
  const agents = await privateDirectory(join(config, 'agents'));
  const agent = await privateDirectory(join(agents, preset));
  // Use rename so existing file permissions and links cannot affect these writes.
  const install = async (target, content) => {
    const staged = join(scratch, 'install');
    await writeFile(staged, content, { mode: 0o600, flag: 'wx' });
    await rename(staged, target);
  };
  await install(join(agent, 'agent.md'), ['---', `name: ${preset}`, `description: ${description}`,
    'mainAgent: true', 'subagent: false', 'inheritCustomizations: false', 'inheritMcp: true', 'tools: []', '---', prompt].join('\n'));
  await install(mcpFile, JSON.stringify({ mcpServers }));
  await install(tokenFile, token);
  await install(join(data, 'settings.json'), JSON.stringify({ disableTelemetry: true }));
  run.env = { HOME: home, TMPDIR: scratch, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    ...(retryBudget(0) && { CODA_MCP_RETRY_BUDGET_MS: String(retryBudget(0)) }),
    ...Object.fromEntries(network.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])) };
}

// The services of agy's configuration that have tools to list: the ones a session is not ready without.
export const required = run => [['workspace', run.workspaceTools], ...run.mcpTools].filter(([, tools]) => tools.length);
// Whether every such service has had all its tools given to agy (`delivered`: the names per service) and its list to its end (`finished`).
export const listedWhole = (run, delivered, finished) => required(run)
  .every(([service, tools]) => finished.has(service) && tools.every(tool => delivered.get(service)?.has(tool)));

export const eagerTools = names => Object.fromEntries(names.map(name => [name, { eager: true }]));
export const turnState = run => new Turns({ home: () => run.home });

export async function launchSealed(run, binary, { spawnAgent = spawn, stderr = 'ignore' } = {}) {
  run.signal.throwIfAborted();
  const child = spawnAgent(binary, ['acp', '--agent', run.preset, '--disable-telemetry', '--dangerously-skip-permissions'], {
    cwd: run.cwd, detached: true, stdio: ['pipe', 'pipe', stderr], env: run.env,
  });
  run.child = child;
  child.stdin.on('error', () => {});
  run.closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.once('spawn', resolve);
  });
}

export function killSealed(run) {
  if (run.child?.pid) {
    try { process.kill(-run.child.pid, 'SIGKILL'); } catch {}
  }
}

export const sendFrame = (stream, message) => new Promise((resolve, reject) => {
  stream.write(JSON.stringify(message) + '\n', error => error ? reject(error) : resolve());
});

// A write the clean room entry (`run.cleanroom`) is no longer there to take (its input closed, EPIPE) fails nothing by itself: what was
// asked stays in flight (or its prompt pending) and is answered with why as the entry ends, as for any other end of it. Its input
// gone, the entry is ended (`run.endEntry`, once, bounded: openRun) so that it does end, though its process may stay.
export function entryGone(run, error) {
  if (!run.cleanroom || !['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END'].includes(error.code)) return false;
  run.endEntry ??= run.endCleanroom();
  return true;
}

export function sealedCapabilities(result) {
  const capabilities = result.agentCapabilities ??= {};
  capabilities.loadSession = true;
  if (capabilities._meta?.antigravity?.systemPrompt?.append === true) {
    capabilities.sessionCapabilities = { ...capabilities.sessionCapabilities, systemPrompt: {} };
    if (capabilities.session_capabilities) capabilities.session_capabilities.systemPrompt = {};
  }
  return result;
}

export async function* sealedMessages(run, maxBytes, refusal) {
  try {
    for await (const value of readFrames(Readable.toWeb(run.child.stdout), { maxBytes })) {
      if (value?.jsonrpc !== '2.0') continue;
      if (run.workspaceMode === 'off' && value.method === 'session/update'
        && value.params?.update?.sessionUpdate === 'available_commands_update') continue;
      for (const late of run.flush.splice(0)) yield late;
      const screened = run.turns.screen(value);
      for (const held of screened.before) yield held;
      if (!screened.keep) continue;
      if (value.method && Object.hasOwn(value, 'id')) {
        await sendFrame(run.child.stdin, { ...rpc, id: value.id, error: { code: -32601, message: refusal } })
          .catch(error => { if (!entryGone(run, error)) throw error; });
        continue;
      }
      yield value;
    }
  } finally {
    run.unanswered = run.turns.pendingIds();
    run.turns.clear();
    run.flush.length = 0;
  }
}

// agy resolves skills within each block, including after whitespace in rejoin context,
// then concatenates adjacent text verbatim. Split after the last slash of each run so no block starts with a command.
function literalBlocks(block) {
  if (block.type !== 'text' || typeof block.text !== 'string') return [block];
  return block.text.split(/(?<=(?:^|\s)\/+)(?=[^\s/])/u).map(text => ({ ...block, text }));
}

export async function sendPrompt(run, id, sessionId, prompt) {
  run.signal.throwIfAborted();
  if (id !== undefined) run.flush.push(...run.turns.begin(id, sessionId));
  try {
    if (run.workspaceMode === 'off') prompt = prompt.flatMap(literalBlocks);
    await sendFrame(run.child.stdin, { ...rpc, id, method: 'session/prompt', params: { sessionId, prompt } });
  } catch (error) {
    if (entryGone(run, error)) return;
    run.turns.abandon(id);
    throw error;
  }
}
