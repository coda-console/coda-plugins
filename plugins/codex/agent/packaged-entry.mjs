// A packaged Codex session (entry.mjs with `CODA_AGENT_POLICY=packaged`, README「封装会话」): the locked codex-acp in this process,
// as in an ordinary session, speaking Coda's protocol (waits.mjs), but its Codex is the locked native CLI in the isolated runtime's
// Seatbelt profile (isolated-config.mjs, sealed-adapter.mjs), in a home, temporary directory and empty workspace of this session's
// own: under its `CODA_SESSION_TMP`, else under the plugin's state by its `CODA_THREAD_ID`, else a temporary one this process
// removes as it ends. No other session's threads can be listed or loaded there, and nothing of this machine's or the project's
// Codex configuration, MCP services, Skills or AGENTS.md reaches it. Every native tool is
// off, in the catalog of each model and on the command line; its only tools are those of the stdio MCP services the host gives
// in `session/new` and `session/load`, run here while the session is open and handed to Codex as dynamic tools (isolated-tools.mjs). Every thread and turn
// is read-only and never asks; the developer instructions are Coda's session instructions and a line of this runtime's.
// Codex's own models are served by Codex's own endpoint, signed in by a login handed to the app-server (the account bridge's way,
// accounts.mjs) as a turn on it begins: the managed account chosen when the accounts are managed, else this machine's own login.
// A model service's model chosen in Coda is served by that service with its key alone: the session moves to it, and back, as an
// ordinary one does (providers.mjs), each app-server in the same Seatbelt profile. Anything but macOS, or a Seatbelt that cannot
// start Codex, refuses to start.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { usesAccountBridge } from '../lib/config.mjs';
import { authOf, readAuth, rpcTokens } from '../scripts/manager.mjs';
import { withAppServer } from '../scripts/app-server.mjs';
import { TURNS, leased, renewedTokens, same, signInTokens, sourceOf } from './accounts.mjs';
import { explainCodexError, reportedCodexFailures } from './errors.mjs';
import { INSTRUCTIONS, codaDeveloperInstructions, instructedCodexThreads, sessionInstructions, settleInstructions, stageInstructions } from './instructions.mjs';
import { nativeCodex, packagedCatalog, packagedConfig, requireDarwin, sandboxCommand } from './isolated-config.mjs';
import { checkServers, stdioTools } from './isolated-tools.mjs';
import { keychainItem } from './keychain.mjs';
import { isSessionId } from '../lib/isolated-session.mjs';
import { readLines } from './lines.mjs';
import { manualCodexApproval } from './manual-mode.mjs';
import { codexOptionsAsShown } from './options.mjs';
import { describeExit, followCodexProcessExit, listenExit } from './process-exit.mjs';
import { services, servedCodexModels } from './providers.mjs';
import { input, listen, relayedCodexStreams } from './relay.mjs';
import { sealRuntime, sealedCodexAdapter } from './sealed-adapter.mjs';
import { promptRequiredCodexSteering } from './steering.mjs';
import { countedCodexUsage } from './usage.mjs';
import { CodexWaits } from './waits.mjs';

const env = process.env, host = { ...env };
const refuse = message => { process.stderr.write(`封装 Codex 拒绝启动：${message}\n`); process.exit(1); };
try { requireDarwin(); } catch (error) { refuse(error.message); }
const sha = text => createHash('sha256').update(text).digest('hex');
let base;
if (env.CODA_SESSION_TMP && isAbsolute(env.CODA_SESSION_TMP)) base = join(env.CODA_SESSION_TMP, 'codex-packaged');
else if (env.CODA_THREAD_ID) {
  if (!env.CODA_PLUGIN_STATE) refuse('Coda 没有提供插件状态目录');
  base = join(env.CODA_PLUGIN_STATE, 'packaged', 'sessions', sha(env.CODA_THREAD_ID));
} else {
  base = mkdtempSync(join(tmpdir(), 'coda-codex-packaged-'));
  process.on('exit', () => rmSync(base, { recursive: true, force: true }));
}
for (const name of ['home', 'tmp', 'workspace']) mkdirSync(join(base, name), { recursive: true, mode: 0o700 });
const root = realpathSync(base), workspace = join(root, 'workspace'), executable = nativeCodex();

