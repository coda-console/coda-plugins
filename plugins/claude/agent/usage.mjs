// What a prompt used, as `PromptResponse.usage` says it (Coda's per-turn token collection): this turn's increment only, `inputTokens`
// the uncached input (the cached reads and writes not in it), the cache reads and writes beside it, and `breakdown` by model
// where the models are known (when it is there, it is the whole of what Coda counts; the top level is its sum). A model is told as
// `served` when the SDK names the one that ran (`canonicalModel`) and else by the SDK's own name as the unlayered `model` label; on a
// model service (providers.mjs) the usage says its `service` and `asked` instead (Coda's docs/plugins.md「Coda 的用量记录」). On
// Claude's own models the row of the model the turn asked for (the session's chosen one) also says `asked`, so that its turns and
// tokens are one record; a subagent's model is never told as asked, nor is a model told by `model` (that label stands alone). That
// row is the one named as asked (by its key or canonical name) or one the turn's main thread said it ran on (`confirmed`: the
// models of its init and of its own messages): a lone model that is neither, a subagent's say, is never taken for the main one.
//
// The SDK's result carries `modelUsage`, per model and cumulative over the query() call: main loop, Task subagents and all. This
// keeps what the last result said (`base`) and answers each result with the difference, so that a turn says what it used.
//   - A new session's query starts at 0: its first result is the first turn's own.
//   - A resumed one (session/load, or a query started again for another model's service) carries its transcript's totals in its
//     first result. Those are the history, not the turn: they become the base, and that turn goes by the result's `usage` (the main
//     loop of that turn alone) and what its subagents' responses said, in place of the difference. From the second result the
//     differences hold again. A first result with no `modelUsage` leaves the base to the next.
//   - /clear starts the counters again and says so (`conversation_reset`, its `trigger` `clear`) before its result: the base is
//     nothing again, and what was heard since the last result, which none will say, is told as heard. Of the other triggers it is
//     not known that they do, and a base let go wrongly would tell the whole history again: they change nothing here.
//   - A counter that went down with none of that said is a reset too: the model's turn is what it says now.
//   - A result whose counts are all zero (a crash, a startup failure) says nothing, and the base stays as it was. What
//     the responses heard say is told for it, and taken off the next difference, which has it as well, whatever names they said.
// A result's difference is exact, and says no time. Each model response heard before it (`heard`: the main thread's and the
// subagents') says what it used and when it came: they part each model's difference into the ten minutes (UTC) it was used in, and
// what they do not cover (a request of Claude Code's own) is of no time, which Coda counts as the turn ends. A response's input was
// used as it began, and its output as it grew. It is the model's of its name alone; one under no model's name (a model service's
// subagent answers under its upstream's) is parted between the models by what each has left (`allot`). Responses that say more than the
// difference are brought down to it. A part has a time (`at`) only where some of what is told was used in other ten minutes than it is told in;
// else the usage is told by model alone.
// What a prompt used is held from its results until it is answered (steering may take several results to answer one prompt), with its
// error where it fails. What no prompt used (a turn Claude began on its own) is told in the report that ends what the turn handled
// (waits.mjs), or, with none, at once in one of its own (session.mjs tellUsage). A compaction Coda asked for moves the base and is not told, nor are its
// responses (`forget`). A process that ends in a turn has no result: that turn is what its responses said (`known`), told on the
// prompt it was running, or, with none, in such a report.
// What is used and not handed over yet is told as the turn goes too (`unsaid`, live-usage.mjs): what is held and late, what is taken but
// not written yet (`handing`), and what the responses heard say, told as their result will tell it. It is a reading alone.
const FIELDS = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens'];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const total = counts => FIELDS.reduce((sum, field) => sum + (counts[field] ?? 0), 0);
const none = counts => total(counts) === 0;
const plus = (a, b) => ({
  inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens,
  // Unreported (null) stays so until something reports it.
  cachedReadTokens: a.cachedReadTokens === null && b.cachedReadTokens === null ? null : (a.cachedReadTokens ?? 0) + (b.cachedReadTokens ?? 0),
  cachedWriteTokens: a.cachedWriteTokens === null && b.cachedWriteTokens === null ? null : (a.cachedWriteTokens ?? 0) + (b.cachedWriteTokens ?? 0),
});
// A model's counts from the SDK's ModelUsage; null where it says none of them.
function fromModelUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const counts = [usage.inputTokens, usage.outputTokens, usage.cacheReadInputTokens, usage.cacheCreationInputTokens].map(count);
  if (counts.every(value => value === null)) return null;
  const [inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens] = counts.map(value => value ?? 0);
  return { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens };
}
// The main loop's counts from a result's `usage` (the API's field names); null where it says none of them.
function fromApiUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const [inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens] = [usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens].map(count);
  if (inputTokens === null && outputTokens === null && cachedReadTokens === null && cachedWriteTokens === null) return null;
  return { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0, cachedReadTokens, cachedWriteTokens };
}
const increase = (now, before) => !before || FIELDS.some(field => now[field] < before[field]) ? now
  : Object.fromEntries(FIELDS.map(field => [field, now[field] - before[field]]));

