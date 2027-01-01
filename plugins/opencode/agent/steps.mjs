// When the tokens of a turn were used, and what of them is not handed over yet. OpenCode answers a prompt with what the model requests (steps) of its
// own session used in all, a subagent's not in it; its native events tell each step's as it ends, or fails (runtime/server.mjs), once the tools it
// called have run, however long they take. Each step is of the ten minutes (UTC) its model was done in (`session.step.streamed`, which says no
// tokens); where OpenCode does not say that, or to a client that is not told as the turn goes, of those it was told in.
// Where some of a turn is of other ten minutes than it is answered in, the answer's `usage` gains a `breakdown` that parts it by them, each
// part with its time (`at`) and who it is counted for as the total is: the service and model asked of it (usage.mjs), else the session's
// model as Coda has it, as the one asked for. The parts are of one model, with every count the total has, and come to it count by count;
// the total itself stays as it was, and what no step told has no time, which Coda counts as the turn ends. Else, and with an OpenCode that
// tells no steps, the answer is as it was.
// A prompt that fails tells what it used before in its error's data (`_meta.coda.usage`), in the same way: as OpenCode says it where it does
// (one stopped for its service's long wait, retries.mjs), else as its steps told. Each prompt tells its own alone, one Coda sends again
// after a failure too.
// The same is told as the turn goes, of a turn whose steps are told (live-usage.mjs).
// OpenCode counts the steps of a prompt from when it takes the prompt from the session's inbox: one still going from before is none of its.
import { randomUUID } from 'node:crypto';
import { LiveUsage, takesLiveUsage } from './live-usage.mjs';
import { usageOf, withUsage } from './usage.mjs';

const COUNTS = ['inputTokens', 'outputTokens', 'thoughtTokens', 'cachedReadTokens', 'cachedWriteTokens'];
const SLOT_MS = 600_000;
const slotOf = time => Math.floor(time / SLOT_MS);
const count = value => Number.isSafeInteger(value) && value >= 0;
const zero = Object.fromEntries(COUNTS.map(field => [field, 0]));
const plus = (a, b) => Object.fromEntries(COUNTS.map(field => [field, a[field] + b[field]]));
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const none = counts => COUNTS.every(field => !counts[field]);
const nameable = name => typeof name === 'string' && name.length <= 200 && name.trim() !== '' && !name.includes('\0');
// A step's tokens as the answer's usage has them: thinking is in the output (usage.mjs); null for what is none.
function stepCounts(tokens) {
  const { input, output, reasoning, cache } = tokens ?? {}, { read, write } = cache ?? {};
  return [input, output, reasoning, read, write].every(count)
    ? { inputTokens: input, outputTokens: output + reasoning, thoughtTokens: reasoning, cachedReadTokens: read, cachedWriteTokens: write } : null;
}
// As OpenCode says a turn's: the input and the output always, the others where there are some.
const toldOf = ({ inputTokens, outputTokens, ...rest }) => ({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens + rest.cachedReadTokens + rest.cachedWriteTokens,
  ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value > 0)) });

// `usage` told at `now`, parted by the ten minutes of `cells` (ten minutes -> { at, counts }) where some of it is of others than now's; else as it
// is. Where the steps told more than it has they are brought down to it, the first ones first.
function timed(usage, cells, model, now) {
  const identity = usage.service ? { service: usage.service, asked: usage.asked } : { asked: model };
  if (usage.breakdown || !nameable(identity.asked)) return usage;
  const fields = COUNTS.filter(field => count(usage[field])), rest = Object.fromEntries(fields.map(field => [field, usage[field]])), parts = [];
  for (const [slot, { at, counts }] of [...cells].sort(([a], [b]) => a - b)) {
    const used = Object.fromEntries(fields.map(field => [field, Math.min(counts[field], rest[field])]));
    if (none(used)) continue;
    for (const field of fields) rest[field] -= used[field];
    parts.push({ slot, part: { ...identity, at: new Date(at).toISOString(), ...used } });
  }
  if (!parts.some(({ slot }) => slot !== slotOf(now))) return usage;
  return { ...usage, breakdown: [...parts.map(({ part }) => part), ...(none(rest) ? [] : [{ ...identity, ...rest }])] };
}

