// One Claude Code session through its SDK (one `query` per process), as an ACP agent with Coda's waits
// (docs/agent-protocol.md). Coda's prompts go into the query's input; a prompt is answered by the native result that names
// its input. What Claude says, its tools and their results, its settings, its title and its usage become session updates;
// what it keeps going beside a turn, waits (waits.mjs); what it asks, permission requests and forms, withdrawn as the SDK
// withdraws them. A turn Claude begins on its own is told by what it handles. The plan windows it reports are told to Coda
// as `_coda/quota` (limits.mjs), not in the session's updates. Chosen, a session
// that is to go on later is compacted before its cache expires, as Coda asks (compaction.mjs).
// What the SDK sends that is not registered, and native tools not known, are told to Coda (registry.mjs).
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { agent, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import { nocturne, readBinding } from './lend.mjs';
import { GUEST_HOME, RUN_RENEWED_AFTER_MS } from './layer.mjs';
import { replaceCredentialFile } from './lend-file.mjs';
import { SandboxHistory, bindingPath } from './linux.mjs';
import { accountHash, localQuotaId, newProfileDirectory, pendingProfile, quotaWindows } from './limits.mjs';
import { claudeFailure, withUsage } from './errors.mjs';
import { migratePackaged, privateLayout, refreshTools } from './private.mjs';
import { projectContext } from './project-context.mjs';
import { workspaceOffered } from './workspace.mjs';
import { authOverrides, sdkEnvironment, storedLogin } from './auth.mjs';
import { sessionShell } from './session-shell.mjs';
import { chosenServices, listedModels, serviceReference, serviceSettings } from './providers.mjs';
import { SessionTitle, TITLE_WAIT_MS, settleTitle } from './titles.mjs';
import { MODEL_EFFORT, MODES, catalogRows, claudeModels, configOptions, inCatalog, otherApi, reportedModel } from './models.mjs';
import { permissionRequest, safetyReturn, sessionSuggestions } from './permissions.mjs';
import { agentPolicy, givenIsolation } from './policy.mjs';
import { toolCallFields, ToolCallCache } from './tools.mjs';
import { elicitationForm, questionForm } from './questions.mjs';
import { ClaudeWaits } from './waits.mjs';
import { CacheUse } from './compaction.mjs';
import { PromptUsage } from './usage.mjs';
import { LiveUsage, takesLiveUsage } from './live-usage.mjs';
import { ASSISTANT_BLOCKS, MESSAGES, USER_BLOCKS, Unrecognized, messageName } from './registry.mjs';

// The Claude Agent SDK this entry runs, as the handshake's `agentInfo` names it (Coda's protocol「Agent 版本」).
const SDK = (() => {
  try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.resolve('@anthropic-ai/claude-agent-sdk')), 'utf8')).version; }
  catch { return null; }
})();

// Coda's session instructions (docs/agent-protocol.md「会话指令」), ACP's `systemPrompt`: its text, '' when there is none. Only
// text appended to the agent's own is understood; anything else is refused before a session opens.
export function sessionInstructions(systemPrompt) {
  if (systemPrompt === undefined || systemPrompt === null) return '';
  if (systemPrompt.mode !== 'append') throw new RequestError(-32602, '会话指令只支持 append 模式');
  const { content } = systemPrompt;
  if (!Array.isArray(content) || content.some(block => block?.type !== 'text' || typeof block.text !== 'string')) throw new RequestError(-32602, '会话指令只接受文本块');
  return content.map(block => block.text).join('\n\n');
}
const text = content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(b => b.type === 'text').map(b => b.text).join('\n') : '';
// The image types the Messages API takes.
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
// How long an answer with pictures waits for Claude Code to say it has them (attach).
const PICTURES_WAIT_MS = 2000;
// An ACP prompt as Claude's message content: the text joined as before, or, where it has images, its blocks in order; `said`
// is its text alone, which is all the title is made of. An image without data, or of a type the API does not take, is refused
// (invalid params), never sent without it.
function promptInput(prompt) {
  for (const block of prompt) {
    if (block?.type !== 'image') continue;
    if (typeof block.data !== 'string' || !block.data) throw new RequestError(-32602, '图片缺少数据');
    if (typeof block.mimeType !== 'string' || !IMAGE_TYPES.has(block.mimeType.toLowerCase())) {
      throw new RequestError(-32602, `不支持的图片格式${typeof block.mimeType === 'string' ? `：${block.mimeType}` : ''}，只支持 JPEG、PNG、GIF、WebP`);
    }
  }
  const said = prompt.filter(block => block.type === 'text').map(block => block.text).join('\n');
  if (!prompt.some(block => block.type === 'image')) return { content: said, said };
  const content = prompt.flatMap(block => block.type === 'text' ? (block.text ? [{ type: 'text', text: block.text }] : [])
    : block.type === 'image' ? [{ type: 'image', source: { type: 'base64', media_type: block.mimeType.toLowerCase(), data: block.data } }] : []);
  return { content, said };
}
// What Claude Code could take for a command, but for a /compact alone, which `compact` lets through (ClaudeSession composed).
const commanding = (content, compact) => typeof content === 'string' ? /^\s*\//.test(content) && !(compact && /^\s*\/compact(?:\s|$)/.test(content))
  : content.some(block => block.type === 'text' && /^\s*\//.test(block.text));
const interrupted = m => ['interrupt', 'cancelled'].includes(m.stop_reason) || ['aborted_streaming', 'aborted_tools'].includes(m.terminal_reason);
const errorText = m => (m.errors?.length ? m.errors : [m.result || m.subtype]).join('\n');
// The inputs a result names as taken in by its turn.
const takenIn = m => m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : []);
// What only a turn of the main thread that is not a compaction has: what it was woken by, its tools' results. A compaction
// has neither, nor does a subagent going on beside it, so that while one goes only these tell that a turn of Claude's own
// has begun. What Claude says can be either's (receive).
const conversing = m => !m.parent_tool_use_id && m.type === 'user'
  && (!!m.origin || (Array.isArray(m.message?.content) && m.message.content.some(block => block?.type === 'tool_result')));
const failure = (message, code = -32603, data) => new RequestError(code, message, data);
const mismatch = (began, now) => failure(`这个会话在「${began}」中建立，当前出借隔离方式为「${now}」，请在出借机切回「${began}」后恢复`, undefined, { reason: 'isolation-mismatch' });
// A request for a session not running, with why (what ended it, `endReason`).
const notRunning = reason => failure(`Claude 会话未在运行${reason ? `：${reason}` : ''}`, -32001);
// An input refused before it went into the native session: nothing ran it, so Coda may send it again (docs/agent-protocol.md
// 「原生会话已结束」: `session_ended`, `not_accepted`). A failure the error already names (a quota, a service) keeps its kind,
// with `not_accepted` where the kind takes an input (not `auth_required`).
const refused = error => {
  const own = error.data?._meta?.coda?.failure;
  const failure = !own ? { kind: 'session_ended', input: 'not_accepted' } : own.kind === 'auth_required' ? own : { ...own, input: 'not_accepted' };
  return new RequestError(error.code ?? -32603, error.message, { _meta: { coda: { failure } } });
};
// The login chosen for Claude cannot be read (auth.mjs): the user's to mend by signing in again. The session itself goes on.
class LoginUnreadable extends RequestError {
  constructor({ message }) { super(-32603, message, { _meta: { coda: { failure: { kind: 'auth_required', login: 'Anthropic OAuth' } } } }); }
}
const denied = { behavior: 'deny', message: 'Coda 没有在请求结束前给出审批' };
const planned = { behavior: 'deny', message: '当前审批模式不允许这个操作' };
const sealed = { behavior: 'deny', message: '封装会话只能使用宿主传入的 MCP 工具' };
// A child session's output that comes before its task, kept until the task names that session: all of it, since what streamed
// counts as said, a message's streamed pieces as one.
const CHUNKS = new Set(['agent_message_chunk', 'agent_thought_chunk']);
// What a turn says or does, as against what the session is (its settings, commands, title, usage).
const SAYING = new Set([...CHUNKS, 'tool_call', 'tool_call_update', 'plan']);
// How many messages sent into a prompt (steer) may be waiting to be taken at once.
const STEERING_LIMIT = 32;
// How many calls in a row the safety check may send back to Claude before the user is asked (permission).
const RETURNS_LIMIT = 3;
// The message types handled whatever their subtype (receive); a system message is handled by its subtype.
const WHOLE = new Set(['assistant', 'user', 'stream_event', 'result', 'rate_limit_event']);

class InputStream {
  queue = []; wake = null; ended = false;
  push(message) { this.queue.push(message); this.wake?.(); }
  close() { this.ended = true; this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    while (!this.ended) {
      if (this.queue.length) yield this.queue.shift();
      else await new Promise(resolve => { this.wake = resolve; });
    }
  }
}

// The project machine's `workspace__` tools (older backends list only the first three) are what the controller may be asked for.
const CONTROLLER_PREFIX = 'mcp__controller__workspace__';
const CONTROLLER_TOOLS = ['read_file', 'write_file', 'bash', 'bash_output', 'bash_stop'].map(name => `${CONTROLLER_PREFIX}${name}`);
// What a borrowed and a packaged session share: no native tools, no settings files, no slash commands (so no skills), no
// Coda variables in Claude's environment, and only the MCP servers that were configured (`mcp-config`). `commands`: Claude Code
// keeps its commands, without which it cannot compact when asked; the session then says which it takes (composed).
function seal(launch, { commands = false } = {}) {
  for (const name of Object.keys(launch.env)) {
    if (name.startsWith('CODA_') || name === 'CLAUDE_CODE_SHELL') delete launch.env[name];
  }
  // A saved prompt snapshot can replay a stale schema for a still-present tool.
  launch.env.CLAUDE_CODE_HOST_PROMPT_SUPERSEDES_RECORD = '1';
  launch.env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
  Object.assign(launch, { tools: [], settingSources: [], extraArgs: { ...launch.extraArgs, 'strict-mcp-config': null, ...(!commands && { 'disable-slash-commands': null }) } });
  delete launch.additionalDirectories;
}
// What Claude Code has of its own in Nocturne: its files are the project machine's mounted there, its commands run on that machine
// (layer.mjs). Claude Code has `Glob` and `Grep` only where they are named.
const NATIVE_TOOLS = ['Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep', 'Bash', 'TaskStop', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'ToolSearch'];
// Those that change nothing, allowed whatever the mode.
const READING_TOOLS = ['Read', 'Glob', 'Grep', 'TaskStop', 'ToolSearch'];
// Those that change the project or start a command on its machine: none in a plan or `dontAsk`, but for the plan's own file.
const CHANGING_TOOLS = new Set(['Bash', 'Edit', 'Write', 'NotebookEdit']), PLANS = GUEST_HOME + '/.claude/plans/';
// Those that ask the user themselves.
const ASKING_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
// The modes of a session in Nocturne, and Claude Code's own mode in each. The project machine asks about every write and command
// (`coda.workspace-files`), so Claude Code does not ask as well.
const LENT_MODES = { default: 'bypassPermissions', bypassPermissions: 'bypassPermissions', plan: 'plan', dontAsk: 'dontAsk' };
// A mount's root as Coda takes it (docs/agent-protocol.md): a canonical absolute path, not `/`.
const canonical = path => typeof path === 'string' && /^(\/[^/\0\r\n]+)+$/.test(path) && posix.normalize(path) === path;
// Claude Code ends a tool call on an HTTP MCP server after 60 seconds unless the server says otherwise; remote-exec may run 600.
const MCP_TOOL_TIMEOUT_MS = 660_000;
// How long a restricted session's MCP servers, or the loopback's startup requests to the controller, are waited for and tried
// again: `CODA_MCP_RETRY_BUDGET_MS` (ms) where set.
// What a restricted session says when its servers are not up in time (friend-runtime.mjs knows it by this).
export const UNREADY = 'Claude 的 MCP 服务未能就绪';
// A project machine's time zone by an ICU zone name (UTC included), or none: offsets such as `GMT+5`, `+05:00` or `Etc/GMT-5`
// are not taken, since POSIX `TZ` reads some of them the other way round.
function zone(name) {
  if (!name) return undefined;
  try {
    const { timeZone } = new Intl.DateTimeFormat('en', { timeZone: name }).resolvedOptions();
    return timeZone === 'UTC' || Intl.supportedValuesOf('timeZone').includes(timeZone) ? timeZone : undefined;
  } catch { return undefined; }
}
export const retryBudget = (env, fallback) => {
  const ms = Number.parseInt(env.CODA_MCP_RETRY_BUDGET_MS ?? '', 10);
  return ms >= 0 ? ms : fallback;
};