const zero = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 };
const less = (a, b) => Object.fromEntries(FIELDS.map(field => [field, a[field] === null ? null : Math.max(0, a[field] - (b[field] ?? 0))]));
const SLOT_MS = 600_000;
const slotOf = time => Math.floor(time / SLOT_MS);
const bare = name => typeof name === 'string' ? name.replace(/\[[^\]]+\]$/, '') : name;
// What of `counts` was used when, as `samples` (`{ at, counts }`) say: by ten minutes, `{ at, counts }`, `at` the last of each. Each
// count is brought down to `counts` where they say more; what they do not cover is in none.
function spread(counts, samples) {
  const slots = new Map();
  for (const { at, counts } of samples) {
    const slot = slotOf(at), before = slots.get(slot);
    slots.set(slot, { at: Math.max(at, before?.at ?? at), counts: plus(before?.counts ?? zero, counts) });
  }
  const all = [...slots.values()].map(({ counts }) => counts).reduce(plus, zero), cells = [...slots].sort(([a], [b]) => a - b).map(([slot, cell]) => [slot, { at: cell.at, counts: { ...cell.counts } }]);
  for (const field of FIELDS) {
    const most = counts[field] ?? 0;
    if (all[field] <= most) continue;
    let said = 0, given = 0;
    for (const [, cell] of cells) {
      said += cell.counts[field];
      const upTo = said === all[field] ? most : Math.min(most, Math.floor(said / all[field] * most));
      cell.counts[field] = upTo - given; given = upTo;
    }
  }
  return new Map(cells);
}

// The responses given to the models they are of, as each one's `cells`. `rows`: the models used, `{ used, names }`. A response is of
// the models that go by its name, which take of it what they have room for: the rest is let go, no other's, as is all of one whose
// model (`known` by its name) used nothing. One under no model's name is of whichever has some left. No model comes to more than it
// used, and no response is given twice.
function allot(rows, samples, known) {
  for (const row of rows) Object.assign(row, { left: row.used, cells: new Map() });
  const named = new Map(), others = [];
  for (const sample of samples) {
    const name = bare(sample.model), of = rows.filter(({ names }) => name && names.has(name)), key = of.map(row => rows.indexOf(row)).join();
    if (of.length) (named.get(key) ?? named.set(key, { of, samples: [] }).get(key)).samples.push(sample);
    else if (!known(name)) others.push(sample);
  }
  for (const { of, samples } of [...named.values()].sort((a, b) => a.of.length - b.of.length)) share(of, samples);
  share(rows, others);
}
// `samples` parted between `rows`, ten minutes by ten minutes, by what each has left then, count by count and to the last token.
function share(rows, samples) {
  if (!rows.length || !samples.length) return;
  for (const [slot, { at, counts }] of spread(rows.map(({ left }) => left).reduce(plus), samples)) {
    const parts = rows.map(() => ({ ...zero }));
    for (const field of FIELDS) {
      const all = rows.reduce((sum, { left }) => sum + left[field], 0);
      let room = 0, given = 0;
      if (all) rows.forEach(({ left }, i) => { room += left[field]; const upTo = Number(BigInt(counts[field]) * BigInt(room) / BigInt(all)); parts[i][field] = upTo - given; given = upTo; });
    }
    rows.forEach((row, i) => { row.cells = joined(row.cells, new Map([[slot, { at, counts: parts[i] }]])); row.left = less(row.left, parts[i]); });
  }
}

