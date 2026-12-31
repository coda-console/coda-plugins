// Where this machine's `feishu-cli` takes its Feishu account from: the account asked for (what Coda resolved for the directory,
// an environment above it or the machine: the address of a `feishu/account@1` record picked in the settings, or an alias), else, when none was
// asked for at all (not even ''), this machine's `feishu.account`; with neither, the only signed-in one of the space; and the one
// machine whose `feishu/account@1` record hosts it (an address names the record itself, so another machine's one of the same
// alias is no conflict), the records of machines Coda says are offline (`coda/machine@1`) left out. A record of this machine is leased
// by this process's hub (lib/hub.mjs) directly, with the same refresher; another's over its stream `lease`, one request and one answer. Only an
// account whose record says it is ready (and, with no refresh_token, is still before its `usableUntil`) is leased. A lease is
// kept in memory only, by its record and apart by host, App ID, site, sign-in (`sessionVersion`) and App Secret (`secretVersion`), used
// again while it has more than two minutes left; each time the records are read, a lease whose account is no longer ready, no
// longer online on one machine, signed in again or given another App Secret is forgotten, whichever account is asked for.
// The lease of an account's bot (its App ID and Secret, no user's token) needs only an account that is configured, whoever
// signed in, and is never kept: its host answers it from memory. Nothing of it is written. No other login takes the place of a host that cannot be reached.
import { runsAsBot, userState } from './records.mjs';
import { KIND, said, toJSON } from './wire.mjs';

const MACHINE = 'coda/machine@1';

export const TIMEOUT_MS = 15_000, REUSE_MS = 2 * 60_000;
const text = value => typeof value === 'string' && value !== '';
const isLease = value => text(value?.account) && text(value.accessToken) && Number.isFinite(value.expiresAt) && text(value.baseUrl)
  && text(value.appId) && text(value.appSecret);
const isBotLease = value => value?.identity === 'bot' && text(value.account) && text(value.baseUrl) && text(value.appId) && text(value.appSecret);
// The lease of a bot, with nothing of a user's in it.
const botLease = ({ account, baseUrl, appId, appSecret, ownerEmail, host }, at) => ({ account, identity: 'bot', baseUrl, appId, appSecret,
  ownerEmail: typeof ownerEmail === 'string' ? ownerEmail : '', userName: '', host: text(host) ? host : at });
const MISMATCH = '飞书托管机的回答不对：两台机器的飞书插件版本可能对不上';
const NOT_READY = {
  signed_out: (alias, at) => `飞书账号「${alias}」还没有登录或已退出：请到托管机「${at}」的「设置 › 环境 › 飞书」登录`,
  needs_sign_in: (alias, at) => `飞书账号「${alias}」的登录已失效：请到托管机「${at}」的「设置 › 环境 › 飞书」重新登录`,
  unconfigured: (alias, at) => `飞书账号「${alias}」在托管机「${at}」上的设置不完整：请在那台的飞书插件设置里补齐 App ID 与 App Secret`,
};
// The state of a record's user as of `now`: one `ready` past its `usableUntil` (a login with no refresh_token) needs signing in again.
const stateOf = (record, now) => userState(record) === 'ready' && typeof record.spec.usableUntil === 'number' && record.spec.usableUntil <= now
  ? 'needs_sign_in' : userState(record);
// The identity a request for `identity` comes to for the account of a record, and whether it can be leased: the user as its
// state says, the bot of any account that is configured.
const identityOf = (record, identity) => identity !== 'default' ? identity : runsAsBot(record) ? 'bot' : 'user';
const usable = (record, identity, now) => identityOf(record, identity) === 'bot' ? record.spec.state !== 'unconfigured' : stateOf(record, now) === 'ready';
const notReady = (alias, record, now) => said(NOT_READY[stateOf(record, now)](alias, record.location), 'not_ready', 409);
// The address of a `feishu/account@1` record, which a `coda-record` setting holds; and the object address of the account of this plugin as it is
// published, exact and with no parameters. Either only says which record to look for: the account is one the listed records have.
const ADDRESS = /^coda:\/\/feishu-1account-21\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const OBJECT = /^coda:\/\/coda-console\.feishu\/account\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
// What a lease kept is of: its host's record, the app, the site, the sign-in and the App Secret.
const keyOf = record => JSON.stringify([record.owner, record.id, record.spec.appId ?? '', record.spec.site ?? '', record.spec.sessionVersion ?? '',
  record.spec.secretVersion ?? '']);

