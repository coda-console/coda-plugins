// When the tokens of a turn were used, and what of them is not handed over yet. agy answers a prompt with what it used in all (`usage`), and,
// since 1.6.1, tells after each model request what the prompt has used so far (a `usage_update`'s `_meta.antigravity.turnUsage`, in the same
// counts; the last is the answer's). Each increase is of the ten minutes (UTC) it was told in. Where some of a turn is of other ten minutes
// than it is answered in, the answer's `usage` gains a `breakdown` that parts it by them, each part with its time (`at`) and the model as the
// one asked for, the session's as Coda has it: the row Coda counts a total alone on. The parts are of one model, with every count
// the total has, and come to it count by count; the total itself stays as agy gave it, and what nothing was told of has no time, which Coda
// counts as the turn ends. Else, and with no model known or no `turnUsage` (an agy before it), the answer is agy's own.
// A prompt that fails tells what it used before in its error's data (`_meta.coda.usage`), in the same way: as agy says it where it does,
// else as it was told. Each prompt tells its own alone, one Coda sends again after a failure too.
// The same is told as the turn goes, of a turn with `turnUsage` (live-usage.mjs, toldAsItGoes).
import { randomUUID } from 'node:crypto';
import { LiveUsage, takesLiveUsage } from './live-usage.mjs';

const COUNTS = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens'];
const SLOT_MS = 600_000;
const slotOf = time => Math.floor(time / SLOT_MS);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const none = counts => COUNTS.every(field => !counts[field]);
const nameable = name => typeof name === 'string' && name.length <= 200 && name.trim() !== '' && !name.includes('\0');

// Whether `usage` says something was used.
export const some = usage => record(usage) && !none(usage);
// Whether `error` can have usage in its data: one whose data is a text cannot, and goes on as it is.
export const carries = ({ data }) => data == null || record(data);
// `error` with what was used before it, all else of it as it was.
export const withUsage = (error, usage) => ({ ...error, data: { ...error.data, _meta: { ...error.data?._meta, coda: { ...error.data?._meta?.coda, usage } } } });
// What was used with no answer to tell it: a report of its own, of no wait (docs/agent-protocol.md「`_coda/wait`」).
export const usageReport = (sessionId, usage) => ({ jsonrpc: '2.0', method: '_coda/wait', params: { sessionId, waitId: `coda-antigravity-usage-${randomUUID()}`, state: 'done', usage } });

// agy's `usage` is of the one prompt it answers: the counts of the two add up, and one that only one of them has is kept.
export const sum = (a, b) => a && b ? Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])]
  .map(key => [key, typeof a[key] === 'number' && typeof b[key] === 'number' ? a[key] + b[key] : b[key] ?? a[key]])) : b ?? a;

// What one prompt of agy's has used: `total` as last told, `marks` the same by the end of each ten minutes: ten minutes -> { at, counts }.
export class PromptCounts {
  total = null; marks = new Map();
  told(turnUsage, at) {
    if (turnUsage === null || typeof turnUsage !== 'object' || Array.isArray(turnUsage)) return false;
    const total = Object.fromEntries([...COUNTS, 'totalTokens'].filter(field => Number.isSafeInteger(turnUsage[field]) && turnUsage[field] >= 0).map(field => [field, turnUsage[field]]));
    if (!COUNTS.slice(0, 4).some(field => field in total)) return false;
    // A count that fell is of another turn than what was told before.
    if (this.total && COUNTS.some(field => count(total[field]) < count(this.total[field]))) this.marks.clear();
    this.total = total; this.marks.set(slotOf(at), { at, counts: total });
    return true;
  }
  // What of `total` was used in each ten minutes, as far as it was told: no count comes to more than `total` has.
  cells(total = this.total) {
    const before = {}, cells = new Map();
    for (const [slot, { at, counts }] of [...this.marks].sort(([a], [b]) => a - b)) {
      const used = Object.fromEntries(COUNTS.map(field => {
        const upTo = Math.max(before[field] ?? 0, Math.min(count(counts[field]), count(total?.[field])));
        const used = upTo - (before[field] ?? 0);
        before[field] = upTo;
        return [field, used];
      }));
      if (!none(used)) cells.set(slot, { at, counts: used });
    }
    return cells;
  }
}
export const joined = (a, b) => {
  const cells = new Map(a);
  for (const [slot, { at, counts }] of b) {
    const before = cells.get(slot);
    cells.set(slot, before ? { at: Math.max(at, before.at), counts: Object.fromEntries(COUNTS.map(field => [field, before.counts[field] + counts[field]])) } : { at, counts });
  }
  return cells;
};

// `usage` told at `now`, parted by the ten minutes of `cells` where some of it is of others than now's; else as it is.
export function timed(usage, cells, asked, now) {
  if (!usage || usage.breakdown || !nameable(asked) || ![...cells.keys()].some(slot => slot !== slotOf(now))) return usage;
  const fields = COUNTS.filter(field => Number.isSafeInteger(usage[field]) && usage[field] >= 0), pick = counts => Object.fromEntries(fields.map(field => [field, counts[field]]));
  const parts = [...cells].sort(([a], [b]) => a - b).map(([, cell]) => cell), rest = pick(usage);
  for (const { counts } of parts) for (const field of fields) rest[field] -= counts[field];
  return { ...usage, breakdown: [...parts.map(({ at, counts }) => ({ asked, at: new Date(at).toISOString(), ...pick(counts) })), ...(none(rest) ? [] : [{ asked, ...rest }])] };
}

// What is used is told Coda as the turn goes, where its `initialize` takes that. `read(sessionId)`: what of the session is used and not written
// to Coda yet; `settled(sessionId, report)`: an answer of it is, or a report with usage (`report`); `write` writes a message to Coda. A relay
// tells it what Coda asks (`asked`) and, of each message, that it is written (`written`): right after a prompt's answer, or a report with
// usage, what is left is told.
export function toldAsItGoes({ read, settled, write }) {
  const prompts = new Map(), live = new LiveUsage({ read, say: write });
  return {
    changed: sessionId => live.changed(sessionId),
    asked({ method, id, params }) {
      if (method === 'initialize') live.enabled = takesLiveUsage(params);
      else if (method === 'session/prompt' && id !== undefined) prompts.set(id, params?.sessionId);
    },
    written({ method, id, params }) {
      if (method === '_coda/wait' && params?.usage) { settled(params.sessionId, true); live.handed(params.sessionId); return; }
      if (method || !prompts.has(id)) return;
      const sessionId = prompts.get(id);
      prompts.delete(id); settled(sessionId); live.handed(sessionId);
    },
  };
}