// What was used, by model (its `label`: `served` for the model the SDK says ran, else the SDK's own name as `model`; on a service the
// model asked is the service's), each with when (`cells`, spread) and the query it ran in; and what no model is told of (`loose`: the
// main loop's of a loaded session's first turn), with its label where it is known, told by it only where the parts are.
class Spent {
  models = new Map(); loose = null;
  // Whether the total alone would not do: it has a subagent's beside the main loop's `loose`.
  parted = false;
  addModel(label, counts, cells = new Map(), query = 0) {
    const key = JSON.stringify(label), before = this.models.get(key);
    this.models.set(key, before ? { ...before, counts: plus(before.counts, counts), cells: joined(before.cells, cells) } : { label, counts, cells, query });
  }
  addLoose(counts, cells = new Map(), label = null, query = 0) {
    const before = this.loose;
    this.loose = before ? { counts: plus(before.counts, counts), cells: joined(before.cells, cells), label: JSON.stringify(before.label) === JSON.stringify(label) ? label : null, query: before.query === query ? query : null } : { counts, cells, label, query };
  }
  merge(other) {
    for (const { label, counts, cells, query } of other.models.values()) this.addModel(label, counts, cells, query);
    if (other.loose) this.addLoose(other.loose.counts, other.loose.cells, other.loose.label, other.loose.query);
    this.parted ||= other.parted;
    return this;
  }
  // `usage` for the response, or nothing where no token was used, told at `now`. `requested`: the model asked where the query (`query`)
  // runs on a model service (restarted), null on Claude's own, told at the top level. `chosen`: the session's model as Coda has it,
  // which what has times and no name to be told by is told as asked on: Coda counts the turn, and a total alone, on that row.
  report(requested, now, query, chosen) {
    const models = [...this.models.values()].filter(({ counts }) => !none(counts)), loose = this.loose && !none(this.loose.counts) ? this.loose : null;
    const all = [...models, ...(loose ? [loose] : [])], top = tellable(requested), turn = tellable({ asked: chosen, ...top });
    if (!all.length) return {};
    const sum = all.map(({ counts }) => counts).reduce(plus);
    const usage = { totalTokens: total(sum), inputTokens: sum.inputTokens, outputTokens: sum.outputTokens,
      ...(sum.cachedReadTokens === null ? {} : { cachedReadTokens: sum.cachedReadTokens }),
      ...(sum.cachedWriteTokens === null ? {} : { cachedWriteTokens: sum.cachedWriteTokens }), ...top };
    const timed = all.some(({ cells }) => [...cells].some(([slot, { counts }]) => slot !== slotOf(now) && !none(counts)));
    // The breakdown is all that Coda counts when it is there: one that leaves out a part is not told. A service's one model is no
    // breakdown (the SDK's name for it is only the name asked, not the model that ran), unless it has times, or is of a query before.
    const parted = timed || this.parted || all.some(each => each.query !== query && JSON.stringify(each.label) !== JSON.stringify(requested));
    if (!parted && (loose || requested && models.length === 1)) return { usage };
    const rows = new Spent();
    for (const { label, counts, cells } of all) {
      let told = tellable(label);
      if (!told.model && !told.asked && !told.served) { if (!timed || !turn.asked) return { usage }; told = { ...turn, ...told }; }
      rows.addModel(told, counts, cells);
    }
    usage.breakdown = [...rows.models.values()].flatMap(({ label, counts, cells }) => {
      if (!timed) return [{ ...label, ...said(counts) }];
      const parts = [...cells].sort(([a], [b]) => a - b).map(([, cell]) => cell).filter(cell => !none(cell.counts));
      const rest = parts.reduce((rest, cell) => less(rest, cell.counts), counts);
      return [...parts.map(cell => ({ ...label, at: new Date(cell.at).toISOString(), ...said(cell.counts) })), ...(none(rest) ? [] : [{ ...label, ...said(rest) }])];
    });
    return { usage };
  }
}
// The identity `label` as it is told: Coda takes a name of 1–200 characters with no NUL, and drops the whole usage for one of another
// kind. A name with nothing left is not told.
const tellable = label => Object.fromEntries(['model', 'service', 'asked', 'served'].map(name => [name, label?.[name]?.replaceAll('\0', '').slice(0, 200)]).filter(([, value]) => value?.trim()));
const said = counts => Object.fromEntries(Object.entries(counts).filter(([, value]) => value !== null));
const joined = (a, b) => {
  const cells = new Map(a);
  for (const [slot, { at, counts }] of b) { const before = cells.get(slot); cells.set(slot, before ? { at: Math.max(at, before.at), counts: plus(before.counts, counts) } : { at, counts }); }
  return cells;
};

// The SDK's canonical name of a model of Claude's own that no result has named yet: what answers may say its date (`-20251001`).
const undated = name => bare(name)?.replace(/-\d{8}$/, '');