export class TurnSteps {
  // `requested` (RequestedModels): the model of each session; `say` writes a message to Coda.
  constructor({ requested, say, now = Date.now }) {
    Object.assign(this, { requested, say, now });
    // The prompts not answered yet, by their ID: `{ sessionId, requested, taken, streamed, cells }`, `taken` once OpenCode took it from the inbox,
    // `streamed` when the model was done with the step going, null until it is.
    this.prompts = new Map();
    // The inbox's latest messages that are a background command's result: one being taken begins no prompt. Each observer tells of them.
    this.results = new Set();
    this.live = new LiveUsage({ read: sessionId => this.unsaid(sessionId), say });
  }
  // What the entry tells OpenCode.
  toAgent({ method, id, params }) {
    if (method === 'initialize') this.live.enabled = takesLiveUsage(params);
    if (method === 'session/prompt' && id !== undefined) this.prompts.set(id, { sessionId: params?.sessionId, requested: this.requested.prompts.get(id), taken: false, streamed: null, cells: new Map() });
  }
  event({ type, data } = {}) {
    if (type === 'session.inbox.enqueued') {
      if (data.item?.type === 'synthetic') this.results.add(data.inboxID);
      if (this.results.size > 512) this.results.delete(this.results.values().next().value);
      return;
    }
    // OpenCode runs a session's prompts one after another: the first not answered is the one going.
    const turn = [...this.prompts.values()].find(turn => turn.sessionId === data?.sessionID);
    if (type === 'session.inbox.delivered') { if (!this.results.has(data.inboxID) && turn) turn.taken = true; return; }
    if (!turn?.taken) return;
    if (type === 'session.step.streamed') { if (this.live.enabled) turn.streamed = this.now(); return; }
    if (type !== 'session.step.ended' && type !== 'session.step.failed') return;
    const counts = stepCounts(data.tokens), at = turn.streamed ?? this.now(), slot = slotOf(at);
    turn.streamed = null;
    if (!counts || none(counts)) return;
    turn.cells.set(slot, { at, counts: plus(turn.cells.get(slot)?.counts ?? zero, counts) });
    this.live.changed(turn.sessionId);
  }
  // What OpenCode says, its usage as Coda is told it (usage.mjs): its answer to a prompt with when it was used, its error with what was.
  fromAgent(message) {
    if (!('id' in message) || 'method' in message || !this.prompts.has(message.id)) return message;
    const turn = this.prompts.get(message.id), said = usageOf(message), { error } = message;
    const usage = record(said) && !(error && none(said)) ? timed(said, turn.cells, this.requested.models.get(turn.sessionId), this.now()) : error ? this.used(turn) : null;
    if (!usage) return message;
    if (!error || error.data == null || record(error.data)) return withUsage(message, usage);
    // Data that is a text has no place for it: it is told in a report of its own, of no wait (docs/agent-protocol.md「`_coda/wait`」).
    this.say({ jsonrpc: '2.0', method: '_coda/wait', params: { sessionId: turn.sessionId, waitId: `coda-opencode-usage-${randomUUID()}`, state: 'done', usage } });
    turn.cells.clear(); this.live.handed(turn.sessionId);
    return message;
  }
  // A message is written to Coda: right after a prompt's answer what is left is told.
  written({ method, id }) {
    if (method || !this.prompts.has(id)) return;
    const { sessionId } = this.prompts.get(id);
    this.prompts.delete(id); this.live.handed(sessionId);
  }
  unsaid(sessionId) {
    const turn = [...this.prompts.values()].find(turn => turn.sessionId === sessionId && turn.cells.size);
    return turn ? this.used(turn) : null;
  }
  // What the steps of a prompt told was used, as its answer would tell it now; null for nothing.
  used({ sessionId, requested, cells }) {
    if (!cells.size) return null;
    return timed({ ...toldOf([...cells.values()].map(({ counts }) => counts).reduce(plus)), ...requested }, cells, this.requested.models.get(sessionId), this.now());
  }
}
