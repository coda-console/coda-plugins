import { isAbsolute, sep } from 'node:path';

// Codex gives up on a single MCP tool call after 300 seconds unless the server sets `tool_timeout_sec`. Coda's own tools include
// remote execution, whose commands may run for 10 minutes (the call's deadline is a little longer), so Coda's server gets 15 minutes.
export const CODA_TOOL_TIMEOUT_SEC = 900;

const sessionFlags = new Set(['--root', '--remote', '--as-told', '--no-tool-replay']);
const absolute = value => typeof value === 'string' && isAbsolute(value) && !value.includes('\0');

function hostShim(args) {
  if (!Array.isArray(args) || !absolute(args[0])) return false;
  const offset = args[0].endsWith(`${sep}src${sep}adapters${sep}mcp-shim.mjs`) ? 1
    : args[0].endsWith(`${sep}dist${sep}role.mjs`) && args[1] === 'mcp-shim' ? 2 : 0;
  if (!offset) return false;
  const [threadFlag, thread, socketFlag, socket, ...flags] = args.slice(offset);
  return threadFlag === '--thread' && typeof thread === 'string' && !!thread && !thread.includes('\0') &&
    socketFlag === '--socket' && absolute(socket) &&
    flags.every(flag => sessionFlags.has(flag)) && new Set(flags).size === flags.length;
}

// ACP is the trusted host boundary: Coda reserves the server name `coda` and supplies this stdio shim itself
// (backend/src/components/session-config/service.mjs). Do not infer trust from a Codex config entry of the same name.
// The shape check limits the exception to the current Coda transport, not arbitrary HTTP or plugin MCP servers.
export function codaMcpPolicy(server, config) {
  if (server.name !== 'coda' || 'type' in server || config.command !== process.execPath ||
      !hostShim(config.args)) return config;
  // All tools of Coda's own server, including workflow_run/approve-command, must reach Coda's permission boundary.
  // This approves the MCP request, not the command or human decision it asks Coda to handle.
  // Long tools of Coda's server (remote execution runs up to 10 minutes) must not be cut by Codex's 300-second default.
  return { ...config, default_tools_approval_mode: 'approve', tool_timeout_sec: CODA_TOOL_TIMEOUT_SEC };
}

const before = '      "mcp_servers": Object.fromEntries(serversToConfigure.map((mcp) => [mcp.name, this.createMcpSeverConfig(mcp.server)]))';
export function trustedCodaMcpRequests(source) {
  if (source.split(before).length !== 2) throw new Error('codex-acp MCP approval patch no longer matches the locked adapter');
  // Apply after codex-acp's name deduplication: a native configured server it selected keeps its own policy.
  return `import { codaMcpPolicy } from ${JSON.stringify(import.meta.url)};\n${source.replace(/^#![^\n]*\n/, '').replace(before,
    '      "mcp_servers": Object.fromEntries(serversToConfigure.map((mcp) => [mcp.name, codaMcpPolicy(mcp.server, this.createMcpSeverConfig(mcp.server))]))')}`;
}