// How many messages already told of are kept, for one said again to count only what it says more.
const TOLD_LIMIT = 512;
export class PromptUsage {
  // `held`: what the prompt going used; `late`: what no prompt used and no report has told yet. `messages`: the responses heard, by
  // their ID; `streaming`: the ID of each thread's going; `names`: the models of the results, by the names they go by; `ran`: those
  // the query used; `ahead`: what was told of a model before its result said it; `chosen`: the session's model as last given.
  base = new Map(); held = new Spent(); late = new Spent(); requested = null; askedAs = null; chosen = null; query = 0;
  // `handing`: what is taken and not written yet, each as it was told and what it was, kept (`keeping`) for what is told as the turn goes.
  messages = new Map(); streaming = new Map(); names = new Map(); ran = new Set(); ahead = new Map(); handing = []; keeping = false;
  constructor({ now = Date.now } = {}) { this.now = now; }
  // A query begins: a new session's from nothing, a resumed one's with its history (its first result says it). `requested`: on a model
  // service its `{ service, asked }` (`{ asked }` alone, the session's model as Coda has it, for one whose address gives no reference),
  // null on Claude's own models; `askedAs`: the SDK's name for that model.
  restarted(resumed, requested = null, askedAs = requested?.asked) {
    this.base = resumed ? null : new Map(); this.requested = requested; this.askedAs = askedAs; this.query++;
    this.drop(); this.forget(); this.names.clear(); this.ran.clear(); this.ahead.clear();
  }
  // A message of the SDK's (never throws): a model response's usage, as its stream and its complete form say it. Its form comes once
  // for each block, the last the whole; the stream's end has its final counts, which stand over those (Claude Code reads them so too:
  // an input it does not say there is as the start had it). What says no response of a model's (synthetic) is none.
  heard(m) {
    try {
      const parent = m.parent_tool_use_id ?? null, { event } = m;
      if (m.type === 'conversation_reset') { if (m.trigger === 'clear') { this.defer(this.known()); this.base = new Map(); this.ahead.clear(); } }
      else if (m.type === 'assistant') { if (!m.error && !m.isReplay) this.sample(m.message.id ?? m.uuid, parent, m.message); }
      else if (m.type === 'stream_event' && event.type === 'message_start') { this.streaming.set(parent, event.message.id); this.sample(event.message.id, parent, event.message); }
      else if (m.type === 'stream_event' && event.type === 'message_delta') {
        const message = this.messages.get(this.streaming.get(parent)), counts = fromApiUsage(event.usage);
        if (!message || !counts) return;
        const before = message.counts;
        this.grown(message, { ...Object.fromEntries(FIELDS.map(field => [field, counts[field] || before[field]])), outputTokens: count(event.usage.output_tokens) ?? before.outputTokens });
        message.final = true;
      }
    } catch {}
  }
  sample(id, parent, { model, usage }) {
    if (typeof id !== 'string' || model === '<synthetic>') return;
    const counts = fromApiUsage(usage), message = this.messages.get(id) ?? { parent, began: this.now(), outputs: new Map(), final: false, counts: zero, told: zero };
    if (message.final) return;
    message.model = model ?? message.model;
    if (counts) this.grown(message, { ...counts, cachedReadTokens: counts.cachedReadTokens ?? 0, cachedWriteTokens: counts.cachedWriteTokens ?? 0 });
    this.messages.set(id, message);
  }
  // The response says `counts` now; `outputs`: the output it had said by the end of each ten minutes since it was last told of.
  grown(message, counts) {
    const at = this.now();
    message.counts = counts; message.outputs.set(slotOf(at), { at, output: counts.outputTokens });
  }
  // The responses heard and not told yet, taken: each counts from here only what it says more. Its input is of when it was first
  // heard, whatever put that right since, and its output of each ten minutes it grew in, to what it said last at most. `reading`: they
  // are not taken.
  samples(reading = false) {
    const samples = [];
    for (const [id, message] of this.messages) {
      const { parent, model, began, outputs, counts, told } = message, parts = new Map([[slotOf(began), { at: began, counts: { ...less(counts, told), outputTokens: 0 } }]]);
      let said = told.outputTokens;
      for (const [slot, { at, output }] of outputs) {
        const upTo = Math.max(said, Math.min(output, counts.outputTokens));
        parts.set(slot, { at, counts: { ...(parts.get(slot)?.counts ?? zero), outputTokens: upTo - said } }); said = upTo;
      }
      for (const { at, counts } of parts.values()) if (!none(counts)) samples.push({ parent, model, at, counts });
      if (reading) continue;
      message.told = counts; outputs.clear();
      if (this.messages.size > TOLD_LIMIT && ![...this.streaming.values()].includes(id)) this.messages.delete(id);
    }
    return samples;
  }
  // The responses heard are not to be told (a compaction Coda asked for).
  forget() { this.samples(); }
  // What a response of `model` is told as, null where it has no name to be told by. `main`: of the main thread. `reading`: for what is
  // told as the turn goes, by the name its result is to give it.
  labelOf({ model, main, asked, confirmed, reading = false }) {
    const entry = this.names.get(bare(model));
    if (this.requested) return entry && bare(entry.key) !== bare(this.askedAs) ? { model: entry.key } : this.requested;
    if (entry && !entry.canonical) return { model: entry.key };
    const served = entry?.canonical ?? (reading ? undated(model) : bare(model));
    if (typeof served !== 'string' || !served) return null;
    return asked && (main || [asked, ...confirmed].map(bare).includes(bare(served))) ? { asked, served } : { served };
  }
  // What the responses heard say was used, where no result says it: as `measure`.
  known(asked = null, confirmed = []) { this.chosen = asked ?? this.chosen; return this.told(this.samples(), asked, confirmed); }
  told(samples, asked, confirmed, reading) {
    const spent = new Spent();
    try {
      for (const { parent, model, at, counts } of samples) {
        const label = this.labelOf({ model, main: !parent, asked, confirmed, reading }), cells = spread(counts, [{ at, counts }]);
        if (label) spent.addModel(label, counts, cells, this.query); else spent.addLoose(counts, cells, null, this.query);
      }
    } catch {}
    return spent;
  }
  // What this result's turn used (never throws: the result is handled whatever this makes of it). `asked`: the model the turn ran as
  // chosen, on Claude's own models; `confirmed`: the models its main thread said it ran on (never a subagent's).
  measure(m, asked = null, confirmed = []) {
    const spent = new Spent(), samples = this.samples(); this.chosen = asked ?? this.chosen;
    try {
      const entries = Object.entries(m.modelUsage ?? {}).map(([key, usage]) => ({ key, usage, counts: fromModelUsage(usage) })).filter(entry => entry.counts);
      if ((entries.length || m.subtype !== 'success') && entries.every(entry => none(entry.counts))) {
        for (const { model, counts } of samples) this.ahead.set(bare(model), plus(this.ahead.get(bare(model)) ?? zero, counts));
        return this.told(samples, asked, confirmed);
      }
      const named = entry => !this.requested && typeof entry.usage.canonicalModel === 'string' && entry.usage.canonicalModel;
      for (const entry of entries) for (const name of [entry.key, named(entry)]) if (name) this.names.set(bare(name), { key: entry.key, canonical: named(entry) || null });
      // The main model's row is the one asked for, or else the one its main thread said ran, whatever name the SDK gives it.
      const is = names => entry => named(entry) && [entry.key, named(entry)].some(name => names.map(bare).includes(bare(name)));
      const mainOf = entries => !this.requested && typeof asked === 'string' && asked ? entries.find(is([asked])) ?? entries.find(is([...confirmed])) : undefined;
      if (this.base === null) {
        if (entries.length) { this.base = new Map(entries.map(entry => [entry.key, entry.counts])); this.ahead.clear(); }
        const entry = mainOf(entries);
        return this.resumed(samples, asked, confirmed, fromApiUsage(m.usage), entry && { asked, served: named(entry) });
      }
      // What each model used this turn (the results hold the whole query's totals, those of models idle now included), less what was
      // told before: off the model of its name, and what that leaves (a model service answers under names of its own) off the others,
      // the one that used most first. Whose it was may be a little off; what is told in all is what the results say. What is left
      // then was more than they say, and is let go; a result that says no model's leaves it all for the next.
      const turn = entries.map(entry => ({ ...entry, used: increase(entry.counts, this.base.get(entry.key)) }));
      for (const { key, counts, used } of turn) { this.base.set(key, counts); if (!none(used)) this.ran.add(bare(key)); }
      for (const entry of turn) for (const name of new Set([bare(entry.key), bare(named(entry))])) {
        const ahead = this.ahead.get(name);
        if (ahead) { this.ahead.set(name, less(ahead, entry.used)); entry.used = less(entry.used, ahead); }
      }
      let left = [...this.ahead.values()].reduce(plus, zero);
      if (entries.length) this.ahead.clear();
      if (!none(left)) for (const entry of [...turn].sort((a, b) => total(b.used) - total(a.used))) { const { used } = entry; entry.used = less(used, left); left = less(left, used); }
      const active = turn.filter(entry => !none(entry.used)), main = mainOf(active), rows = new Map();
      for (const entry of active) {
        const { key, used } = entry, canonical = named(entry);
        // A service's model is told by the name the SDK has it asked as, which is no model that ran; Claude's own by the canonical one.
        const label = !canonical ? this.requested && key === this.askedAs ? this.requested : { model: key } : main && canonical === named(main) ? { asked, served: canonical } : { served: canonical };
        const id = JSON.stringify(label), row = rows.get(id) ?? rows.set(id, { label, used: zero, names: new Set() }).get(id);
        row.used = plus(row.used, used); row.names.add(bare(key)).add(bare(canonical));
      }
      // On a model service the main thread's responses are the model asked's, whatever upstream name they go by; a subagent's name is
      // a known one only where this query used that model.
      allot([...rows.values()], this.requested ? samples.map(sample => sample.parent ? sample : { ...sample, model: this.askedAs }) : samples, name => (this.requested ? this.ran : this.names).has(name));
      for (const { label, used, cells } of rows.values()) spent.addModel(label, used, cells, this.query);
    } catch {}
    return spent;
  }
  // What a resumed query's first turn used, whose result says its history's: the main loop's `counts`, or what its responses said, under
  // `label` where the result names it, and beside it its subagents'.
  resumed(samples, asked, confirmed, counts, label, reading) {
    const spent = new Spent(), main = samples.filter(({ parent }) => !parent), rest = samples.filter(({ parent }) => parent);
    counts ??= main.length ? main.map(({ counts }) => counts).reduce(plus) : null;
    if (counts) spent.addLoose(counts, spread(counts, main), label ?? this.labelOf({ model: main.at(-1)?.model ?? confirmed.at(-1), main: true, asked, confirmed, reading }), this.query);
    if (rest.length) { spent.merge(this.told(rest, asked, confirmed, reading)); spent.parted = true; }
    return spent;
  }
  // The turn of a prompt of Coda's used this; told when the prompt is answered.
  hold(spent) { this.held.merge(spent); }
  // No prompt of Coda's used this: told in the next report, or answer, there is.
  defer(spent) { this.late.merge(spent); }
  // The prompt ended with no answer to tell what it used in: the next does.
  release() { this.defer(this.held); this.drop(); }
  // The prompt is answered, or failed, with what it used and what is late (`usage` of the response, or nothing). What cannot be told
  // stays for the next.
  take() {
    try {
      const spent = new Spent().merge(this.held).merge(this.late), told = spent.report(this.requested, this.now(), this.query, this.chosen);
      this.drop(); this.late = new Spent(); this.hand(spent, told.usage);
      return told;
    } catch { return {}; }
  }
  // What is late alone, for the report of a wait.
  takeLate() {
    try {
      const spent = this.late, { usage } = spent.report(this.requested, this.now(), this.query, this.chosen);
      this.late = new Spent(); this.hand(spent, usage);
      return usage;
    } catch { return undefined; }
  }
  drop() { this.held = new Spent(); }
  hand(spent, usage) { if (this.keeping && usage) this.handing.push({ told: JSON.stringify(usage), spent }); }
  // `usage`, taken before, has been written to Coda.
  handed(usage) {
    if (!usage || !this.handing.length) return;
    const told = JSON.stringify(usage);
    this.handing.splice(Math.max(0, this.handing.findIndex(each => each.told === told)), 1);
  }
  // What was used and is not written to Coda yet, as `usage` would tell it now, null for none: nothing is taken. `counting`: whether what
  // the responses heard say is to be told (not a compaction's that Coda asked for).
  unsaid(asked = null, confirmed = [], counting = true) {
    const spent = new Spent();
    for (const { spent: each } of this.handing) spent.merge(each);
    spent.merge(this.held).merge(this.late);
    const samples = counting ? this.samples(true) : [];
    if (samples.length) spent.merge(this.base === null ? this.resumed(samples, asked, confirmed, null, null, true) : this.told(samples, asked, confirmed, true));
    return spent.report(this.requested, this.now(), this.query, asked ?? this.chosen).usage ?? null;
  }
}
