// The controller of a pool of managed accounts, for the machine that hosts them: how many Codex processes run at once (a token
// lease goes before a quota reading), each account's last quota reading (kept briefly and shared by those asking at once), and
// which accounts are cooling down after a rate limit or an exhausted quota. Nothing here holds a token: the snapshots say
// only what state an account is in, and of its last quota reading only what lib/quota-summary.mjs takes of it. What reads
// (`readQuota`, `leaseTokens`) and the clock (`now`) are handed in.
import { SignInAgain, TransientError, faultOf } from './errors.mjs';
import { summarizeQuota } from './quota-summary.mjs';

const KINDS = ['rate_limited', 'quota_exhausted'];
// The longest a service may ask to wait (30 days); a cooldown past what a time can say is no cooldown.
export const MAX_RETRY_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
// A model's name is kept only when it is plain (and not shaped like a token); no free text of a caller or of the service is kept.
const MODEL = /^[\w.:/-]{1,64}$/;
const plainModel = model => typeof model === 'string' && MODEL.test(model) && model.split('.').length < 3;
// What crosses the pool's edge as a failure: one of the four kinds, made anew and said as the kind says it (whatever message the
// error had stays behind); anything unrecognized is temporary.
const fault = error => { const kind = faultOf(error) ?? new TransientError(); return new kind.constructor(undefined, kind); };

