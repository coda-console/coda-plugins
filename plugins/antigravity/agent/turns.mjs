// The ordinary and packaged entries share handling of upstream errors and retry notices.
//   - a one-line retry notice ("⚠ API error (attempt N): ...", retry.mjs) is not passed on;
//   - a one-line final error notice (failure.mjs) of a session with a prompt under way is held back; what comes of substance after it lets it
//     through, first and in order; the answer `end_turn` that follows drops it and becomes the error of the turn; any other answer lets it through
//     (a JSON-RPC error drops it);
//   - an `end_turn` after which nothing was said on ACP (no reply text, no tool that succeeded) is the error the transcript of the session
//     ends on, if it ends on one (background.mjs `finish`);
//   - an `end_turn` whose last visible output is a text that stops at a colon is not passed on: agy is asked once, with a prompt of this
//     module's own, to go on (`goOn`), and the answer of that prompt becomes the one of Coda's (`conclude`). Only for a relay that gives `input`.
// The relay gives `background`, the Background it keeps for `_coda/wait`, or `home`, where agy keeps `.gemini` (undefined until the run has one):
// then Turns makes a Background of its own that only reads the transcript (`waits` false, `observe` never called: no timer, nothing sent).
// `input` gives the stream to agy, or null when nothing can be asked of it any more; the relay then tells `heard` what Coda says.
// What agy tells a prompt has used so far is kept with the prompt (usage.mjs): its answer's `usage` is parted by time where the turn went over ten
// minutes' end, and `unsaid` reads what of a session no written answer has told yet, `changed` called as that grows.
// It never writes to stdout; what it says of itself goes to `warn(kind, text)`, a kind of NOTES.
import { randomUUID } from 'node:crypto';
import { Background } from './background.mjs';
import { META_UPDATES, failedError, serverNotice, terminalErrorNotice } from './failure.mjs';
import { retryNotice } from './retry.mjs';
import { PromptCounts, carries, joined, some, sum, timed, usageReport, withUsage } from './usage.mjs';

const brief = text => String(text).replace(/\s+/g, ' ').trim().slice(0, 120);
const NOTES = {
  held: text => `Antigravity 答 end_turn，但这一轮以一条上游错误提示收尾，提示不转出，改作这一轮的错误：${brief(text)}`,
  transcript: text => `Antigravity 答 end_turn，但会话记录里这一轮最后一步是上游错误，改作这一轮的错误：${brief(text)}`,
  retry: text => `Antigravity 重试模型请求，提示不转出：${brief(text)}`,
  goOn: () => 'Antigravity 的回复停在冒号就答 end_turn，已自动请它接着写完',
  goOnFailed: text => `Antigravity 接着写时出错，这一轮按原来的回答结束：${brief(text)}`,
};

// A text that stops at a colon, whatever blanks and Markdown emphasis close it. A code span or block that ends in one is no such text.
const COLON = /[:：][\s*_~]*$/;
const GO_ON = '（这条消息由 Coda 自动发出，不是用户说的。）你上一条回复停在冒号就结束了，后面的内容没有发出来。请直接接着写完，不要重复已经写过的内容。'
  + '如果是要用户选择，请用提问工具；用不了提问工具，就把问题和选项写成文字。';

// The requests whose answer lists a session's options, the model Coda has it on among them (modelOf).
const OPTIONS = ['session/new', 'session/load', 'session/resume', 'session/set_config_option'];
const modelOf = value => (Array.isArray(value?.configOptions) ? value.configOptions.find(option => option?.category === 'model')?.currentValue : undefined) ?? value?.models?.currentModelId;

