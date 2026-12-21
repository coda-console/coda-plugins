// Claude Code in Nocturne (lend@1 `transparent-stdio`, README「Nocturne 出借」): only the CLI the SDK starts runs in the guest, one
// `nocturne-lend run` per query. The SDK, the ACP adapter, the login source and the model catalog stay on the lender.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createReadStream, readFileSync } from 'node:fs';
import { open, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { claudeBinary } from '../scripts/sign-in.mjs';
import { keychainService, lendAuth } from './lend-auth.mjs';
import { compatibility, probeFile, selectLayer, runLend } from './lend.mjs';

export const GUEST_HOME = '/workspace/view/home';
const REQUIRES = ['workspace', 'transparent-stdio'];
const WITH_LOGIN = [...REQUIRES, 'credentials', 'credential-writeback'];
const SECURITY = '/usr/bin/security';
const MCP_CONFIG = '.coda-mcp.json';
// The guest's 127.0.0.1 is its own. A lender's loopback service (the MCP loopback, a local model endpoint) is reached by name.
const LOOPBACK = 'loopback.nocturne.test';
// Claude Code's own variables. The rest of the lender's environment (its locale too: the template's is the one run on HVF)
// stays out of the guest.
const OWN = /^(?:(?:CLAUDE|ANTHROPIC|ENABLE|DISABLE|BUN|MCP)_\w+|TZ|SHELL)$/;
// Measured on HVF with Claude Code 2.1.333 (nocturne lend/tests/claude-transparent.test.mjs): no managed settings, no git,
// and no keychain of the project machine's.
const ABSENT = ['/Library', '/Library/Application Support/ClaudeCode/managed-mcp.json',
  '/Library/Application Support/ClaudeCode/managed-settings.d', '/Library/Application Support/ClaudeCode/managed-settings.json',
  '/Library/Managed Preferences/com.anthropic.claudecode.plist', '/Library/Managed Preferences/unknown/com.anthropic.claudecode.plist',
  '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation',
  '/bin', '/bin/git', '/bin/security', '/bin/sh', '/etc', '/lib', '/sbin', '/usr/bin/git', '/var'];

function nativeLogin(env) {
  return !env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN && !env.CLAUDE_CODE_OAUTH_TOKEN && !env.CODA_CLAUDE_OAUTH_TOKEN_FILE;
}

async function cliDigest(path, state) {
  const { size, mtimeNs, ctimeNs } = await stat(path, { bigint: true });
  const key = JSON.stringify([path, String(size), String(mtimeNs), String(ctimeNs)]);
  const cache = state && join(state, 'claude-cli-sha256.json');
  if (cache) {
    const saved = await readFile(cache, 'utf8').then(JSON.parse).catch(() => null);
    if (saved?.key === key && saved.sha256) return saved.sha256;
  }
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  const sha256 = digest.digest('hex');
  if (cache) await writeFile(cache, JSON.stringify({ key, sha256 })).catch(() => {});
  return sha256;
}

// Read the same dyld_cache_header.uuid as Nocturne without loading the cache or running imports.
async function importKey(layer, cli, signal) {
  const { stdout } = await promisify(execFile)('/usr/sbin/sysctl', ['-n', 'kern.osversion'], { env: {}, timeout: 1000, signal });
  const file = await open('/System/Cryptexes/OS/System/Library/dyld/dyld_shared_cache_arm64e');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(16), 0, 16, 88);
    if (stdout.trim() && bytesRead === 16) return JSON.stringify([layer, cli, stdout.trim(), buffer.toString('hex')]);
  } finally { await file.close(); }
}

