// The packaged policy (CODA_AGENT_POLICY=packaged, the manifest's `packaged`): what the entry hands `opencode acp`
// changes to one controlled configuration, for every entry of the session — new, load, resume and fork alike. Only the
// model services Coda chose (their providers and keys), the four Coda modes with a fixed default agent, and the one
// native runtime plugin survive; the configuration sources of the machine (an explicit OPENCODE_CONFIG file, inline
// content, the global config directory, project files, .claude) are not merged in, so nothing of theirs adds MCP
// servers, plugins, tools, commands or agents. On the wire only Coda's own stdio MCP servers reach the CLI, the mode is
// fixed (set_mode and the mode config option are refused), and what OpenCode asks of Coda is held to the same line: fs
// and terminal capabilities are stripped both ways, a permission request or an elicitation is answered in place, never
// a card. The native runtime plugin (runtime/server.mjs, told the allowed servers over the event socket) denies
// everything before execution but those servers' tools — by the registry's own attribution, never by a name's shape.
// One source the configuration cannot reach stays: the machine's connected integrations (well-known or catalog),
// whose config documents load from the persistent data directory into every process that shares it, and no switch
// inside the CLI turns them off — so the plugin reports them in its readiness word, and on such a machine the entry
// refuses to start the packaged session rather than run beside their servers, plugins and permissions. The manifest no
// longer declares `packaged`; the line stays for a data directory without connected integrations, verified the same
// way. Any other value of the variable, or none, keeps the session exactly as it was.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inlineConfig, literalJSON, providerEnvironment } from './providers.mjs';
import { modeEnvironment } from './mode-config.mjs';
import { MANUAL } from './modes.mjs';

export const FIXED_MODE = '封装会话的模式已固定，不能切换';
// What a packaged session says when the machine's data directory carries connected integrations: their configs cannot be
// turned off inside the CLI, so the packaged line cannot be held — refuse rather than run beside them.
export const PACKAGED_INTEGRATIONS = '封装会话拒绝启动：OpenCode 数据目录里有已连接的集成，其配置无法在 CLI 内关闭';
// What it says when the runtime plugin never confirmed the line (missing plugin, failed setup, none of the three hooks).
export const PACKAGED_NOT_READY = '封装会话启动失败：运行时插件未就绪（模型清单、权限或执行前钩子未注册成功）';
// What it says when a session entry's agent cannot be pinned to the fixed one.
export const PACKAGED_AGENT = '封装会话无法把此会话固定到封装 Agent';
// How long the entry waits for the plugin's readiness word before failing a packaged startup.
export const PACKAGED_LINE_TIMEOUT = 30_000;
// The hooks the runtime plugin must have registered before the entry accepts a session or a prompt.
export const PACKAGED_LINE_HOOKS = ['session.context', 'permission.evaluate', 'tool.execute.before'];

export const packagedPolicy = (env = process.env) => env.CODA_AGENT_POLICY === 'packaged';

// A fresh empty global config directory (mode 0700): the CLI's own global source, pointed somewhere the user's files
// never were. The entry removes it when the process ends.
export const packagedConfigDir = () => mkdtemp(join(tmpdir(), 'coda-oc-packaged-'));

// The environment the CLI child starts from: the user's env minus the configuration entry points theirs (an explicit
// file is dropped, inline content is replaced by the controlled one), with project files and .claude skills off.
export function packagedBase(env, configDir) {
  const clean = { ...env };
  delete clean.OPENCODE_CONFIG;
  delete clean.OPENCODE_CONFIG_CONTENT;
  return { ...clean, OPENCODE_CONFIG_DIR: configDir, OPENCODE_CONFIG_PROJECT_DISABLE: 'true', OPENCODE_DISABLE_CLAUDE_CODE: 'true' };
}

// The controlled inline config itself, from an empty content: the chosen services' providers (providers.mjs), the four
// Coda modes (mode-config.mjs, on a content with no agents of the user's), the fixed default agent, and — so even the
// first request and the session's own titling stay on Coda's services — the default model set to the first model the
// services listed. The runtime plugin joins it in shellEnvironment, as for a normal session.
export async function packagedEnvironment(env, fetcher = fetch, services) {
  const served = modeEnvironment(await providerEnvironment(env, fetcher, services));
  const first = Object.entries(JSON.parse(served.OPENCODE_CONFIG_CONTENT).provider ?? {})
    .flatMap(([providerID, each]) => Object.keys(each.models ?? {}).map(id => ({ providerID, id })))[0];
  const fixed = inlineConfig(served).set('default_agent', literalJSON(MANUAL));
  return first ? inlineConfig(fixed).set('model', literalJSON(first)) : fixed;
}

// The session entries a packaged session takes — each one is held to the same line, and each one's response is only
// answered once the CLI actually holds the fixed agent (packagedSessionEntry below).
export const SESSION_OPENINGS = ['session/new', 'session/load', 'session/resume', 'session/fork'];
const OPENINGS = SESSION_OPENINGS;
const isResult = message => 'id' in message && !('method' in message);
const refusal = (message, message_text) => ({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: message_text } });

// The MCP servers a packaged session takes from the entry: Coda's stdio ones alone. HTTP and SSE servers are dropped
// before the CLI ever sees them; anything else in the list is not an MCP server to run.
export const stdioServers = servers => (Array.isArray(servers) ? servers : []).filter(server =>
  server && typeof server === 'object' && !Array.isArray(server) && !('type' in server));

