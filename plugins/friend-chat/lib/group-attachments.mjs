// 本机群附件，目录 0700、文件 0600：
// - `<dir>/blobs/<sha256>`：本机分享给群的正文；`<dir>/cache/<sha256>`：经群隧道取回、校验过的正文，只供本机按群分段读回；
// - `<dir>/index.json`（临时文件 + rename 原子替换）记每个摘要授权给哪些 `(群, 本人当时的任期 termHash)`：`blobs` 是分享授权，`cache` 是读回授权；
// - `<dir>/incoming/`：分块上传与下载中的临时文件，存储关闭时清空。
// 只有授权给某群本人当前任期的摘要才能经该群下载或读回：持有摘要本身不授予跨群权，退群再重入（新任期）后旧任期的授权也不再生效。
// 退群只撤销刚结束的那一个 `(群, 任期)` 的授权（同机另一个人身份在同群的授权不动），没有任何授权引用的正文才删掉。索引的读改写一个接一个。
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { invalidInput } from './envelope.mjs';
import { isGroupId } from './group-events.mjs';

export const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024;
// 页面桥接每块正文的上限（base64 后 64 KiB），远低于 128 KiB 的页面消息与 1 MiB 的 coda.self 返回上限。
export const CHUNK_BYTES = 48 * 1024;
// 同时在传的分块上传至多这么多；满了先清掉闲置超时的。
const MAX_UPLOADS = 4, UPLOAD_IDLE_MS = 10 * 60 * 1000;
const SHA256 = /^[0-9a-f]{64}$/, MAX_LABEL = 256;
// 附件摘要与任期 termHash 都是 64 位小写十六进制。
export const isSha256 = value => typeof value === 'string' && SHA256.test(value);
const same = (one, group, termHash) => one.group === group && one.termHash === termHash;
const granted = (entry, group, termHash) => entry.grants.some(one => same(one, group, termHash));
const failure = (code, message) => Object.assign(new Error(message), { code, effects: 'none' });

const label = (value, what) => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value || value.length > MAX_LABEL) throw invalidInput(`${what}须为 1 到 ${MAX_LABEL} 个字符`);
  return value;
};
const labelsOf = ({ name, mime }) => ({ name: label(name, '附件名'), mime: label(mime, 'MIME 类型') });
const termOk = (group, termHash) => {
  if (!isGroupId(group) || !isSha256(termHash)) throw invalidInput('群 ID 或任期不合法');
};