async function localImports(directory, layer, cli, sha256, state, signal) {
  const key = state && await importKey(layer.sha256, sha256, signal).catch(() => null);
  const cache = key && join(state, 'claude-nocturne-imports.json');
  if (cache) {
    const saved = await readFile(cache, 'utf8').then(JSON.parse).catch(() => null);
    if (saved?.key === key) {
      if (saved.uncovered === 0) return 'covered';
      if (saved.uncovered > 0) return 'uncovered';
    }
  }

  const { stdout, code, killed } = await probeFile(join(directory, layer.path), ['imports', cli],
    { env: {}, signal, timeout: 5000, killSignal: 'SIGKILL' }).then(({ stdout }) => ({ stdout, code: 0 }), error => error);
  if (killed || (code !== 0 && code !== 1)) return 'check-failed';
  let report;
  try { report = JSON.parse(stdout); } catch { return 'check-failed'; }
  if (report?.schema !== 'nocturne-imports@2' || report.sha256 !== sha256) return 'check-failed';
  const { status, counts, arch, dyldCache } = report;
  const count = counts?.uncovered;
  const covered = code === 0 && status === 'covered' && count === 0;
  const gap = code === 1 && status === 'uncovered' && Number.isInteger(count) && count > 0;
  if (!covered && !gap) return 'check-failed';
  const complete = arch && dyldCache?.osBuild && dyldCache.uuid
    && ['cache', 'errno', 'guard', 'nocturne'].every(k => Number.isInteger(counts[k]));
  if (!complete) return 'check-failed';
  // Share only conclusive results across catalog and session processes. Retry transient failures.
  if (cache) await writeFile(cache, JSON.stringify({ key, uncovered: count })).catch(() => {});
  return status;
}

// Used by both catalog discovery and the session. A setup token file overrides the provider flags in sdkEnvironment.
export async function layerUnready(candidates, signal, env = process.env, binding) {
  const cloud = env.CODA_CLAUDE_OAUTH_TOKEN_FILE === undefined &&
    ['Bedrock', 'Vertex', 'Foundry'].find(name => /^(1|true|yes|on)$/i.test(env['CLAUDE_CODE_USE_' + name.toUpperCase()]));
  const selected = await selectLayer(candidates, { schema: 'lend@1', requires: nativeLogin(env) ? WITH_LOGIN : REQUIRES }, signal, {
    binding,
    async check(result, release) {
      if (cloud) return result;
      const status = await importStatus(dirname(release.path), result.manifest, env.CODA_PLUGIN_STATE, signal);
      return status === 'covered' ? result : { ...compatibility(status, result.version), fallback: true };
    },
  });
  if (cloud && (selected.supported || selected.fallback))
    return { code: 'cloud-login', fallback: !binding, message: `${cloud} 依赖出借机的云服务凭据文件` };
  return selected;
}

async function importStatus(directory, { importCoverage, artifacts, files }, state, signal) {
  if (!importCoverage) return 'unchecked';
  if (importCoverage.schema !== 'nocturne-imports@2') return 'check-failed';
  let cli, sha256;
  try {
    cli = claudeBinary();
    sha256 = await cliDigest(cli, state);
  } catch { return 'check-failed'; }
  const app = importCoverage.apps?.claude;
  if (app?.sha256 !== sha256) return 'unregistered';
  if (app.status === 'unchecked') return 'unchecked';
  if (app.status === 'uncovered' && app.counts?.uncovered > 0) return 'uncovered';
  if (app.status !== 'covered' || app.counts?.uncovered !== 0) return 'check-failed';
  return localImports(directory, (files ?? artifacts).find(a => a?.name === 'nocturne'), cli, sha256, state, signal);
}

