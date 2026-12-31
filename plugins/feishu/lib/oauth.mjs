// Feishu / Lark user login of a self-built app: the OAuth Device Flow (RFC 8628) and the renewal of its user_access_token with
// the refresh_token, which Feishu rotates. `fetch`, `now` and `sleep` can be given in place of Node's (tests run without a network).
// What leaves here as an error never carries a token or the App Secret.
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readToken, tokenMatchesAccount, writeToken } from './store.mjs';

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const MAX_INTERVAL = 60, MAX_POLLS = 200, MAX_TIMER_MS = 2 ** 31 - 1;
// A user_access_token with more than this left is used as it is.
export const FRESH_FOR_MS = 5 * 60_000;
// Feishu's codes for a refresh_token that will never work again: revoked, used, invalid (or of the old format), expired.
export const TERMINAL_REFRESH_CODES = [20064, 20073, 20026, 20037];
// Feishu's code for a failure of its own worth one more try.
const RETRY_CODE = 20050, RETRY_AFTER_MS = 300;

// `code` says what failed: `needs_sign_in` (signing in again is the only way), `aborted`, `denied`, `expired`, `transient`,
// or `rejected` (Feishu refused, for another reason). `reason`, why a renewal could not be had, in fixed words: `not_signed_in`,
// `account_changed`, `no_refresh_token`, `login_expired` (the refresh_token is dead), or the code for the others.
export class FeishuAuthError extends Error {
  constructor(message, code, reason = code) { super(message); this.code = code; this.reason = reason; }
}
const SIGN_IN_AGAIN = '请到「设置 › 环境 › 飞书」重新登录该飞书账号';
const notSignedIn = account => new FeishuAuthError(`飞书账号「${account.alias}」还没有登录，${SIGN_IN_AGAIN}`, 'needs_sign_in', 'not_signed_in');

// Why a login can give no lease now, in `FeishuAuthError`'s reasons: `not_signed_in`, `account_changed`, `no_refresh_token` (its
// token has five minutes or less left and cannot be renewed), `login_expired`; null when it can (its token fresh, or renewable).
// The records (lib/records.mjs), the resources (scripts/resources.mjs) and the leases all judge an account by it.
export function loginProblem(account, login, now) {
  if (!login) return 'not_signed_in';
  if (!tokenMatchesAccount(login, account)) return 'account_changed';
  if (login.expiresAt - now > FRESH_FOR_MS) return null;
  if (!login.refreshToken) return 'no_refresh_token';
  return login.refreshFailure?.generation === generation(login.refreshToken) ? 'login_expired' : null;
}

const defaults = options => ({ fetch: globalThis.fetch, now: Date.now, sleep: (ms, signal) => delay(ms, undefined, { signal }), ...options });
// A refresh_token's generation: which one a refresh failure is about, without keeping it twice.
export const generation = refreshToken => createHash('sha256').update(refreshToken).digest('hex').slice(0, 16);
// What Feishu said of a failure, short and on one line.
const upstream = body => String(body?.error_description ?? body?.msg ?? body?.error ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);

// A request's answer as `{ status, ok, body }` (body {} when it is not JSON); a transport failure throws.
async function call(fetch, url, init) {
  const response = await fetch(url, init);
  let body;
  try { body = await response.json(); } catch (error) { if (init.signal?.aborted) throw error; body = {}; }
  return { status: response.status, ok: response.ok, body: body && typeof body === 'object' ? body : {} };
}
const post = (fetch, url, fields, headers = {}, signal) => call(fetch, url, { method: 'POST', signal, body: new URLSearchParams(fields).toString(),
  headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...headers } });
const tokenUrl = account => `${account.baseUrl}/open-apis/authen/v2/oauth/token`;
const succeeded = ({ ok, body }) => ok && typeof body.access_token === 'string' && body.access_token && (body.code ?? 0) === 0;

// Starts a device authorization: `{ deviceCode, userCode, verificationUri, expiresIn, interval }` (seconds).
export async function requestDeviceCode(account, options = {}) {
  const { fetch, signal } = defaults(options);
  const basic = Buffer.from(`${account.appId}:${account.appSecret}`).toString('base64');
  const { ok, status, body } = await post(fetch, `${account.accountsBaseUrl}/oauth/v1/device_authorization`,
    { client_id: account.appId, scope: account.scopes }, { authorization: `Basic ${basic}` }, signal);
  const verificationUri = body.verification_uri_complete || body.verification_uri;
  if (!ok || body.error || (body.code ?? 0) !== 0 || typeof body.device_code !== 'string' || typeof body.user_code !== 'string' || typeof verificationUri !== 'string') {
    const said = upstream(body);
    throw new FeishuAuthError(`飞书没有发出设备码（HTTP ${status}${said ? `：${said}` : ''}）。请核对 App ID 与 App Secret，并确认设置里的权限（scopes）都已在开放平台为应用开通、应用已发布版本`, 'rejected');
  }
  return { deviceCode: body.device_code, userCode: body.user_code, verificationUri,
    expiresIn: Number.isFinite(body.expires_in) ? body.expires_in : 240, interval: Number.isFinite(body.interval) ? body.interval : 5 };
}

