// The plugin's settings as Coda hands them to its processes: `CODA_PLUGIN_SETTINGS` (JSON of the values) and
// `CODA_PLUGIN_SECRETS` (JSON of the paths of the files the secrets are kept in, a table's by row and column). Whether this
// machine keeps the space's Feishu logins (`feishu.host`), the account it routes to by default (`feishu.account`), and the
// accounts (`feishu.accounts`, one row per alias) with the App Secret read from its file, the identity it runs as by default
// (`identity`: the signed-in user, or the app itself, its bot, which needs no sign-in) and who is to own what the bot makes
// (`ownerEmail`).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const DEFAULT_BASE_URL = 'https://open.feishu.cn';
// The open platform of each site, and where its users authorize a device.
const SITES = new Map([['https://open.feishu.cn', 'https://accounts.feishu.cn'], ['https://open.larksuite.com', 'https://accounts.larksuite.com']]);
// The user's ID (for `user_info`) and a refresh_token (`offline_access`) are always asked for.
export const REQUIRED_SCOPES = ['auth:user.id:read', 'offline_access'];
// What is asked for when an account names no scopes: the common user scopes of contacts, documents, Drive, wiki, sheets, Base,
// messages, calendars and tasks, each one feishu-cli v1.44.0 recommends (its registry's `scope_priorities.json`).
export const DEFAULT_SCOPES = [...REQUIRED_SCOPES, 'contact:user.base:readonly', 'docx:document', 'drive:drive.metadata:readonly', 'drive:file:download',
  'drive:file:upload', 'wiki:wiki', 'sheets:spreadsheet', 'bitable:app', 'im:message', 'im:message:readonly', 'im:chat:readonly', 'calendar:calendar', 'task:task'];

const trimSlash = url => url.replace(/\/+$/, '');
// The site an account's `baseUrl` names: its open platform and its accounts origin. Only Feishu's and Lark's are taken.
export function site(baseUrl) {
  const base = trimSlash(typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : DEFAULT_BASE_URL);
  const accountsBaseUrl = SITES.get(base);
  if (!accountsBaseUrl) throw new Error(`不支持的站点 ${base}：只能用 https://open.feishu.cn 或 https://open.larksuite.com`);
  return { baseUrl: base, accountsBaseUrl };
}

// The scopes to ask for, as the Device Flow takes them: those written (by spaces or commas), else the default ones, each once,
// with the required ones added.
export function normalizeScopes(text) {
  const written = typeof text === 'string' ? text.split(/[\s,]+/).filter(Boolean) : [];
  return [...new Set([...(written.length ? written : DEFAULT_SCOPES), ...REQUIRED_SCOPES])].join(' ');
}

// A secret's text from its file, trimmed; null when there is no file or it is empty.
export function readSecret(path) {
  if (typeof path !== 'string' || !path) return null;
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return text.trim() || null;
}

const fromEnv = name => {
  const text = process.env[name];
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new Error(`${name} 不是 JSON`); }
};
const text = value => typeof value === 'string' ? value.trim() : '';

// One row of `feishu.accounts`: its alias, App ID and Secret, site and scopes, its default identity (`user` unless `bot` is
// written), its owner's email ('' for none), and what keeps it from being used at all (`problem`, null when nothing does).
function account(alias, row, appSecret) {
  const appId = text(row?.appId);
  let where, problem = null;
  try { where = site(row?.baseUrl); } catch (error) { where = { baseUrl: text(row?.baseUrl), accountsBaseUrl: null }; problem = error.message; }
  if (!problem && !appId) problem = '缺少 App ID，请在插件设置里补齐';
  if (!problem && !appSecret) problem = '缺少 App Secret，请在插件设置里补齐';
  return { alias, appId, appSecret, ...where, scopes: normalizeScopes(row?.scopes),
    identity: row?.identity === 'bot' ? 'bot' : 'user', ownerEmail: text(row?.ownerEmail), problem };
}

// The settings as `settings` (values) give them, each account's App Secret as `secretOf(alias)` says (null for none).
export function configOf(settings, secretOf = () => null) {
  return {
    isHost: settings['feishu.host'] === true,
    defaultAccount: text(settings['feishu.account']),
    accounts: Object.entries(settings['feishu.accounts'] ?? {}).map(([alias, row]) => account(alias, row, secretOf(alias))),
  };
}

// The settings as `settings` (values) and `secrets` (paths of the secrets' files) give them, by default those Coda gave this process.
export function loadConfig({ settings = fromEnv('CODA_PLUGIN_SETTINGS'), secrets = fromEnv('CODA_PLUGIN_SECRETS') } = {}) {
  const paths = secrets['feishu.accounts'] ?? {};
  return configOf(settings, alias => readSecret(paths[alias]?.appSecret));
}

// An account's record key (`CODA_RECORD_KEY`), which is also its resource type: a resource type only takes lowercase letters,
// digits and `-`, so the alias, any text, is named by its hash; the alias is found again among those configured.
export const recordKey = alias => `feishu-${createHash('sha256').update(alias).digest('hex').slice(0, 32)}`;
export const aliasOfKey = (key, aliases) => aliases.find(alias => recordKey(alias) === key) ?? null;