// The SDK's launch as a lend@1 description. Paths under the private HOME are the guest's; the MCP configuration goes into it.
export function claudeDescriptor({ command, args, env }, home) {
  const tcp = {}, files = {};
  const guest = path => {
    const rest = relative(home, path);
    if (!rest) return GUEST_HOME;
    if (!rest.startsWith('..') && !isAbsolute(rest)) return GUEST_HOME + '/' + rest;
  };
  const url = value => value.replace(/^(https?):\/\/(?:127\.0\.0\.1|localhost)(?::(\d+))?(?=[/?#]|$)/, (_, scheme, port = scheme === 'https' ? '443' : '80') => {
    tcp[`${LOOPBACK}:${port}`] = `127.0.0.1:${port}`;
    return `${scheme}://${LOOPBACK}:${port}`;
  });
  const argv = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mcp-config') {
      const config = JSON.parse(readFileSync(args[++i], 'utf8'));
      for (const server of Object.values(config.mcpServers ?? {})) if (typeof server.url === 'string') server.url = url(server.url);
      files[MCP_CONFIG] = JSON.stringify(config);
      argv.push('--mcp-config', `${GUEST_HOME}/${MCP_CONFIG}`);
    } else argv.push(args[i].replace(/^(--[\w-]+=)?(\/.*)$/, (arg, flag = '', path) => guest(path) ? flag + guest(path) : arg));
  }
  const vars = {};
  for (const [name, value] of Object.entries(env)) {
    // The lender's native credential store is not the guest's.
    if (!OWN.test(name) || typeof value !== 'string' || name === 'CLAUDE_SECURESTORAGE_CONFIG_DIR') continue;
    if (name === 'CLAUDE_CODE_TMPDIR') vars[name] = GUEST_HOME + '/.tmp';
    // SHELL is the project machine's. Another lender path means nothing in the guest.
    else if (name !== 'SHELL' && value.startsWith('/')) { if (guest(value)) vars[name] = guest(value); }
    else vars[name] = url(value);
  }
  const native = nativeLogin(env);
  if (native) vars.USER = 'claude';
  return {
    schema: 'lend@1', name: 'Claude Code', requires: native ? WITH_LOGIN : REQUIRES,
    ...native && { credentials: [{ id: 'login', version: 'v1', format: 'json', writeback: true,
      path: vars.CLAUDE_CONFIG_DIR + '/.credentials.json', keychainService: keychainService(vars.CLAUDE_CONFIG_DIR), keychainAccount: vars.USER }] },
    harness: { source: command, jit: true, argv, env: vars },
    home: { directories: ['.claude'], ...Object.keys(files).length && { files } },
    view: { absent: native ? ABSENT : [...ABSENT, SECURITY] },
    exec: { rules: [native ? { path: SECURITY, action: 'provider' } : { path: SECURITY, action: 'refuse', errno: 'ENOENT' }] },
    network: { tcp },
    limits: { heapMiB: 64, threadMiB: 112 },
  };
}

// `spawnClaudeCodeProcess` through `nocturne-lend run`. Its private directory holds the session's HOME (`<directory>/home`), so
// what Claude Code keeps there (its history by cwd) is the lender's private HOME, across runs. `onRunning` is told where the
// workspace was mounted, the guest's cwd.
export function lendProcess(launch, { manifest, callback, home, onRunning, security, stderr = process.stderr }) {
  // A launch that cannot be described (its MCP configuration unreadable) fails here, before there is a process to wait for.
  const descriptor = claudeDescriptor(launch, home);
  const adapter = { descriptor, idle: () => false, ...descriptor.credentials && lendAuth(launch.env, stderr, security) };
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), killed: false, exitCode: null, signalCode: null });
  const stop = new AbortController();
  child.kill = () => {
    child.killed = true;
    stop.abort();
    return true;
  };
  runLend(adapter, { manifest, directory: dirname(home), callback, input: child.stdin, output: child.stdout, stderr, signal: stop.signal,
    onState({ phase, projectEnvironment }) { if (phase === 'running') onRunning?.(projectEnvironment); },
    onLog: log => stderr.write(`nocturne-lend: ${log.message}\n`) })
    .then(({ code, signal, readiness }) => {
      child.stdout.end();
      if (readiness?.installed === false) child.emit('error', new Error(readiness.catalog.reason));
      Object.assign(child, { exitCode: code ?? null, signalCode: signal ?? null });
      child.emit('exit', child.exitCode, child.signalCode);
    }, error => {
      child.stdout.end();
      child.emit('error', error);
      child.emit('exit', null, null);
    });
  return child;
}
