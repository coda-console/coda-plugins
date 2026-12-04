// 一个记忆目录的全部磁盘读写：路径边界、定宽 seek、追加、修尾、建树、截断，以及旧仓内记忆的一次性导入。引擎碰磁盘只经过这个文件。
//
// 记忆在插件状态目录里，按项目存放（memoryDir 是 queue.mjs 的 memoryRel(projectId)，即 projects/<项目>/memory）：
//   <stateDir>/<memoryDir>/LOG.txt       只追加、永不编辑的日志，每条 LOG_REC 字节
//   <stateDir>/<memoryDir>/TREE/<size>   块大小为 size（2、4、8…）那一层的摘要，每条 TREE_REC 字节
//   <stateDir>/<memoryDir>/config        可选，手写的尺寸覆盖；本引擎从不生成、从不改写它
//   <stateDir>/<memoryDir>/REPO          这份日志确认属于的 Git 仓库来源（摘要），首次确认时由 repoBind 写下，之后不改
// 旧版（0.2.x）把同样的三样放在研究仓检出目录的 <repoDir>/<设置里的 memoryDir>/；它们只在项目级 LOG.txt 还不存在时被读一次、
// 原样复制进项目级目录（importLegacy），之后不再碰，也从不写研究仓。
//
// 不变式（I1–I4 在 optmem.mjs）：
//   I5 路径边界：openStore 先用 settings.mjs 的 normalizeMemoryDir 校验写法（相对目录，拒绝绝对路径、..、\），
//      再从 <root>/<memoryDir> 起逐级向上找到最深的已存在路径（按 lstat 判断，悬空的符号链接也算存在），
//      它的 realpath 必须落在 realpath(root) 之内，否则 memory_dir_outside。root 是状态目录；读旧仓内记忆时是研究仓检出目录。
//      LOG.txt、config、TREE/<size> 必须是普通文件，TREE 必须是目录（都用 lstat 判断，符号链接一律拒绝）。
//   I6 读零写：openStore、logCount、logSlice、logScan、treeCount、treeGet 不创建、不修改、不截断任何东西；
//      日志和树都只忽略不含换行的短残尾，残尾里出现换行即报损坏。
//   I7 写必持锁：logAppend、treePut、treeDrop、importLegacy 的第一行是 assert(lock?.held)。凭证只来自 queue.mjs 的项目锁，由 service.mjs 在锁内传进来；
//      锁释放后凭证的 held 变成 false。
//   I8 追加协议（日志的追加，锁内）：第一次写才建记忆目录 → 文件长度不是 LOG_REC 的整数倍时，残尾不含 \n 才截掉（崩溃残留），
//      含 \n 即 store_corrupt（异构文件）→ 对最后一条完整记录跑 decodeLog → id = 长度 / LOG_REC → 单次 write 写下整条记录 → fsync。
//      LOG.txt 除此之外只有 importLegacy 一条写入路径：它在锁内、项目级 LOG.txt 不存在时整份复制，经暂存目录一次 rename 发布。
//   I9 树是稠密前缀缓存：建树只在该层条数恰为 lo / size 时追加一条（先截残尾）；丢弃先截最高的祖先层，
//      每层截到 floor(lo / size) 条并同步后才处理子层。TREE/ 可由 nap 重建，LOG.txt 的字节不变。
//
// 尺寸的优先级：记忆目录里的 config > 插件设置 memory.wakeLines > KNOBS 的默认值。
//
// 错误契约：
//   · 一切校验先于一切改动。抛 store_corrupt、summary_corrupt、config_invalid、invalid_argument、memory_dir_* 时，
//     磁盘上的每个字节都和调用前一样（不建目录、不截尾、不追加）。
//   · 记忆目录里的条目类型不对（该是普通文件的是符号链接、目录或别的；TREE 不是真目录；记忆目录本身不是目录）→ store_corrupt，
//     消息写明是哪个路径（相对仓库）。
//   · 没有列在说明里的文件系统错误（EACCES、ENOSPC、EIO…）原样抛出，不吞、不改写。
//   · importLegacy 先校验旧记忆（类型、config、日志逐条解码）再复制，复制先落在项目目录里的暂存目录（与记忆目录同一文件系统），
//     全部就绪后一次 rename 成记忆目录；任何一步出错都删掉暂存目录，记忆目录保持不存在，下一次调用从头重导。
//   · 写函数拿不到有效凭证是调用方的 bug：assert 失败抛 AssertionError，不带 code。
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir, open, readdir, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { CONFIG_FILE, KNOBS, LOG_FILE, LOG_REC, TREE_DIR, TREE_REC, fail } from './definitions.mjs';
import { blockLabel, checkText, decodeLog, decodeTree, encodeLog, encodeTree, parseConfig } from './optmem.mjs';
import { normalizeMemoryDir } from './settings.mjs';

