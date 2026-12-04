import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip as zip, gunzip as unzip } from 'node:zlib';
import { decode, digestOf, encode, LIMITS } from '../agent-workspace/directory-mirror.mjs';

export const ADAPTER = 'friends/workspace-relay@1';
export const TRANSFER = 'workspace-relay';
export const DIGEST = /^[0-9a-f]{64}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const FRAME_BYTES = 48 * 1024;
export const RELAY_MIN = 4 * 1024 * 1024;
export const MAX_CIPHERTEXT = LIMITS.text + 1024 * 1024;
export const MAX_CONTROL = 8 * 1024 * 1024;
export const EMPTY = digestOf([]);
const metadata = ({ data: _, ...entry }) => entry;
const gzip = promisify(zip), gunzip = promisify(unzip);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function snapshot(text) {
  const value = decode(text);
  if (value.base !== EMPTY || value.deletes.length) throw new Error('首次目录镜像须从空目录开始');
  const entries = value.puts.map(metadata);
  return { entries, version: digestOf(entries), puts: value.puts };
}

export function delta(next, baseEntries) {
  const previous = new Map(baseEntries.map(entry => [entry.path, entry]));
  const puts = next.puts.filter(entry => {
    const before = previous.get(entry.path);
    previous.delete(entry.path);
    return !before || digestOf([metadata(entry)]) !== digestOf([before]);
  });
  return encode({ base: digestOf(baseEntries), puts, deletes: [...previous.keys()] });
}

export function restoreDelta(text, base) {
  const update = decode(text);
  if (update.base !== base.version) throw new Error('中转增量的基线不匹配');
  const entries = new Map(base.puts.map(entry => [entry.path, entry]));
  for (const path of update.deletes) entries.delete(path);
  for (const entry of update.puts) entries.set(entry.path, entry);
  const puts = [...entries.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return encode({ base: EMPTY, puts, deletes: [] });
}

export async function readBounded(body, limit, signal) {
  signal?.throwIfAborted();
  if (!body) throw new Error('缺少文件流');
  const reader = body.getReader(), chunks = [];
  let size = 0;
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return Buffer.concat(chunks, size);
      size += value.length;
      if (size > limit) throw new Error('好友中转消息超过大小上限');
      chunks.push(value);
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

const authenticated = ({ grant, connection, id, project, version, base }) =>
  Buffer.from(JSON.stringify(['coda-friend-workspace-v1', grant, connection, id, project, version, base ?? null]));

export async function seal(text, binding) {
  const packed = await gzip(text, { level: 1 });
  const secret = randomBytes(32), iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret, iv);
  cipher.setAAD(authenticated(binding));
  const bytes = Buffer.concat([cipher.update(packed), cipher.final()]);
  if (bytes.length > MAX_CIPHERTEXT) throw new Error('好友中转密文过大');
  return { bytes, digest: sha256(bytes), key: secret.toString('hex'), iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex') };
}

export async function unseal(bytes, binding, { key, iv, tag }) {
  if (!DIGEST.test(key) || !/^[0-9a-f]{24}$/.test(iv) || !/^[0-9a-f]{32}$/.test(tag)) throw new Error('好友中转密钥格式不正确');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), Buffer.from(iv, 'hex'));
  decipher.setAAD(authenticated(binding));
  decipher.setAuthTag(Buffer.from(tag, 'hex'));
  const packed = Buffer.concat([decipher.update(bytes), decipher.final()]);
  return (await gunzip(packed, { maxOutputLength: LIMITS.text })).toString('utf8');
}

export function checkCiphertext(bytes, { size, digest }) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_CIPHERTEXT || !DIGEST.test(digest)
      || bytes.length !== size || sha256(bytes) !== digest) throw new Error('好友中转密文校验失败');
}

export function frameOf(bytes) {
  const parsed = jsonFrame(bytes);
  return parsed?.method === 'coda/shell' ? parsed.codaShell : null;
}

export function jsonFrame(bytes) {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch { return null; }
}

export function watchLines(body, signal, watching, line, closed) {
  let rest = '', decoder = new TextDecoder();
  const stream = new TransformStream({ transform(chunk, out) {
    out.enqueue(chunk);
    if (!watching()) { rest = ''; decoder = new TextDecoder(); return; }
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = lines.pop();
    if (rest.length > 16 * 1024 * 1024) rest = '';
    for (const value of lines) line(value);
  } });
  body.pipeTo(stream.writable, { signal }).catch(() => {}).finally(closed);
  return stream.readable;
}

export async function replay(send, id, text, signal) {
  const frame = (type, data) => JSON.stringify({ jsonrpc: '2.0', method: 'coda/shell', codaShell: { id, type, ...data } }) + '\n';
  const checked = async line => {
    signal.throwIfAborted();
    const response = await send(line);
    if (response.status !== 204) throw new Error('出借端没有接收镜像帧');
  };
  await checked(frame('request', { command: null, cwd: '' }));
  const bytes = Buffer.from(text);
  for (let i = 0; i < bytes.length; i += FRAME_BYTES)
    await checked(frame('files', { bytes: bytes.subarray(i, i + FRAME_BYTES).toString('base64') }));
  await checked(frame('ready'));
}
