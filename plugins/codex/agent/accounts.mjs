// The account bridge: what codex-acp runs as its Codex (`CODEX_PATH`, set by entry.mjs) when the accounts are managed: 「多账号」
// (the setting `codex.multipleAccounts`) or the space's hosting (`codex.accountHosting`, host or remote). Between codex-acp and the
// real app-server, it signs the app-server in to the managed account chosen (the source), by handing it that account's tokens; they
// stay on this private pipe, below ACP and the session's journal. The source is this machine's managed accounts (scripts/manager.mjs)
// in local mode, the account service of this machine (lib/ipc.mjs) in host mode (the managed accounts when that is not running),
// and in remote mode only that service, which takes them from the space's centre: then Codex is cut off from every login of this
// machine (`strict`): nothing goes to the app-server before the centre's account is signed in, and ACP cannot sign in or out.
// Elsewhere a source that says nothing is chosen (`null`) leaves Codex on this machine's own login.
// The choice takes effect where nothing is under way: as a session starts and between turns (the native thread and turn
// entry points ask the source each time). A turn whose account cannot be taken fails and says why, rather than going out
// on the one before; one under way finishes on the account it began with.
import { chmodSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppServer } from '../scripts/app-server.mjs';
import { memoryArgs } from './memory.mjs';
import { accountEnv, fileCredentials } from '../scripts/codex.mjs';
import { chosen, credentialState, leaseTokens, rpcTokens } from '../scripts/manager.mjs';
import { isHostMode, isRemoteMode } from '../lib/config.mjs';
import { faultOf } from '../lib/errors.mjs';
import { createIpcAccountSource, isDown } from '../lib/ipc.mjs';
import { readLines } from './lines.mjs';

// The managed accounts, read anew each time they are asked, so a switch on the resources page reaches the session at its
// next boundary. `refresh: true` asks for a rejected access token to be renewed, even before its expiry; `rejectedGeneration` names
// the one that was rejected, so that a renewal already made is not made again.
const managedSource = renewHome => ({ credentialState, selected: () => chosen(), tokens: (account, { refresh = false, rejectedGeneration } = {}) =>
  leaseTokens(account, undefined, { refresh, rejectedGeneration, renewHome }), close() {} });
// The centre's own machine: its account service, and where that is not running (no module yet), the managed accounts as in local mode.
function hosted(env, managed) {
  const service = createIpcAccountSource(env.CODA_PLUGIN_STATE);
  const asked = async (ask, fallback) => { try { return await ask(); } catch (error) { if (isDown(error)) return fallback(); throw error; } };
  return { credentialState: () => asked(() => service.credentialState(), () => managed.credentialState()),
    selected: () => asked(() => service.selected(), () => managed.selected()), tokens: (account, options) => asked(() => service.tokens(account, options), () => managed.tokens(account, options)),
    reportFault: info => service.reportFault(info), close() {} };
}
export function sourceOf(env, renewHome) {
  if (isRemoteMode(env)) return createIpcAccountSource(env.CODA_PLUGIN_STATE);
  const managed = managedSource(renewHome);
  return isHostMode(env) ? hosted(env, managed) : managed;
}
// What a source gives for tokens: a lease (`{ tokens, generation, expiresAt }`, and `instanceId`, whose login they are, null when
// that cannot be told, from a source whose account may be taken over by another login, as this machine's own may), or the tokens alone.
export const leased = value => value?.tokens && typeof value.tokens === 'object' ? value : { tokens: value };
// Whether two choices are the same account: its ID, and the instance of it (an account removed and signed in again is another).
export const same = (a, b) => a?.id === b?.id && (a?.instanceId ?? null) === (b?.instanceId ?? null);
// Hands an app-server (`request`) the tokens of a ChatGPT account and checks that Codex signed in to that very account.
export async function signInTokens(request, tokens) {
  await request('account/login/start', { type: 'chatgptAuthTokens', ...rpcTokens(tokens) });
  const { account, workspaceRouting } = await request('account/read', { refreshToken: false });
  if (account?.type !== 'chatgpt' || workspaceRouting?.chatgptAccountId !== tokens.chatgptAccountId) throw new Error('Codex 登录后的账号与所选的不符');
}
// Codex's request to renew the tokens it was handed (`account/chatgptAuthTokens/refresh`, its `previousAccountId`), for the account
// `account` signed in as `accountId` with tokens of `generation`: never answered with another account's, nor with another user's
// of the same workspace where the source says whose they are, nor at all where it cannot tell.
export async function renewedTokens(source, { account, accountId, generation }, previousAccountId) {
  if (!account || (previousAccountId && previousAccountId !== accountId)) throw new Error('当前没有 Coda 交给 Codex 的账号');
  const lease = leased(await source.tokens(account.id, { refresh: true, ...(generation ? { rejectedGeneration: generation } : {}) }));
  if (lease.tokens.chatgptAccountId !== accountId || lease.instanceId === null || (lease.instanceId !== undefined && lease.instanceId !== account.instanceId))
    throw new Error('账号来源给的凭据属于另一个账号');
  return { tokens: lease.tokens, generation: lease.generation ?? null };
}
// The native entry points that set the model to work: each takes the chosen account first, as a turn does.
export const TURNS = ['turn/start', 'review/start', 'thread/compact/start', 'thread/goal/set'];