export class Turns {
  constructor({ background = null, home = () => undefined, input = () => null, warn = (kind, text) => console.warn(NOTES[kind](text)), changed = () => {}, now = Date.now, lent = true } = {}) {
    Object.assign(this, { home, input, warn, changed, now, lent });
    this.owned = !background; // the Background is this one's own, made when the run has a home, and ended with `clear`
    this.source = background;
    // The prompts asked and not answered yet: request id -> { id, sessionId, tail, stopped, first, counts, before }. `id` is Coda's, also of a prompt to go on;
    // `tail` the end of the text it said last; `stopped` whether Coda stopped it; `first` the result agy gave before it was asked to go on;
    // `counts` what it has used as agy tells it, `before` when what `first` tells was used (usage.mjs cells).
    this.prompts = new Map();
    this.asks = new Set(); // the ids of agy's requests not answered yet
    this.tools = new Map(); // session -> { calls, agents }: the tool calls not ended, and whether a sub-agent was started
    this.held = new Map(); // session -> { message, text }: the final error notice of a running prompt
    this.opens = new Map(); // request id -> session (undefined for a new one): the requests of Coda's whose answer says the model (OPTIONS)
    this.models = new Map(); // session -> the model Coda has it on
    this.answered = new Map(); // session -> [{ total, cells }]: what answers and reports not written to Coda yet tell, in order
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
    this.prompts.set(id, { id, sessionId, tail: '', stopped: false, first: null, counts: new PromptCounts(), before: new Map() });
    return released;
  }

  abandon(id) { this.prompts.delete(id); }

  // The session is closed or deleted: what it held is dropped.
  dropSession(sessionId) { this.held.delete(sessionId); this.tools.delete(sessionId); this.models.delete(sessionId); }

  // Coda's ids of the prompts agy has not answered.
  pendingIds() { return [...this.prompts.values()].map(turn => turn.id); }

  running(sessionId) { return [...this.prompts.values()].filter(turn => turn.sessionId === sessionId); }

  // A message for agy: Coda's, or an answer the relay gives in its place.
  heard({ method, params, id }) {
    if (!method) this.asks.delete(id);
    else if (OPTIONS.includes(method)) this.opens.set(id, params?.sessionId);
    else if (['session/cancel', 'session/close', 'session/delete'].includes(method)) for (const turn of this.running(params?.sessionId)) turn.stopped = true;
  }

