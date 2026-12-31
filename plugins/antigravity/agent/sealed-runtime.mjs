import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { readFrames } from '@coda-console/protocol/frames';
import { acpArgs } from '../scripts/agy.mjs';
import { Turns } from './turns.mjs';
import { readInstallationId } from './installation-id.mjs';

const exec = promisify(execFile);
const MAX_BYTES = 1024 * 1024;
const proxy = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];
const network = [...proxy, ...proxy.map(key => key.toLowerCase()), 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'];
const presets = {
  packaged: ['Coda packaged agent', 'Use only the MCP tools granted by Coda. The local workspace is private and empty.'],
};
export const rpc = { jsonrpc: '2.0' };
export const supported = platform => platform === 'darwin' || platform === 'linux';
// How long the controller's MCP tools are waited for: `CODA_MCP_RETRY_BUDGET_MS` (ms) where set, else `fallback`.
export const retryBudget = fallback => {
  const ms = Number.parseInt(process.env.CODA_MCP_RETRY_BUDGET_MS ?? '', 10);
  return ms > 0 ? ms : fallback;
};

export const keyringPrefix = 'go-keyring-base64:';

export function signIn(text) {
  if (typeof text !== 'string') return null;
  text = text.trim();
  if (text.startsWith(keyringPrefix)) text = Buffer.from(text.slice(keyringPrefix.length), 'base64').toString('utf8');
  let body;
  try { body = JSON.parse(text); } catch { return null; }
  const present = value => typeof value === 'string' && value.length > 0;
  return present(body?.auth_method) && (present(body?.token?.access_token) || present(body?.token?.refresh_token)) ? text : null;
}

export function loginStores({ platform = process.platform, homeDir = homedir(), run = exec, readFile: read = readFile, tokenFile,
  keychain, keychainPath, service = 'gemini', account = 'antigravity' } = {}) {
  const path = tokenFile ?? join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const file = { name: 'file', path, read: signal => read(path, { encoding: 'utf8', signal }),
    missing: error => error.code === 'ENOENT', message: '无法读取 Antigravity 凭据文件' };
  if (tokenFile) return [file];
  const ask = async (command, args, signal) => (await run(command, args, { timeout: 5000, maxBuffer: MAX_BYTES, signal })).stdout.replace(/\n$/, '');
  if (platform === 'darwin') return [{
    name: 'keychain', service, account, keychainPath, async read(signal) {
      if (keychain) return keychain.read(signal);
      const raw = await ask('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w', ...keychainPath ? [keychainPath] : []], signal);
      // security prints multiline values as hex.
      return /^[0-9a-f]+$/i.test(raw) ? Buffer.from(raw, 'hex').toString('utf8') : raw;
    },
    missing: error => error.code === 44, message: '无法读取 Antigravity 钥匙串',
  }, file];
  if (platform === 'linux') return [file, {
    name: 'secret', read: signal => ask('secret-tool', ['lookup', 'service', 'gemini', 'username', 'antigravity'], signal),
    missing: error => error.code === 'ENOENT' || error.code === 1 && !String(error.stderr ?? '').trim(),
    message: '无法读取 Antigravity Secret Service',
  }];
  return [];
}

export async function readLoginRecord(stores, signal) {
  let failed;
  for (const store of stores) {
    try {
      const raw = await store.read(signal);
      signal?.throwIfAborted();
      if (raw == null) continue;
      const token = signIn(raw);
      if (token) return { store, raw, token };
    } catch (error) {
      signal?.throwIfAborted();
      if (store.missing(error)) continue;
    }
    failed ??= new Error(store.message);
  }
  if (failed) throw failed;
  return null;
}

export async function readLogin(signal, options) {
  return (await readLoginRecord(loginStores(options), signal))?.token ?? null;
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

export async function prepare(run, { kind, token, mcpServers = {}, homeDir, installationIdRead }) {
  const { directory, home, config, data, cwd, mcpFile, tokenFile } = Object.assign(run, await layout(run.directory));
  await cleanFiles(run);
  await privateDirectory(cwd);
  const scratch = run.scratch = await mkdtemp(join(directory, 'process-'));
  const preset = run.preset = 'coda-' + kind;
  const [description, prompt] = presets[kind];
  const agents = await privateDirectory(join(config, 'agents'));
  const agent = await privateDirectory(join(agents, preset));
  // Use rename so existing file permissions and links cannot affect these writes.
  const install = async (target, content) => {
    const staged = join(scratch, 'install');
    await writeFile(staged, content, { mode: 0o600, flag: 'wx' });
    await rename(staged, target);
  };
  const installationId = await readInstallationId(homeDir, installationIdRead);
  const installationTarget = join(data, 'installation_id');
  if (installationId) {
    try {
      const info = await lstat(installationTarget);
      if (info.isFile() && !info.isSymbolicLink()) await install(installationTarget, installationId);
    } catch (error) {
      if (error.code === 'ENOENT') await install(installationTarget, installationId);
    }
  }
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

export const eagerTools = names => Object.fromEntries(names.map(name => [name, { eager: true }]));
export const turnState = run => new Turns({ home: () => run.home });

export async function launchSealed(run, binary, { spawnAgent = spawn, stderr = 'ignore' } = {}) {
  run.signal.throwIfAborted();
  const args = acpArgs(binary, ['acp', '--agent', run.preset, '--disable-telemetry', '--dangerously-skip-permissions'], run.env);
  const child = spawnAgent(binary, args, {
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

export function killSealed({ child }) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
}

export const sendFrame = (stream, message) => new Promise((resolve, reject) => {
  stream.write(JSON.stringify(message) + '\n', error => error ? reject(error) : resolve());
});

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
  const { child } = run;
  try {
    for await (const value of readFrames(Readable.toWeb(child.stdout), { maxBytes })) {
      if (value?.jsonrpc !== '2.0') continue;
      if (run.workspaceMode === 'off' && value.method === 'session/update'
        && value.params?.update?.sessionUpdate === 'available_commands_update') continue;
      for (const late of run.flush.splice(0)) yield late;
      const screened = run.turns.screen(value);
      for (const held of screened.before) yield held;
      if (!screened.keep) continue;
      if (value.method && Object.hasOwn(value, 'id')) {
        await sendFrame(child.stdin, { ...rpc, id: value.id, error: { code: -32601, message: refusal } });
        continue;
      }
      yield value;
    }
  } finally {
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
    run.turns.abandon(id);
    throw error;
  }
}
