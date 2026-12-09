// What a packaged session with no model service chosen runs as its Codex (isolated-entry.mjs): the account bridge
// (accounts.mjs) in front of the sandboxed native CLI, which has a Codex home of its own and so no login. The bridge signs it
// in with tokens only (`chatgptAuthTokens`): of the managed accounts when Coda manages them (「多账号」, the space's hosting),
// else of this machine's own Codex login, whose auth.json and configuration stay outside the sandbox.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AppServer } from '../scripts/app-server.mjs';
import { withAccountHome } from '../scripts/codex.mjs';
import { readAuth, tokenGeneration } from '../scripts/manager.mjs';
import { isRemoteMode, usesAccountBridge } from '../lib/config.mjs';
import { runAccountBridge, sourceOf } from './accounts.mjs';

// This machine's own Codex login (`CODEX_HOME`, or ~/.codex), leased the way a managed account is (scripts/manager.mjs): read
// from its auth.json, and renewed by Codex itself in that home when it is near its expiry or was rejected.
function machineLogin(env) {
  const home = env.CODEX_HOME || join(homedir(), '.codex');
  return {
    selected: () => ({ id: 'local', name: '本机登录' }),
    async tokens(_, { refresh = false, rejectedGeneration = null } = {}) {
      let current = readAuth(home);
      const generation = () => tokenGeneration(current.tokens.accessToken);
      if (current.expires <= Date.now() + 60_000 || (refresh && (!rejectedGeneration || rejectedGeneration === generation()))) {
        await withAccountHome(home, server => server.request('account/read', { refreshToken: true }), { env });
        current = readAuth(home);
      }
      return { tokens: current.tokens, generation: generation() };
    },
    close() {},
  };
}

const env = process.env, { command, args, cwd, env: sandboxed } = JSON.parse(env.CODA_PACKAGED_LAUNCH);
runAccountBridge({ env, source: usesAccountBridge(env) ? sourceOf(env) : machineLogin(env), strict: isRemoteMode(env), home: null,
  makeServer: options => new AppServer({ ...options, command: [command, ...args], cwd, env: sandboxed }) });
