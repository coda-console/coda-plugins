// The hosting centre (`codex.accountHosting` = host): this machine keeps the managed accounts and gives the rest of the space, and
// its own sessions, short-lived tokens of the chosen one. One record of `codex/account-pool@1` says only whether the centre is
// ready; the tokens leave through the stream `tokens` alone, one request and one answer, never through a call, a query or a record.
// The pool (lib/pool.mjs) serves every asker: a renewal asked for on a rejected generation is made once, and a cooldown reported
// from one machine holds for all. What reads (`chosen`, `list`, `leaseTokens`, `withManagedAccount`) is handed in for the tests.
import * as manager from '../scripts/manager.mjs';
import { AccountPool } from './pool.mjs';
import { Fault, TransientError } from './errors.mjs';
import { KEY, KIND, MAX_BODY, NoAccount, PLUGIN, asFault, said, statusOf } from './wire.mjs';

const NOT_HOSTED = '这台机器未开启 Codex 空间集中托管';
const HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: HEADERS });
const refuse = (status, code, message) => reply(status, { error: { code, message } });

export class CodexHub {
  constructor(coda, { at, chosen = manager.chosen, list = manager.list, peekAccounts = manager.peekAccounts, selection = manager.selection, leaseTokens = manager.leaseTokens,
    withManagedAccount = manager.withManagedAccount, changed, ...poolOptions } = {}) {
    this.coda = coda; this.changed = changed;
    this.at = at ?? manager.paths({ ...process.env, CODA_PLUGIN_STATE: coda.plugin.state });
    this.chosen = chosen; this.list = list; this.peekAccounts = peekAccounts; this.selection = selection;
    this.pool = new AccountPool({ at: this.at, leaseTokens,
      readQuota: (account, here) => withManagedAccount(account, server => server.request('account/rateLimits/read'), here), ...poolOptions });
    this.published = null; this.recorded = false; this.running = false; this.syncing = Promise.resolve();
  }
  async start() {
    const { coda } = this;
    // From here a record of ours may be there (an earlier run's, or the one about to be written), until it is deleted.
    this.running = true; this.recorded = true;
    await this.syncStatus();
  }
  credentialState() { return manager.credentialState(this.at); }
  // No account chosen (or the chosen one gone) is `NoAccount`; a store that cannot be read is not that, and says nothing of itself.
  async selected() {
    try { return await this.chosen(this.at); }
    catch (error) { throw error instanceof Fault ? error : error instanceof manager.NoSelection ? new NoAccount() : new TransientError(); }
  }
  // Only what Codex takes leaves, whatever the manager's lease held.
  async lease(account, options) {
    const { tokens, generation, expiresAt } = await this.pool.lease(account, options);
    return { tokens: manager.rpcTokens(tokens), generation, expiresAt };
  }
  quota(account, options) { return this.pool.quota(account, options); }
  async invalidateQuota(account) { this.pool.invalidateQuota(account); await this.syncStatus(); if (account) this.changed?.(); }
  async forget(account) { this.pool.forget(account); await this.syncStatus(); this.changed?.(); }
  // What the pool refuses (an account or a kind not named, a time out of range) is said as it says it.
  reportFault(info) {
    try { return this.pool.reportFault(info); } catch (error) { throw said(error.message, 'invalid_input'); }
  }
  // What the record says: whether the accounts can be read, how many there are, whether one is chosen. No email, no name, no token.
  // Reading them may import this machine's own Codex login (the manager's `list`): only starting and a told change do that.
  // A store that cannot be read, the accounts or the selection, is not ready.
  async summary() {
    let accounts, id;
    try { accounts = await this.list(this.at); id = this.selection(this.at); } catch { return { ready: false, accountCount: 0, hasSelection: false }; }
    return { ready: true, accountCount: accounts.length, hasSelection: accounts.some(account => account.identity === id) };
  }
  // Writes the record when what it says changed.
  async #publish(status) {
    const text = JSON.stringify(status);
    if (!this.running || text === this.published) return;
    await this.coda.replace(KIND, [{ key: KEY, spec: {}, status }]);
    this.published = text;
  }
  // One at a time, each reading the accounts when its turn comes: a slow write of an earlier one never lands over a later one's.
  syncStatus() {
    const done = this.syncing.then(async () => {
      const status = await this.summary();
      await this.#publish(status);
      return status;
    });
    this.syncing = done.catch(() => {});
    return done;
  }
  // A query only reads: what is already stored here (nothing is imported or written, the record is left as it is) and the pool's
  // memory. Of the chosen account only its ID is said, never the name, which may be an email.
  status() {
    let accounts, id;
    try { accounts = this.peekAccounts(this.at); id = this.selection(this.at); }
    catch { return { ready: false, accountCount: 0, hasSelection: false, selected: null, pool: this.pool.statusSnapshot() }; }
    const selected = accounts.some(account => account.identity === id) ? { id } : null;
    return { ready: true, accountCount: accounts.length, hasSelection: selected !== null, selected, pool: this.pool.statusSnapshot() };
  }
  // The whole body, up to the limit: null when it is longer (what is read of it is let go).
  async #body(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request.body ?? []) {
      size += chunk.length;
      if (size > MAX_BODY) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  // One request, one answer. The body is read whole before anything is said (a stream is one way at a time).
  async tokens(request) {
    const text = await this.#body(request);
    // The request body may take a while: by now this machine may no longer be the centre.
    if (!this.running) throw this.coda.error('not_found', NOT_HOSTED, { effects: 'none' });
    if (text === null) return refuse(413, 'too_large', `请求超过 ${MAX_BODY} 字节`);
    let input;
    try { input = JSON.parse(text); } catch { return refuse(400, 'invalid_input', '请求不是 JSON'); }
    try {
      if (input?.op === 'credentialState') return reply(200, { state: this.credentialState() });
      if (input?.op === 'selected') return reply(200, { selected: await this.selected() });
      const { account, refresh, rejectedGeneration } = input ?? {};
      if (input?.op !== 'tokens' || typeof account !== 'string' || !account || account.length > 256
        || (rejectedGeneration !== undefined && (typeof rejectedGeneration !== 'string' || rejectedGeneration.length > 64))) return refuse(400, 'invalid_input', '请求的 op 或参数不对');
      return reply(200, await this.lease(account, { refresh: Boolean(refresh), rejectedGeneration }));
    } catch (error) {
      const fault = asFault(error);
      return reply(statusOf(fault), { error: fault.toJSON() });
    }
  }
  // Not serving any more as soon as it is told to stop; the record is withdrawn after what is under way ends (it publishes nothing
  // now), so that no write comes after it. A record that could not be withdrawn is kept for the next try.
  async stop() {
    this.running = false;
    await this.syncing;
    if (this.recorded) {
      await this.coda.delete({ kind: KIND, key: KEY });
      this.recorded = false; this.published = null;
    }
  }
}

