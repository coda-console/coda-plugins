// Parked behind CODA_CODEX_TEST_LEND. Only the native app-server belongs in the guest.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignInAgain } from '../lib/errors.mjs';
import { authOf } from '../scripts/manager.mjs';
import { CodexLoginError } from './errors.mjs';
import { runLend } from './lend.mjs';
import { borrowedConfig, borrowedModels, cliArgs, nativeCodex } from './isolated-config.mjs';
import { hostCodexHome, prepareSealedRoot, readBundledCatalog } from './sealed-catalog.mjs';

const catalogFile = '.codex/model-catalog.json';
const config = borrowedConfig('/workspace/view/home/' + catalogFile);
const loginFile = () => join(hostCodexHome(process.env), 'auth.json');
const endpoints = ['chatgpt.com:443', 'api.openai.com:443'];

export function codexAdapter({ source, modelProxy } = {}) {
  if (process.env.CODA_CODEX_TEST_LEND !== '1') throw new Error('Codex Layer 出借仅供测试');
  const auth = loginFile();
  const descriptor = {
    schema: 'lend@1', name: 'Codex', requires: ['credentials', 'workspace', 'idle-snapshot'],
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
    // With bundled skills disabled, pre-create the empty directory. Without it Layer 22e416a
    // refuses the snapshot because of live CoreFoundation objects.
    home: { directories: ['.codex', '.codex/sqlite', '.codex/skills'] },
    view: { directories: ['home/.codex', 'home/.codex/tmp', 'home/.codex/tmp/arg0-macos'] },
    exec: {
      rules: [
        { path: '/usr/bin/sandbox-exec', action: 'refuse', errno: 'EPERM' },
        ...['/bin/zsh', '/bin/bash', '/bin/sh'].map(path => ({ path, action: 'provider' })),
      ],
      env: { inherit: ['TERM', 'LANG'] },
    },
    network: { tcpDefault: 'direct', tcp: modelProxy ? Object.fromEntries(endpoints.map(host => [host, modelProxy])) : {} },
    credentials: [{ id: 'codex-auth', version: 'v1', path: '/workspace/view/home/.codex/auth.json', format: 'json' }],
  };
  // turn/start can be answered while the turn is still running.
  const turns = new Set();
  return {
    descriptor,
    readCredential: signal => readFile(auth, { signal }),
    onFrame({ method, params }) {
      if (method === 'turn/started') turns.add(params.turn.id);
      if (method === 'turn/completed') turns.delete(params.turn.id);
    },
    idle: () => turns.size === 0,
  };
}

// The outer process speaks ACP. Only the child serving codex-acp's private app-server pipe runs lend.
export async function testLend(root) {
  const { startIsolatedAcp } = await import('./sealed-entry.mjs');
  for (const name of ['CODEX_PATH', 'DEFAULT_AUTH_REQUEST', 'ACP_DEBUG', 'APP_SERVER_LOGS', 'MODEL_PROVIDER']) delete process.env[name];
  // codex-acp supplies a thread-level features table, replacing the CLI's -c setting.
  process.env.CODEX_CONFIG = JSON.stringify(config);
  process.env.INITIAL_AGENT_MODE = 'agent-full-access';
  const launch = { command: process.execPath, args: [fileURLToPath(import.meta.url)], env: process.env };
  const label = 'Layer Codex';
  function refresh() {
    throw new CodexLoginError(new SignInAgain('虚拟 auth.json 只读，无法续期 ChatGPT 登录，请在出借机更新登录后新建会话'), label);
  }
  // The guest keeps its file login. Check its expiry without handing tokens to codex-acp.
  let expires;
  await startIsolatedAcp({ root, label, workspace: '/workspace/view/ws', mounted: true, launch, refresh,
    async ready(_, { method }) {
      if (!['account/read', 'thread/start', 'thread/resume', 'turn/start'].includes(method)) return;
      if (expires === undefined) {
        try {
          const auth = JSON.parse(await readFile(loginFile(), 'utf8'));
          expires = auth.tokens ? authOf(auth).expires : Infinity;
        } catch { throw new CodexLoginError(new SignInAgain('无法读取出借机的 auth.json'), label); }
      }
      if (expires <= Date.now() + 60_000) refresh();
    } });
}

if (import.meta.main) {
  const { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback } = process.env;
  const stop = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());
  const adapter = codexAdapter();
  // Probe outside the guest HOME so even the CLI's startup files stay separate from Layer's virtual login.
  const scratch = await mkdtemp(join(tmpdir(), 'codex-bundled-'));
  try {
    const bundled = await readBundledCatalog(prepareSealedRoot(scratch), { executable: adapter.descriptor.harness.source, signal: stop.signal });
    adapter.descriptor.home.files = { [catalogFile]: JSON.stringify({ models: borrowedModels(bundled) }) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const { CODA_CODEX_TEST_MANIFEST: path, CODA_CODEX_TEST_SHA256: sha256, CODA_CODEX_TEST_MODEL: proxy } = process.env;
  if (proxy) {
    adapter.descriptor.network = { tcpDefault: 'deny', tcp: { 'model.layer.test:8080': proxy } };
    adapter.descriptor.home.files['.codex/config.toml'] = `model = "gpt-5.4"
chatgpt_base_url = "http://model.layer.test:8080/backend-api"
model_provider = "offline"
[model_providers.offline]
name = "Offline"
base_url = "http://model.layer.test:8080/v1"
wire_api = "responses"
requires_openai_auth = true
`;
  }
  const { code, readiness } = await runLend(adapter, { directory, callback, signal: stop.signal, manifest: { path, sha256 },
    onLog: log => console.error(log.message) });
  if (readiness?.installed === false) console.error(readiness.catalog.reason);
  process.exitCode = code ?? 1;
  process.stdin.destroy();
}
