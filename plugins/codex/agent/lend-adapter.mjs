// Parked behind CODA_CODEX_TEST_LEND. Only the native app-server belongs in the guest.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runLend } from './lend.mjs';
import { nativeCodex } from './isolated-config.mjs';
import { hostCodexHome } from './sealed-catalog.mjs';

const endpoints = ['chatgpt.com:443', 'api.openai.com:443'];

export function codexAdapter({ source, modelProxy } = {}) {
  if (process.env.CODA_CODEX_TEST_LEND !== '1') throw new Error('Codex Layer 出借仅供测试');
  const auth = join(hostCodexHome(process.env), 'auth.json');
  const descriptor = {
    schema: 'lend@1', name: 'Codex', requires: ['credentials', 'workspace', 'idle-snapshot'],
    limits: {
      heapMiB: 64, // 2026-12-16 HVF 实测，Codex 0.177.3 的客体堆额度。
      threadMiB: 128, // 2026-12-16 HVF 实测，在用线程栈与线程局部存储总额度。
      maxThreads: 256, // 2026-12-16 HVF 实测，会话累计创建的工作线程上限。
    },
    harness: {
      source: source ?? nativeCodex(),
      // 2026-12-16 HVF 实测，出借时命令在项目机执行，读不到客体 HOME 里的 shell 快照。
      argv: ['app-server', '-c', 'features.shell_snapshot=false'],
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

// Native app-server stdio only. Core never sets these test variables.
export async function testLend(options) {
  const adapter = codexAdapter();
  const { CODA_CODEX_TEST_MANIFEST: path, CODA_CODEX_TEST_SHA256: sha256, CODA_CODEX_TEST_MODEL: proxy } = process.env;
  if (proxy) {
    adapter.descriptor.network = { tcpDefault: 'deny', tcp: { 'model.layer.test:8080': proxy } };
    adapter.descriptor.home.files = { '.codex/config.toml': `model = "gpt-5.4"
cli_auth_credentials_store = "file"
model_provider = "offline"
[model_providers.offline]
name = "Offline"
base_url = "http://model.layer.test:8080/v1"
wire_api = "responses"
requires_openai_auth = true
` };
  }
  const { code, readiness } = await runLend(adapter, { ...options, manifest: { path, sha256 },
    onLog: log => console.error(log.message) });
  if (readiness?.installed === false) console.error(readiness.catalog.reason);
  return code ?? 1;
}
