// 一本记忆的全部磁盘读写：路径边界、定宽 seek、追加、修尾、建树、截断，以及认领旧库时的整份复制。引擎碰磁盘只经过这个文件。
//
// 记忆在插件状态目录里，按名字存放（memoryDir 是 queue.mjs 的 memoryRel(name)，即 memories/<名字>）：
//   <stateDir>/<memoryDir>/LOG.txt       只追加、永不编辑的日志，每条 LOG_REC 字节；存在（哪怕是空文件）就表示这本记忆已建
//   <stateDir>/<memoryDir>/TREE/<size>   块大小为 size（2、4、8…）那一层的摘要，每条 TREE_REC 字节
//   <stateDir>/<memoryDir>/config        可选，手写的尺寸覆盖；本引擎从不生成、从不改写它
//
// 不变式（I1–I4 在 optmem.mjs）：
//   I5 路径边界：openStore 从 <root>/<memoryDir> 起逐级向上找到最深的已存在路径（按 lstat 判断，悬空的符号链接也算存在），
//      它的 realpath 必须落在 realpath(root) 之内，否则 memory_dir_outside。root 是状态目录；memoryDir 由 queue.mjs 拼出，不收外来写法。
//      LOG.txt、config、TREE/<size> 必须是普通文件，TREE 必须是目录（都用 lstat 判断，符号链接一律拒绝）。
//   I6 读零写：openStore、logCount、logExists、logSlice、logScan、treeCount、treeGet、storeNames 不创建、不修改、不截断任何东西；
//      日志和树都只忽略不含换行的短残尾，残尾里出现换行即报损坏。
//   I7 写必持锁：logAppend、logPrepare、treePut、treeDrop、copyStore 的第一行是 assert(lock?.held)。凭证只来自 queue.mjs 的记忆本锁，
//      由 service.mjs 在锁内传进来；锁释放后凭证的 held 变成 false。
//   I8 追加协议（日志的追加，锁内）：第一次写才建记忆目录 → 文件长度不是 LOG_REC 的整数倍时，残尾不含 \n 才截掉（崩溃残留），
//      含 \n 即 store_corrupt（异构文件）→ 对最后一条完整记录跑 decodeLog → id = 长度 / LOG_REC → 单次 write 写下整条记录 → fsync。
//      LOG.txt 另外只有两条写入路径：logPrepare 独占建出空文件（建本即占名），copyStore 在锁内、目标不存在时经暂存目录一次 rename 发布。
//   I9 树是稠密前缀缓存：建树只在该层条数恰为 lo / size 时追加一条（先截残尾）；丢弃先截最高的祖先层，
//      每层截到 floor(lo / size) 条并同步后才处理子层。TREE/ 可由 nap 重建，LOG.txt 的字节不变。
//
// 尺寸的优先级：记忆目录里的 config > 插件设置 memory.wakeLines > KNOBS 的默认值（显式传给 wake 的 wakeLines 由 service.mjs 另行盖过）。
//
// 错误契约：
//   · 一切校验先于一切改动。抛 store_corrupt、summary_corrupt、config_invalid、invalid_argument、memory_dir_outside 时，
//     磁盘上的每个字节都和调用前一样（不建目录、不截尾、不追加）。
//   · 记忆目录里的条目类型不对（该是普通文件的是符号链接、目录或别的；TREE 不是真目录；记忆目录本身不是目录）→ store_corrupt，
//     消息写明是哪个路径（相对状态目录）。
//   · 没有列在说明里的文件系统错误（EACCES、ENOSPC、EIO…）原样抛出，不吞、不改写。
//   · copyStore 先校验源（类型、config、日志与树逐条解码、都是整条记录）再复制，复制先落在目标旁的暂存目录（同一文件系统），
//     逐字节比对、再按 openStore 与 checkStore 复验暂存库且与初检一致后一次 rename 成目标；任何一步出错都删掉暂存目录，
//     目标保持不存在，源一个字节都不动。
//   · 写函数拿不到有效凭证是调用方的 bug：assert 失败抛 AssertionError，不带 code。
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { CONFIG_FILE, KNOBS, LOG_FILE, LOG_REC, TREE_DIR, TREE_REC, fail } from './definitions.mjs';
import { blockLabel, checkText, decodeLog, decodeTree, encodeLog, encodeTree, parseConfig } from './optmem.mjs';

