import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { replaceCredentialFile } from './lend-file.mjs';

// Claude Code's own lock on its credentials file, and how long it lets one lie before taking it for abandoned (CLI 2.1.354).
const LOCK = '.storage-write.lock', LOCK_STALE_MS = 15_000, LOCK_RETRY_MS = 25;
const COMMIT_BUDGET_MS = 4200;

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function keychainService(directory) {
  return 'Claude Code-credentials' + (directory ? '-' + digest(directory.normalize()).slice(0, 8) : '');
}

async function security(args, signal, input) {
  const done = promisify(execFile)('/usr/bin/security', args, { signal });
  if (input) {
    done.child.stdin.on('error', () => {});
    done.child.stdin.end(input);
  }
  const { stdout, stderr } = await done;
  if (stderr.includes('add-generic-password: returned')) throw new Error('Claude 钥匙串拒绝更新');
  return stdout.replace(/\n$/, '');
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Never the parser's own error: it quotes the text.
function parse(bytes) {
  let value;
  try { value = JSON.parse(bytes); } catch {}
  if (!object(value)) throw new Error('Claude 凭据文件无效');
  return value;
}
// All that a guest is given or changes of the file: the rest (`mcpOAuth`) is the lender's own.
const loginOf = ({ claudeAiOauth }) => object(claudeAiOauth) && Object.keys(claudeAiOauth).length ? { claudeAiOauth } : undefined;
const bytesOf = login => Buffer.from(JSON.stringify(login), 'utf8');

const unless = (...codes) => error => { if (!codes.includes(error.code)) throw error; return false; };

// Whether the lock was left behind, what its holder left in it removed. A holder that wrote its own since still holds it.
async function abandoned(lock) {
  const stale = async path => Date.now() - (await stat(path)).mtimeMs > LOCK_STALE_MS;
  if (!await stale(lock)) return false;
  for (const name of await readdir(lock)) {
    const holder = join(lock, name);
    if (!name.startsWith('holder-') || !await stale(holder)) return false;
    await unlink(holder);
  }
  return true;
}

// The lock is a directory, as Claude Code's own, with a file of its holder's in it: one that is held is never empty, so neither the
// `rename` of who takes over an abandoned one nor the `rmdir` of who held it before can remove it.
async function locked(directory, signal, work) {
  const lock = join(directory, LOCK), token = randomUUID(), holder = join(lock, 'holder-' + token), staging = `${lock}.acquire.${token}`;
  const release = () => unlink(holder).then(() => rmdir(lock)).catch(() => {});
  async function acquire() {
    signal.throwIfAborted();
    if (await mkdir(lock).then(() => true, unless('EEXIST'))) {
      // Empty until now, it may have been replaced by one taking over the lock before it.
      if (!await writeFile(holder, '').then(() => true, unless('ENOENT'))) return false;
      if ((await readdir(lock)).length === 1) return true;
      await release();
      return false;
    }
    return await abandoned(lock).catch(unless('ENOENT')) && rename(staging, lock).then(() => true, unless('ENOTEMPTY', 'EEXIST'));
  }
  await mkdir(staging);
  try {
    await writeFile(join(staging, 'holder-' + token), '');
    while (!await acquire()) await delay(LOCK_RETRY_MS, undefined, { signal });
    return await work();
  } finally {
    // Whatever failed since the holder was written; nothing where the lock is not held.
    await release();
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

// The launch already has privateLayout's secure storage override. Only the lender knows this path and account.
export function lendAuth(env, stderr, run = security) {
  const storage = env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR;
  const service = keychainService(storage);
  const user = env.USER || userInfo().username;
  const account = /^[a-zA-Z0-9._-]+$/.test(user) ? user : 'claude-code-user';
  const path = join((storage || join(env.HOME, '.claude')).normalize(), '.credentials.json');

  const linux = process.platform === 'linux';

  // Recheck both the source and its contents on commit. Only the opaque revision goes into Nocturne's audit.
  let previous, revision;
  function remember(source, bytes) {
    const fingerprint = source + ':' + digest(bytes);
    if (fingerprint !== previous) {
      previous = fingerprint;
      revision = randomUUID();
    }
    return { source, bytes, revision };
  }

  async function current(signal) {
    try {
      const value = await run(['find-generic-password', '-a', account, '-w', '-s', service], signal);
      const bytes = Buffer.from(value, /^[0-9a-f]+$/i.test(value) ? 'hex' : 'utf8');
      return remember('keychain', bytes);
    } catch (error) {
      if (error.code !== 44) throw error;
    }
    try {
      const bytes = await readFile(path, { signal });
      return remember('file', bytes);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      previous = undefined;
    }
  }

  // Linux has no keychain: the file is the login.
  async function readFileLogin(signal) {
    let bytes;
    try { bytes = await readFile(path, { signal }); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { data: null };
    }
    const login = loginOf(parse(bytes));
    if (!login) return { data: null };
    const projected = bytesOf(login);
    return { data: projected.toString('base64'), revision: remember('file', projected).revision };
  }

  async function commitFileLogin(incoming, expectedRevision, signal) {
    const gone = { result: 'rejected', reason: '出借机 Claude 登录已退出' };
    const absent = error => { if (error.code !== 'ENOENT') throw error; };
    const target = await realpath(path).catch(absent);
    if (!target) return gone;
    const live = AbortSignal.any([AbortSignal.timeout(COMMIT_BUDGET_MS), ...signal ? [signal] : []]);
    return locked(dirname(target), live, async () => {
      const bytes = await readFile(target, { signal: live }).catch(absent);
      const stored = bytes && parse(bytes), login = stored && loginOf(stored);
      if (!login) return gone;
      if (remember('file', bytesOf(login)).revision !== expectedRevision) return { result: 'conflict' };
      await replaceCredentialFile(target, JSON.stringify({ ...stored, ...incoming }), live);
      return { result: 'committed', revision: remember('file', bytesOf(incoming)).revision };
    });
  }

  async function readCredential(signal) {
    if (linux) return readFileLogin(signal);
    const record = await current(signal);
    return record ? { data: record.bytes.toString('base64'), revision: record.revision } : { data: null };
  }

  async function commitCredential({ data, expectedRevision }, signal) {
    if (data === null) {
      const reason = '借用会话不删除出借机 Claude 登录';
      stderr.write(reason + '\n');
      return { result: 'rejected', reason };
    }
    if (linux) {
      let incoming;
      try { incoming = loginOf(parse(Buffer.from(data, 'base64'))); } catch {}
      if (!incoming) return { result: 'rejected', reason: 'Claude 登录凭据格式无效' };
      return commitFileLogin(incoming, expectedRevision, signal);
    }
    const record = await current(signal);
    if (!record || record.revision !== expectedRevision) return { result: 'conflict' };
    const bytes = Buffer.from(data, 'base64');
    if (record.source === 'keychain') {
      // Like Claude Code, send the value as hex on stdin. Never put a token in argv.
      const input = `add-generic-password -U -a "${account}" -s "${service}" -X "${bytes.toString('hex')}"\n`;
      if (input.length > 4096) return { result: 'rejected', reason: 'Claude 钥匙串写回命令超过 4096 字节' };
      await run(['-i'], signal, input);
    } else await replaceCredentialFile(path, bytes, signal);
    return { result: 'committed', revision: remember(record.source, bytes).revision };
  }

  return { readCredential, commitCredential };
}
