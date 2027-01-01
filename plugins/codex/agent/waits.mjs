// What codex-acp says of the work it has going beside a turn, in JetBrains AIR (its subagents and the commands it moved to
// the background), said to Coda as waits of its own (docs/agent-protocol.md「_coda/wait」); and a stop Coda asks of one, asked
// of codex-acp the AIR way. A continued subagent is another session to codex-acp (`X:generation:N`) and the same one to
// Coda: every session it names to Coda is `X`, and each run of it a wait of its own. Coda's session instructions are checked
// here and handed to the patched codex-acp in the request's `_meta` (instructions.mjs). Codex has no turn of its own to wait
// for a command in the background: it is awaited inside Coda's turn, let go (`awaited: false`) as the turn ends normally or
// when it is told outside one, and ended as its session is closed or the process is gone, whichever came first. What a command
// prints as it runs, which codex-acp tells a piece at a time in `_meta`, is said to Coda as the content of its call (output-tail.mjs).
import { randomUUID } from 'node:crypto';
import { INSTRUCTIONS, sessionInstructions } from './instructions.mjs';
import { sleepTitle } from './sleep.mjs';
import { endedError } from './process-exit.mjs';
import { OutputTails } from './output-tail.mjs';

const record = value => value && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string' && value.length > 0;
const base = id => id.replace(/:generation:\d+$/, '');
const SUBAGENT_END = { completed: 'done', failed: 'failed', cancelled: 'cancelled', disconnected: 'failed' };
const TASK_END = { completed: 'done', failed: 'failed', stopped: 'cancelled' };
const CALL_END = new Set(['completed', 'failed', 'cancelled']);
const AIR = { version: 1, capabilities: ['nativeSubagentSessions', 'asyncTasks'] };