/**
 * 一个打开的记忆目录。只由 openStore 构造，是冻结的普通对象（sizes 一并冻结）；别处不要自己拼。
 *   dir    记忆目录的绝对路径，恰为 path.join(root, rel)（不取 realpath）
 *   rel    记忆目录（相对 root，如 "memories/research"），给消息用
 *   sizes  这个目录此刻生效的尺寸
 * @typedef {{dir: string, rel: string, sizes: {wakeLines: number, entryChars: number, partChars: number, partLines: number}}} Store
 */

/**
 * @typedef {{lo: number, hi: number}} Block                     见 optmem.mjs
 * @typedef {{id: number, date: string, text: string}} LogEntry  见 optmem.mjs
 * @typedef {{readonly held: boolean}} BookLock                  锁凭证，见 queue.mjs
 */

// Store 对外保留调用方给的路径。每次访问都以打开时的真实根目录重新验证记忆目录，
// 避免在两次调用之间被改指到根目录之外的链接仍能读写。
const roots = new WeakMap();
const SCAN_RECORDS = 256;
const { O_RDONLY, O_RDWR, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = constants;

function wrongType(rel, directory) {
  return fail('store_corrupt', `${rel} 必须是${directory ? '目录' : '普通文件'}`);
}

async function memoryDirectory(root, rel) {
  const dir = join(root, rel);
  for (let probe = dir; ; probe = dirname(probe)) {
    let info;
    try {
      info = await lstat(probe);
    } catch (error) {
      if (probe !== root && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) continue;
      if (error.code === 'ELOOP') throw fail('memory_dir_outside', `${rel} 的符号链接无法解析`);
      throw error;
    }
    let real;
    try {
      real = await realpath(probe);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) {
        throw fail('memory_dir_outside', `${rel} 的符号链接没有可用的目标`);
      }
      throw error;
    }
    const fromRoot = relative(root, real);
    if (isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith(`..${sep}`)) {
      throw fail('memory_dir_outside', `记忆目录 ${rel} 指向 ${root} 之外`);
    }
    if (info.isSymbolicLink()) info = await stat(real);
    if (!info.isDirectory()) throw wrongType(relative(root, probe), true);
    return { path: join(real, relative(probe, dir)), rel };
  }
}

async function entry(parent, name, directory = false) {
  const path = join(parent.path, name), rel = join(parent.rel, name);
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { path, rel, info: null };
  }
  if (directory ? !info.isDirectory() : !info.isFile()) throw wrongType(rel, directory);
  return { path, rel, info };
}

async function logFile(store) {
  return entry(await memoryDirectory(roots.get(store), store.rel), LOG_FILE);
}

async function treeDirectory(store) {
  return entry(await memoryDirectory(roots.get(store), store.rel), TREE_DIR, true);
}

function layerFile(tree, size) {
  if (!Number.isSafeInteger(size) || size < 2 || 2 ** Math.round(Math.log2(size)) !== size) {
    throw fail('invalid_argument', '树层大小须为 2 的幂且至少为 2');
  }
  return entry(tree, String(size));
}

async function openExisting(file, flags = O_RDONLY) {
  if (!file.info) return null;
  let handle;
  try {
    handle = await open(file.path, flags | O_NOFOLLOW | O_NONBLOCK);
    if (!(await handle.stat()).isFile()) throw wrongType(file.rel, false);
    return handle;
  } catch (error) {
    await handle?.close();
    if (error.code === 'ENOENT') return null;
    if (['ELOOP', 'EMLINK', 'EISDIR', 'ENXIO'].includes(error.code)) throw wrongType(file.rel, false);
    throw error;
  }
}

async function readAt(handle, start, length) {
  const buf = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(buf, 0, length, start);
  return buf.subarray(0, bytesRead);
}

function checkTail(bytes, file, width) {
  if (bytes.includes(0x0a)) {
    throw fail(width === LOG_REC ? 'store_corrupt' : 'summary_corrupt', `${file.rel} 残尾含换行`);
  }
}