// The CLI's own catalog, read in the same profile: a Seatbelt that cannot run it cannot run the app-server either.
const probe = sandboxCommand({ executable, root, config: { model_catalog_json: join(root, 'model-catalog.json') }, endpoints: [],
  args: ['debug', 'models', '--bundled'] });
const listed = spawnSync(probe.command, probe.args, { cwd: probe.cwd, env: probe.env, encoding: 'utf8', maxBuffer: 64 << 20 });
let bundled;
try { bundled = JSON.parse(listed.status === 0 ? listed.stdout : ''); }
catch { refuse(`无法在 Seatbelt 沙箱里启动 Codex（${listed.error?.message ?? (listed.stderr?.trim().split('\n').at(-1) || `退出码 ${listed.status}`)}）`); }
// The speeds this machine's Codex account offers, as Codex last fetched them (`${CODEX_HOME:-~/.codex}/models_cache.json`, the home
// of ownLogin's auth.json), read here and never by the sandboxed Codex; none when it is missing, unreadable or no JSON.
let cached = null;
try { cached = JSON.parse(readFileSync(join(host.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json'), 'utf8')); } catch {}
const text = JSON.stringify(packagedCatalog(bundled, (await services.list()).map(model => model.model), cached));
// Named for what it holds, so that a restart on another catalog never rewrites the one a running Codex reads.
const catalog = join(root, `model-catalog-${sha(text).slice(0, 16)}.json`);
if (!existsSync(catalog)) { writeFileSync(`${catalog}.${process.pid}`, text, { mode: 0o600 }); renameSync(`${catalog}.${process.pid}`, catalog); }
const config = packagedConfig(catalog);
// Every model is served through one provider slot, as in the isolated runtime: the locked CLI binds a thread to its provider ID,
// and refuses to resume it on another. The slot is Codex's own endpoint to begin with, as Codex's own provider is, signed in
// with Codex's login (`requires_openai_auth`); a turn on a model service's model moves the session to the slot as that service
// (`providers/set`, its key in the thread's configuration on codex-acp's pipe, never on the CLI's command line), and one on Codex's
// own back (`providers/disable`), each time restarting the app-server in the same Seatbelt profile (providers.mjs).
const slot = 'custom-gateway';
const own = { name: 'OpenAI', wire_api: 'responses', requires_openai_auth: true, ...config.openai_base_url && { base_url: config.openai_base_url } };
const providing = { ...config, model_provider: slot, model_providers: { [slot]: own } };
// ChatGPT's backend and its sign-in service, and OpenAI's API for a login by API key (or where a configuration points them).
const ownEndpoints = [config.chatgpt_base_url ?? 'https://chatgpt.com', config.openai_base_url ?? 'https://api.openai.com', 'https://auth.openai.com'];
// A login handed over is kept in memory, not in the home.
const launch = sandboxCommand({ executable, root, config: { ...providing, cli_auth_credentials_store: 'ephemeral' },
  endpoints: [...ownEndpoints, ...services.services.map(service => service.url)] });
for (const name of ['CODEX_PATH', 'DEFAULT_AUTH_REQUEST', 'ACP_DEBUG', 'APP_SERVER_LOGS']) delete env[name];
env.INITIAL_AGENT_MODE = 'read-only';
env.CODEX_CONFIG = JSON.stringify(providing);
env.MODEL_PROVIDER = slot;

// This machine's own Codex login, read here and never by the sandboxed Codex: `${CODEX_HOME:-~/.codex}/auth.json`, else the one
// Codex keeps for that home in the macOS keychain (service `Codex Auth`, account `cli|` and the first 16 hex digits of the sha256
// of the home's real path, as the locked CLI names it), else this host's `OPENAI_API_KEY`. A login by API key is handed over as
// one. A ChatGPT login is renewed the way Codex renews it, but by the locked CLI in the same Seatbelt profile, in a home of its own
// that holds a copy of it and nothing else of this machine's Codex. One renewal at a time renews it, across this machine's
// packaged sessions (a lock in the plugin's state) and within this one (a renewal under way is joined); and what it renewed is
// written back where it is kept, its tokens alone, only over the very login it was renewed from: a login replaced meanwhile, by
// another account or by newer tokens, stays, and is what the session goes on with.
function ownLogin() {
  const home = host.CODEX_HOME || join(homedir(), '.codex'), file = join(home, 'auth.json');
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
      return { from: 'auth.json', text: readFileSync(file, 'utf8'), write(text) {
        writeFileSync(`${file}.${process.pid}`, text, { mode: 0o600 }); renameSync(`${file}.${process.pid}`, file);
      } };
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
      const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'coda-codex-renew-'))), copy = join(scratch, 'home');
      try { await renewIn(scratch, copy, due); } finally { rmSync(scratch, { recursive: true, force: true }); }
    } finally { await release(); }
  }
  async function renewIn(scratch, copy, due) {
    const source = kept(), current = authOf(JSON.parse(source?.text ?? 'null')), forced = !stale(current);
    // Renewed while this waited on the lock.
    if (!due(current)) return;
    for (const name of ['home', 'tmp', 'workspace']) mkdirSync(join(scratch, name), { mode: 0o700 });
    writeFileSync(join(copy, 'auth.json'), source.text, { mode: 0o600 });
    const plan = sandboxCommand({ executable, root: scratch, config, endpoints: ownEndpoints });
    await withAppServer(async server => {
      const before = readAuth(copy).tokens.accessToken;
      await server.request('account/read', { refreshToken: false });
      const read = readAuth(copy);
      if (stale(read) || forced && read.tokens.accessToken === before) await server.request('account/read', { refreshToken: true });
    }, { command: [plan.command, ...plan.args], env: plan.env, cwd: plan.cwd });
    const { tokens, last_refresh } = readAuth(copy).auth, renewed = JSON.parse(source.text);
    if (tokens.access_token === renewed.tokens?.access_token || kept()?.text !== source.text) return;
    source.write(JSON.stringify({ ...renewed, tokens, last_refresh }, null, 2));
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
    if (!source) throw new Error('这台机器没有 Codex 登录');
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
const accounts = usesAccountBridge(host) ? sourceOf(host) : ownLogin();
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
  if (method === 'thread/start' || method === 'thread/resume') state.own = params?.config?.model_providers?.[slot]?.requires_openai_auth === true;
  if (method !== 'account/read' && !(state.own && SIGNED.has(method))) return;
  const next = state.queue.then(async () => {
    try {
      const selected = await accounts.selected();
      if (!selected) throw new Error(accounts.missing ?? '还没有选定账号，请在「资源」选择或登录一个');
      if (same(selected, state.applied) && (!selected.generation || selected.generation === state.generation)) return;
      const lease = leased(await accounts.tokens(selected.id)), request = (name, given) => connection.sendRequest(name, given);
      state.applied = null;
      if (lease.tokens.apiKey) await request('account/login/start', { type: 'apiKey', apiKey: lease.tokens.apiKey });
      else await signInTokens(request, lease.tokens);
      // Whose they are, should the login have been replaced since it was chosen (null when that cannot be told).
      Object.assign(state, { applied: 'instanceId' in lease ? { ...selected, instanceId: lease.instanceId } : selected, accountId: lease.tokens.chatgptAccountId ?? null, generation: lease.generation ?? null });
    } catch (error) {
      throw new Error(`封装 Codex 没能登录 Codex 账号：${error.message}`);
    }
  });
  state.queue = next.catch(() => {});
  return services.services.length && !TURNS.includes(method) ? state.queue : next;
}