const aborted = () => new FeishuAuthError('登录已取消', 'aborted');
const expired = () => new FeishuAuthError('二维码 / 设备码已过期，请重新登录', 'expired');

// Waits for the user to authorize the device: Feishu's token answer (`access_token`, `refresh_token`, `expires_in`, …). Asks
// every `interval` seconds, 5 more after `slow_down`, 1 more after a transport failure or a server error (at most 60), until
// the code expires or at most 200 times. Neither a wait nor a poll still out goes past the code's expiry. What is left is
// read once for each (whole milliseconds), so that a timer is never given none.
export async function pollDeviceToken(account, device, options = {}) {
  const { fetch, now, sleep, signal } = defaults(options);
  const deadline = now() + device.expiresIn * 1000;
  let interval = device.interval;
  for (let poll = 0; poll < MAX_POLLS; poll++) {
    const remaining = Math.floor(deadline - now());
    if (remaining <= 0) throw expired();
    try { await sleep(Math.min(interval * 1000, remaining), signal); } catch (error) { if (signal?.aborted) throw aborted(); throw error; }
    if (signal?.aborted) throw aborted();
    const left = Math.floor(deadline - now());
    if (left <= 0) throw expired();
    const expiry = AbortSignal.timeout(Math.min(left, MAX_TIMER_MS));
    let answer;
    try {
      answer = await post(fetch, tokenUrl(account), { grant_type: DEVICE_GRANT, device_code: device.deviceCode, client_id: account.appId, client_secret: account.appSecret },
        {}, signal ? AbortSignal.any([signal, expiry]) : expiry);
    } catch {
      if (signal?.aborted) throw aborted();
      if (expiry.aborted) throw expired();
      interval = Math.min(interval + 1, MAX_INTERVAL);
      continue;
    }
    if (succeeded(answer)) return answer.body;
    if (answer.status >= 500) { interval = Math.min(interval + 1, MAX_INTERVAL); continue; }
    const { error } = answer.body;
    if (error === 'authorization_pending') continue;
    if (error === 'slow_down') { interval = Math.min(interval + 5, MAX_INTERVAL); continue; }
    if (error === 'access_denied') throw new FeishuAuthError('飞书用户拒绝了授权', 'denied');
    if (error === 'expired_token' || error === 'invalid_grant') throw expired();
    const said = upstream(answer.body);
    throw new FeishuAuthError(`飞书没有发出登录凭据（HTTP ${answer.status}${said ? `：${said}` : ''}）`, 'rejected');
  }
  throw expired();
}

