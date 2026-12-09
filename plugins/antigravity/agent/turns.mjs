// The final upstream error and retry notices of `agy acp`, as one state machine for everything that relays agy's ACP: the entry (entry.mjs, the
// local session) and the friend runtime (friend-runtime.mjs: the Core isolated entry and the borrowed-friend stream). It is what entry.mjs says at
// 5, 8(a) and 8(b) of its head comment, on the messages that come out of agy:
//   - a one-line retry notice ("⚠ API error (attempt N): ...", retry.mjs) is not passed on;
//   - a one-line final error notice (failure.mjs) of a session with a prompt under way is held back; what comes of substance after it lets it
//     through, first and in order; the answer `end_turn` that follows drops it and becomes the error of the turn; any other answer lets it through
//     (a JSON-RPC error drops it);
//   - an `end_turn` after which nothing was said on ACP (no reply text, no tool that succeeded) is the error the transcript of the session
//     ends on, if it ends on one (background.mjs `finish`).
// The relay gives `background`, the Background it keeps for `_coda/wait`, or `home`, where agy keeps `.gemini` (undefined until the run has one):
// then Turns makes a Background of its own that only reads the transcript (`waits` false, `observe` never called: no timer, nothing sent).
// It never writes to stdout; what it says of itself goes to `warn(kind, text)`, kind `held`, `transcript` or `retry`.
import { Background } from './background.mjs';
import { META_UPDATES, failedError, serverNotice, terminalErrorNotice } from './failure.mjs';
import { retryNotice } from './retry.mjs';

const brief = text => String(text).replace(/\s+/g, ' ').trim().slice(0, 120);
const NOTES = {
  held: text => `Antigravity 答 end_turn，但这一轮以一条上游错误提示收尾，提示不转出，改作这一轮的错误：${brief(text)}`,
  transcript: text => `Antigravity 答 end_turn，但会话记录里这一轮最后一步是上游错误，改作这一轮的错误：${brief(text)}`,
  retry: text => `Antigravity 重试模型请求，提示不转出：${brief(text)}`,
};

export class Turns {
  constructor({ background = null, home = () => undefined, warn = (kind, text) => console.warn(NOTES[kind](text)) } = {}) {
    Object.assign(this, { home, warn });
    this.owned = !background; // the Background is this one's own, made when the run has a home, and ended with `clear`
    this.source = background;
    this.prompts = new Map(); // the prompts asked and not answered yet: request id -> session
    this.held = new Map(); // session -> { message, text }: the final error notice of a running prompt
  }

  // The Background, or null while there is no home; whatever goes wrong with reading the transcript is the turn's own business, not the relay's.
  attempt(sessionId, action) {
    if (typeof sessionId !== 'string' || (this.owned && (!/^[\w.-]{1,200}$/.test(sessionId) || sessionId.startsWith('.')))) return null;
    try {
      if (!this.source) {
        const home = this.home();
        if (typeof home !== 'string' || !home) return null;
        this.source = new Background({ home, waits: () => false, send: () => {} });
      }
      return action(this.source, sessionId);
    } catch { return null; }
  }

  // A prompt is about to be sent to agy (register before the write; `abandon` if the write fails). A notice a session's earlier prompt left held
  // is let go: the messages returned are to be passed on now.
  begin(id, sessionId) {
    const released = this.letGo(sessionId);
    this.attempt(sessionId, (background, session) => background.begin(session));
    this.prompts.set(id, sessionId);
    return released;
  }

  abandon(id) { this.prompts.delete(id); }

  // The session is closed or deleted: what it held is dropped.
  dropSession(sessionId) { this.held.delete(sessionId); }

  // The ids of the prompts agy has not answered.
  pendingIds() { return [...this.prompts.keys()]; }

  // The relay ended: nothing is told of a prompt that agy can no longer answer. A Background that was given stays the relay's.
  clear() {
    this.prompts.clear();
    this.held.clear();
    if (this.owned) { try { this.source?.closeAll(); } catch { /* nothing to end */ } this.source = null; }
  }

  // The held notice of a session, as a list of what is to be passed on (empty or the one message).
  letGo(sessionId) {
    const chunk = this.held.get(sessionId);
    if (!chunk) return [];
    this.held.delete(sessionId);
    this.attempt(sessionId, (background, session) => background.spoke(session));
    return [chunk.message];
  }

  // One message from agy: `before` are messages to pass on first, in order; `keep` is whether the message itself is passed on (it may have
  // been changed: the answer of a failed turn gains an error). The messages that are not passed on are the held chunk and the retry notices.
  screen(message) {
    const { method, params, id } = message;
    if (!method) {
      if (!this.prompts.has(id)) return { before: [], keep: true };
      const sessionId = this.prompts.get(id);
      const endTurn = !message.error && message.result?.stopReason === 'end_turn';
      const failure = this.attempt(sessionId, (background, session) => background.finish(session, endTurn));
      this.prompts.delete(id);
      const chunk = this.held.get(sessionId);
      this.held.delete(sessionId);
      const before = [];
      if (endTurn && chunk) {
        this.warn('held', chunk.text);
        delete message.result;
        message.error = failedError(chunk.text, { server: serverNotice(chunk.text) });
      } else if (chunk && !message.error) before.push(chunk.message);
      else if (failure) {
        this.warn('transcript', failure);
        delete message.result;
        message.error = failedError(failure);
      }
      return { before, keep: true };
    }
    const update = params?.update;
    const before = this.held.has(params?.sessionId) && !(method === 'session/update' && META_UPDATES.has(update?.sessionUpdate)) ? this.letGo(params.sessionId) : [];
    const terminal = terminalErrorNotice(message);
    if (terminal !== null && typeof params.sessionId === 'string' && [...this.prompts.values()].includes(params.sessionId)) {
      this.held.set(params.sessionId, { message, text: terminal });
      return { before, keep: false };
    }
    const notice = retryNotice(message);
    if (notice !== null) {
      this.warn('retry', notice);
      return { before, keep: false };
    }
    if (method === 'session/update' && (update?.sessionUpdate === 'agent_message_chunk' || (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) && update.status === 'completed')))
      this.attempt(params?.sessionId, (background, session) => background.spoke(session));
    return { before, keep: true };
  }
}
