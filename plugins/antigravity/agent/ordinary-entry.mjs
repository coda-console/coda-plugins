// Starts `agy acp` and relays its ACP both ways, line for line, with these changes.
// 1. Session instructions: when agy declares `_meta.antigravity.systemPrompt.append` in `initialize`, the entry declares ACP's
//    `systemPrompt` session capability, and a `session/new`, `session/load` or `session/resume` carrying `systemPrompt` has it
//    moved into `_meta.antigravity.systemPrompt.append` (instructions.mjs); one that is not text appended to agy's own is refused
//    with -32602 and never reaches agy (a probe's `session/new` is checked the same way). Everything else of the requests, additionalDirectories included, is passed on as it is.
// 2. A virtual mode `full` ("allow everything"). agy has no such mode and cannot change its permission policy once it
//    runs, so a session in `full` runs in agy's `default` and the entry answers each of its permission requests itself
//    with the allow_once option. Switching in and out is rewritten on the way: Coda sees `full` as an ordinary mode.
// 3. Configuration probes (catalog.mjs, probe.mjs): `initialize` declares `_meta.coda.probe`, and `session/new` marked
//    `_meta.coda.probe: true` opens a session of this connection alone, answered from the catalog and never sent to agy; so
//    does every request about a session of the `coda-probe:` namespace. What real sessions say of their options is held to
//    the catalog, which one that differs marks to be collected again.
// 4. When agy ends on its own (not as Coda's input closing or a signal to this process stops it) with a non-zero exit code, a
//    signal or a prompt unanswered, the log and the prompts still waiting say how (exit.mjs).
// 5. agy's notice that it retries a model request ("⚠ API error (attempt N): ...", an agent_message_chunk) is not passed on: Coda
//    would keep it as the reply's text, while the turn goes on. The entry writes it to its own stderr instead (retry.mjs).
// 6. A command agy moves into the background, and a sub-agent it starts, is told to Coda as a `_coda/wait`, from agy's own files of the
//    session, read only, for a Coda that declares `_meta.coda.waits` (background.mjs, subagents.mjs).
// 7. agy's ACP has no session/delete (-32601, 1.5.20): the entry declares it and answers it with `agy conversations clean`
//    (delete.mjs; only for a full UUID, as agy takes a shorter id as a prefix), never sending it to agy; a probe session (`coda-probe:`) only forgets it, with no command run.
// 8. A prompt agy answers `end_turn` after a final upstream error is answered with that error instead (failure.mjs), two ways. (a) agy
//    tells the error as one agent_message_chunk "⚠ STATUS (code 4xx/5xx): ..." in the running prompt: it is held back, not passed on, and
//    becomes the error of the `end_turn` that follows, whatever the turn said before; it is let through as it came when anything else
//    of substance follows it (or the prompt ends otherwise). (b) The last step of the turn in the transcript is an upstream error: the
//    error is told unless the turn already said something on ACP (a reply text, a tool that succeeded) or the transcript could not be
//    read. Nothing else of the relay changes.
// (The state of 5 and 8 — the prompts, the held chunk, the retry notices, the transcript — is turns.mjs, also used by the packaged entry.)
// 9. Auto answers agy's permission request for verified host MCP once; the shim still delegates to Coda's socket.
// 10. A turn agy ends well on a text that stops at a colon is gone on with once, by a prompt of the entry's own, before Coda's prompt is
//    answered (turns.mjs).
// 11. What a turn uses is told as it goes, for a Coda that declares `_meta.coda.liveUsage`; the answer of one that went over ten minutes' end
//    says when each part was used, and the error of one that failed what it had used (usage.mjs).
import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { acpArgs, agyTool } from '../scripts/agy.mjs';
import { createCatalog } from './catalog.mjs';
import { PREFIX, Probes, probeMark } from './probe.mjs';
import { describeExit, endedError } from './exit.mjs';
import { Background } from './background.mjs';
import { Turns } from './turns.mjs';
import { toldAsItGoes } from './usage.mjs';
import { deleteSession } from './delete.mjs';
import { sessionInstructions, translateInstructions } from './instructions.mjs';
import { identifyCodaMcp, isCodaMcpCall, reportsMode } from './mcp-policy.mjs';

