import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { replaceCredentialFile } from './lend-file.mjs';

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

// The launch already has privateLayout's secure storage override. Only the lender knows this path and account.
export function lendAuth(env, stderr, run = security) {
  const storage = env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR;
  const service = keychainService(storage);
  const user = env.USER || userInfo().username;
  const account = /^[a-zA-Z0-9._-]+$/.test(user) ? user : 'claude-code-user';
  const path = join((storage || join(env.HOME, '.claude')).normalize(), '.credentials.json');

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

  async function readCredential(signal) {
    const record = await current(signal);
    return record ? { data: record.bytes.toString('base64'), revision: record.revision } : { data: null };
  }

  async function commitCredential({ data, expectedRevision }, signal) {
    if (data === null) {
      const reason = '借用会话不删除出借机 Claude 登录';
      stderr.write(reason + '\n');
      return { result: 'rejected', reason };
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
