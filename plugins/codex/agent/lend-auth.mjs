import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

// Layer audits revisions. Identify the open file and generation without a content digest.
async function revision(file) {
  const { dev, ino, ctimeNs, mtimeNs, size } = await file.stat({ bigint: true });
  return [dev, ino, ctimeNs, mtimeNs, size].join(':');
}

export async function readAuthFile(home, signal) {
  try {
    await using file = await open(join(home, 'auth.json'));
    const before = await revision(file);
    const data = await file.readFile({ signal });
    return { data, revision: before };
  } catch (error) {
    if (error.code === 'ENOENT') return { data: null };
    throw error;
  }
}

// Node has no flock. The locks belong to the shared open file descriptions and
// survive the helper's exit until Node closes both handles. The helper receives only the lock handles.
const lock = `
import fcntl, time
fcntl.flock(3, fcntl.LOCK_EX)
while True:
    try:
        fcntl.flock(4, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except BlockingIOError:
        time.sleep(0.01)
`;

export async function commitAuthFile(home, { data, expectedRevision }, signal) {
  if (data === null) return { result: 'rejected', reason: '借用会话不删除出借机登录' };
  const bytes = Buffer.from(data, 'base64');
  try { JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { return { result: 'rejected', reason: 'auth.json 不是合法 JSON' }; }

  await using first = await open(join(home, 'auth.lock'), 'a', 0o600);
  await using second = await open(join(home, 'auth.json.lock'), 'a', 0o600);
  const helper = spawn('/usr/bin/python3', ['-IS', '-c', lock], {
    stdio: ['ignore', 'ignore', 'ignore', first.fd, second.fd], env: {}, signal, timeout: 3500,
  });
  const [code, killed] = await once(helper, 'exit');
  if (killed) throw new DOMException('Codex 登录写回等待文件锁超时', 'TimeoutError');
  if (code !== 0) throw new Error('Codex 登录写回无法取得文件锁');

  const current = await readAuthFile(home, signal);
  if (expectedRevision != null && current.revision !== expectedRevision) return { result: 'conflict' };
  const temporary = join(home, '.auth-' + randomUUID());
  await using file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(bytes, { signal });
    await file.sync();
    signal?.throwIfAborted();
    await rename(temporary, join(home, 'auth.json'));
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
  await using directory = await open(home);
  await directory.sync();
  return { result: 'committed', revision: await revision(file) };
}