// 读写共用同一判据。未对齐时最多读一条记录的残尾，不扫描完整前缀。
async function recordLayout(file, handle, width) {
  const length = handle ? (await handle.stat()).size : 0;
  const count = Math.floor(length / width), remainder = length % width;
  if (remainder) {
    const tail = await readAt(handle, count * width, remainder);
    if (tail.length !== remainder) {
      // 无锁读树期间允许 forget 截短该层，按句柄的新长度重新判定。
      if ((await handle.stat()).size < length) return recordLayout(file, handle, width);
      throw fail('store_corrupt', `${file.rel} 末尾短读`);
    }
    checkTail(tail, file, width);
  }
  return { length, count };
}

async function fileCount(file, width) {
  const length = file.info?.size ?? 0;
  if (length % width === 0) return length / width;
  await using handle = await openExisting(file);
  return (await recordLayout(file, handle, width)).count;
}

async function openLogRange(store, lo, hi) {
  const file = await logFile(store);
  const count = await fileCount(file, LOG_REC);
  if (lo === hi) return null;
  if (hi > count) throw fail('store_corrupt', `日志读不满 #${lo} 至 #${hi - 1}`);
  return openExisting(file);
}

async function readLogs(handle, lo, hi) {
  const length = (hi - lo) * LOG_REC;
  const buf = handle && await readAt(handle, lo * LOG_REC, length);
  if (!buf || buf.length !== length) throw fail('store_corrupt', `日志读不满 #${lo} 至 #${hi - 1}`);
  const records = [];
  for (let offset = 0; offset < length; offset += LOG_REC) {
    records.push(decodeLog(buf.subarray(offset, offset + LOG_REC), lo + offset / LOG_REC));
  }
  return records;
}

// 调用方已校验记录、完整前缀与残尾。首次追加才建目录、独占建文件。
async function appendRecord(file, existing, length, offset, record, written) {
  if (!existing) await mkdir(dirname(file.path), { recursive: true });
  await using created = existing ? null : await open(file.path, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW);
  const handle = existing ?? created;
  if (length !== offset) await handle.truncate(offset);
  const { bytesWritten } = await handle.write(record, 0, record.length, offset);
  if (bytesWritten !== record.length) throw new Error(`${file.rel} 写入不完整，仅写入 ${bytesWritten} 字节`);
  try {
    await handle.sync();
  } catch (error) {
    error.written = written;
    throw error;
  }
}

/**
 * 校验路径边界（I5），读 config，算出生效的尺寸。不创建任何东西：记忆目录不存在也照常返回（之后读到的都是空）。
 * sizes = { wakeLines: config 的 WAKE_LINES ?? wakeLines, entryChars: ENTRY_CHARS ?? KNOBS.ENTRY_CHARS,
 *           partChars: PART_CHARS ?? KNOBS.PART_CHARS, partLines: PART_LINES ?? KNOBS.PART_LINES }。
 * config 按 UTF-8 读，交给 optmem.mjs 的 parseConfig，where 传 `<rel>/config`。
 * @param {string} root        根目录的绝对路径（必须存在）：插件状态目录
 * @param {string} memoryDir   root 下的记忆目录（queue.mjs 的 memoryRel 或 legacyRel 拼出的相对路径）
 * @param {{wakeLines: number}} options  wakeLines 是插件设置层的值（readSettings 已保证是 WAKE_LINES_MIN–WAKE_LINES_MAX 的整数）
 * @returns {Promise<Store>}
 * @throws memory_dir_outside  最深的已存在路径的 realpath 不在 root 内，或它是悬空的符号链接
 * @throws store_corrupt       记忆目录、LOG.txt、config、TREE 的类型不对
 * @throws config_invalid      config 不是合法 UTF-8，或 parseConfig 不接受
 */
export async function openStore(root, memoryDir, { wakeLines }) {
  const rel = memoryDir;
  const real = await realpath(root);
  const memory = await memoryDirectory(real, rel);
  await entry(memory, LOG_FILE);
  await entry(memory, TREE_DIR, true);
  const config = await entry(memory, CONFIG_FILE);
  await using handle = await openExisting(config);
  let sizes = {};
  if (handle) {
    const bytes = await handle.readFile();
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw fail('config_invalid', `${config.rel} 含有非法 UTF-8 字节`);
    }
    sizes = parseConfig(text, config.rel);
  }
  const store = Object.freeze({
    dir: join(root, rel),
    rel,
    sizes: Object.freeze({
      wakeLines: sizes.WAKE_LINES ?? wakeLines ?? KNOBS.WAKE_LINES,
      entryChars: sizes.ENTRY_CHARS ?? KNOBS.ENTRY_CHARS,
      partChars: sizes.PART_CHARS ?? KNOBS.PART_CHARS,
      partLines: sizes.PART_LINES ?? KNOBS.PART_LINES,
    }),
  });
  roots.set(store, real);
  return store;
}

