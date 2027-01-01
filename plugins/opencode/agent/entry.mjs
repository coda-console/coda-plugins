// The OpenCode agent as Coda starts it (the plugin's `contributes.agents`): `opencode acp` as a child in this process's group,
// its ACP passed on a message at a time both ways, but for its models, which it groups by provider (groups.mjs), a session's
// opening answered before Coda's config is in, which waits until it is (late-options.mjs), and a model service's long wait,
// which ends the turn instead (retries.mjs), the category of its failures (errors.mjs), native child sessions (children.mjs), Coda's four permission modes as agents with their compact names (modes.mjs, mode-config.mjs,
// display.mjs; a strict mode is not offered "always allow", mode-sessions.mjs), the thinking a turn's usage counts in its output and the model service it ran on (usage.mjs), when it was used, what one that failed had used and what is used as the turn goes (steps.mjs), and native background shell lifecycle facts supplied by the per-process observer (shells.mjs, runtime/server.mjs), the output of a running command among them (shell-output.mjs), with their stop (runtime-stop/server.mjs).
// It ends as OpenCode ends, once what it said has reached Coda; when OpenCode ends on its own (not as Coda's input closing or a
// signal to this process stops it) with a non-zero exit code, a signal or a prompt unanswered, the log and the prompts still
// waiting say how (exit.mjs).
import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { readLines } from './lines.mjs';
import { groupedModels } from './groups.mjs';
import { chosenServices, providerEnvironment, serviceNames } from './providers.mjs';
import { LateOptions } from './late-options.mjs';
import { LongRetries } from './retries.mjs';
import { classifyOpenCodeError } from './errors.mjs';
import { OpenCodeChildren } from './children.mjs';
import { OpenCodeShells } from './shells.mjs';
import { RequestedModels, foldThoughtIntoOutput } from './usage.mjs';
import { TurnSteps } from './steps.mjs';
import { describeExit, endedError } from './exit.mjs';
import { sessionFlagsEnvironment, shellChannel, shellEnvironment } from './shell-channel.mjs';
import { modeEnvironment } from './mode-config.mjs';
import { opencodeDisplayNames } from './display.mjs';
import { ModeSessions } from './mode-sessions.mjs';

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
const write = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const say = message => { if ('id' in message && !('method' in message)) prompts.delete(message.id); write(message); steps.written(message); }, tell = message => cli.stdin.write(`${JSON.stringify(message)}\n`);
const children = new OpenCodeChildren(), requested = new RequestedModels(services), sessions = new ModeSessions(), steps = new TurnSteps({ requested, say: write });
const callId = (sessionId, id) => children.children.has(sessionId) ? `${sessionId}:${id}` : id;
const shells = new OpenCodeShells({ owns: id => children.roots.has(id) || children.children.has(id),
  isChild: id => children.children.has(id), rootOf: id => children.children.get(id)?.root, callId, say, interrupt: (source, sessionId) => channel.interrupt(source, sessionId),
  stop: (source, shellId) => channel.stop(source, shellId) });
const late = new LateOptions({ pass(message) {
  // Modes are tracked after `children` has given a native child's permission request to the child, so that it is the
  // child's own mode, not its root's, that decides whether "always allow" is offered.
  for (const reported of children.fromAgent(steps.fromAgent(requested.fromAgent(foldThoughtIntoOutput(classifyOpenCodeError(retries.fromAgent(message))))))) {
    say(opencodeDisplayNames(groupedModels(shells.fromAgent(sessions.fromAgent(reported)), names)));
  }
} });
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
    steps.event(event);
    shells.event(event, source);
  },
  register: (message, source) => shells.register({ ...message, toolCallId: callId(message.sessionId, message.toolCallId) }, source),
  disconnected: source => shells.disconnected(source),
});
const cli = spawn(opencode, ['acp'], {
  env: shellEnvironment(sessionFlagsEnvironment(modeEnvironment(await providerEnvironment(process.env, fetch, services, id => late.providers.push(id)))), channel.socket), stdio: ['pipe', 'pipe', 'pipe'],
});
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
readLines(process.stdin).on('line', line => {
  const message = parse(line);
  if (!message) return;
  if (message.method === 'session/prompt' && 'id' in message) prompts.add(message.id);
  late.fromCoda(message);
  requested.fromCoda(message);
  sessions.fromCoda(message);
  if (shells.stopFromCoda(message)) return;
  const next = children.fromCoda(message);
  if (next.coda) { say(next.coda); return; }
  retries.toAgent(next.agent);
  steps.toAgent(next.agent);
  if (shells.fromCoda(next.agent)) return;
  tell(next.agent);
}).on('close', () => { stopping = true; cli.stdin.end(); });
readLines(cli.stdout).on('line', line => { const message = parse(line); if (message) late.fromAgent(message); });
let ended = false;
const end = code => { if (ended) return; ended = true; void channel.close().then(() => process.stdout.write('', () => process.exit(code))); };
cli.on('close', async (code, signal) => {
  if (!stopping && (code !== 0 || prompts.size)) {
    const message = describeExit({ code, signal, stderr });
    process.stderr.write(`${message}\n`);
    await channel.drained(); // what its last steps used may still be on the socket
    for (const id of [...prompts]) say(steps.fromAgent({ jsonrpc: '2.0', id, error: endedError(message) }));
  }
  end(code ?? 1);
});
cli.on('error', () => end(1));
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, stop);