// A consumer's Codex home: a private directory of its own, kept between runs, in which nothing of a login stays.
function remoteHome(env) {
  if (!env.CODA_PLUGIN_STATE) throw new Error('Coda 没有提供插件状态目录');
  const home = join(env.CODA_PLUGIN_STATE, 'remote-home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!lstatSync(home).isDirectory() || lstatSync(home).isSymbolicLink()) throw new Error('托管用的 Codex 目录不可用');
  chmodSync(home, 0o700);
  rmSync(join(home, 'auth.json'), { force: true });
  return home;
}

class AccountError extends Error {}

export function startAccountBridge({ env = process.env, source = sourceOf(env), strict = isRemoteMode(env), makeServer = options => new AppServer(options), input = process.stdin,
  output = value => process.stdout.write(`${JSON.stringify(value)}\n`) } = {}) {
  let initialized = false, initializeId, applied = null, appliedGeneration = null, accountId = null, problem = null, queue = Promise.resolve(), closing = false;
  const home = strict ? remoteHome(env) : null;
  const failed = (account, error) => new AccountError(strict
    ? `没能从托管机取得所选的 Codex 账号${account ? ` ${account.name}` : ''}：${error?.message || '凭据不可用'}`
    : `没能换到所选的 Codex 账号${account ? ` ${account.name}` : ''}：${error?.message || '凭据不可用'}。去「设置 › 环境 › Codex」重新选择或登录`);
  // A limit or an exhausted quota that Codex said of the account in use, told to the source without a word of what was said.
  function reportLimit(message) {
    if (!applied || !source.reportFault) return;
    const told = message.error ?? (message.method === 'error' ? message.params?.error : message.method === 'turn/completed' ? message.params?.turn?.error : null);
    if (!told || typeof told !== 'object') return;
    const fault = faultOf({ message: told.message, data: message.error ? told.data : told });
    if (fault?.code !== 'rate_limited' && fault?.code !== 'quota_exhausted') return;
    void (async () => { try { await source.reportFault({ accountId: applied.id, kind: fault.code, retryAfterMs: fault.retryAfterMs, resetAt: fault.resetAt }); } catch {} })();
  }
  const active = new Map(), starting = new Map();
  const schedule = work => { const next = queue.then(work); queue = next.catch(() => {}); return next; };
  // Signs in to the chosen account when nothing is under way; with a turn under way, the next boundary does.
  async function synchronize() {
    if (!initialized || closing) return null;
    let selected;
    try {
      selected = await source.selected();
      if (strict && !selected) throw new Error('托管机还没有选定可用的账号：请在托管机的「设置 › 环境 › Codex」添加或选择一个账号');
    } catch (error) { problem = failed(null, error); throw problem; }
    if (!selected || same(selected, applied)) { problem = null; return selected; }
    if (active.size || starting.size) return selected;
    try {
      const { tokens, generation } = leased(await source.tokens(selected.id));
      // Closed while they were read, the server is gone: a request made of it now would wait out its timeout for nobody.
      if (closing) return selected;
      // Once login begins a failed one means the actual account is unknown.
      applied = null; accountId = null; appliedGeneration = null;
      await signInTokens((method, params) => server.request(method, params), tokens);
      applied = selected; accountId = tokens.chatgptAccountId; appliedGeneration = generation ?? null; problem = null;
      return selected;
    } catch (error) { problem = failed(selected, error); throw problem; }
  }
  const server = makeServer({ onMessage: message => {
    // codex-acp 1.12 does not send an initialized notification. The successful
    // initialize response is the boundary, before its first account/read.
    if (!message.method && message.id === initializeId && !message.error) {
      initialized = true; server.send({ method: 'initialized' });
      void schedule(synchronize).catch(() => {});
    }
    if (message.method === 'account/chatgptAuthTokens/refresh' && message.id != null) {
      // The source may have renewed the tokens since login. Never answer a request of account A with account B's.
      const account = applied;
      void (async () => {
        try {
          const { tokens, generation } = await renewedTokens(source, { account, accountId, generation: appliedGeneration }, message.params?.previousAccountId);
          if (closing) return;
          if (applied === account) appliedGeneration = generation;
          server.send({ id: message.id, result: rpcTokens(tokens) });
        } catch (error) { if (!closing) server.send({ id: message.id, error: { code: -32000, message: failed(account, error).message } }); }
      })(); return;
    }
    if (starting.has(message.id) && !message.method) {
      const start = starting.get(message.id), turnId = message.result?.turn?.id;
      starting.delete(message.id);
      // Completion may overtake the request's response. Remember it only for
      // outstanding starts, so late responses neither revive work nor grow a history.
      if (!message.error && typeof turnId === 'string' && !start.completed.has(turnId)) {
        if (!active.has(start.threadId)) active.set(start.threadId, turnId);
      } else void schedule(synchronize).catch(() => {});
    }
    if (message.method === 'turn/started') active.set(message.params.threadId, message.params.turn.id);
    if (message.method === 'turn/completed') {
      const { threadId, turn } = message.params;
      for (const start of starting.values()) if (start.threadId === threadId) start.completed.add(turn.id);
      if (active.get(threadId) === turn.id) active.delete(threadId);
      void schedule(synchronize).catch(() => {});
    }
    reportLimit(message);
    output(message);
  }, args: home ? [...fileCredentials, ...memoryArgs] : memoryArgs, ...(home ? { env: accountEnv(home, env), cwd: home } : {}) });
  const reader = readLines(input);
  reader.on('line', line => {
    let message; try { message = JSON.parse(line); } catch { return; }
    void schedule(async () => {
      // A request that finds the bridge closed, or that it closes on, is neither sent on nor answered: its client is gone.
      if (closing) return;
      if (message.method === 'initialize') {
        initializeId = message.id;
        message.params.capabilities = { ...message.params.capabilities, experimentalApi: true };
      }
      if (message.method === 'initialized') return;
      // Account reads during ACP startup and all native thread and turn entry points (a review, a compaction and a goal too)
      // take the chosen account; one that could not be taken never sends on the one before.
      if (['account/read', 'thread/start', 'thread/resume', 'thread/fork', ...TURNS].includes(message.method)) {
        const selected = await synchronize();
        if (closing) return;
        // Nothing reaches Codex before the centre's account is signed in: its own login is not to answer.
        if (strict && (problem || !applied)) throw problem ?? failed(selected);
        if (TURNS.includes(message.method) && selected && (problem || !applied || (!same(applied, selected) && !active.size && !starting.size))) throw problem ?? failed(selected);
        if (message.method === 'turn/start') starting.set(message.id, { threadId: message.params.threadId, completed: new Set() });
      }
      // ACP's own login and logout would overwrite what the source gave, or this machine's login under it.
      if ((applied || strict) && ['account/login/start', 'account/logout'].includes(message.method))
        throw new AccountError(strict ? 'Coda 已启用 Codex 空间集中托管，登录、退出和切换账号都在托管机的「设置 › 环境 › Codex」里管理' : 'Coda 正在为 Codex 选用账号，在「设置 › 环境 › Codex」里切换');
      server.send(message);
    }).catch(error => {
      if (message.id != null) output({ id: message.id, error: { code: -32000, message: error instanceof AccountError ? error.message : failed(null, error).message } });
    });
  });
  async function close() { if (closing) return; closing = true; reader.close(); source.close(); await server.close(); }
  reader.on('close', () => void close());
  // `exit` is how the app-server ended, `{ code, signal, error? }`, when nothing here closed it: its process died. When the
  // bridge was closed first (its client went away, or it was told to stop), the server ending is the close, and it is null.
  let settleExit;
  const exit = new Promise(resolve => { settleExit = resolve; });
  void server.exited.then(result => { settleExit(closing ? null : result ?? { code: 0, signal: null }); void close(); });
  return { close, server, settled: () => queue, exit };
}

// The bridge as a process: it ends as the app-server under it ended, by the same signal or with the same exit code, so what
// runs it (codex-acp, and Coda's exit patch there) sees how the Codex died rather than a clean exit.
export function runAccountBridge(options) {
  const bridge = startAccountBridge(options);
  const signals = ['SIGTERM', 'SIGINT'], stop = () => void bridge.close();
  for (const signal of signals) process.on(signal, stop);
  void bridge.exit.then(async result => {
    if (!result) return;
    await bridge.close();
    if (result.error) process.stderr.write(`Codex 无法启动：${result.error.code || result.error.message}\n`);
    if (result.signal) {
      for (const signal of signals) process.off(signal, stop);
      // The managed accounts' locks (proper-lockfile, through signal-exit) listen for it too and would end the process with
      // the exit code instead; a lock left behind is taken over once stale.
      process.removeAllListeners(result.signal);
      process.exitCode = 1;
      process.kill(process.pid, result.signal);
    } else process.exit(result.code ?? 1);
  });
  return bridge;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runAccountBridge();