/**
 * 日志里完整记录的条数。文件或目录不存在为 0；非整宽时验证残尾。
 * @param {Store} store
 * @returns {Promise<number>}
 * @throws store_corrupt  LOG.txt 不是普通文件或残尾含换行
 */
export async function logCount(store) {
  const file = await logFile(store);
  return fileCount(file, LOG_REC);
}

/**
 * 记忆 [lo, hi)，一次 seek 一次读；在 Buffer 上按 LOG_REC 切片，逐条用 decodeLog(片, lo + i) 严格解码（I1、I3）。
 * 前置条件：0 ≤ lo ≤ hi，都是整数，hi 不超过调用方手里的快照 T。lo === hi 返回 []。
 * @param {Store} store
 * @param {number} lo
 * @param {number} hi
 * @returns {Promise<LogEntry[]>}  恰好 hi - lo 条，按 id 升序
 * @throws store_corrupt  读不满 hi - lo 条完整记录（日志比快照短），或任何一条解码失败
 */
export async function logSlice(store, lo, hi) {
  await using handle = await openLogRange(store, lo, hi);
  if (lo === hi) return [];
  return await readLogs(handle, lo, hi);
}

/**
 * 记忆 [0, T)，按 id 升序流式给出。分块读（每块固定条数），同一时刻只持有一块，内存占用与日志规模无关；
 * 每条用 decodeLog 严格解码。读到第 T 条为止，之后追加的不读。块与块之间是真正的异步读，事件循环不会被一次长扫描占死。
 * @param {Store} store
 * @param {number} T  快照条数，非负整数
 * @returns {AsyncGenerator<LogEntry, void, void>}
 * @throws store_corrupt  读不满 T 条完整记录，或任何一条解码失败
 */
export async function* logScan(store, T) {
  await using handle = await openLogRange(store, 0, T);
  for (let lo = 0; lo < T; lo += SCAN_RECORDS) {
    yield* await readLogs(handle, lo, Math.min(T, lo + SCAN_RECORDS));
  }
}

/**
 * size 那一层已建的摘要条数。文件或 TREE 目录不存在为 0；非整宽时验证残尾。
 * @param {Store} store
 * @param {number} size  块大小，不小于 2 的 2 的幂
 * @returns {Promise<number>}
 * @throws store_corrupt  TREE 不是目录，或 TREE/<size> 不是普通文件
 * @throws summary_corrupt  该层的短记录含换行
 */
export async function treeCount(store, size) {
  const file = await layerFile(await treeDirectory(store), size);
  return fileCount(file, TREE_REC);
}

function decodeTreeBlock(buf, block) {
  try {
    return decodeTree(buf);
  } catch (error) {
    if (error.code !== 'summary_corrupt') throw error;
    const label = blockLabel(block);
    throw fail('summary_corrupt', `块 ${label}：${error.message}，请用 memory_engine_forget 丢弃 ${label} 后重建`);
  }
}

/**
 * 块 [lo, hi) 的摘要。文件、记录不存在或只留下不含换行的残尾时返回 null。
 * @param {Store} store
 * @param {Block} block  size 不小于 2
 * @returns {Promise<string | null>}
 * @throws summary_corrupt  记录在但空白或解码失败；消息带块的写法（如 16-31），并提示用 memory_engine_forget 丢掉它再重建
 * @throws store_corrupt    TREE 不是目录，或 TREE/<size> 不是普通文件
 */
export async function treeGet(store, block) {
  const size = block.hi - block.lo;
  const file = await layerFile(await treeDirectory(store), size);
  const index = block.lo / size;
  if (index >= await fileCount(file, TREE_REC)) return null;
  await using handle = await openExisting(file);
  if (!handle) return null;
  const buf = await readAt(handle, index * TREE_REC, TREE_REC);
  if (buf.length < TREE_REC) {
    checkTail(buf, file, TREE_REC);
    return null;
  }
  return decodeTreeBlock(buf, block);
}

