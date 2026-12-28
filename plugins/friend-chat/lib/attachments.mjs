// 本机附件存储，单聊与群聊共用一份。目录 0700、文件 0600：
// - `<dir>/blobs/<sha256>`：正文，按摘要只存一份；只由校验过的临时文件 rename 进来，写到一半崩溃不会留下坏文件；
// - `<dir>/index.json`（临时文件 + rename 原子替换）：`{ v: 2, files: { [sha256]: { size, name?, mime?, uses: [{ context, role, term? }] } } }`，
//   记每份正文被哪些对话用到：context 是单聊会话 ID 或群 ID，role 是 `sent`（我发的）或 `received`（我收的）；
// - `<dir>/partial/<sha256>`：没取完的下载，重启后留着续传；
// - `<dir>/incoming/`：没写完的上传与接管，启动与停止时清空。
// 只有「我发的」对外供应：单聊看会话 ID，群另须是本人当前任期（term 是登记时的 termHash），所以持有摘要不授予别的对话，退群再重入后旧任期的也不再供应。
// 本机读回只看这个对话用没用过它。不自动清理：退群只收回那一任期的供应，正文与用途都留着；只有两种情形收回登记：
// 没发成的消息（release）撤回自己新加的，撤回了的消息（withdraw）收回它在那个对话里的那种用途；没有任何用途了才删正文。索引的读改写一个接一个。
// 旧版（v1）的索引分 `blobs`（分享）与 `cache`（取回）两张表、正文分两个目录，第一次读索引时并成一份。
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, chmod, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { MAX_ATTACHMENT_BYTES, invalidInput, isSha256 } from './envelope.mjs';
import { isGroupId } from './group-events.mjs';
import { isDmId } from './identity.mjs';

