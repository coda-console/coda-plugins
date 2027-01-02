// What a prompt used, as `PromptResponse.usage` says it (Coda's per-turn token collection): the increase of the session's thread counts
// over the turn, not the last model response codex-acp answers with. Codex's `thread/tokenUsage/updated` carries `total` (the
// thread's count so far) and `last` (the latest response's alone), and codex-acp keeps both but answers with `last`, so a turn of several
// model calls told only the final one.
//
// Every thread of the session counts: the session's own and its subagents', each told as its thread says it, from the subscription's own
// handlers (the one place each event of a thread passes once, and before codex-acp parts the subagents' by what the client supports:
// without the capability they reach it as the session's own, and with it they are held back until their session is made and handled again).
// Per thread the increase is the total against the total last seen of it, so a notification seen twice, or the one
// codex-acp's `thread/resume` replays (below), adds nothing twice. What is counted is held until a prompt is answered and told then,
// so a subagent still running when its parent's turn is answered is told by the answer that comes after it. An answer that is an error
// (`failed`, and `ended` as the Codex process ends) tells it too, in its data's `_meta.coda.usage`: what cannot be told so is held on.
// As the process ends with no prompt waiting, it is told in a report of its own (waits.mjs fail).
// Each increase is of the ten minutes (UTC) its responses ended in where that is known (`early`, below), else of those it was told in.
// Where all of an answer's is of the ten minutes it is answered in, it is told as one count; else the breakdown tells each model's of each
// ten minutes, with the time (`at`) and the model as the one asked for: the session's as Coda has it where its service is not known, the
// row Coda counts a total alone on.
//   - Codex may start a subagent's turn before the parent tells of the subagent (its thread ID), when the subagent has no handler yet and
//     the client drops what it says. The turn's start and its count are kept (the first and the latest of them, which is all the increase
//     needs) until the parent tells of the thread, and counted then, in the session that tells of it; one never told of is never counted
//     (a thread of Codex's own, as a reviewer's).
//   - A thread not seen before starts from `total - last`, the count before its first response in this process.
//   - Codex replays the thread's count when it is resumed (a session loaded, or moved to another model service): that notification is
//     of the turn before, one this process saw no `turn/started` of, so it sets what was seen and counts nothing.
//   - A session that moves to another model provider goes on in a fork of its thread (threads.mjs), whose count may go on from the
//     thread's or begin again: what was seen of the one says nothing of the other, which starts as a thread not seen before.
//   - `total` falls when Codex resets the count as the context fills: what can be confirmed then is that response's own `last`,
//     never a negative increase.
// What is counted and not told yet is told as the turn goes too (`unsaid`, toldAsItGoes, live-usage.mjs), as an answer would tell it now; what
// an answer has taken and is not written yet is still in it. It is a reading alone: the answers are told all the same.
// Codex tells a response's count once the tools it called have run, however long they take. What the response used is in its
// `rawResponse/completed`, which comes as it ends: that is told as the turn goes until the count comes (`early`), and then says when what
// the count adds was used, never how much. Codex gives it only for a thread this process started, where asked (`experimentalRawEvents`); a
// thread resumed is told by its counts alone.
// A prompt that sent no model request (`/status`) has no increase and no usage. Cache writes are part of `input` in Codex's count as
// cache reads are: the uncached input leaves out both.
import { services, tellable } from './providers.mjs';
import { LiveUsage, takesLiveUsage } from './live-usage.mjs';

const FIELDS = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens'];
const counts = value => Object.fromEntries(FIELDS.map(field => [field, Number.isSafeInteger(value?.[field]) && value[field] > 0 ? value[field] : 0]));
const sum = (a, b) => Object.fromEntries(FIELDS.map(field => [field, a[field] + b[field]]));
const none = value => FIELDS.every(field => value[field] === 0);
const bare = modelId => modelId?.replace(/\[[^\]]*\]$/, '');