/**
 * 追加一条记忆，返回它的 id。LOG.txt 唯一的写入路径，协议见 I8；第一行 assert(lock?.held)（I7）。
 * text 必须是 checkText 给出的规范形；这里经 encodeLog 再校验一次，且先于任何磁盘改动。
 * 返回时这条记录已 fsync；返回的 id 等于追加前 logCount 的值。
 * @param {Store} store
 * @param {BookLock} lock  锁凭证
 * @param {string} date     YYYY-MM-DD
 * @param {string} text     规范形的正文
 * @returns {Promise<number>}
 * @throws invalid_argument  encodeLog 不接受
 * @throws store_corrupt     残尾含 \n、最后一条完整记录解码失败，或 LOG.txt 不是普通文件；文件逐字节不变
 */
export async function logAppend(store, lock, date, text) {
  assert(lock?.held);
  checkText(text, store.sizes.entryChars);
  const file = await logFile(store);
  await using handle = await openExisting(file, O_RDWR);
  const { length, count: id } = await recordLayout(file, handle, LOG_REC);
  const record = encodeLog(id, date, text);
  if (id > 0) decodeLog(await readAt(handle, (id - 1) * LOG_REC, LOG_REC), id - 1);
  await appendRecord(file, handle, length, id * LOG_REC, record, { id });
  return id;
}

/**
 * LOG.txt 是否已存在（空文件也算）：这本记忆是否已建。只读。
 * @param {Store} store
 * @returns {Promise<boolean>}
 * @throws store_corrupt  LOG.txt 不是普通文件
 */
export async function logExists(store) {
  return !!(await logFile(store)).info;
}

/**
 * 在 LOG.txt 还不存在时独占建出一个空文件（建本即占名，必要时建出记忆目录）；已存在什么都不改。
 * 第一行 assert(lock?.held)（I7）。
 * @param {Store} store
 * @param {BookLock} lock  锁凭证
 * @returns {Promise<void>}
 * @throws store_corrupt  LOG.txt 不是普通文件
 */
export async function logPrepare(store, lock) {
  assert(lock?.held);
  const file = await logFile(store);
  if (!file.info) await appendRecord(file, null, 0, 0, Buffer.alloc(0), { prepared: true });
}

/**
 * 写下块 [lo, hi) 的摘要（I9）；第一行 assert(lock?.held)（I7）。
 * 只在这一层的条数恰为 lo / size 时追加一条（先截掉残尾，必要时建 TREE 目录）并 fsync，返回 true；
 * 条数不是 lo / size 时什么都不改，返回 false：这一块已被别人建了，或它前面的块被忘掉了。
 * text 必须是规范形；这里经 encodeTree 再校验一次，且先于任何磁盘改动。
 * @param {Store} store
 * @param {BookLock} lock  锁凭证
 * @param {Block} block     size 不小于 2
 * @param {string} text     规范形的摘要
 * @returns {Promise<boolean>}
 * @throws invalid_argument  encodeTree 不接受
 * @throws store_corrupt     TREE 不是目录，或 TREE/<size> 不是普通文件
 */
export async function treePut(store, lock, block, text) {
  assert(lock?.held);
  checkText(text, store.sizes.entryChars);
  const record = encodeTree(text);
  const size = block.hi - block.lo;
  const file = await layerFile(await treeDirectory(store), size);
  const index = block.lo / size;
  if (await fileCount(file, TREE_REC) !== index) return false;
  await using handle = await openExisting(file, O_RDWR);
  const { length, count } = await recordLayout(file, handle, TREE_REC);
  if (count !== index) return false;
  await appendRecord(file, handle, length, count * TREE_REC, record, { block: blockLabel(block) });
  return true;
}

// 逐批校验将保留的字节。文件提前结束时，只允许最后留有不含换行的崩溃残尾。
async function validateTreePrefix(handle, size, length) {
  const batch = SCAN_RECORDS * TREE_REC;
  for (let start = 0; start < length; start += batch) {
    const bytes = Math.min(batch, length - start);
    const buf = await readAt(handle, start, bytes);
    for (let offset = 0; offset < bytes; offset += TREE_REC) {
      const record = buf.subarray(offset, offset + TREE_REC);
      const position = start + offset;
      if (record.length < TREE_REC && position + record.length === length && !record.includes(0x0a)) return;
      const lo = position / TREE_REC * size;
      decodeTreeBlock(record, { lo, hi: lo + size });
    }
  }
}

