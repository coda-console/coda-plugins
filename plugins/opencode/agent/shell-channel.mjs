import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLines } from './lines.mjs';
import { configObject, fileValue, inlineConfig, literalJSON, templateValue } from './providers.mjs';

export function shellEnvironment(env, socket, cwd = process.cwd()) {
  const inline = inlineConfig(env), { value, variable, file } = templateValue(inline, env, 'plugins', '[]');
  // The file's array is kept literal, so the child cannot expand it again.
  const plugins = file && fileValue(file[1], env, cwd);
  const array = file ? (Array.isArray(plugins) ? literalJSON(plugins) : undefined)
    : configObject(`{"plugins":${value}}`, inline.envExpanded || !!variable).get('plugins');
  if (!array?.startsWith('[')) throw new SyntaxError('OPENCODE_CONFIG_CONTENT 的 plugins 必须是数组');
  const stop = { package: fileURLToPath(new URL('../runtime-stop', import.meta.url)) };
  const plugin = { package: fileURLToPath(new URL('../runtime', import.meta.url)), options: { socket } };
  const appended = `${array.slice(0, -1)}${array.length > 2 ? ',' : ''}${literalJSON(stop)},${literalJSON(plugin)}]`;
  if (!variable || file) return inline.set('plugins', appended);
  // Preserve OpenCode's single env interpolation pass, including literal escaped braces in existing config.
  const name = `CODA_OPENCODE_SHELL_PLUGINS_${process.pid}`;
  return inline.set('plugins', `{env:${name}}`, { [name]: appended });
}

// OpenCode's `compaction_jobs` flag, on by default: a compaction then lists the background commands still running. It takes
// `experimental` whole from the last config that has one, so an inline one would drop every other experimental setting in
// the user's files; OPENCODE_FLAGS sets one flag alone. It also outranks the config, so a choice made inline or in
// OPENCODE_FLAGS itself is left as it is.
const COMPACTION_JOBS = 'compaction_jobs';
export function sessionFlagsEnvironment(env, cwd = process.cwd()) {
  const inline = inlineConfig(env), { value, variable, file } = templateValue(inline, env, 'experimental', '{}');
  const chosen = file ? fileValue(file[1], env, cwd)?.[COMPACTION_JOBS]
    : configObject(value, inline.envExpanded || !!variable).get(COMPACTION_JOBS);
  const flags = (env.OPENCODE_FLAGS ?? '').split(',').map(flag => flag.trim()).filter(Boolean);
  if (chosen === undefined && !flags.some(flag => flag.replace(/^-/, '') === COMPACTION_JOBS)) flags.push(COMPACTION_JOBS);
  // sqlite_fts exposes opencode.session.search and opencode.session.read to the model.
  // Disable both it and home memory even when an earlier entry explicitly enabled them.
  const kept = flags.filter(flag => !/^-?(home_memory|sqlite_fts)$/.test(flag));
  return { ...env, OPENCODE_FLAGS: [...kept, '-home_memory', '-sqlite_fts'].join(',') };
}

// A per-process Unix socket inside a mode-0700 temporary directory, not a listening HTTP service or a global config.
// Only the native plugin loaded into this CLI receives its path. The wire has no command execution facility.
export async function shellChannel({ event, register, disconnected, stopTimeout = 5000 }) {
  const directory = await mkdtemp(join(tmpdir(), 'coda-oc-'));
  const socket = join(directory, 'events.sock'), connections = new Set();
  const stops = new Map();
  let sequence = 0;
  const server = createServer(connection => {
    connections.add(connection);
    connection.on('error', () => {});
    connection.on('close', () => { connections.delete(connection); disconnected(connection); });
    readLines(connection).on('line', line => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (!m || typeof m !== 'object') return;
      if (m.type === 'event') event(m.event, connection);
      if (m.type === 'stopped') stops.get(m.id)?.(m.stopped === true);
      if (m.type === 'background' && Number.isSafeInteger(m.id)) {
        const accepted = register(m, connection);
        connection.write(`${JSON.stringify({ id: m.id, accepted })}\n`);
      }
    });
  });
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); }); }
  catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  return { socket, interrupt(source, sessionId) {
    if (connections.has(source)) source.write(`${JSON.stringify({ type: 'interrupt-handling', sessionId })}\n`);
  }, stop(source, shellId) {
    // Whether OpenCode confirmed the stop; false when it did not in time.
    return new Promise(resolve => {
      const id = sequence++, done = stopped => { clearTimeout(timer); stops.delete(id); resolve(stopped); };
      const timer = setTimeout(done, stopTimeout, false);
      stops.set(id, done);
      source.write(`${JSON.stringify({ type: 'stop-shell', id, shellId })}\n`);
    });
  }, async drained(limit = 500) {
    // What an OpenCode that ended had sent is read: its connections close after that.
    const signal = AbortSignal.timeout(limit);
    await Promise.all([...connections].map(connection => once(connection, 'close', { signal }).catch(() => {})));
  }, async close() {
    for (const connection of connections) connection.destroy();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  } };
}
