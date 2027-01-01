// The packaged and borrowed Codex sessions run the same locked codex-acp in this process,
// as in an ordinary session, speaking Coda's protocol (waits.mjs), with the locked native CLI (isolated-config.mjs, sealed-adapter.mjs)
// running in a home, temporary directory and empty workspace of this session's
// own. No other session's threads can be listed or loaded there, and nothing of this machine's or the project's
// Codex configuration, MCP services, Skills or AGENTS.md reaches it. The runtime's approved MCP servers are registered with Codex
// when a session opens (isolated-tools.mjs). The model sees their tools and Codex's MCP resource helpers. Every thread and
// turn is read-only and never asks; the developer instructions are Coda's session instructions and a line of this runtime's.
// Codex's own models are served by Codex's own endpoint, signed in by a login handed to the app-server (the account bridge's way,
// accounts.mjs) as a turn on it begins: the managed account chosen when the accounts are managed, else this machine's own login.
// A model service's model chosen in Coda is served by that service with its key alone: the session moves to it, and back, as an
// ordinary one does (providers.mjs), each app-server with the same private directories and configuration.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { usesAccountBridge } from '../lib/config.mjs';
import { SignInAgain } from '../lib/errors.mjs';
import { authOf, readAuth, rpcTokens } from '../scripts/manager.mjs';
import { withAppServer } from '../scripts/app-server.mjs';
import { TURNS, leased, renewedTokens, same, signInTokens, sourceOf } from './accounts.mjs';
import { borrowedError, CodexLoginError, explainCodexError, reportedCodexFailures } from './errors.mjs';
import { INSTRUCTIONS, codaDeveloperInstructions, instructedCodexThreads, sessionInstructions, settleInstructions, stageInstructions } from './instructions.mjs';
import { hostCodexHome, prepareSealedRoot, readSealedCatalog } from './sealed-catalog.mjs';
import { copyNativeInstallationId, isolatedCommand, isolatedConfig, nativeCodex, packagedConfig } from './isolated-config.mjs';
import { checkServers } from './isolated-tools.mjs';
import { keychainItem } from './keychain.mjs';
import { isSessionId, SEALED_METHODS, SESSION_OPEN } from '../lib/isolated-session.mjs';
import { projectInstructions } from './lend.mjs';
import { readLines } from './lines.mjs';
import { manualCodexApproval } from './manual-mode.mjs';
import { codexOptionsAsShown } from './options.mjs';
import { describeExit, followCodexProcessExit, listenExit } from './process-exit.mjs';
import { services, servedCodexModels } from './providers.mjs';
import { input, listen, relayedCodexStreams } from './relay.mjs';
import { sealRuntime, sealedCodexAdapter } from './sealed-adapter.mjs';
import { promptRequiredCodexSteering } from './steering.mjs';
import { countedCodexUsage, toldAsItGoes, usage } from './usage.mjs';
import { CodexWaits } from './waits.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
let runtimeHint;

// Coda's session instructions follow the runtime's line, independent of any machine or project configuration.
const withHint = instructions => [runtimeHint, instructions].filter(Boolean).join('\n\n');
export const sealedInstructions = async request =>
  withHint(await codaDeveloperInstructions({ configRead: async () => null }, request));

