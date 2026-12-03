// The main turns Kimi's ACP does not tell, from its main wire (observe.mjs `main`). Its ACP passes on only the turn its own
// prompt drives. While Kimi has a goal it begins a turn of its own after each turn ends, toward that goal; a prompt that
// reaches it while such a turn is going is queued, and its ACP answers it at once though it runs later.
// So the goal is told as a timer that fires again after each turn (docs/agent-protocol.md「_coda/wait」): `handling` through
// each of its turns, which Coda takes up as turns of their own, `waiting` between them, `done` once the goal is no longer
// active, `failed` with the reason when the last main turn before that failed (Kimi pauses its goal after a turn fails). A Coda prompt Kimi answered at once without running it is held: its answer waits for the turn that runs it, the
// first of Coda's prompts' turns that began after it was sent, none of the earlier prompts' own taken ahead of it. A prompt whose turn failed is answered with that failure
// (errors.mjs), which Kimi's ACP answers as `end_turn`. What is said in a goal's turn or a held prompt's is told as
// this session's updates; a turn from before this agent process (`startedAt`) is another process's and is not told, but
// one still going keeps Kimi busy: a prompt Kimi answered at once is held until the turn of its own begins.
// What a prompt's turn's steps used (the wire's `usage.record`, summed by the turn) is told with that prompt's answer
// (usage.mjs), held with it when the answer is; a failed answer says none.
import { failedAnswer, turnFailure } from './errors.mjs';
import { sumUsage, withUsage } from './usage.mjs';

const CONTINUES = '目标未完成前，每轮结束后自动继续';
// How Kimi's ACP answers a turn that ended so.
const STOPPED = { cancelled: 'cancelled', blocked: 'refusal' };

