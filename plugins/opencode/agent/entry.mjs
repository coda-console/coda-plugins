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
// The packaged line waits for its runtime plugin's readiness word over the event socket — the model list, permission and
// execution hooks registered, and the machine's connected integrations named — before anything of Coda's reaches the CLI;
// a word that names integrations (their configs load from the persistent data directory into every process that shares
// it, and no switch inside the CLI turns them off) refuses the packaged session instead of running beside them, and a
// word that never comes fails the startup. Every session entry — new, load, resume, fork — is answered only once the CLI
// actually holds the packaged fixed agent, the loaded, resumed and forked sessions pinned to it first.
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
import { MANUAL } from './modes.mjs';
import { OPENINGS, PACKAGED_AGENT, PACKAGED_INTEGRATIONS, PACKAGED_LINE_TIMEOUT, PACKAGED_NOT_READY, packagedBase, packagedConfigDir, packagedEnvironment, packagedFixedResponse, packagedFromAgent, packagedFromCoda, packagedPolicy, packagedSessionEntry, packagedVerdict, removeConfigDir } from './packaged.mjs';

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
const packaged = packagedPolicy();
// The packaged line's state: the readiness word's verdict (refusal message until it lands, `ready` once it holds), the
// Coda requests held meanwhile, and the session entries whose responses are pending a pin to the fixed agent.
const line = { ready: !packaged, refusal: null, held: [] };
const sessionEntries = new Map();
const refusePackaged = message => {
  line.refusal = message;
  for (const held of line.held.splice(0)) if ('id' in held) say({ jsonrpc: '2.0', id: held.id, error: { code: -32603, message } });
  stop();
};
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
  // The runtime plugin's readiness word (packaged.mjs): the three hooks registered and the machine's connected
  // integrations named. A word that never comes fails the packaged startup below.
  line: report => {
    if (packaged && !line.ready && !line.refusal) {
      const decided = packagedVerdict(report);
      if (decided.refusal) return refusePackaged(decided.refusal);
      line.ready = true;
      for (const held of line.held.splice(0)) fromCoda(held);
    }
  },
  agentFix: reply => {},
});
// A packaged session's CLI starts from one controlled configuration (packaged.mjs): its own empty global config
// directory, no project files, no content of the user's — the services, the Coda modes with their fixed default, and the
// packaged runtime plugin alone.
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
// the MCP servers it let through are announced to the runtime plugin in full — name, command and environment — and a
// session entry's id is remembered, so its response is only answered once the CLI holds the fixed agent.
const policy = { modeOptions: new Set() };
function fromCoda(message) {
  if (message.method === 'session/prompt' && 'id' in message) prompts.add(message.id);
  if (packaged) {
    const held = packagedFromCoda(message, policy);
    if (held.coda) { say(held.coda); return; }
    if (held.servers) channel.packaged(held.servers);
    if (OPENINGS.includes(message.method) && 'id' in message) sessionEntries.set(message.id, { method: message.method, params: message.params });
    message = held.agent;
  }
  requested.fromCoda(message);
  sessions.fromCoda(message);
  const next = children.fromCoda(message);
  if (next.coda) { say(next.coda); return; }
  retries.toAgent(next.agent);
  if (shells.fromCoda(next.agent)) return;
  tell(next.agent);
}
readLines(process.stdin).on('line', lineText => {
  const message = parse(lineText);
  if (!message) return;
  // Nothing of Coda's reaches the CLI before the packaged line is confirmed to be in place — not initialize, not a
  // session entry, not a prompt — so a connected integration's MCP server or plugin never even loads. Once the word is a
  // refusal, every request after it is answered with that refusal, never an approval.
  if (packaged && !line.ready) {
    if (line.refusal) { if ('id' in message) say({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: line.refusal } }); return; }
    line.held.push(message);
    return;
  }
  fromCoda(message);
}).on('close', () => { stopping = true; cli.stdin.end(); });
// The readiness word that never comes — the runtime plugin missing, or its setup failing before the three hooks —
// fails the packaged startup rather than letting a session run beside no line at all.
if (packaged) setTimeout(() => { if (!line.ready && !line.refusal) refusePackaged(PACKAGED_NOT_READY); }, PACKAGED_LINE_TIMEOUT).unref();
readLines(cli.stdout).on('line', lineText => {
  let message = parse(lineText);
  // Modes are tracked after `children` has given a native child's permission request to the child, so that it is the
  // child's own mode, not its root's, that decides whether "always allow" is offered. A packaged session's reverse
  // requests are answered in place — a permission or an elicitation is never Coda's card — and its capabilities are
  // held to fs/terminal-less both ways. A session entry's response is only answered once the session actually holds
  // the packaged fixed agent: a loaded, resumed or forked session says the agent the normal process chose, and the
  // plugin pins it (confirmed from the CLI) before Coda hears of the entry.
  if (message) {
    if (packaged) {
      const held = packagedFromAgent(message, policy);
      if (held.reply) { tell(held.reply); return; }
      message = held.agent;
      const entry = 'id' in message ? sessionEntries.get(message.id) : undefined;
      if (entry && message.result && typeof message.result === 'object') {
        sessionEntries.delete(message.id);
        void pinnedSession(message, entry);
        return;
      }
    }
    fromAgent(message);
  }
});
function fromAgent(message) {
  for (const reported of children.fromAgent(requested.fromAgent(foldThoughtIntoOutput(classifyOpenCodeError(retries.fromAgent(message)))))) {
    const next = sessions.fromAgent(reported);
    shells.fromAgent(next);
    say(opencodeDisplayNames(groupedModels(next, names)));
  }
}
async function pinnedSession(message, entry) {
  const session = packagedSessionEntry(entry.method, entry.params, message.result);
  // The response says nothing usable of the session or its agent, or the plugin cannot pin what it named to the fixed
  // agent: the entry is refused — a packaged session never answers an entry it could not confirm.
  if (!session) return say({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: PACKAGED_AGENT } });
  if (session.currentValue !== MANUAL) {
    const fixed = await channel.fixAgent(session.sessionId, MANUAL).catch(() => null);
    if (fixed?.agent !== MANUAL) return say({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: PACKAGED_AGENT } });
  }
  fromAgent(packagedFixedResponse(message));
}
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
  // A CLI that ends before its packaged line was ever confirmed fails the startup: whatever Coda asked meanwhile is
  // answered with that failure, never left hanging.
  if (packaged && !line.ready && !line.refusal) {
    line.refusal = PACKAGED_NOT_READY;
    for (const held of line.held.splice(0)) if ('id' in held) say({ jsonrpc: '2.0', id: held.id, error: { code: -32603, message: PACKAGED_NOT_READY } });
  }
  if (!stopping && (code !== 0 || prompts.size)) {
    const message = describeExit({ code, signal, stderr });
    process.stderr.write(`${message}\n`);
    for (const id of [...prompts]) say({ jsonrpc: '2.0', id, error: endedError(message) });
  }
  end(code ?? 1);
});
cli.on('error', () => end(1));
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, stop);
