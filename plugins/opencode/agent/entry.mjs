// The OpenCode agent as Coda starts it (the plugin's `contributes.agents`): `opencode acp` as a child in this process's group,
// its ACP passed on a message at a time both ways, but for its models, which it groups by provider (groups.mjs), and a
// model service's long wait, which ends the turn instead (retries.mjs), the category of its failures (errors.mjs), native
// child sessions (children.mjs), Coda's four permission modes as agents with their compact names (modes.mjs, mode-config.mjs,
// display.mjs; a strict mode is not offered "always allow", mode-sessions.mjs), the thinking a turn's usage counts in its output and the model service it ran on (usage.mjs), and native background shell lifecycle facts supplied by the per-process observer (shells.mjs, runtime/server.mjs).
// It ends as OpenCode ends, once what it said has reached Coda; when OpenCode ends on its own (not as Coda's input closing or a
// signal to this process stops it) with a non-zero exit code, a signal or a prompt unanswered, the log and the prompts still
// waiting say how (exit.mjs). Under CODA_AGENT_POLICY=packaged (packaged.mjs) the same entry instead starts the CLI on
// one controlled configuration and holds the wire to it: only Coda's stdio MCP servers pass, the mode is fixed,
// fs/terminal never appear, and the CLI's permission and elicitation requests are answered in place rather than shown.
import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { readLines } from './lines.mjs';
import { groupedModels } from './groups.mjs';
import { chosenServices, providerEnvironment, serviceNames } from './providers.mjs';
import { LongRetries } from './retries.mjs';
import { classifyOpenCodeError } from './errors.mjs';
import { OpenCodeChildren } from './children.mjs';
import { OpenCodeShells } from './shells.mjs';
import { RequestedModels, foldThoughtIntoOutput } from './usage.mjs';
import { describeExit, endedError } from './exit.mjs';
import { shellChannel, shellEnvironment } from './shell-channel.mjs';
import { modeEnvironment } from './mode-config.mjs';
import { opencodeDisplayNames } from './display.mjs';
import { ModeSessions } from './mode-sessions.mjs';
import { packagedBase, packagedConfigDir, packagedEnvironment, packagedFromAgent, packagedFromCoda, packagedPolicy, removeConfigDir } from './packaged.mjs';

// The OpenCode CLI is the one Coda found on this machine (the `opencode` tool of `contributes.tools`) and passes as CODA_TOOLS;
// without it the entry does not look for one of its own.
const opencode = (() => {
  let path;
  try { path = JSON.parse(process.env.CODA_TOOLS).opencode; } catch {}
  if (typeof path === 'string' && path) return path;
  writeSync(2, 'Coda 没有交来 OpenCode CLI 的路径：环境变量 CODA_TOOLS 缺失、不是 JSON，或没有 opencode 这一项\n');
  process.exit(1);
})();
const services = chosenServices(), names = serviceNames(services);
const parse = line => { try { const value = JSON.parse(line); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; } };
// The ids of the prompts Coda has asked and OpenCode has not answered yet.
const prompts = new Set();
const say = message => { if ('id' in message && !('method' in message)) prompts.delete(message.id); process.stdout.write(`${JSON.stringify(message)}\n`); }, tell = message => cli.stdin.write(`${JSON.stringify(message)}\n`);
const children = new OpenCodeChildren(), requested = new RequestedModels(services), sessions = new ModeSessions();
const shells = new OpenCodeShells({ owns: id => children.roots.has(id) || children.children.has(id), say,
  interrupt: (source, sessionId) => channel.interrupt(source, sessionId) });