/**
 * 忘掉块 [lo, hi) 的摘要和一切由它建出来的摘要（I9）；第一行 assert(lock?.held)（I7）。
 * 从 size = hi - lo 起逐层翻倍，每层保留前 floor(lo / size) 个位置。先检查所有保留区，
 * 再从最高层向下截掉越过边界的全部字节，包括损坏的记录。由 nap 用 LOG.txt 重建。
 * @param {Store} store
 * @param {BookLock} lock  锁凭证
 * @param {Block} block     size 不小于 2
 * @param {number} T        当前记忆条数（锁内取的 logCount）
 * @returns {Promise<Block[]>}  被丢弃的块：先按层从小到大，层内按 lo 升序；一条都没丢时为 []
 * @throws summary_corrupt  保留区有坏摘要，消息指出应当先丢弃的块
 * @throws store_corrupt  TREE 不是目录，或 TREE/<size> 不是普通文件
 */
export async function treeDrop(store, lock, block, T) {
  assert(lock?.held);
  const tree = await treeDirectory(store);
  const cuts = [], dropped = [];
  await using handles = new AsyncDisposableStack();
  for (let size = block.hi - block.lo; size <= T; size *= 2) {
    const file = await layerFile(tree, size);
    const keep = Math.floor(block.lo / size);
    const cutoff = keep * TREE_REC;
    if (!file.info?.size) continue;
    if (file.info.size <= cutoff) {
      await using reader = await openExisting(file);
      if (!reader) continue;
      const length = (await reader.stat()).size;
      if (length <= cutoff) {
        await validateTreePrefix(reader, size, length);
        continue;
      }
    }
    const handle = handles.use(await openExisting(file, O_RDWR));
    if (!handle) continue;
    const length = (await handle.stat()).size;
    await validateTreePrefix(handle, size, Math.min(length, cutoff));
    if (length <= cutoff) continue;
    cuts.push({ handle, cutoff });
    let count = Math.floor(length / TREE_REC);
    // 只剩半条的块也能显式丢弃。完整块之后超出日志范围的零头随截断清除，不另报块号。
    if (length % TREE_REC && (count === keep || count < Math.floor(T / size))) count++;
    for (let i = keep; i < count; i++) dropped.push({ lo: i * size, hi: (i + 1) * size });
  }
  // 先让父层的截断持久化，再动子层。中途失败时剩余层仍可按 nap 的顺序重建。
  for (const { handle, cutoff } of cuts.reverse()) {
    await handle.truncate(cutoff);
    await handle.sync();
  }
  return dropped;
}

/**
 * root 下 rel 目录里的子目录名（按字典序），给列出本机的记忆本用。rel 不存在时为 []；只读。
 * 符号链接与普通文件不算；名字是否合规由调用方判断。
 * @param {string} root  状态目录的绝对路径
 * @param {string} rel   如 "memories"
 * @returns {Promise<string[]>}
 * @throws memory_dir_outside  rel 经符号链接指到了 root 之外
 * @throws store_corrupt       rel 不是目录
 */