export class CodexWaits {
  // `agentInfo`: the Codex it runs, said in place of codex-acp's own name and version; `say`: how what it says of its own accord,
  // the output of a running command, reaches Coda; `clock`: the timers that output is paced by.
  constructor({ agentInfo = null, workspaceAccess, say = () => {}, clock } = {}) {
    this.outputs = new OutputTails((sessionId, toolCallId, text) => say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId, content: [{ type: 'content', content: { type: 'text', text } }] } } }), { clock });
    this.workspaceAccess = workspaceAccess;
    // The root session; Coda's requests whose answers are read here, by id; the waits said, by id.
    this.root = null; this.asked = new Map(); this.waits = new Map(); this.sleeps = new Map(); this.agentInfo = agentInfo;
    // Coda's prompts and session closes not answered yet, by id; whether Coda's input has closed (what ends then is cancelled).
    this.prompts = new Map(); this.closes = new Map(); this.stopping = false;
    // What a command belongs to: the prompt of Coda's now running in a session, by session; the run of a native subagent now going on, by its session.
    this.active = new Map(); this.activeSubagents = new Map();
  }
  // What Coda itself says, not what the entry asks of codex-acp on its own: the prompts (its turns), the cancels of them and the
  // session closes, as they decide when a command is awaited (`toCoda`).
  codaRequest(message) {
    const sessionId = message.params?.sessionId;
    if (!string(sessionId)) return;
    if (message.method === 'session/prompt' && 'id' in message) {
      const prompt = { id: message.id, sessionId: base(sessionId), cancelled: false };
      this.prompts.set(message.id, prompt); this.active.set(prompt.sessionId, prompt);
    }
    else if (message.method === 'session/close' && 'id' in message) this.closes.set(message.id, base(sessionId));
    else if (message.method === 'session/cancel') for (const prompt of this.prompts.values()) if (prompt.sessionId === base(sessionId)) prompt.cancelled = true;
  }
  // The commands still open, those of the session `sessionId` (all without it; the root's session also takes those of the
  // subagent sessions below it), said ended as `state` and no longer kept; nor is the output of any command there.
  endTasks(state, sessionId) {
    this.outputs.clear(sessionId === this.root ? undefined : sessionId);
    const said = [];
    for (const [waitId, task] of this.waits) if (task.asyncTaskId && (!sessionId || sessionId === this.root || sessionId === task.sessionId)) {
      this.waits.delete(waitId);
      said.push({ jsonrpc: '2.0', method: '_coda/wait', params: { sessionId: task.sessionId, waitId, state } });
    }
    return said;
  }
  // The commands still awaited that belong to `owner`, let go (`awaited: false`).
  release(owner) {
    const said = [];
    for (const [waitId, task] of this.waits) if (task.asyncTaskId && !task.released && task.owner === owner) {
      task.released = true;
      said.push({ jsonrpc: '2.0', method: '_coda/wait', params: { sessionId: task.sessionId, waitId, state: 'waiting', awaited: false } });
    }
    return said;
  }
  // What goes to Coda last: the answer to a prompt that ends normally lets go of the commands it covers, before it; the answer to
  // a session close, whether it succeeded or not (codex-acp has dropped its commands either way), ends what that session had left.
  toCoda(message) {
    if (!('id' in message) || 'method' in message) return [message];
    const prompt = this.prompts.get(message.id), closed = this.closes.get(message.id);
    this.prompts.delete(message.id); this.closes.delete(message.id);
    if (prompt && this.active.get(prompt.sessionId) === prompt) this.active.delete(prompt.sessionId);
    if (prompt && !prompt.cancelled && !message.error && message.result?.stopReason !== 'cancelled') return [...this.release(`prompt:${prompt.id}`), message];
    if (!closed) return [message];
    this.active.delete(closed);
    if (closed === this.root) this.activeSubagents.clear(); else this.activeSubagents.delete(closed);
    return [...this.endTasks('cancelled', closed), message];
  }
  // What Coda says: `agent`, what codex-acp is told; `coda`, what Coda is answered here.
  fromCoda(message) {
    if (message.method === 'initialize' && record(message.params)) {
      this.asked.set(message.id, 'initialize');
      // Without native subagent sessions codex-acp drops a delegated thread's own events and only reports start and end;
      // without async tasks it does not say which commands it moved to the background.
      const capabilities = record(message.params.clientCapabilities) ? message.params.clientCapabilities : {};
      const meta = record(capabilities._meta) ? capabilities._meta : {};
      message = { ...message, params: { ...message.params, clientCapabilities: { ...capabilities, _meta: { ...meta, jetbrains: { air: AIR } } } } };
    } else if (message.method === '_coda/wait/stop' && 'id' in message) return this.stop(message);
    if (['session/new', 'session/load', 'session/resume'].includes(message.method) && record(message.params)) {
      let instructions;
      try { instructions = sessionInstructions(message.params.systemPrompt); }
      catch (error) { return { agent: [], coda: [{ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: error.message } }] }; }
      const { systemPrompt, ...params } = message.params, meta = record(params._meta) ? params._meta : {};
      message = { ...message, params: instructions ? { ...params, _meta: { ...meta, [INSTRUCTIONS]: instructions } } : params };
    }
    if (message.method === 'session/new') this.asked.set(message.id, 'session');
    else if (['session/load', 'session/resume'].includes(message.method) && string(message.params?.sessionId)) {
      // It is the root once it has opened (`answer`): one that did not leaves the session open before it as it was. The first a process
      // opens replaces none.
      this.asked.set(message.id, { opens: message.params.sessionId });
      this.root ??= message.params.sessionId;
    }
    else if (message.method === 'session/prompt') this.asked.set(message.id, { prompt: message.params.sessionId });
    return { agent: [message], coda: [] };
  }
  // A command is stopped through the session that keeps it, the root; a subagent by cancelling its session.
  stop({ id, params }) {
    const wait = this.waits.get(params?.waitId);
    if (wait?.stoppable && wait.asyncTaskId) {
      this.asked.set(id, 'stop');
      return { agent: [{ jsonrpc: '2.0', id, method: '_session/async_task/stop', params: { sessionId: this.root, asyncTaskId: wait.asyncTaskId } }], coda: [] };
    }
    if (wait?.stoppable) return { agent: [{ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: wait.subagentSessionId } }], coda: [{ jsonrpc: '2.0', id, result: {} }] };
    return { agent: [], coda: [{ jsonrpc: '2.0', id, error: { code: -32602, message: '没有可以停止的等待项' } }] };
  }
  // The Codex process is gone: answer every prompt still waiting with the error `message`, as a session that ended. A later answer of codex-acp's own to one of them (its pending requests failing
  // as the connection closes) is dropped. `used`: takes what a session used that no answer told (usage.mjs), null for none. With
  // no prompt to tell it, it is told in a report first told ended, which Coda counts and begins no wait of.
  fail(message, used = () => null) {
    const answers = [];
    for (const [id, asked] of this.asked) if (asked?.prompt) {
      answers.push(...this.finishSleeps(base(asked.prompt), 'failed'), { jsonrpc: '2.0', id, error: endedError(message, used(base(asked.prompt))) });
      this.asked.set(id, 'failed');
    }
    const usage = this.root && used(this.root);
    if (usage) answers.push({ jsonrpc: '2.0', method: '_coda/wait', params: { sessionId: this.root, waitId: `usage-${randomUUID()}`, state: 'done', usage } });
    return answers;
  }
  // What codex-acp says, as said to Coda.
  fromAgent(message) {
    if (!record(message)) return [];
    if ('id' in message && !('method' in message)) {
      if (this.asked.get(message.id) === 'failed') { this.asked.delete(message.id); return []; }
      const sessionId = this.asked.get(message.id)?.prompt;
      // Cancelling or failing a turn can skip the sleep's completed item. End its waits before ending the prompt.
      const finished = sessionId ? this.finishSleeps(base(sessionId), message.error ? 'failed' : message.result?.stopReason === 'cancelled' ? 'cancelled' : 'done') : [];
      return [...finished, this.answer(message)];
    }
    const rawSessionId = message.params?.sessionId;
    if (record(message.params) && string(message.params.sessionId)) {
      message = { ...message, params: { ...message.params, sessionId: base(message.params.sessionId) } };
    }
    if (message.method !== 'session/update' || !record(message.params?.update)) return [message];
    const { sessionId, update: u } = message.params;
    const said = params => [{ jsonrpc: '2.0', method: '_coda/wait', params: { sessionId, ...params } }];
    switch (u.sessionUpdate) {
      case 'session_info_update': {
        const sleep = u._meta?.coda?.sleep;
        if (!sleep) return [message];
        const waitId = `sleep:${sleep.id}`;
        if (sleep.state === 'waiting') {
          if (!this.sleeps.has(sessionId)) this.sleeps.set(sessionId, new Set());
          this.sleeps.get(sessionId).add(waitId);
          return said({ waitId, kind: 'task', state: 'waiting', title: sleepTitle(sleep.durationMs),
            detail: '等待结束后继续；发送消息并选择「立即插话」可提前继续。', stoppable: false });
        }
        if (!this.sleeps.get(sessionId)?.delete(waitId)) return [];
        if (!this.sleeps.get(sessionId).size) this.sleeps.delete(sessionId);
        return said({ waitId, state: 'done' });
      }
      case 'subagent_spawned': {
        if (!string(u.subagentSessionId)) return [];
        const stoppable = u.capabilities?.cancel === true;
        this.waits.set(u.subagentSessionId, { subagentSessionId: u.subagentSessionId, stoppable });
        this.activeSubagents.set(base(u.subagentSessionId), u.subagentSessionId);
        return said({ waitId: u.subagentSessionId, kind: 'subagent', state: 'waiting', title: cut(u.name, 500), detail: cut(u.task, 4000),
          childSessionId: base(u.subagentSessionId), stoppable });
      }
      case 'subagent_state_update': {
        if (!string(u.subagentSessionId) || !SUBAGENT_END[u.state]) return [];
        if (this.activeSubagents.get(base(u.subagentSessionId)) === u.subagentSessionId) this.activeSubagents.delete(base(u.subagentSessionId));
        return [
          // Only a subagent that completed lets go of the commands it left.
          ...(u.state === 'completed' ? this.release(`subagent:${u.subagentSessionId}`) : []),
          ...this.finishSleeps(base(u.subagentSessionId), SUBAGENT_END[u.state]),
          ...said({ waitId: u.subagentSessionId, state: SUBAGENT_END[u.state] }),
        ];
      }
      case 'async_task_spawned': {
        if (!string(u.asyncTaskId)) return [];
        const stoppable = u.canStop === true;
        // It belongs to the prompt of Coda's running in its session, else to the run of the native subagent whose session it is. Told outside both
        // (codex-acp finds its background commands after the turn), nothing awaits it.
        const prompt = this.active.get(sessionId), subagent = this.activeSubagents.get(sessionId) === rawSessionId ? rawSessionId : null;
        const owner = prompt ? `prompt:${prompt.id}` : subagent ? `subagent:${subagent}` : null, released = !owner;
        this.waits.set(u.asyncTaskId, { asyncTaskId: u.asyncTaskId, sessionId, stoppable, released, owner });
        return said({ waitId: u.asyncTaskId, kind: 'task', state: 'waiting', title: cut(u.name, 500), stoppable, ...(released ? { awaited: false } : {}),
          ...(string(u.toolCallId) ? { toolCallId: u.toolCallId } : {}) });
      }
      case 'async_task_state_update':
        // Only a command still open ends, once; as the input closes, whatever ends is cancelled.
        if (!TASK_END[u.state] || !this.waits.get(u.asyncTaskId)?.asyncTaskId) return [];
        this.waits.delete(u.asyncTaskId);
        return said({ waitId: u.asyncTaskId, state: this.stopping ? 'cancelled' : TASK_END[u.state] });
      case 'async_task_progress': return [];
      case 'tool_call':
        this.outputs.start(sessionId, u.toolCallId);
        if (CALL_END.has(u.status)) this.outputs.end(sessionId, u.toolCallId);
        return [message];
      case 'tool_call_update': {
        const update = this.output(sessionId, u);
        if (!update) return [];
        // That a call's command went to the background is told by its wait.
        if (record(update._meta?.jetbrains?.air?.asyncTasks)) {
          const { asyncTasks, ...air } = update._meta.jetbrains.air;
          update._meta = { ...update._meta, jetbrains: { ...update._meta.jetbrains, air } };
        }
        return [{ ...message, params: { ...message.params, update } }];
      }
    }
    return [message];
  }
  // An update of a call without the piece of output it carries, which joins what the call has printed; null when it said nothing
  // else. The call's end takes back the content that output stood in, for its full output (`rawOutput`) to be shown: also when
  // this process does not know of any said, as the session may have been closed and loaded since.
  output(sessionId, { _meta, ...update }) {
    const { terminal_output_delta: delta, ...meta } = _meta ?? {}, { toolCallId } = update;
    if (_meta && (!delta || Object.keys(meta).length)) update._meta = meta;
    if (CALL_END.has(update.status)) {
      const said = this.outputs.end(sessionId, toolCallId);
      return update.content === undefined && (said || string(update.rawOutput?.formatted_output)) ? { ...update, content: [] } : update;
    }
    if (delta && !this.stopping) this.outputs.append(sessionId, toolCallId, delta.data);
    return delta && Object.keys(update).length === 2 ? null : update;
  }
  finishSleeps(sessionId, state) {
    const pending = this.sleeps.get(sessionId) ?? [];
    this.sleeps.delete(sessionId);
    return [...pending].map(waitId => ({ jsonrpc: '2.0', method: '_coda/wait', params: { sessionId, waitId, state } }));
  }
  answer(message) {
    const asked = this.asked.get(message.id);
    if (!asked) return message;
    this.asked.delete(message.id);
    if (asked === 'stop') return { jsonrpc: '2.0', id: message.id, ...('error' in message ? { error: message.error } : { result: {} }) };
    if (asked.opens && !message.error) this.root = asked.opens;
    if (!record(message.result)) return message;
    if (asked === 'session' && string(message.result.sessionId)) this.root = message.result.sessionId;
    if (asked !== 'initialize') return message;
    // It reports its waits and takes Coda's session instructions; codex-acp itself declares steering (`_meta.steering`).
    const capabilities = record(message.result.agentCapabilities) ? message.result.agentCapabilities : {};
    const meta = record(capabilities._meta) ? capabilities._meta : {};
    const coda = { waits: {} };
    if (this.workspaceAccess) coda.workspaceAccess = this.workspaceAccess;
    const sessions = record(capabilities.sessionCapabilities) ? capabilities.sessionCapabilities : {};
    return { ...message, result: { ...message.result, ...(this.agentInfo ? { agentInfo: this.agentInfo } : {}),
      agentCapabilities: { ...capabilities, sessionCapabilities: { ...sessions, systemPrompt: {} }, _meta: { ...meta, coda } } } };
  }
}
const cut = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : undefined;
