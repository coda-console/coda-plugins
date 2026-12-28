import { constants, statSync } from 'node:fs';
import { open, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

// Variables that make the Claude CLI use something other than the user's normal login.
export const authOverrides = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];

// What a setup token is, one to a file.
const TOKEN = /^sk-ant-oat01-[A-Za-z0-9_-]+$/;
// The long-lived login made from Coda (scripts/sign-in.mjs): its token, in the plugin's state on this machine, for Claude Code run for
// Coda alone. The last login made from Coda is the one used, so signing in with the account again removes it.
const stored = env => env.CODA_PLUGIN_STATE ? join(env.CODA_PLUGIN_STATE, 'setup-token') : null;
export async function storeToken(token, env = process.env) {
  const path = stored(env), staged = `${path}.${process.pid}`;
  if (!path || !TOKEN.test(token)) throw new Error('长期登录的令牌没有保存');
  try {
    await writeFile(staged, token, { mode: 0o600, flag: 'wx' });
    await rename(staged, path);
  } finally { await rm(staged, { force: true }); }
}
export async function dropToken(env = process.env) { const path = stored(env); if (path) await rm(path, { force: true }); }
// Which stored token there is, another once it is replaced: null for none, and where this environment says itself what Claude is
// signed in with (a token file, a key, a token, an address, a cloud provider), which stands over it.
export function storedLogin(env = process.env) {
  const path = stored(env);
  if (!path || env.CODA_CLAUDE_OAUTH_TOKEN_FILE !== undefined || authOverrides.some(name => env[name])) return null;
  const found = statSync(path, { bigint: true, throwIfNoEntry: false });
  return found ? `${found.ino}:${found.mtimeNs}` : null;
}
// `env` with that token as its token file, where there is one: what every way Claude is run here goes by.
export const chosenLogin = env => storedLogin(env) === null ? env : { ...env, CODA_CLAUDE_OAUTH_TOKEN_FILE: stored(env) };

// Read only in the SDK driver, never in the product service or host journal.
export async function sdkEnvironment(given = process.env) {
  const env = chosenLogin(given);
  const path = env.CODA_CLAUDE_OAUTH_TOKEN_FILE;
  // Let the SDK use the user's normal login or provider configuration. A token
  // file is an explicit override, never a dependency on a maintainer's machine.
  if (path === undefined) return { ...env };
  const fail = reason => new Error(`Claude SDK setup token: ${reason}`);
  if (!isAbsolute(path)) throw fail('file path must be absolute');
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o600)
      throw fail('file must be a regular file owned by the current user with mode 0600');
    const buffer = Buffer.alloc(8193);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const token = buffer.subarray(0, bytesRead).toString('utf8').replace(/\r?\n$/, '');
    if (bytesRead > 8192 || !TOKEN.test(token))
      throw fail('file must contain one subscription OAuth token');
    const result = { ...env };
    for (const key of authOverrides) delete result[key];
    result.CLAUDE_CODE_OAUTH_TOKEN = token;
    return result;
  } catch (error) {
    if (error.message.startsWith('Claude SDK setup token:')) throw error;
    throw fail('cannot read CODA_CLAUDE_OAUTH_TOKEN_FILE; choose a readable token file or remove this override to use your normal login');
  } finally { await file?.close(); }
}
