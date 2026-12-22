// OpenCode 2.1.4 does not put shell lifecycle events on ACP. Its native plugin API does expose them; runtime/server.mjs
// forwards just those facts over a private local socket. A completed shell *tool call* only started the job. Keep the
// wait until its native completion notification has been handled, so Coda does not retire the process between turns. A
// notification delivered within the user's own turn needs no such wait: that turn keeps the process.
// The native events are not documented, so under a version where they go by other names its background commands would go
// untold; a command whose events do not come is reported failed on its own (below). Nothing is said of OpenCode's version.
// While a foreground command runs, the end of what it has printed is said as the content of its call (shell-output.mjs).
import { ShellOutputs } from './shell-output.mjs';

const record = x => x && typeof x === 'object' && !Array.isArray(x);
const id = x => typeof x === 'string' && x.length > 0 && x.length <= 180;
const shellId = x => id(x) && /^sh_[A-Za-z0-9]+$/.test(x);
const cut = (x, n) => typeof x === 'string' ? x.slice(0, n) : undefined;

export class OpenCodeShells {
  // `isChild(sessionId)`: a native child session, whose execution its own wait (children.mjs) reports.
  // `rootOf(sessionId)`: the root session of a child. `callId(sessionId, id)`: a tool call as ACP names it.
  // `stop(source, shellId)`: a promise of whether OpenCode confirmed it. `clock`, `read`: for ShellOutputs.
  constructor({ owns, isChild, rootOf, callId, say, interrupt, stop, clock, read }) {
    this.owns = owns; this.isChild = isChild; this.say = say; this.interrupt = interrupt; this.stop = stop;
    this.rootOf = rootOf; this.callId = callId;
    // The execution each session is in, as each observer (source) has seen it start: source → session → identity.
    this.executions = new WeakMap();
    this.shells = new Map(); this.inbox = new Map(); this.prompts = new Map();
    // The shell calls ACP has told of and not ended, each with whether output of it was said as it ran. A command whose call is not
    // among them has nothing said.
    this.calls = new Map();
    this.outputs = new ShellOutputs((id, text) => {
      const { session, toolCallId } = this.shells.get(id), call = JSON.stringify([session, toolCallId]);
      if (!this.calls.has(call)) return;
      this.calls.set(call, true);
      this.say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session,
        update: { sessionUpdate: 'tool_call_update', toolCallId, content: [{ type: 'content', content: { type: 'text', text } }] } } });
    }, { clock, read });
  }
  // Commands no longer shown as they run.
  quiet(which) { for (const shell of this.shells.values()) if (which(shell)) this.outputs.stop(shell); }
  fromCoda(message) {
    const { sessionId } = message.params ?? {};
    if (message.method === 'session/cancel') this.quiet(shell => shell.session === sessionId);
    // A closed root's children go on running in OpenCode, but nobody sees them.
    if (message.method === 'session/close') this.quiet(shell => shell.session === sessionId || this.rootOf(shell.session) === sessionId);
    if (message.method === 'session/prompt' && 'id' in message)
      this.prompts.set(message.id, message.params?.sessionId);
    if (message.method === 'session/cancel' && ![...this.prompts.values()].includes(message.params?.sessionId)
      && [...this.shells.values()].some(s => s.session === message.params?.sessionId && s.delivered && !s.handled && !s.ended)) {
      // ACP cancel only interrupts an ACP prompt. Use the native plugin API for this autonomous execution;
      // ACP session/close would also detach the root and make the next user prompt fail.
      const shell = [...this.shells.values()].find(s => s.session === message.params.sessionId && s.delivered && !s.handled && !s.ended);
      this.interrupt(shell.source, shell.session);
      return true;
    }
    return false;
  }
  // `_coda/wait/stop` of a background command; any other message is not taken. OpenCode stops whatever job it is given, so
  // that the command is the asking session's is checked here.
  stopFromCoda(message) {
    const { sessionId, waitId } = message.params ?? {};
    if (message.method !== '_coda/wait/stop' || !('id' in message) || typeof waitId !== 'string' || !waitId.startsWith('shell:')) return false;
    const refuse = (code, text) => this.say({ jsonrpc: '2.0', id: message.id, error: { code, message: text } });
    const shell = this.shells.get(waitId.slice('shell:'.length));
    if (!shell?.stoppable || shell.session !== sessionId || (shell.status !== 'running' && !shell.stopping)) {
      refuse(-32602, '没有可以停止的后台命令');
      return true;
    }
    // Asked again, it is the same stop; one that failed can be tried anew.
    shell.stopping ??= this.stop(shell.source, shell.id);
    void shell.stopping.then(stopped => {
      if (stopped) { this.say({ jsonrpc: '2.0', id: message.id, result: {} }); return; }
      shell.stopping = undefined;
      refuse(-32603, 'OpenCode 没有确认停止这条后台命令');
    });
    return true;
  }
  // What OpenCode says, as said to Coda. The end of a call carries its own content in 2.4.3; one that carried none would leave
  // what was said as it ran standing, so that is taken back for `rawOutput` to be shown.
  fromAgent(message) {
    if ('id' in message && !message.method) {
      const session = this.prompts.get(message.id);
      this.prompts.delete(message.id);
      for (const shell of this.shells.values()) if (shell.session === session) this.handling(shell);
    }
    const u = message.method === 'session/update' ? message.params?.update : null;
    const call = JSON.stringify([message.params?.sessionId, u?.toolCallId]);
    if (u?.sessionUpdate === 'tool_call' && ['shell', 'bash'].includes(u.name)) this.calls.set(call, false);
    const meta = u?.rawOutput?.metadata;
    const isShell = this.calls.has(call);
    if (['completed', 'failed'].includes(u?.status)) {
      this.quiet(shell => shell.session === message.params.sessionId && shell.toolCallId === u.toolCallId);
      if (this.calls.get(call) && u.content === undefined) message = { ...message, params: { ...message.params, update: { ...u, content: [] } } };
      this.calls.delete(call);
    }
    if (u?.sessionUpdate !== 'tool_call_update' || meta?.status !== 'running' || !shellId(meta.shellID)
      || !isShell || !this.owns(message.params.sessionId)) return message;
    const shell = this.shells.get(meta.shellID);
    if (shell?.registered) return message;
    // Native plugin activation may be refused by the machine's OpenCode policy. The ACP result still proves that a
    // background shell was launched; show the missing observation instead of silently declaring it completed.
    const failed = { id: meta.shellID, session: message.params.sessionId, registered: true, ended: true };
    this.shells.set(failed.id, failed);
    this.report(failed, { kind: 'task', state: 'waiting', title: '后台命令', toolCallId: u.toolCallId, stoppable: false });
    this.report(failed, { state: 'failed', detail: 'OpenCode 未建立后台命令事件连接，命令结果未确认' });
    return message;
  }
  report(shell, fields) {
    this.say({ jsonrpc: '2.0', method: '_coda/wait', params: {
      sessionId: shell.session, waitId: `shell:${shell.id}`, ...fields,
    } });
  }
  handling(shell) {
    if (!shell.registered || !shell.delivered || shell.handled || shell.ended || shell.handling
      || [...this.prompts.values()].includes(shell.session)) return;
    shell.handling = true;
    this.report(shell, { state: 'handling' });
  }
  event(event, source) {
    if (!record(event) || !record(event.data)) return;
    const d = event.data;
    if (event.type === 'shell.created') {
      const info = d.info;
      if (!record(info) || !shellId(info.id) || !this.owns(info.metadata?.sessionID) || this.shells.has(info.id)) return;
      const { sessionID: session, callID } = info.metadata;
      const shell = { id: info.id, session, source, command: cut(info.command, 4000), outputFile: cut(info.file, 4000), status: 'running',
        toolCallId: id(callID) ? this.callId(session, callID) : undefined };
      this.shells.set(shell.id, shell);
      if (shell.outputFile && shell.toolCallId) this.outputs.watch(shell);
      return;
    }
    if (event.type === 'shell.exited') {
      const shell = this.shells.get(d.id);
      if (!shell || shell.source !== source || shell.ended || !['exited', 'timeout', 'killed'].includes(d.status)) return;
      this.outputs.stop(shell);
      shell.status = d.status; shell.exit = d.exit;
      // The notifier also records the exit/signal; an exited shell is not necessarily a successful command.
      shell.result = d.status === 'killed' ? 'cancelled' : d.status === 'exited' && d.exit === 0 ? 'done' : 'failed';
      shell.detail = d.status === 'timeout' ? '命令超时' : d.status === 'killed' ? '命令已被停止'
        : Number.isFinite(d.exit) ? `退出码 ${d.exit}` : '命令退出，未报告退出码';
      this.settle(shell);
      return;
    }
    if (!this.owns(d.sessionID)) return;
    if (!this.executions.has(source)) this.executions.set(source, new Map());
    const executions = this.executions.get(source);
    if (event.type === 'session.execution.started') {
      executions.set(d.sessionID, {});
    } else if (event.type === 'session.inbox.enqueued') {
      const meta = d.item?.type === 'synthetic' ? d.item.payload?.metadata : null;
      const shell = meta?.source === 'shell' ? this.shells.get(meta.shellID) : null;
      if (shell && shell.source === source && shell.session === d.sessionID && id(d.inboxID) && !shell.ended) {
        this.inbox.set(d.inboxID, shell);
        shell.notification = d.inboxID;
        shell.enqueuedIn = executions.get(d.sessionID);
      }
    } else if (event.type === 'session.inbox.delivered' || event.type === 'session.inbox.cancelled') {
      const shell = this.inbox.get(d.inboxID);
      if (!shell || shell.source !== source || shell.session !== d.sessionID || shell.ended) return;
      shell.delivered = event.type === 'session.inbox.delivered';
      // Enqueued and delivered within one execution, it joined a turn already under way; an execution the notification
      // itself woke starts after the enqueueing. The prompt or the child's own wait then keeps the process, so the
      // command's is over. An unanswered prompt alone does not tell: its answer may just be late.
      const joined = shell.enqueuedIn && shell.enqueuedIn === executions.get(d.sessionID)
        && (this.isChild(d.sessionID) || [...this.prompts.values()].includes(d.sessionID));
      shell.handled ||= !shell.delivered || joined;
      this.handling(shell);
      this.settle(shell);
    } else if (['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'].includes(event.type)) {
      executions.delete(d.sessionID);
      const interrupted = event.type === 'session.execution.interrupted';
      for (const shell of this.shells.values()) if (shell.session === d.sessionID && shell.source === source && !shell.handled) {
        // Interrupted, OpenCode leaves an undelivered notification for the next user message: nothing handles it till then.
        if (!shell.delivered && !(interrupted && shell.notification)) continue;
        shell.handled = true;
        if (event.type === 'session.execution.failed') {
          shell.handlingError = `OpenCode 处理命令结果失败：${cut(d.error?.message, 3000) || '未知错误'}`;
        }
        if (interrupted && shell.delivered) shell.handlingNote = 'OpenCode 已停止处理命令结果';
        this.settle(shell);
      }
    }
    this.prune();
  }
  register(message, source) {
    const shell = this.shells.get(message.shellId);
    if (!shell || shell.source !== source || shell.session !== message.sessionId || !this.owns(shell.session)
      || !id(message.toolCallId)) return false;
    if (shell.registered) return true;
    // In the background: its task has the output file.
    this.outputs.stop(shell);
    shell.registered = true; shell.stoppable = message.stoppable === true;
    this.report(shell, { kind: 'task', state: 'waiting', title: cut(shell.command, 500) || '后台命令',
      detail: shell.command, outputFile: shell.outputFile, toolCallId: message.toolCallId, stoppable: shell.stoppable });
    this.handling(shell);
    this.settle(shell);
    return true;
  }
  settle(shell) {
    if (!shell.registered || shell.ended || !shell.result || !shell.handled) return;
    shell.ended = true;
    this.report(shell, { state: shell.handlingError ? 'failed' : shell.result,
      detail: [shell.detail, shell.handlingError, shell.handlingNote].filter(Boolean).join('；') });
    if (shell.notification) this.inbox.delete(shell.notification);
  }
  disconnected(source) {
    for (const [key, shell] of this.shells) if (shell.source === source) {
      this.outputs.stop(shell);
      if (shell.registered && !shell.ended)
        this.report(shell, { state: 'failed', detail: 'OpenCode 后台命令事件连接已断开，结果未确认' });
      if (shell.notification) this.inbox.delete(shell.notification);
      this.shells.delete(key);
    }
  }
  prune() {
    // Foreground shells have no waits. Retain a bounded tail for an extremely fast background command whose native
    // exit/notification precedes the tool's after hook; active or registered unfinished work is never evicted.
    const old = [...this.shells.values()].filter(s => s.ended || (!s.registered && s.status !== 'running'));
    for (const s of old.slice(0, -256)) {
      this.shells.delete(s.id);
      if (s.notification) this.inbox.delete(s.notification);
    }
  }
}
