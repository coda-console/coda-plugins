// A packaged Codex session (entry.mjs with `CODA_AGENT_POLICY=packaged`, README「封装会话」): the locked codex-acp in this process,
// as in an ordinary session, speaking Coda's protocol (waits.mjs), but its Codex is the locked native CLI in the isolated runtime's
// Seatbelt profile (isolated-config.mjs, sealed-adapter.mjs), in a home, temporary directory and empty workspace of this session's
// own: under its `CODA_SESSION_TMP`, else under the plugin's state by its `CODA_THREAD_ID`, else a temporary one this process
// removes as it ends. No other session's threads can be listed or loaded there, and nothing of this machine's or the project's
// Codex configuration, MCP services, Skills or AGENTS.md reaches it. Every native tool is
// off, in the catalog of each model and on the command line; its only tools are those of the stdio MCP services the host gives
// in `session/new` and `session/load`, run here while the session is open and handed to Codex as dynamic tools (isolated-tools.mjs). Every thread and turn
// is read-only and never asks; the developer instructions are Coda's session instructions and a line of this runtime's.
// Codex's own models are signed in with tokens handed to the app-server (the account bridge's way, accounts.mjs): the managed
// account chosen when the accounts are managed, else this machine's own login. With model services chosen in Coda, all models
// are served by them as in the isolated runtime (providers.mjs). Anything but macOS, or a Seatbelt that cannot start Codex,
// refuses to start.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { usesAccountBridge } from '../lib/config.mjs';
import { readAuth, rpcTokens } from '../scripts/manager.mjs';
import { withAppServer } from '../scripts/app-server.mjs';
import { leased, sourceOf } from './accounts.mjs';
import { explainCodexError, reportedCodexFailures } from './errors.mjs';
import { INSTRUCTIONS, codaDeveloperInstructions, instructedCodexThreads, sessionInstructions } from './instructions.mjs';
import { nativeCodex, packagedCatalog, packagedConfig, requireDarwin, sandboxCommand } from './isolated-config.mjs';
import { checkServers, stdioTools } from './isolated-tools.mjs';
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
const text = JSON.stringify(packagedCatalog(bundled, (await services.list()).map(model => model.model)));
// Named for what it holds, so that a restart on another catalog never rewrites the one a running Codex reads.
const catalog = join(root, `model-catalog-${sha(text).slice(0, 16)}.json`);
if (!existsSync(catalog)) { writeFileSync(`${catalog}.${process.pid}`, text, { mode: 0o600 }); renameSync(`${catalog}.${process.pid}`, catalog); }
const config = packagedConfig(catalog);
// With model services chosen, every model is served through one provider slot, the first service's to begin with, as in the
// isolated runtime: the locked CLI binds a thread to its provider ID, so a thread on Codex's own provider could not move to a
// service. The key goes to codex-acp, never on the CLI's command line. Without, Codex's own provider and a ChatGPT account.
const first = services.services[0], slot = 'custom-gateway';
const gateway = first && { name: first.title, base_url: first.url, wire_api: 'responses', requires_openai_auth: false };
// ChatGPT's backend and its sign-in service (or where a configuration points the backend's two addresses).
const ownEndpoints = [config.chatgpt_base_url ?? 'https://chatgpt.com', config.openai_base_url ?? 'https://chatgpt.com', 'https://auth.openai.com'];
const launch = sandboxCommand({ executable, root, config: { ...config, ...gateway && { model_provider: slot, model_providers: { [slot]: gateway } } },
  endpoints: first ? services.services.map(service => service.url) : ownEndpoints });
for (const name of ['CODEX_PATH', 'DEFAULT_AUTH_REQUEST', 'ACP_DEBUG', 'APP_SERVER_LOGS', 'MODEL_PROVIDER']) delete env[name];
env.INITIAL_AGENT_MODE = 'read-only';
env.CODEX_CONFIG = JSON.stringify({ ...config, ...gateway && { model_provider: slot,
  model_providers: { [slot]: { ...gateway, ...first.key && { http_headers: { Authorization: `Bearer ${first.key}` } } } } } });
if (gateway) env.MODEL_PROVIDER = slot;

