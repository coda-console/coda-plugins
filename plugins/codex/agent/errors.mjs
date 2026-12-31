import { usage } from './usage.mjs';
import { faultOf, providerQuota, quotaReset, resetText, suggestedWait } from '../lib/errors.mjs';

// codex-acp puts model-service errors in data.message, SDK-wrapped exceptions in data.details, and some configuration
// errors in a string data payload. Explain them in ACP's standard message so clients need not know those private shapes.
export function explainCodexError(message) {
  if (!message || typeof message !== 'object' || !('id' in message) || 'method' in message) return message;
  const error = message.error;
  if (!error || typeof error.message !== 'string') return message;
  const resetAt = error.data?._meta?.coda?.failure?.resetAt;
  const readable = text => resetAt ? text.replace(resetText, (_, prefix, time) => `${prefix}<t:${time}>`) : text;
  const parts = [readable(error.message)];
  for (const value of [error.data?.message, error.data?.details, error.data]) {
    const detail = typeof value === 'string' ? readable(value.trim()) : '';
    if (detail && !parts.some(part => part.includes(detail))) parts.push(detail);
  }
  const explained = parts.join('\n\n');
  return explained === error.message ? message : { ...message, error: { ...error, message: explained } };
}

// The ChatGPT login gone (docs/agent-protocol.md「需要重新登录」): Codex's own words when refreshing the access token fails for good
// (its refresh token expired, was already used or revoked, or the account was logged out or switched). Its `unauthorized` kind and a
// bare 401 or 403 also cover a wrong API key or a missing permission, which logging in again does not mend, so they stay unmarked.
const loginLost = /^Your access token could not be refreshed\b[^\n]*\bsign in again\b/;

function borrowedReason(error, fault = faultOf(error)) {
  const rejection = fault?.refreshCode;
  if (rejection) return `服务端拒绝刷新（${rejection}），请在出借机重新登录`;
  if (error.code === 'no_selection') return '出借机未选定可用的 Codex 账号，请在「设置 › 环境 › Codex」选择账号';
  if (error.code === 'no_account') return '托管机未选定可用的 Codex 账号，请在托管机的「设置 › 环境 › Codex」选择账号';
  if (error.code === 'sign_in_again') return '出借机的 Codex 账号已删除或登录不可用';
  return error.message;
}

export function borrowedError(error) {
  if (error.code !== -32000) return error;
  return { ...error, code: -32603, message: `出借的 Codex 认证失败：${borrowedReason(error)}` };
}

// Failures while handing a login to the app-server happen before it receives the turn.
export class CodexLoginError extends Error {
  constructor(error, label = '封装 Codex', borrowed = false) {
    const fault = faultOf(error), code = fault?.code ?? error.code;
    super(borrowed ? `出借的 Codex 认证失败：${borrowedReason(error, fault)}` : `${label} 没能登录 Codex 账号：${error.message}`);
    let failure;
    if (!borrowed && (code === 'sign_in_again' || code === 'no_selection' || loginLost.test(error.message)))
      failure = { kind: 'auth_required', login: 'Codex 账号' };
    else if (code === 'quota_exhausted')
      failure = { kind: code, ...(fault?.resetAt && { resetAt: fault.resetAt }) };
    else if (['transient', 'service_down', 'rate_limited'].includes(code) ||
      /workspace routing discovery failed|\b(?:proxy|certificate|DNS|TLS)\b|connection (?:refused|reset)|error sending request/i.test(error.message))
      failure = { kind: 'service_unavailable', input: 'not_accepted', ...(fault?.retryAfterMs && { retryAfterMs: fault.retryAfterMs }) };
    this.code = failure?.kind === 'auth_required' ? -32000 : -32603;
    this.data = failure ? { _meta: { coda: { failure } } } : undefined;
  }
}

