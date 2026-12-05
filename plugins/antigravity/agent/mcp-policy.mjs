import { randomBytes } from 'node:crypto';
import { basename, isAbsolute, sep } from 'node:path';
import { parseArgs } from 'node:util';

// The ACP host reserves coda. Check its stdio launch and bind it to the host process's thread and token.
export function identifyCodaMcp(params) {
  const servers = params?.mcpServers;
  if (!Array.isArray(servers)) return;
  const candidates = servers.filter(server => server?.name === 'coda');
  if (candidates.length !== 1) return;
  const [server] = candidates;
  if ('type' in server || server.command !== process.execPath || !Array.isArray(server.args) ||
      !Array.isArray(server.env) || server.env.length !== 1 || server.env[0]?.name !== 'CODA_TOKEN' ||
      !process.env.CODA_TOKEN || server.env[0].value !== process.env.CODA_TOKEN) return;
  const [shim, threadFlag, thread, socketFlag, socket, ...flags] = server.args;
  if (typeof shim !== 'string' || !isAbsolute(shim) || !shim.endsWith(`${sep}src${sep}adapters${sep}mcp-shim.mjs`) ||
      threadFlag !== '--thread' || !thread || thread !== process.env.CODA_THREAD_ID ||
      socketFlag !== '--socket' || typeof socket !== 'string' || !isAbsolute(socket) || basename(socket) !== 'mcp.sock') return;
  try {
    parseArgs({ args: flags, options: { root: { type: 'boolean' }, remote: { type: 'boolean' }, packaged: { type: 'boolean' },
      agent: { type: 'string', multiple: true }, tool: { type: 'string', multiple: true } } });
  } catch { return; }
  // agy 1.5.21 exposes only the flattened name in toolCall.name. An underscore-free, per-open name
  // keeps the prefix distinct from native MCP config names and from other sessions' tool names.
  const name = `coda${randomBytes(8).toString('hex')}`;
  server.name = name;
  return `mcp_${name}_`;
}

export function reportsMode(value) {
  const options = value?.configOptions;
  const mode = Array.isArray(options) ? options.find(option => option?.id === 'mode')?.currentValue : undefined;
  return mode ?? value?.modes?.currentModeId;
}
