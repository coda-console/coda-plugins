// The records of a machine's Feishu accounts, as its records commands (scripts/accounts.mjs, scripts/resources.mjs) print them
// and as its hub (lib/hub.mjs) writes one account's again at once when a renewal renews its login or finds it dead: on the host
// (`feishu.host`), per account of `feishu.accounts`, its `feishu/account@1` record, saying only its alias, App ID, site,
// whether it can be leased now (`state`), who signed in, which sign-in it is (`sessionVersion`, the login's random name, '' with
// none), which App Secret it has (`secretVersion`, a short hash of it, '' with none) and, for a login Feishu gave no
// refresh_token, until when it can be leased (`usableUntil`); and its `coda/resource@1` record, the
// account's type on the resources page. Elsewhere none. An account whose login file cannot be read needs signing in again; the
// others are as they are. No token or secret is in them.
import { createHash } from 'node:crypto';
import { recordKey } from './config.mjs';
import { FRESH_FOR_MS, generation, loginProblem } from './oauth.mjs';
import { StoreError, readToken } from './store.mjs';

// A version of the account's App Secret, which names it without giving it away: '' with none.
export const secretVersion = account => account.appSecret
  ? createHash('sha256').update(`feishu-secret-v1\0${account.alias}\0${account.appId}\0${account.appSecret}`).digest('hex').slice(0, 12) : '';

// The login of the account, null when it is not signed in or not configured; `StoreError` when its file cannot be read.
const loginOf = (account, stateDir) => account.problem ? null : readToken(account.alias, stateDir);
const broken = error => { if (!(error instanceof StoreError)) throw error; };

// `ready`: signed in, its token valid or renewable; `signed_out`: no login; `needs_sign_in`: a login that can no longer be used;
// `unconfigured`: the App ID, the App Secret or the site is missing or wrong.
function state(account, login, now) {
  if (account.problem) return 'unconfigured';
  if (!login) return 'signed_out';
  return loginProblem(account, login, now) ? 'needs_sign_in' : 'ready';
}

// The `feishu/account@1` record of one account of lib/config.mjs's (with its App Secret).
export function accountRecord(account, stateDir = process.env.CODA_PLUGIN_STATE, now = Date.now()) {
  const spec = { account: account.alias, appId: account.appId, site: account.baseUrl, secretVersion: secretVersion(account) };
  let login;
  try { login = loginOf(account, stateDir); } catch (error) {
    broken(error);
    return { key: recordKey(account.alias), spec: { ...spec, state: 'needs_sign_in', userName: '', sessionVersion: '' } };
  }
  const user = login?.user ?? {};
  return { key: recordKey(account.alias), spec: { ...spec, state: state(account, login, now), userName: user.name || user.enName || '', sessionVersion: login?.session ?? '',
    ...(login && !login.refreshToken ? { usableUntil: login.expiresAt - FRESH_FOR_MS } : {}) } };
}

// `config`: lib/config.mjs's, with each account's App Secret.
export const accountRecords = (config, stateDir = process.env.CODA_PLUGIN_STATE, now = Date.now()) =>
  config.isHost ? config.accounts.map(account => accountRecord(account, stateDir, now)) : [];

const SIGN_IN = { installed: true, installable: false, note: '用飞书扫码或打开链接授权这个应用；重新登录会替换本机保管的凭据。' };
const oneLine = (text, most) => text.replace(/\s+/g, ' ').trim().slice(0, most);
const iso = ms => new Date(ms).toISOString();
const logout = alias => ({ label: '退出登录', action: 'logout', args: { alias }, confirm: '退出该飞书账号并清除本机刷新凭据？' });

// The row of a signed-in account: who, the site and the state of its tokens, with「退出登录」.
function resource(account, login, now) {
  const user = login.user ?? {}, site = { label: '站点', value: login.baseUrl === 'https://open.larksuite.com' ? 'Lark' : '飞书' };
  const row = values => ({ name: oneLine(user.name || user.enName || account.alias, 80), values, buttons: [logout(account.alias)] });
  const problem = loginProblem(account, login, now);
  if (problem === 'account_changed') return { ...row([site, { label: '登录', value: '需重新登录' }]), error: '应用或站点已更换，请重新登录' };
  const token = problem === 'no_refresh_token' ? '已过期，需重新登录' : login.expiresAt > now ? '有效' : '已过期，使用时续期';
  const values = [site, { label: '访问令牌', value: token, time: iso(login.expiresAt) }];
  let error;
  if (!login.refreshToken) {
    values.push({ label: '续期', value: '不可续期' });
    error = problem ? '访问令牌已到期且没有 refresh_token：请开启「刷新 user_access_token」并发布后重新登录'
      : '没有 refresh_token：请开启「刷新 user_access_token」并发布后重新登录';
  } else if (login.refreshFailure?.generation === generation(login.refreshToken)) {
    values.push({ label: '续期', value: '已失效' });
    error = '登录已失效，请重新登录';
  } else values.push({ label: '续期', value: '自动续期', ...(login.refreshExpiresAt ? { time: iso(login.refreshExpiresAt) } : {}) });
  return { ...row(values), ...(error ? { error } : {}) };
}

// The `coda/resource@1` record of one account (with its App Secret): one whose App ID or Secret is missing says so and offers no
// sign-in; one not signed in has no resource; one signed in shows who, the site and the state of its tokens; one whose login file
// cannot be read says so, with sign-in and「退出登录」, which clears the file.
export function resourceRecord(account, stateDir = process.env.CODA_PLUGIN_STATE, now = Date.now()) {
  const head = { type: recordKey(account.alias), title: oneLine(`飞书 · ${account.alias}`, 40) };
  const record = spec => ({ key: recordKey(account.alias), spec: { ...head, ...spec } });
  if (account.problem) return record({ resources: [{ name: '未完成配置', values: [], error: oneLine(account.problem, 80), buttons: [] }] });
  let login;
  try { login = loginOf(account, stateDir); } catch (error) {
    broken(error);
    return record({ resources: [{ name: oneLine(account.alias, 80), values: [], error: '凭据文件损坏，请重新登录', buttons: [logout(account.alias)] }], signIn: SIGN_IN });
  }
  return record({ resources: login ? [resource(account, login, now)] : [], signIn: SIGN_IN });
}

export const resourceRecords = (config, stateDir = process.env.CODA_PLUGIN_STATE, now = Date.now()) =>
  config.isHost ? config.accounts.map(account => resourceRecord(account, stateDir, now)) : [];