const input = value => value.inputTokens - value.cachedInputTokens - value.cacheWriteInputTokens;
// Codex's counts as Coda's four (thinking is in the output; `thoughtTokens` is only its part).
const told = value => ({ inputTokens: Math.max(0, input(value)), outputTokens: value.outputTokens, cachedReadTokens: value.cachedInputTokens, cachedWriteTokens: value.cacheWriteInputTokens });
const SLOT_MS = 600_000;
const slotOf = time => Math.floor(time / SLOT_MS);

export class SessionUsage {
  // `spent`: what is not told yet, by thread and by the ten minutes it was used in: `{ at, value }`, `at` the last of it.
  // `handing`: what of it was taken and is not written to Coda yet, each as `spent` is, kept for what is told as the turn goes (`keeping`).
  // `early`: as `spent`, of the responses ended whose count has not come.
  seen = new Map(); started = new Set(); spent = new Map(); early = new Map(); models = new Map(); handing = [];
  constructor({ now = Date.now } = {}) { this.now = now; }
  // What Codex tells of the session's threads, as codex-acp's event handler is given it; `at`: when it came.
  notice({ method, params }, at = this.now()) {
    if (method === 'turn/started') this.started.add(params.turn.id);
    else if (method === 'thread/tokenUsage/updated') this.count(params, at);
    else if (method === 'rawResponse/completed') { if (this.started.has(params.turnId)) this.add(this.early, params.threadId, counts(params.usage), at); }
    else if (method === 'item/started' || method === 'item/completed') {
      // The model a subagent was spawned on, when the spawn says one; else it runs on its parent's.
      const { item } = params, spawned = item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent' ? item.receiverThreadIds : item.type === 'subAgentActivity' ? [item.agentThreadId] : [];
      if (typeof item.model === 'string' && item.model) for (const threadId of spawned) this.models.set(threadId, item.model);
    }
  }
  count({ threadId, turnId, tokenUsage }, at) {
    const total = counts(tokenUsage.total), last = counts(tokenUsage.last), before = this.seen.get(threadId), early = this.early.get(threadId);
    this.seen.set(threadId, total);
    this.early.delete(threadId);
    if (!this.started.has(turnId)) return;
    const grown = before && FIELDS.every(field => total[field] >= before[field]);
    let increase = !before ? last : grown ? Object.fromEntries(FIELDS.map(field => [field, total[field] - before[field]])) : last;
    for (const each of early?.values() ?? []) {
      const part = Object.fromEntries(FIELDS.map(field => [field, Math.min(increase[field], each.value[field])]));
      this.add(this.spent, threadId, part, each.at);
      increase = Object.fromEntries(FIELDS.map(field => [field, increase[field] - part[field]]));
    }
    this.add(this.spent, threadId, increase, at);
  }
  // The thread is another from here on. The responses whose count had not come are counted by what they said: no count of the
  // thread to come has them in its increase.
  moved(threadId) {
    for (const { at, value } of this.early.get(threadId)?.values() ?? []) this.add(this.spent, threadId, value, at);
    this.early.delete(threadId); this.seen.delete(threadId);
  }
  add(to, threadId, value, at) {
    if (none(value)) return;
    const slots = to.get(threadId) ?? to.set(threadId, new Map()).get(threadId), slot = slotOf(at), before = slots.get(slot);
    slots.set(slot, { at: Math.max(at, before?.at ?? at), value: sum(before?.value ?? counts(), value) });
  }
  // The usage of what was counted since the last answer, or null where nothing was. `rootThreadId`: the session's own thread. `own`: its
  // model as `{ model }` (Codex's) or `{ service, asked }` (a service's), null where that is not known: then told as `chosen`, the session's
  // model as Coda has it, with times alone; so is a part with no name to be told by.
  take(rootThreadId, own, chosen, keeping = false) {
    const usage = this.tell(this.spent, rootThreadId, own, chosen);
    if (usage && keeping) this.handing.push(this.spent);
    if (usage) this.spent = new Map();
    return usage;
  }
  // What is not written to Coda yet, as `take` would tell it now; nothing is taken.
  unsaid(rootThreadId, own, chosen) {
    const all = new Map();
    for (const [threadId, slots] of [...this.handing, this.spent, this.early].flatMap(spent => [...spent])) {
      const sums = all.get(threadId) ?? all.set(threadId, new Map()).get(threadId);
      for (const [slot, { at, value }] of slots) { const before = sums.get(slot); sums.set(slot, before ? { at: Math.max(at, before.at), value: sum(before.value, value) } : { at, value }); }
    }
    return this.tell(all, rootThreadId, own, chosen);
  }
  tell(counted, rootThreadId, own, chosen) {
    const spent = [...counted].flatMap(([threadId, slots]) => [...slots].map(([slot, each]) => ({ threadId, slot, ...each })));
    if (!spent.length) return null;
    const now = slotOf(this.now()), timed = spent.some(({ slot }) => slot !== now);
    const all = spent.map(({ value }) => value).reduce(sum), four = told(all);
    const ownModel = own?.asked ?? own?.model, turn = tellable(own).asked ?? tellable({ asked: chosen }).asked, buckets = new Map();
    // Usage by model, where a subagent runs on another model than its parent: each bucket needs a name to be told, as the parent's
    // is known, and a subagent's is on the parent's service when the parent is on one (a thread runs on one provider). With times,
    // Codex's own models are told as asked: the row Coda counts the turn on (its `countUsage`), so that its tokens and turns stay one row.
    for (const { threadId, slot, at, value } of spent) {
      const asked = threadId === rootThreadId ? ownModel : this.models.get(threadId) ?? ownModel;
      let label = tellable(own?.service ? { service: own.service, asked } : timed ? { asked } : own && { model: asked });
      if (!label.asked && !label.model) label = timed && turn ? { ...label, asked: turn } : null;
      const key = JSON.stringify([label, timed ? slot : null]), before = buckets.get(key);
      buckets.set(key, { label, at: Math.max(at, before?.at ?? at), value: before ? sum(before.value, value) : value });
    }
    const named = [...buckets.values()], parts = named.map(({ value }) => told(value));
    // Where Codex tells more cached than input, a part would be below 0 and is told as 0: what it lacks is taken off the others, for
    // the parts to be the total.
    let lack = named.reduce((sum, { value }) => sum + Math.max(0, -input(value)), 0);
    for (const part of parts) { const less = Math.min(lack, part.inputTokens); part.inputTokens -= less; lack -= less; }
    const breakdown = (timed || named.length > 1) && named.every(({ label }) => label)
      ? named.map(({ label, at }, i) => ({ ...label, ...(timed ? { at: new Date(at).toISOString() } : {}), ...parts[i] })).filter(part => !timed || Object.keys(four).some(field => part[field] > 0)) : [];
    return { totalTokens: four.inputTokens + four.outputTokens + four.cachedReadTokens + four.cachedWriteTokens, ...four, thoughtTokens: all.reasoningOutputTokens,
      ...(breakdown.length ? { breakdown } : {}) };
  }
}

