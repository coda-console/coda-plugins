// Usage told while a turn goes (Coda's docs/agent-protocol.md「实时用量」): what a session has used that no answer, error or `_coda/wait`
// has handed over yet, in all, as `_meta.coda.liveUsage` of a `session_info_update`; `null` where there is none. Only for a Coda that says
// it takes it (`enabled`). It is for showing alone: what is handed over is told whole, as if none of this were.
// A session is told of at most once a second, the latest only and the last always; right after a batch is handed over it is told of again,
// whatever the second, and what waited to be told is dropped with it.
// This file is the same in the claude, codex, antigravity and opencode plugins (they share no code): change the four together.
export const LIVE_INTERVAL_MS = 1000;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Whether the client whose `initialize` says `params` takes it.
export const takesLiveUsage = params => record(params?.clientCapabilities?._meta?.coda?.liveUsage);

export class LiveUsage {
  enabled = false; sessions = new Map();
  // `read(sessionId)`: what of the session is not handed over, in the shape of a batch's `usage`, null for none; it changes nothing.
  // `say(message)`: writes a message to Coda, in order with the batches.
  constructor({ read, say }) { Object.assign(this, { read, say }); }
  // What is not handed over may have changed: told now, or as the second since the last is over.
  changed(sessionId) {
    if (!this.enabled || typeof sessionId !== 'string') return;
    const session = this.of(sessionId);
    if (session.timer) session.due = true; else this.tell(sessionId, session);
  }
  // A batch of the session, or an answer that had none, has just been written.
  handed(sessionId) {
    if (this.enabled && typeof sessionId === 'string') this.tell(sessionId, this.of(sessionId), true);
  }
  forget(sessionId) { clearTimeout(this.sessions.get(sessionId)?.timer); this.sessions.delete(sessionId); }
  of(sessionId) { return this.sessions.get(sessionId) ?? this.sessions.set(sessionId, { timer: null, due: false, said: 'null' }).get(sessionId); }
  tell(sessionId, session, always = false) {
    clearTimeout(session.timer); session.timer = null; session.due = false;
    let usage;
    try { usage = this.read(sessionId) ?? null; } catch (error) { process.stderr.write(`实时用量统计出错：${error.message}\n`); return; }
    const said = JSON.stringify(usage);
    if (!always && said === session.said) return;
    session.said = said;
    session.timer = setTimeout(() => { session.timer = null; if (session.due) this.tell(sessionId, session); }, LIVE_INTERVAL_MS);
    session.timer.unref?.();
    this.say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'session_info_update', _meta: { coda: { liveUsage: usage } } } } });
  }
}