// Who signed in, as far as Feishu says; null when it cannot be read, which does not fail the login. Cancelled, it fails.
export async function fetchUserInfo(account, accessToken, options = {}) {
  const { fetch, signal } = defaults(options);
  let user = null;
  try {
    const { ok, body } = await call(fetch, `${account.baseUrl}/open-apis/authen/v1/user_info`,
      { headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' }, signal });
    const data = body.data;
    if (ok && (body.code ?? 0) === 0 && data && typeof data === 'object') {
      const field = name => typeof data[name] === 'string' && data[name] ? data[name] : null;
      user = { openId: field('open_id'), unionId: field('union_id'), userId: field('user_id'), name: field('name'), enName: field('en_name') };
    }
  } catch {}
  if (signal?.aborted) throw aborted();
  return user;
}

const seconds = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;
// The login kept of a device authorization's token answer; `session` names this login (no secret), the same across renewals.
function loginOf(account, body, user, at) {
  const refreshIn = seconds(body.refresh_token_expires_in, null);
  return { alias: account.alias, appId: account.appId, baseUrl: account.baseUrl, accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : null,
    expiresAt: at + seconds(body.expires_in, 7200) * 1000, refreshExpiresAt: refreshIn === null ? null : at + refreshIn * 1000,
    scope: typeof body.scope === 'string' ? body.scope : account.scopes, user, updatedAt: at, refreshFailure: null, session: randomUUID() };
}

// A whole sign-in: the device code, told `onCode({ url, code })` (awaited) before the wait for the user, then the login kept.
// The login, without its tokens: `{ user, refreshToken }` says whether Feishu gave a refresh_token (it does only when the
// app has「刷新 user_access_token」enabled and published).
export async function deviceLogin(account, { onCode, stateDir = process.env.CODA_PLUGIN_STATE, ...options } = {}) {
  const device = await requestDeviceCode(account, options);
  await onCode({ url: device.verificationUri, code: device.userCode });
  const body = await pollDeviceToken(account, device, options);
  const user = await fetchUserInfo(account, body.access_token, options);
  const login = loginOf(account, body, user, defaults(options).now());
  if (options.signal?.aborted) throw aborted();
  writeToken(login, stateDir);
  return { user, refreshToken: login.refreshToken !== null };
}

// Keeps each account's user_access_token valid: one renewal at a time per account in this process, which every caller
// asking meanwhile shares. `onRenewed(account)` is awaited once a renewed login is kept.
export class TokenRefresher {
  #running = new Map();
  constructor({ stateDir = process.env.CODA_PLUGIN_STATE, onRenewed = async () => {}, ...options } = {}) {
    this.stateDir = stateDir; this.onRenewed = onRenewed; this.options = defaults(options);
  }

  // The account's login with a user_access_token valid for more than five minutes, renewed when it is not.
  ensureValidToken(account) {
    const running = this.#running.get(account.alias);
    if (running) return running;
    const work = this.#ensure(account).finally(() => this.#running.delete(account.alias));
    this.#running.set(account.alias, work);
    return work;
  }

  async #ensure(account) {
    const at = this.options.now(), login = readToken(account.alias, this.stateDir), problem = loginProblem(account, login, at);
    if (problem === 'not_signed_in') throw notSignedIn(account);
    if (problem === 'account_changed')
      throw new FeishuAuthError(`飞书账号「${account.alias}」的应用或站点已更换，${SIGN_IN_AGAIN}`, 'needs_sign_in', problem);
    if (problem === 'no_refresh_token')
      throw new FeishuAuthError(`飞书账号「${account.alias}」没有 refresh_token：请在开放平台为应用开启「刷新 user_access_token」并发布版本，然后${SIGN_IN_AGAIN}`, 'needs_sign_in', problem);
    if (problem === 'login_expired') throw new FeishuAuthError(`飞书账号「${account.alias}」的登录已失效，${SIGN_IN_AGAIN}`, 'needs_sign_in', problem);
    if (login.expiresAt - at > FRESH_FOR_MS) return login;
    return this.#refresh(account, login);
  }

  // Before a retry and before what a renewal came to is kept or said, the login on disk is checked to be still the one renewed:
  // signed out meanwhile, it is not signed in; signed in again, the new login is the answer (renewed when it needs to be).
  async #refresh(account, login) {
    const { fetch, now, sleep } = this.options;
    let outcome = await this.#ask(fetch, account, login);
    if (outcome.kind === 'transient') {
      await sleep(RETRY_AFTER_MS);
      const moved = this.#moved(account, login);
      if (moved) return moved;
      outcome = await this.#ask(fetch, account, login);
    }
    const moved = this.#moved(account, login);
    if (moved) return moved;
    if (outcome.kind === 'ok') {
      const { body } = outcome, at = now(), refreshIn = seconds(body.refresh_token_expires_in, null);
      const renewed = { ...login, accessToken: body.access_token,
        refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : login.refreshToken,
        expiresAt: at + seconds(body.expires_in, 7200) * 1000, refreshExpiresAt: refreshIn === null ? login.refreshExpiresAt : at + refreshIn * 1000,
        ...(typeof body.scope === 'string' ? { scope: body.scope } : {}), updatedAt: at, refreshFailure: null };
      writeToken(renewed, this.stateDir);
      await this.onRenewed(account);
      return renewed;
    }
    if (outcome.kind === 'terminal') {
      // This refresh_token is marked dead, so that no one asks again.
      writeToken({ ...login, refreshFailure: { code: outcome.code, message: outcome.message, at: now(), generation: generation(login.refreshToken) } }, this.stateDir);
      throw new FeishuAuthError(`飞书账号「${account.alias}」的登录已失效（${outcome.message}），${SIGN_IN_AGAIN}`, 'needs_sign_in', 'login_expired');
    }
    throw new FeishuAuthError(`飞书账号「${account.alias}」续期失败：${outcome.message}`, outcome.kind === 'transient' ? 'transient' : 'rejected');
  }

  // Null while the login on disk is still `login`; otherwise what the account's login now is (`#ensure`).
  #moved(account, login) {
    const kept = readToken(account.alias, this.stateDir);
    if (!kept) throw notSignedIn(account);
    return kept.refreshToken === login.refreshToken && tokenMatchesAccount(kept, login) ? null : this.#ensure(account);
  }

  // One refresh request: `{ kind: 'ok', body }`, or `{ kind: 'terminal' | 'transient' | 'rejected', code, message }`.
  async #ask(fetch, account, login) {
    let answer;
    try {
      answer = await post(fetch, tokenUrl(account), { grant_type: 'refresh_token', refresh_token: login.refreshToken, client_id: account.appId, client_secret: account.appSecret });
    } catch { return { kind: 'transient', code: null, message: '连不上飞书' }; }
    if (succeeded(answer)) return { kind: 'ok', body: answer.body };
    const { status, body } = answer, code = Number.isInteger(body.code) && body.code !== 0 ? body.code : null;
    const message = upstream(body) || `HTTP ${status}`;
    if (TERMINAL_REFRESH_CODES.includes(code) || (code === null && body.error === 'invalid_grant')) return { kind: 'terminal', code: code ?? 'invalid_grant', message };
    if (code === RETRY_CODE || status >= 500) return { kind: 'transient', code, message };
    return { kind: 'rejected', code, message };
  }
}
