import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, isAbsolute, sep } from 'node:path';
import { parseArgs } from 'node:util';

const source = `${sep}src${sep}adapters${sep}mcp-shim.mjs`;
const distribution = `${sep}dist${sep}role.mjs`;
const flagOptions = { root: { type: 'boolean' }, remote: { type: 'boolean' }, packaged: { type: 'boolean' },
  agent: { type: 'string', multiple: true }, tool: { type: 'string', multiple: true } };
const absolute = value => typeof value === 'string' && isAbsolute(value) && !value.includes('\0');

function hostNode(command) {
  if (!absolute(command)) return false;
  const canonical = path => { try { return realpathSync(path); } catch { return path; } };
  return [process.execPath, process.env.CODA_NODE, process.env.CODA_NODE_INTERPRETER].filter(absolute)
    .some(path => canonical(path) === canonical(command));
}

// The ACP host reserves coda. Bind its launch descriptor to this entry's host thread and token.
export function codaMcpDescriptor(params, { packaged = false } = {}) {
  const servers = params?.mcpServers;
  if (!Array.isArray(servers) || packaged && servers.length !== 1) return;
  const candidates = servers.filter(server => server?.name === 'coda');
  if (candidates.length !== 1) return;
  const [server] = candidates;
  if ((packaged ? 'type' in server && server.type !== 'stdio' || !hostNode(server.command)
    : 'type' in server || server.command !== process.execPath) || !Array.isArray(server.args) ||
      !Array.isArray(server.env) || server.env.length !== 1 || server.env[0]?.name !== 'CODA_TOKEN' ||
      !process.env.CODA_TOKEN || server.env[0].value !== process.env.CODA_TOKEN) return;
  if (packaged && [server.command, ...server.args].some(arg => typeof arg !== 'string' || arg.includes(process.env.CODA_TOKEN))) return;
  const [shim] = server.args;
  if (!absolute(shim)) return;
  const offset = shim.endsWith(source) ? 1 : packaged && shim.endsWith(distribution) && server.args[1] === 'mcp-shim' ? 2 : 0;
  if (!offset) return;
  const [threadFlag, thread, socketFlag, socket, ...flags] = server.args.slice(offset);
  if (threadFlag !== '--thread' || !thread || thread !== process.env.CODA_THREAD_ID ||
      socketFlag !== '--socket' || !absolute(socket) || basename(socket) !== 'mcp.sock') return;
  let options;
  try {
    options = parseArgs({ args: flags, options: flagOptions, tokens: packaged });
  } catch { return; }
  if (packaged) {
    const { values, tokens } = options;
    const names = values.tool ?? [];
    if (!values.packaged || values.agent || names.some(name => !/^[\w.:-]{1,128}$/.test(name)) ||
        ['root', 'remote', 'packaged'].some(name => tokens.filter(token => token.name === name).length > 1)) return;
  }
  return { server, grants: packaged ? options.values.tool ?? [] : [] };
}

export function identifyCodaMcp(params) {
  const descriptor = codaMcpDescriptor(params);
  if (!descriptor) return;
  const { server } = descriptor;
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
