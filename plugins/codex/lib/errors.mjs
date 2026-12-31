// The four kinds of failure of a managed account, each with a `code` that survives serialization between processes and
// machines. Only `SignInAgain` is cured by signing in again; the others say the login is fine but the account or Codex is
// not available right now. What is said of a failure is fixed by its kind: what the service wrote is only read to tell the kind,
// and is never kept in an error, so that nothing in it (a token, say) can travel on.
// Only absolute reset times from the failed request are evidence. The account-wide rateLimits/read can contain several
// model pools, without identifying which one blocked this turn; do not schedule a retry from an unrelated window.
export const resetText = /\b(try again at |resets (?:at )?)(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)\b/gi;
export function quotaReset(error, data) {
  for (const text of [data.additionalDetails, data.message, data.details, error.message]) {
    if (typeof text !== 'string') continue;
    let body; try { body = JSON.parse(text); } catch {}
    // An HTTP failure quotes the response body inside its own sentence: `unexpected status 429 Too Many Requests: {…}, url: …`.
    const seconds = body ? body.error?.resets_at : Number(text.match(/"resets_at"\s*:\s*(\d{1,12})\b/)?.[1]);
    if (Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 253402300799)
      return new Date(seconds * 1000).toISOString();
    const time = [...text.matchAll(resetText)][0]?.[2];
    if (time && Number.isFinite(Date.parse(time)) && new Date(time).toISOString().slice(0, 19) === time.slice(0, 19))
      return new Date(time).toISOString();
  }
}

// A 429 that Codex reports as a plain HTTP failure carries the provider's response body in its message. Only the provider's
// own quota codes and wording establish exhaustion; any other 429 is a rate limit, whose "try again in 1.5s" is the wait.
export const providerQuota = /\b(?:insufficient_quota|quota_exceeded|usage_limit_reached)\b|exceeded your current quota|hit your usage limit/i;
export function suggestedWait(text) {
  const spoken = text.match(/try again in ((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)/i)?.[1];
  if (!spoken) return;
  const unit = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 };
  return Math.round([...spoken.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)].reduce((sum, [, n, u]) => sum + n * unit[u], 0));
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
export class Fault extends Error {
  constructor(message, { retryAfterMs, resetAt } = {}) {
    super(message ?? new.target.text);
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) this.retryAfterMs = Math.round(retryAfterMs);
    if (typeof resetAt === 'string' && ISO.test(resetAt) && Number.isFinite(Date.parse(resetAt))) this.resetAt = new Date(resetAt).toISOString();
  }
  toJSON() { return { code: this.code, message: this.constructor.text, retryAfterMs: this.retryAfterMs, resetAt: this.resetAt }; }
}
// A failure that only signing in again cures, of a managed account: its login missing, expired, unreadable or another's.
export class SignInAgain extends Fault {
  static text = '账号登录已失效，请在「设置 › 环境 › Codex」重新登录该账号';
  code = 'sign_in_again';
  constructor(message, { refreshCode } = {}) {
    super(message);
    if (['refresh_token_reused', 'refresh_token_expired', 'refresh_token_invalidated'].includes(refreshCode)) this.refreshCode = refreshCode;
  }
  toJSON() { return { ...super.toJSON(), ...this.refreshCode && { refreshCode: this.refreshCode } }; }
}
// A momentary rate limit (429).
export class RateLimitError extends Fault { static text = '该账号暂时被限流，请稍后再试'; code = 'rate_limited'; }
// A long window's quota used up; `resetAt` is when it comes back, an ISO time.
export class QuotaExhaustedError extends Fault { static text = '该账号的额度已用完'; code = 'quota_exhausted'; }
// Codex or the network temporarily failing: a timeout, an exit, a connection error, a 5xx, or anything not recognized.
export class TransientError extends Fault { static text = 'Codex 暂时不可用，请稍后再试'; code = 'transient'; }

const kinds = { sign_in_again: SignInAgain, rate_limited: RateLimitError, quota_exhausted: QuotaExhaustedError, transient: TransientError };
export const faultFromJSON = ({ code, retryAfterMs, resetAt, refreshCode } = {}) => kinds[code] ? new kinds[code](undefined, { retryAfterMs, resetAt, refreshCode }) : null;

