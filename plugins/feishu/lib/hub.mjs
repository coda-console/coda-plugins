// The host of the space's Feishu logins (`feishu.host`): this machine keeps each account's refresh_token (lib/store.mjs) and
// gives the rest of the space, and its own `feishu-cli`, short leases: a user_access_token valid for more than five minutes with
// the account's App ID, App Secret and site, or, for the app itself (the bot), these alone, with no sign-in needed. A lease leaves through the stream `lease` of the account's `feishu/account@1` record
// alone, one request and one answer, never cached (`Cache-Control: no-store`), never through a call, a query or a record; here
// it is handed straight to the local socket (lib/remote.mjs). One `TokenRefresher` serves both, so that an account's
// refresh_token, which Feishu rotates, is never renewed twice at once. A renewal that renews the login or finds it no longer
// usable writes the account's records again at once (lib/records.mjs), so that the space stops routing to a dead login and the
// resources page shows the new expiry or the need to sign in again. What a failure says is fixed
// by its reason: nothing Feishu wrote is passed on. The App Secrets are read into memory by a small script Coda runs with the
// plugin's secrets (scripts/read-secrets.mjs), as the module starts and as the settings change; nothing of them is written or
// logged.
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { aliasOfKey, configOf } from './config.mjs';
import { FeishuAuthError, TokenRefresher } from './oauth.mjs';
import { accountRecord, resourceRecord } from './records.mjs';
import { StoreError } from './store.mjs';
import { IDENTITIES, KIND, MAX_BODY, PLUGIN, said, toJSON } from './wire.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/read-secrets.mjs', import.meta.url));
const RESOURCE = 'coda/resource@1';
export const NOT_HOSTED = '这台机器没有打开「托管飞书登录」（feishu.host）';
const HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: HEADERS });
const refuse = error => reply(error.status, { error: toJSON(error) });
const SIGN_IN = '请到托管机的「设置 › 环境 › 飞书」';
// What a renewal's failure says (oauth.mjs `reason`), and its HTTP status: fixed words, the account's alias their only part.
const AUTH_FAILURES = {
  not_signed_in: [401, alias => `飞书账号「${alias}」还没有登录：${SIGN_IN}登录`],
  account_changed: [401, alias => `飞书账号「${alias}」的应用或站点已更换：${SIGN_IN}重新登录`],
  no_refresh_token: [401, alias => `飞书账号「${alias}」不能续期：请在开放平台为应用开启「刷新 user_access_token」并发布版本，再${SIGN_IN}重新登录`],
  login_expired: [401, alias => `飞书账号「${alias}」的登录已失效：${SIGN_IN}重新登录`],
  transient: [503, alias => `飞书暂时连不上，飞书账号「${alias}」没能续期：请稍后再试`],
  rejected: [502, alias => `飞书拒绝为飞书账号「${alias}」续期：${SIGN_IN}查看，必要时重新登录`],
};

const collect = async stream => {
  const chunks = [];
  for await (const chunk of stream ?? []) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};
