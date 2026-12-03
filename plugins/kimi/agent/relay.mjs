import { kimiDisplayNames } from './display.mjs';
// Between Coda and `kimi acp`, a message at a time: everything passes as said, in order, and what Kimi keeps going beside a
// turn, read from its files (observe.mjs), is told to Coda as waits (waits.mjs). Its files are read once the session is
// known, again whenever they change, at most once every `every`, and before Kimi's answer to a prompt is passed on, so
// that what that turn took up is not left as if Kimi still had it to handle. A message Kimi sends outside a prompt while
// nothing is handled may begin a turn of its own: it waits for a look too, so that what Kimi handles there is told first.
// The turns Kimi's ACP does not tell, its goal's and those of prompts it queued behind them, are told from its files too
// (turns.mjs): an answer Kimi gave at once to a prompt in which it said nothing waits for that look, and is held if Kimi
// has not run the prompt yet.
// Nothing waits on a look longer than `hold`, but a successful prompt's answer: it carries what its turn's steps used
// (`usage.record` of its user turn on the wire, summed; usage.mjs), read by that same look, and so it waits for its look
// to end — one receipt, however slow the look. CODA_DISABLE_RUNTIME_PATCHES=kimi leaves a plain relay. A known quota error in
// a prompt's answer is classified at this boundary (errors.mjs), without retrying or changing other errors; an `end_turn`
// Kimi gave to a prompt whose turn its files say failed is passed on as that failure, and so is a -32000 to a prompt whose turn its files
// say ended on a lost login (`auth.login_required`). A Kimi of the version checked whose files are not laid out as understood
// is relayed as it would be anyway, but said so once a session and way, to a Coda that takes it (`_coda/unrecognized`,
// docs/agent-protocol.md「没适配的东西」): the user is told what goes unseen. So is another version of Kimi, whose files are not
// read at all: it is told what that costs, as the others are: the tasks, subagents and crons are not shown, and a turn that failed may show as one that went well.
import { classifyKimiError, failedAnswer } from './errors.mjs';
import { withUsage } from './usage.mjs';
import { SUPPORTED, kimiSession } from './observe.mjs';
import { KimiWaits } from './waits.mjs';
import { KimiTurns } from './turns.mjs';

const record = value => value && typeof value === 'object' && !Array.isArray(value);
// What Kimi says in a turn, as opposed to what it says of the session.
const SAID = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);
// Each way Kimi's files are not read as understood (observe.mjs), by the name it is told by: the sentence said of it, given Kimi's version.
const unseen = (version, why) => `Kimi ${version ?? '（版本未知）'}：${why}（核对过的是 ${SUPPORTED}），后台任务、子 Agent、定时看不见，失败的一轮可能显示成成功`;
const UNREAD = {
  'files:version': version => unseen(version, '版本不是核对过的，不读它的会话文件'),
  'files:state.version': version => unseen(version, '会话的 state.json 版本对不上'),
  'files:wire.protocol_version': version => unseen(version, '主 Agent 的 wire 协议版本对不上'),
  'files:layout': version => unseen(version, '会话文件的布局对不上'),
};