// What a failure said, whole: its message, and what a reply of Codex's app-server kept of it (scripts/app-server.mjs).
const data = error => error?.data && typeof error.data === 'object' && !Array.isArray(error.data) ? error.data : {};
const said = error => [error?.message, error?.raw, data(error).message, data(error).details, data(error).additionalDetails, error?.data]
  .filter(text => typeof text === 'string').join('\n');

// The HTTP status of a failure, as it is given as such: on the error, in its data, or in the data's Codex error info.
const statusOf = error => {
  const info = data(error).codexErrorInfo, nested = info && typeof info === 'object' ? info.httpStatusCode ?? Object.values(info)[0]?.httpStatusCode : undefined;
  return [error?.status, data(error).httpStatusCode, nested].find(Number.isInteger);
};

// Whether what Codex said is that its login is gone, expired or revoked, or its file unreadable, or a managed account's login is
// no good: what signing in again cures. Any other failure of a reading (the network, a timeout, a server's error, Codex itself,
// a store that cannot be read) is not, and is left to fail the command. An HTTP status given as such decides; only without one are the
// words read, and a 401 in them only as a status ("Requested 401 tokens" is none).
export const needsSignIn = error => {
  if (error instanceof SignInAgain) return true;
  const status = statusOf(error);
  if (status !== undefined) return status === 401;
  const text = said(error);
  return /authentication required|not (logged|signed) in|unauthori[sz]ed|\b(?:status(?: code)?:? ?|http ?)401\b|\b401\s+unauthori[sz]ed\b|token[^.]*\b(expired|invalid|revoked)\b|auth\.json|failed to (load|read) auth/i.test(text) || !!refreshRejection(text);
};

// The pinned CLI translates OAuth codes into fixed diagnostics. Keep only the classification.
export function refreshRejection(text) {
  const code = text.match(/\brefresh_token_(?:reused|expired|invalidated)\b/)?.[0];
  if (code) return code;
  if (text.includes('your refresh token was already used')) return 'refresh_token_reused';
  if (text.includes('your refresh token has expired')) return 'refresh_token_expired';
  if (text.includes('your refresh token was revoked')) return 'refresh_token_invalidated';
}

const exhausted = /usage limit|quota exceeded/i;
const limited = /\b429\b|rate.?limit|too many requests/i;
const transient = /Codex 没有答复|Codex 提前退出了|\b(?:status(?: code)?:? ?|http ?)5\d\d\b|\b5\d\d (?:[A-Z]|error)|service unavailable|bad gateway|gateway time-?out|internal server error|overloaded|\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE)\b|fetch failed|network|timed? ?out|socket hang up/i;

// What kind of failure `error` is, as one of the four classes; null when it is none of them. An HTTP status given as such decides
// first (a 429 is a quota only in the quota's words), and any other status is none of the four, whatever its words; without one,
// a sign-in failure comes first, then the quota's words before the 429 that carries them, then a temporary failure.
export function faultOf(error) {
  if (error instanceof Fault) return error;
  const text = said(error), status = statusOf(error);
  const quota = data(error).codexErrorInfo === 'usageLimitExceeded' || providerQuota.test(text) || exhausted.test(text);
  const exhaustedNow = () => new QuotaExhaustedError(undefined, { resetAt: quotaReset({ message: text }, data(error)) });
  const limitedNow = () => new RateLimitError(undefined, { retryAfterMs: suggestedWait(text) });
  if (needsSignIn(error)) return new SignInAgain(undefined, { refreshCode: refreshRejection(text) });
  if (status === 429) return quota ? exhaustedNow() : limitedNow();
  if (status >= 500 && status <= 599) return new TransientError();
  if (status !== undefined) return data(error).codexErrorInfo === 'usageLimitExceeded' ? exhaustedNow() : null;
  if (quota) return exhaustedNow();
  if (limited.test(text)) return limitedNow();
  if (transient.test(text)) return new TransientError();
  return null;
}
