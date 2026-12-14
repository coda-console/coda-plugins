// SDK headless sessions do not automatically generate the CLI's topic title.
// Use the same native generator as the ACP adapter, without blocking the event
// pump or asking the main conversation to produce extra output.
// A borrowed (isolated) session's title is told inside the turn whose result it follows, so that it travels with that turn's
// execution to the borrower: its prompt is answered once the title settles, within `timeout`, or at once when the session is
// let go (`signal`). A generator that stalls never holds the turn longer than that. Whether `work` finished in time.
export const TITLE_WAIT_MS = 15_000;
export async function settleTitle(work, { signal, timeout = TITLE_WAIT_MS } = {}) {
  if (signal?.aborted) return false;
  let timer, abort;
  try {
    return await Promise.race([
      Promise.resolve().then(work).catch(() => {}).then(() => true),
      new Promise(resolve => {
        timer = setTimeout(() => resolve(false), timeout);
        abort = () => resolve(false);
        signal?.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export class SessionTitle {
  context = ''; settled = false; pending = null; last = null; epoch = 0;
  // The last rename begun, settled or not: one an attempt given up began still lands, and what is stored is read after it.
  writing = null;
  constructor({ sdk, query, cwd, sessionId, publish, alive, onError = () => {} }) {
    Object.assign(this, { sdk, query, cwd, sessionId, publish, alive, onError });
  }
  append(text) { if (!this.settled) this.context = (this.context + text).slice(-1000); }
  refresh(generate = false) {
    // Serialize reads/generation; a result arriving during the initial read
    // must still get its chance to generate a title.
    const epoch = this.epoch;
    this.pending = (this.pending ?? Promise.resolve()).then(() => this.update(generate, epoch))
      .catch(error => this.onError(error)).catch(() => {});
    return this.pending;
  }
  // The attempts going are given up (one that stalls past what a borrowed turn waits for it): a refresh after this does not wait
  // on them, and what they come to later is neither stored nor told, but a rename already begun is waited for before the title
  // is read again (`writing`). Their context stays, for the next attempt.
  abandon() { this.epoch++; this.pending = null; }
  async update(generate, epoch = this.epoch) {
    const alive = () => epoch === this.epoch && this.alive();
    await this.writing;
    if (!alive()) return;
    const info = await this.sdk.getSessionInfo(this.sessionId, { dir: this.cwd });
    // Given up while it read (a borrowed turn ran out, and the session may wake in another query since): nothing more is asked.
    if (!alive()) return;
    let title = info?.customTitle;
    if (!title && generate && !this.settled && this.context.trim().length >= 10 &&
        typeof this.query.generateSessionTitle === 'function') {
      title = await this.query.generateSessionTitle(this.context.trim(), { persist: false });
      if (!alive()) return;
      // A /rename completed while generation was in flight takes precedence.
      const current = await this.sdk.getSessionInfo(this.sessionId, { dir: this.cwd });
      if (!alive()) return;
      if (current?.customTitle) title = current.customTitle;
      else if (typeof title === 'string' && title.trim()) {
        const write = this.sdk.renameSession(this.sessionId, title, { dir: this.cwd });
        this.writing = Promise.resolve(write).catch(() => {});
        await write;
      }
    }
    if (!alive() || typeof title !== 'string' || !title.trim()) return;
    title = title.replace(/\s+/g, ' ').trim();
    this.settled = true; this.context = '';
    if (title !== this.last) { await this.publish(title); this.last = title; }
  }
}