export class KimiRelay {
  // `say`: a message to Coda; `tell`: one to Kimi.
  constructor({ say, tell, env = process.env, startedAt = Date.now(), every = 2_000, hold = 500, session = kimiSession }) {
    this.say = say; this.tell = tell; this.env = env; this.startedAt = startedAt; this.every = every; this.hold = hold; this.makeSession = session;
    this.plain = (env.CODA_DISABLE_RUNTIME_PATCHES ?? '').split(',').map(s => s.trim()).includes('kimi');
    // Coda's requests whose answers are read here, by id; the prompts going, each with when it was sent and its own
    // count in the order Coda sent them — a turn one prompt keeps is never mistaken for another's by that count
    // (turns.mjs) — whether Kimi said nothing in it yet and how many times Coda had stopped the session when it went;
    // how many times Coda stopped the session — an answer a stop reaches before, or one that waits a stop out, answers
    // on it (fromAgent); and the prompts whose answers Coda has not been given yet, by count: when each was sent
    // (turns.mjs).
    this.asked = new Map(); this.prompts = new Set(); this.sent = new Map(); this.stops = 0; this.pending = new Map(); this.seq = 0;
    // Whether Coda takes what is not understood, and what it was told, by session and name.
    this.taken = false; this.told = new Set();
    this.version = null; this.session = null; this.waits = null; this.turns = null; this.content = [];
    // What Kimi said, passed on in order behind any message that waits for a look.
    this.queue = Promise.resolve();
    this.looking = null; this.again = false; this.lookedAt = -Infinity; this.timer = null; this.watching = null; this.closed = false;
  }
  fromCoda(message) {
    if (!this.plain && 'id' in message && typeof message.method === 'string') {
      if (message.method === 'initialize') {
        this.asked.set(message.id, { initialize: true });
        this.taken = record(message.params?.clientCapabilities?._meta?.coda?.unrecognized);
      } else if (['session/new', 'session/load'].includes(message.method)) this.asked.set(message.id, { cwd: message.params?.cwd, sessionId: message.params?.sessionId });
      else if (message.method === 'session/prompt') {
        // When the prompt was sent, and its count in the order Coda sent them — the count its own, so a turn one
        // prompt keeps is never mistaken for another's by it (turns.mjs).
        const at = Date.now(), seq = ++this.seq;
        this.asked.set(message.id, { prompt: true }); this.prompts.add(message.id);
        this.sent.set(message.id, { at, seq, quiet: true, stops: this.stops }); this.pending.set(seq, at);
      }
    }
    this.tell(message);
    // Coda stopped the session: the prompts Kimi has not run are answered as stopped, and an answer that is waiting on
    // its look answers on the stop too (fromAgent).
    if (message.method === 'session/cancel') {
      this.stops++;
      if (this.turns) for (const answer of this.turns.cancel()) {
        this.prompts.delete(answer.id);
        this.queue = this.queue.then(() => this.say(answer));
      }
    }
  }
  fromAgent(message) {
    if (!record(message)) return;
    message = kimiDisplayNames(message);
    const answer = 'id' in message && !('method' in message), asked = answer ? this.asked.get(message.id) : undefined;
    if (asked) this.asked.delete(message.id);
    if (asked?.initialize && record(message.result)) {
      this.version = message.result.agentInfo?.version ?? null;
      // It reports its waits, for the version whose files are understood.
      if (this.version === SUPPORTED) {
        const capabilities = record(message.result.agentCapabilities) ? message.result.agentCapabilities : {};
        const meta = record(capabilities._meta) ? capabilities._meta : {};
        message = { ...message, result: { ...message.result, agentCapabilities: { ...capabilities, _meta: { ...meta, coda: { waits: {} } } } } };
      }
    }
    const sent = asked?.prompt ? this.sent.get(message.id) : undefined;
    if (asked?.prompt) { this.prompts.delete(message.id); this.sent.delete(message.id); message = classifyKimiError(message); }
    else if (message.method === 'session/update' && SAID.has(message.params?.update?.sessionUpdate)) for (const going of this.sent.values()) going.quiet = false;
    const waiting = asked?.prompt || (!answer && !this.prompts.size && this.waits && !this.waits.handling && Date.now() >= this.lookedAt + this.every);
    // A successful prompt's answer waits for its look to end, however long that takes: what its turn used is told with
    // it, or not at all, and the answer is one receipt only. An answer that failed keeps the bounded wait.
    const whole = Boolean(asked?.prompt) && !('error' in message) && record(message.result);
    // Whether Coda stopped the session since this prompt was sent — a stop may reach here before the prompt's own
    // receipt does, or while that receipt waits on its look: a prompt still queued is answered on it as stopped
    // instead, once its look has said which it is.
    const stops = sent?.stops ?? this.stops;
    this.queue = this.queue.then(async () => {
      if (waiting) await this.look({ fresh: !!asked?.prompt, whole: waiting && whole });
      // Coda stopped the session after this prompt was sent — before its receipt reached here, or while it waited on
      // its look: a prompt Kimi still has queued is answered as stopped now, once — the turn that may still run it is
      // nobody's (turns.mjs stopped) — while one whose turn already ended is passed on as Kimi answered it, with what
      // that turn used.
      if (sent && this.stops > stops && sent.quiet && message.result?.stopReason === 'end_turn' && this.turns?.queued(sent.at, sent.seq)) {
        this.turns.stopped(sent.at, sent.seq);
        this.pending.delete(sent.seq);
        this.say({ ...message, result: { ...message.result, stopReason: 'cancelled' } });
        return;
      }
      if (sent?.quiet && message.result?.stopReason === 'end_turn' && this.turns?.hold(sent.at, sent.seq, message)) { this.prompts.add(message.id); this.pending.delete(sent.seq); return; }
      // Kimi's ACP also rejects a prompt whose turn ended on a lost login with -32000 (the handshake's "not signed in"), no code in it; the
      // turn's own end says which it was, and mid-run it is an execution failure (-32603).
      const failure = sent ? this.turns?.failure(sent.at, sent.seq) : null;
      if (failure && (message.result?.stopReason === 'end_turn' || failure.kind === 'auth_required' && message.error?.code === -32000))
        message = failedAnswer(message, failure);
      // The answer says what its turn's steps used, taken once (turns.mjs); a failed answer, or one that already says its
      // own usage, is passed on as it is. Given so, the prompt is no longer one whose turn waits to be claimed.
      if (sent) { message = withUsage(message, this.turns?.take(sent.at, sent.seq) ?? null); this.pending.delete(sent.seq); }
      this.say(message);
      const sessionId = asked && !('error' in message) ? message.result?.sessionId ?? asked.sessionId : undefined;
      if (typeof sessionId === 'string') this.begin(sessionId, asked.cwd);
    }).catch(() => {});
  }
  begin(sessionId, cwd) {
    this.unfollow();
    this.session = this.makeSession({ sessionId, cwd, env: this.env, version: this.version, startedAt: this.startedAt,
      unread: reason => this.unread(sessionId, reason) });
    this.waits = new KimiWaits({ sessionId, startedAt: this.startedAt });
    this.turns = new KimiTurns({ sessionId, startedAt: this.startedAt, pending: this.pending });
    this.observe();
  }
  // A look at the session's files that found them not as understood (`name`, observe.mjs), told once.
  unread(sessionId, name) {
    const key = `${sessionId}\n${name}`;
    if (!Object.hasOwn(UNREAD, name) || !this.taken || this.told.has(key)) return;
    this.told.add(key);
    this.say({ jsonrpc: '2.0', method: '_coda/unrecognized', params: { sessionId, kind: 'output', name, lost: true,
      detail: UNREAD[name](this.version) } });
  }
  // Waits for a look at the files: one begun after this, when `fresh`. Nothing waits on a look longer than `hold`, but a
  // successful prompt's answer, whose usage that look delivers — with it, or not at all — which waits for its look to end.
  look({ fresh = false, whole = false } = {}) {
    if (!this.session) return;
    const looked = fresh && this.looking ? this.looking.then(() => this.observe()) : this.observe();
    if (whole) return looked;
    let timer;
    return Promise.race([looked, new Promise(resolve => { timer = setTimeout(resolve, this.hold); })]).finally(() => clearTimeout(timer));
  }
  // The look going, or a new one. What it finds is told as soon as it is found.
  observe() {
    if (this.looking || this.closed || !this.session) return this.looking;
    const session = this.session, waits = this.waits, turns = this.turns, promptActive = this.prompts.size > 0;
    this.lookedAt = Date.now();
    this.looking = session.observe({ signal: new AbortController().signal, emit: (update, sessionId, taskId) => this.content.push({ update, sessionId, taskId }) })
      .then(facts => {
        if (this.closed || session !== this.session) return;
        const told = facts ? [...waits.read(facts, this.content.splice(0), { promptActive }), ...turns.read(facts.main)] : [...waits.lost(), ...turns.lost()];
        for (const message of told) {
          // A held prompt's answer, now due.
          if ('id' in message) this.prompts.delete(message.id);
          this.say(message);
        }
        if (facts) this.follow();
      }, () => {})
      .finally(() => {
        this.looking = null;
        if (this.again) { this.again = false; this.noticed(); }
      });
    return this.looking;
  }
  // Once a look found its files, their changes have them looked at again.
  follow() {
    if (this.watching || this.closed) return;
    this.watching = this.session.watch?.(() => this.noticed(), () => { this.watching = null; this.noticed(); }) ?? null;
  }
  unfollow() { this.watching?.close(); this.watching = null; }
  noticed() {
    if (this.closed || this.timer) return;
    if (this.looking) { this.again = true; return; }
    this.timer = setTimeout(() => { this.timer = null; this.observe(); }, Math.max(0, this.lookedAt + this.every - Date.now()));
  }
  // Everything Kimi said has been passed on.
  drained() { return this.queue; }
  // Kimi has ended: the prompts it never answered, no longer waited for here.
  abandon() { const ids = [...this.prompts]; this.prompts.clear(); this.sent.clear(); this.pending.clear(); return ids; }
  close() { this.closed = true; this.unfollow(); clearTimeout(this.timer); this.timer = null; }
}