const channel = await shellChannel({
  event(event, source) {
    // The native event feed can beat ACP's child_created to the socket. Register the same native child first, then
    // let ACP deliver its transcript and terminal status as usual. Unknown ancestry is never adopted.
    if (event?.type === 'session.created') {
      const d = event.data, root = children.roots.has(d?.parentID) ? d.parentID : children.children.get(d?.parentID)?.root;
      if (root) {
        const reports = [];
        children.child({ rootSessionId: root, childSessionId: d.sessionID, parentSessionId: d.parentID, title: d.title }, reports);
        reports.forEach(say);
      }
    }
    shells.event(event, source);
  },
  register: (message, source) => shells.register({ ...message, toolCallId: children.children.has(message.sessionId)
    ? `${message.sessionId}:${message.toolCallId}` : message.toolCallId }, source),
  disconnected: source => shells.disconnected(source),
});
const packaged = packagedPolicy();
// A packaged session's CLI starts from one controlled configuration (packaged.mjs): its own empty global config
// directory, no project files, no content of the user's — the services, the Coda modes with their fixed default, and
// the packaged runtime plugin alone.
const packagedDir = packaged ? await packagedConfigDir() : null;
const cliEnvironment = packaged
  ? shellEnvironment(await packagedEnvironment(packagedBase(process.env, packagedDir), fetch, services), channel.socket, process.cwd(), true)
  : shellEnvironment(modeEnvironment(await providerEnvironment(process.env, fetch, services)), channel.socket);
const cli = spawn(opencode, ['acp'], { env: cliEnvironment, stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
cli.stderr.on('data', chunk => { process.stderr.write(chunk); stderr = (stderr + chunk).slice(-2048); });
cli.stdin.on('error', () => {});
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true; cli.stdin.end(); cli.kill();
  setTimeout(() => cli.kill('SIGKILL'), 800).unref();
};
const retries = new LongRetries(sessionId => tell({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }));
// The packaged policy's line on the wire (packaged.mjs): what Coda asks is filtered or refused before the CLI sees it,
// and the MCP server names it let through are told to the runtime plugin before the CLI is given the session.
const policy = { modeOptions: new Set() };
readLines(process.stdin).on('line', line => {
  let message = parse(line);
  if (!message) return;
  if (message.method === 'session/prompt' && 'id' in message) prompts.add(message.id);
  if (packaged) {
    const held = packagedFromCoda(message, policy);
    if (held.coda) { say(held.coda); return; }
    if (held.servers?.length) channel.packaged(held.servers);
    message = held.agent;
  }
  requested.fromCoda(message);
  sessions.fromCoda(message);
  const next = children.fromCoda(message);
  if (next.coda) { say(next.coda); return; }
  retries.toAgent(next.agent);
  if (shells.fromCoda(next.agent)) return;
  tell(next.agent);
}).on('close', () => { stopping = true; cli.stdin.end(); });
readLines(cli.stdout).on('line', line => {
  let message = parse(line);
  // Modes are tracked after `children` has given a native child's permission request to the child, so that it is the
  // child's own mode, not its root's, that decides whether "always allow" is offered. A packaged session's reverse
  // requests are answered in place — a permission or an elicitation is never Coda's card — and its capabilities are
  // held to fs/terminal-less both ways.
  if (message) {
    if (packaged) {
      const held = packagedFromAgent(message, policy);
      if (held.reply) { tell(held.reply); return; }
      message = held.agent;
    }
    for (const reported of children.fromAgent(requested.fromAgent(foldThoughtIntoOutput(classifyOpenCodeError(retries.fromAgent(message)))))) {
      const next = sessions.fromAgent(reported);
      shells.fromAgent(next);
      say(opencodeDisplayNames(groupedModels(next, names)));
    }
  }
});
let ended = false;
const end = code => {
  if (ended) return;
  ended = true;
  void channel.close().then(async () => {
    if (packagedDir) await removeConfigDir(packagedDir);
    process.stdout.write('', () => process.exit(code));
  });
};
cli.on('close', (code, signal) => {
  if (!stopping && (code !== 0 || prompts.size)) {
    const message = describeExit({ code, signal, stderr });
    process.stderr.write(`${message}\n`);
    for (const id of [...prompts]) say({ jsonrpc: '2.0', id, error: endedError(message) });
  }
  end(code ?? 1);
});
cli.on('error', () => end(1));
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, stop);