export async function storeNames(root, rel) {
  const parent = await memoryDirectory(await realpath(root), rel);
  try {
    return (await readdir(parent.path, { withFileTypes: true })).filter(item => item.isDirectory()).map(item => item.name).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

const isLayer = name => /^[1-9]\d*$/.test(name) && Number(name) >= 2 && 2 ** Math.round(Math.log2(Number(name))) === Number(name);

/**
 * 校验一本记忆能否原样认领：LOG.txt 必须存在、是整条记录、逐条严格解码；TREE 下只许 2 的幂的层文件，各是整条记录、逐条解码；
 * config 已由 openStore 解析。只读（I6）。
 * @param {Store} store
 * @returns {Promise<{total: number, layers: number, config: boolean}>}  记忆条数、摘要层数、有没有 config
 * @throws source_missing  没有 LOG.txt
 * @throws store_corrupt、summary_corrupt  条目类型不对、不是整条记录、摘要层超出记忆条数或解码失败
 */
export async function checkStore(store) {
  const { total, files } = await sourceFiles(store);
  return { total, layers: files.filter(file => file.layer).length, config: files.some(file => file.config) };
}

async function sourceFiles(store) {
  const from = await memoryDirectory(roots.get(store), store.rel), log = await entry(from, LOG_FILE);
  if (!log.info) throw fail('source_missing', `${store.rel} 里没有 ${LOG_FILE}`);
  if (log.info.size % LOG_REC) throw fail('store_corrupt', `${log.rel} 不是整条记录`);
  const total = log.info.size / LOG_REC, files = [log];
  for await (const _ of logScan(store, total)) { /* 逐条严格解码 */ }
  const tree = await entry(from, TREE_DIR, true);
  for (const name of tree.info ? (await readdir(tree.path)).sort() : []) {
    if (!isLayer(name)) throw fail('store_corrupt', `${join(tree.rel, name)} 不是摘要层`);
    const file = await layerFile(tree, Number(name));
    if (file.info.size % TREE_REC) throw fail('store_corrupt', `${file.rel} 不是整条记录`);
    const entries = file.info.size / TREE_REC, max = Math.floor(total / Number(name));
    if (entries > max) throw fail('store_corrupt', `${file.rel} 有 ${entries} 条摘要，${total} 条记忆至多容下 ${max} 条`);
    await using handle = await openExisting(file);
    await validateTreePrefix(handle, Number(name), file.info.size);
    files.push({ ...file, layer: true });
  }
  const config = await entry(from, CONFIG_FILE);
  if (config.info) files.push({ ...config, config: true });
  return { from, tree: !!tree.info, total, files };
}

/**
 * 把一本记忆（source，如旧版的 projects/<项目>/memory）的 LOG.txt、TREE/、config 原样复制成 target（memories/<名字>）；
 * 第一行 assert(lock?.held)（I7），锁是 target 那本的。源里别的文件（如旧版的 REPO）不复制，源一个字节都不动。
 * 先按 checkStore 校验源，再把三样复制进 target 旁的暂存目录，与源逐字节比对；发布前对暂存库重新 openStore（校验 config）
 * 与 checkStore（逐条严格解码），结果须与初检一致（初检之后源被改动——残尾、坏 config、条数变了——复制下来的就不是初检的那份），
 * 全部通过才一次 rename 成 target，返回暂存库复验的报告。
 * @param {Store} source
 * @param {Store} target
 * @param {BookLock} lock
 * @returns {Promise<{total: number, layers: number, config: boolean}>}  同 checkStore，取自暂存库
 * @throws target_exists   target 已存在（哪怕是空目录）：不覆盖
 * @throws store_corrupt   暂存库与初检不一致（源在认领期间变了）
 * @throws source_missing、store_corrupt、summary_corrupt、config_invalid  源或暂存库不合 checkStore、openStore
 */
export async function copyStore(source, target, lock) {
  assert(lock?.held);
  const { from, tree, total, files } = await sourceFiles(source);
  const layers = files.filter(file => file.layer).length, config = files.some(file => file.config);
  const to = await memoryDirectory(roots.get(target), target.rel);
  if (await lstat(to.path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) {
    throw fail('target_exists', `${target.rel} 已存在，不覆盖`);
  }
  const stage = join(dirname(to.path), `.claim-${randomBytes(4).toString('hex')}`);
  try {
    await mkdir(stage, { recursive: true });
    if (tree) await mkdir(join(stage, TREE_DIR));
    for (const file of files) {
      const copy = join(stage, relative(from.path, file.path));
      await copyFile(file.path, copy, constants.COPYFILE_EXCL);
      if (!(await readFile(copy)).equals(await readFile(file.path))) throw new Error(`${file.rel} 复制后与源不一致`);
    }
    const staged = await checkStore(await openStore(roots.get(target), join(dirname(target.rel), basename(stage)), {}));
    if (staged.total !== total || staged.layers !== layers || staged.config !== config) {
      throw fail('store_corrupt', `${source.rel} 在认领期间变了（初检 ${total} 条、${layers} 层摘要，复制下来 ${staged.total} 条、${staged.layers} 层）：没有发布，稍后重试`);
    }
    await rename(stage, to.path);
    return staged;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
