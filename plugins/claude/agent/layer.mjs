// Claude Code in Layer (lend@1 `transparent-stdio`, README「Layer 出借」): only the CLI the SDK starts runs in the guest, one
// `layer-lend run` per query. The SDK, the ACP adapter, the login source and the model catalog stay on the lender.
import { createHash, hash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createReadStream, readFileSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { PassThrough } from 'node:stream';
import plugin from '../package.json' with { type: 'json' };
import { claudeBinary } from '../scripts/sign-in.mjs';
import { keychainService, lendAuth } from './lend-auth.mjs';
import { locate, resolveLayer, runLend } from './lend.mjs';

export const GUEST_HOME = '/workspace/view/home';
const REQUIRES = ['workspace', 'transparent-stdio'];
const WITH_LOGIN = [...REQUIRES, 'credentials', 'credential-writeback'];
const SECURITY = '/usr/bin/security';
const MCP_CONFIG = '.coda-mcp.json';
// The guest's 127.0.0.1 is its own. A lender's loopback service (the MCP loopback, a local model endpoint) is reached by name.
const LOOPBACK = 'loopback.layer.test';
// Claude Code's own variables. The rest of the lender's environment (its locale too: the template's is the one run on HVF)
// stays out of the guest.
const OWN = /^(?:(?:CLAUDE|ANTHROPIC|ENABLE|DISABLE|BUN|MCP)_\w+|TZ|SHELL)$/;
// Measured on HVF with Claude Code 2.1.333 (agent-layer lend/tests/claude-transparent.test.mjs): no managed settings, no git,
// and no keychain of the project machine's.
const ABSENT = ['/Library', '/Library/Application Support/ClaudeCode/managed-mcp.json',
  '/Library/Application Support/ClaudeCode/managed-settings.d', '/Library/Application Support/ClaudeCode/managed-settings.json',
  '/Library/Managed Preferences/com.anthropic.claudecode.plist', '/Library/Managed Preferences/unknown/com.anthropic.claudecode.plist',
  '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation',
  '/bin', '/bin/git', '/bin/security', '/bin/sh', '/etc', '/lib', '/sbin', '/usr/bin/git', '/var'];

export function layerManifest(env = process.env, options) {
  return resolveLayer(env.CODA_CLAUDE_TEST_LAYER_MANIFEST, env.CODA_CLAUDE_TEST_LAYER_SHA256, options);
}

function nativeLogin(env) {
  return !env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN && !env.CLAUDE_CODE_OAUTH_TOKEN && !env.CODA_CLAUDE_OAUTH_TOKEN_FILE;
}

// Catalog discovery and isolated sessions run in separate processes. Share only the digest, never a release's verdict.
async function cliDigest(state) {
  const path = claudeBinary();
  const { size, mtimeNs, ctimeNs } = await stat(path, { bigint: true });
  const key = JSON.stringify([path, String(size), String(mtimeNs), String(ctimeNs)]);
  const cache = state && join(state, 'claude-cli-sha256.json');
  if (cache) {
    const saved = await readFile(cache, 'utf8').then(JSON.parse).catch(() => null);
    if (saved?.key === key) return saved.sha256;
  }
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  const sha256 = digest.digest('hex');
  if (cache) await writeFile(cache, JSON.stringify({ key, sha256 })).catch(() => {});
  return sha256;
}

// Used by both catalog discovery and the session. A setup token file overrides the provider flags in sdkEnvironment.
export async function layerUnready(manifest, signal, env = process.env) {
  if (env.CODA_CLAUDE_OAUTH_TOKEN_FILE === undefined) {
    const cloud = ['Bedrock', 'Vertex', 'Foundry'].find(name => /^(1|true|yes|on)$/i.test(env['CLAUDE_CODE_USE_' + name.toUpperCase()]));
    if (cloud) return `${cloud} 依赖出借机的云服务凭据文件`;
  }
  const { message } = await locate(manifest, { schema: 'lend@1', requires: nativeLogin(env) ? WITH_LOGIN : REQUIRES }, signal);
  if (message) return message;
  // locate verifies the artifacts but does not return the manifest. Check the bytes used for the gate against the same pin.
  const bytes = await readFile(manifest.path).catch(() => null);
  if (!bytes || hash('sha256', bytes) !== manifest.sha256) return '出借运行器制品清单摘要不符';
  const { importCoverage } = JSON.parse(bytes);
  if (!importCoverage) return 'Layer 制品清单缺少 importCoverage，无法核对 Claude 导入';
  if (importCoverage.schema !== 'layer-imports@2') return 'Layer 制品的导入报告格式不受支持';
  const sha256 = await cliDigest(env.CODA_PLUGIN_STATE).catch(() => null);
  if (!sha256) return '无法核对 Claude CLI 二进制摘要';
  const app = importCoverage.apps?.claude;
  if (app?.sha256 !== sha256) return `Layer 制品未登记本版 Claude（SDK ${plugin.dependencies['@anthropic-ai/claude-agent-sdk']}，SHA-256 ${sha256.slice(0, 12)}）`;
  if (app.status === 'unchecked') return 'Layer 构建时未核对本版 Claude 的导入（unchecked）';
  if (app.counts?.uncovered > 0) return `Layer 未覆盖本版 Claude 的 ${app.counts.uncovered} 个导入`;
  if (app.status !== 'covered' || app.counts?.uncovered !== 0) return 'Layer 未能确认本版 Claude 的导入覆盖';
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

// `spawnClaudeCodeProcess` through `layer-lend run`. Its private directory holds the session's HOME (`<directory>/home`), so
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
    onLog: log => stderr.write(`layer-lend: ${log.message}\n`) })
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
