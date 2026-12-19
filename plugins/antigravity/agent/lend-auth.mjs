import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { replaceCredentialFile } from './lend-file.mjs';
import { keyringPrefix, loginStores, readLoginRecord } from './sealed-runtime.mjs';

// Use the same trusted executable as go-keyring. security -i parses one command per line.
function keychainCommand({ service, account, keychainPath }, value) {
  const args = ['add-generic-password', '-U', '-s', service, '-a', account, '-w', value];
  if (keychainPath) args.push(keychainPath);
  return args.map(arg => arg.replace(/[\s"'\\]/g, '\\$&')).join(' ') + '\n';
}

async function writeKeychain(command, signal) {
  const done = promisify(execFile)('/usr/bin/security', ['-i'], { signal });
  done.child.stdin.on('error', () => {});
  done.child.stdin.end(command);
  // At exactly 4096 bytes the trailing newline can be read as a second, successful command.
  const { stderr } = await done;
  if (stderr.includes('add-generic-password: returned')) throw new Error('Antigravity 钥匙串拒绝更新');
}

// Nocturne audits the revision. Keep only the latest digest per store, entirely local.
function revision(store, raw) {
  const digest = createHash('sha256').update(raw).digest('hex');
  if (store.digest !== digest) {
    store.digest = digest;
    store.revision = store.name + ':' + randomUUID();
  }
  return store.revision;
}

export function lendAuth(options = {}, report) {
  const stores = loginStores(options);
  async function readCredential(signal) {
    const record = await readLoginRecord(stores, signal);
    if (!record) return { data: null };
    return { data: Buffer.from(record.token).toString('base64'), revision: revision(record.store, record.raw) };
  }

  function reject(reason) {
    report?.(reason);
    return { result: 'rejected', reason };
  }
  function conflict() {
    report?.('Antigravity 登录写回冲突，出借机登录已变化，请重试');
    return { result: 'conflict' };
  }

  async function commitCredential({ data, expectedRevision }, signal) {
    if (data === null) return reject('借用会话不删除出借机登录');
    const bytes = Buffer.from(data, 'base64');
    let value;
    try {
      value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      JSON.parse(value);
    } catch { return reject('Antigravity 令牌不是合法 JSON'); }

    const timeout = () => report?.('出借机写回 Antigravity 登录超时');
    signal?.addEventListener('abort', timeout, { once: true });
    let failure = '出借机写回 Antigravity 登录失败';
    try {
      let store, raw;
      if (expectedRevision == null) {
        const current = await readLoginRecord(stores, signal);
        store = current?.store ?? stores.find(item => item.name === 'file');
        raw = current?.raw;
      } else store = stores.find(item => item.revision === expectedRevision);
      if (!store) return conflict();
      if (store.name === 'secret') return reject('Linux 出借尚未开放写回');
      if (expectedRevision != null) {
        if (store.name === 'keychain') failure = '出借机无法重读 Antigravity 钥匙串';
        try { raw = await store.read(signal); }
        catch (error) {
          if (store.missing(error)) return conflict();
          throw error;
        }
        if (raw == null || revision(store, raw) !== expectedRevision) return conflict();
      }
      signal?.throwIfAborted();
      if (store.name === 'keychain') {
        failure = '出借机钥匙串拒绝写回 Antigravity 登录，请检查钥匙串访问权限';
        if (raw.startsWith(keyringPrefix)) value = keyringPrefix + bytes.toString('base64');
        else value = value.replace(/[\r\n]/g, '');
        const command = keychainCommand(store, value);
        if (Buffer.byteLength(command) > 4096) return reject('Antigravity 钥匙串写回命令超过 4096 字节，无法保存刷新后的登录');
        if (options.keychain) await options.keychain.write(value, signal);
        else await writeKeychain(command, signal);
      } else await replaceCredentialFile(store.path, bytes, signal);
      return { result: 'committed', revision: revision(store, value) };
    } catch (error) {
      if (!signal?.aborted) {
        if (error.name === 'TimeoutError') timeout();
        else report?.(failure);
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', timeout);
    }
  }
  return { readCredential, commitCredential };
}