// Native service facts, not a retry policy: Coda decides when/how often to try again. Explicit permanent kinds win over
// generic messages (in particular, quota failures also arrive as JSON-RPC Internal error).
export function codexFailureData(error, input) {
  const data = error.data && typeof error.data === 'object' && !Array.isArray(error.data) ? error.data : {};
  const info = data.codexErrorInfo;
  const reported = failure => ({ ...data, _meta: { ...data._meta, coda: { ...data._meta?.coda, failure } } });
  const quota = () => { const resetAt = quotaReset(error, data); return reported({ kind: 'quota_exhausted', ...(resetAt ? { resetAt } : {}) }); };
  if (info === 'usageLimitExceeded') return quota();
  const message = typeof data.message === 'string' ? data.message : typeof data.details === 'string' ? data.details : typeof error.data === 'string' ? error.data : error.message;
  let provider; try { provider = JSON.parse(message); } catch {}
  const status = provider?.status ?? (info && typeof info === 'object' ? Object.values(info)[0]?.httpStatusCode : null);
  if (loginLost.test(message?.trim()))
    return { ...reported({ kind: 'auth_required', login: 'ChatGPT 账号' }), ...(data.message || data.details ? {} : { details: message }) };
  const accepted = data._meta?.coda?.failure?.input === 'accepted' ? 'accepted' : input;
  if (status === 429 && info && typeof info === 'object' && 'httpConnectionFailed' in info) {
    const text = [data.additionalDetails, message].filter(value => typeof value === 'string').join('\n');
    if (providerQuota.test(text)) return quota();
    const retryAfterMs = suggestedWait(text);
    return { ...reported({ kind: 'service_unavailable', input: accepted, ...(retryAfterMs == null ? {} : { retryAfterMs }) }),
      ...(data.message || data.details ? {} : { details: error.message }) };
  }
  const permanent = ['usageLimitExceeded', 'unauthorized', 'contextWindowExceeded', 'sessionBudgetExceeded',
    'cyberPolicy', 'misalignmentPolicyViolation', 'sandboxError', 'threadRollbackFailed'].includes(info) || [401, 403].includes(status);
  const unavailableModel = provider?.type === 'error' && status === 400 && provider.error?.type === 'invalid_request_error' &&
    /^model ['"][^'"\r\n]+['"] is not enabled in rustponsesapi\.?$/.test(provider.error.message ?? '');
  const transport = info && typeof info === 'object' && ['httpConnectionFailed', 'responseStreamConnectionFailed',
    'responseStreamDisconnected', 'responseTooManyFailedAttempts'].some(kind => kind in info);
  const temporary = !permanent && (unavailableModel || (status >= 500 && status <= 599) ||
    ['internalServerError', 'serverOverloaded'].includes(info) ||
    (transport && (status == null || status >= 500)) ||
    (info === 'other' && message === 'Selected model is at capacity. Please try a different model.') ||
    (info == null && error.code === -32603 && message?.trim() === 'Internal error'));
  if (!temporary) return data;
  return { ...reported({ kind: 'service_unavailable', input: accepted }), ...(data.message || data.details ? {} : { details: error.message }) };
}

// A prompt's error says what the turn used before it (usage.mjs) beside its failure.
export const failedWithUsage = (error, sessionState, RequestError, usages = usage) =>
  usages.failed(error instanceof CodexLoginError ? new RequestError(error.code, error.message, error.data) : error, sessionState, RequestError);

// codex-acp 1.12 only throws quota/auth failures for plain ACP clients; other failed native turns look successful.
// Keep native failure data at the ACP boundary, even when the terminal notification has no preceding error event.
export function reportedCodexFailures(source) {
  const replacements = [
    ['function errorToResult(error51) {', `function errorToResult(error51) {
  if (error51 instanceof CodexLoginError) return new RequestError(error51.code, error51.message, error51.data).toResult();`],
    // The packaged runtime owns the credentials and must report its sign-in error directly.
    ['  async handleError(e) {', '  async handleError(e) {\n    if (e instanceof CodexLoginError) return;'],
    ['  async handleFailedTurn(turn) {\n    const activeFailure', `  async handleFailedTurn(turn) {
    if (!this.supportsTypedSessionFailures && turn.status === "failed" && this.failure === null) {
      this.failure = RequestError.internalError(this.createTurnErrorData(turn.error ?? {
        message: "Turn failed", codexErrorInfo: null, additionalDetails: null
      }));
      return;
    }
    const activeFailure`],
    ['    if (error51 === "usageLimitExceeded") {\n      this.failure = RequestError.internalError(',
      '    if (!this.isAuthenticationRequiredError(error51)) {\n      this.failure = RequestError.internalError('],
    ['    return createAgentTextMessageChunk(`${params.error.message}\n\n`);', '    return null;'],
    ['    return data;\n  }\n  handleTokenUsageUpdated(params) {',
      '    return codexFailureData({ code: -32603, message: error51.message, data }, "accepted");\n  }\n  handleTokenUsageUpdated(params) {'],
    ['      throw err;\n    } finally {\n      promptNotificationsActive = false;', `      const codaData = codexFailureData(err, sessionState.currentTurnId === null ? "not_accepted" : "accepted");
      throw failedWithUsage(codaData._meta?.coda?.failure ? new RequestError(err.code ?? -32603, err.message, codaData) : err, sessionState, RequestError);
    } finally {
      promptNotificationsActive = false;`],
  ];
  for (const [before, after] of replacements) {
    if (source.split(before).length !== 2) throw new Error('codex-acp error reporting patch no longer matches the locked adapter');
    source = source.replace(before, after);
  }
  return `import { CodexLoginError, codexFailureData, failedWithUsage } from ${JSON.stringify(import.meta.url)};\n${source.replace(/^#![^\n]*\n/, '')}`;
}