const tools = stdioTools(root);
process.on('exit', () => tools.close());
const HINT = 'This is a packaged Coda session: there is no shell, file, patch, web or other built-in tool here. Act only through the tools this session provides.';
sealRuntime({ launch, workspace, tools, models: new Set(JSON.parse(text).models.map(model => model.slug)), ready: signIn,
  opensSignedOut: services.services.length > 0,
  // Renewed for the account the app-server was signed in to, and only while it is still that one.
  async refresh(connection, params) {
    const state = signedIn.get(connection);
    const renewed = await renewedTokens(accounts, { account: state?.applied, accountId: state?.accountId, generation: state?.generation }, params?.previousAccountId);
    state.generation = renewed.generation;
    return rpcTokens(renewed.tokens);
  } });
// Coda's session instructions alone, after this runtime's line: never the developer instructions of a Codex configuration.
export const packagedInstructions = async request =>
  [HINT, await codaDeveloperInstructions({ configRead: async () => null }, request)].filter(Boolean).join('\n\n');

const version = JSON.parse(readFileSync(createRequire(import.meta.url).resolve('@openai/codex/package.json'), 'utf8')).version;
const waits = new CodexWaits({ agentInfo: { name: 'codex', version } });
const parse = line => { try { return JSON.parse(line); } catch { return null; } };
const say = message => { for (const each of waits.toCoda(message)) process.stdout.write(`${JSON.stringify(each)}\n`); };
const toCodex = message => {
  const { agent, coda } = waits.fromCoda(message);
  for (const each of agent) input.write(`${JSON.stringify(each)}\n`);
  for (const each of coda) say(each);
};
// What the handshake declares is what this entry takes (METHODS, `checkServers`): sessions that open, load, resume, list and
// close, MCP services by stdio alone, and steering; no sign-in or sign-out, model providers, fork, delete, goal or other
// extension of codex-acp's.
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
  // codex-acp asks nothing of Coda here: no permission, file or terminal of the host's.
  if (message?.method && 'id' in message) return void input.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: '封装 Codex 只通过宿主交来的 MCP 工具做事' } })}\n`);
  if (message && !message.method && message.id === initializing && message.result) message = { ...message, result: declared(message.result) };
  // A session that opened keeps the services and instructions it was opened with, one that did not drops them; one closed
  // stops its services.
  const answered = message && !message.method && opening?.id === message.id && opening;
  if (answered) opening = null;
  if (answered?.set) {
    tools.settle(answered.set, !message.error);
    settleInstructions(!message.error);
    const sessionId = !message.error && (message.result?.sessionId ?? answered.sessionId);
    if (sessionId && opened && opened !== sessionId) {
      tools.forget(opened);
      opening = { id: `coda-replaced-${opened}` };
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: opening.id, method: 'session/close', params: { sessionId: opened } })}\n`);
    }
    if (sessionId) opened = sessionId;
  }
  // A close answered with an error closed it too: codex-acp forgets the session whatever its close met.
  if (message && !message.method && closing.has(message.id)) {
    if (closing.get(message.id) === opened) { tools.release(opened); opened = null; }
    closing.delete(message.id);
  }
  if (message?.params?.update?.sessionUpdate === 'available_commands_update') return;
  if (!answered || answered.set) for (const each of waits.fromAgent(message)) say(explainCodexError(each));
  while (!opening && held.length) fromCoda(held.shift());
});
listenExit(exit => {
  if (waits.stopping) return;
  const message = describeExit(exit);
  process.stderr.write(`${message}\n`);
  for (const each of waits.fail(message)) say(each);
}, () => { for (const each of waits.endTasks(waits.stopping ? 'cancelled' : 'failed')) say(each); });