// 页面桥接每块正文的上限（base64 后 64 KiB），远低于 128 KiB 的页面消息与 1 MiB 的 coda.self 返回上限。
export const CHUNK_BYTES = 48 * 1024;
// 同时在传的分块上传至多这么多；满了先清掉闲置超时的。
const MAX_UPLOADS = 4, UPLOAD_IDLE_MS = 10 * 60 * 1000, MAX_LABEL = 256;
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
const shaOk = sha256 => {
  if (!isSha256(sha256)) throw invalidInput('sha256 须为 64 位小写十六进制');
};
const sizeOk = size => {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_ATTACHMENT_BYTES) throw invalidInput(`附件须为 1 字节到 ${MAX_ATTACHMENT_BYTES} 字节`);
};
// 附件用在哪个对话：单聊 `{ conv }`，或群 `{ group, termHash }`（本人当前任期）；给 `{ context, term? }`。
function scopeOf({ conv, group, termHash }) {
  if (conv === undefined) { termOk(group, termHash); return { context: group, term: termHash }; }
  if (!isDmId(conv)) throw invalidInput('单聊会话 ID 不合法');
  return { context: conv };
}
const sameUse = a => b => a.context === b.context && a.role === b.role && a.term === b.term;
const withUse = (uses, use) => [...uses.filter(one => !sameUse(use)(one)), use];
async function sizeOf(path) {
  try { return (await stat(path)).size; } catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
}
async function digestOf(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** `dir`：friend-chat 私有数据目录下的附件子目录；`now`：时钟（分块上传的闲置超时用）。 */
export function createAttachments(dir, { now = Date.now } = {}) {
  const blobs = join(dir, 'blobs'), partial = join(dir, 'partial'), incoming = join(dir, 'incoming'), indexPath = join(dir, 'index.json');
  const blobOf = sha256 => join(blobs, sha256);
  const uploads = new Map(), receiving = new Map();
  // 发送途中新加的登记 → 是哪一批（一条消息）加的，没发成时按它撤回；别人再登记同一个用途会换成新的一条，那一批就撤不掉它了。
  const pending = new WeakMap();
  // flights：正在发、消息还没入库的批次 → { context, files }；noPartial：确认过没有半份下载的摘要。
  const flights = new Map(), noPartial = new Set();
  let queue = Promise.resolve(), closed = false, files = null;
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
  async function prepare(sub) {
    await mkdir(sub, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    await chmod(sub, 0o700);
  }
  // 上次运行没写完的上传与接管。
  const swept = rm(incoming, { recursive: true, force: true }).catch(() => {});
  async function incomingPath(name) {
    if (closed) throw failure('invalid_state', '附件存储已停止');
    await swept;
    await prepare(incoming);
    return join(incoming, name);
  }

  // ---- 索引 ------------------------------------------------------------------------------------------------------------
  async function save(next) {
    const temp = `${indexPath}.tmp`;
    await writeFile(temp, JSON.stringify({ v: 2, files: next }), { mode: 0o600 });
    await rename(temp, indexPath);
    files = next;
  }
  async function load() {
    if (files) return files;
    let saved;
    try { saved = JSON.parse(await readFile(indexPath, 'utf8')); } catch (e) { if (e?.code !== 'ENOENT') throw e; saved = { v: 2, files: {} }; }
    if (saved.v === 2) files = saved.files;
    else await upgrade(saved);
    return files;
  }
  // v1 → v2：分享授权记成「我发的」、读回授权记成「我收的」，cache/ 里的正文并进 blobs/。先搬正文再换索引，中途崩溃下次照旧索引重来。
  async function upgrade({ blobs: shared = {}, cache = {} }) {
    const next = {}, old = join(dir, 'cache');
    for (const [role, table] of [['sent', shared], ['received', cache]]) {
      for (const [sha256, { grants, ...meta }] of Object.entries(table)) {
        const uses = grants.map(({ group, termHash }) => ({ context: group, role, ...(role === 'sent' ? { term: termHash } : {}) }));
        next[sha256] = { ...meta, ...next[sha256], uses: uses.reduce(withUse, next[sha256]?.uses ?? []) };
      }
    }
    await prepare(blobs);
    for (const [sha256, { size }] of Object.entries(cache)) {
      if (await sizeOf(blobOf(sha256)) !== size) await rename(join(old, sha256), blobOf(sha256)).catch(e => { if (e?.code !== 'ENOENT') throw e; });
    }
    await rm(old, { recursive: true, force: true });
    await save(next);
  }

  // 校验过的临时文件 `temp` 收进 blobs/（已有同一份就不再放），并记下这个对话用它；`batch` 见 takeIn；给 `{ sha256, size, name?, mime? }`。
  const keep = ({ context, term }, role, { sha256, size, name, mime }, temp, batch) => serial(async () => {
    const old = (await load())[sha256], use = { context, role, ...(role === 'sent' && term ? { term } : {}) };
    const before = old?.uses.find(sameUse(use));
    if (batch) flights.set(batch, { context, files: (flights.get(batch)?.files ?? new Set()).add(sha256) });
    if (batch && (!before || pending.get(before) === batch)) pending.set(use, batch);
    if (await sizeOf(blobOf(sha256)) !== size) {
      await prepare(blobs);
      const file = await open(temp, 'r+');
      try { await file.sync(); } finally { await file.close(); }
      await rename(temp, blobOf(sha256));
    }
    const entry = { ...old, size, ...(name ? { name } : {}), ...(mime ? { mime } : {}),
      uses: withUse(old?.uses ?? [], use) };
    try { await save({ ...files, [sha256]: entry }); } catch (e) {
      // 没登记上的上传不留正文；取回的留着，下次不用再取。
      if (batch && !old) await rm(blobOf(sha256), { force: true });
      throw e;
    }
    return { sha256, size, ...(entry.name ? { name: entry.name } : {}), ...(entry.mime ? { mime: entry.mime } : {}) };
  });
  // 有 `test` 认的用途、正文完整的那一份：`{ size, sha256, name?, mime?, createReadStream(range?) }`，没有给 null。
  async function find(sha256, test) {
    const entry = isSha256(sha256) ? (await serial(load))[sha256] : null;
    if (!entry?.uses.some(test) || await sizeOf(blobOf(sha256)) !== entry.size) return null;
    const { uses, ...meta } = entry;
    return { ...meta, sha256, createReadStream: range => createReadStream(blobOf(sha256), range) };
  }

  function dropUpload(uploadId) {
    const upload = uploads.get(uploadId);
    uploads.delete(uploadId);
    return step(upload, () => rm(upload.path, { force: true }));
  }

  // 同一摘要一次只取一份，后来的等前一个有结论。
  function oneByOne(sha256, run) {
    const result = (receiving.get(sha256) ?? Promise.resolve()).then(run), tail = result.catch(() => {});
    receiving.set(sha256, tail);
    return result.finally(() => { if (receiving.get(sha256) === tail) receiving.delete(sha256); });
  }

  const openLocal = ({ context, sha256 }) => find(sha256, use => use.context === context);

  return {
    /** 登记一个分享给 `group` 本人当前任期 `termHash` 的附件（1 字节到 100 MiB），给 `{ sha256, size, name?, mime? }`。 */
    async register({ bytes, name, mime, ...where } = {}) {
      const scope = scopeOf(where);
      if (!(bytes instanceof Uint8Array)) throw invalidInput('附件须为二进制');
      sizeOk(bytes.length);
      const labels = labelsOf({ name, mime }), sha256 = createHash('sha256').update(bytes).digest('hex'), temp = await incomingPath(randomUUID());
      try {
        await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
        return await keep(scope, 'sent', { sha256, size: bytes.length, ...labels }, temp);
      } finally { await rm(temp, { force: true }); }
    },

    /**
     * 把本机文件 `path`（宿主的上传）或 `bytes`（预览图）接管成要发给单聊 `{ conv }` 或群 `{ group, termHash }` 的附件：边抄边算摘要，
     * 不动原文件；1 字节到 100 MiB，给 `{ sha256, size }`。从这时起它就对这个对话的另一方供应，所以要在签名发布之前做完。
     * `signal` 取消就停下、不登记。`batch` 是调用方给一条消息的对象 `{ arrived?() }`：没发成时用 `release(batch)` 撤回它新加的登记；
     * `arrived()` 说这条消息入库了没有，入库之前它的附件不被 withdraw 收回。
     */
    async takeIn({ path, bytes, signal, batch, ...where }) {
      signal?.throwIfAborted();
      const scope = scopeOf(where), temp = await incomingPath(randomUUID()), hash = createHash('sha256');
      let size = 0;
      try {
        // 先建好临时文件再开抄：读的一头立刻出错时，写流晚到的打开不会在下面删掉之后再建出它。
        const handle = await open(temp, 'wx', 0o600);
        await pipeline(bytes ? [bytes] : createReadStream(path), async function* measured(source) {
          for await (const chunk of source) {
            size += chunk.length;
            sizeOk(size);
            hash.update(chunk);
            yield chunk;
          }
        }, handle.createWriteStream(), { signal });
        sizeOk(size);
        const { sha256 } = await keep(scope, 'sent', { sha256: hash.digest('hex'), size }, temp, batch);
        return { sha256, size };
      } finally { await rm(temp, { force: true }); }
    },

    /** 这一批没发成：撤回它新加的登记（此前就有的、别人也登记了的不动）；没有任何对话再用的正文随即删掉。 */
    release(batch) {
      return serial(async () => {
        flights.delete(batch);
        const next = { ...await load() }, orphans = [];
        let changed = false;
        for (const [sha256, entry] of Object.entries(next)) {
          const uses = entry.uses.filter(use => pending.get(use) !== batch);
          if (uses.length === entry.uses.length) continue;
          changed = true;
          if (uses.length) next[sha256] = { ...entry, uses };
          else { delete next[sha256]; orphans.push(sha256); }
        }
        if (changed) await save(next);
        for (const sha256 of orphans) await rm(blobOf(sha256), { force: true });
      });
    },

    /** 对话 `context` 里消息已入库的批次不再算正在发；在推出 withdraw 的 `gone` 之前调。 */
    async settle(context) {
      for (const [batch, flight] of flights) if (flight.context === context && await batch.arrived?.()) flights.delete(batch);
    },

    /**
     * 照撤回收回对话 `context` 里的用途：`gone` 是 `[{ sha256, roles, used }]`（interactions.mjs 的 withdrawn）。先对要收回「我发的」逐份调
     * `cut(sha256)` 断开正在传的，全断了才动文件；一份删不掉不影响别的，做完别的再抛出。正在作为新附件发出的不收。
     * 这个对话里别的有效消息还写着它的（`used`）改记「我收的」，本机照样能看。没有任何用途了才删正文，先删正文再换索引，中途退出下次照旧重来；收回「我收的」时没取完的也删，正有人在取的留给那次取完再来。重复做无害。
     */
    withdraw(context, gone, cut) {
      const sending = sha256 => [...flights.values()].some(flight => flight.context === context && flight.files.has(sha256));
      return serial(async () => {
        const taking = gone.map(({ sha256, roles, used }) => ({ sha256, used, taken: roles.filter(role => role === 'received' || !sending(sha256)) }));
        for (const { sha256, taken } of taking) if (taken.includes('sent')) cut(sha256);
        const next = { ...await load() }, failures = [];
        let changed = false;
        for (const { sha256, taken, used } of taking) try {
          const entry = next[sha256], left = entry?.uses.filter(use => use.context !== context || !taken.includes(use.role)) ?? [];
          if (entry && left.length < entry.uses.length) {
            if (used && !left.some(use => use.context === context)) left.push({ context, role: 'received' });
            if (left.length) next[sha256] = { ...entry, uses: left };
            else { await rm(blobOf(sha256), { force: true }); delete next[sha256]; }
            changed = true;
          }
          if (taken.includes('received') && !noPartial.has(sha256) && !receiving.has(sha256)) {
            await rm(join(partial, sha256), { force: true });
            noPartial.add(sha256);
          }
        } catch (e) { failures.push(e); }
        if (changed) await save(next);
        if (failures.length) throw failures[0];
      });
    },

    /**
     * 开始一个分块上传，分享给 `group` 本人当前任期 `termHash`：总大小 `size`（1 字节到 100 MiB），可先声明 `sha256`；
     * 给 `{ uploadId, chunkBytes }`。同时在传的至多 4 个，满了（闲置超时的清掉后仍满）给 busy。
     */
    async beginUpload({ group, termHash, size, sha256, name, mime } = {}) {
      termOk(group, termHash);
      sizeOk(size);
      if (sha256 !== undefined) shaOk(sha256);
      const labels = labelsOf({ name, mime });
      if (closed) throw failure('invalid_state', '附件存储已停止');
      if (uploads.size >= MAX_UPLOADS) for (const [id, one] of uploads) if (now() - one.touched > UPLOAD_IDLE_MS) dropUpload(id);
      if (uploads.size >= MAX_UPLOADS) throw failure('busy', `同时在传的附件至多 ${MAX_UPLOADS} 个，请稍后再试`);
      const uploadId = randomUUID(), path = join(incoming, uploadId);
      const upload = { group, termHash, size, sha256, labels, path, received: 0, hash: createHash('sha256'), touched: now(), queue: Promise.resolve() };
      uploads.set(uploadId, upload);
      try {
        await writeFile(await incomingPath(uploadId), '', { mode: 0o600, flag: 'wx' });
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
          return await keep(scopeOf({ group, termHash }), 'sent', { sha256, size, ...labels }, upload.path);
        } finally { await rm(upload.path, { force: true }); }
      });
    },

    /**
     * 对外供应的附件：本机在单聊 `{ conv }` 或群 `{ group, termHash }`（本人当前任期）里发出过的，给 `{ size, sha256, createReadStream(range?) }`；
     * 摘要不合法、不存在、只是收到的，或没发到这个对话（这一任期）的给 null。
     */
    async openShared({ sha256, ...where }) {
      return find(sha256, sameUse({ ...scopeOf(where), role: 'sent' }));
    },

    /** 本机自己看：`context`（单聊会话 ID 或群 ID）里发过或收到的附件，给法同 openShared；退了群、不再是好友也照样能看。 */
    openLocal,

    /** 此刻本机有哪些：给 `(context, sha256) => boolean`，那个对话用过它、正文也在才算；一次问很多份时用。 */
    async holding() {
      const index = await serial(load), names = new Set(await readdir(blobs).catch(e => { if (e?.code === 'ENOENT') return []; throw e; }));
      return (context, sha256) => names.has(sha256) && Boolean(index[sha256]?.uses.some(use => use.context === context));
    },

    /**
     * 取一份附件给单聊 `{ conv }` 或群 `{ group, termHash }`，记成「我收的」，给 `{ sha256, size }`；本机已有同一份就不再取。
     * `size` 是描述里写的大小（可不给）：本机那份与它不符给 integrity_error；对方给的由 `pull` 核对。
     * `pull(offset, { start(from), write(chunk) })` 从 `offset`（上次留下的字节数）起取正文：先 `start(from)` 说对方实际从哪给起
     * （等于 `offset`，或 0 表示从头来），再逐段写。整份的 sha256 对上才收下；对不上就删掉，这次是续传的就从头再取一遍，否则给 integrity_error。
     * `pull` 因别的原因失败（断线、对方不在）时，已收的留着下次续。
     */
    async receive({ sha256, size: expected, ...where }, pull) {
      const scope = scopeOf(where);
      shaOk(sha256);
      if (closed) throw failure('invalid_state', '附件存储已停止');
      const path = join(partial, sha256);
      const received = async size => {
        await keep(scope, 'received', { sha256, size }, path);
        await rm(path, { force: true });
        return { sha256, size };
      };
      return oneByOne(sha256, async () => {
        noPartial.delete(sha256);
        const known = (await serial(load))[sha256], held = await sizeOf(blobOf(sha256));
        if (held && held === (known?.size ?? held)) {
          if (held !== (expected ?? held)) throw failure('integrity_error', '附件大小与描述不符');
          return received(held);
        }
        await prepare(partial);
        for (;;) {
          const offset = await sizeOf(path) ?? 0;
          let file = null;
          try {
            await pull(offset, {
              start: async from => { file = await open(path, from ? 'a' : 'w', 0o600); },
              write: chunk => file.writeFile(chunk),
            });
          } catch (e) {
            if (e?.code !== 'integrity_error') throw e;
            await rm(path, { force: true });
            if (!offset) throw e;
            continue;
          } finally { await file?.close(); }
          if (await digestOf(path) === sha256) return received(await sizeOf(path));
          await rm(path);
          if (!offset) throw failure('integrity_error', '附件摘要不符');
        }
      });
    },

    /**
     * 分段读回 `context`（群 ID 或单聊会话 ID）里发过或收到的附件：`offset` 在 `[0, size)`，`length` 1 字节到 48 KiB；
     * 给 `{ offset, size, eof, bytes }`。这个对话没用过它、或本机没有正文给 not_found。
     */
    async readChunk({ context, sha256, offset, length } = {}) {
      shaOk(sha256);
      if (!Number.isSafeInteger(length) || length < 1 || length > CHUNK_BYTES) throw invalidInput(`length 须为 1 到 ${CHUNK_BYTES}`);
      const found = await openLocal({ context, sha256 });
      if (!found) throw failure('not_found', '本机没有这个对话的这个附件');
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= found.size) throw invalidInput(`offset 须为 0 到 ${found.size - 1}`);
      const end = Math.min(offset + length, found.size), bytes = Buffer.concat(await found.createReadStream({ start: offset, end: end - 1 }).toArray());
      return { offset, size: found.size, eof: end === found.size, bytes };
    },

    /** 本机在 `group` 的任期 `termHash` 结束：只收回这一 `(群, 任期)` 的对外供应；正文与「我发的」都留着，本机照样能看。 */
    async revokeGroup(group, termHash) {
      termOk(group, termHash);
      return serial(async () => {
        const held = use => use.context === group && use.term === termHash;
        const changed = Object.entries(await load()).filter(([, { uses }]) => uses.some(held)).map(([sha256, entry]) => {
          const left = { context: group, role: 'sent' }, batch = pending.get(entry.uses.find(held));
          // 正在发的那条随后会因退群失败：它新加的登记换了写法也还撤得回。
          if (batch && !entry.uses.some(sameUse(left))) pending.set(left, batch);
          return [sha256, { ...entry, uses: withUse(entry.uses.filter(use => !held(use)), left) }];
        });
        if (changed.length) await save({ ...files, ...Object.fromEntries(changed) });
      });
    },

    /** 停止（取件由调用方先掐断）：作废在传的分块上传，清空没写完的上传与接管（没取完的下载留着续传）；之后不再接受新的。 */
    async close() {
      closed = true;
      const pending = [...uploads.values()].map(one => one.queue);
      uploads.clear();
      await Promise.allSettled([swept, ...pending, ...receiving.values()]);
      await queue;
      await rm(incoming, { recursive: true, force: true });
    },
  };
}