/** `dir`：friend-chat 私有数据目录下的附件子目录；`now`：时钟（分块上传的闲置超时用）。 */
export function createGroupAttachments(dir, { now = Date.now } = {}) {
  const blobs = join(dir, 'blobs'), cacheDir = join(dir, 'cache'), incoming = join(dir, 'incoming'), indexPath = join(dir, 'index.json');
  const uploads = new Map();
  let queue = Promise.resolve(), closed = false;
  const serial = run => {
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  };
  // 同一个上传的各块、提交一个接一个。
  const step = (upload, run) => {
    const result = upload.queue.then(run);
    upload.queue = result.catch(() => {});
    return result;
  };
  async function readIndex() {
    try {
      const { blobs: shared = {}, cache = {} } = JSON.parse(await readFile(indexPath, 'utf8'));
      return { blobs: shared, cache };
    } catch (e) { if (e?.code === 'ENOENT') return { blobs: {}, cache: {} }; throw e; }
  }
  async function atomicWrite(path, data) {
    const temp = join(dir, `.tmp-${randomUUID()}`);
    try {
      await writeFile(temp, data, { mode: 0o600 });
      await chmod(temp, 0o600);
      await rename(temp, path);
    } catch (e) { await rm(temp, { force: true }); throw e; }
  }
  const writeIndex = index => atomicWrite(indexPath, JSON.stringify({ v: 1, ...index }));
  async function exists(path) {
    try { return (await stat(path)).isFile(); } catch (e) { if (e?.code === 'ENOENT') return false; throw e; }
  }
  async function prepare(sub) {
    await mkdir(sub, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    await chmod(sub, 0o700);
  }
  // 在 `kind`（blobs 或 cache）里给摘要加上 `(group, termHash)` 的授权；正文不在就用 `place(path)` 放进去。
  const grant = (kind, { group, termHash, sha256, size, name, mime }, place) => serial(async () => {
    const sub = kind === 'blobs' ? blobs : cacheDir, path = join(sub, sha256);
    await prepare(sub);
    if (!(await exists(path))) await place(path);
    const index = await readIndex(), old = index[kind][sha256];
    const entry = { size, grants: [...(old?.grants ?? []).filter(one => !same(one, group, termHash)), { group, termHash }],
      ...(name ? { name } : old?.name ? { name: old.name } : {}), ...(mime ? { mime } : old?.mime ? { mime: old.mime } : {}) };
    await writeIndex({ ...index, [kind]: { ...index[kind], [sha256]: entry } });
    return { sha256, size, ...(entry.name ? { name: entry.name } : {}), ...(entry.mime ? { mime: entry.mime } : {}) };
  });
  function dropUpload(uploadId) {
    const upload = uploads.get(uploadId);
    uploads.delete(uploadId);
    return step(upload, () => rm(upload.path, { force: true }));
  }

  return {
    /** 登记一个分享给 `group` 本人当前任期 `termHash` 的附件（1 字节到 16 MiB），给 `{ sha256, size, name?, mime? }`。 */
    async register({ group, termHash, bytes, name, mime } = {}) {
      termOk(group, termHash);
      if (!(bytes instanceof Uint8Array)) throw invalidInput('附件须为二进制');
      if (bytes.length < 1 || bytes.length > MAX_ATTACHMENT_BYTES) throw invalidInput(`附件须为 1 字节到 ${MAX_ATTACHMENT_BYTES} 字节`);
      const labels = labelsOf({ name, mime }), sha256 = createHash('sha256').update(bytes).digest('hex');
      return grant('blobs', { group, termHash, sha256, size: bytes.length, ...labels }, path => atomicWrite(path, bytes));
    },

    /**
     * 开始一个分块上传，分享给 `group` 本人当前任期 `termHash`：总大小 `size`（1 字节到 16 MiB），可先声明 `sha256`；
     * 给 `{ uploadId, chunkBytes }`。同时在传的至多 4 个，满了（闲置超时的清掉后仍满）给 busy。
     */
    async beginUpload({ group, termHash, size, sha256, name, mime } = {}) {
      termOk(group, termHash);
      if (!Number.isSafeInteger(size) || size < 1 || size > MAX_ATTACHMENT_BYTES) throw invalidInput(`附件须为 1 字节到 ${MAX_ATTACHMENT_BYTES} 字节`);
      if (sha256 !== undefined && !isSha256(sha256)) throw invalidInput('sha256 须为 64 位小写十六进制');
      const labels = labelsOf({ name, mime });
      if (closed) throw failure('invalid_state', '附件存储已停止');
      if (uploads.size >= MAX_UPLOADS) for (const [id, one] of uploads) if (now() - one.touched > UPLOAD_IDLE_MS) dropUpload(id);
      if (uploads.size >= MAX_UPLOADS) throw failure('busy', `同时在传的附件至多 ${MAX_UPLOADS} 个，请稍后再试`);
      const uploadId = randomUUID(), path = join(incoming, uploadId);
      const upload = { group, termHash, size, sha256, labels, path, received: 0, hash: createHash('sha256'), touched: now(), queue: Promise.resolve() };
      uploads.set(uploadId, upload);
      try {
        await prepare(incoming);
        await writeFile(path, '', { mode: 0o600, flag: 'wx' });
      } catch (e) { uploads.delete(uploadId); throw e; }
      return { uploadId, chunkBytes: CHUNK_BYTES };
    },

    /** 接着写一块：`offset` 须正好是已收到的字节数，`bytes` 1 字节到 48 KiB 且不超出声明的总大小；给 `{ received }`。 */
    appendUpload({ uploadId, offset, bytes } = {}) {
      const upload = uploads.get(uploadId);
      if (!upload) return Promise.reject(failure('not_found', '没有这个上传，或它已失效'));
      if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > CHUNK_BYTES) return Promise.reject(invalidInput(`每块须为 1 字节到 ${CHUNK_BYTES} 字节`));
      return step(upload, async () => {
        if (uploads.get(uploadId) !== upload) throw failure('not_found', '没有这个上传，或它已失效');
        if (offset !== upload.received) throw invalidInput(`offset 须为 ${upload.received}`);
        if (upload.received + bytes.length > upload.size) throw invalidInput('超出了声明的总大小');
        try { await appendFile(upload.path, bytes); } catch (e) { uploads.delete(uploadId); await rm(upload.path, { force: true }); throw e; }
        upload.hash.update(bytes);
        upload.received += bytes.length;
        upload.touched = now();
        return { received: upload.received };
      });
    },

    /**
     * 提交分块上传：须已收满声明的大小、摘要与声明的一致（没声明不比），且 `termOf(group)` 给的本人当前任期仍是开始时那个，
     * 才登记分享并给 `{ sha256, size, name?, mime? }`；收满之后无论成败这个上传都作废。
     */
    commitUpload({ uploadId, termOf } = {}) {
      const upload = uploads.get(uploadId);
      if (!upload) return Promise.reject(failure('not_found', '没有这个上传，或它已失效'));
      return step(upload, async () => {
        if (uploads.get(uploadId) !== upload) throw failure('not_found', '没有这个上传，或它已失效');
        if (upload.received !== upload.size) throw invalidInput(`还差 ${upload.size - upload.received} 字节没传`);
        uploads.delete(uploadId);
        try {
          const sha256 = upload.hash.digest('hex'), { group, termHash, size, labels } = upload;
          if (upload.sha256 !== undefined && sha256 !== upload.sha256) throw failure('integrity_error', '附件摘要与声明的不符');
          if ((await termOf(group)) !== termHash) throw failure('invalid_state', '本机已不在这个群的那一任期，上传作废');
          return await grant('blobs', { group, termHash, sha256, size, ...labels }, path => rename(upload.path, path));
        } finally { await rm(upload.path, { force: true }); }
      });
    },

    /**
     * 授权给 `group` 本人当前任期 `termHash` 的附件：`{ size, sha256, createReadStream() }`；摘要不合法、不存在或没授权给这个群的
     * 这一任期给 null。
     */
    async openForGroup({ group, termHash, sha256 } = {}) {
      if (!isGroupId(group) || !isSha256(termHash) || !isSha256(sha256)) return null;
      const entry = (await serial(readIndex)).blobs[sha256];
      if (!entry || !granted(entry, group, termHash)) return null;
      const path = join(blobs, sha256);
      let info;
      try { info = await stat(path); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
      if (!info.isFile() || info.size !== entry.size) return null;
      return { size: entry.size, sha256, createReadStream: () => createReadStream(path) };
    },

    /**
     * 下载缓存的写入器：正文逐段 `write(chunk)` 进临时文件，校验通过后 `commit({ group, termHash, sha256, size })` 原子放进缓存并
     * 授权给这个群的这一任期读回（给 `{ sha256, size }`），失败就 `discard()`。
     */
    async cacheWriter() {
      if (closed) throw failure('invalid_state', '附件存储已停止');
      await prepare(incoming);
      const temp = join(incoming, `fetch-${randomUUID()}`);
      await writeFile(temp, '', { mode: 0o600, flag: 'wx' });
      return {
        write: chunk => appendFile(temp, chunk),
        async commit({ group, termHash, sha256, size }) {
          termOk(group, termHash);
          try { return await grant('cache', { group, termHash, sha256, size }, path => rename(temp, path)); } finally { await rm(temp, { force: true }); }
        },
        discard: () => rm(temp, { force: true }),
      };
    },

    /**
     * 从下载缓存分段读回授权给 `group` 本人当前任期 `termHash` 的附件：`offset` 在 `[0, size)`，`length` 1 字节到 48 KiB；
     * 给 `{ offset, size, eof, bytes }`。没取回过或没授权给这个群的这一任期给 not_found。
     */
    async readChunk({ group, termHash, sha256, offset, length } = {}) {
      termOk(group, termHash);
      if (!isSha256(sha256)) throw invalidInput('sha256 须为 64 位小写十六进制');
      if (!Number.isSafeInteger(length) || length < 1 || length > CHUNK_BYTES) throw invalidInput(`length 须为 1 到 ${CHUNK_BYTES}`);
      const entry = (await serial(readIndex)).cache[sha256];
      if (!entry || !granted(entry, group, termHash)) throw failure('not_found', '本机没有为这个群取回过这个附件');
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= entry.size) throw invalidInput(`offset 须为 0 到 ${entry.size - 1}`);
      const bytes = Buffer.alloc(Math.min(length, entry.size - offset));
      let file;
      try { file = await open(join(cacheDir, sha256), 'r'); } catch (e) { if (e?.code === 'ENOENT') throw failure('not_found', '本机没有为这个群取回过这个附件'); throw e; }
      try {
        const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
        if (bytesRead !== bytes.length) throw failure('integrity_error', '本机缓存的附件不完整');
      } finally { await file.close(); }
      return { offset, size: entry.size, eof: offset + bytes.length === entry.size, bytes };
    },

    /** 本机在 `group` 的任期 `termHash` 结束：只撤销分享与读回里这一 `(群, 任期)` 的授权，不再有任何授权的正文一并删掉。 */
    async revokeGroup(group, termHash) {
      termOk(group, termHash);
      return serial(async () => {
        const index = await readIndex(), next = { blobs: {}, cache: {} }, orphans = [];
        let changed = false;
        for (const [kind, sub] of [['blobs', blobs], ['cache', cacheDir]]) {
          for (const [sha256, entry] of Object.entries(index[kind])) {
            const grants = entry.grants.filter(one => !same(one, group, termHash));
            changed ||= grants.length !== entry.grants.length;
            if (grants.length) next[kind][sha256] = { ...entry, grants };
            else orphans.push(join(sub, sha256));
          }
        }
        if (!changed) return;
        await writeIndex(next);
        for (const path of orphans) await rm(path, { force: true });
      });
    },

    /** 停止：作废在传的分块上传，清空临时文件；之后不再接受新的上传与下载缓存。 */
    async close() {
      closed = true;
      const pending = [...uploads.values()].map(one => one.queue);
      uploads.clear();
      await Promise.allSettled(pending);
      await rm(incoming, { recursive: true, force: true });
    },
  };
}