// The App Secrets as the script prints them, `{ alias: appSecret }`, run by Coda with the plugin's processes' environment.
export async function spawnSecrets(coda) {
  const child = await coda.spawn(process.execPath, [SCRIPT]);
  child.stdin?.end();
  const [text, , { code }] = await Promise.all([collect(child.stdout), collect(child.stderr), child.exited]);
  if (code !== 0) throw new Error(`读 App Secret 的脚本退出码 ${code}`);
  const value = JSON.parse(text);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// Why a lease of `alias` could not be given, in this plugin's own fixed words: a renewal's (oauth.mjs), the store's, or one said
// already here.
function failure(error, alias) {
  if (error?.safe) return error;
  const known = error instanceof FeishuAuthError && AUTH_FAILURES[error.reason];
  if (known) return said(known[1](alias), error.code, known[0]);
  if (error instanceof StoreError) return said(`托管机读不了飞书账号「${alias}」的本地凭据：请退出登录后重新登录`, error.code, 500);
  return said('托管机续期飞书登录时出错', 'internal', 500);
}

export class FeishuHub {
  // `readSecrets()`: the App Secrets by alias (for the tests); `refresher`, or what a `TokenRefresher` is given beyond the state.
  constructor(coda, { readSecrets = () => spawnSecrets(coda), refresher, ...refresherOptions } = {}) {
    this.coda = coda; this.readSecrets = readSecrets; this.now = refresherOptions.now ?? Date.now;
    this.refresher = refresher ?? new TokenRefresher({ stateDir: coda.plugin.state, ...refresherOptions,
      onRenewed: account => this.#republish(account.alias) });
    this.settings = {}; this.secrets = {}; this.secretsFailed = false; this.loading = Promise.resolve();
  }
  get isHost() { return this.settings['feishu.host'] === true; }
  // The account of `alias` as the settings now give it, with its App Secret; undefined when there is none.
  #account(alias) { return configOf(this.settings, name => this.secrets[name] ?? null).accounts.find(each => each.alias === alias); }
  // The alias of the account whose record is `key`, among those the settings now give; null for none.
  aliasOf(key) { return aliasOfKey(key, Object.keys(this.settings['feishu.accounts'] ?? {})); }
  // Takes these settings: the App Secrets are read again on a host, dropped elsewhere. One read at a time; what an earlier one
  // read is not kept once later settings came.
  load(settings) {
    this.settings = settings;
    this.loading = this.loading.then(async () => {
      if (this.settings !== settings) return;
      let secrets = {}, failed = false;
      if (settings['feishu.host'] === true) {
        try { secrets = await this.readSecrets(); } catch { failed = true; console.error('feishu：读不了飞书账号的 App Secret'); }
      }
      if (this.settings === settings) { this.secrets = secrets; this.secretsFailed = failed; }
    });
    return this.loading;
  }
  stop() { this.settings = {}; this.secrets = {}; }
  // The machine the account's record is on, as the space names it.
  async #host(alias) {
    const records = await this.coda.list(KIND, { scope: 'local' }).catch(() => []);
    return records.find(entry => entry.spec?.account === alias)?.location ?? hostname();
  }
  // Writes the account's records (`feishu/account@1`, `coda/resource@1`) as they now are, and no other's: each only while this is
  // still the host and the account still in its settings, as they are then. A failure is only logged.
  async #republish(alias) {
    try {
      for (const [kind, recordOf] of [[KIND, accountRecord], [RESOURCE, resourceRecord]]) {
        const account = this.isHost && this.#account(alias);
        if (!account) return;
        const { key, ...record } = recordOf(account, this.coda.plugin.state, this.now());
        await this.coda.put({ kind, key }, record);
      }
    } catch { console.error('feishu：没能更新飞书账号记录'); }
  }
  // A lease of the account for `identity` (wire.mjs `IDENTITIES`): for its user `{ account, identity: 'user', accessToken,
  // expiresAt, baseUrl, appId, appSecret, userName, host }`, its token renewed first when it has five minutes or less left; for
  // its bot `{ account, identity: 'bot', baseUrl, appId, appSecret, ownerEmail, userName: '', host }`, whether anyone signed in or
  // not. A user asked for is never answered with the bot. With no `identity` (an older version asks, which takes only a user's),
  // an account whose default is the bot is refused. Fails as `said`, with no token or secret in its words.
  async lease(alias, identity) {
    await this.loading;
    if (!this.isHost) throw said(NOT_HOSTED, 'not_host', 403);
    const account = this.#account(alias);
    if (!account) throw said(`托管机的插件设置里没有飞书账号「${alias}」`, 'no_account', 404);
    if (this.secretsFailed) throw said('托管机读不了飞书账号的 App Secret，稍后再试', 'secrets_unreadable', 503);
    if (account.problem) throw said(`飞书账号「${alias}」配置不完整：${account.problem}`, 'not_configured', 409);
    if (identity === undefined && account.identity === 'bot')
      throw said(`飞书账号「${alias}」默认用机器人身份，发起请求的这台机器的飞书插件版本较旧，还不支持：请更新这台机器的飞书插件`, 'update_needed', 409);
    const app = { baseUrl: account.baseUrl, appId: account.appId, appSecret: account.appSecret };
    if (identity === 'bot' || (identity === 'default' && account.identity === 'bot'))
      return { account: alias, identity: 'bot', ...app, ownerEmail: account.ownerEmail, userName: '', host: await this.#host(alias) };
    let login;
    try { login = await this.refresher.ensureValidToken(account); } catch (error) {
      if (error?.code === 'needs_sign_in') await this.#republish(alias);
      throw failure(error, alias);
    }
    return { account: alias, identity: 'user', accessToken: login.accessToken, expiresAt: login.expiresAt, ...app, userName: login.user?.name || login.user?.enName || '', host: await this.#host(alias) };
  }
}

// The whole body, up to the limit: null when it is longer (what is read of it is let go).
async function body(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// The stream `lease` of `feishu/account@1`, which the manifest declares on every machine: registered once, for as long as the
// module lives, it answers for `current()` only while that is the host. Only this plugin's own other half is answered: the
// Feishu plugin of a backend of the space (a machine named, no client, no friend). The request is `{ account?, identity?,
// forceRefresh? }`: the account is the one of the record whose stream was opened (its key), and one named otherwise is refused; `forceRefresh`
// never renews a token with more than five minutes left, so that no one can spend the refresh_token at will.
export async function serveLease(coda, current) {
  return coda.stream(KIND, 'lease', async (request, ctx) => {
    const caller = ctx?.caller;
    if (!(caller?.plugin === PLUGIN && typeof caller.machine === 'string' && caller.machine && !caller.friend && caller.role !== 'client'))
      return refuse(said('飞书托管机只收飞书插件自己的来访', 'forbidden', 403));
    const hub = current();
    if (!hub?.isHost) return refuse(said(NOT_HOSTED, 'not_host', 403));
    const text = await body(request);
    if (text === null) return refuse(said(`请求超过 ${MAX_BODY} 字节`, 'too_large', 413));
    let input;
    try { input = JSON.parse(text); } catch { return refuse(said('请求不是 JSON', 'invalid_input')); }
    const { account, identity, forceRefresh } = input && typeof input === 'object' && !Array.isArray(input) ? input : { account: null };
    if ((account !== undefined && (typeof account !== 'string' || !account || account.length > 256)) || (identity !== undefined && !IDENTITIES.includes(identity))
      || (forceRefresh !== undefined && typeof forceRefresh !== 'boolean'))
      return refuse(said('请求的参数不对：要 { account?, identity?, forceRefresh? }', 'invalid_input'));
    const alias = hub.aliasOf(ctx?.record?.key);
    if (alias === null) return refuse(said('托管机的插件设置里已没有这条记录的飞书账号', 'no_account', 404));
    if (account !== undefined && account !== alias) return refuse(said('请求的飞书账号与所开记录的账号不符', 'account_mismatch', 403));
    try { return reply(200, await hub.lease(alias, identity)); } catch (error) { return refuse(failure(error, alias)); }
  });
}