export async function startSealed({ root: directory, createTools, label, hint, isolated = false }) {
  runtimeHint = hint;
  const env = process.env, host = { ...env };
  const refuse = message => { process.stderr.write(`${label} 拒绝启动：${message}\n`); process.exit(1); };
  let executable;
  try { executable = nativeCodex(); } catch (error) { refuse(error.message); }
  const root = prepareSealedRoot(directory), workspace = join(root, 'workspace');
  copyNativeInstallationId(root, host);
  let entries;
  try { entries = await readSealedCatalog(root, { executable, host, services }); }
  catch (error) { refuse(error.message); }
  const text = JSON.stringify(entries);
  // Named for what it holds, so that a restart on another catalog never rewrites the one a running Codex reads.
  const catalog = join(root, `model-catalog-${sha(text).slice(0, 16)}.json`);
  if (!existsSync(catalog)) { writeFileSync(`${catalog}.${process.pid}`, text, { mode: 0o600 }); renameSync(`${catalog}.${process.pid}`, catalog); }
  const config = isolated ? isolatedConfig(catalog) : packagedConfig(catalog);
  // Every model is served through one provider slot: the locked CLI binds a thread to its provider ID,
  // and refuses to resume it on another. The slot is Codex's own endpoint to begin with, as Codex's own provider is, signed in
  // with Codex's login (`requires_openai_auth`); a turn on a model service's model moves the session to the slot as that service
  // (`providers/set`, its key in the thread's configuration on codex-acp's pipe, never on the CLI's command line), and one on Codex's
  // own back (`providers/disable`), each time restarting the app-server with the same launch plan (providers.mjs).
  const slot = 'custom-gateway';
  const own = { name: 'OpenAI', wire_api: 'responses', requires_openai_auth: true, ...config.openai_base_url && { base_url: config.openai_base_url } };
  const providing = { ...config, model_provider: slot, model_providers: { [slot]: own } };
  // A login handed over is kept in memory, not in the home.
  const launch = isolatedCommand({ executable, root, config: { ...providing, cli_auth_credentials_store: 'ephemeral' } });
  for (const name of ['CODEX_PATH', 'DEFAULT_AUTH_REQUEST', 'ACP_DEBUG', 'APP_SERVER_LOGS']) delete env[name];
  env.INITIAL_AGENT_MODE = 'read-only';
  env.CODEX_CONFIG = JSON.stringify(providing);
  env.MODEL_PROVIDER = slot;

  return startIsolatedAcp({ root, label, workspace, launch, isolated, tools: createTools(root),
    models: new Set(entries.models.map(model => model.slug)),
    ...isolatedLogin({ host, executable, config, slot, label, opensSignedOut: services.services.length > 0 }) });
}