export class FeishuRouter {
  // `hub`: this machine's (lib/hub.mjs); `defaultAccount()`: this machine's `feishu.account`.
  constructor(coda, { hub = null, defaultAccount = () => '', now = Date.now, timeoutMs = TIMEOUT_MS } = {}) {
    this.coda = coda; this.hub = hub; this.defaultAccount = defaultAccount; this.now = now; this.timeoutMs = timeoutMs;
    this.cache = new Map(); this.generation = 0;
  }
  // Forgets every lease, and what is under way is not kept.
  clear() { this.cache.clear(); this.generation++; }
  // The account to use and the record of the one online machine that hosts it. `requested`: undefined when nothing was asked for,
  // '' when the directory's `feishu.account` was resolved to none. With none named, the only one that can be used as it is by default
  // or, for its user, as its user; for the bot, when there is none, the only configured one.
  async route(requested, identity = 'default') {
    const [listed, machines] = await Promise.all([this.coda.list(KIND), this.coda.list(MACHINE).catch(() => [])]);
    const offline = new Set(machines.filter(machine => machine.status?.offline === true).map(machine => machine.owner));
    const all = listed.filter(entry => text(entry.spec?.account)), records = all.filter(entry => entry.local || !offline.has(entry.owner));
    const aliases = [...new Set(records.map(entry => entry.spec.account))].sort();
    for (const [id, { key }] of this.cache) {
      const kept = records.find(entry => entry.id === id);
      if (!kept || stateOf(kept, this.now()) !== 'ready' || keyOf(kept) !== key) this.cache.delete(id);
    }
    const alias = (requested === undefined ? String(this.defaultAccount() ?? '') : requested).trim();
    if (!alias) {
      let ready = records.filter(entry => usable(entry, identity === 'user' ? 'user' : 'default', this.now()));
      if (!ready.length && identity === 'bot') ready = records.filter(entry => usable(entry, 'bot', this.now()));
      if (ready.length > 1)
        throw said(`空间里有多个飞书账号（${ready.map(entry => `${entry.spec.account}@${entry.location}`).join('、')}）：请在飞书插件设置「默认账号」（feishu.account）里点选要用的账号，可按目录或环境覆盖`, 'ambiguous_account', 409);
      if (!ready.length)
        throw said(aliases.length ? `空间里的飞书账号（${aliases.join('、')}）都还不能用：请到托管机的「设置 › 环境 › 飞书」登录，或在「默认账号」（feishu.account）里点选一个`
          : '空间里没有托管飞书账号的机器：请先在一台常驻机器的飞书插件设置里打开「托管飞书登录」并添加账号', 'no_account', 404);
      return { alias: ready[0].spec.account, record: ready[0] };
    }
    if (/^coda:\/\//i.test(alias)) {
      const uuid = (ADDRESS.exec(alias) ?? OBJECT.exec(alias))?.[1].toLowerCase();
      if (!uuid) throw said(`「${alias}」不是飞书账号的记录地址（应为 coda://feishu-1account-21/<UUID> 或 coda://coda-console.feishu/account/<UUID>）：请在「默认账号」（feishu.account）里重新点选`, 'bad_account', 400);
      const found = records.find(entry => entry.id.toLowerCase() === uuid);
      if (found) return { alias: found.spec.account, record: found };
      const away = all.find(entry => entry.id.toLowerCase() === uuid);
      if (away) throw said(`飞书账号「${away.spec.account}」的托管机（${away.location}）离线：等它上线后再试`, 'host_offline', 503);
      throw said(`空间里没有这条飞书账号记录（${alias}）：请在「默认账号」（feishu.account）里重新点选${aliases.length ? `（在线账号：${aliases.join('、')}）` : ''}`, 'no_account', 404);
    }
    const hosts = records.filter(entry => entry.spec.account === alias);
    if (hosts.length > 1)
      throw said(`有 ${hosts.length} 台机器同时托管飞书账号「${alias}」（${hosts.map(entry => entry.location).join('、')}）：只在其中一台打开「托管飞书登录」`, 'conflict', 409);
    const away = all.filter(entry => entry.spec.account === alias);
    if (!hosts.length && away.length)
      throw said(`飞书账号「${alias}」的托管机（${away.map(entry => entry.location).join('、')}）离线：等它上线后再试`, 'host_offline', 503);
    if (!hosts.length)
      throw said(`空间里没有在线的机器托管飞书账号「${alias}」${aliases.length ? `（现有：${aliases.join('、')}）` : ''}：检查别名，或托管机是否在线`, 'no_account', 404);
    return { alias, record: hosts[0] };
  }
  // A lease of the account for `identity` (wire.mjs `IDENTITIES`); a user's one kept (by record id, `{ key, identity, lease }`)
  // while it is of the same host, app, site and sign-in and was asked for the same way.
  async lease(requested, identity = 'default') {
    const generation = this.generation, { alias, record } = await this.route(requested, identity);
    return this.#leaseRecord(alias, record, identity, generation);
  }
  async #leaseRecord(alias, record, identity, generation) {
    if (!usable(record, identity, this.now())) throw notReady(alias, record, this.now());
    const key = keyOf(record), kept = this.cache.get(record.id);
    if (kept?.key === key && kept.identity === identity && kept.lease.expiresAt - this.now() > REUSE_MS) return kept.lease;
    const lease = record.local ? await this.#local(alias, identity) : await this.#remote(alias, record, identity);
    if (lease.identity === 'user' && generation === this.generation) this.cache.set(record.id, { key, identity, lease });
    return lease;
  }
  #local(alias, identity) {
    if (!this.hub?.isHost) throw said(`本机的飞书账号「${alias}」记录已过时：这台机器已关掉「托管飞书登录」`, 'not_host', 503);
    return this.hub.lease(alias, identity);
  }
  // A host with an older version of this plugin knows nothing of `identity` and answers with its user's lease, the App ID and Secret
  // of which are the bot's too, or that no one signed in.
  async #remote(alias, record, identity) {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), this.timeoutMs);
    let response, body;
    try {
      response = await this.coda.openStream({ kind: KIND, id: record.id }, 'lease',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: alias, identity }), signal: stop.signal });
      body = await response.text();
    } catch (error) {
      throw said(`飞书托管机「${record.location}」暂时连不上（${stop.signal.aborted ? '超时' : error?.code ?? '连接中断'}）`, 'unreachable', 503);
    } finally { clearTimeout(timer); }
    let value;
    try { value = JSON.parse(body); } catch {}
    if (response.ok) {
      if (value?.account !== alias || !(isBotLease(value) ? identity !== 'user' : isLease(value))) throw said(MISMATCH, 'bad_answer', 502);
      if (identity === 'bot' || value.identity === 'bot') return botLease(value, record.location);
      const { account, accessToken, expiresAt, baseUrl, appId, appSecret, userName, host } = value;
      return { account, identity: 'user', accessToken, expiresAt, baseUrl, appId, appSecret, userName: typeof userName === 'string' ? userName : '', host: text(host) ? host : record.location };
    }
    if (identity === 'bot' && value?.error?.code === 'needs_sign_in')
      throw said(`飞书托管机「${record.location}」的飞书插件版本较旧，没有用户登录时还不能用机器人身份：请更新那台机器的飞书插件`, 'update_needed', 409);
    if (text(value?.error?.code) && text(value.error.message)) throw said(value.error.message.slice(0, 400), value.error.code, response.status);
    throw said(`飞书托管机「${record.location}」拒绝了请求（HTTP ${response.status}）`, 'rejected', response.status);
  }
  // What `feishu-cli auth status` shows: the account routed to and its record's address, its host and site, the
  // identity it runs as, its user or, for its bot, whom to give what it makes to (`ownerEmail`), and whether a lease
  // can be had now and, for a user, until when. No token or secret.
  async status(requested, identity = 'default') {
    const generation = this.generation, { alias, record } = await this.route(requested, identity);
    const userName = runsAsBot(record) ? '' : record.spec.userName ?? '', address = `coda://feishu-1account-21/${record.id}`;
    const base = { account: alias, address, host: record.location, local: Boolean(record.local), site: record.spec.site ?? '', state: stateOf(record, this.now()) ?? '' };
    try {
      const lease = await this.#leaseRecord(alias, record, identity, generation);
      if (lease.identity === 'bot') return { ...base, identity: 'bot', userName: '', ownerEmail: lease.ownerEmail, online: true };
      return { ...base, identity: 'user', userName: lease.userName || userName, online: true, expiresAt: lease.expiresAt };
    } catch (error) {
      const asked = identityOf(record, identity);
      return { ...base, identity: asked, userName: asked === 'bot' ? '' : userName, online: false, error: error?.safe ? toJSON(error) : { code: 'internal', message: '飞书账号服务出错' } };
    }
  }
}