export class AccountPool {
  #at; #now; #readQuota; #leaseTokens; #max; #quotaSlots; #ttl; #rateMs; #exhaustedMs;
  #high = []; #low = []; #running = 0; #quotaRunning = 0;
  #quota = new Map(); #inflight = new Map(); #epoch = new Map(); #login = new Map(); #cooldowns = new Map();
  // The generation of an account's state: what began before it changed (invalidation, forgetting) does not write back.
  #generation(account) { return this.#epoch.get(account) ?? this.#epoch.set(account, 0).get(account); }
  #bump(account) { this.#epoch.set(account, this.#generation(account) + 1); }
  constructor({ at, now = Date.now, readQuota, leaseTokens, maxConcurrency = 2, quotaTtlMs = 30_000,
    rateLimitCooldownMs = 60_000, exhaustedCooldownMs = 30 * 60_000 } = {}) {
    this.#at = at; this.#now = now; this.#readQuota = readQuota; this.#leaseTokens = leaseTokens; this.#max = maxConcurrency;
    // One slot stays for tokens while quota readings run, unless it is the only one.
    this.#quotaSlots = Math.max(1, maxConcurrency - 1);
    this.#ttl = quotaTtlMs; this.#rateMs = rateLimitCooldownMs; this.#exhaustedMs = exhaustedCooldownMs;
  }
  #run(queue, task, quota) {
    return new Promise((resolve, reject) => { queue.push({ task, quota, resolve, reject }); this.#pump(); });
  }
  #pump() {
    while (this.#running < this.#max) {
      const job = this.#high.shift() ?? (this.#quotaRunning < this.#quotaSlots ? this.#low.shift() : undefined);
      if (!job) return;
      this.#running++; if (job.quota) this.#quotaRunning++;
      Promise.resolve().then(job.task).then(job.resolve, job.reject).finally(() => {
        this.#running--; if (job.quota) this.#quotaRunning--;
        this.#pump();
      });
    }
  }
  #state(account) { return this.#login.get(account) ?? this.#login.set(account, { signedIn: null, fault: null }).get(account); }
  // What an operation on an account found: signing in again is needed, or not; a temporary failure changes nothing about the login.
  #settle(account, failure) {
    const state = this.#state(account);
    if (!failure) { state.signedIn = true; state.fault = null; return; }
    if (failure instanceof SignInAgain) state.signedIn = false;
    state.fault = failure.code;
  }
  // The tokens of an account, with their generation and expiry; ahead of every quota reading.
  async lease(account, options) {
    const epoch = this.#generation(account);
    try {
      const lease = await this.#run(this.#high, () => this.#leaseTokens(account, this.#at, options), false);
      if (this.#generation(account) === epoch) this.#settle(account);
      return lease;
    } catch (error) {
      const failure = fault(error);
      if (this.#generation(account) === epoch) this.#settle(account, failure);
      throw failure;
    }
  }
  // The account's quota, from a reading not older than the cache's time, or one under way, or a new one.
  quota(account, { force = false } = {}) {
    const cached = this.#quota.get(account);
    if (!force && cached && this.#now() - cached.at < this.#ttl) return Promise.resolve(cached.result);
    const reading = this.#inflight.get(account);
    if (reading) return reading;
    const epoch = this.#generation(account);
    const started = this.#run(this.#low, () => this.#readQuota(account, this.#at), true).then(result => {
      if (this.#generation(account) === epoch) { this.#quota.set(account, { result, at: this.#now() }); this.#settle(account); }
      return result;
    }, error => {
      const failure = fault(error);
      if (this.#generation(account) === epoch) this.#settle(account, failure);
      throw failure;
    }).finally(() => {
      if (this.#inflight.get(account) === started) this.#inflight.delete(account);
    });
    this.#inflight.set(account, started);
    return started;
  }
  // After a switch, reset, login or removal: the next reading is a new one, and one under way is not kept.
  invalidateQuota(account) {
    for (const key of account === undefined ? [...this.#epoch.keys(), ...this.#quota.keys(), ...this.#inflight.keys()] : [account]) {
      this.#quota.delete(key); this.#inflight.delete(key); this.#bump(key);
    }
  }
  forget(account) { this.invalidateQuota(account); this.#login.delete(account); this.#cooldowns.delete(account); }
  // An account turned away by the service: for a rate limit a short while, or what the service said; for an exhausted quota until
  // it resets, or a long while. Only the kind, the times and a plain model name are kept.
  reportFault({ accountId, kind, retryAfterMs, resetAt, model }) {
    if (typeof accountId !== 'string' || !accountId || !KINDS.includes(kind)) throw new Error('没有指明哪个账号、哪一种故障');
    const now = this.#now(), reset = resetAt === undefined ? NaN : new Date(resetAt).getTime();
    const wait = kind === 'rate_limited' ? (Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : this.#rateMs)
      : Number.isFinite(reset) && reset > now ? reset - now : this.#exhaustedMs;
    if ((retryAfterMs !== undefined && !(retryAfterMs <= MAX_RETRY_AFTER_MS)) || !Number.isFinite(new Date(now + wait).getTime())) throw new Error('冷却的时间超出范围');
    const until = now + wait, known = this.#cooldowns.get(accountId);
    if (known && known.until > until) return this.getCooldown(accountId);
    this.#cooldowns.set(accountId, { kind, until, ...(plainModel(model) ? { model } : {}) });
    return this.getCooldown(accountId);
  }
  getCooldown(accountId) {
    const each = this.#cooldowns.get(accountId);
    if (!each) return null;
    const now = this.#now();
    if (each.until <= now) { this.#cooldowns.delete(accountId); return null; }
    const { until, ...rest } = each;
    return { ...rest, until: new Date(until).toISOString(), remainingMs: until - now };
  }
  statusSnapshot() {
    for (const account of [...this.#cooldowns.keys()]) this.getCooldown(account);
    const ids = new Set([...this.#login.keys(), ...this.#cooldowns.keys(), ...this.#quota.keys()]);
    return { accounts: [...ids].map(accountId => {
      const state = this.#login.get(accountId) ?? { signedIn: null, fault: null }, cached = this.#quota.get(accountId);
      return { accountId, signedIn: state.signedIn, fault: state.fault, quotaAt: cached ? new Date(cached.at).toISOString() : null,
        quota: cached ? summarizeQuota(cached.result) : null, cooldown: this.getCooldown(accountId) };
    }) };
  }
}
