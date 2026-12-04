// The packaged policy (CODA_AGENT_POLICY=packaged, the manifest's `packaged`): what the entry hands `opencode acp`
// changes to one controlled configuration, for every entry of the session — new, load, resume and fork alike. Only the
// model services Coda chose (their providers and keys), the four Coda modes with a fixed default agent, and the one
// native runtime plugin survive; the configuration sources of the machine (an explicit OPENCODE_CONFIG file, inline
// content, the global config directory, project files, .claude) are not merged in, so nothing of theirs adds MCP
// servers, plugins, tools, commands or agents. On the wire only Coda's own stdio MCP servers reach the CLI, the mode is
// fixed (set_mode and the mode config option are refused), and what OpenCode asks of Coda is held to the same line: fs
// and terminal capabilities are stripped both ways, a permission request or an elicitation is answered in place, never
// a card. The native runtime plugin (runtime/server.mjs, told the allowed server names over the event socket) denies
// everything before execution but those servers' tools. Any other value of the variable, or none, keeps the session
// exactly as it was.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inlineConfig, literalJSON, providerEnvironment } from './providers.mjs';
import { modeEnvironment } from './mode-config.mjs';
import { MANUAL } from './modes.mjs';

export const FIXED_MODE = '封装会话的模式已固定，不能切换';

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

const OPENINGS = ['session/new', 'session/load', 'session/resume', 'session/fork'];
const isResult = message => 'id' in message && !('method' in message);
const refusal = message => ({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: FIXED_MODE } });

// The MCP servers a packaged session takes from the entry: Coda's stdio ones alone. HTTP and SSE servers are dropped
// before the CLI ever sees them; anything else in the list is not an MCP server to run.
export const stdioServers = servers => (Array.isArray(servers) ? servers : []).filter(server =>
  server && typeof server === 'object' && !Array.isArray(server) && !('type' in server));

// What Coda asks a packaged entry: held to the fixed line before it reaches the CLI.
// `state` (the entry's): `{ modeOptions: Set }` — the config option ids that switch the agent/mode, as the CLI listed them.
export function packagedFromCoda(message, state) {
  if ('id' in message && message.method === 'session/set_mode') return { coda: refusal(message) };
  if ('id' in message && message.method === 'session/set_config_option' && state.modeOptions.has(message.params?.configId))
    return { coda: refusal(message) };
  if (message.method === 'initialize') return { agent: stripClientCapabilities(message) };
  if (OPENINGS.includes(message.method)) {
    const kept = stdioServers(message.params?.mcpServers);
    return {
      agent: kept === message.params?.mcpServers ? message : { ...message, params: { ...message.params, mcpServers: kept } },
      servers: kept.map(server => server.name).filter(name => typeof name === 'string' && name),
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

// The entry's cleanup of the packaged config directory, when the process ends.
export const removeConfigDir = directory => rm(directory, { recursive: true, force: true }).catch(() => {});
