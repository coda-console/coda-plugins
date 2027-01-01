// The managed accounts of「多账号」(the setting `codex.multipleAccounts`). Each has a Codex home below CODA_PLUGIN_STATE/accounts;
// Codex performs OAuth and renews its auth.json there. Only access tokens leave this module, for the account bridge
// (agent/accounts.mjs). No external account manager or Python is needed.
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withAccountHome } from './codex.mjs';
import { multipleAccounts } from '../lib/config.mjs';
import { SignInAgain, TransientError, faultOf } from '../lib/errors.mjs';

const ID = /^[a-f0-9]{64}$/;
// Whether「多账号」is on: the plugin's settings as Coda hands them to its processes.
export { multipleAccounts };
const sha = text => createHash('sha256').update(text).digest('hex');
// An account's identity as it was first made: the workspace's account ID hashed. A second user of the same workspace has one
// of their own (`userIdentity`), so that signing in never replaces another user's login.
export const identity = account => sha(account);
const userIdentity = (userKey, workspace) => sha(`${userKey}\n${workspace}`);
const normalEmail = value => typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : undefined;
// A version of an access token that says nothing of it: who asked for a renewal because of a rejected token names this one.
export const tokenGeneration = accessToken => sha(accessToken).slice(0, 16);
export const paths = (env = process.env) => {
  if (!env.CODA_PLUGIN_STATE) throw new Error('Coda 没有提供插件状态目录');
  return { state: join(env.CODA_PLUGIN_STATE, 'accounts'), native: env.CODEX_HOME || join(homedir(), '.codex'), env };
};
// The store (accounts.json, selection.json) is there but cannot be read: not the same as no account chosen.
export class StoreError extends Error { code = 'store_unreadable'; }
// No account is chosen, or the chosen one is not signed in here: the store itself is fine.
export class NoSelection extends Error { code = 'no_selection'; }
const unavailable = '账号登录已失效，请在「设置 › 环境 › Codex」重新登录该账号';
const missing = '此账号尚未在插件中登录，请在「设置 › 环境 › Codex」重新登录';
function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink()) throw new Error('账号目录不可用');
  chmodSync(dir, 0o700);
}
export function prepare(at = paths()) {
  privateDir(at.state); privateDir(join(at.state, 'accounts')); privateDir(join(at.state, 'locks'));
}
function readJSON(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) throw new Error('账号文件不可用');
  return JSON.parse(readFileSync(file, 'utf8'));
}
function writeJSON(file, value) {
  const temp = `${file}.${randomUUID()}`;
  try { writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true }); renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
}
// All credential writers take the same per-account lock, including quota reads (Codex may refresh during them).
// Index changes take the store lock first. Locks have a heartbeat and recover after an abruptly ended process.
async function locked(key, at, work) {
  prepare(at);
  // Loaded when a lock is first taken: its exit handlers (signal-exit, on SIGTERM and SIGINT) stay out of the processes that
  // only ask whether「多账号」is on (the agent's entry, the CLI).
  const { default: lockfile } = await import('proper-lockfile');
  let release;
  try { release = await lockfile.lock(join(at.state, 'locks', key), { realpath: false, stale: 10_000,
    retries: { retries: 20, minTimeout: 100, maxTimeout: 150, factor: 1 } }); }
  catch { throw new Error('账号正在更新，请稍后重试'); }
  try { return await work(); } finally { await release(); }
}
function stored(at) {
  try {
    const value = readJSON(join(at.state, 'accounts.json'));
    if (value.version !== 1 || !Array.isArray(value.accounts) || value.accounts.some(a => !ID.test(a?.identity) || typeof a.alias !== 'string'
      || ['chatgptAccountId', 'email', 'userId', 'instanceId'].some(key => a[key] !== undefined && typeof a[key] !== 'string'))) throw Error();
    return value.accounts;
  } catch (error) { if (error.code === 'ENOENT') return null; throw new StoreError('读不了插件保存的账号列表'); }
}
// The accounts already stored here, read as they are: no import of this machine's own Codex login and nothing written (none yet: none).
export const peekAccounts = at => stored(at) ?? [];
// Import the existing Codex login once, as an ordinary managed account. A store, even an empty one, records that this
// has happened: removing the imported account must not make it reappear on the next reading.
export async function list(at = paths(), { recoverImport = false } = {}) {
  const known = stored(at);
  if (known !== null) return known;
  return locked('store', at, async () => {
    const existing = stored(at);
    if (existing !== null) return existing;
    const accounts = [];
    let login;
    try {
      const auth = readJSON(join(at.native, 'auth.json'));
      if (auth?.tokens?.access_token && auth.tokens.refresh_token) login = readAuth(at.native);
    } catch (error) {
      if (error.code !== 'ENOENT' && !recoverImport) throw new SignInAgain('无法导入已有 Codex 登录，请在「设置 › 环境 › Codex」登录');
    }
    if (login) {
      const id = identity(login.tokens.chatgptAccountId);
      let email;
      try { email = JSON.parse(Buffer.from(login.auth.tokens.id_token.split('.')[1], 'base64url').toString('utf8')).email; } catch {}
      const home = join(at.state, 'accounts', id);
      privateDir(home); writeJSON(join(home, 'auth.json'), login.auth);
      accounts.push({ identity: id, alias: typeof email === 'string' && email ? email : `账号 ${id.slice(0, 8)}`, plan: login.tokens.chatgptPlanType ?? null,
        ...metadata({ chatgptAccountId: login.tokens.chatgptAccountId, email: login.email, userId: login.userId }), instanceId: randomUUID() });
    }
    const chosen = selection(at);
    // The old plugin's "native" choice becomes the imported identity, not a second kind of account.
    if (chosen === null || chosen === 'native') writeJSON(join(at.state, 'selection.json'), { account: accounts[0]?.identity ?? null });
    writeJSON(join(at.state, 'accounts.json'), { version: 1, accounts });
    return accounts;
  });
}
export function selection(at = paths()) {
  try {
    const value = readJSON(join(at.state, 'selection.json'));
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'account')) throw Error();
    const selected = value.account;
    if (selected !== null && selected !== 'native' && !(typeof selected === 'string' && ID.test(selected))) throw Error();
    return selected;
  } catch (error) { if (error.code === 'ENOENT') return null; throw new StoreError('读不了所选的账号'); }
}
// The account sessions are to use, as the account bridge asks for it: an error until one is chosen and signed in here. Its
// `instanceId`, where the entry has one, tells it from an account of the same identity signed in after it was removed.
export async function chosen(at = paths()) {
  const accounts = await list(at), account = selection(at);
  if (account === null) throw new NoSelection('请在「设置 › 环境 › Codex」添加或选择一个 Codex 账号');
  const found = accounts.find(a => a.identity === account);
  if (!found) throw new NoSelection('所选账号尚未在插件中登录，请在「设置 › 环境 › Codex」重新登录该账号');
  return { id: account, name: found.alias.slice(0, 80), ...(found.instanceId ? { instanceId: found.instanceId } : {}) };
}
export async function choose(account, at = paths()) {
  await list(at);
  return locked('store', at, async () => {
    if (!(await list(at)).some(a => a.identity === account)) throw new SignInAgain(missing);
    writeJSON(join(at.state, 'selection.json'), { account });
  });
}
function homeFor(account, at) {
  if (!ID.test(account)) throw new SignInAgain(missing);
  const home = join(at.state, 'accounts', account);
  try { if (!lstatSync(home).isDirectory() || lstatSync(home).isSymbolicLink()) throw Error(); }
  catch { throw new SignInAgain(missing); }
  return home;
}
// The optional facts an entry of the store keeps of who signed in, from a reading of their login.
const metadata = ({ chatgptAccountId, email, userId }) => ({ chatgptAccountId, ...(email ? { email } : {}), ...(userId ? { userId } : {}) });
// Whether a login (`actual`: chatgptAccountId, and email and userId where known) is the one `expected` describes: an account entry,
// or, as before, its identity alone. The workspace must be the same, and so must the user wherever both sides say who it is.
function matches(expected, actual) {
  if (typeof expected === 'string') expected = { identity: expected };
  if (expected.chatgptAccountId ? expected.chatgptAccountId !== actual.chatgptAccountId : identity(actual.chatgptAccountId) !== expected.identity) return false;
  return !(expected.userId && actual.userId && expected.userId !== actual.userId) && !(expected.email && actual.email && expected.email !== actual.email);
}
export function readAuth(home, expected) {
  let auth;
  try { auth = readJSON(join(home, 'auth.json')); } catch { throw new SignInAgain(unavailable); }
  return authOf(auth, expected);
}
// A ChatGPT login as Codex keeps it (an auth.json document, wherever it is kept), read as `readAuth` reads it.
export function authOf(auth, expected) {
  try {
    const accessToken = auth.tokens.access_token;
    const claims = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'));
    const info = claims['https://api.openai.com/auth'], chatgptAccountId = info.chatgpt_account_id;
    let email; try { email = normalEmail(JSON.parse(Buffer.from(auth.tokens.id_token.split('.')[1], 'base64url').toString('utf8')).email); } catch {}
    const userId = typeof info.chatgpt_user_id === 'string' && info.chatgpt_user_id ? info.chatgpt_user_id : undefined;
    if (typeof chatgptAccountId !== 'string' || !chatgptAccountId || !Number.isFinite(claims.exp)
      || (expected && !matches(expected, { chatgptAccountId, email, userId }))
      || (auth.tokens.account_id && auth.tokens.account_id !== chatgptAccountId)) throw Error();
    return { auth, expires: claims.exp * 1000, email, userId, tokens: { accessToken, chatgptAccountId,
      ...(typeof info.chatgpt_plan_type === 'string' ? { chatgptPlanType: info.chatgpt_plan_type } : {}) } };
  } catch { throw new SignInAgain(unavailable); }
}
// Check the same entry as a lease, without importing a native login, locking or renewing it.
const needsRenewal = current => current.expires <= Date.now() + 60_000;
export function credentialState(at = paths()) {
  const id = selection(at), entry = peekAccounts(at).find(account => account.identity === id);
  if (!entry) return 'missing';
  try { return needsRenewal(readAuth(homeFor(id, at), entry)) ? 'error' : 'ready'; }
  catch (error) { if (error instanceof SignInAgain) return 'error'; throw error; }
}
// Whether Codex's account is the expected one: the workspace it routes to and, where it says, the email.
async function checked(server, expected, refreshToken = false) {
  const result = await server.request('account/read', { refreshToken });
  if (result.account?.type !== 'chatgpt' || !matches(expected, { chatgptAccountId: result.workspaceRouting?.chatgptAccountId ?? '', email: normalEmail(result.account.email) }))
    throw new SignInAgain('Codex 登录后的账号与所选的不符');
  return result.account;
}
async function entryOf(account, at) {
  const entry = (await list(at)).find(a => a.identity === account);
  if (!entry) throw new SignInAgain(missing);
  return entry;
}
// Quota/reset requests use this account's managed login, so Codex itself handles a 401 and persists renewed tokens.
export async function withManagedAccount(account, work, at = paths(), options) {
  const entry = await entryOf(account, at);
  return locked(account, at, async () => {
    const home = homeFor(account, at);
    readAuth(home, entry);
    return withAccountHome(home, async server => { await checked(server, entry); return work(server); }, { env: at.env, ...options });
  });
}
// The failure of a renewal, as what it is: only a login Codex says is no good is `SignInAgain`; a limit, an exhausted quota, a
// timeout, the network or anything not recognized is said as it is, and is not the login.
function renewalFailure(error) {
  const fault = faultOf(error);
  return fault instanceof SignInAgain ? new SignInAgain(unavailable, fault) : fault ?? new TransientError();
}
// What the account bridge hands to Codex, and nothing else.
export const rpcTokens = ({ accessToken, chatgptAccountId, chatgptPlanType }) => ({ accessToken, chatgptAccountId, ...(chatgptPlanType ? { chatgptPlanType } : {}) });
// Renew only when needed or explicitly requested after a rejected access token. Recheck under the lock so concurrent sessions do not
// refresh the same rotating refresh token at once: a requester that names the generation it was rejected on (`rejectedGeneration`)
// is given the newer one when another has already renewed, and does not renew again. The full auth document never leaves this module.
// Returns the tokens with their generation and expiry (ms), which say nothing of the secrets. auth.json is only ever replaced whole
// (a rename), so tokens that need no renewal are read without the lock: a slow quota reading holding it does not hold them up.
export async function leaseTokens(account, at = paths(), { refresh = false, rejectedGeneration = null, renewHome = withAccountHome, ...options } = {}) {
  const entry = await entryOf(account, at);
  const stale = current => needsRenewal(current) || (refresh && (!rejectedGeneration || rejectedGeneration === tokenGeneration(current.tokens.accessToken)));
  const leaseOf = current => ({ tokens: rpcTokens(current.tokens), generation: tokenGeneration(current.tokens.accessToken), expiresAt: current.expires });
  try { const current = readAuth(homeFor(account, at), entry); if (!stale(current)) return leaseOf(current); } catch {}
  return locked(account, at, async () => {
    const home = homeFor(account, at);
    let current = readAuth(home, entry);
    if (stale(current)) {
      try {
        await renewHome(home, server => checked(server, { ...entry, chatgptAccountId: current.tokens.chatgptAccountId }, true), { env: at.env, ...options });
        current = readAuth(home, entry);
      } catch (error) { throw renewalFailure(error); }
    }
    if (current.expires <= Date.now() + 30_000) throw new SignInAgain(unavailable);
    return leaseOf(current);
  });
}
export const tokens = async (account, at, options) => (await leaseTokens(account, at, options)).tokens;
// Who an entry is, as far as it says: its user ID and email, from the entry, its alias when that is an email, and its own login.
function knownUser(entry, at) {
  let { userId, email } = entry;
  email ??= entry.alias.includes('@') ? normalEmail(entry.alias) : undefined;
  if (!userId || !email) {
    try { const login = readAuth(join(at.state, 'accounts', entry.identity)); userId ??= login.userId; email ??= login.email; } catch {}
  }
  return { userId, email };
}
// The entry of the same user's earlier login in this workspace, or where there is none, the identity to give this one: the
// workspace's own for its first user, a user's own for the others, so that no one's login replaces another's. The same user is
// told by the user ID, else by the email (where the user IDs do not differ); users are different only when both sides say who
// they are and it is not the same. Where that cannot be told, nothing is written.
function locate(accounts, found, at) {
  const sameWorkspace = accounts.filter(a => a.chatgptAccountId ? a.chatgptAccountId === found.chatgptAccountId : a.identity === identity(found.chatgptAccountId));
  if (!sameWorkspace.length) return { id: identity(found.chatgptAccountId) };
  const people = sameWorkspace.map(entry => ({ entry, ...knownUser(entry, at) }));
  const byUser = found.userId && people.find(p => p.userId === found.userId);
  const byEmail = byUser || !found.email ? [] : people.filter(p => p.email === found.email && !(p.userId && found.userId));
  if (byEmail.length > 1) throw new Error('这个工作区里有多个账号使用同一个邮箱，无法确定是哪一个，请先在「设置 › 环境 › Codex」移除多余的账号后再登录');
  const same = byUser || byEmail[0];
  if (same) return { id: same.entry.identity, previous: same.entry };
  if (people.some(p => !(p.userId && found.userId) && !(p.email && found.email))) throw new Error('这个工作区里已有的账号无法与这次登录的用户区分，请先在「设置 › 环境 › Codex」移除该账号后再登录');
  return { id: userIdentity(found.userId ?? found.email, found.chatgptAccountId) };
}
// Commit a completed device login. Logging in again as the same user replaces their credentials; other accounts (also of the same
// workspace) and their selection stay intact. Only the first account is selected automatically, unless a choice was already saved.
export async function saveLogin(home, at = paths(), { isCancelled = () => false, ...options } = {}) {
  await list(at);
  const initial = readAuth(home), seen = { chatgptAccountId: initial.tokens.chatgptAccountId, email: initial.email, userId: initial.userId };
  if (initial.expires <= Date.now() + 30_000 || !initial.auth.tokens.refresh_token) throw new SignInAgain(unavailable);
  const account = await withAccountHome(home, server => checked(server, seen), { env: at.env, ...options });
  // The email Codex says is who signed in, when the token does not.
  const found = { ...seen, email: seen.email ?? normalEmail(account.email) };
  return locked('store', at, async () => {
    const accounts = await list(at), { id, previous } = locate(accounts, found, at);
    return locked(id, at, async () => {
      if (isCancelled()) throw new Error('登录已取消');
      const email = found.email ?? previous?.email, userId = found.userId ?? previous?.userId;
      // A new entry is a new instance, even of an identity removed before; the same user's entry keeps its own.
      const record = { identity: id, alias: account.email || previous?.alias || found.email || `账号 ${id.slice(0, 8)}`, plan: account.planType ?? null,
        ...metadata({ chatgptAccountId: found.chatgptAccountId, email, userId }), instanceId: previous?.instanceId ?? randomUUID() };
      const target = join(at.state, 'accounts', id);
      privateDir(target);
      writeJSON(join(target, 'auth.json'), readAuth(home, found).auth);
      writeJSON(join(at.state, 'accounts.json'), { version: 1, accounts: previous ? accounts.map(a => a.identity === id ? record : a) : [...accounts, record] });
      if (!accounts.length && selection(at) === null) writeJSON(join(at.state, 'selection.json'), { account: id });
      return record;
    });
  });
}
export async function remove(account, at = paths()) {
  if (!ID.test(account)) throw new Error('没有指明要移除的账号');
  await list(at);
  return locked('store', at, () => locked(account, at, async () => {
    const accounts = await list(at);
    if (!accounts.some(a => a.identity === account)) throw new SignInAgain(missing);
    const home = join(at.state, 'accounts', account);
    // Remove secrets before the index: a failed removal remains visible and can be retried.
    rmSync(home, { recursive: true, force: true });
    if (selection(at) === account) writeJSON(join(at.state, 'selection.json'), { account: null });
    writeJSON(join(at.state, 'accounts.json'), { version: 1, accounts: accounts.filter(a => a.identity !== account) });
  }));
}