// The usage of the sessions of this process. Whatever goes wrong with it is logged and stays here: a turn ends, fails and is tried
// again as it would without.
export function codexUsage({ now = Date.now } = {}) {
  const sessions = new Map(), held = new Map(), states = new Map();
  const of = rootThreadId => sessions.get(rootThreadId) ?? sessions.set(rootThreadId, new SessionUsage({ now })).get(rootThreadId);
  const safely = (work, fallback = null) => { try { return work(); } catch (error) { process.stderr.write(`Codex 用量统计出错：${error.message}\n`); return fallback; } };
  const named = sessionState => {
    const model = bare(sessionState.codaModel), requested = sessionState.codaRequested;
    return [sessionState.sessionId, requested ?? (model && !services.served(model) ? { model } : null), model];
  };
  const take = sessionState => of(sessionState.sessionId).take(...named(sessionState), !!usages.changed);
  const usages = {
    // Given by what tells of it as the turn goes (toldAsItGoes): called with the session whose count has changed.
    changed: null,
    notice: (rootThreadId, notification) => safely(() => { of(rootThreadId).notice(notification); if (['thread/tokenUsage/updated', 'rawResponse/completed'].includes(notification.method)) usages.changed?.(rootThreadId); }),
    // What a thread with no handler says that counts: the start of a turn, and its count, the first and the latest of each ten minutes,
    // with when each came.
    held({ method, params }) {
      if (method !== 'turn/started' && method !== 'thread/tokenUsage/updated') return;
      safely(() => {
        const at = now(), kept = { notification: { method, params }, at };
        const each = held.get(params.threadId) ?? held.set(params.threadId, { starts: [], first: null, last: new Map() }).get(params.threadId);
        if (method === 'turn/started') each.starts.push(kept);
        else { each.first ??= kept; each.last.set(slotOf(at), kept); }
      });
    },
    // The session tells of the thread as its subagent: what was kept of it is counted as the thread's own events are.
    claim(rootThreadId, threadId) {
      const each = held.get(threadId);
      held.delete(threadId);
      if (each) for (const kept of new Set([...each.starts, each.first, ...each.last.values()])) if (kept) safely(() => of(rootThreadId).notice(kept.notification, kept.at));
      if (each) usages.changed?.(rootThreadId);
    },
    // The session goes on in another thread of Codex's.
    moved: sessionId => safely(() => of(sessionId).moved(sessionId)),
    // A prompt of the session begins: its state is what the usage told as the process ends (`ended`) is named by.
    began(sessionState) { states.set(sessionState.sessionId, sessionState); },
    // The usage a prompt of the session answers with. Its own model as it is told: the service and model asked of it when this prompt was
    // bound to them (providers.mjs), else Codex's own model's name (none for a service's model that was not bound: unknown).
    take: sessionState => safely(() => take(sessionState)),
    // The error `error` a prompt ends with (`RequestError`, codex-acp's), with what was used in its data's `_meta.coda.usage`, all else
    // of it as it was; itself where nothing was used, or its data is no object to add to (what was used is then the next answer's).
    failed: (error, sessionState, RequestError) => safely(() => {
      let { code, message, data } = error;
      if (!(error instanceof RequestError)) {
        // As the ACP library answers an error that is not its own.
        if (['ZodError', 'AbortError'].includes(error?.name)) return error;
        code = -32603; message = 'Internal error';
        try { data = error.message ? JSON.parse(error.message) : {}; } catch { data = { details: error.message }; }
      }
      if (data != null && (typeof data !== 'object' || Array.isArray(data))) return error;
      const used = services.usage(sessionState, take(sessionState));
      return used ? new RequestError(code, message, { ...data, _meta: { ...data?._meta, coda: { ...data?._meta?.coda, usage: used } } }) : error;
    }, error),
    // What the session used that no answer told, as its Codex process ended.
    ended: sessionId => safely(() => { const state = states.get(sessionId); return state ? services.usage(state, take(state)) : null; }),
    // What the session used that is not written to Coda yet, as an answer would tell it now; and that what was taken of it is written.
    unsaid(sessionId) { const state = states.get(sessionId); return state ? services.usage(state, of(sessionId).unsaid(...named(state))) : null; },
    written: sessionId => { of(sessionId).handing = []; },
  };
  return usages;
}
export const usage = codexUsage();

