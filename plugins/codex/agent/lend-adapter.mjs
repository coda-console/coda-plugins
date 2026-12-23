// Parked behind CODA_CODEX_TEST_LEND. Only the native app-server belongs in the guest.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLend } from './lend.mjs';
import { borrowedConfig, borrowedModels, cliArgs, nativeCodex } from './isolated-config.mjs';
import { prepareSealedRoot, readBundledCatalog } from './sealed-catalog.mjs';

const catalogFile = '.codex/model-catalog.json';
const config = { ...borrowedConfig('/workspace/view/home/' + catalogFile), cli_auth_credentials_store: 'ephemeral' };
const endpoints = ['chatgpt.com:443', 'api.openai.com:443'];
// What Codex looks for in the workspace as it starts, read ahead by a runner with `startup-files` (lend.mjs leaves it out for one
// without). Traced on 0.177.3 through codex-acp with this configuration: `.git` (a linked worktree's is a file) and its HEAD, the
// project's config and hooks, and its rule, agent and skill directories. No AGENTS.md: `project_doc_max_bytes: 0` looks for none.
const startupFiles = ['.git', '.git/HEAD', '.codex', '.codex/config.toml', '.codex/hooks.json', '.codex/rules', '.codex/agents',
  '.codex/skills', '.agents/skills'];

export function codexAdapter({ source, modelProxy } = {}) {
  if (process.env.CODA_CODEX_TEST_LEND !== '1') throw new Error('Codex Nocturne 出借仅供测试');
  const descriptor = {
    schema: 'lend@1', name: 'Codex', requires: ['workspace'],
    limits: {
      heapMiB: 64, // 2026-12-16 HVF 实测，Codex 0.177.3 的客体堆额度。
      threadMiB: 128, // 2026-12-16 HVF 实测，在用线程栈与线程局部存储总额度。
      maxThreads: 256, // 2026-12-16 HVF 实测，会话累计创建的工作线程上限。
    },
    harness: {
      source: source ?? nativeCodex(),
      argv: ['app-server', ...cliArgs(config)],
      env: {
        RUST_MIN_STACK: '524288', // 2026-12-16 HVF 实测，Rust 工作线程栈设为 512 KiB。
        CODEX_HOME: '/workspace/view/home/.codex',
        CODEX_SQLITE_HOME: '/workspace/view/home/.codex/sqlite', // 2026-12-16 HVF 实测，私有 HOME 内可写。
        TMPDIR: '/workspace/view/home/.tmp', // 2026-12-16 HVF 实测，Nocturne 提供的可写临时目录。
      },
      sandbox: { argv: ['-c', 'sandbox_mode="danger-full-access"'] },
    },
    home: { directories: ['.codex', '.codex/sqlite'] },
    view: { directories: ['home/.codex', 'home/.codex/tmp', 'home/.codex/tmp/arg0-macos'] },
    exec: {
      rules: [
        { path: '/usr/bin/sandbox-exec', action: 'refuse', errno: 'EPERM' },
        ...['/bin/zsh', '/bin/bash', '/bin/sh'].map(path => ({ path, action: 'provider' })),
      ],
      env: { inherit: ['TERM', 'LANG'] },
    },
    network: { tcpDefault: 'direct', tcp: modelProxy ? Object.fromEntries(endpoints.map(host => [host, modelProxy])) : {} },
    credentials: [],
    startupFiles,
  };
  return { descriptor, idle: () => false };
}

// The outer process speaks ACP. Only the child serving codex-acp's private app-server pipe runs lend.
export async function testLend(root, located) {
  const { startIsolatedAcp } = await import('./sealed-entry.mjs');
  for (const name of ['CODEX_PATH', 'DEFAULT_AUTH_REQUEST', 'ACP_DEBUG', 'APP_SERVER_LOGS', 'MODEL_PROVIDER']) delete process.env[name];
  // codex-acp supplies a thread-level features table, replacing the CLI's -c setting.
  process.env.CODEX_CONFIG = JSON.stringify(config);
  process.env.INITIAL_AGENT_MODE = 'agent-full-access';
  const launch = { command: process.execPath, args: [fileURLToPath(import.meta.url), JSON.stringify(located)], env: process.env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] };
  await startIsolatedAcp({ root, workspace: '/workspace/view/ws', mounted: true, launch, ...await lendSession() });
}

export async function lendSession() {
  const { isolatedLogin } = await import('./sealed-entry.mjs');
  const label = 'Nocturne Codex', lend = {}, host = { ...process.env };
  // The guest's catalog path isn't mounted on the host doing the renewal.
  const config = borrowedConfig(undefined, true);
  const proxy = host.CODA_CODEX_TEST_MODEL;
  if (proxy) config.chatgpt_base_url = `https://${proxy}/backend-api`;
  const renewEnv = proxy && { CODEX_REFRESH_TOKEN_URL_OVERRIDE: `https://${proxy}/oauth/token`, SSL_CERT_FILE: host.CODA_CODEX_TEST_TLS_ROOTS };
  return { label, lend, ...isolatedLogin({ host, executable: nativeCodex(), config, label, lend, renewEnv }) };
}

if (import.meta.main) {
  const { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback } = process.env;
  const stop = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());
  const report = state => process.send(state);
  const adapter = codexAdapter();
  // Keep the CLI's startup files outside the guest HOME.
  const scratch = await mkdtemp(join(tmpdir(), 'codex-bundled-'));
  try {
    const bundled = await readBundledCatalog(prepareSealedRoot(scratch), { executable: adapter.descriptor.harness.source, signal: stop.signal });
    adapter.descriptor.home.files = { [catalogFile]: JSON.stringify({ models: borrowedModels(bundled) }) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const proxy = process.env.CODA_CODEX_TEST_MODEL;
  if (proxy) {
    adapter.descriptor.network = { tcpDefault: 'deny', tlsRoots: process.env.CODA_CODEX_TEST_TLS_ROOTS, tcp: { 'model.nocturne.test:443': proxy } };
    adapter.descriptor.home.files['.codex/config.toml'] = `model = "gpt-5.4"
chatgpt_base_url = "https://model.nocturne.test/backend-api"
model_provider = "offline"
[model_providers.offline]
name = "Offline"
base_url = "https://model.nocturne.test/v1"
wire_api = "responses"
requires_openai_auth = true
`;
  }
  const { code, readiness, signal } = await runLend(adapter, { directory, callback, signal: stop.signal, located: JSON.parse(process.argv[2]),
    onState({ phase, projectEnvironment }) {
      if (phase === 'running') process.send({ projectEnvironment });
    },
    onLog: log => console.error(log.message) });
  if (readiness?.installed === false) report({ fault: readiness.catalog.reason });
  else if (signal || code) report({ fault: code === 125 ? 'Nocturne 会话失败' : `Codex 出借运行器异常退出（${signal ?? code}）` });
  process.exitCode = code ?? 1;
  process.stdin.destroy();
}
