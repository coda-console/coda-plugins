// Parked. No production entry imports this module. Only the native app-server belongs in the guest.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeCodex } from './isolated-config.mjs';
import { hostCodexHome } from './sealed-catalog.mjs';

const endpoints = ['chatgpt.com:443', 'api.openai.com:443'];

export function codexAdapter({ source, modelProxy } = {}) {
  if (process.env.CODA_CODEX_TEST_LEND !== '1') throw new Error('Codex Layer 出借仅供测试');
  const auth = join(hostCodexHome(process.env), 'auth.json');
  const descriptor = {
    schema: 'lend@1', name: 'Codex', requires: ['credentials', 'workspace', 'idle-snapshot'],
    harness: {
      source: source ?? nativeCodex(), argv: ['app-server'],
      env: { CODEX_HOME: '/workspace/view/home/.codex', CODEX_SQLITE_HOME: '/workspace/view/home/.codex/sqlite',
        TMPDIR: '/workspace/view/home/.tmp' },
      sandbox: { argv: ['-c', 'sandbox_mode="danger-full-access"'] },
    },
    home: { directories: ['.codex', '.codex/sqlite'] },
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