/**
 * 一个打开的记忆目录。只由 openStore 构造，是冻结的普通对象（sizes 一并冻结）；别处不要自己拼。
 *   dir    记忆目录的绝对路径，恰为 path.join(root, rel)（不取 realpath）
 *   rel    规范化后的记忆目录（相对 root，如 "projects/research/memory"），给消息用
 *   sizes  这个目录此刻生效的尺寸
 * @typedef {{dir: string, rel: string, sizes: {wakeLines: number, entryChars: number, partChars: number, partLines: number}}} Store
 */

/**
 * @typedef {{lo: number, hi: number}} Block                     见 optmem.mjs
 * @typedef {{id: number, date: string, text: string}} LogEntry  见 optmem.mjs
 * @typedef {{readonly held: boolean}} ProjectLock               锁凭证，见 queue.mjs
 */

// Store 对外保留调用方给的路径。每次访问都以打开时的真实根目录重新验证记忆目录，
// 避免在两次调用之间被改指到根目录之外的链接仍能读写。
const repoRoots = new WeakMap();
const REPO_FILE = 'REPO', REPO_KEY = /^[0-9a-f]{32}\n$/;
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
  return entry(await memoryDirectory(repoRoots.get(store), store.rel), LOG_FILE);
}

async function treeDirectory(store) {
  return entry(await memoryDirectory(repoRoots.get(store), store.rel), TREE_DIR, true);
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
 * @param {string} root        根目录的绝对路径（必须存在）：项目记忆是插件状态目录，旧仓内记忆是研究仓检出目录
 * @param {string} memoryDir   root 下的记忆目录，原样传入
 * @param {{wakeLines: number}} options  wakeLines 是插件设置层的值（readSettings 已保证是 WAKE_LINES_MIN–WAKE_LINES_MAX 的整数）
 * @returns {Promise<Store>}
 * @throws memory_dir_invalid  normalizeMemoryDir 拒绝了目录写法
 * @throws memory_dir_outside  最深的已存在路径的 realpath 不在 root 内，或它是悬空的符号链接
 * @throws store_corrupt       记忆目录、LOG.txt、config、TREE 的类型不对
 * @throws config_invalid      config 不是合法 UTF-8，或 parseConfig 不接受
 */
export async function openStore(root, memoryDir, { wakeLines }) {
  const rel = normalizeMemoryDir(memoryDir);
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
  repoRoots.set(store, real);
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
 * @param {ProjectLock} lock  锁凭证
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
 * 项目级 LOG.txt 是否已存在（空文件也算）。只读。共享仓靠它表示「持有端已检查过旧仓内记忆」。
 * @param {Store} store
 * @returns {Promise<boolean>}
 * @throws store_corrupt  LOG.txt 不是普通文件
 */
export async function logExists(store) {
  return !!(await logFile(store)).info;
}

/**
 * 在项目级 LOG.txt 还不存在时独占建出一个空文件，表示这个项目已在持有端检查过旧仓内记忆（无旧记忆，或已导入）；
 * 已存在什么都不改。调用方须已确认没有待导入的旧记忆（legacyPending 为 false）。第一行 assert(lock?.held)（I7）。
 * @param {Store} store
 * @param {ProjectLock} lock  锁凭证
 * @returns {Promise<void>}
 * @throws store_corrupt  LOG.txt 不是普通文件
 */
export async function logPrepare(store, lock) {
  assert(lock?.held);
  const file = await logFile(store);
  if (!file.info) await appendRecord(file, null, 0, 0, Buffer.alloc(0), { prepared: true });
}

/**
 * 这份日志确认属于的仓库来源摘要（32 位小写十六进制）；还没确认过为 null。只读。
 * @param {Store} store
 * @returns {Promise<string | null>}
 * @throws store_corrupt  REPO 不是普通文件，或内容不是一行摘要
 */
export async function repoGet(store) {
  const file = await entry(await memoryDirectory(repoRoots.get(store), store.rel), REPO_FILE);
  await using handle = await openExisting(file);
  if (!handle) return null;
  const text = await handle.readFile({ encoding: 'utf8' });
  if (!REPO_KEY.test(text)) throw fail('store_corrupt', `${file.rel} 不是仓库来源的摘要`);
  return text.trim();
}

/**
 * 还没确认过归属时写下 repo：先在暂存文件里完整写入，再原子发布（store.mjs 的既有做法，同 importLegacy 与
 * 设置落盘）：中断只丢暂存，REPO 要么没有、要么整份可读，可原样重试；已有有效归属就原样返回已有的：
 * 归属一经写下不改、不可覆盖。第一行 assert(lock?.held)（I7）。调用方须已确认日志非空，记忆目录因此已存在。
 * @param {Store} store
 * @param {ProjectLock} lock  锁凭证
 * @param {string} repo       仓库来源摘要
 * @returns {Promise<string>} 生效的归属
 * @throws store_corrupt  REPO 不是普通文件或内容不是一行摘要：人工处理，不覆盖重建
 */
export async function repoBind(store, lock, repo) {
  assert(lock?.held);
  assert(REPO_KEY.test(`${repo}\n`));
  const bound = await repoGet(store);
  if (bound !== null) return bound;
  const file = await entry(await memoryDirectory(repoRoots.get(store), store.rel), REPO_FILE);
  if (!file.info) await mkdir(dirname(file.path), { recursive: true }); // 首条之前归属先落：目录随归属建出，条目随后就到
  const temp = join(dirname(file.path), `.${REPO_FILE}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    await using handle = await open(temp, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW);
    await handle.writeFile(`${repo}\n`);
    await handle.sync();
    await rename(temp, file.path);
  } finally {
    await rm(temp, { force: true });
  }
  return repo;
}

/**
 * 写下块 [lo, hi) 的摘要（I9）；第一行 assert(lock?.held)（I7）。
 * 只在这一层的条数恰为 lo / size 时追加一条（先截掉残尾，必要时建 TREE 目录）并 fsync，返回 true；
 * 条数不是 lo / size 时什么都不改，返回 false：这一块已被别人建了，或它前面的块被忘掉了。
 * text 必须是规范形；这里经 encodeTree 再校验一次，且先于任何磁盘改动。
 * @param {Store} store
 * @param {ProjectLock} lock  锁凭证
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
 * @param {ProjectLock} lock  锁凭证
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
 * 旧仓内记忆（<repoDir>/<memoryDir>/）是否有待导入：项目级 LOG.txt 还不存在、而旧目录里有 LOG.txt。只读，不创建任何东西。
 * @param {Store} store        项目级记忆目录
 * @param {string} repoDir     研究仓检出目录的绝对路径（必须存在）
 * @param {string} memoryDir   设置里的旧仓内记忆目录
 * @returns {Promise<boolean>}
 * @throws memory_dir_invalid  normalizeMemoryDir 拒绝了目录写法
 * @throws memory_dir_outside  旧记忆目录经符号链接指到了仓库之外
 * @throws store_corrupt       两边的 LOG.txt 不是普通文件
 */
export async function legacyPending(store, repoDir, memoryDir) {
  if ((await logFile(store)).info) return false;
  const legacy = await memoryDirectory(await realpath(repoDir), normalizeMemoryDir(memoryDir));
  return !!(await entry(legacy, LOG_FILE)).info;
}

/**
 * 把旧仓内记忆的 LOG.txt、TREE/、config 原样复制进项目级记忆目录；第一行 assert(lock?.held)（I7）。
 * 没有待导入的（项目级 LOG.txt 已在，或旧目录没有 LOG.txt）返回 false，什么都不改；导入了返回 true。
 * 给了 repo（调用方本次已确认的仓库来源摘要）时，把它作为 REPO 一并写进暂存目录，随整份记忆原子发布：
 * 首条日志可见时其已知来源同时可见，发布中断两样都没有、可原样重试（0.4 旧库不带 REPO，不会冲突）。
 * 不写、不删研究仓里的任何东西。
 * @param {Store} store
 * @param {ProjectLock} lock
 * @param {string} repoDir
 * @param {string} memoryDir
 * @param {string | null} [repo]  随导入发布的仓库来源摘要；null 只导日志不写归属
 * @returns {Promise<boolean>}
 * @throws store_corrupt   旧记忆里的条目类型不对，或日志不是本引擎写出的形状
 * @throws config_invalid  旧记忆的 config 写错了
 * @throws memory_dir_not_empty  项目级记忆目录里已有文件（但没有 LOG.txt）：不动它，也不导入
 * @throws memory_dir_*    同 legacyPending
 */
export async function importLegacy(store, lock, repoDir, memoryDir, repo = null) {
  assert(lock?.held);
  if (!await legacyPending(store, repoDir, memoryDir)) return false;
  const old = await openStore(repoDir, memoryDir, { wakeLines: KNOBS.WAKE_LINES });
  const total = await logCount(old);
  for await (const _ of logScan(old, total)) { /* 逐条解码：损坏的日志不带进项目级目录 */ }
  const source = await memoryDirectory(repoRoots.get(old), old.rel), tree = await entry(source, TREE_DIR, true);
  const target = await memoryDirectory(repoRoots.get(store), store.rel), stage = `${target.path}.import-${randomBytes(4).toString('hex')}`;
  try {
    await mkdir(stage, { recursive: true });
    if (tree.info) {
      await mkdir(join(stage, TREE_DIR));
      for (const name of await readdir(tree.path)) await copyFile((await entry(tree, name)).path, join(stage, TREE_DIR, name));
    }
    for (const name of [CONFIG_FILE, LOG_FILE]) {
      if ((await entry(source, name)).info) await copyFile(join(source.path, name), join(stage, name));
    }
    // 有效但零条的旧 LOG（如 0.4 开放时建的空标记）不锁来源：目录换 origin 后新仓可正常首写。
    if (repo !== null && total > 0) await writeFile(join(stage, REPO_FILE), `${repo}\n`);
    // 记忆目录不存在或是空目录才发布；里面已有任何东西（如手写的 config）就不动它，也不导入。
    await rmdir(target.path).catch(error => {
      if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') throw fail('memory_dir_not_empty', `${store.rel} 里已有文件但没有 LOG.txt，无法导入旧记忆；请手工处理（移走或删掉这些文件）后再调用`);
      if (error.code !== 'ENOENT') throw error;
    });
    await rename(stage, target.path);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return true;
}
