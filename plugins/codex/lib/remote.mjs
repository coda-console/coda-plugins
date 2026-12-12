// The consumer of a hosting centre (`codex.accountHosting` = remote): tokens and the chosen account come from the space's centre
// (lib/hub.mjs), over the stream `tokens`, one request and one answer. When the centre cannot be reached the error says so: a
// machine that uses hosted accounts never falls back to a login of its own.
import { KIND, restoreFault, said } from './wire.mjs';

export const TIMEOUT_MS = 15_000;
const text = value => typeof value === 'string' && value !== '';
// What a centre answers with, as far as this plugin takes it: anything else is another version of the plugin.
const isSelected = value => text(value?.selected?.id) && typeof value.selected.name === 'string';
const isLease = value => text(value?.tokens?.accessToken) && text(value.tokens.chatgptAccountId) && text(value.generation) && Number.isFinite(value.expiresAt);
// A record is told apart by its holder and its ID.
const slot = entry => `${entry.owner}\n${entry.id}`;
const CONTROL = ['accountId', 'kind', 'retryAfterMs', 'resetAt', 'model'];

export class CodexRemote {
  constructor(coda, { host = '', timeoutMs = TIMEOUT_MS, changed } = {}) {
    this.coda = coda; this.host = host; this.timeoutMs = timeoutMs; this.changed = changed;
    this.entries = new Map(); this.watcher = null;
  }
  async start() {
    this.watcher = await this.coda.watch(KIND, ({ type, entry }) => {
      if (type === 'DELETED') this.entries.delete(slot(entry)); else this.entries.set(slot(entry), entry);
      if (!entry.local) this.changed?.();
    });
    for (const entry of await this.coda.list(KIND)) this.entries.set(slot(entry), entry);
  }
  stop() { this.watcher?.dispose(); this.watcher = null; this.entries.clear(); }
  // The centre to use: the one named, or the only one there is. Our own record (if this machine is a centre too) is never one.
  target() {
    const centres = [...this.entries.values()].filter(entry => !entry.local);
    if (!this.host) {
      if (centres.length === 1) return centres[0];
      throw said(centres.length ? '空间里有多台 Codex 托管机：请在设置「指定托管机」里填要用的那台的机器 ID 或机器名'
        : '空间里没有在线的 Codex 托管机：请先在一台机器的设置里把「账号托管」设为 host');
    }
    const named = centres.filter(entry => entry.owner === this.host || entry.location === this.host);
    if (named.length === 1) return named[0];
    throw said(named.length ? `有多台托管机叫「${this.host}」：请在设置「指定托管机」里改填机器 ID`
      : `指定的托管机「${this.host}」不在线，或没有开启 Codex 账号集中托管`);
  }
  // A centre that cannot be reached, said so, with no other login to take its place.
  unreachable(target, error, timedOut) {
    return said(`Codex 托管机「${target.location}」暂时连不上（${timedOut ? '超时' : error?.code ?? '连接中断'}）：已设为使用空间托管，不会退回本机的 Codex 登录`);
  }
  async #ask(payload) {
    const target = this.target(), stop = new AbortController(), timer = setTimeout(() => stop.abort(), this.timeoutMs);
    let response, body;
    try {
      response = await this.coda.openStream({ kind: KIND, id: target.id }, 'tokens',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: stop.signal });
      body = await response.text();
    } catch (error) { throw this.unreachable(target, error, stop.signal.aborted); } finally { clearTimeout(timer); }
    let value;
    try { value = JSON.parse(body); } catch {}
    if (response.ok) {
      if (value) return value;
      throw said('Codex 托管机的回答读不懂：两台机器的 Codex 插件版本可能对不上');
    }
    const fault = restoreFault(value?.error);
    if (fault) throw fault;
    if (response.status >= 500) throw this.unreachable(target, { code: `HTTP ${response.status}` });
    throw said(`Codex 托管机拒绝了请求（${value?.error?.code ?? `HTTP ${response.status}`}）：两台机器的 Codex 插件版本可能对不上`);
  }
  async credentialState() {
    const { state } = await this.#ask({ op: 'credentialState' });
    return state === 'ready' || state === 'missing' ? state : 'error';
  }
  async selected() {
    const value = await this.#ask({ op: 'selected' });
    if (!isSelected(value)) throw said('Codex 托管机的回答不对：两台机器的 Codex 插件版本可能对不上');
    const { id, name, instanceId } = value.selected;
    return { id, name, ...(text(instanceId) ? { instanceId } : {}) };
  }
  async lease(account, { refresh = false, rejectedGeneration } = {}) {
    const value = await this.#ask({ op: 'tokens', account, refresh: Boolean(refresh), ...(rejectedGeneration ? { rejectedGeneration } : {}) });
    if (!isLease(value)) throw said('Codex 托管机的回答不对：两台机器的 Codex 插件版本可能对不上');
    const { accessToken, chatgptAccountId, chatgptPlanType } = value.tokens;
    return { tokens: { accessToken, chatgptAccountId, ...(text(chatgptPlanType) ? { chatgptPlanType } : {}) }, generation: value.generation, expiresAt: value.expiresAt };
  }
  async #call(operation, input) {
    const target = this.target();
    try { return await this.coda[operation === 'status' ? 'query' : 'call']({ kind: KIND, id: target.id }, operation, input, { timeout: this.timeoutMs }); }
    catch (error) { throw this.unreachable(target, error, error?.name === 'TimeoutError'); }
  }
  status() { return this.#call('status', {}); }
  refreshQuota() { return this.#call('refresh-quota', {}); }
  reportFault(info) { return this.#call('report-fault', Object.fromEntries(CONTROL.filter(key => info?.[key] !== undefined).map(key => [key, info[key]]))); }
}
