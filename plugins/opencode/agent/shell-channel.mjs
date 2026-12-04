import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLines } from './lines.mjs';
import { configObject, fileValue, inlineConfig, literalJSON, templateValue } from './providers.mjs';

export function shellEnvironment(env, socket, cwd = process.cwd(), packaged = false) {
  const inline = inlineConfig(env), { value, variable, file } = templateValue(inline, env, 'plugins', '[]');
  // The file's array is kept literal, so the child cannot expand it again.
  const plugins = file && fileValue(file[1], env, cwd);
  const array = file ? (Array.isArray(plugins) ? literalJSON(plugins) : undefined)
    : configObject(`{"plugins":${value}}`, inline.envExpanded || !!variable).get('plugins');
  if (!array?.startsWith('[')) throw new SyntaxError('OPENCODE_CONFIG_CONTENT 的 plugins 必须是数组');
  const plugin = { package: fileURLToPath(new URL('../runtime', import.meta.url)), options: { socket, ...(packaged ? { packaged: true } : {}) } };
  const appended = `${array.slice(0, -1)}${array.length > 2 ? ',' : ''}${literalJSON(plugin)}]`;
  if (!variable || file) return inline.set('plugins', appended);
  // Preserve OpenCode's single env interpolation pass, including literal escaped braces in existing config.
  const name = `CODA_OPENCODE_SHELL_PLUGINS_${process.pid}`;
  return inline.set('plugins', `{env:${name}}`, { [name]: appended });
}

// A per-process Unix socket inside a mode-0700 temporary directory, not a listening HTTP service or a global config.
// Only the native plugin loaded into this CLI receives its path. The wire has no command execution facility.
// `line` receives the packaged runtime plugin's one readiness report (its registered hooks, the machine's connected
// integrations); `agentFix` routes the plugin's answers to the entry's fix-a-session's-agent requests.
export async function shellChannel({ event, register, disconnected, line = () => {}, agentFix = () => {} }) {
  const directory = await mkdtemp(join(tmpdir(), 'coda-oc-'));
  const socket = join(directory, 'events.sock'), connections = new Set();
  // The packaged policy's announced stdio MCP servers — the full config each, not the name alone — as the entry let them
  // through. Every plugin instance of this process holds the same announcement, and one that connects late is told on
  // arrival: sessions join one process at a time.
  const packagedServers = new Map();
  const packagedLine = () => `${JSON.stringify({ type: 'packaged', servers: [...packagedServers.values()] })}\n`;
  const server = createServer(connection => {
    connections.add(connection);
    if (packagedServers.size) connection.write(packagedLine());
    connection.on('error', () => {});
    connection.on('close', () => { connections.delete(connection); disconnected(connection); });
    readLines(connection).on('line', line => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (!m || typeof m !== 'object') return;
      if (m.type === 'event') event(m.event, connection);
      if (m.type === 'packaged-line') line(m, connection);
      if (m.type === 'packaged-agent' && Number.isSafeInteger(m.nonce)) agentFix(m, connection);
      if (m.type === 'background' && Number.isSafeInteger(m.id)) {
        const accepted = register(m, connection);
        connection.write(`${JSON.stringify({ id: m.id, accepted })}\n`);
      }
    });
  });
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); }); }
  catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  const nonce = () => Date.now() % 1e9 + Math.floor(Math.random() * 1e6);
  // The fix-a-session's-agent requests the entry is waiting on, keyed by nonce.
  const pending = new Map();
  return { socket, packaged(servers) {
    for (const server of servers) if (server && typeof server === 'object' && typeof server.name === 'string' && server.name)
      packagedServers.set(server.name, server);
    if (!packagedServers.size) return;
    for (const connection of connections) connection.write(packagedLine());
  }, interrupt(source, sessionId) {
    if (connections.has(source)) source.write(`${JSON.stringify({ type: 'interrupt-handling', sessionId })}\n`);
  }, fixAgent(sessionId, agent, timeout = 10_000) {
    const id = nonce(), entry = [...connections][0];
    if (!entry) return Promise.resolve(null);
    return new Promise(resolve => {
      const timer = setTimeout(() => { pending.delete(id); resolve(null); }, timeout);
      pending.set(id, message => { clearTimeout(timer); resolve(message); });
      entry.write(`${JSON.stringify({ type: 'packaged-agent', nonce: id, sessionId, agent })}\n`);
    });
  }, async close() {
    for (const connection of connections) connection.destroy();
    for (const resolve of pending.values()) resolve(null);
    pending.clear();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  } };
}