// What is used is told Coda as the turn goes, where its `initialize` takes that (`fromCoda`, each message as Coda sent it). `write` writes
// a message to Coda; `written` is told each as it is written, and right after an answer to a prompt, or a report with usage, writes what is left.
export function toldAsItGoes(write, usages = usage) {
  const prompts = new Map(), live = new LiveUsage({ read: usages.unsaid, say: write });
  return {
    fromCoda({ method, id, params }) {
      if (method === 'initialize' && takesLiveUsage(params)) { live.enabled = true; usages.changed = sessionId => live.changed(sessionId); }
      else if (live.enabled && method === 'session/prompt' && id != null) prompts.set(id, params?.sessionId);
    },
    written(message) {
      if (!live.enabled) return;
      const answered = message.method === undefined && prompts.has(message.id);
      if (!answered && !(message.method === '_coda/wait' && message.params.usage)) return;
      const sessionId = answered ? prompts.get(message.id) : message.params.sessionId;
      if (answered) prompts.delete(message.id);
      usages.written(sessionId); live.handed(sessionId);
    },
  };
}

const patches = [
  // ChatGPT groups usage by thread source and turn trigger. ACP has no trigger information here, so default its
  // sessions and prompts to manual chat. Codex creates and tags its native subagents internally (subagent).
  // Leave resumed threads intact and keep the adapter's own title request separate from composer input.
  // Where Coda is told as the turn goes, each response's own usage is asked for too, without the response itself.
  ['const response = await this.codexClient.threadStart({', '$&\n      threadSource: "user",\n      ...(codaUsage.changed && { experimentalRawEvents: true }),', 1],
  ['        requestAttestation: false', '$&,\n        ...(codaUsage.changed && { optOutNotificationMethods: ["rawResponseItem/completed"] })', 1],
  ['const response = await dependencies.codexClient.threadFork({', '$&\n    threadSource: "user",', 1],
  ['return await this.codexClient.runTurn({', '$&\n      turnTrigger: "composer",', 1],
  ['const { thread: epThread } = await this.client.threadStart({', '$&\n      threadSource: "thread_title",', 1],
  // Every notification of the session's threads, as the thread says it: the session's own, and each subagent's with its own thread ID.
  ['      this.discover(session, event);\n      session.current.dispatch(event);', '      codaUsage.notice(subscription.rootSessionId, event);\n      this.discover(session, event);\n      session.current.dispatch(event);', 1],
  ['        if (eventThreadId !== childSessionId) return;\n        this.discover(session, childEvent);', '        if (eventThreadId !== childSessionId) return;\n        codaUsage.notice(session.current.rootSessionId, childEvent);\n        this.discover(session, childEvent);', 1],
  // A thread's notification with no handler is kept, not dropped, and counted once the session tells of the thread (a subagent's first turn may begin before that).
  ['      if (handler) {\n        handler(notification);\n      }\n      return;', '      if (handler) {\n        handler(notification);\n      } else {\n        codaUsage.held(notification);\n      }\n      return;', 1],
  ['      session.children.add(childSessionId);\n      this.client.onServerNotification(childSessionId,', '      session.children.add(childSessionId);\n      codaUsage.claim(session.current.rootSessionId, childSessionId);\n      this.client.onServerNotification(childSessionId,', 1],
  ['    let recoverableSessionFailure = sessionState.sessionFailure;\n    sessionState.currentTurnId = null;', '$&\n    codaUsage.began(sessionState);', 1],
  // A prompt is answered with what its turn used, whichever way it ends (a command, a turn, a stop, a failure the session records).
  // Applies to the source providers.mjs patched: its answers are the ones that say the service and model.
  ['this.buildPromptUsage(sessionState.lastTokenUsage)', 'codaUsage.take(sessionState)', 4],
];
// Fails loudly once the locked adapter changes.
export function countedCodexUsage(source) {
  for (const [before, after, count] of patches) {
    if (source.split(before).length !== count + 1) throw new Error('codex-acp usage patch no longer matches the locked adapter');
    source = source.replaceAll(before, after);
  }
  return `import { usage as codaUsage } from ${JSON.stringify(import.meta.url)};\n${source.replace(/^#![^\n]*\n/, '')}`;
}