export class ClaudeSession {
  // `env`: what the SDK's process is started with; `onEnded`: the query ended without being closed; `now`: the clock what is
  // told of the main thread's cache, and of its wakeups' times, is read by, and how long a run on Linux has gone on.
  // `titleWaitMs`: how long a borrowed session's answer waits for its title (titles.mjs settleTitle). `isolation`: how this
  // machine lends (policy.mjs lendIsolation).
  constructor({ sdk, env = process.env, environment = sdkEnvironment, initializationTimeoutMs = 60_000, onEnded = () => {}, now = Date.now, borrowed, layout, titleWaitMs = TITLE_WAIT_MS, isolation = givenIsolation(env) }) {
    Object.assign(this, { sdk, env, environment, initializationTimeoutMs, onEnded, now, titleWaitMs, isolation });
    this.phase = 'new'; this.input = new InputStream(); this.prompts = new Map(); this.withdrawals = new Map();
    // The messages sent into the prompt's turn not yet taken (steer), the prompt whose own turn ended before they were, how
    // the prompt ends once it is ending before they are taken (dropRest), and whether a native turn is going.
    this.steering = new Set(); this.held = null; this.ending = null; this.turning = false;
    // How many times Coda has stopped what the session runs: an answer that crosses a stop sends no pictures (attach).
    this.stops = 0;
    // The pictures of an answer that Claude Code has not said it has (attach): by their message's uuid, what ends the wait.
    this.sending = new Map();
    // The model chosen that the turn going runs as (system init): what its usage says it asked for on Claude's own models.
    this.turnAsked = null;
    // The models the turn's main thread said it ran on (its init, its own messages; never a subagent's), for that usage.
    this.turnModels = new Set();
    // The model services chosen in Coda (providers.mjs), and the service's model the query runs on: null on Claude's own.
    this.layout = layout;
    this.borrowed = borrowed;
    // Packaged by the host (`CODA_AGENT_POLICY`, policy.mjs): its tools are only the MCP servers it gives at open.
    this.packaged = agentPolicy(env, !!borrowed) === 'packaged';
    // `lifetime`: aborted as the session ends, so that nothing it still answers waits on what can no longer come (a title).
    // `titleWaits`: what stops each wait for a turn's title (settleIsolatedTitle), as Coda stops the session's work (cancel).
    if (borrowed?.isolated) { this.pendingInputs = []; this.lifetime = new AbortController(); this.titleWaits = new Set(); }
    this.services = borrowed ? [] : chosenServices(env); this.serviceModel = null;
    // Which long-lived login stored for Coda its CLI is started with (auth.mjs storedLogin), null for none; and whether the account of
    // the login there is now is known (`account`), read of a query on Claude's own API.
    this.storedLogin = null; this.identified = false;
    this.models = []; this.commands = []; this.terminal = null; this.current = { mode: 'default', model: undefined, effort: null, ultracode: null };
    // Streamed text by API message, so that the complete message adds only what was not streamed; tool calls said.
    this.streams = new Map(); this.streamed = new Map(); this.tools = new ToolCallCache(); this.children = new Set(); this.early = new Map(); this.compaction = null;
    this.waits = new ClaudeWaits({ say: (params, sessionId = this.sessionId) => this.notify('_coda/wait', { sessionId, ...params }),
      going: () => this.prompts.size > 0 || this.waits.handling, registered: sessionId => this.registered(sessionId), now });
    // By session (a subagent's its own), the calls in a row sent back to Claude (permission): until one of its own succeeds, or, the main thread's, its new turn.
    this.returned = new Map();
    // What is told of the main thread's cache (compaction.mjs); while a compaction Coda asked for goes, its input and answer; and
    // what the native turn going said of compacting (its boundary, its failure, its command's output), the compaction's once
    // that turn's result names its input.
    this.cacheUse = new CacheUse({ now }); this.compacting = null; this.turnCompaction = {};
    // What the main thread said in a turn opened while that compaction goes, until it is told whose the turn is (receive).
    this.aside = [];
    // The native loop's state as the SDK last said it (session_state_changed: running, requires_action, idle), never as the
    // waits would have it; null where not known: before it says, in a query started or moved to, once the session ends.
    this.execution = null;
    // What the prompts use, from the SDK's cumulative modelUsage, and when, from the responses heard (usage.mjs): told in the prompt's
    // response as `usage`, in its error, or, a turn of Claude's own, in the report that ends what it handled; what neither
    // can tell, in a report of its own (tellUsage).
    this.usage = new PromptUsage({ now });
    // The same told as the turn goes (live-usage.mjs), written beside the batches themselves (`written`, counted).
    this.live = new LiveUsage({ read: () => this.unhandedUsage(), say: message => this.written?.(message) });
    // The models of the turn before: what subagents use between turns is told by them.
    this.lastModels = new Set();
    this.unrecognized = new Unrecognized(params => this.notify('_coda/unrecognized', { sessionId: this.sessionId, ...params }));
  }
  connect(stream) {
    this.connection = agent({ name: 'coda-claude' })
      .onRequest('initialize', params => params ?? {}, async ({ params }) => {
        this.offered = params._meta?.coda?.friendMcpNames;
        this.providers = params._meta?.coda?.providerMcpNames;
        this.live.enabled = this.usage.keeping = takesLiveUsage(params);
        this.unrecognized.taken = !!params.clientCapabilities?._meta?.coda?.unrecognized;
        const workspaceAccess = await this.workspaceAccess();
        return { protocolVersion: PROTOCOL_VERSION, agentInfo: SDK ? { name: 'claude-agent-sdk', version: SDK } : { name: 'coda-claude', version: '1' },
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { ...(!this.packaged && { additionalDirectories: {} }), systemPrompt: {} }, _meta: { coda: { waits: {}, ...(!this.packaged && { compact: {} }), sessionState: {}, ...(workspaceAccess && { workspaceAccess }) } } },
          _meta: { steering: { supported: true } } };
      })
      // Read these requests as sent: the SDK's own parsers drop fields its schema does not name.
      .onRequest('session/new', params => params ?? {}, ({ params }) => this.open(params))
      .onRequest('session/load', params => params ?? {}, ({ params }) => this.open(params, params.sessionId))
      .onRequest('session/set_config_option', ({ params }) => this.configure(params.configId, params.value))
      .onRequest('session/set_mode', async ({ params }) => { await this.configure('mode', params.modeId); return {}; })
      .onRequest('session/prompt', ({ params }) => this.prompt(params))
      .onRequest('_session/steering', params => params ?? {}, ({ params }) => this.steer(params))
      .onNotification('session/cancel', ({ params }) => this.cancel(params))
      .onRequest('_coda/wait/stop', params => params, ({ params }) => this.stopWait(params))
      .onRequest('_coda/session/compact', params => params ?? {}, ({ params }) => this.compact(params))
      .onRequest('_coda/session/state', params => params ?? {}, ({ params }) => this.sessionState(params))
      .connect(this.counted(stream));
    this.client = this.connection.client;
    return this.connection;
  }
  // `stream`, and right after each batch of usage is written to it (a prompt's answer or error, or a wait's report with `usage`), what
  // is left then: between the two nothing is written.
  counted({ readable, writable }) {
    const writer = writable.getWriter(), prompts = new Map();
    this.written = message => { void writer.write(message).catch(() => {}); };
    return {
      readable: readable.pipeThrough(new TransformStream({ transform: (message, controller) => {
        if (message?.method === 'session/prompt' && message.id !== undefined) prompts.set(message.id, message.params?.sessionId);
        controller.enqueue(message);
      } })),
      writable: new WritableStream({ write: message => {
        const writing = writer.write(message), answer = message?.method === undefined && prompts.has(message?.id);
        const usage = answer ? message.result?.usage ?? message.error?.data?._meta?.coda?.usage : message?.method === '_coda/wait' ? message.params?.usage : undefined;
        this.usage.handed(usage);
        if (answer || usage) this.live.handed(answer ? prompts.get(message.id) : this.sessionId);
        if (answer) prompts.delete(message.id);
        return writing;
      }, close: () => writer.close(), abort: reason => writer.abort(reason) }),
    };
  }
  // What is used and no batch has said yet; of a compaction Coda asked for nothing, as of its result (result, unsaidUsage).
  unhandedUsage() {
    return this.usage.unsaid(this.turnAsked, [...this.turnModels.size ? this.turnModels : this.lastModels], !(this.compacting && !this.waits.handling && !this.waits.unclaimed));
  }
  notify(method, params) { void this.client?.notify(method, params).catch(() => {}); }
  update(sessionId, update) {
    // Coda takes a child session's updates once a wait has named it.
    if (sessionId !== this.sessionId && !this.children.has(sessionId)) {
      if (!this.early.has(sessionId)) this.early.set(sessionId, []);
      const early = this.early.get(sessionId), last = early.at(-1);
      if (CHUNKS.has(update.sessionUpdate) && last?.sessionUpdate === update.sessionUpdate && last.messageId !== undefined && last.messageId === update.messageId)
        early[early.length - 1] = { ...last, content: { type: 'text', text: last.content.text + update.content.text } };
      else early.push(update);
      return;
    }
    // What a turn of Claude's own says comes after what it handles (`claim`).
    if (sessionId === this.sessionId && SAYING.has(update.sessionUpdate)) this.waits.claim();
    this.notify('session/update', { sessionId, update });
  }
  registered(sessionId) {
    this.children.add(sessionId);
    for (const update of this.early.get(sessionId) ?? []) this.notify('session/update', { sessionId, update });
    this.early.delete(sessionId);
  }
  options() { return configOptions(this.models, this.current, this.lent ? MODES.filter(({ id }) => Object.hasOwn(LENT_MODES, id)) : MODES); }
  // Claude Code's own mode for the one chosen in Coda.
  nativeMode(mode = this.current.mode) { return this.lent ? LENT_MODES[mode] : mode; }
  // The mode a plan was made from is the one its approval goes back to (permission).
  setMode(mode) {
    if (mode === 'plan' && this.current.mode !== 'plan') this.beforePlan = this.current.mode;
    this.current.mode = mode;
  }

  // What Claude is told of the project machine, and that machine's facts, by its provider's handshake (project-context.mjs).
  async project(providers) {
    let facts;
    const context = await projectContext(providers, async (server, params) => {
      const result = await this.borrowed.initializeProvider(server, params);
      facts = result?._meta?.coda?.projectEnvironment;
      // The date told and Claude Code's clock (`TZ`) take the same zone: one ICU names, or none (UTC).
      if (facts) facts.timeZone = zone(facts.timeZone);
      return result;
    });
    return { context, facts };
  }
  // Told Coda as the connection opens: in Nocturne Claude works in the project mounted there with its own tools. The handshake made
  // for it is the session's too (open).
  async workspaceAccess() {
    if (this.isolation !== 'nocturne' || !this.borrowed?.layer || !this.borrowed.initializeProvider || !this.providers?.includes('coda.workspace-files')) return;
    const project = await this.project(this.providers);
    if (!project.facts) return;
    this.met = project;
    const { root } = project.facts;
    if (canonical(root) && (await this.borrowed.layer.unready(this.borrowed.isolated.signal, undefined, project.facts)).supported) return { mode: 'provider-mount', root };
  }

  mcpServersForBorrowing() {
    const { server, names } = this.borrowed;
    if (!server) return {};
    return { ...(this.borrowed.root ? { controller: { ...server, timeout: MCP_TOOL_TIMEOUT_MS } } : {}),
      ...Object.fromEntries(names.map(name => [name, { type: 'http', url: server.url + '/' + name, timeout: MCP_TOOL_TIMEOUT_MS }])) };
  }

  async open({ cwd, mcpServers = [], additionalDirectories = [], systemPrompt, _meta }, resume) {
    if (this.phase !== 'new') throw failure('每个 Claude 进程只有一个会话', -32600);
    const instructions = sessionInstructions(systemPrompt);
    this.phase = 'starting';
    try {
      if (this.borrowed || this.packaged) this.layout ??= await privateLayout(this.env, this.borrowed?.directory);
      const dir = this.layout?.cwd ?? await realpath(cwd);
      if (!(await stat(dir)).isDirectory()) throw failure('cwd 不是目录', -32602);
      if (resume && this.packaged) await migratePackaged(this.layout, cwd, resume);
      // An isolated borrowed session is told where its files and commands are (the project machine), and the date there.
      let context = '', facts;
      if (this.borrowed?.initializeProvider) {
        const providers = _meta?.coda?.providerMcpNames ?? this.providers;
        ({ context, facts } = this.met && providers.includes('coda.workspace-files') ? this.met : await this.project(providers));
      }
      // Where Claude Code keeps the session's history: the guest's cwd in Nocturne (layer.mjs), else the private workspace.
      this.cwd = dir;
      if (this.borrowed?.layer) await this.chooseLayer(facts, resume);
      // Claude Code's own environment notes speak of the machine it runs on, and it has no public option to change them. Outside
      // Nocturne with a login shell from the project machine its `SHELL` is that one (below), so the Shell it names is right. In
      // Nocturne only a Mac lender's can be (a Linux one's is the guest's), so the Shell is always named there.
      // Remove this once Claude Code officially lets a host say which machine the notes are of.
      if (facts) context += `\nClaude Code 自己写的环境说明里，${this.lent || !facts.loginShell ? 'Platform、Shell 和 OS Version' : 'Platform 和 OS Version'} 说的是它自己运行的机器，不是执行命令的机器，写命令时以这里为准。`;
      // The project machine searches the workspace alone (layer.mjs RG); elsewhere on its tree Grep and Glob go over the mount.
      if (this.layer?.tmp) context += '\n文件工具可以直接读写这台机器上的其他目录。搜索工作区以外的目录请在 Bash 里用 rg、grep 或 find，Grep 和 Glob 在那里很慢。';
      if (resume && this.sandbox) await this.sandbox.refreshTools(resume, this.cwd);
      else if (resume && this.layout) await refreshTools(this.layout, resume, this.cwd);
      if (resume && !await this.hasHistory(resume)) throw failure('原生 Claude 会话不存在', -32002);
      const login = storedLogin(this.env), environment = await this.environment(this.env);
      this.storedLogin = login;
      this.sessionId = resume ?? randomUUID();
      // Bound before the first run: one that fails may already have written the session's history in the Linux sandbox.
      if (this.sandbox) await this.bind();
      if (this.phase !== 'starting') throw failure('Claude 会话在启动时已关闭', -32001);
      const shell = this.borrowed || this.packaged ? null : sessionShell(this.env, dir);
      const append = [context, instructions].filter(Boolean).join('\n\n');
      // Coda's ordinary MCP servers use stdio. A borrowed session uses the launcher-owned loopback endpoint.
      if (this.borrowed) {
        const offered = _meta?.coda?.friendMcpNames ?? this.offered;
        this.borrowed.noWorkspace = Array.isArray(offered) && !offered.includes('workspace');
        this.borrowed.names = Array.isArray(offered) ? offered.filter(name => typeof name === 'string'
          && /^[a-zA-Z0-9_-]{1,64}$/.test(name) && !['controller', 'workspace'].includes(name)).slice(0, 32) : [];
        // In Nocturne Claude's own tools take the place of the controller's.
        this.borrowed.root = !this.lent && !!this.borrowed.server && !this.borrowed.noWorkspace;
        if (!this.lent && this.borrowed.probeRoot && !Array.isArray(offered) && !_meta?.coda?.probe) {
          const timeout = AbortSignal.timeout(retryBudget(this.env, 10_000));
          const signal = this.borrowed.isolated?.signal;
          try { this.borrowed.root = await workspaceOffered(this.borrowed.server.url, signal ? AbortSignal.any([signal, timeout]) : timeout); }
          catch { throw new RequestError(-32603, UNREADY, { code: 'service_unavailable', effects: 'none' }); }
          this.borrowed.noWorkspace = !this.borrowed.root;
        }
      }
      const servers = this.borrowed ? this.mcpServersForBorrowing() : Object.fromEntries(mcpServers.filter(server => typeof server.command === 'string').map(({ name, command, args = [], env = [] }) =>
        [name, { command, args, ...(env.length ? { env: Object.fromEntries(env.map(variable => [variable.name, variable.value])) } : {}) }]));
      // The tool names Claude Code gives these servers' tools (its names for the servers keep letters, digits, `_` and `-`).
      if (this.packaged) this.prefixes = Object.keys(servers).map(name => `mcp__${name.replace(/[^a-zA-Z0-9_-]/g, '_')}__`);
      // A restricted session has only the servers it is given to work with: it never goes on without one of them (mcpReady). A
      // probe for the catalog never runs a turn, and an ordinary session keeps whatever the user's own configuration has.
      // A probe is never given an input, since its servers were never checked.
      this.probe = Boolean((this.borrowed || this.packaged) && _meta?.coda?.probe === true);
      this.required = (this.borrowed || this.packaged) && !this.probe ? Object.keys(servers) : [];
      // What every query of the session starts with; a model of a chosen service runs in a query of its own (`reroute`).
      this.launch = {
        // Skipping every approval is a mode the user may switch to later; the SDK refuses it unless allowed at start.
        permissionMode: 'default', allowDangerouslySkipPermissions: true, settingSources: ['user', 'project', 'local'],
        // Coda's session instructions (what its clients render, what the project's plugins say) follow Claude Code's own.
        systemPrompt: { type: 'preset', preset: 'claude_code', ...(append ? { append } : {}) },
        // Sessions reach each other through Coda's send, which the user approves and both threads show. A native peer
        // message would start a turn Coda cannot attribute. Continuing a native subagent is in-process and unaffected.
        settings: { crossSessionInbound: 'refuse', autoMemoryEnabled: false, autoDreamEnabled: false },
        // The native project context tool can quote past sessions. Keep the current transcript for resume.
        disallowedTools: ['SendToProjectContext'],
        includePartialMessages: true, forwardSubagentText: true, cwd: dir,
        // A packaged session always has its own list, empty or not, so that Claude Code never looks for another.
        ...(Object.keys(servers).length || this.packaged || this.borrowed ? { extraArgs: { 'mcp-config': this.mcpConfig({ mcpServers: servers }) } } : {}), ...(additionalDirectories.length ? { additionalDirectories } : {}),
        // Identify Coda even when a parent supplied an SDK label (anthropics/claude-code#97074).
        // Claude Code reports running and idle only when asked: idle is what ends a task's wait.
        // Claude Code's own temp root (scratchpad, tasks) goes under the directory Coda reclaims with the session; older backends give none.
        env: { ...environment, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_ENTRYPOINT: 'coda', CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
          ...(shell ? { CLAUDE_CODE_SHELL: shell } : {}),
          ...(this.env.CODA_SESSION_TMP ? { CLAUDE_CODE_TMPDIR: this.env.CODA_SESSION_TMP } : {}), ...this.layout?.env },
        // Stop supplies the complete list of scheduled wakeups. A CronCreate result alone cannot tell whether one was later
        // deleted or fired.
        hooks: { Stop: [{ hooks: [async input => {
          if (input.session_id === this.sessionId && Array.isArray(input.session_crons)) this.waits.scheduled(input.session_crons.filter(cron =>
            typeof cron?.id === 'string' && cron.id && typeof cron.schedule === 'string' && typeof cron.recurring === 'boolean').slice(0, 50));
          return {};
        }] }] },
        canUseTool: (toolName, input, context) => this.permission(toolName, input, context),
        onElicitation: (request, context) => this.elicitation(request, context),
        stderr: data => process.stderr.write(data),
      };
      // A packaged session keeps the approval modes, bypass included (`allowDangerouslySkipPermissions`): a mode only decides
      // whether the host's MCP tools are asked about, and with `tools: []` and no settings there are no others to skip asking for.
      if (this.packaged) seal(this.launch);
      if (this.borrowed) {
        seal(this.launch, { commands: !!this.pendingInputs });
        if (!this.lent) this.current.mode = 'dontAsk';
        Object.assign(this.launch, {
          allowDangerouslySkipPermissions: !!this.lent,
          ...(this.lent && { tools: NATIVE_TOOLS, hooks: { ...this.launch.hooks, PreToolUse: [{ hooks: [async input => this.beforeTool(input)] }] } }),
          ...(!this.borrowed.server && { persistSession: false }),
          allowedTools: [...(this.lent ? READING_TOOLS : []), ...Object.keys(servers).flatMap(name => name === 'controller'
            ? [...CONTROLLER_TOOLS, `${CONTROLLER_PREFIX}*`] : [`mcp__${name}__*`])], permissionMode: this.nativeMode(),
        });
        // Use the project machine's time zone for Claude Code's date, including at day changes.
        if (this.borrowed.initializeProvider) {
          this.launch.env.TZ = facts?.timeZone ?? 'UTC';
          // Claude Code names the shell of its environment notes after `SHELL`; in Nocturne it is the guest's own (layer.mjs), until a
          // Mac lender's runner puts the project machine's in its place.
          if (this.lent) this.launch.env.SHELL = '/bin/bash';
          else if (facts?.loginShell) this.launch.env.SHELL = facts.loginShell;
          // A recorded prompt would keep telling a resumed session the facts and date it was first opened with.
          this.launch.systemPrompt.snapshot = false;
        }
      }
      const listed = listedModels(this.services, this.env.CODA_PLUGIN_STATE);
      const at = resume ? { resume } : { sessionId: this.sessionId };
      if (this.pendingInputs) await this.startIsolated(at, this.borrowed.isolated.signal);
      else this.start(at);
      const initialization = await this.initialized(), served = await listed;
      if (this.phase !== 'starting') throw failure('Claude 会话在初始化时结束', -32001);
      const account = initialization.account;
      this.credentials = account?.email || account?.tokenSource && account.tokenSource !== 'none'
        || account?.apiKeySource && account.apiKeySource !== 'none'
        || environment.ANTHROPIC_API_KEY || environment.ANTHROPIC_AUTH_TOKEN || environment.CLAUDE_CODE_OAUTH_TOKEN ? 'ready' : 'missing';
      if (this.borrowed && account?.apiProvider === 'firstParty' && account.tokenSource === 'none'
          && (!account.apiKeySource || account.apiKeySource === 'none')) {
        this.credentials = 'missing';
        throw failure('出借机 Claude 尚未登录，请在出借机登录后重试');
      }
      await this.mcpReady(this.borrowed?.isolated?.signal, { opening: true });
      this.models = [...await this.ownModels(initialization.models, account), ...served]; this.commands = initialization.commands ?? [];
      this.current.model = this.models[0]?.id; this.current.ultracode = await this.ultracode();
      if (this.phase !== 'starting') throw notRunning(this.endReason);
      if (this.lent) await this.bind();
      this.phase = 'running';
      return { ...(resume ? {} : { sessionId: this.sessionId }), configOptions: this.options(),
        ...(this.borrowed ? { _meta: { coda: { friendMcpNames: this.borrowed.names } } } : {}) };
    } catch (error) {
      await this.close();
      throw error instanceof RequestError ? error : failure(error?.message || 'Claude 会话启动失败');
    }
  }
  // Claude's own models: Claude Code's list, and with it the catalog's others (models.mjs) where that list is a first-party
  // login's default one, with none of the user's or an administrator's in its place. Listed in `modelPicker`, a flag setting
  // every later query starts with too, `setModel` takes each without asking the API.
  async ownModels(rows, account) {
    const extended = account?.apiProvider === 'firstParty' && !otherApi(this.launch.env) && catalogRows(rows);
    if (!extended) return claudeModels(rows);
    const { effective } = await this.query.getSettings();
    if (effective?.modelPicker || effective?.availableModels || otherApi(effective?.env)) return claudeModels(rows);
    const models = claudeModels(extended);
    const modelPicker = { options: models.filter(model => inCatalog(model.id)).map(({ id, shortName }) => ({ model: id, label: shortName })) };
    await this.query.applyFlagSettings({ modelPicker });
    this.launch.settings = { ...this.launch.settings, modelPicker };
    return models;
  }
  async bind() {
    const { identity } = this.layer;
    try {
      if (this.sandbox) await this.sandbox.save(this.sessionId, { ...identity, cwd: this.cwd });
      else await replaceCredentialFile(bindingPath(this.borrowed.directory, this.sessionId), JSON.stringify(identity), this.borrowed.isolated.signal);
    } catch { throw failure('无法保存会话沙箱绑定'); }
  }
  // Whether there is a native history to resume.
  hasHistory(id) {
    return this.sandbox ? this.sandbox.exists(id, this.cwd) : this.sdk.getSessionInfo(id, { dir: this.cwd });
  }
  // By this machine's setting alone: neither way stands in for the other, and a session goes on only the way it began.
  async chooseLayer(facts, resume) {
    const { linux } = this.borrowed.layer, file = resume && bindingPath(this.borrowed.directory, resume);
    const binding = resume && await readBinding(file);
    const sealed = resume && !binding && await this.sdk.getSessionInfo(resume, { dir: this.cwd });
    // A history in the Linux sandbox is not where the SDK looks: the binding alone says where the session began.
    const kept = resume && !sealed && !(linux && binding) && await this.sdk.getSessionInfo(resume);
    if (this.isolation !== 'nocturne') {
      if (binding || kept) throw mismatch('Nocturne 系统沙箱', '内置 MCP');
      return;
    }
    if (sealed) throw mismatch('内置 MCP', 'Nocturne 系统沙箱');
    const selected = await this.borrowed.layer.unready(this.borrowed.isolated.signal, binding || (kept ? nocturne : undefined), facts);
    const result = selected.supported && !facts?.root ? { code: 'workspace-missing', message: '项目机没有给出工作区' } : selected;
    if (!result.supported) {
      const data = typeof result.code === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(result.code) ? { reason: result.code } : undefined;
      throw failure(binding || kept ? `这个会话在 Nocturne 里建立，Nocturne 未就绪：${result.message}` : result.message, undefined, data);
    }
    this.layer = result;
    this.lent = true;
    const metadata = linux && binding ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
    if (linux) this.sandbox = new SandboxHistory({ directory: this.borrowed.directory, signal: this.borrowed.isolated.signal, metadata });
    this.cwd = kept?.cwd ?? metadata?.cwd ?? facts.root;
  }
  // The SDK would put `mcpServers` in Claude's command line, where the servers' environment (Coda's token) shows to every user of
  // the machine. They go in a file only this user reads, by path, which stays until the session ends (`dropMcpConfig`).
  mcpConfig(config) {
    this.mcpDir = mkdtempSync(join(this.layout?.env.TMPDIR ?? tmpdir(), 'coda-claude-mcp-'));
    const file = join(this.mcpDir, 'mcp.json');
    writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
    return file;
  }
  dropMcpConfig() {
    if (this.mcpDir) rmSync(this.mcpDir, { recursive: true, force: true });
    this.mcpDir = null;
  }
  // A query of the session, reading a prompt stream of its own: on Claude's own models, or on `model` of a chosen
  // service, which it runs with that service as its API and that model for every role. One started after the session
  // opened goes on with the model, mode and effort chosen. `reason`: why an isolated session's CLI is started again, in fixed
  // words alone, logged once that CLI runs.
  start(at, model, signal, reason) {
    const input = this.input = new InputStream();
    const entry = this.served(model), service = entry && this.services.find(service => service.ref === entry.service);
    const settings = { ...this.launch.settings, ...(this.current.effort ? { effortLevel: this.current.effort } : {}),
      ...(this.current.ultracode === true ? { ultracode: true } : {}),
      ...(entry ? serviceSettings(service, entry.model) : {}) };
    // The window of a service's model, which Claude Code would else take to be 1M. In the environment, not the flag settings:
    // one the user set there, or in the `env` of their settings, stands over it.
    const env = entry?.contextWindow ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(entry.contextWindow), ...this.launch.env } : this.launch.env;
    // On a service its usage says the service and the model asked of it, when its address gives a reference (providers.mjs); else the model as Coda has it.
    const reference = service && serviceReference(service.url);
    this.serviceModel = entry ? model : null; this.cacheUse.restarted(); this.execution = null;
    this.unsaidUsage(this.compacting);
    this.usage.restarted(!!at.resume, service ? reference ? { service: reference, asked: entry.model } : { asked: model } : null, entry?.model);
    // A compaction in the query moved off ends with it.
    this.compacting?.answer({ compacted: false, reason: '会话换到另一个模型，压缩没有做完' }); this.compacting = null; this.aside = [];
    this.freshProfileDir = this.borrowed && newProfileDirectory(this.layout.env.CLAUDE_CONFIG_DIR);
    this.query = this.sdk.query({ prompt: this.input, options: { ...this.launch, ...at, env, settings,
      ...(['running', 'waking'].includes(this.phase) ? { permissionMode: this.nativeMode(), model: entry ? entry.model : this.current.model } : {}),
      ...(this.pendingInputs && { spawnClaudeCodeProcess: ({ command, args, cwd, env }) => {
        signal.throwIfAborted();
        if (input.ended) throw notRunning();
        const started = () => {
          if (reason) process.stderr.write(`Claude CLI 重新拉起：${reason}\n`);
          reason = undefined;
        };
        if (this.lent) {
          const { release: manifest, sha256, supportsExecRead: execRead, untimed, gitRead, tmp } = this.layer;
          const child = this.borrowed.layer.spawn({ command, args, env }, mounted => { if (mounted?.root) this.cwd = mounted.root; started(); },
            { manifest, sha256, execRead, untimed, gitRead, tmp, onLogin: login => { if (input === this.input && !this.storedLogin) this.login = login; } });
          this.nativeExit = new Promise(resolve => child.once('exit', resolve));
          return child;
        }
        const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
        child.once('spawn', started);
        child.stderr.on('data', this.launch.stderr);
        // SDK close drains stdin and ends the transport before the native process necessarily exits.
        this.nativeExit = new Promise(resolve => child.once('close', resolve));
        return child;
      } }) } });
    const ended = new AbortController();
    this.queryEnded = ended.signal;
    this.pump = this.consume(this.query).then(() => ended.abort(failure('Claude 会话在初始化时结束', -32001)));
  }
  // The long-lived login stored for Coda was made, replaced or removed (auth.mjs) since the CLI running was started: the next is
  // started with what is chosen now. One that cannot be read fails the input it is asked for, and is asked for again at the next: the
  // login is taken for changed until it is had.
  async relogin() {
    const login = storedLogin(this.env), chosen = await this.environment(this.env).catch(error => { throw new LoginUnreadable(error); });
    for (const name of ['CODA_CLAUDE_OAUTH_TOKEN_FILE', ...authOverrides]) {
      if (chosen[name] === undefined) delete this.launch.env[name]; else this.launch.env[name] = chosen[name];
    }
    // What was known of the account before is not this one's.
    this.storedLogin = login; this.identified = false; this.account = null; this.turnLimits = this.window = null;
  }
  // What says which login the lender has: the stored one, else Claude Code's own (layer.mjs currentLogin).
  async lentLogin(signal) {
    if (storedLogin(this.env) !== this.storedLogin) await this.relogin();
    return this.storedLogin ?? await this.borrowed.login?.(this.launch.env, signal);
  }
  async startIsolated(at, signal, reason) {
    this.login = await this.lentLogin(signal);
    signal.throwIfAborted();
    this.startedAt = this.now();
    this.start(at, undefined, signal, reason);
  }
  async initialized() {
    let timer;
    const result = await Promise.race([this.query.initializationResult(),
      this.pump.then(() => { throw failure('Claude 会话在初始化时结束', -32001); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(failure('Claude 初始化超时', -32001)), this.initializationTimeoutMs); })])
      .finally(() => clearTimeout(timer));
    // Borrowed queries initialize again on wake. A regular session's is of its Claude login, read once for each: a query on a
    // service's model does not say it, nor does moving to one and back replace it.
    if (!this.borrowed && (this.identified || this.serviceModel)) return result;
    this.identified = true;
    const { account } = result;
    const email = account?.email;
    this.account = typeof email === 'string' && email.trim() ? accountHash(email) : null;
    const env = this.launch.env;
    if (this.borrowed && !this.account && account?.apiProvider === 'firstParty'
        && !env.CLAUDE_CODE_OAUTH_TOKEN && !env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY
        && account.tokenSource !== 'none' && !account.tokenSource?.startsWith('CLAUDE_CODE_OAUTH_TOKEN')
        && (!account.apiKeySource || account.apiKeySource === 'none')) {
      this.quotaProfile = pendingProfile(this.freshProfileDir, (id, windows) => {
        this.quotaProfile = null;
        this.account = id;
        if (this.phase === 'running') this.reportQuota(windows);
      });
    }
    return result;
  }
  // Claude Code starts a session whatever its MCP servers do: one can still be connecting, or have failed for a moment. A
  // restricted session's (`required`) are waited for, a failed one connected again, until they are all connected, within one
  // deadline that also holds the requests to the SDK under way, or until `signal` or the query ends. All connected is enough,
  // whatever else is known. A server that asks for a sign-in or is disabled fails at once, as itself, and so does one the controller
  // refused (what the loopback met, `borrowed.trouble`), as soon as it is known and whether or not it was connected before: a
  // request to the SDK cut off by the deadline is no passing failure then either. One not up in time is a passing
  // unavailability, nothing having run: at opening (`opening`) one the host opens again, at a turn an input not accepted.
  // `again`: in a query that has run, which keeps what it says of a server, and its tools, as it last met it: each is first
  // connected anew, which cuts off the calls under way to it.
  async mcpReady(signal, { opening = false, again = false } = {}) {
    if (!this.required.length) return;
    const deadline = AbortSignal.any([AbortSignal.timeout(retryBudget(this.env, 10_000)), ...signal ? [signal] : []]);
    // What the loopback of another process meets comes in as it meets it, for as long as the servers are waited for (entry.mjs);
    // that it cannot be told is no failure of the session's. What it had met first (`synced`) is waited for before a server
    // is connected again, which one the controller refused never is.
    const watching = new AbortController();
    const synced = this.borrowed?.watchTrouble?.(AbortSignal.any([deadline, watching.signal])).catch(() => {});
    const cut = Promise.withResolvers(), abort = () => cut.reject(deadline.reason);
    cut.promise.catch(() => {});
    deadline.addEventListener('abort', abort, { once: true });
    if (deadline.aborted) abort();
    // The query outlives the check: what is put on it is taken off again.
    const { queryEnded } = this, end = () => cut.reject(queryEnded.reason);
    queryEnded.addEventListener('abort', end, { once: true });
    if (queryEnded.aborted) end();
    const within = promise => Promise.race([promise, cut.promise]);
    let waiting = this.required.map(name => ({ name, status: 'pending' }));
    try {
      if (again) await within(Promise.all(this.required.map(name => this.query.reconnectMcpServer(name).catch(() => {}))));
      for (let wait = 100; ; wait = Math.min(wait * 2, 1000)) {
        const statuses = new Map((await within(this.query.mcpServerStatus())).map(server => [server.name, server]));
        waiting = [];
        for (const name of this.required) {
          const status = statuses.get(name)?.status ?? 'pending';
          if (status === 'connected') continue;
          if (status === 'needs-auth') throw failure(`MCP 服务 ${name} 需要登录授权`);
          if (status === 'disabled') throw failure(`MCP 服务 ${name} 已被停用`);
          waiting.push({ name, status });
        }
        if (!waiting.length) return;
        if (waiting.some(({ status }) => status === 'failed')) await within(synced);
        this.refusal();
        // What a reconnection says of itself is not waited on: the status asked next does.
        for (const { name, status } of waiting) if (status === 'failed') await within(this.query.reconnectMcpServer(name).catch(() => {}));
        await within(delay(wait, undefined, { signal: deadline }).catch(() => {}));
      }
    } catch (error) {
      if (error !== deadline.reason || signal?.aborted) throw error;
      this.refusal();
      const message = `${UNREADY}：${waiting.map(({ name, status }) =>
        `${name}（${this.borrowed?.trouble?.get(name) === 'unavailable' ? '主控暂不可用' : status}）`).join('、')}`;
      throw new RequestError(-32603, message, opening ? { code: 'service_unavailable', effects: 'none' }
        : { _meta: { coda: { failure: { kind: 'service_unavailable', input: 'not_accepted' } } } });
    } finally {
      deadline.removeEventListener('abort', abort);
      queryEnded.removeEventListener('abort', end);
      watching.abort();
    }
  }
  // Fails as the controller's refusal of any server the session requires, as the loopback has met it so far (friend-runtime.mjs).
  refusal() {
    const name = this.required.find(name => this.borrowed?.trouble?.get(name) === 'refused');
    if (name) throw failure(`主控拒绝了 MCP 服务 ${name}`);
  }
  // Whether the query's model can run Ultracode (sdk Settings.ultracode), and whether it does; null where it cannot.
  async ultracode() {
    if (this.packaged) return null;
    const { applied } = await this.query.getSettings();
    return applied.ultracodeAvailable ? applied.ultracode === true : null;
  }
  // An isolated session's inputs are given one at a time, to the CLI the last one had; the link says how long that one is kept.
  // Neither comes before the last turn's title has settled or been given up (settleIsolatedTitle): a turn's title is worked out
  // apart from the next one's.
  advanceIsolated() {
    if (this.transition || this.prompts.size || this.compacting || this.titling || !this.pendingInputs.length || !['sleeping', 'running'].includes(this.phase)) return;
    this.transition = this.runIsolatedInput().finally(() => {
      this.transition = null;
      this.advanceIsolated();
    });
  }
  // Nothing of the session goes on in its CLI: one that exits then, or is replaced, takes nothing with it.
  get resting() { return this.phase === 'running' && !this.prompts.size && !this.turning && !this.waits.pending; }
  async runIsolatedInput() {
    const wake = this.wake = new AbortController();
    const signal = AbortSignal.any([wake.signal, this.borrowed.isolated.signal]);
    let asleepFor;
    try {
      // A CLI keeps the account it started with, and a login read from the keychain for a while: another login takes another CLI. So
      // does a run on Linux that has a limit, which a turn could come up to (layer.mjs).
      const login = this.resting ? await this.lentLogin(signal) : this.login;
      signal.throwIfAborted();
      await this.configured();
      const expiring = this.sandbox && !this.layer.untimed && this.now() - this.startedAt > RUN_RENEWED_AFTER_MS;
      if (this.phase === 'sleeping') await this.wakeIsolated(signal, this.asleepFor);
      else if (this.resting && (login !== this.login || expiring)) await this.wakeIsolated(signal, login !== this.login ? '登录标记变化' : '期限');
      else if (this.resting) await this.mcpReady(signal, { again: true });
      await this.configured();
      if (this.phase === 'running' && this.pendingInputs.length) {
        const { input, compaction, resolve, reject } = this.pendingInputs.shift();
        if (compaction) return void this.startCompaction(compaction);
        this.execution = 'running';
        // Its title, worked out as its result came (result), is told before it is answered: within its execution.
        this.sendPrompt(input).then(async answer => { await this.titleWait; resolve(answer); }, reject);
      }
    } catch (error) {
      // Stopped or closed; or the CLI exited at rest, and what waits is given to another.
      if (wake.signal.aborted || ['closing', 'sleeping'].includes(this.phase)) return;
      const { resting } = this;
      // The CLI itself did not answer: it is exiting, or no use.
      if (resting && !(error instanceof RequestError)) return await this.sleep();
      for (const input of this.pendingInputs.splice(0)) input.reject(refused(error));
      // Its CLI, if one runs, is as it was: the next input asks for the login again.
      if (error instanceof LoginUnreadable) return;
      // Servers not up in time leave the session asleep, to be woken for the input sent again.
      if (error.data?._meta?.coda?.failure?.kind === 'service_unavailable') {
        asleepFor = 'MCP 检查失败';
        if (resting) await this.sleep(asleepFor);
      } else if (this.query) this.end(this.query, error);
    } finally {
      if (this.phase === 'waking') await this.sleep(asleepFor);
      this.wake = null;
    }
  }
  // Another CLI for the session, once the last is gone: it goes on from the native history, as the session is set now.
  // `reason`: as start's.
  async wakeIsolated(signal, reason) {
    this.phase = 'waking';
    await this.retireIsolatedQuery();
    const resume = await this.hasHistory(this.sessionId);
    await this.startIsolated(resume ? { resume: this.sessionId } : { sessionId: this.sessionId }, signal, reason);
    await this.initialized();
    await this.mcpReady(signal);
    // Configuration can arrive while the CLI initializes or applies its settings.
    let setting;
    do {
      await this.configured();
      signal.throwIfAborted();
      setting = this.setting;
      const { model, effort, ultracode } = this.current;
      await this.query.setModel(model);
      await this.query.applyFlagSettings({ effortLevel: effort, ...(ultracode !== null && { ultracode }) });
      if (this.lent) await this.query.setPermissionMode(this.nativeMode());
    } while (setting !== this.setting);
    signal.throwIfAborted();
    this.phase = 'running';
  }
  // The settings asked for so far applied.
  async configured() {
    let setting;
    do { setting = this.setting; await setting; } while (setting !== this.setting);
  }
  // No CLI until the next input, which starts one for `reason` (wakeIsolated): `休眠` where it is not known.
  async sleep(reason = '休眠') {
    this.asleepFor = reason;
    await this.retireIsolatedQuery();
    if (this.phase !== 'closing') this.phase = 'sleeping';
  }
  async retireIsolatedQuery() {
    this.quotaProfile?.close(); this.quotaProfile = null;
    const { query, pump, nativeExit } = this;
    this.query = null;
    this.input.close();
    try { query?.close(); }
    finally {
      await nativeExit;
      await pump;
      this.pump = this.nativeExit = null;
    }
  }
  // The model chosen is of another service than the query's (Claude's own, or a chosen service's): the session goes on in a
  // query started for it, resuming what the last one said. Before a turn, as Coda sets a session's model before each.
  async reroute() {
    const previous = this.query;
    this.quotaProfile?.close(); this.quotaProfile = null;
    this.query = null; this.input.close();
    try { previous.close(); } catch {}
    await this.pump;
    if (this.phase !== 'running') throw notRunning(this.endReason);
    // One that cannot be started, or does not start, ends the session, as one that ends of itself does: no later turn waits on it.
    try {
      const said = await this.sdk.getSessionInfo(this.sessionId, { dir: this.cwd });
      this.start(said ? { resume: this.sessionId } : { sessionId: this.sessionId }, this.current.model);
      if (this.title) this.title.query = this.query;
      await this.initialized();
      await this.mcpReady();
      const ultracode = await this.ultracode();
      if (ultracode !== this.current.ultracode) {
        this.current.ultracode = ultracode;
        this.update(this.sessionId, { sessionUpdate: 'config_option_update', configOptions: this.options() });
      }
    } catch (error) {
      this.end(this.query, error);
      throw error instanceof RequestError ? error : failure(error?.message || 'Claude 会话启动失败');
    }
  }
  // A change of effort turns Ultracode off unless the same settings keep it on.
  keptUltracode() { return this.current.ultracode === true ? { ultracode: true } : {}; }
  // The chosen services' model that `model` is; null for one of Claude's own.
  served(model) { return this.models.find(m => m.id === model && m.model) ?? null; }
  // Whether the next turn runs in another query than this one: on another service's model, or back on Claude's own.
  rerouted() { return (this.served(this.current.model)?.id ?? null) !== this.serviceModel; }
  async configure(configId, value) {
    if (this.pendingInputs) {
      const setting = (this.setting ?? Promise.resolve()).then(() => this.applyConfig(configId, value));
      this.setting = setting.catch(() => {});
      return setting;
    }
    return this.applyConfig(configId, value);
  }
  async applyConfig(configId, value) {
    const live = this.phase === 'running', query = live ? this.query : null;
    if (!live && !(this.pendingInputs && ['sleeping', 'waking'].includes(this.phase))) throw notRunning(this.endReason);
    if (configId === 'mode') {
      if (this.borrowed && !this.lent && value !== 'dontAsk') throw failure('借用会话的工具由主控批准', -32602);
      if (!(this.lent ? Object.hasOwn(LENT_MODES, value) : MODES.some(mode => mode.id === value))) throw failure('审批模式不可用', -32602);
      await query?.setPermissionMode(this.nativeMode(value)); this.setMode(value);
    } else if (configId === 'model') {
      if (!this.models.some(model => model.id === value)) throw failure('模型不可用', -32602);
      // Between Claude's own models the query switches; to or from a service's, the next turn runs in another one, and
      // what this one still runs would end with it.
      const switching = (this.served(value)?.id ?? null) !== this.serviceModel;
      if (switching && (this.prompts.size || this.waits.pending)) throw failure('后台任务、子 Agent 或定时唤醒还没结束，结束后才能换到这个模型', -32602);
      if (query && !switching && !this.serviceModel) { await query.setModel(value); this.current.ultracode = await this.ultracode(); }
      this.current.model = value;
      // An effort chosen for the last model that this one does not have is no choice of it: the model's own goes on.
      if (this.current.effort !== null && !this.models.find(model => model.id === value).efforts.includes(this.current.effort)) {
        await query?.applyFlagSettings({ effortLevel: null, ...this.keptUltracode() }); this.current.effort = null;
      }
    } else if (configId === 'effort') {
      const effort = value === MODEL_EFFORT ? null : value;
      if (effort !== null && !this.models.find(model => model.id === this.current.model)?.efforts.includes(effort)) throw failure('推理强度不适用于当前模型', -32602);
      await query?.applyFlagSettings({ effortLevel: effort, ...this.keptUltracode() }); this.current.effort = effort;
    } else if (configId === 'ultracode') {
      if (typeof value !== 'boolean' || this.current.ultracode === null) throw failure('Ultracode 不可用', -32602);
      await query?.applyFlagSettings({ ultracode: value }); this.current.ultracode = value;
    } else throw failure(`没有设置项 ${configId}`, -32602);
    return { configOptions: this.options() };
  }
  // Answered when the native result that names this input arrives; accepting it into the input says nothing yet.
  async prompt({ prompt }) {
    // An input Claude cannot be given is refused before it is queued, moved with the session or sent; the session goes on.
    const input = promptInput(prompt);
    if (this.probe) throw refused(failure('模型目录探测会话不接受输入', -32600));
    if (this.pendingInputs) {
      if (!['running', 'sleeping', 'waking'].includes(this.phase)) throw refused(notRunning(this.endReason));
      if (this.pendingInputs.length >= 64) throw refused(failure('等待执行的 Claude 输入过多', -32602));
      return new Promise((resolve, reject) => {
        this.pendingInputs.push({ input, resolve, reject });
        this.advanceIsolated();
      });
    }
    if (this.phase !== 'running') throw refused(notRunning(this.endReason));
    // One that comes while the session moves waits for the move as well: the query is started (`rerouted` no longer says so)
    // before its servers are up.
    // Another login takes another query as well, once nothing goes on in this one: what goes on would end with it.
    const relogin = this.resting && storedLogin(this.env) !== this.storedLogin;
    if (this.rerouting || this.rerouted() || relogin) {
      if (!this.rerouting) { this.cancelling = false; this.rerouting = (relogin ? this.relogin().then(() => this.reroute()) : this.reroute()).finally(() => { this.rerouting = null; }); }
      // A query that cannot be moved to fails here, before the input is pushed.
      try { await this.rerouting; } catch (error) { throw refused(error); }
      // Stopped while it moved: no input that waited is given to the new query.
      if (this.cancelling) return { stopReason: 'cancelled' };
    }
    return this.sendPrompt(input);
  }
  sendPrompt({ content, said }) {
    const id = randomUUID();
    const answered = new Promise((resolve, reject) => this.prompts.set(id, { resolve, reject }));
    this.input.push({ type: 'user', uuid: id, session_id: this.sessionId, parent_tool_use_id: null, message: { role: 'user', content }, ...this.composed(content) });
    this.heard(said);
    return answered;
  }
  // An isolated session takes one command, /compact, and with no workspace none. Claude Code's others would act on the lender's
  // side: such an input is marked as text, which Claude Code does not look for a command in.
  composed(content) { return this.pendingInputs && commanding(content, !this.borrowed.noWorkspace) ? { client_composed: true } : {}; }
  // A message into the turn going (docs/agent-protocol.md「插话」): Claude Code takes one sent with priority `next` into the
  // turn it runs at its next tool round, and runs one the turn ended before as a turn of its own right after, which the
  // prompt waits for too (result): either way it is that prompt's. With no prompt of Coda's going, Coda sends it as the next.
  // A result names at most 64 of the messages it took in (the SDK's user_message_uuids): few enough go in at a time that each is
  // named; one more is Coda's to send as the next turn, as it is with no turn going.
  steer({ prompt }) {
    // An input Claude cannot be given is refused whatever the session is doing, not handed back to be sent as a prompt.
    const { content, said } = promptInput(prompt);
    if (this.probe) throw refused(failure('模型目录探测会话不接受输入', -32600));
    if (this.phase !== 'running' || !this.prompts.size || this.ending || this.compacting) return { outcome: 'promptRequired', reason: 'noRunningTurn' };
    if (this.steering.size >= STEERING_LIMIT) return { outcome: 'promptRequired', reason: 'tooManyPending' };
    const id = randomUUID();
    this.steering.add(id);
    this.input.push({ type: 'user', uuid: id, session_id: this.sessionId, parent_tool_use_id: null, priority: 'next', message: { role: 'user', content }, ...this.composed(content) });
    this.heard(said);
    return { outcome: 'injected' };
  }
  // The pictures added to an answer (questions.mjs), as a message into the turn that asked, counted with what is steered in
  // (steering), but no message of the user's in Coda. For both to be in the request that follows, Claude Code is to read the
  // pictures ahead of the answer: it reads its input in order, and queues a message, pictures processed, before it reads on.
  // The SDK writes what it takes from the input some microtasks after it is pushed, so an answer given at once goes first.
  // Hence the promise returned, which the answer waits on: it resolves once Claude Code says something of the message
  // (command_lifecycle), or after PICTURES_WAIT_MS, by when it is written all the same, and rejects where the turn is stopped
  // meanwhile. Nothing is sent, and nothing returned, where the turn is stopped already (`stops`, as it was when asked) or
  // ending; those the Messages API does not take are left to their paths in the note.
  attach(images, stops) {
    if (this.phase !== 'running' || this.ending || stops !== this.stops) return;
    const pictures = images.filter(block => typeof block.data === 'string' && block.data && IMAGE_TYPES.has(String(block.mimeType).toLowerCase()));
    if (!pictures.length) return;
    const id = randomUUID();
    this.steering.add(id);
    const queued = new Promise((resolve, reject) => {
      const done = stopped => {
        clearTimeout(timer); this.sending.delete(id);
        if (stopped) reject(new Error('这一轮已停止')); else resolve();
      };
      const timer = setTimeout(() => {
        process.stderr.write(`Claude Code ${PICTURES_WAIT_MS / 1000} 秒内没有确认收到提问的图片，先交答案\n`);
        done();
      }, PICTURES_WAIT_MS);
      this.sending.set(id, done);
    });
    this.input.push({ type: 'user', uuid: id, session_id: this.sessionId, parent_tool_use_id: null, priority: 'next',
      message: { role: 'user', content: promptInput([{ type: 'text', text: '用户回答提问时附上的图片：' }, ...pictures]).content } });
    return queued;
  }
  // The answers waiting on their pictures go no further: their turn is stopped, or the session over.
  dropSending() {
    for (const done of this.sending.values()) done(true);
  }
  // Coda stops what the session runs (session/cancel).
  cancel({ sessionId }) {
    if (sessionId !== this.sessionId) return;
    this.stops += 1;
    this.dropSending();
    if (this.pendingInputs) {
      // A turn already done is answered at once as it ended, its title given up.
      for (const wait of this.titleWaits) wait.abort();
      for (const input of this.pendingInputs.splice(0)) input.resolve({ stopReason: 'cancelled' });
      this.wake?.abort();
      if (this.phase === 'waking') this.query?.close();
      if (this.phase !== 'running' || !this.prompts.size && !this.turning && !this.compacting) return;
      for (const withdrawn of this.withdrawals.keys()) withdrawn.abort();
    }
    // While the session moves to another query there is none to interrupt: the turn waiting on the move is stopped there.
    if (this.rerouting) this.cancelling = true;
    // Messages sent into the turn and not taken yet (steer, attach) are stopped with it: else Claude Code would run them
    // after. With no prompt of Coda's to end (pictures into a turn of Claude's own), they are only dropped.
    if (this.steering.size) { if (this.prompts.size) this.dropRest({ stopReason: 'cancelled' }); else this.dropQueued(); }
    // Prompts waiting behind a compaction Coda asked for have not begun: they are dropped with it, else they would run after.
    // An isolated session's prompts wait here instead (advanceIsolated), and its compaction the CLI has not taken is dropped too.
    else if (this.compacting && (this.pendingInputs || this.prompts.size)) this.dropQueued();
    // A turn of Claude's own the native loop has already left (idle) has nothing to interrupt: what it still handles leaves it
    // now, as at that idle (idle).
    else if (this.executionState() === 'idle') this.idle();
    else void this.query?.interrupt().catch(() => {});
  }
  // What was said into the prompt and is not taken yet is not to run after it ends, stopped or failed: Claude Code drops it
  // (cancelQueued), and the prompt ends as `outcome` once nothing of it goes on — at the drop's receipt when no native turn
  // is going (one held, whose own turn ended), else as the turn going ends (result). A prompt dropped before any turn took it
  // ends stopped then.
  dropRest(outcome) {
    this.ending = outcome;
    void this.query?.interrupt({ cancelQueued: true }).then(receipt => {
      for (const id of receipt?.cancelled ?? []) {
        this.steering.delete(id);
        const prompt = this.prompts.get(id);
        if (prompt) { this.prompts.delete(id); this.ending = null; prompt.resolve({ stopReason: 'cancelled' }); }
      }
      this.dropped(receipt?.cancelled);
      if (this.held && !this.turning) this.settle(this.held, this.ending);
    }, () => {});
  }
  // The turn going stopped, and what was given behind it dropped (cancelQueued): the prompts among that answered as stopped.
  dropQueued() {
    void this.query?.interrupt({ cancelQueued: true }).then(receipt => {
      for (const id of receipt?.cancelled ?? []) {
        this.steering.delete(id);
        const prompt = this.prompts.get(id);
        if (prompt) { this.prompts.delete(id); prompt.resolve({ stopReason: 'cancelled' }); }
      }
      this.dropped(receipt?.cancelled);
    }, () => {});
  }
  // A compaction Coda asked for among the inputs Claude Code dropped before taking them: no turn of it will answer, so it is
  // answered now.
  dropped(ids = []) {
    if (!this.compacting || !ids.includes(this.compacting.id)) return;
    this.compacting.answer({ compacted: false, reason: '压缩被取消' }); this.compacting = null;
    // No message of the CLI's need follow to give it what waited behind (consume).
    if (this.pendingInputs) this.advanceIsolated();
  }
  // The prompt answered: as it ended, and with nothing of it left to take.
  settle(id, { stopReason, failure: error }) {
    const prompt = this.prompts.get(id);
    this.prompts.delete(id); this.held = null; this.ending = null; this.steering.clear();
    if (!prompt) { this.usage.release(); return; }
    // What ended before this turn ended was taken in by it.
    this.waits.settled();
    if (error) prompt.reject(withUsage(error, this.usage.take().usage)); else prompt.resolve({ stopReason, ...this.usage.take() });
  }
  // Coda asks the session compacted (its session plugin's process decides when, compaction.mjs): it compacts as /compact
  // would, in a turn that is neither Coda's nor Claude's own (result), and answers with the context before and after. One not
  // running, or in a turn, cannot now. An isolated one is given it as it is given an input (runIsolatedInput), in another CLI where
  // the last is gone or is to be replaced.
  compact({ sessionId }) {
    if (sessionId !== this.sessionId) throw failure('没有这个会话', -32602);
    if (this.packaged) return { compacted: false, reason: '封装会话禁用了斜杠命令，无法使用 /compact' };
    if (this.probe) return { compacted: false, reason: '模型目录探测会话没有可压缩的上下文' };
    if (!(this.phase === 'running' || this.pendingInputs && this.phase === 'sleeping') || this.rerouting) return { compacted: false, reason: 'Claude 会话未在运行' };
    if (this.prompts.size || this.turning || this.opening || this.compacting || this.waits.handling || this.waits.unclaimed || this.transition || this.pendingInputs?.length) return { compacted: false, reason: '会话正在进行一轮' };
    return new Promise(answer => {
      if (!this.pendingInputs) return this.startCompaction(answer);
      this.pendingInputs.push({ compaction: answer, resolve: () => answer({ compacted: false, reason: '压缩被取消' }),
        reject: error => answer({ compacted: false, reason: error.message }) });
      this.advanceIsolated();
    });
  }
  startCompaction(answer) {
    this.compacting = { id: randomUUID(), answer, before: this.cacheUse.context ?? undefined };
    this.input.push({ type: 'user', uuid: this.compacting.id, session_id: this.sessionId, parent_tool_use_id: null, message: { role: 'user', content: '/compact' } });
    this.live.changed(this.sessionId);
  }
  // Coda checks how the session stands (docs/agent-protocol.md「会话状态对账」): read, and nothing changed or told. A subagent's
  // session's own state the SDK does not say: not known.
  sessionState({ sessionId, handlingWaitIds = [] }) {
    if (typeof sessionId !== 'string' || !sessionId) throw failure('sessionId 须为非空字符串', -32602);
    if (!Array.isArray(handlingWaitIds) || handlingWaitIds.length > 200 || handlingWaitIds.some(id => typeof id !== 'string' || !id || id.length > 200))
      throw failure('handlingWaitIds 须为至多 200 项的 waitId 数组', -32602);
    if (new Set(handlingWaitIds).size !== handlingWaitIds.length) throw failure('handlingWaitIds 不能有重复项', -32602);
    const main = sessionId === this.sessionId;
    if (!main && !this.children.has(sessionId)) throw failure('没有这个会话', -32602);
    const execution = main ? this.executionState() : 'unknown';
    return { execution, waits: handlingWaitIds.map(waitId => this.waits.checked(waitId, main ? undefined : sessionId, execution)) };
  }
  // The main loop's state: asking Coda, or in a turn here, it is not idle whatever the SDK last said; else as the SDK says it,
  // and not known before it says, or with no query to say it.
  executionState() {
    if (this.phase === 'sleeping') return 'idle';
    if (this.phase !== 'running' || this.rerouting) return 'unknown';
    if (this.asking) return 'requires_action';
    if (this.prompts.size || this.compacting || this.turning) return this.execution === 'requires_action' ? 'requires_action' : 'running';
    return this.execution ?? 'unknown';
  }
  // Whether something asked of Coda in the main session waits for its answer: what a subagent asks is its session's.
  get asking() { return [...this.withdrawals.values()].includes(this.sessionId); }
  // What is said to the session goes into what its title is made of.
  heard(content) {
    this.titleContext = ((this.titleContext ?? '') + '\n' + content + '\n').slice(-1000);
    if (this.title) { this.title.append(this.titleContext); this.titleContext = ''; }
  }
  async stopWait({ waitId }) {
    const taskId = this.phase === 'running' ? this.waits.stop(waitId) : null;
    if (taskId === null) throw failure('没有可以停止的等待项', -32602);
    if (taskId) await this.query.stopTask(taskId);
    return {};
  }

  // In Nocturne, before each tool: Claude Code runs a command it takes for read-only without asking (`permission`), in a plan too. Its
  // own mode is looked at as well: a plan it has just begun may not be told yet (system).
  beforeTool({ tool_name: name, tool_input: input, permission_mode }) {
    const mode = [this.current.mode, permission_mode].find(mode => mode === 'plan' || mode === 'dontAsk');
    if (!mode || !CHANGING_TOOLS.has(name)) return {};
    if (mode === 'plan' && ['Edit', 'Write'].includes(name) && posix.normalize(input.file_path).startsWith(PLANS)) return {};
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: planned.message } };
  }
  permission(toolName, input, { signal, ...context }) {
    if (!['starting', 'running'].includes(this.phase)) return Promise.resolve(denied);
    const named = this.borrowed?.names?.some(name => toolName.startsWith(`mcp__${name}__`));
    if (this.borrowed && !(this.lent && NATIVE_TOOLS.includes(toolName))) {
      const allowed = named || this.borrowed.root && toolName.startsWith(CONTROLLER_PREFIX);
      return Promise.resolve(allowed ? { behavior: 'allow', updatedInput: input } : denied);
    }
    if (this.packaged && !this.prefixes.some(prefix => toolName.startsWith(prefix))) return Promise.resolve(sealed);
    if (this.packaged || this.lent) context = { ...context, suggestions: sessionSuggestions(context.suggestions) };
    // A subagent's request opens no turn of Claude's own while a compaction Coda asked for goes (receive).
    if (!this.compacting || !context.agentID) this.begin();
    // A subagent's request is in its session.
    const sessionId = this.waits.childSession(context.agentID) ?? this.sessionId;
    if (sessionId === this.sessionId) this.waits.claim();
    // What its safety check holds while every approval is skipped goes back to Claude; the user is asked once it does not get past.
    const returned = this.returned.get(sessionId) ?? 0;
    const skipping = this.nativeMode() === 'bypassPermissions', held = skipping && !this.packaged && toolName !== 'AskUserQuestion' ? safetyReturn(context) : null;
    if (held && returned < RETURNS_LIMIT) { this.returned.set(sessionId, returned + 1); return Promise.resolve(held); }
    // In Nocturne the project machine asks about what its files and commands need, by its own mode, which is not known here: what the
    // safety check still holds is asked here, since that machine may be skipping approvals.
    if (this.lent && !ASKING_TOOLS.has(toolName) && !held)
      return Promise.resolve(skipping ? { behavior: 'allow', updatedInput: input } : planned);
    if (this.lent && toolName === 'ExitPlanMode') return this.leavePlan(this.ask('session/request_permission', permissionRequest({ sessionId, toolName, input, context }), signal, denied));
    if (toolName !== 'AskUserQuestion') return this.ask('session/request_permission', permissionRequest({ sessionId, toolName, input, context }), signal, denied);
    // A message goes to the main thread: a subagent's question takes no pictures.
    const stops = this.stops, attach = context.agentID ? undefined : images => this.attach(images, stops);
    return this.ask('elicitation/create', questionForm({ sessionId, toolCallId: context.toolUseID, input, attach }), signal, { behavior: 'deny', message: '问答已失效' });
  }
  // Claude Code would leave a plan it was started in for its own `default`, which asks about every tool.
  async leavePlan(asked) {
    const answer = await asked;
    if (answer.behavior !== 'allow') return answer;
    if (this.current.mode === 'plan') {
      this.setMode(this.beforePlan ?? 'default');
      this.update(this.sessionId, { sessionUpdate: 'config_option_update', configOptions: this.options() });
    }
    return { ...answer, updatedPermissions: [{ type: 'setMode', mode: this.nativeMode(), destination: 'session' }] };
  }
  elicitation(request, { signal }) {
    if (!['starting', 'running'].includes(this.phase)) return Promise.resolve({ action: 'cancel' });
    // It does not say whose it is (a subagent's MCP tool may ask): while a compaction Coda asked for goes, it opens no turn of
    // Claude's own, nor takes one opened then for Claude's (receive).
    if (!this.compacting || !this.opening) { this.begin(); this.waits.claim(); }
    return this.ask('elicitation/create', elicitationForm({ sessionId: this.sessionId, request }), signal, { action: 'cancel' });
  }
  // Asked of Coda until it answers; withdrawn (`$/cancel_request`) once the SDK no longer waits for the answer.
  async ask(method, { params, answer }, signal, fallback) {
    if (signal?.aborted) return fallback;
    const withdrawn = new AbortController(), withdraw = () => withdrawn.abort();
    signal?.addEventListener('abort', withdraw, { once: true });
    this.withdrawals.set(withdrawn, params.sessionId);
    const gone = new Promise(resolve => withdrawn.signal.addEventListener('abort', () => resolve(null), { once: true }));
    try {
      const response = await Promise.race([this.client.request(method, params, { cancellationSignal: withdrawn.signal }), gone]);
      if (withdrawn.signal.aborted) return fallback;
      // An answer may be held back until it can be given (attach): a withdrawal ends that wait too.
      const result = await Promise.race([answer(response), gone]);
      return withdrawn.signal.aborted ? fallback : result;
    } catch { return fallback; } finally {
      signal?.removeEventListener('abort', withdraw);
      this.withdrawals.delete(withdrawn);
    }
  }

  async consume(query) {
    let error;
    try {
      for await (const message of query) {
        if (this.pendingInputs && query !== this.query) break;
        try {
          // A resumed CLI can tell what it loaded before it accepts the next input.
          if (this.phase !== 'waking' && !(this.pendingInputs && message.isReplay)) this.receive(message);
          // What a response says piece by piece counts only as it starts and ends.
          if (!message.event?.type?.startsWith('content_block')) this.live.changed(this.sessionId);
          if (this.pendingInputs) this.advanceIsolated();
        }
        catch (failed) { process.stderr.write(`Claude 消息处理失败：${failed.message}\n`); }
      }
    } catch (value) { if (this.phase !== 'closing') error = value; }
    // One the session moved off, or stopped as it was woken in, ends with nothing to say.
    if (query !== this.query || this.phase === 'waking' && this.wake.signal.aborted) return;
    // The session ends with its query, but for an isolated one whose CLI was at rest, or did no more than compact as Coda asked:
    // the next input wakes it in another.
    const { compacting } = this, compactingOnly = compacting && !this.prompts.size && !this.waits.pending && !this.waits.handling && !this.waits.unclaimed;
    if (!this.pendingInputs || !this.resting && !compactingOnly) return this.end(query, error);
    process.stderr.write(`Claude 进程在${compacting ? '压缩' : '空闲'}时退出，下一条输入会重新拉起：${error?.message ?? '没有给出错误'}\n`);
    this.unsaidUsage(compacting); this.tellUsage();
    this.phase = 'sleeping'; this.asleepFor = '进程退出';
    for (const wait of this.titleWaits) wait.abort();
    if (!compacting) return;
    this.compacting = null; this.turnCompaction = {}; this.turning = false; this.opening = null; this.aside = [];
    if (this.compaction?.active) this.update(this.sessionId, { sessionUpdate: 'compaction_update', compactionId: this.compaction.id, status: 'failed', error: null });
    this.compaction = null;
    compacting.answer({ compacted: false, reason: `压缩时 Claude 进程退出${error ? `：${error.message}` : ''}` });
    this.advanceIsolated();
  }
  // The session ends with its query: what waits on it is let go, and the entry told unless it was closing.
  end(query, error) {
    if (this.phase === 'ended') return;
    const intended = this.phase === 'closing';
    // What ended it, kept for the turns that go on asking and written to the log: a query that ends without an error says so.
    this.endReason = intended ? 'Coda 关闭了会话' : error?.message || 'Claude SDK 查询结束，没有给出错误';
    if (!intended) process.stderr.write(`Claude 会话结束：${this.endReason}\n`);
    const held = this.held, compacting = this.compacting;
    this.quotaProfile?.close(); this.quotaProfile = null;
    this.phase = 'ended'; this.input.close(); this.steering.clear(); this.held = null; this.ending = null;
    // An answer already had waits on its title no longer: it is given before the link is let go.
    this.lifetime?.abort();
    this.compacting?.answer({ compacted: false, reason: error?.message ?? 'Claude 会话已结束' }); this.compacting = null; this.aside = [];
    this.execution = null;
    for (const withdrawn of this.withdrawals.keys()) withdrawn.abort();
    this.dropSending();
    // Each prompt says whether the native session had its input, where that is known: the one a native turn of Coda's is running
    // (or whose turn ended with messages left to take) was taken, those queued behind it never ran. With no such turn going, an
    // input may or may not have been read before the session ended: not said. A compaction Coda asked for came before any prompt
    // that waits (compact), and the turn going is its: those prompts have not run.
    const running = !compacting && this.turning && !this.opening && !this.waits.handling && !this.waits.unclaimed;
    // What was used and not told yet is told on the prompt it was running alone; with none, on its own, unless Coda closed the session.
    this.unsaidUsage(compacting); this.usage.release();
    let first = true, used;
    if (this.prompts.has(held) || running && this.prompts.size) used = this.usage.take().usage; else if (!intended) this.tellUsage();
    for (const [id, { reject }] of this.prompts) {
      const input = id === held || running && first ? 'accepted' : running || held || compacting ? 'not_accepted' : undefined;
      first = false;
      reject(withUsage(new RequestError(-32603, `Claude 会话已结束：${this.endReason}`, { _meta: { coda: { failure: { kind: 'session_ended', ...(input && { input }) } } } }), input === 'accepted' ? used : undefined));
      if (input === 'accepted') used = undefined;
    }
    this.prompts.clear();
    try { query?.close(); } catch {}
    if (!this.pendingInputs) this.dropMcpConfig();
    if (!intended) this.onEnded(error);
  }
  // What the query's responses said after its last result, which none will say as it ends; a compaction's (`compacting`) is let go.
  unsaidUsage(compacting) {
    if (compacting && !this.waits.handling && !this.waits.unclaimed) this.usage.forget();
    else this.usage.defer(this.usage.known(this.turnAsked, [...this.turnModels]));
  }
  // What was used that no prompt or wait is there to tell: in a report first told ended, which Coda counts and begins no wait of
  // (docs/agent-protocol.md「_coda/wait」).
  tellUsage() {
    const usage = this.usage.takeLate();
    if (usage) this.notify('_coda/wait', { sessionId: this.sessionId, waitId: `usage-${randomUUID()}`, state: 'done', usage });
  }
  // `again`: a message kept aside until its turn was known (begin), heard already.
  receive(m, again = false) {
    if (!again) this.usage.heard(m);
    const parent = m.parent_tool_use_id ?? null;
    // While a compaction Coda asked for goes, a turn opened then (its init) is Claude's own once it converses, asks (permission,
    // elicitation) or ends with a result not the compaction's; the compaction's once its result names the compaction's input
    // (result). What its main thread says until then may be either's (a compaction's failure is said as Claude's): kept, and
    // said in its order once the turn is Claude's own (begin), else dropped.
    if (this.compacting && this.opening && !parent && ['assistant', 'stream_event'].includes(m.type)) { this.aside.push(m); return; }
    const compacting = this.compacting && (m.type === 'result' ? takenIn(m).includes(this.compacting.id) : !conversing(m));
    // Idle opens nothing: the loop has exited (idle).
    if (!compacting && !(m.type === 'system' && m.subtype === 'session_state_changed' && m.state === 'idle')) this.begin(m.type === 'user' && !parent && m.origin ? { origin: m.origin, text: text(m.message?.content) } : {});
    const name = messageName(m);
    if (!Object.hasOwn(MESSAGES, name)) this.unlisted(`sdk:${name}`, m, parent ?? this.sessionId, m.uuid, WHOLE.has(m.type));
    switch (m.type) {
      case 'system': return this.system(m);
      case 'stream_event': return this.stream(m.event, parent);
      case 'assistant': return this.assistant(m, parent);
      case 'user': return this.toolResults(m, parent);
      case 'result': return this.result(m);
      case 'command_lifecycle': return this.sending.get(m.command_uuid)?.();
      case 'rate_limit_event':
        this.turnLimits = this.window = m.rate_limit_info;
        this.quota(m.rate_limit_info);
    }
  }
  // A chosen service's model has its own limits. Report Claude's windows once the session is open.
  quota(info) {
    if (this.phase !== 'running' || this.serviceModel) return;
    const windows = quotaWindows(info);
    if (!windows.length) return;
    if (this.quotaProfile) this.quotaProfile.add(windows);
    else this.reportQuota(windows);
  }
  reportQuota(windows) {
    try {
      const accountId = this.account ?? (this.localQuotaId ??= localQuotaId(this.env.CODA_PLUGIN_STATE));
      if (accountId) this.notify('_coda/quota', { sessionId: this.sessionId, resourceType: 'limits', accountId, windows });
    } catch (error) {
      console.error(`Claude 额度无法上报：${error.message}`);
    }
  }
  system(m) {
    switch (m.subtype) {
      case 'init': {
        if (m.session_id !== this.sessionId) return;
        this.turning = true; this.returned.delete(this.sessionId);
        this.turnError = null; this.turnLimits = null;
        this.terminal = m.terminal_slash_commands ?? [];
        this.unrecognized.tools(m.tools ?? []);
        // Its effort is the one applied, the model's own included: what was chosen stays what it was. A query on the
        // service's model reports it by that service's name for it.
        if (!this.pendingInputs) this.current = { ...this.current, model: this.serviceModel ?? reportedModel(this.models, this.current.model, m.model), mode: m.permissionMode ?? this.current.mode };
        // The model this turn runs as chosen: a model chosen while it goes is the next turn's.
        this.turnAsked = this.current.model;
        this.turnModels = new Set([m.model]);
        // A borrowed session's query is started again each time it wakes: its title is worked out with the one going.
        if (this.title) this.title.query = this.query;
        else {
          const sessionId = this.sessionId;
          this.title = new SessionTitle({ sdk: this.sandbox ?? this.sdk, query: this.query, cwd: this.cwd, sessionId, alive: () => ['starting', 'running'].includes(this.phase),
            publish: title => this.update(sessionId, { sessionUpdate: 'session_info_update', title }) });
          this.title.append(this.titleContext ?? ''); this.titleContext = '';
          void this.title.refresh();
        }
        // Every native turn opens with an init. One no prompt of Coda's began, and no handling already holds, is Claude's own,
        // unless it is a compaction Coda asked for (receive, result). While one goes no prompt's turn begins: those given come
        // after it (compact).
        if ((this.compacting || !this.prompts.size) && !this.waits.handling) this.opening = m;
        else this.announce(m);
        return;
      }
      case 'commands_changed': this.commands = m.commands ?? []; return this.announceCommands();
      case 'status': case 'compact_boundary': {
        // In Nocturne Claude Code's own mode is not the one chosen (LENT_MODES): only a plan it begins by itself is told.
        if ((this.lent ? m.permissionMode === 'plan' : !this.pendingInputs && m.permissionMode) && m.permissionMode !== this.current.mode) {
          this.setMode(m.permissionMode);
          this.update(this.sessionId, { sessionUpdate: 'config_option_update', configOptions: this.options() });
        }
        if (m.status === 'compacting' && !this.compaction?.active) this.compaction = { id: m.uuid ?? randomUUID(), active: true };
        // Success is the boundary: the status can finish first, before the boundary carrying the same compaction arrives.
        if (m.status === 'compacting' || m.subtype === 'compact_boundary' || (this.compaction?.active && m.compact_result === 'failed')) {
          this.compaction ??= { id: m.uuid ?? randomUUID(), active: false };
          this.compaction.active = m.status === 'compacting';
          this.update(this.sessionId, { sessionUpdate: 'compaction_update', compactionId: this.compaction.id,
            status: this.compaction.active ? 'in_progress' : m.compact_result === 'failed' ? 'failed' : 'completed', error: m.compact_error ?? null });
          if (!this.compaction.active) this.compaction = null;
        }
        if (m.subtype === 'compact_boundary') {
          this.cacheUse.compacted(m.compact_metadata?.post_tokens);
          Object.assign(this.turnCompaction, { before: m.compact_metadata?.pre_tokens, after: m.compact_metadata?.post_tokens, done: true });
        }
        if (m.compact_result === 'failed') { this.turnCompaction.failed = true; if (m.compact_error) this.turnCompaction.error = m.compact_error; }
        return;
      }
      case 'local_command_output':
        // While a compaction Coda asked for goes, a command's output waits for its turn's result: the compaction's says why it
        // did not compact, and is not said; any other turn's is said then (result).
        if (this.compacting) { (this.turnCompaction.outputs ??= []).push(m); return; }
        return this.commandOutput(m);
      case 'session_state_changed':
        this.execution = m.state;
        if (m.state === 'idle') this.idle();
        return;
      case 'task_started': return this.waits.started(m, { start: true });
      case 'task_updated': {
        if (m.patch?.is_backgrounded === true) this.waits.backgrounded(m.task_id);
        if (m.patch?.description) this.waits.renamed(m.task_id, m.patch.description);
        return this.waits.ended(m.task_id, m.patch?.status, { runId: m.run_id });
      }
      case 'task_notification': return this.waits.ended(m.task_id, m.status, { outputFile: m.output_file, runId: m.run_id });
      case 'background_tasks_changed': if (Array.isArray(m.tasks)) this.waits.snapshot(m.tasks);
    }
  }
  commandOutput(m) {
    const said = m.content ?? m.stdout;
    if (typeof said === 'string') this.update(this.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: m.uuid, content: { type: 'text', text: said } });
  }
  // A message, or a content block of an assistant's, not registered (registry.mjs) is told to Coda, and the text it carries (as
  // the SDK's own carry it: `text`, or `content` as a string or text blocks, or its message's) is said as Claude's; with none
  // the user saw nothing of it. One `handled` as its type is (a result, whatever its subtype) loses nothing.
  unlisted(name, item, sessionId, messageId, handled = false) {
    const said = handled ? '' : typeof item.text === 'string' ? item.text : text(item.content) || text(item.message?.content);
    this.chunk(sessionId, 'text', messageId, said);
    this.unrecognized.report('output', name, !handled && !said);
  }
  // A turn Claude began on its own is told by what it handles, before anything said or asked in it; its opening message, when
  // that comes first, may say what that is.
  begin(opening) {
    if (!this.opening) return;
    const init = this.opening; this.opening = null;
    this.waits.takeUp(opening);
    this.announce(init);
    // What it said while it could have been a compaction's.
    const aside = this.aside;
    this.aside = [];
    for (const m of aside) this.receive(m, true);
  }
  // The native loop idle, which the SDK says once it has wholly exited: what ended since the last turn is not to wake Claude.
  // With no turn of Coda's, no compaction and nothing asked in the main session going (a subagent's asking is its own), no
  // native turn goes, one opened included, and nothing is handled any more (waits.idle).
  idle() {
    this.waits.settled();
    if (this.prompts.size || this.compacting || this.asking) return;
    this.opening = null; this.turning = false;
    this.waits.idle();
  }
  // What the main thread said aside (receive): each message's complete text, or what streamed of one whose complete form did not
  // come.
  asideText() {
    const said = new Map();
    let streaming;
    for (const { type, message, event, uuid } of this.aside) {
      if (type === 'assistant') said.set(message?.id ?? uuid, text(message?.content));
      else if (event?.type === 'message_start') streaming = event.message?.id;
      else if (event?.type === 'content_block_start' && event.content_block?.type === 'text') said.set(streaming, (said.get(streaming) ?? '') + (event.content_block.text ?? ''));
      else if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') said.set(streaming, (said.get(streaming) ?? '') + (event.delta.text ?? ''));
    }
    return [...said.values()].join('\n').trim().slice(0, 1000);
  }
  // What a turn's init says: the settings the session runs with, and its commands.
  announce(init) {
    this.update(this.sessionId, { sessionUpdate: 'config_option_update', configOptions: this.options() });
    this.announceCommands();
  }
  // Until the native init says which commands are the terminal's own, the list is not known.
  announceCommands() {
    if (this.packaged || this.borrowed?.noWorkspace || this.terminal === null) return;
    this.update(this.sessionId, { sessionUpdate: 'available_commands_update', availableCommands: this.commands.filter(c => !this.terminal.includes(c.name) && (!this.pendingInputs || c.name === 'compact'))
      .map(c => ({ name: c.name, description: c.description ?? '', ...(c.argumentHint ? { input: { hint: c.argumentHint } } : {}) })) });
  }
  chunk(sessionId, type, messageId, said) {
    if (!said) return;
    this.update(sessionId, { sessionUpdate: type === 'text' ? 'agent_message_chunk' : 'agent_thought_chunk', ...(messageId ? { messageId } : {}),
      content: { type: 'text', text: said } });
  }
  stream(event, parent) {
    const owner = parent ?? 'root', sessionId = parent ?? this.sessionId;
    if (event?.type === 'message_start') {
      this.streams.set(owner, event.message.id);
      this.streamed.set(event.message.id, new Map());
      // Kept for the messages streaming now; a message whose complete form came long ago is not.
      if (this.streamed.size > 64) this.streamed.delete(this.streamed.keys().next().value);
      if (parent) this.waits.model(parent, event.message.model); else this.cacheUse.requested();
      return;
    }
    const apiId = this.streams.get(owner), blocks = this.streamed.get(apiId);
    if (!blocks) return;
    if (event.type === 'content_block_start' && ['text', 'thinking'].includes(event.content_block?.type)) {
      const block = { type: event.content_block.type, sent: 0, confirmed: false }, said = event.content_block.text ?? event.content_block.thinking ?? '';
      blocks.set(event.index, block); block.sent += said.length; this.chunk(sessionId, block.type, apiId, said);
    } else if (event.type === 'content_block_delta' && ['text_delta', 'thinking_delta'].includes(event.delta?.type)) {
      const block = blocks.get(event.index), said = event.delta.text ?? event.delta.thinking ?? '';
      if (!block) return;
      block.sent += said.length; this.chunk(sessionId, block.type, apiId, said);
    } else if (event.type === 'message_delta' && !parent && this.serviceModel) {
      // A service may count only once it has answered: the response's start, which its complete form repeats, then says none or a guess.
      this.cacheUse.answered(event.usage);
    }
  }
  assistant(m, parent) {
    const sessionId = parent ?? this.sessionId, apiId = m.message?.id, blocks = this.streamed.get(apiId);
    if (parent) this.waits.model(parent, m.message?.model);
    // API failures are synthetic assistant messages, followed by a result (even subtype "success" can be is_error).
    // The result ends the turn and reports its failure; sending the synthetic message as prose would look like an answer.
    // A child's error belongs to that child, never to the parent's prompt.
    if (!parent) {
      this.turnError = m.error ? { error: m.error, message: text(m.message?.content) } : null;
      if (m.error) return;
      this.turnModels.add(m.message?.model);
      // One not streamed was a request too.
      if (!blocks) this.cacheUse.requested();
      this.cacheUse.used(m.message?.usage);
    }
    for (const block of m.message?.content ?? []) {
      if (block.type === 'tool_use') {
        const fields = toolCallFields(block.name, block.input);
        this.tools.start(block.id, block.name, fields.content ?? []);
        this.update(sessionId, { sessionUpdate: 'tool_call', toolCallId: block.id, ...fields, status: 'in_progress' });
      } else if (['text', 'thinking'].includes(block.type)) {
        const said = block.text ?? block.thinking ?? '';
        // One complete packet carries one block of the message: the first streamed one of its kind not yet confirmed.
        const streamed = [...(blocks?.values() ?? [])].find(b => b.type === block.type && !b.confirmed);
        if (streamed) streamed.confirmed = true;
        this.chunk(sessionId, block.type, apiId, said.slice(streamed?.sent ?? 0));
        if (!parent && block.type === 'text') this.title?.append(said);
      } else if (!Object.hasOwn(ASSISTANT_BLOCKS, block.type)) this.unlisted(`block:${block.type}`, block, sessionId, apiId);
    }
  }
  toolResults(m, parent) {
    for (const block of Array.isArray(m.message?.content) ? m.message.content : []) {
      // A user's message is input to the model, never Claude's words: a block not registered is told to Coda as not shown.
      if (block.type !== 'tool_result') {
        if (!Object.hasOwn(USER_BLOCKS, block.type)) this.unrecognized.report('output', `block:${block.type}`, true);
        continue;
      }
      if (!block.is_error) this.returned.delete(parent ?? this.sessionId);
      const content = this.tools.finish(block.tool_use_id, m.tool_use_result, block.is_error);
      if (!content) continue;
      const said = text(block.content);
      this.update(parent ?? this.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: block.tool_use_id, status: block.is_error ? 'failed' : 'completed',
        // ACP content updates replace the list: keep the latest diffs alongside the result text.
        rawOutput: m.tool_use_result ?? block.content, content: [...content, { type: 'content', content: { type: 'text', text: said } }] });
      // Claude Code says where a command it put in the background writes in the launch's result.
      const path = said.match(/Output is being written to: (\S+?\.output)\b/)?.[1];
      if (path) this.waits.outputFile(block.tool_use_id, path);
    }
  }
  result(m) {
    this.quotaProfile?.flush();
    // What this turn used; the base moves with every result, and the responses heard are taken: a compaction's is told nowhere (below).
    const spent = this.usage.measure(m, this.turnAsked ?? this.current.model, [...this.turnModels]);
    if (this.turnModels.size) this.lastModels = this.turnModels;
    this.turnModels = new Set();
    // modelUsage holds the models of the whole history, a resumed query's earlier ones too, each window worked out anew by this
    // query (Claude's own at 1M on a service's): on a service's model the window is that of the model asked.
    const windows = this.serviceModel ? [m.modelUsage?.[this.served(this.serviceModel).model]] : Object.values(m.modelUsage ?? {});
    const ids = takenIn(m);
    // The compaction Coda asked for (compact) is the turn that names its input. Any other is the session's own, whose cache runs
    // from its last request. Coda is told what is known of that cache (compaction.mjs).
    const compaction = this.compacting && ids.includes(this.compacting.id) ? this.compacting : null;
    // What the turn said of compacting is this turn's: the compaction's answer, or else said now, its output held back.
    const turn = this.turnCompaction;
    this.turnCompaction = {};
    if (!compaction) { this.cacheUse.ended(); for (const output of turn.outputs ?? []) this.commandOutput(output); }
    const told = this.cacheUse.told();
    // The result's usage sums every request in the turn. The window holds only the last main-thread request, or what
    // compaction left. With no measurement, report no usable window; lifecycle metadata is still told.
    this.update(this.sessionId, { sessionUpdate: 'usage_update', used: this.cacheUse.context ?? 0,
      size: this.cacheUse.context === null ? 0 : Math.max(0, ...windows.map(w => w?.contextWindow ?? 0)), cost: { amount: m.total_cost_usd ?? 0, currency: 'USD' },
      ...(Object.keys(told).length ? { _meta: { coda: told } } : {}) });
    this.turning = false;
    // The compaction's: Coda is answered, and nothing is taken up.
    if (compaction) {
      const { answer } = compaction, { done, failed: compactFailed, error, outputs = [] } = turn, before = turn.before ?? compaction.before, after = turn.after;
      const said = outputs.map(output => output.content ?? output.stdout).filter(text => typeof text === 'string').join('\n').trim();
      // Why it did not compact: its stop, the error it says, the result's, the command's output, what its main thread said (an
      // API error, as a limit's), and only then that it failed or did nothing.
      const aside = this.asideText(), errored = m.is_error || m.subtype !== 'success';
      // Its init, which opened no turn of Claude's own, and what it said, which is not.
      this.compacting = null; this.turnError = null; this.turnLimits = null; this.opening = null; this.aside = [];
      const failed = interrupted(m) ? '压缩被停止' : error ?? (errored && (m.errors?.length || m.result) ? errorText(m)
        : done && !errored && !compactFailed ? null : said.slice(0, 1000) || aside || (compactFailed ? '压缩失败' : errored ? errorText(m) : '没有压缩'));
      answer(failed ? { compacted: false, reason: failed } : { compacted: true, ...(Number.isFinite(before) ? { before } : {}), ...(Number.isFinite(after) ? { after } : {}) });
      return;
    }
    // A message sent into the prompt's turn (steer) is the prompt's, and so is the turn Claude Code runs it in when the prompt's
    // own ended before taking it: the prompt is answered once none is left to take. Stopped or failed with some not taken
    // yet, it ends once those are dropped (dropRest); one ending already ends as it was to. One held whose messages were all
    // dropped while another turn went ends as that turn ends.
    const steered = ids.filter(id => this.steering.delete(id)).length > 0;
    const id = ids.find(id => this.prompts.has(id)) ?? (steered || !this.steering.size ? this.held : undefined);
    const cancelled = interrupted(m), failed = !cancelled && (m.is_error || m.subtype !== 'success');
    const error = failed ? claudeFailure(m.errors?.length || m.result ? errorText(m) : this.turnError?.message || errorText(m),
      { error: this.turnError?.error, limits: this.turnLimits, window: this.window }) : null;
    this.turnError = null; this.turnLimits = null;
    // A turn of Claude's own has no RPC reply to fail. End its own activity as failed with the reason, rather than
    // saying the error as an answer and marking the work complete. The task that woke it retains its own outcome.
    // It ends before a prompt it took in is answered: Coda opens a turn of Claude's own for what still handles then.
    const own = this.waits.handling || this.waits.unclaimed;
    if (!id) this.usage.defer(spent);
    if (own) this.waits.finished({ usage: () => this.usage.takeLate(), ...(error ? { error: error.message, title: error.data?._meta?.coda?.failure?.kind === 'quota_exhausted' ? '额度不足' : undefined } : {}) });
    if (id) {
      this.usage.hold(spent);
      const outcome = this.ending ?? (failed ? { failure: error } : { stopReason: cancelled ? 'cancelled' : 'end_turn' });
      if (this.ending || !this.steering.size) this.settle(id, outcome);
      else { this.held = id; if (cancelled || failed) this.dropRest(outcome); }
    } else if (!own && failed && this.prompts.size && !(m.queued_turn_count > 0)) {
      // A failure of the session itself names no input: none of those given can be said to have run. Those still queued
      // (queued_turn_count) run after it, each to a result of its own. For the service failing that is `not_accepted`: Coda
      // sends the input again rather than asking to carry on.
      const failure = error.data?._meta?.coda?.failure;
      const unsent = failure?.kind === 'service_unavailable' ? new RequestError(error.code, error.message,
        { _meta: { coda: { failure: { ...failure, input: 'not_accepted' } } } }) : error;
      // What was used before it is told once, on the first.
      for (const prompt of this.prompts.values()) prompt.reject(withUsage(unsent, this.usage.take().usage));
      this.prompts.clear();
    }
    this.tellUsage();
    if (!failed && !cancelled) this.sandbox?.recorded(this.sessionId);
    const titled = this.title?.refresh(!failed && !cancelled);
    // A borrowed session holds the prompt just answered (runIsolatedInput) and the next input (advanceIsolated) until the title
    // settles, bounded.
    if (this.pendingInputs) this.titleWait = this.settleIsolatedTitle(titled);
  }
  async settleIsolatedTitle(titled) {
    this.titling = (this.titling ?? 0) + 1;
    const stopped = new AbortController();
    this.titleWaits.add(stopped);
    try {
      const signal = AbortSignal.any([this.borrowed.isolated.signal, this.lifetime.signal, stopped.signal]);
      // One not settled in time is given up, so that the next turn's title is tried afresh with the query it runs in.
      if (!await settleTitle(() => titled, { signal, timeout: this.titleWaitMs })) this.title?.abandon();
    } finally {
      this.titleWaits.delete(stopped);
      if (!--this.titling) this.advanceIsolated();
    }
  }
  async close() {
    if (this.pendingInputs) {
      this.closing ??= this.closeIsolated();
      return this.closing;
    }
    if (this.phase === 'ended' || this.phase === 'closing') return this.pump;
    this.phase = 'closing'; this.input.close();
    for (const withdrawn of this.withdrawals.keys()) withdrawn.abort();
    try { this.query?.close(); } catch {}
    if (this.pump) await this.pump; else this.phase = 'ended';
    this.dropMcpConfig();
    await this.layout?.cleanup?.();
  }
  async closeIsolated() {
    this.phase = 'closing';
    this.wake?.abort();
    for (const input of this.pendingInputs.splice(0)) input.reject(refused(notRunning()));
    for (const withdrawn of this.withdrawals.keys()) withdrawn.abort();
    await Promise.all([this.transition, this.retireIsolatedQuery(), this.sandbox?.saving.catch(() => {})]);
    this.end(null);
    this.dropMcpConfig();
    await this.layout?.cleanup?.();
  }
}
