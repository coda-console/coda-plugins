// Parked behind CODA_CODEX_TEST_LEND. Only the native app-server belongs in the guest.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitAuthFile, readAuthFile } from './lend-auth.mjs';
import { resolveLayer, runLend } from './lend.mjs';
import { borrowedConfig, borrowedModels, cliArgs, nativeCodex } from './isolated-config.mjs';
import { hostCodexHome, prepareSealedRoot, readBundledCatalog } from './sealed-catalog.mjs';

const catalogFile = '.codex/model-catalog.json';
const config = borrowedConfig('/workspace/view/home/' + catalogFile);
const endpoints = ['chatgpt.com:443', 'api.openai.com:443'];

export function testManifest(options) {
  return resolveLayer(process.env.CODA_CODEX_TEST_MANIFEST, process.env.CODA_CODEX_TEST_SHA256, options);
}

export function codexAdapter({ source, modelProxy, report } = {}) {
  if (process.env.CODA_CODEX_TEST_LEND !== '1') throw new Error('Codex Layer 出借仅供测试');
  const home = hostCodexHome(process.env);
  const descriptor = {
    schema: 'lend@1', name: 'Codex', requires: ['credentials', 'workspace', 'credential-writeback'],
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
        TMPDIR: '/workspace/view/home/.tmp', // 2026-12-16 HVF 实测，Layer 提供的可写临时目录。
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
    credentials: [{ id: 'codex-auth', version: 'v1', path: '/workspace/view/home/.codex/auth.json', format: 'json', writeback: true, stagingPrefix: '.auth-' }],
  };
  return {
    descriptor,
    async readCredential(signal) {
      try {
        const { data, revision } = await readAuthFile(home, signal);
        report?.({ hasTokens: Boolean(data && JSON.parse(data)?.tokens?.refresh_token) });
        return data ? { data: data.toString('base64'), revision } : { data: null };
      } catch (error) {
        report?.({ fault: '出借机读取 Codex 登录失败' });
        throw error;
      }
    },
    async commitCredential(params, signal) {
      try {
        const reply = await commitAuthFile(home, params, signal);
        report?.({ fault: reply.result === 'conflict' ? 'Codex 登录写回冲突，出借机登录已变化，请重试' : reply.reason ?? null });
        return reply;
      } catch (error) {
        report?.({ fault: signal?.aborted || error.name === 'TimeoutError' ? '出借机写回 Codex 登录超时' : '出借机写回 Codex 登录失败' });
        throw error;
      }
    },
    idle: () => false,
  };
}

// The outer process speaks ACP. Only the child serving codex-acp's private app-server pipe runs lend.
export async function testLend(root) {
  const { startIsolatedAcp } = await import('./sealed-entry.mjs');
  for (const name of ['CODEX_PATH', 'DEFAULT_AUTH_REQUEST', 'ACP_DEBUG', 'APP_SERVER_LOGS', 'MODEL_PROVIDER']) delete process.env[name];
  // codex-acp supplies a thread-level features table, replacing the CLI's -c setting.
  process.env.CODEX_CONFIG = JSON.stringify(config);
  process.env.INITIAL_AGENT_MODE = 'agent-full-access';
  const launch = { command: process.execPath, args: [fileURLToPath(import.meta.url)], env: process.env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] };
  const label = 'Layer Codex';
  await startIsolatedAcp({ root, label, workspace: '/workspace/view/ws', mounted: true, launch, ...lendSession() });
}

// ready() can fail before an ACP reply reaches the listener. Consume the fault
// here so the next turn can reach Codex and retry the refresh.
export function lendSession() {
  const lend = {};
  return { lend, ready(_, { method }) {
    if (!lend.fault || !['account/read', 'thread/start', 'thread/resume', 'turn/start'].includes(method)) return;
    const reason = lend.fault;
    lend.fault = null;
    throw new Error(reason);
  } };
}

if (import.meta.main) {
  const { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback } = process.env;
  const stop = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());
  const report = state => process.send(state);
  const adapter = codexAdapter({ report });
  // Probe outside the guest HOME so even the CLI's startup files stay separate from Layer's virtual login.
  const scratch = await mkdtemp(join(tmpdir(), 'codex-bundled-'));
  try {
    const bundled = await readBundledCatalog(prepareSealedRoot(scratch), { executable: adapter.descriptor.harness.source, signal: stop.signal });
    adapter.descriptor.home.files = { [catalogFile]: JSON.stringify({ models: borrowedModels(bundled) }) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const proxy = process.env.CODA_CODEX_TEST_MODEL;
  if (proxy) {
    adapter.descriptor.harness.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE = 'https://model.layer.test/oauth/token';
    adapter.descriptor.network = { tcpDefault: 'deny', tlsRoots: process.env.CODA_CODEX_TEST_TLS_ROOTS, tcp: { 'model.layer.test:443': proxy } };
    adapter.descriptor.home.files['.codex/config.toml'] = `model = "gpt-5.4"
chatgpt_base_url = "https://model.layer.test/backend-api"
model_provider = "offline"
[model_providers.offline]
name = "Offline"
base_url = "https://model.layer.test/v1"
wire_api = "responses"
requires_openai_auth = true
`;
  }
  const { code, readiness, signal } = await runLend(adapter, { directory, callback, signal: stop.signal, manifest: testManifest(),
    onState({ phase, projectEnvironment }) {
      if (phase === 'running') process.send({ projectEnvironment });
    },
    onLog: log => console.error(log.message) });
  if (readiness?.installed === false) report({ fault: readiness.catalog.reason });
  else if (signal || code) report({ fault: code === 125 ? 'Layer 会话失败' : `Codex 出借运行器异常退出（${signal ?? code}）` });
  process.exitCode = code ?? 1;
  process.stdin.destroy();
}
