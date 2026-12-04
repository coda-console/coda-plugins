// The host's Feishu logins: one file per account alias in `<state>/tokens/` (0700), named by the alias's SHA-256 so that no
// alias (with `/`, `..`, or apart only in case) names another path; each written whole (0600, a temporary file renamed over it).
// A file that is not there is an account not signed in; one that cannot be read, or whose fields are not what they should be
// (a time no `Date` can say, a name that is not text), is an error (`StoreError`).
//
// A login: { alias, appId, baseUrl, accessToken, refreshToken (null when Feishu gave none), expiresAt, refreshExpiresAt
// (milliseconds, null when not said), scope, user: { openId, unionId, userId, name, enName } | null, updatedAt,
// refreshFailure: { code, message, at, generation } | null (the refresh_token of that generation is dead), session (a random
// name of this sign-in, no secret, kept across renewals) }.
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class StoreError extends Error { code = 'store_unreadable'; }

const FILE = /^[a-f0-9]{64}\.json$/;
const sha = text => createHash('sha256').update(text).digest('hex');
const tokensDir = stateDir => {
  if (!stateDir) throw new Error('Coda 没有提供插件状态目录');
  return join(stateDir, 'tokens');
};
export const tokenFile = (alias, stateDir = process.env.CODA_PLUGIN_STATE) => join(tokensDir(stateDir), `${sha(alias)}.json`);

function prepare(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new StoreError('飞书凭据目录不可用');
  chmodSync(dir, 0o700);
}

// A time a `Date` can say; the user's names, text or none.
const isTime = ms => Number.isFinite(ms) && !Number.isNaN(new Date(ms).getTime());
const isName = name => name === undefined || name === null || typeof name === 'string';
const isUser = user => user === undefined || user === null || (typeof user === 'object' && !Array.isArray(user) && isName(user.name) && isName(user.enName));
const isLogin = value => value && typeof value === 'object' && typeof value.alias === 'string' && typeof value.accessToken === 'string'
  && (value.refreshToken === null || typeof value.refreshToken === 'string') && isTime(value.expiresAt)
  && (value.refreshExpiresAt === undefined || value.refreshExpiresAt === null || isTime(value.refreshExpiresAt))
  && (value.session === undefined || typeof value.session === 'string') && isUser(value.user);

function parse(file, alias) {
  let text;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile()) throw new StoreError('不是普通文件');
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new StoreError(`读不了飞书账号${alias === undefined ? '' : `「${alias}」`}的本地凭据：${error.message}`);
  }
  let value;
  try { value = JSON.parse(text); } catch { value = null; }
  if (!isLogin(value) || (alias !== undefined && value.alias !== alias))
    throw new StoreError(`飞书账号${alias === undefined ? '' : `「${alias}」`}的本地凭据已损坏，请退出登录后重新登录`);
  return value;
}

// Whether a login was made with the account's app on its site: after either is changed in the settings, it is not the account's.
export const tokenMatchesAccount = (login, account) => login.appId === account.appId && login.baseUrl === account.baseUrl;

// The login of `alias`, or null when it is not signed in.
export const readToken = (alias, stateDir = process.env.CODA_PLUGIN_STATE) => parse(tokenFile(alias, stateDir), alias);

export function writeToken(login, stateDir = process.env.CODA_PLUGIN_STATE) {
  const dir = tokensDir(stateDir), file = tokenFile(login.alias, stateDir), temp = join(dir, `.${randomUUID()}.tmp`);
  prepare(dir);
  try { writeFileSync(temp, JSON.stringify(login), { mode: 0o600, flag: 'wx', flush: true }); renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
}

// Forgets the login of `alias`: whether there was one.
export function deleteToken(alias, stateDir = process.env.CODA_PLUGIN_STATE) {
  const file = tokenFile(alias, stateDir);
  try { lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  rmSync(file, { force: true });
  return true;
}

// Every login kept here, each `{ file, login }` or, for one that cannot be read, `{ file, error }`.
export function listTokens(stateDir = process.env.CODA_PLUGIN_STATE) {
  const dir = tokensDir(stateDir);
  let names;
  try { names = readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return names.filter(name => FILE.test(name)).sort().map(name => {
    const file = join(dir, name);
    try { return { file, login: parse(file) }; } catch (error) { return { file, error: error.message }; }
  });
}