const METHODS = new Set(['initialize', 'session/new', 'session/load', 'session/resume', 'session/prompt', 'session/cancel', 'session/set_mode',
  'session/set_config_option', 'session/set_model', 'session/close', 'session/list', '_coda/wait/stop', '_session/steering']);
const OPENS = new Set(['session/new', 'session/load', 'session/resume']), NAMED = new Set(['session/load', 'session/resume', 'session/close']);
function fromCoda(line) {
  let message = parse(line);
  if (!message?.method) return;
  const params = message.params ?? {};
  if (!METHODS.has(message.method)) {
    if ('id' in message) say({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `封装 Codex 不支持 ${message.method}` } });
    return;
  }
  // A session is named by its UUID, which also names its files here, and loading, resuming or closing one names it: anything else
  // is refused before anything starts or is read.
  if ((NAMED.has(message.method) || Object.hasOwn(params, 'sessionId')) && !isSessionId(params.sessionId)) {
    if ('id' in message) say({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Codex 会话标识无效' } });
    return;
  }
  // Anything else that names a session names the one open.
  if (Object.hasOwn(params, 'sessionId') && !OPENS.has(message.method) && !NAMED.has(message.method) && params.sessionId !== opened) {
    if ('id' in message) say({ jsonrpc: '2.0', id: message.id, error: { code: -32002, message: '这个 Codex 会话不是当前打开的会话' } });
    return;
  }
  // A session opens in the workspace, with the host's MCP services run here and nothing else of the host's request; they start
  // once all of it was found good here (its session instructions too, whichever way it opens) and it goes on to codex-acp. An
  // opening that cannot be answered is not one.
  if (OPENS.has(message.method)) {
    if (message.id == null) return;
    let instructions;
    try { checkServers(params.mcpServers); instructions = sessionInstructions(params.systemPrompt); }
    catch (error) { return say({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: error.message } }); }
    const given = instructions || params._meta?.[INSTRUCTIONS];
    message = { ...message, params: { cwd: workspace, mcpServers: [], sessionId: params.sessionId,
      _meta: typeof given === 'string' && given ? { [INSTRUCTIONS]: given } : {} } };
    const { agent, coda } = waits.fromCoda(message);
    for (const each of coda) say(each);
    if (!agent.length) return;
    opening = { id: message.id, sessionId: params.sessionId, set: tools.stage(params.mcpServers, typeof params.cwd === 'string' ? params.cwd : workspace) };
    stageInstructions();
    for (const each of agent) input.write(`${JSON.stringify(each)}\n`);
    return;
  }
  if (message.method === 'initialize') {
    message = { ...message, params: { protocolVersion: params.protocolVersion, clientInfo: params.clientInfo } };
    initializing = message.id;
  } else if (message.method === 'session/list') message = { ...message, params: { cwd: workspace, cursor: params.cursor } };
  else if (message.method === 'session/close') closing.set(message.id, params.sessionId);
  waits.codaRequest(message);
  toCodex(message);
}
readLines(process.stdin).on('line', line => { if (opening) held.push(line); else fromCoda(line); })
  .on('close', () => { waits.stopping = true; for (const each of waits.endTasks('cancelled')) say(each); tools.close(); input.end(); });

const adapter = new URL(import.meta.resolve('@agentclientprotocol/codex-acp'));
registerHooks({ load(url, context, nextLoad) {
  const loaded = nextLoad(url, context);
  if (url !== adapter.href) return loaded;
  let source = Buffer.from(loaded.source).toString('utf8');
  for (const patch of [servedCodexModels, instructedCodexThreads, manualCodexApproval, codexOptionsAsShown, countedCodexUsage,
    reportedCodexFailures, promptRequiredCodexSteering, followCodexProcessExit, relayedCodexStreams]) source = patch(source);
  const instructed = 'await codaDeveloperInstructions(this.codexClient, request)';
  if (source.split(instructed).length !== 4) throw new Error('codex-acp packaged patch no longer matches the locked adapter');
  source = source.replaceAll(instructed, 'await codaPackagedInstructions(request)');
  return { ...loaded, source: `import { packagedInstructions as codaPackagedInstructions } from ${JSON.stringify(import.meta.url)};\n${sealedCodexAdapter(source)}` };
} });
// Not awaited: the adapter imports this module, which must finish first.
void import(adapter.href).catch(error => { process.stderr.write(`${error.message}\n`); process.exit(1); });