export class KimiTurns {
  constructor({ sessionId, startedAt = 0, pending = new Map() }) {
    this.sessionId = sessionId; this.startedAt = startedAt;
    // The goal as told ({ id, active, state, turn, failure }) and as the wire last left it. Main turns going, those whose
    // content is told, and those from before this process still going (another process's, whose content is not told but
    // which keeps Kimi busy). The Coda prompts' turns as they began, each the earliest prompt of Coda's not settled
    // yet — a held answer bound to it, one still waiting for its answer keeping it — when each main turn began (its id), the span of each that ended — turns back to back as one, kept while a prompt
    // sent inside it may still be answered — the prompts held, and what each user turn's steps used (its id), told with
    // the answer of the prompt whose turn it ran. The prompts answered as stopped while still queued, by when they were
    // sent: the turn that runs each of them, when it begins, is nobody's. The prompts of Coda's whose answers are not
    // passed on yet, by count (the relay's): when each was sent, and a user turn ended that one of them may still claim
    // is kept for it (drop), that answer's failure and usage its own.
    this.goal = null; this.latest = null; this.going = new Set(); this.stale = new Set(); this.telling = new Set();
    this.users = []; this.held = []; this.began = new Map(); this.spans = []; this.dead = [];
    this.spent = new Map();
    this.pending = pending;
    // The id of the compaction going, told as `compaction_update` (docs/agent-protocol.md): Kimi's ACP says it in text only.
    this.compaction = null;
  }
  // The prompt sent at `sentAt`, the `seq`th of Coda's, as its answer asks after it: the turn of Coda's prompts that
  // runs it (the first begun since and unclaimed that is no earlier prompt's own, null once none), and whether Kimi
  // still has it queued — no such turn begun, or the one that
  // did still going, while some turn is: one from before this process, or one that was going as the prompt was sent
  // and has ended since (its span). `hold` holds on it.
  ask(sentAt, seq) {
    this.drop(sentAt);
    this.spans = this.spans.filter(span => span.end >= sentAt);
    const user = this.users.find(u => claimable(u, sentAt, seq)) ?? null;
    const busy = this.going.size > 0 || this.stale.size > 0 || this.spans.some(span => span.begin <= sentAt && sentAt <= span.end);
    return { user, queued: user ? !user.ended : busy };
  }
  // Holds `answer`, Kimi's answer to the `seq`th of Coda's prompts, sent at `sentAt`, when Kimi did not run that prompt
  // yet (ask): false when it is to be passed on now.
  hold(sentAt, seq, answer) {
    const { user, queued } = this.ask(sentAt, seq);
    if (!queued) return false;
    if (user) { user.claimed = true; this.telling.add(user.turnId); }
    this.held.push({ sentAt, seq, answer, turnId: user?.turnId });
    return true;
  }
  // Whether Kimi still has the prompt sent at `sentAt` queued, without holding its answer: a Coda that stopped while
  // the answer waited on its look answers on it as stopped instead (relay.mjs).
  queued(sentAt, seq) { return this.ask(sentAt, seq).queued; }
  // What `main` tells Coda, in order: the goal's waits, what its turns and held prompts' turns said, and held answers due.
  read(main = []) {
    const told = [];
    for (const entry of main) {
      if (entry.type === 'goal') this.noteGoal(entry, told);
      else if (entry.type === 'turn') this.begin(entry, told);
      else if (entry.type === 'ended') this.end(entry, told);
      else if (entry.type === 'span') this.span(entry.begin, entry.end);
      else if (entry.type === 'compaction') this.compact(entry, told);
      else if (entry.type === 'usage') this.spent.set(entry.turnId, sumUsage(this.spent.get(entry.turnId), entry.usage));
      else if (entry.type === 'update' && this.telling.has(entry.turnId)) told.push(update(this.sessionId, entry.update));
    }
    return told;
  }
  // The main agent's context is being compacted, auto or at Coda's `/compact`: told when it begins and when it ends, under one
  // id. One that began before this process is told only at its end.
  compact({ phase, time }, told) {
    this.compaction ??= `${this.sessionId}:${time}`;
    told.push(update(this.sessionId, { sessionUpdate: 'compaction_update', compactionId: this.compaction,
      status: { begin: 'in_progress', complete: 'completed', cancel: 'failed' }[phase], error: phase === 'cancel' ? '压缩已取消' : null }));
    if (phase !== 'begin') this.compaction = null;
  }
  // The goal as the wire now leaves it. The one told goes on while it is this one and active; otherwise it ends, once its
  // turn did, and this one is told if active.
  noteGoal(entry, told) {
    this.latest = entry;
    const goal = this.goal;
    if (open(goal)) {
      goal.active = goal.id === entry.id && entry.active;
      if (goal.active || goal.turn !== undefined) return;
      this.finish(told);
    }
    this.start(told);
  }
  start(told) {
    const latest = this.latest;
    if (!latest?.active || this.goal?.id === latest.id) return;
    this.goal = { id: latest.id, active: true, state: 'waiting', turn: undefined, failure: null };
    told.push(wait({ sessionId: this.sessionId, waitId: latest.id, state: 'waiting', kind: 'timer', title: latest.title || 'Kimi 目标',
      detail: CONTINUES, recurring: true, stoppable: false }));
  }
  begin({ turnId, kind, time }, told) {
    // A turn from before this process is another process's, not told — but one still going keeps Kimi busy, so a
    // prompt Kimi answers at once is held until the turn of its own begins.
    if (time < this.startedAt) { this.stale.add(turnId); this.began.set(turnId, time); return; }
    if (this.going.has(turnId)) return;
    this.going.add(turnId);
    this.began.set(turnId, time);
    if (kind === 'goal') {
      // The goal's turn before it ended, though Kimi writes that end after this start.
      if (open(this.goal) && this.goal.turn !== undefined) this.settle(told);
      if (!open(this.goal)) return;
      this.goal.turn = turnId;
      this.telling.add(turnId);
      this.say(told, 'handling');
    } else if (kind === 'user') {
      // The turn of a prompt answered as stopped while it was still queued: it runs still, but it is nobody's —
      // what it says and uses is told to no one, and the prompts behind it wait for the turns of their own.
      if (this.dead.length && this.dead[0] <= time) { this.dead.shift(); return; }
      const user = { turnId, time, ended: false, claimed: false, owner: undefined, failure: null };
      this.users.push(user);
      // The turn is the earliest prompt of Coda's not settled yet — one whose answer has not arrived or has not been
      // passed on (the relay's pending), or one whose answer is held here — that has no turn of its own: a prompt
      // behind it cannot take the turn ahead of it, held or not. A held answer is bound to the turn; one still waiting
      // keeps it for its answer to say which it is.
      const waiting = [...this.pending].map(([seq, at]) => ({ seq, at }))
        .concat(this.held.flatMap(h => h.turnId === undefined ? [{ seq: h.seq, at: h.sentAt }] : []));
      const mine = waiting.filter(w => w.at <= time && !this.users.some(u => u.owner === w.seq))
        .sort((a, b) => a.at - b.at)[0];
      if (mine) {
        user.owner = mine.seq;
        const held = this.held.find(h => h.turnId === undefined && h.seq === mine.seq);
        if (held) { held.turnId = turnId; user.claimed = true; this.telling.add(turnId); }
      }
    }
  }
  end({ turnId, reason, error, time }, told) {
    const began = this.began.get(turnId);
    if (began !== undefined) { this.began.delete(turnId); this.span(began, time); }
    if (this.stale.delete(turnId)) return;
    if (!this.going.delete(turnId)) return;
    this.telling.delete(turnId);
    const failure = turnFailure(reason, error);
    const user = this.users.find(u => u.turnId === turnId);
    if (user) { user.ended = true; user.failure = failure; }
    if (open(this.goal)) this.goal.failure = failure;
    if (this.goal?.turn === turnId) this.settle(told);
    const i = this.held.findIndex(h => h.turnId === turnId);
    if (i >= 0) {
      const { answer } = this.held.splice(i, 1)[0];
      // The held answer is told once the turn that ran it ended, with what that turn's steps used.
      const usage = this.spent.get(turnId) ?? null;
      this.spent.delete(turnId);
      told.push(failure ? failedAnswer(answer, failure) : withUsage(answered(answer, STOPPED[reason] ?? 'end_turn'), usage));
    } else if (failure) this.spent.delete(turnId);
  }
  // How the turn of the prompt sent at `sentAt` failed, once it ended so; null otherwise. For an answer not held.
  failure(sentAt, seq) {
    const user = this.users.find(u => u.ended && claimable(u, sentAt, seq));
    return user ? user.failure : null;
  }
  // What the turn of the prompt sent at `sentAt` used, once that turn ended; null otherwise. For an answer not held, and
  // taken once, with the answer that follows the turn it ran. A turn from before the prompt was sent is not its own.
  take(sentAt, seq) {
    this.drop(sentAt);
    const user = this.users.find(u => u.ended && claimable(u, sentAt, seq));
    if (!user) return null;
    user.claimed = true;
    const usage = this.spent.get(user.turnId) ?? null;
    this.spent.delete(user.turnId);
    return usage;
  }
  // The turns of prompts answered already are let go: no answer asks after a turn that began before it was sent. A
  // turn ended that a prompt whose answer is not passed on yet may still claim is kept for it — that answer may arrive
  // behind a newer prompt's — so its failure and usage stay that prompt's own, not the newer's (the prompts not yet
  // answered, by when they were sent).
  drop(sentAt) {
    if (this.users.every(user => user.time >= sentAt || !user.ended)) return;
    this.users = this.users.filter(user => user.time >= sentAt || !user.ended
      || !user.claimed && [...this.pending.values()].some(at => at <= user.time));
  }
  // A main turn's span of occupancy, begin to end: a prompt Kimi answered at once was queued behind it, and one sent
  // inside it is held until the turn of its own begins. Turns back to back are one span.
  span(begin, end) {
    const last = this.spans.at(-1);
    if (last && begin <= last.end) last.end = Math.max(last.end, end);
    else this.spans.push({ begin, end });
  }
  // The goal's turn is over: it waits for the next, or ends, and the goal that replaced it is told.
  settle(told) {
    this.goal.turn = undefined;
    if (this.goal.active) this.say(told, 'waiting'); else this.finish(told);
    this.start(told);
  }
  // The goal is no longer active: done, or failed as the last main turn did.
  finish(told) {
    const failure = this.goal.failure;
    if (!failure) { this.say(told, 'done'); return; }
    this.say(told, 'failed', { ...(failure.kind === 'quota_exhausted' ? { title: '额度不足' } : {}), detail: failure.message.slice(0, 4000) });
  }
  say(told, state, more = {}) {
    this.goal.state = state;
    told.push(wait({ sessionId: this.sessionId, waitId: this.goal.id, state, ...more }));
  }
  // The prompt sent at `sentAt`, still queued, is answered as stopped (relay.mjs): the turn that runs it is nobody's.
  // The one already begun is claimed on the spot — what it says, fails on and uses is told to no one — and only a
  // prompt whose turn has not begun leaves the marker its turn consumes when it does (begin).
  stopped(sentAt, seq) {
    const { user } = this.ask(sentAt, seq);
    if (user) { user.claimed = true; this.spent.delete(user.turnId); }
    else this.dead.push(sentAt);
  }
  // Coda stopped: Kimi's ACP cannot stop a turn it does not drive, so a held prompt is answered as stopped now, and what its
  // turn says if it still runs is not told — a prompt whose turn has not begun leaves it to nobody (stopped). What a
  // still-running turn used is never any answer's — except the turn of a prompt still waiting for its own answer, whose
  // usage is kept for that answer to say.
  cancel() {
    for (const held of this.held) {
      this.telling.delete(held.turnId);
      if (held.turnId === undefined) this.dead.push(held.sentAt);
    }
    for (const turnId of this.spent.keys()) if (!this.users.some(u => !u.claimed && u.turnId === turnId)) this.spent.delete(turnId);
    return this.held.splice(0).map(held => answered(held.answer, 'cancelled'));
  }
  // The files no longer read as understood: the goal ends, and held answers are passed on as Kimi gave them.
  lost() {
    const told = [];
    if (this.compaction) this.compact({ phase: 'cancel' }, told);
    if (open(this.goal)) { this.goal.turn = undefined; this.say(told, 'failed'); }
    this.going.clear(); this.stale.clear(); this.telling.clear(); this.users = []; this.began.clear(); this.spans = []; this.dead = []; this.spent.clear();
    return [...told, ...this.held.splice(0).map(held => held.answer)];
  }
}

const open = goal => goal?.state === 'waiting' || goal?.state === 'handling';
// The turn the prompt sent at `sentAt` — the `seq`th of Coda's — may claim: begun since it was sent, unclaimed and not
// another prompt's kept. A turn an earlier prompt of Coda's still owns (`owner`, its count) is not a later one's to
// answer with; one that belongs to no prompt told here is any's that runs it.
const claimable = (user, sentAt, seq) => !user.claimed && user.time >= sentAt && (user.owner === undefined || user.owner === seq);
const wait = params => ({ jsonrpc: '2.0', method: '_coda/wait', params });
const update = (sessionId, value) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } });
const answered = (answer, stopReason) => ({ ...answer, result: { ...answer.result, stopReason } });
