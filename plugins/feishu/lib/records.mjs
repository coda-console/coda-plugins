// The records of a machine's Feishu accounts, as its records commands (scripts/accounts.mjs, scripts/resources.mjs) print them
// and as its hub (lib/hub.mjs) writes one account's again at once when a renewal renews its login or finds it dead: on the host
// (`feishu.host`), per account of `feishu.accounts`, its `feishu/account@1` record, saying only its alias, App ID, site,
// whether it can be leased now (`state`), who signed in, which sign-in it is (`sessionVersion`, the login's random name, '' with
// none), which App Secret it has (`secretVersion`, a short hash of it, '' with none) and, for a login Feishu gave no
// refresh_token, until when it can be leased (`usableUntil`). An account that runs as its bot by default is never `ready`, but `signed_out`: a
// machine with an older version of this plugin, which the host leases no such account (lib/hub.mjs), takes the only `ready` one when
// asked for none, and must not count it. What it is, and its user's own state, are said by the record's labels `identity: bot` and
// `user` (`runsAsBot`, `userState`), which an older version passes over (a field its schema does not know would make it drop the
// record), and, to who reads the records, by `userName`. And its `coda/resource@1` record, the account's type on the resources page. Elsewhere none. An account whose login
// file cannot be read needs signing in again; the others are as they are. No token or secret is in them.
import { createHash } from 'node:crypto';
import { recordKey } from './config.mjs';
import { FRESH_FOR_MS, generation, loginProblem } from './oauth.mjs';
import { StoreError, readToken } from './store.mjs';

// What `userName` says of an account that runs as its bot by default: an older version shows it as who signed in.
const BOT = '机器人（应用身份，需飞书插件 0.3.0 或更高）';
// Whether an account's record says it runs as its bot by default.
export const runsAsBot = record => record.labels?.identity === 'bot';
// Its user's state, whatever its default identity, as it was when the record was written.
export const userState = record => runsAsBot(record) ? record.labels.user : record.spec.state;

// A version of the account's App Secret, which names it without giving it away: '' with none. Another default identity is another
// version, so that no machine (nor one with an older version of this plugin) uses the lease it kept of the identity before.
export const secretVersion = account => account.appSecret
  ? createHash('sha256').update(`feishu-secret-v1\0${account.alias}\0${account.appId}\0${account.appSecret}${account.identity === 'bot' ? '\0bot' : ''}`).digest('hex').slice(0, 12) : '';

// The login of the account, null when it is not signed in or not configured; `StoreError` when its file cannot be read.
const loginOf = (account, stateDir) => account.problem ? null : readToken(account.alias, stateDir);
const broken = error => { if (!(error instanceof StoreError)) throw error; };

// Whether its user can be leased. `ready`: signed in, the token valid or renewable; `signed_out`: no login;
// `needs_sign_in`: a login that can no longer be used; `unconfigured`: the App ID, the App Secret or the
// site is missing or wrong.
function state(account, login, now) {
  if (account.problem) return 'unconfigured';
  if (!login) return 'signed_out';
  return loginProblem(account, login, now) ? 'needs_sign_in' : 'ready';
}

// The `feishu/account@1` record of one account of lib/config.mjs's (with its App Secret).
export function accountRecord(account, stateDir = process.env.CODA_PLUGIN_STATE, now = Date.now()) {
  const bot = account.identity === 'bot';
  const said = user => bot ? { state: account.problem ? 'unconfigured' : 'signed_out', userName: BOT } : { state: user };
  const labels = user => bot ? { labels: { identity: 'bot', user } } : {};
  const spec = { account: account.alias, appId: account.appId, site: account.baseUrl, secretVersion: secretVersion(account) };
  let login;
  try { login = loginOf(account, stateDir); } catch (error) {
    broken(error);
    return { key: recordKey(account.alias), spec: { ...spec, userName: '', ...said('needs_sign_in'), sessionVersion: '' }, ...labels('needs_sign_in') };
  }
  const user = login?.user ?? {}, own = state(account, login, now);
  return { key: recordKey(account.alias), spec: { ...spec, userName: user.name || user.enName || '', ...said(own), sessionVersion: login?.session ?? '',
    ...(login && !login.refreshToken ? { usableUntil: login.expiresAt - FRESH_FOR_MS } : {}) }, ...labels(own) };
}

// `config`: lib/config.mjs's, with each account's App Secret.
export const accountRecords = (config, stateDir = process.env.CODA_PLUGIN_STATE, now = Date.now()) =>
  config.isHost ? config.accounts.map(account => accountRecord(account, stateDir, now)) : [];

const SIGN_IN = { installed: true, installable: false, note: '用飞书扫码或打开链接授权这个应用；重新登录会替换本机保管的凭据。' };
const BOT_SIGN_IN = { ...SIGN_IN, note: '这个账号默认用机器人身份，不用登录就能用，临时改用用户身份时才要登录。别的机器提示「还没有登录」的，请更新那台机器的飞书插件。' };
const oneLine = (text, most) => text.replace(/\s+/g, ' ').trim().slice(0, most);
const iso = ms => new Date(ms).toISOString();
const logout = alias => ({ label: '退出登录', action: 'logout', args: { alias }, confirm: '退出该飞书账号并清除本机刷新凭据？' });

const siteOf = baseUrl => ({ label: '站点', value: baseUrl === 'https://open.larksuite.com' ? 'Lark' : '飞书' });
// The row of an account's bot, for one that runs as it by default: nothing to sign in to or out of.
const botRow = account => ({ name: oneLine(account.alias, 80), buttons: [], values: [siteOf(account.baseUrl), { label: '默认身份', value: '机器人' },
  { label: '文档所有者', value: oneLine(account.ownerEmail, 80) || '未填写' }] });

// The row of a signed-in account: who, the site and the state of its tokens, with「退出登录」. It is the user's identity, the
// account's default one or not.
function resource(account, login, now) {
  const user = login.user ?? {}, site = siteOf(login.baseUrl);
  const identity = account.identity === 'bot' ? { label: '身份', value: '用户（临时切换时用）' } : { label: '默认身份', value: '用户' };
  const row = ([first, ...rest]) => ({ name: oneLine(user.name || user.enName || account.alias, 80), values: [first, identity, ...rest], buttons: [logout(account.alias)] });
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
// cannot be read says so, with sign-in and「退出登录」, which clears the file. One that runs as its bot by default has the bot's row first.
export function resourceRecord(account, stateDir = process.env.CODA_PLUGIN_STATE, now = Date.now()) {
  const head = { type: recordKey(account.alias), title: oneLine(`飞书 · ${account.alias}`, 40) };
  const record = spec => ({ key: recordKey(account.alias), spec: { ...head, ...spec } });
  if (account.problem) return record({ resources: [{ name: '未完成配置', values: [], error: oneLine(account.problem, 80), buttons: [] }] });
  const bot = account.identity === 'bot', first = bot ? [botRow(account)] : [], signIn = bot ? BOT_SIGN_IN : SIGN_IN;
  let login;
  try { login = loginOf(account, stateDir); } catch (error) {
    broken(error);
    return record({ resources: [...first, { name: oneLine(account.alias, 80), values: [], error: '凭据文件损坏，请重新登录', buttons: [logout(account.alias)] }], signIn });
  }
  return record({ resources: login ? [...first, resource(account, login, now)] : first, signIn });
}

export const resourceRecords = (config, stateDir = process.env.CODA_PLUGIN_STATE, now = Date.now()) =>
  config.isHost ? config.accounts.map(account => resourceRecord(account, stateDir, now)) : [];