// The agy CLI is the one Coda found on this machine (the `agy` tool of `contributes.tools`) and passes as CODA_TOOLS; without it the
// entry does not look for one of its own.
const binary = agyTool();
if (!binary) {
  writeSync(2, 'Coda 没有交来 Antigravity CLI 的路径：环境变量 CODA_TOOLS 缺失、不是 JSON，或没有 agy 这一项\n');
  process.exit(1);
}
const agy = spawn(binary, acpArgs(binary), { stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
agy.stderr.on('data', chunk => { process.stderr.write(chunk); stderr = (stderr + chunk).slice(-2048); });
const initializing = new Set();
const sessionRequests = new Map();
const codaMcp = new Map(); // native session id -> the current open's host MCP and confirmed agy mode
const configRequests = new Map(); // request id -> { sessionId, was }: a set_config_option, whose answer lists the options; `was` for a mode switch, undone if agy refuses it
const full = new Set(); // sessions in `full`
// The deletes under way, by session (a set of them, as one may be asked twice): a `session/close` that comes while
// `conversations clean` still runs waits for all of them.
const deleting = new Map();
const FULL_NAME = '全部放行';
const FULL_DESCRIPTION = 'Approve everything without asking.';
const catalog = createCatalog({ state: process.env.CODA_PLUGIN_STATE, binary });
const probes = new Probes({ extraMode: { id: 'full', name: FULL_NAME, description: FULL_DESCRIPTION } });
const write = message => { process.stdout.write(`${JSON.stringify(message)}\n`); live.written(message); };
const answer = (id, reply) => write({ jsonrpc: '2.0', id, ...reply });
let stopping = false;
let waits = false; // Coda declared `_meta.coda.waits` in `initialize`
const background = new Background({ waits: () => waits, send: params => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: '_coda/wait', params })}\n`) });
// The prompts Coda has asked and agy has not answered yet, the final upstream error a running prompt tells as a chunk (held back until the
// prompt's answer), agy's retry notices, and the transcript's last step (turns.mjs); `stderr` words what the entry says of them.
const NOTES = {
  held: text => `agy 答 end_turn，但这一轮以一条上游错误提示收尾，提示不转给 Coda，改作这一轮的错误：${text}\n`,
  transcript: text => `agy 答 end_turn，但会话记录里这一轮最后一步是上游错误，改作这一轮的错误：${text}\n`,
  retry: text => `agy 重试模型请求，提示不转给 Coda：${text.trim()}\n`,
  goOn: () => 'agy 的回复停在冒号就答 end_turn，已自动请它接着写完\n',
  goOnFailed: text => `agy 接着写时出错，这一轮按原来的回答结束：${text}\n`,
};
const turns = new Turns({ background, lent: false, input: () => !stopping && agy.stdin.writable ? agy.stdin : null, warn: (kind, text) => process.stderr.write(NOTES[kind](text)), changed: sessionId => live.changed(sessionId) });
const live = toldAsItGoes({ read: sessionId => turns.unsaid(sessionId), settled: sessionId => turns.settled(sessionId), write: message => process.stdout.write(`${JSON.stringify(message)}\n`) });
// Messages the turns let go of are told to Coda as they came.
const tell = messages => { for (const message of messages) write(message); };

// Only LF separates JSON messages; readline would also split literal Unicode line separators inside JSON strings.
// A line that is not a JSON object passes through as it is. `change` returns false for a message that is not forwarded.
function relay(from, to, change, written = () => {}) {
  let rest = '';
  const take = text => {
    const lines = (rest + text).split('\n'); rest = lines.pop();
    for (const line of lines) {
      let message; try { message = JSON.parse(line); } catch { message = null; }
      if (message && typeof message === 'object' && !Array.isArray(message)) { if (change(message) !== false) { to.write(`${JSON.stringify(message)}\n`); written(message); } } else to.write(`${line}\n`);
    }
  };
  from.setEncoding('utf8').on('data', take).on('end', () => take('\n'));
}

// The mode option of a configOptions list gains `full`; a session in `full` shows it as the current value, and a mode of
// agy's own other than `default` ends it.
function fixConfigOptions(sessionId, configOptions) {
  const mode = Array.isArray(configOptions) ? configOptions.find(option => option?.id === 'mode' && Array.isArray(option.options)) : null;
  if (!mode) return;
  mode.options.push({ value: 'full', name: FULL_NAME, description: FULL_DESCRIPTION });
  if (!full.has(sessionId)) return;
  if (mode.currentValue === 'default') mode.currentValue = 'full'; else full.delete(sessionId);
}

// The session is in `full` from the moment the switch is sent, and back where it was if agy answers with an error.
function switchMode(message, to) {
  const { sessionId } = message.params;
  const hostMcp = codaMcp.get(sessionId);
  configRequests.set(message.id, { sessionId, was: full.has(sessionId), hostMcp, modeUpdate: hostMcp?.modeUpdate,
    nativeMode: to === 'full' ? 'default' : to });
  if (to === 'full') full.add(sessionId); else full.delete(sessionId);
}

// A probe's `session/new`: a session from the catalog, or the reason there is none. A wrong mark is refused.
function probe(id) {
  catalog.get().then(got => answer(id, { result: probes.open(got) }),
    error => answer(id, { error: { code: error.code ?? -32603, message: error.message } }));
}

relay(process.stdin, agy.stdin, message => {
  const { method, params, id } = message;
  turns.heard(message);
  if (method === 'session/new' && probeMark(params) !== undefined) {
    if (!('id' in message)) return false;
    if (!probeMark(params)) answer(id, { error: { code: -32602, message: '_meta.coda.probe 只能为 true' } });
    else {
      try { sessionInstructions(params.systemPrompt); } catch (error) { answer(id, { error: { code: -32602, message: error.message } }); return false; }
      probe(id);
    }
    return false;
  }
  if (typeof params?.sessionId === 'string' && params.sessionId.startsWith(PREFIX)) {
    if ('id' in message) answer(id, probes.handle(method, params));
    return false;
  }
  if (method === 'session/delete') {
    if (!('id' in message)) return false;
    if (typeof params?.sessionId !== 'string' || !params.sessionId || params.sessionId.includes('\0')) { answer(id, { error: { code: -32602, message: '缺少 sessionId 或其含 NUL' } }); return false; }
    const sessionId = params.sessionId;
    const runs = deleting.get(sessionId) ?? new Set();
    deleting.set(sessionId, runs);
    const run = deleteSession(binary, sessionId).then(error => {
      runs.delete(run);
      if (!runs.size && deleting.get(sessionId) === runs) deleting.delete(sessionId);
      if (!error) { full.delete(sessionId); turns.dropSession(sessionId); codaMcp.delete(sessionId); }
      answer(id, error ? { error } : { result: {} });
    });
    runs.add(run);
    return false;
  }
  if (method === 'session/close' && deleting.has(params?.sessionId)) {
    const { sessionId } = params;
    codaMcp.delete(sessionId);
    Promise.all(deleting.get(sessionId)).then(() => {
      background.closeSession(sessionId);
      turns.dropSession(sessionId);
      if (!stopping && agy.stdin.writable) agy.stdin.write(`${JSON.stringify(message)}\n`);
    });
    return false;
  }
  live.asked(message);
  if (method === 'session/prompt' && 'id' in message) {
    tell(turns.begin(id, params?.sessionId));
  }
  if (method === 'initialize' && 'id' in message) { initializing.add(id); waits = !!params?.clientCapabilities?._meta?.coda?.waits; }
  if (method === 'session/close' && typeof params?.sessionId === 'string') {
    background.closeSession(params.sessionId); turns.dropSession(params.sessionId); codaMcp.delete(params.sessionId);
  }
  if (['session/new', 'session/load', 'session/resume'].includes(method)) {
    try { translateInstructions(params); } catch (error) {
      if ('id' in message) answer(id, { error: { code: -32602, message: error.message } });
      return false;
    }
    const sessionId = method === 'session/new' ? undefined : params?.sessionId;
    const open = { sessionId, server: method === 'session/resume' ? undefined : identifyCodaMcp(params), ready: false };
    if (sessionId) codaMcp.set(sessionId, open);
    sessionRequests.set(id, open);
  }
  if (method === 'session/set_mode' && typeof params?.sessionId === 'string') {
    switchMode(message, params.modeId);
    if (params.modeId === 'full') params.modeId = 'default';
  }
  if (method === 'session/set_config_option' && typeof params?.sessionId === 'string') {
    if (params.configId !== 'mode') configRequests.set(id, { sessionId: params.sessionId });
    else {
      switchMode(message, params.value);
      if (params.value === 'full') params.value = 'default';
    }
  }
});
relay(agy.stdout, process.stdout, message => {
  const screened = turns.screen(message);
  tell(screened.before);
  if (!screened.keep) return false;
  const { method, params, id } = message; // the answer of a prompt may have changed its id
  if (!method) {
    if (initializing.delete(id) && message.result?.agentCapabilities) {
      const capabilities = message.result.agentCapabilities;
      const instructed = capabilities._meta?.antigravity?.systemPrompt?.append === true;
      for (const key of ['sessionCapabilities', 'session_capabilities']) {
        if (key === 'sessionCapabilities' || capabilities[key]) capabilities[key] = { ...capabilities[key], delete: {}, ...(instructed && { systemPrompt: {} }) };
      }
      // agy says nothing of a compaction, so Coda could not tell how its `/compact` went: it is the user's to send, never Coda's.
      capabilities._meta = { ...capabilities._meta, coda: { ...capabilities._meta?.coda, probe: {}, waits: {}, compactCommand: false } };
    }
    const open = sessionRequests.get(id);
    if (open) sessionRequests.delete(id);
    if (open && message.error && open.sessionId && codaMcp.get(open.sessionId) === open) codaMcp.delete(open.sessionId);
    if (open && message.result) {
      const sessionId = open.sessionId ?? message.result.sessionId;
      if (sessionId && (!open.sessionId || codaMcp.get(sessionId) === open)) {
        open.mode = reportsMode(message.result);
        open.ready = true;
        if (open.server) codaMcp.set(sessionId, open); else codaMcp.delete(sessionId);
      }
      catalog.observe(message.result);
      const { modes } = message.result;
      if (Array.isArray(modes?.availableModes)) modes.availableModes.push({ id: 'full', name: FULL_NAME, description: FULL_DESCRIPTION });
      fixConfigOptions(message.result.sessionId, message.result.configOptions);
    }
    const config = configRequests.get(id);
    if (config) {
      configRequests.delete(id);
      const hostMcp = codaMcp.get(config.sessionId);
      // A newer mode notification takes precedence over a reply to a mode switch.
      if (!message.error && hostMcp?.ready && config.hostMcp === hostMcp && config.modeUpdate === hostMcp.modeUpdate)
        hostMcp.mode = reportsMode(message.result) ?? config.nativeMode;
      if (!message.error) { catalog.observe(message.result ?? {}); fixConfigOptions(config.sessionId, message.result?.configOptions); }
      else if (config.was) full.add(config.sessionId);
      else if (config.was === false) full.delete(config.sessionId);
    }
    return;
  }
  const update = params?.update;
  const hostMcp = codaMcp.get(params?.sessionId);
  if (waits && method === 'session/update' && ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) && typeof params.sessionId === 'string') background.observe(params.sessionId, update);
  if (method === 'session/update' && update?.sessionUpdate === 'current_mode_update') {
    if (hostMcp?.ready) { hostMcp.mode = update.currentModeId; hostMcp.modeUpdate = update; }
    if (!full.has(params.sessionId)) return;
    if (update.currentModeId === 'default') update.currentModeId = 'full'; else full.delete(params.sessionId);
  } else if (method === 'session/update' && update?.sessionUpdate === 'config_option_update') {
    const mode = reportsMode(update);
    if (hostMcp?.ready && mode !== undefined) { hostMcp.mode = mode; hostMcp.modeUpdate = update; }
    fixConfigOptions(params.sessionId, update.configOptions);
  } else if (method === 'session/request_permission') {
    const trustedAuto = hostMcp?.ready && hostMcp.mode === 'auto' && isCodaMcpCall(hostMcp.server, params.toolCall) &&
      ![...configRequests.values()].some(config => config.hostMcp === hostMcp);
    if (!full.has(params?.sessionId) && !trustedAuto) return;
    const allow = params.options?.find(option => option?.kind === 'allow_once');
    if (!allow) return;
    turns.heard({ id });
    agy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId: allow.optionId } } })}\n`);
    return false;
  }
}, live.written);
const stop = () => {
  if (stopping) return;
  stopping = true; probes.clear(); catalog.abort(); agy.stdin.end(); agy.kill();
  setTimeout(() => agy.kill('SIGKILL'), 800).unref();
};
agy.stdin.on('error', () => {});
agy.on('error', () => process.exit(1));
agy.on('close', (code, signal) => {
  const exitCode = stopping ? 0 : code ?? 1; // as agy ended: Coda's input closing during the drain below does not make it a stop
  tell(turns.settle());
  const pending = turns.pendingIds();
  if (!stopping) background.closeAll();
  if (!stopping && (code !== 0 || pending.length)) {
    const message = describeExit({ code, signal, stderr });
    process.stderr.write(`${message}\n`);
    for (const id of pending) write(turns.lost(id, endedError(message)));
  }
  turns.clear();
  catalog.abort(); // agy may end by itself, with Coda's input still open: a collection still running is stopped, and so is its wait
  catalog.drain().then(() => process.stdout.write('', () => process.exit(exitCode)));
});
process.stdin.on('end', stop);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, stop);