// The handlers and the stream of `codex/account-pool@1`, which the manifest declares whatever the mode: they are registered once,
// for as long as the module lives, and answer for the centre that `current()` gives while it runs. Any other mode, or a centre
// not started or already stopping, says so; only this plugin's own other half is answered in either case: the Codex plugin of a
// backend of the space (a machine named, no client, no friend). Coda names no caller of a `safe` query (`status`), having checked
// its permission already: one that names none is let through there, and only there.
export async function serveAccountPool(coda, current) {
  const centre = (caller, { safe = false } = {}) => {
    const own = caller?.plugin === PLUGIN && typeof caller.machine === 'string' && caller.machine.length > 0 && !caller.friend && caller.role !== 'client';
    if (!own && !(safe && caller === undefined)) throw coda.error('forbidden', '托管中心只收 Codex 插件自己的来访', { effects: 'none' });
    const hub = current();
    if (!hub?.running) throw coda.error('not_found', NOT_HOSTED, { effects: 'none' });
    return hub;
  };
  // Every one is withdrawn and waited for, whatever the others did; the first failure is thrown after all.
  const withdraw = async list => {
    const failed = [];
    for (const one of list) try { await one.dispose(); } catch (error) { failed.push(error); }
    if (failed.length) throw failed[0];
  };
  const served = [];
  try {
    served.push(await coda.stream(KIND, 'tokens', (request, ctx) => centre(ctx?.caller).tokens(request)));
    served.push(coda.handle(KIND, 'status', (input, ctx) => centre(ctx?.caller, { safe: true }).status()));
    served.push(coda.handle(KIND, 'report-fault', (input, ctx) => centre(ctx?.caller).reportFault(input)));
    // Once the call ends, Coda reruns this plugin's resource command.
    served.push(coda.handle(KIND, 'refresh-quota', async (input, ctx) => {
      await centre(ctx?.caller).invalidateQuota();
      return null;
    }));
  } catch (error) { await withdraw(served).catch(() => {}); throw error; }
  return { dispose: () => withdraw(served) };
}