// This machine's own Codex login (`${CODEX_HOME:-~/.codex}/auth.json`), read here and never by the sandboxed Codex. It is renewed
// the way Codex renews it, but by the locked CLI in the same Seatbelt profile, in a home of its own that holds a copy of that
// auth.json and nothing else of this machine's Codex. One renewal at a time renews it, across this machine's packaged sessions
// (a lock in the plugin's state) and within this one (a renewal under way is joined); and what it renewed is written back, its
// tokens alone, only over the very login it was renewed from: a login replaced meanwhile, by another account or by newer
// tokens, stays, and is what the session goes on with.
function ownLogin() {
  const home = host.CODEX_HOME || join(homedir(), '.codex'), file = join(home, 'auth.json');
  const locks = join(host.CODA_PLUGIN_STATE ?? tmpdir(), 'locks');
  // One lock a login, however its home is named.
  const lock = () => {
    let real = home;
    try { real = realpathSync(home); } catch {}
    return join(locks, `codex-own-login-${sha(real).slice(0, 16)}`);
  };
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
    const source = readFileSync(file), forced = !stale(readAuth(home));
    // Renewed while this waited on the lock.
    if (!due(readAuth(home))) return;
    for (const name of ['home', 'tmp', 'workspace']) mkdirSync(join(scratch, name), { mode: 0o700 });
    writeFileSync(join(copy, 'auth.json'), source, { mode: 0o600 });
    const plan = sandboxCommand({ executable, root: scratch, config, endpoints: ownEndpoints });
    await withAppServer(async server => {
      const before = readAuth(copy).tokens.accessToken;
      await server.request('account/read', { refreshToken: false });
      const read = readAuth(copy);
      if (stale(read) || forced && read.tokens.accessToken === before) await server.request('account/read', { refreshToken: true });
    }, { command: [plan.command, ...plan.args], env: plan.env, cwd: plan.cwd });
    const { tokens, last_refresh } = readAuth(copy).auth, login = JSON.parse(source);
    if (tokens.access_token === login.tokens?.access_token || !readFileSync(file).equals(source)) return;
    writeFileSync(`${file}.${process.pid}`, JSON.stringify({ ...login, tokens, last_refresh }, null, 2), { mode: 0o600 });
    renameSync(`${file}.${process.pid}`, file);
  }
  return { selected: async () => ({ id: 'own' }), async tokens(_, { refresh = false, rejectedGeneration } = {}) {
    const due = login => stale(login) || refresh && (!rejectedGeneration || rejectedGeneration === generationOf(login));
    if (due(readAuth(home))) await (renewing ??= renew(due).finally(() => { renewing = null; }));
    const login = readAuth(home);
    return { tokens: login.tokens, generation: generationOf(login) };
  } };
}
const accounts = first ? null : usesAccountBridge(host) ? sourceOf(host) : ownLogin();
const signedIn = new WeakMap();
let account = null, generation = null;
async function signIn(connection) {
  try {
    const selected = await accounts.selected();
    if (!selected) throw new Error('还没有选定账号，请在「资源」选择或登录一个');
    const lease = leased(await accounts.tokens(selected.id));
    await connection.sendRequest('account/login/start', { type: 'chatgptAuthTokens', ...rpcTokens(lease.tokens) });
    account = selected; generation = lease.generation ?? null;
  } catch (error) {
    signedIn.delete(connection);
    throw new Error(`封装 Codex 没能登录 Codex 账号：${error.message}`);
  }
}

const tools = stdioTools(root);
process.on('exit', () => tools.close());
const HINT = 'This is a packaged Coda session: there is no shell, file, patch, web or other built-in tool here. Act only through the tools this session provides.';
sealRuntime({ launch, workspace, tools, models: new Set(JSON.parse(text).models.map(model => model.slug)),
  ...accounts && {
    // Every app-server on Codex's own provider is signed in before anything but `initialize` is asked of it.
    ready(connection) {
      if (!signedIn.has(connection)) signedIn.set(connection, signIn(connection));
      return signedIn.get(connection);
    },
    async refresh() {
      const lease = leased(await accounts.tokens(account.id, { refresh: true, ...(generation ? { rejectedGeneration: generation } : {}) }));
      generation = lease.generation ?? null;
      return rpcTokens(lease.tokens);
    },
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
// The session opening under way (its request and the MCP services staged for it), the session open and the closes asked of it.
// What Coda says while a session opens waits until that opening is answered, so that openings never overlap.
let opening = null, opened = null;
const closing = new Map(), held = [];
listen(line => {
  const message = parse(line);
  // codex-acp asks nothing of Coda here: no permission, file or terminal of the host's.
  if (message?.method && 'id' in message) return void input.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: '封装 Codex 只通过宿主交来的 MCP 工具做事' } })}\n`);
  // A session that opened keeps the services it was opened with, one that did not stops them; one closed stops its own.
  const answered = message && !message.method && opening?.id === message.id && opening;
  if (answered) {
    tools.settle(answered.set, !message.error);
    if (!message.error) opened = message.result?.sessionId ?? answered.sessionId;
    opening = null;
  }
  if (message && !message.method && closing.has(message.id)) {
    if (!message.error && closing.get(message.id) === opened) { tools.release(opened); opened = null; }
    closing.delete(message.id);
  }
  if (message?.params?.update?.sessionUpdate === 'available_commands_update') return;
  for (const each of waits.fromAgent(message)) say(explainCodexError(each));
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
const OPENS = new Set(['session/new', 'session/load', 'session/resume']);
function fromCoda(line) {
  let message = parse(line);
  if (!message?.method) return;
  const params = message.params ?? {};
  if (!METHODS.has(message.method)) {
    if ('id' in message) say({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `封装 Codex 不支持 ${message.method}` } });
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
    for (const each of agent) input.write(`${JSON.stringify(each)}\n`);
    return;
  }
  if (message.method === 'initialize') message = { ...message, params: { protocolVersion: params.protocolVersion, clientInfo: params.clientInfo } };
  else if (message.method === 'session/list') message = { ...message, params: { cwd: workspace, cursor: params.cursor } };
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