  // Whether agy was asked to go on with `turn`, which it answered with `result`. Not one stopped, already gone on with, that the transcript
  // has end on an error (passed on as it is when the turn said something, background.mjs `finish`), or with anything
  // of the session still open: another prompt, a request of agy's, a tool call (a command in the background keeps its own open until it has ended), a sub-agent.
  goOn({ id, sessionId, tail, stopped, first, counts }, result) {
    if (first || stopped || !COLON.test(tail) || this.asks.size || this.running(sessionId).length) return false;
    if (this.attempt(sessionId, (background, session) => background.failed(session))) return false;
    const tools = this.tools.get(sessionId);
    // Without the files of the session, a sub-agent once started cannot be told to have ended.
    if ([...tools?.calls ?? []].some(call => !this.attempt(sessionId, (background, session) => background.over(session, call)))
      || (this.attempt(sessionId, (background, session) => background.busy(session)) ?? tools?.agents)) return false;
    const input = this.input();
    if (!input) return false;
    const own = `coda-antigravity-go-on-${randomUUID()}`;
    this.begin(own, sessionId);
    Object.assign(this.prompts.get(own), { id, first: result, before: result.usage ? counts.cells(result.usage) : new Map() });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: own, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: GO_ON }] } })}\n`);
    this.warn('goOn');
    return true;
  }

  // The answer to a prompt to go on becomes the one of Coda's prompt: an error leaves the first answer as it was. What both have is the
  // later one's, their `usage` added up and their `_meta` merged key by key. What the one that failed used is added too, but not where the
  // session may be a lent one (`lent`): an answer is what that is settled by, so it is told `apart`. `own` as for `tell`, which is given
  // what is returned.
  conclude({ id, first, stopped, counts }, message, own) {
    const { error, result } = message, spent = !error ? own : this.lent ? undefined : own ?? counts.total;
    if (error) this.warn('goOnFailed', error.message);
    delete message.error;
    const usage = sum(first.usage, spent), _meta = first._meta && result?._meta ? { ...first._meta, ...result._meta } : undefined;
    Object.assign(message, { id, result: { ...first, ...result, ...(usage && { usage }), ...(_meta && { _meta }), ...(stopped && { stopReason: 'cancelled' }) } });
    return spent;
  }

  // What the prompt to go on `turn` used, where `message`, its answer, is an error and the answer to Coda's is not to have it: a report of
  // its own, to be told before that answer. `_coda/wait` is counted, and nothing lent is settled by it.
  apart(turn, message, own) {
    const usage = this.lent && message.error ? this.spent(turn, own) : null;
    return usage ? [usageReport(turn.sessionId, usage)] : [];
  }

  // What the answer to Coda's prompt says was used is told with when, and an error with what was used before it. `own`: what agy's last
  // answer alone said, none where it said nothing. Returned is what is to be told before the answer: what its error cannot carry.
  tell(turn, message, own) {
    const { sessionId, counts, before } = turn, { error, result } = message;
    if (error) {
      const usage = this.spent(turn, own);
      if (!usage) return [];
      if (!carries(error)) return [usageReport(sessionId, usage)];
      message.error = withUsage(error, usage);
    } else if (result?.usage) result.usage = this.handing(sessionId, result.usage, own ? joined(before, counts.cells(own)) : before);
    return [];
  }

  // `usage` as it is handed over, with when it was used (`cells`); kept until it is written (`settled`).
  handing(sessionId, usage, cells) {
    this.answered.set(sessionId, [...this.answered.get(sessionId) ?? [], { total: usage, cells }]);
    return timed(usage, cells, this.models.get(sessionId), this.now());
  }

  // What a prompt that ends with no result used: as agy's answer said (`own`), else as it told; null for nothing.
  spent({ sessionId, counts }, own) {
    const usage = own ?? counts.total;
    return some(usage) ? this.handing(sessionId, usage, counts.cells(usage)) : null;
  }

  // agy ended with the prompt `id` unanswered: the answer that it did, `error`. Of one that is to have no answer (`unanswered`), the
  // reports of what each used.
  lost(id, error) {
    const turn = this.prompts.get(id), message = { jsonrpc: '2.0', id, error };
    this.prompts.delete(id);
    this.tell(turn, message);
    return message;
  }

  unanswered() {
    return [...this.prompts].flatMap(([id, turn]) => {
      this.prompts.delete(id);
      const usage = this.spent(turn);
      return usage ? [usageReport(turn.sessionId, usage)] : [];
    });
  }

  // An answer of the session is written; `report`: a report with usage is, and an answer to come after it may tell more.
  settled(sessionId, report = false) { if (report) this.answered.get(sessionId)?.shift(); else this.answered.delete(sessionId); }

  // What of the session agy has told was used and no answer written to Coda tells, as its answer would tell it now; null for none.
  unsaid(sessionId) {
    let total = null, cells = new Map();
    for (const given of this.answered.get(sessionId) ?? []) { total = sum(total, given.total); cells = joined(cells, given.cells); }
    for (const { first, counts, before } of this.running(sessionId)) {
      if (!counts.total && !first) continue;
      total = sum(sum(total, first?.usage), counts.total); cells = joined(joined(cells, before), counts.cells());
    }
    return total && cells.size ? timed(total, cells, this.models.get(sessionId), this.now()) : null;
  }

  // agy ended: the answers of the prompts it was going on with, which it had answered before, each after what is told `apart`. A notice
  // such a prompt left held is dropped.
  settle() {
    return [...this.prompts].filter(([, turn]) => turn.first).flatMap(([own, turn]) => {
      this.prompts.delete(own); this.held.delete(turn.sessionId);
      const message = { jsonrpc: '2.0', error: { message: 'agy 已退出' } }, before = this.apart(turn, message);
      this.tell(turn, message, this.conclude(turn, message));
      return [...before, message];
    });
  }

  // The relay ended: nothing is told of a prompt that agy can no longer answer. A Background that was given stays the relay's.
  clear() {
    this.prompts.clear();
    this.held.clear();
    this.asks.clear();
    this.tools.clear();
    this.opens.clear();
    this.answered.clear();
    if (this.owned) { try { this.source?.closeAll(); } catch { /* nothing to end */ } this.source = null; }
  }

  // The model Coda has the session on, where `value` lists its options.
  learn(sessionId, value) {
    const model = modelOf(value);
    if (sessionId && typeof model === 'string') this.models.set(sessionId, model);
  }

  // The held notice of a session, as a list of what is to be passed on (empty or the one message).
  letGo(sessionId) {
    const chunk = this.held.get(sessionId);
    if (!chunk) return [];
    this.held.delete(sessionId);
    for (const turn of this.running(sessionId)) turn.tail = '';
    this.attempt(sessionId, (background, session) => background.spoke(session));
    return [chunk.message];
  }

  // One message from agy: `before` are messages to pass on first, in order; `keep` is whether the message itself is passed on (it may have
  // been changed: the answer of a failed turn gains an error, that of a prompt to go on is Coda's prompt's). The messages that are not passed
  // on are the held chunk, the retry notices and the answer agy is asked to go on after.
  screen(message) {
    const { method, params, id } = message;
    if (!method) {
      if (this.opens.has(id)) {
        this.learn(this.opens.get(id) ?? message.result?.sessionId, message.result);
        this.opens.delete(id);
      }
      if (!this.prompts.has(id)) return { before: [], keep: true };
      const turn = this.prompts.get(id), { sessionId } = turn;
      let own = message.result?.usage; // of a turn that failed too, which agy answers as one that ended well
      const endTurn = !message.error && message.result?.stopReason === 'end_turn';
      // An error the turn ended on after it said something is only told of a prompt to go on, which ends as if it had not been asked.
      const failure = this.attempt(sessionId, (background, session) => background.finish(session, endTurn) ?? (turn.first && background.failed(session)));
      this.prompts.delete(id);
      const chunk = this.held.get(sessionId);
      this.held.delete(sessionId);
      const before = [];
      if (endTurn && chunk) {
        if (!turn.first) this.warn('held', chunk.text);
        delete message.result;
        message.error = failedError(chunk.text, { server: serverNotice(chunk.text) });
      } else if (chunk && !message.error) before.push(chunk.message);
      else if (failure) {
        if (!turn.first) this.warn('transcript', failure);
        delete message.result;
        message.error = failedError(failure);
      }
      if (turn.first) { before.push(...this.apart(turn, message, own)); own = this.conclude(turn, message, own); }
      else if (endTurn && message.result && this.goOn(turn, message.result)) return { before, keep: false };
      before.push(...this.tell(turn, message, own));
      return { before, keep: true };
    }
    if (id !== undefined) this.asks.add(id);
    const update = params?.update;
    if (method === 'session/update' && update?.sessionUpdate === 'config_option_update') this.learn(params.sessionId, update);
    // agy runs a session's prompts one after another: what is used is the first one's.
    if (method === 'session/update' && update?.sessionUpdate === 'usage_update'
      && this.running(params.sessionId)[0]?.counts.told(update._meta?.antigravity?.turnUsage, this.now())) this.changed(params.sessionId);
    const before = this.held.has(params?.sessionId) && !(method === 'session/update' && META_UPDATES.has(update?.sessionUpdate)) ? this.letGo(params.sessionId) : [];
    const terminal = terminalErrorNotice(message);
    if (terminal !== null && typeof params.sessionId === 'string' && this.running(params.sessionId).length) {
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
    this.follow(method, params);
    return { before, keep: true };
  }

  // What agy said that is passed on: the end of the text of the session's prompt, dropped by anything else that shows, and its tool calls.
  follow(method, params) {
    const { sessionId, update } = params ?? {};
    const kind = method === 'session/update' ? update?.sessionUpdate : null;
    if (META_UPDATES.has(kind) || kind === 'agent_thought_chunk') return;
    const text = kind === 'agent_message_chunk' ? update.content?.text : null;
    for (const turn of this.running(sessionId)) turn.tail = typeof text === 'string' ? (turn.tail + text).slice(-200) : '';
    if (!['tool_call', 'tool_call_update'].includes(kind)) return;
    if (!this.tools.has(sessionId)) this.tools.set(sessionId, { calls: new Set(), agents: false });
    const tools = this.tools.get(sessionId);
    if (update.name === 'invoke_subagent') tools.agents = true;
    if (['completed', 'failed'].includes(update.status)) tools.calls.delete(update.toolCallId);
    else if (update.status) tools.calls.add(update.toolCallId);
  }
}