export function isolatedLogin({ host, executable, config, slot, label, opensSignedOut = false, lend, renewEnv }) {
  function replaceAuth(file, text) {
    writeFileSync(`${file}.${process.pid}`, text, { mode: 0o600 });
    renameSync(`${file}.${process.pid}`, file);
  }
  // Both local account sources renew in a temporary home with only a copy of the selected auth.json.
  async function renewAuth({ text, write }, work) {
    const scratch = mkdtempSync(join(tmpdir(), 'coda-codex-renew-'));
    try {
      const root = prepareSealedRoot(scratch), copy = join(root, 'home');
      writeFileSync(join(copy, 'auth.json'), text, { mode: 0o600 });
      const plan = isolatedCommand({ executable, root, config });
      await withAppServer(server => work(server, copy), { command: [plan.command, ...plan.args], env: { ...plan.env, ...renewEnv }, cwd: plan.cwd });
      const { tokens, last_refresh } = readAuth(copy).auth, original = JSON.parse(text);
      if (tokens.access_token !== original.tokens?.access_token) write(JSON.stringify({ ...original, tokens, last_refresh }, null, 2));
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }

  // This machine's own Codex login, read here: `${CODEX_HOME:-~/.codex}/auth.json`, else the one
  // Codex keeps for that home in the macOS keychain (service `Codex Auth`, account `cli|` and the first 16 hex digits of the sha256
  // of the home's real path, as the locked CLI names it), else this host's `OPENAI_API_KEY`. A login by API key is handed over as
  // one. A ChatGPT login is renewed by the locked CLI in a temporary home
  // that holds a copy of it and nothing else of this machine's Codex. One renewal at a time renews it, across this machine's
  // sealed sessions (a lock in the plugin's state) and within this one (a renewal under way is joined); and what it renewed is
  // written back where it is kept, its tokens alone, only over the very login it was renewed from: a login replaced meanwhile, by
  // another account or by newer tokens, stays, and is what the session goes on with.
  function ownLogin() {
    const home = hostCodexHome(host), file = join(home, 'auth.json');
    const locks = join(host.CODA_PLUGIN_STATE ?? tmpdir(), 'locks');
    const key = () => {
      let real = home;
      try { real = realpathSync(home); } catch {}
      return sha(real).slice(0, 16);
    };
    // One lock a login, however its home is named.
    const lock = () => join(locks, `codex-own-login-${key()}`);
    // The login as it is kept now, where (`from`), its text and how to write another over it; null when there is none.
    function kept() {
      try {
        return { from: 'auth.json', text: readFileSync(file, 'utf8'), write: text => replaceAuth(file, text) };
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const item = keychainItem('Codex Auth', `cli|${key()}`), text = item.read();
      return text === null ? null : { from: 'keychain', text, write: text => item.write(text) };
    }
    const stale = login => login.expires <= Date.now() + 60_000;
    const generationOf = login => sha(login.tokens.accessToken).slice(0, 16);
    let renewing = null;
    // Codex renews a login about to expire as it reads it; it is made to only when that was not enough, or when asked.
    async function renew(due) {
      const { default: lockfile } = await import('proper-lockfile');
      mkdirSync(locks, { recursive: true, mode: 0o700 });
      const release = await lockfile.lock(lock(), { realpath: false, stale: 10_000, retries: { retries: 100, minTimeout: 100, maxTimeout: 300, factor: 1 } });
      try {
        const source = kept(), current = authOf(JSON.parse(source?.text ?? 'null'));
        // Renewed while this waited on the lock.
        if (!due(current)) return;
        const forced = !stale(current);
        await renewAuth({ text: source.text, write: text => {
          if (kept()?.text === source.text) source.write(text);
        } }, async (server, copy) => {
          const before = readAuth(copy).tokens.accessToken;
          await server.request('account/read', { refreshToken: false });
          const read = readAuth(copy);
          if (stale(read) || forced && read.tokens.accessToken === before) await server.request('account/read', { refreshToken: true });
        });
      } finally { await release(); }
    }
    // An API key: the login's own, Codex's (`auth_mode`) or the only one it has, else this host's when there is no login at all.
    const apiKeyOf = given => typeof given?.OPENAI_API_KEY === 'string' && given.OPENAI_API_KEY && (given.auth_mode === 'apikey' || !given.tokens)
      ? given.OPENAI_API_KEY : null;
    // Whose a ChatGPT login (`current`) kept at `from` is: its account and user, by the user's ID, else their email; null when it
    // says neither, as nothing then tells one user of its workspace from another.
    const chatgptOf = (from, current) => {
      const user = current.userId ? `user:${current.userId}` : current.email ? `email:${current.email}` : null;
      return user && `${from}:chatgpt:${current.tokens.chatgptAccountId}:${user}`;
    };
    // The login as it is now: where it is kept and whose it is (a ChatGPT account and user, or a digest of an API key), and for a
    // ChatGPT login the generation of its tokens, so that one changed, replaced or removed between turns is signed in again, or
    // fails, as the next turn begins (a renewal of this session's own is the generation it goes on with); null when there is none.
    async function selected() {
      const source = kept();
      if (!source) return host.OPENAI_API_KEY ? { id: 'own', instanceId: `env:${sha(host.OPENAI_API_KEY)}` } : null;
      const given = JSON.parse(source.text), apiKey = apiKeyOf(given);
      if (apiKey) return { id: 'own', instanceId: `${source.from}:apiKey:${sha(apiKey)}` };
      const current = authOf(given);
      return { id: 'own', instanceId: chatgptOf(source.from, current), generation: generationOf(current) };
    }
    // Read as a sign-in begins (a login in the keychain may be read only once the owner allows it), and again after a renewal; with
    // whose they are (`instanceId`, as `selected` says it), as the login may have been replaced by another user's since it was chosen.
    return { selected, missing: '这台机器没有 Codex 登录', async tokens(_, { refresh = false, rejectedGeneration } = {}) {
      let source = kept();
      if (!source && host.OPENAI_API_KEY) return { tokens: { apiKey: host.OPENAI_API_KEY }, instanceId: `env:${sha(host.OPENAI_API_KEY)}` };
      if (!source) throw new SignInAgain('这台机器没有 Codex 登录');
      const given = JSON.parse(source.text), apiKey = apiKeyOf(given);
      if (apiKey) return { tokens: { apiKey }, instanceId: `${source.from}:apiKey:${sha(apiKey)}` };
      const due = current => stale(current) || refresh && (!rejectedGeneration || rejectedGeneration === generationOf(current));
      let current = authOf(given);
      if (due(current)) {
        await (renewing ??= renew(due).finally(() => { renewing = null; }));
        source = kept();
        current = authOf(JSON.parse(source?.text ?? 'null'));
      }
      return { tokens: current.tokens, generation: generationOf(current), instanceId: chatgptOf(source.from, current) };
    } };
  }
  const accounts = usesAccountBridge(host) ? sourceOf(host, (home, work) => {
    // The manager holds the account's lock until the renewed auth is written back.
    const file = join(home, 'auth.json');
    return renewAuth({ text: readFileSync(file, 'utf8'), write: text => replaceAuth(file, text) }, work);
  }) : ownLogin();
  // Each app-server is signed in to the account chosen, as the account bridge signs it in, while its threads are on Codex's own
  // endpoint (a model service's needs none, and is never given one): as Codex reads its account, as a thread starts or resumes
  // there and as each turn begins, so that a switch on the resources page reaches the session's next turn. An app-server's
  // sign-ins are one at a time. With model services chosen a session opens, and goes on their models, with no Codex login: only
  // a turn on Codex's own models fails without one.
  const signedIn = new WeakMap();
  const SIGNED = new Set(['thread/start', 'thread/resume', ...TURNS]);
  function signIn(connection, { method, params }) {
    let state = signedIn.get(connection);
    if (!state) signedIn.set(connection, state = { own: true, queue: Promise.resolve() });
    if (slot && (method === 'thread/start' || method === 'thread/resume')) state.own = params?.config?.model_providers?.[slot]?.requires_openai_auth === true;
    if (method !== 'account/read' && !(state.own && SIGNED.has(method))) return;
    const next = state.queue.then(async () => {
      if (lend) lend.refreshError = null;
      try {
        const selected = await accounts.selected();
        if (!selected) throw new SignInAgain(accounts.missing ?? '还没有选定账号，请在「设置 › 环境 › Codex」选择或登录一个');
        if (same(selected, state.applied) && (!selected.generation || selected.generation === state.generation)) return;
        const lease = leased(await accounts.tokens(selected.id)), request = (name, given) => connection.sendRequest(name, given);
        state.applied = null;
        if (lease.tokens.apiKey) await request('account/login/start', { type: 'apiKey', apiKey: lease.tokens.apiKey });
        else await signInTokens(request, lease.tokens);
        // Whose they are, should the login have been replaced since it was chosen (null when that cannot be told).
        Object.assign(state, { applied: 'instanceId' in lease ? { ...selected, instanceId: lease.instanceId } : selected, accountId: lease.tokens.chatgptAccountId ?? null, generation: lease.generation ?? null });
      } catch (error) {
        throw new CodexLoginError(error, label, !!lend);
      }
    });
    state.queue = next.catch(() => {});
    return opensSignedOut && !TURNS.includes(method) ? state.queue : next;
  }

  return { ready: signIn, opensSignedOut,
    // Renew only for the account the app-server was signed in to.
    async refresh(connection, params) {
      const state = signedIn.get(connection);
      try {
        const renewed = await renewedTokens(accounts, { account: state?.applied, accountId: state?.accountId, generation: state?.generation }, params?.previousAccountId);
        state.generation = renewed.generation;
        return rpcTokens(renewed.tokens);
      } catch (error) {
        // The app-server may turn the callback error into a generic 401 at turn completion.
        if (!lend) throw error;
        lend.refreshError = new CodexLoginError(error, label, true);
        throw lend.refreshError;
      }
    } };
}

// A mounted workspace has native tools and no reverse MCP services.
export async function startIsolatedAcp({ root, label, workspace, launch, tools, isolated = false, mounted = false, ...runtime }) {
  if (tools?.close) process.on('exit', () => tools.close());
  const instructionsFile = sessionId => join(root, `developer-instructions-${sessionId}.sha256`);
  function rememberInstructions(file, digest) {
    const temporary = `${file}.${process.pid}`;
    writeFileSync(temporary, digest, { mode: 0o600 });
    renameSync(temporary, file);
  }
  let resumedInstructions, environment;
  sealRuntime({ launch, workspace, tools, mounted, ...runtime,
    projectEnvironment(facts) {
      workspace = facts?.root ?? workspace;
      waits.workspaceAccess.root = workspace;
      environment = projectInstructions(facts);
    },
    async beforeTurn(connection, { threadId }) {
      const pending = resumedInstructions;
      if (pending?.sessionId !== threadId) return;
      // After resume, the native CLI retains the history's initial developer message.
      // Append instructions only when they differ from what the thread has already received.
      const file = instructionsFile(threadId), text = withHint(pending.text), digest = sha(text);
      let previous;
      try { previous = readFileSync(file, 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (previous !== digest) {
        await connection.sendRequest('thread/inject_items', { threadId, items: [{
          type: 'message', role: 'developer', content: [{ type: 'input_text', text }],
        }] });
        rememberInstructions(file, digest);
      }
      if (resumedInstructions === pending) resumedInstructions = undefined;
    } });
  const version = JSON.parse(readFileSync(createRequire(import.meta.url).resolve('@openai/codex/package.json'), 'utf8')).version;
  const waits = new CodexWaits({ agentInfo: { name: 'codex', version }, say: message => say(message),
    workspaceAccess: mounted ? { mode: 'provider-mount', root: workspace } : undefined });
  const parse = line => { try { return JSON.parse(line); } catch { return null; } };
  const write = message => process.stdout.write(`${JSON.stringify(message)}\n`), live = toldAsItGoes(write);
  const say = message => { for (const each of waits.toCoda(message)) { write(each); live.written(each); } };
  const toCodex = message => {
    const { agent, coda } = waits.fromCoda(message);
    for (const each of agent) input.write(`${JSON.stringify(each)}\n`);
    for (const each of coda) say(each);
  };
  // What the handshake declares is what this entry takes (`SEALED_METHODS`, `checkServers`): sessions that open, load, resume, list and
  // close, approved stdio in packaged sessions, and steering. Sign-in, provider changes, fork, delete and other extensions
  // are internal or unavailable.
  const declared = ({ agentCapabilities: { promptCapabilities, sessionCapabilities } = {}, _meta, ...result }) => ({ ...result,
    agentCapabilities: { loadSession: true, promptCapabilities, mcpCapabilities: { acp: false, http: false, sse: false },
      sessionCapabilities: { resume: sessionCapabilities?.resume, list: sessionCapabilities?.list, close: sessionCapabilities?.close } },
    authMethods: [], _meta: { steering: _meta?.steering } });

  // The session opening under way (its request and the MCP services staged for it, its instructions staged with them), the
  // session open, the closes asked of it and the handshake asked. What Coda says while a session opens waits until that opening
  // is answered, so that openings never overlap. One session is open at a time: another that opens in its place closes it in
  // codex-acp too (which would otherwise resume it on the new one's tools as the session moves to a model service), and what
  // Coda says waits until that close is answered as well.
  let opening = null, opened = null, initializing;
  const closing = new Map(), held = [];
  listen(line => {
    let message = parse(line);
    // Core maps -32000 to “未登录” during open. Preserve the lender's actual failure.
    if (mounted && message?.error) {
      const { fault, refreshError } = runtime.lend;
      if ((fault || refreshError) && (opening?.id === message.id || waits.asked.get(message.id)?.prompt)) {
        // What the turn used (usage.mjs) is told all the same.
        const used = message.error.data?._meta?.coda?.usage;
        message.error = { code: -32603, message: fault ?? refreshError.message, ...(used && { data: { _meta: { coda: { usage: used } } } }) };
        runtime.lend.refreshError = null;
      } else message.error = borrowedError(message.error);
    }
    if (mounted && message?.method === 'session/request_permission') return say(message);
    // No file or terminal of the host's.
    if (message?.method && 'id' in message) return void input.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `${label} 只通过宿主交来的 MCP 工具做事` } })}\n`);
    if (message && !message.method && message.id === initializing && message.result) message = { ...message, result: declared(message.result) };
    // A session that opened keeps the services and instructions it was opened with, one that did not drops them; one closed
    // stops its services.
    const answered = opening && message && !message.method && opening.id === message.id && opening;
    if (answered) opening = null;
    if (answered?.replaced) waits.outputs.clear(answered.replaced);
    if (answered?.open) {
      tools?.settle?.(answered.set, !message.error);
      settleInstructions(!message.error);
      const sessionId = !message.error && (message.result?.sessionId ?? answered.sessionId);
      if (sessionId && opened && opened !== sessionId) {
        tools?.forget(opened);
        opening = { id: `coda-replaced-${opened}`, replaced: opened };
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id: opening.id, method: 'session/close', params: { sessionId: opened } })}\n`);
      }
      if (sessionId) {
        opened = sessionId;
        if (answered.newSession) rememberInstructions(instructionsFile(sessionId), sha(withHint(answered.instructions)));
        resumedInstructions = !answered.newSession && answered.instructions ? { sessionId, text: answered.instructions } : undefined;
      }
    }
    // A close answered with an error closed it too: codex-acp forgets the session whatever its close met.
    if (message && !message.method && closing.has(message.id)) {
      if (closing.get(message.id) === opened) {
        if (tools) (tools.release ?? tools.forget)(opened);
        opened = null;
      }
      closing.delete(message.id);
    }
    if (message?.params?.update?.sessionUpdate === 'available_commands_update') return;
    if (!answered || answered.open) for (const each of waits.fromAgent(message)) say(explainCodexError(each));
    while (!opening && held.length) fromCoda(held.shift());
  });
  listenExit(exit => {
    if (mounted && waits.stopping && exit.code === 0) process.exit(0);
    if (waits.stopping) return;
    const message = mounted ? runtime.lend.fault ?? 'Codex 出借运行器意外退出' : describeExit(exit);
    if (mounted && (opening?.open || waits.asked.has(initializing)))
      say({ jsonrpc: '2.0', id: opening?.id ?? initializing, error: { code: -32603, message } });
    process.stderr.write(`${message}\n`);
    for (const each of waits.fail(message, usage.ended)) say(each);
  }, () => { for (const each of waits.endTasks(waits.stopping ? 'cancelled' : 'failed')) say(each); });

  const NAMED = new Set(['session/load', 'session/resume', 'session/close']);
  function fromCoda(line) {
    let message = parse(line);
    if (mounted && message && !message.method && 'id' in message) return input.write(line + '\n');
    if (!message?.method) return;
    const params = message.params ?? {};
    if (!SEALED_METHODS.has(message.method)) {
      if ('id' in message) say({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `${label} 不支持 ${message.method}` } });
      return;
    }
    // A session is named by its UUID, which also names its files here, and loading, resuming or closing one names it: anything else
    // is refused before anything starts or is read.
    if ((NAMED.has(message.method) || Object.hasOwn(params, 'sessionId')) && !isSessionId(params.sessionId)) {
      if ('id' in message) say({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Codex 会话标识无效' } });
      return;
    }
    // Anything else that names a session names the one open.
    if (Object.hasOwn(params, 'sessionId') && !SESSION_OPEN.has(message.method) && !NAMED.has(message.method) && params.sessionId !== opened) {
      if ('id' in message) say({ jsonrpc: '2.0', id: message.id, error: { code: -32002, message: '这个 Codex 会话不是当前打开的会话' } });
      return;
    }
    // A session opens in the workspace, with the host's MCP services run here and nothing else of the host's request; they start
    // once all of it was found good here (its session instructions too, whichever way it opens) and it goes on to codex-acp. An
    // opening that cannot be answered is not one.
    if (SESSION_OPEN.has(message.method)) {
      if (message.id == null) return;
      let instructions, legacy;
      const cwd = params.cwd ?? workspace;
      try {
        if (!mounted) checkServers(params.mcpServers, cwd);
        instructions = sessionInstructions(params.systemPrompt);
        if (tools) legacy = message.method !== 'session/new' && tools.hasManifest(params.sessionId);
      }
      catch (error) { return say({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: error.message } }); }
      const given = instructions || params._meta?.[INSTRUCTIONS];
      const text = [typeof given === 'string' && given, isolated ? params.projectContext : environment].filter(Boolean).join('\n\n');
      const meta = text ? { [INSTRUCTIONS]: text } : {};
      message = { ...message, params: { cwd: workspace, mcpServers: [], sessionId: params.sessionId, _meta: meta } };
      const { agent, coda } = waits.fromCoda(message);
      for (const each of coda) say(each);
      if (!agent.length) return;
      opening = { id: message.id, sessionId: params.sessionId, open: true,
        newSession: message.method === 'session/new', instructions: meta[INSTRUCTIONS], set: tools?.stage?.(params.mcpServers, cwd, legacy) };
      stageInstructions();
      for (const each of agent) input.write(`${JSON.stringify(each)}\n`);
      return;
    }
    live.fromCoda(message);
    if (message.method === 'initialize') {
      message = { ...message, params: { protocolVersion: params.protocolVersion, clientInfo: params.clientInfo } };
      initializing = message.id;
    } else if (mounted && message.method === '_session/steering') {
      message = { ...message, params: { ...params, _meta: { steering: { idleBehavior: 'promptRequired' } } } };
    } else if (message.method === 'session/list') message = { ...message, params: { cwd: workspace, cursor: params.cursor } };
    else if (message.method === 'session/close') closing.set(message.id, params.sessionId);
    waits.codaRequest(message);
    toCodex(message);
  }
  readLines(process.stdin).on('line', line => { if (opening) held.push(line); else fromCoda(line); })
    .on('close', () => { waits.stopping = true; for (const each of waits.endTasks('cancelled')) say(each); tools?.close?.(); input.end(); });

  const adapter = new URL(import.meta.resolve('@agentclientprotocol/codex-acp'));
  registerHooks({ load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== adapter.href) return loaded;
    let source = Buffer.from(loaded.source).toString('utf8');
    for (const patch of [servedCodexModels, instructedCodexThreads, manualCodexApproval, codexOptionsAsShown, countedCodexUsage,
      reportedCodexFailures, promptRequiredCodexSteering, followCodexProcessExit, relayedCodexStreams]) source = patch(source);
    const instructed = 'await codaDeveloperInstructions(this.codexClient, request)';
    if (source.split(instructed).length !== 4) throw new Error('codex-acp sealed instructions patch no longer matches the locked adapter');
    source = source.replaceAll(instructed, 'await codaSealedInstructions(request)');
    return { ...loaded, source: `import { sealedInstructions as codaSealedInstructions } from ${JSON.stringify(import.meta.url)};\n${sealedCodexAdapter(source)}` };
  } });
  await import(adapter.href).catch(error => { process.stderr.write(`${error.message}\n`); process.exit(1); });
}