// What Coda asks a packaged entry: held to the fixed line before it reaches the CLI.
// `state` (the entry's): `{ modeOptions: Set }` — the config option ids that switch the agent/mode, as the CLI listed them.
export function packagedFromCoda(message, state) {
  if ('id' in message && message.method === 'session/set_mode') return { coda: refusal(message, FIXED_MODE) };
  if ('id' in message && message.method === 'session/set_config_option' && state.modeOptions.has(message.params?.configId))
    return { coda: refusal(message, FIXED_MODE) };
  if (message.method === 'initialize') return { agent: stripClientCapabilities(message) };
  if (OPENINGS.includes(message.method)) {
    const kept = stdioServers(message.params?.mcpServers);
    return {
      agent: kept === message.params?.mcpServers ? message : { ...message, params: { ...message.params, mcpServers: kept } },
      servers: kept,
    };
  }
  return { agent: message };
}

// What the CLI tells a packaged entry: capabilities tightened both ways, the mode options it lists remembered, and its
// reverse requests answered in place — a permission request is cancelled, an elicitation declined, so nothing of them
// becomes a card Coda could approve.
export function packagedFromAgent(message, state) {
  if (isResult(message)) {
    if (message.result && typeof message.result === 'object') {
      if (message.result.agentCapabilities && typeof message.result.agentCapabilities === 'object')
        message = { ...message, result: { ...message.result, agentCapabilities: withoutFsTerminal(message.result.agentCapabilities) } };
      if (Array.isArray(message.result.configOptions))
        for (const option of message.result.configOptions)
          if (option?.category === 'mode' && typeof option.id === 'string') state.modeOptions.add(option.id);
    }
    return { agent: message };
  }
  if (message.method === 'session/request_permission')
    return { reply: { jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } } };
  if (message.method === 'elicitation/create')
    return { reply: { jsonrpc: '2.0', id: message.id, result: { action: 'cancel' } } };
  if (message.method === 'session/update' && Array.isArray(message.params?.update?.configOptions))
    for (const option of message.params.update.configOptions)
      if (option?.category === 'mode' && typeof option.id === 'string') state.modeOptions.add(option.id);
  return { agent: message };
}

// The readiness word the runtime plugin sends (runtime/server.mjs): the line is held only when the three hooks are
// registered and the machine's connected integrations — which no switch turns off — are none. Anything else refuses the
// packaged session: their integrations named, or the word itself broken.
export function packagedVerdict(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report))
    return { refusal: PACKAGED_NOT_READY };
  if (Array.isArray(report.connections) && report.connections.length)
    return { refusal: PACKAGED_INTEGRATIONS };
  const hooks = Array.isArray(report.hooks) ? report.hooks : [];
  if (!PACKAGED_LINE_HOOKS.every(hook => hooks.includes(hook)) || !Array.isArray(report.connections))
    return { refusal: PACKAGED_NOT_READY };
  return {};
}

// The session a session entry speaks of: the one it creates (new, fork) or the one its request named (load, resume).
export function packagedSessionEntry(method, params, result) {
  if (!OPENINGS.includes(method) || !result || typeof result !== 'object') return null;
  const sessionId = typeof result.sessionId === 'string' ? result.sessionId
    : typeof params?.sessionId === 'string' ? params.sessionId : null;
  const mode = (Array.isArray(result.configOptions) ? result.configOptions : [])
    .find(option => option?.category === 'mode');
  if (!sessionId || !mode || typeof mode.currentValue !== 'string') return null;
  return { sessionId, currentValue: mode.currentValue };
}

// A session entry's response, told the agent is now the fixed one: the mode option's current value the CLI will show
// the next time it lists it. What Coda sees is what the CLI holds.
export function packagedFixedResponse(message) {
  const mode = (Array.isArray(message.result?.configOptions) ? message.result.configOptions : [])
    .find(option => option?.category === 'mode');
  if (!mode || mode.currentValue === MANUAL) return message;
  const configOptions = (Array.isArray(message.result.configOptions) ? message.result.configOptions : [])
    .map(option => option === mode ? { ...option, currentValue: MANUAL } : option);
  return { ...message, result: { ...message.result, configOptions } };
}

// The entry's cleanup of the packaged config directory, when the process ends.
export const removeConfigDir = directory => rm(directory, { recursive: true, force: true }).catch(() => {});

// `capabilities` (a record): without the fs and terminal facilities a client could otherwise offer the model.
function withoutFsTerminal(capabilities) {
  if (!('fs' in capabilities) && !('terminal' in capabilities)) return capabilities;
  const kept = { ...capabilities };
  delete kept.fs;
  delete kept.terminal;
  return kept;
}

// The initialize Coda's request carries: without fs, terminal and terminal auth — the CLI is not offered them, so it
// cannot ask Coda to run files or a login terminal.
function stripClientCapabilities(message) {
  const capabilities = message.params?.clientCapabilities;
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)
    || !('fs' in capabilities || 'terminal' in capabilities || 'auth' in capabilities)) return message;
  const kept = { ...capabilities };
  delete kept.fs;
  delete kept.terminal;
  delete kept.auth;
  return { ...message, params: { ...message.params, clientCapabilities: kept } };
}
