// 记忆工具的业务编排：list、create、wake、note、nap、recall、zoom、forget，外加认领旧库（claim）与发现用的 count、books。
// 这个文件不碰文件系统：磁盘读写只经 store.mjs，算法只用 optmem.mjs，记忆本锁只用 queue.mjs。
// 它只管本机持有的记忆本：哪台持有、要不要转发、本机能不能新建，都由 main.mjs 判定后再调这里。
//
// 读写纪律
//   · wake、recall、zoom、nap（不带参数）、count、books 是只读操作，不拿锁，前后记忆目录逐字节不变（I6），记忆本不存在时也不创建任何东西。
//   · create、note、nap（带参数）、forget、claim 是写操作：从打开记忆目录、取条数、算下一个待压缩块、比对，到调用 store.mjs 的写函数，
//     整体在同一把记忆本锁里，凭证原样传给写函数（I7）。
//   · 记忆本以 LOG.txt 存在为准：不存在时各操作报 book_not_found，只有 create 与带 ctx.create 的 note 会建出它。
//   · 远程调用（ctx.remote，别台经私有流转来）的 recall 在 vm 里分批匹配，累计匹配时间受 regexMs（单调时钟）限制、每批之间看 signal：
//     灾难性回溯的正则会被中止，不拖住持有端。
//   · 插件自己从不调用模型，也没有后台任务：摘要由宿主会话里的 Agent 写，这里只把要压缩的原文或两半摘要交出去（NapPrompt）。
//   · 写操作在磁盘改动已经生效之后才发现的问题（组装下一条压缩提示时读到坏的摘要或坏的日志记录）照常抛出，
//     但消息必须先说清已经生效的部分（note 以「已记为 #<id>，不要重记」开头），免得调用方把同一件事再做一遍。
//
// 参数
//   · 每个操作自己校验全部参数，不依赖宿主按清单 schema 做过的校验；不合法一律 invalid_argument，且发生在任何磁盘改动之前。
//   · 文案一律中文。结果都带 name；结果里的 text 是按 \n 连接的多行串，行的格式与上游一致：
//     一条记忆是 `#12 2026-11-29 正文`，一个块的摘要是 `#16-31 摘要`（块的两端都含）。每行以 # 开头，行首行尾没有多余的空白，
//     末尾没有多余的换行；wake、zoom、recall 与压缩提示里的同一条记忆，写出来逐字相同。
//
// 每个操作都可能抛：memory_dir_outside、config_invalid、store_corrupt（见 store.mjs 的 openStore）；
// 写操作另可能抛 lock_timeout。各操作自己的错误码写在各自的说明里。错误都是 definitions.mjs 的 fail(code, message)。
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { PATTERN_MAX, RAW_MAX, RECALL_LIMIT_MAX, RESULT_BYTES_MAX, WAKE_LINES_MAX, WAKE_LINES_MIN, fail, isName } from './definitions.mjs';
import { blockLabel, checkText, cover, paginate, parseBlock, pendingBlocks, pendingCount } from './optmem.mjs';
import { legacyRel, memoryRel, withBookLock } from './queue.mjs';
import { checkStore, copyStore, logAppend, logCount, logExists, logPrepare, logScan, logSlice, openStore, storeNames, treeCount, treeDrop, treeGet, treePut } from './store.mjs';

/**
 * 一次调用的上下文，由 main.mjs 拼出。
 *   name      记忆本的规范名，锁与目录都按它分
 *   stateDir  插件状态目录，记忆（memories/<名字>/）与锁（locks/<名字>/）都在它下面
 *   settings  settings.mjs 的 readSettings 的结果；这里用 wakeLines
 *   holder    持有机（本机）的机器 ID：wake 的分页 digest 绑定它，换了持有机的续页会被拒绝
 *   create    note 专用：记忆本还没有时允许就地建出（main.mjs 已确认名字在工作区声明过、空间里没有别的持有机）
 *   remote    远程调用（别台经私有流转来）：recall 的匹配受 regexMs（毫秒，累计）与 signal 约束，clock（缺省 performance.now）测这段时间
 *   now       取日期用的时刻，缺省为调用时的 new Date()；测试用它固定日期
 * @typedef {{name: string, stateDir: string, settings: {wakeLines: number}, holder?: string, create?: boolean, now?: Date, remote?: boolean, regexMs?: number, clock?: () => number, signal?: AbortSignal}} Context
 */

/**
 * 一条压缩提示：请宿主 Agent 把一个块压成一行摘要，再调 memory_engine_nap 交回来。
 *   name         记忆本的名字；交回时原样填进 nap 的 name
 *   block        要压缩的块，如 "0-1"、"16-31"；交回时原样填进 nap 的 block
 *   limit        摘要的 UTF-8 字节数上限（这个记忆目录的 entryChars）
 *   source       'raw'：块不超过 RAW_MAX 条，text 是原始记忆，每条一行；'summaries'：text 是左右两半的摘要，共两行
 *   text         要压缩的内容，行的格式同上
 *   remaining    压完这一块之后还剩几块待压缩（不含这一块）
 *   instruction  给 Agent 的中文指示：压成一行、不超过 limit 字节、只留有长期价值的、不要编造，然后调 memory_engine_nap
 * @typedef {{name: string, block: string, limit: number, source: 'raw' | 'summaries', text: string, remaining: number, instruction: string}} NapPrompt
 */

function checkFields(input = {}, ...allowed) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw fail('invalid_argument', '参数必须是对象');
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw fail('invalid_argument', `无法识别参数 ${key}`);
  }
}

const open = ({ stateDir, name, settings }) => openStore(stateDir, memoryRel(name), settings);
const missing = name => fail('book_not_found', `没有名为 ${name} 的记忆本：先用 memory_engine_list 查已有的名字，或用 memory_engine_create 新建`);

// 打开这本记忆；还没建（没有 LOG.txt）就报 book_not_found，除非 allow（note 带 ctx.create 时）。
async function storeOf(ctx, allow = false) {
  const store = await open(ctx);
  if (!allow && !await logExists(store)) throw missing(ctx.name);
  return store;
}

/**
 * 这本记忆此刻的条数；还没建（没有 LOG.txt）为 null。只读，供 main.mjs 发现持有机。
 * @param {Context} ctx
 * @returns {Promise<number | null>}
 */
export async function count(ctx) {
  const store = await open(ctx);
  return await logExists(store) ? logCount(store) : null;
}

/**
 * 本机已建的记忆本，按名字排序：[{ name, total }]。名字不合规的目录（如认领时的暂存目录）与 skip 里的名字（停用的）不列。只读。
 * @param {{stateDir: string, settings: {wakeLines: number}}} ctx
 * @param {string[]} [skip]
 * @returns {Promise<{name: string, total: number}[]>}
 */
export async function books(ctx, skip = []) {
  const found = [];
  for (const name of await storeNames(ctx.stateDir, 'memories')) {
    if (!isName(name) || skip.includes(name)) continue;
    const total = await count({ ...ctx, name });
    if (total !== null) found.push({ name, total });
  }
  return found;
}

/**
 * 在本机建一本空记忆：锁内 LOG.txt 不存在就独占建出空文件（建本即占名），已存在什么都不改。写操作。
 * @param {Context} ctx
 * @returns {Promise<{name: string, created: boolean, total: number}>}
 */
export async function create(ctx) {
  return withBookLock(ctx.stateDir, ctx.name, async lock => {
    const store = await open(ctx);
    if (await logExists(store)) return { name: ctx.name, created: false, total: await logCount(store) };
    await logPrepare(store, lock);
    return { name: ctx.name, created: true, total: 0 };
  });
}

/**
 * 把旧版（0.5 及更早）按项目存放的记忆（<stateDir>/projects/<编码后的项目 ID>/memory/）无损认领成具名记忆本 memories/<name>/。
 * apply 为 false（默认）只校验源与目标、报告会复制什么，不写任何东西；为 true 时持 name 的锁复制、逐字节复验、原子发布。
 * 源目录（连同旧版的 REPO）原样保留，供追溯。
 * @param {{stateDir: string, project: string, name: string, apply?: boolean}} input
 * @returns {Promise<{name: string, project: string, source: string, target: string, total: number, layers: number, config: boolean, applied: boolean}>}
 * @throws invalid_argument  名字不合规，或 project 不是非空字符串
 * @throws source_missing    源没有 LOG.txt
 * @throws target_exists     目标已存在：不覆盖
 * @throws store_corrupt、summary_corrupt、config_invalid  源不是本引擎写出的形状
 */
export async function claim({ stateDir, project, name, apply = false }) {
  if (!isName(name)) throw fail('invalid_argument', `名字须为 1–64 字节的小写 slug（如 company-knowledge），不是 ${JSON.stringify(name)}`);
  if (typeof project !== 'string' || !project) throw fail('invalid_argument', 'project 须为非空的项目 ID');
  const settings = { wakeLines: undefined }, source = await openStore(stateDir, legacyRel(project), settings);
  const target = await openStore(stateDir, memoryRel(name), settings);
  const report = { name, project, source: source.rel, target: target.rel };
  if (!apply) {
    const checked = await checkStore(source);
    if ((await storeNames(stateDir, 'memories')).includes(name)) throw fail('target_exists', `${target.rel} 已存在，不覆盖`);
    return { ...report, ...checked, applied: false };
  }
  return withBookLock(stateDir, name, async lock => ({ ...report, ...await copyStore(source, target, lock), applied: true }));
}

const RECALL_REGEX_MS = 2000;
const logLine = ({ id, date, text }) => `#${id} ${date} ${text}`;
const rawLines = async (store, lo, hi) => (await logSlice(store, lo, hi)).map(logLine);

function halves({ lo, hi }) {
  const mid = lo + (hi - lo) / 2;
  return [{ lo, hi: mid }, { lo: mid, hi }];
}

async function summaryLine(store, block) {
  const summary = await treeGet(store, block);
  return summary === null ? null : `#${blockLabel(block)} ${summary}`;
}

// 用同一组层长求下一块和剩余数，即使积欠很多也只列出一个块。
async function compressionPlan(store, total) {
  const counts = new Map();
  for (let size = 2; size <= total; size *= 2) counts.set(size, await treeCount(store, size));
  const countAt = size => counts.get(size);
  const [next] = pendingBlocks(total, countAt, 1);
  return { next, pending: pendingCount(total, countAt) };
}

async function nextNap(store, total, name) {
  const { next, pending } = await compressionPlan(store, total);
  if (!next) return {};
  const raw = next.hi - next.lo <= RAW_MAX;
  let lines;
  if (raw) {
    lines = await rawLines(store, next.lo, next.hi);
  } else {
    lines = [];
    for (const half of halves(next)) {
      const line = await summaryLine(store, half);
      if (line === null) throw fail('summary_corrupt', `缺少块 ${blockLabel(half)} 的摘要，请用 memory_engine_forget 丢弃受影响的摘要，再按 nap 提示重建`);
      lines.push(line);
    }
  }
  const limit = store.sizes.entryChars;
  return { nap: {
    name, block: blockLabel(next), limit, source: raw ? 'raw' : 'summaries', text: lines.join('\n'), remaining: pending - 1,
    instruction: `只保留有长期价值的内容，压成一行，最多 ${limit} 个 UTF-8 字节。不要编造，用 memory_engine_nap 提交 name=${name}、这个 block 和摘要 summary。`,
  } };
}

function describeWrite({ id, block, from, forgotten }) {
  if (id !== undefined) return `已记为 #${id}，不要重记`;
  if (block !== undefined) return `摘要 ${block} 已写入，不要重提`;
  return `已从 ${from} 丢弃 ${forgotten} 条摘要`;
}

// 在释放记忆本锁前保留已写入的标识，包括整条写完但同步失败的情形。
async function lockedWrite(ctx, write) {
  let committed;
  const markCommitted = receipt => { committed = receipt; };
  try {
    return await withBookLock(ctx.stateDir, ctx.name, lock => write(lock, markCommitted).catch(error => {
      committed ??= error.written;
      throw error;
    }));
  } catch (error) {
    if (committed) {
      error.written = committed;
      error.message = `${describeWrite(committed)}。${error.message}`;
    }
    throw error;
  }
}

function localDate(now = new Date()) {
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}-${String(now.getDate()).padStart(2, '0')}`;
}

// 续页的校验值：名字、持有机、渲染的条数、预算、分页参数与全部渲染行。换了持有机或预算的续页被拒绝。
function wakeDigest({ name, holder = null }, total, { partChars, partLines }, wakeLines, lines) {
  const view = JSON.stringify([name, holder, total, partChars, partLines, wakeLines, lines.join('\n')]);
  return createHash('sha256').update(view).digest('hex').slice(0, 16);
}

/**
 * 读出近清远粗的全景记忆。只读。
 *
 * 取 T = snapshot ?? 当前条数，按 cover(T, B) 渲染（B 是 input.wakeLines，没给就是 sizes.wakeLines）：size 为 1 的块给原文，更大的块给摘要；
 * 全部行按 paginate 分片，返回第 part 片。续页校验名字、持有机、T、预算和全部渲染行的 digest。显式给的 wakeLines 盖过
 * 记忆目录里的 config，多本唤醒时各本按分到的预算渲染。
 *
 * 三种结果：
 *   空库（T 为 0）  { awake: true, name, total: 0, text }
 *                   text 是初始提示，提示用 memory_engine_note 记第一条。不建目录；此时不检查 part 的范围。
 *                   只在没给 snapshot 且日志为空时出现（给了 snapshot 时它不小于 1，大于当前条数即报错）。
 *   被阻塞          { awake: false, name, blocked: { name, block, pending }, nap }
 *                   覆盖里有块还没有摘要。blocked.block 是其中最靠前（最旧）的那一块，blocked.pending 是按当前条数算的待压缩总块数，
 *                   nap 是下一个该压的块（最小的优先，不一定就是 blocked.block）。压完再 wake。
 *   正常            { awake, name, part, parts, snapshot, total, wakeLines, text, next?, nap? }
 *                   awake 当且仅当这是最后一片；part、parts 是第几片、共几片；snapshot 是渲染用的 T；total 是此刻日志的条数（不小于 snapshot）；
 *                   wakeLines 是生效的预算；text 是这一片的行。不是最后一片时带 next: { name, part: part + 1, snapshot, digest, wakeLines }，照着再调一次。
 *                   最后一片按当前条数返回 nap。
 * awake: true 只出现在最后一片（或空库）；nap 只随最后一片或被阻塞的结果出现。
 *
 * @param {Context} ctx
 * @param {{part?: number, snapshot?: number, digest?: string, wakeLines?: number}} input  part 从 1 起，缺省 1；续页照抄 next
 * @returns {Promise<object>}
 * @throws invalid_argument  part 不是正整数或超过片数；snapshot 不是正整数或大于当前条数；wakeLines 不在 8–1000
 * @throws book_not_found    没有这本记忆
 * @throws summary_corrupt   覆盖里某一块的摘要坏了
 */
export async function wake(ctx, { part = 1, snapshot } = {}) {
  const input = arguments[1];
  checkFields(input, 'part', 'snapshot', 'digest', 'wakeLines');
  const digest = input?.digest, wakeLines = input?.wakeLines;
  if (!Number.isSafeInteger(part) || part < 1) throw fail('invalid_argument', 'part 必须是正整数');
  if (snapshot !== undefined && (!Number.isSafeInteger(snapshot) || snapshot < 1)) throw fail('invalid_argument', 'snapshot 必须是正整数');
  if (digest !== undefined && (typeof digest !== 'string' || !/^[0-9a-f]{16}$/.test(digest))) {
    throw fail('invalid_argument', 'digest 必须是 16 位小写十六进制字符串');
  }
  if (wakeLines !== undefined && (!Number.isSafeInteger(wakeLines) || wakeLines < WAKE_LINES_MIN || wakeLines > WAKE_LINES_MAX)) {
    throw fail('invalid_argument', `wakeLines 必须是 ${WAKE_LINES_MIN} 至 ${WAKE_LINES_MAX} 的整数`);
  }
  const { name } = ctx, store = await storeOf(ctx);
  const total = await logCount(store), budget = wakeLines ?? store.sizes.wakeLines;
  const T = snapshot ?? total;
  if (T > total) throw fail('invalid_argument', `snapshot 超过当前记忆条数 ${total}`);
  if (T === 0) return { awake: true, name, total, text: `记忆本 ${name} 还没有记忆。用 memory_engine_note 记下第一条有长期价值的发现。` };
  if (part > 1 && (snapshot === undefined || digest === undefined)) {
    throw fail('invalid_argument', '续页须带回 next 中的 snapshot 和 digest，请从第 1 页重新 wake');
  }

  const summaries = [];
  let firstRaw = T;
  for (const block of cover(T, budget)) {
    // 覆盖按块大小递减，末尾连续的原文可以一次读完。
    if (block.hi - block.lo === 1) { firstRaw = block.lo; break; }
    let line = await summaryLine(store, block);
    while (line === null) {
      const { nap } = await nextNap(store, total, name);
      if (nap) return { awake: false, name, blocked: { name, block: blockLabel(block), pending: nap.remaining + 1 }, nap };
      // 无锁读取期间最后一块刚被补齐，直接重读这一行。
      line = await summaryLine(store, block);
    }
    summaries.push(line);
  }
  const lines = summaries.concat(await rawLines(store, firstRaw, T));
  const pages = paginate(lines, store.sizes);
  const currentDigest = pages.length > 1 || digest !== undefined ? wakeDigest(ctx, T, store.sizes, budget, lines) : undefined;
  if (digest !== undefined && digest !== currentDigest) {
    throw fail('invalid_argument', '记忆在翻页期间变了，请不带 part/snapshot 从第 1 页重新 wake');
  }
  if (part > pages.length) throw fail('invalid_argument', `part 超过总片数 ${pages.length}`);
  const awake = part === pages.length;
  return {
    awake, name, part, parts: pages.length, snapshot: T, total, wakeLines: budget, text: pages[part - 1].join('\n'),
    ...(awake ? await nextNap(store, total, name) : { next: { name, part: part + 1, snapshot: T, digest: currentDigest, wakeLines: budget } }),
  };
}

/**
 * 追加一条记忆。写操作，整体在记忆本锁内。
 * 文本先过 checkText(text, sizes.entryChars)；日期取 ctx.now 的本机日期（YYYY-MM-DD，本机时区）。
 * 记忆本还没建时报 book_not_found，ctx.create 为 true 时就地建出（第一条记忆顺带建出记忆目录）。
 * 结果 { name, id, date, total, nap? }：id 是这条记忆的编号，total = id + 1，nap 是按 T = id + 1 算的下一个待压缩块（没有就不带）。
 * 同一本记忆的并发调用拿到的 id 恰为连续整数，不重复、不跳号。
 * @param {Context} ctx
 * @param {{text: string}} input
 * @returns {Promise<{id: number, date: string, total: number, nap?: NapPrompt}>}
 * @throws invalid_argument  文本为空、多行、含控制字符、有孤立代理项、超过 entryChars 字节
 * @throws book_not_found    没有这本记忆，且没有 ctx.create
 * @throws summary_corrupt   组装压缩提示时发现缺了半边摘要；这时记忆已经写下，消息以「已记为 #<id>，不要重记」开头
 */
export async function note(ctx, { text } = {}) {
  checkFields(arguments[1], 'text');
  return lockedWrite(ctx, async (lock, markCommitted) => {
    const store = await storeOf(ctx, ctx.create);
    const entry = checkText(text, store.sizes.entryChars);
    const date = localDate(ctx.now);
    const id = await logAppend(store, lock, date, entry);
    markCommitted({ id });
    const total = id + 1;
    return { name: ctx.name, id, date, total, ...await nextNap(store, total, ctx.name) };
  });
}

/**
 * 查询或完成压缩。block 与 summary 必须同给或同缺。
 *
 * 不带参数（只读，不拿锁）：{ name, done, nap? }。done 为 true 表示没有待压缩的块；否则 nap 是下一个。
 *
 * 带参数（写操作，「取 T → 算下一个待压缩块 → 比对 → 写摘要」整体在记忆本锁内）：{ name, status, block, done, nap? }
 *   status 'saved'            block 正是下一个待压缩的块，摘要已写下
 *          'already_settled'  block 不是下一个，但它的摘要已经建成（别的会话先做了），什么都没改
 *          'raced'            block 是下一个，但写的时候这一层的条数已经变了（store.mjs 的写函数返回 false），什么都没改
 *   block 原样回显；done、nap 是这次调用之后的状态，含义同上。
 * 校验顺序：先 parseBlock(block)，再比对，比对通过才 checkText(summary, sizes.entryChars)。
 * 压缩提示的正文：size ≤ RAW_MAX 取原始日志，更大的取左右两半的摘要。
 *
 * @param {Context} ctx
 * @param {{block?: string, summary?: string}} input
 * @returns {Promise<{name: string, done: boolean, nap?: NapPrompt, status?: 'saved' | 'already_settled' | 'raced', block?: string}>}
 * @throws invalid_argument  只给了 block 或只给了 summary；block 不是合法的块；summary 不合 checkText
 * @throws wrong_block       block 不是下一个待压缩的块，也还没建成；消息指出正确的块（没有待压缩的块时照实说）
 * @throws summary_corrupt   组装提示时发现缺了半边摘要；消息提示用 memory_engine_forget 丢掉坏的那一块
 */
export async function nap(ctx, { block, summary } = {}) {
  checkFields(arguments[1], 'block', 'summary');
  if ((block === undefined) !== (summary === undefined)) throw fail('invalid_argument', 'block 与 summary 须同时给出');
  if (block === undefined) {
    const store = await storeOf(ctx);
    const prompt = await nextNap(store, await logCount(store), ctx.name);
    return { name: ctx.name, done: !prompt.nap, ...prompt };
  }
  return lockedWrite(ctx, async (lock, markCommitted) => {
    const target = parseBlock(block);
    const store = await storeOf(ctx);
    const total = await logCount(store);
    const { next } = await compressionPlan(store, total);
    let status;
    if (next && target.lo === next.lo && target.hi === next.hi) {
      const entry = checkText(summary, store.sizes.entryChars);
      status = await treePut(store, lock, target, entry) ? 'saved' : 'raced';
      if (status === 'saved') markCommitted({ block: blockLabel(target) });
    } else if (await treeGet(store, target) !== null) {
      status = 'already_settled';
    } else {
      throw fail('wrong_block', next ? `下一块应为 ${blockLabel(next)}` : '当前没有待压缩的块');
    }
    const prompt = await nextNap(store, total, ctx.name);
    return { name: ctx.name, status, block, done: !prompt.nap, ...prompt };
  });
}

// 命中正则的行，旧到新。本机调用逐行直接匹配；远程调用把行分批交给 vm 匹配：一批超出总预算（ctx.regexMs）就被中止，
// 批与批之间看 ctx.signal，取消或超时都以 recall_cancelled、recall_too_costly 结束，持有端的事件循环和后续调用不受影响。
async function* matchingLines(ctx, regex, entries) {
  if (!ctx.remote) {
    for await (const entry of entries) if (regex.test(logLine(entry))) yield logLine(entry);
    return;
  }
  const sandbox = vm.createContext({ regex, batch: [], hits: [] }), script = new vm.Script('hits = batch.filter(line => regex.test(line))');
  const clock = ctx.clock ?? (() => performance.now());
  let left = ctx.regexMs ?? RECALL_REGEX_MS; // 累计的匹配时间（单调时钟），读日志的时间不算；用完就停，后面的批不再给时间
  const tooCostly = () => fail('recall_too_costly', '这条正则在预算内没有匹配完，已中止：请收窄或简化正则再查');
  const run = async batch => {
    if (ctx.signal?.aborted) throw fail('recall_cancelled', '调用已取消，检索中止');
    if (left <= 0) throw tooCostly();
    sandbox.batch = batch;
    const started = clock();
    try { script.runInContext(sandbox, { timeout: Math.ceil(left) }); } catch (error) {
      if (error?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
      throw tooCostly();
    }
    left -= clock() - started;
    if (left < 0) throw tooCostly(); // 最后一批也算：超出预算的结果不交出去
    return sandbox.hits;
  };
  let batch = [];
  for await (const entry of entries) {
    batch.push(logLine(entry));
    if (batch.length === 256) { yield* await run(batch); batch = []; }
  }
  if (batch.length) yield* await run(batch);
}

/**
 * 用正则搜索全部记忆。只读。
 * new RegExp(pattern, 'iu') 对整行 `#id date text` 匹配；一趟流式扫描（T 取调用时的条数），只留最新的若干条：
 * 同时满足不超过 limit 条、不超过 sizes.partLines 行、总字节数（每行加 1 个换行）不超过 sizes.partChars；按旧到新输出。
 * 结果 { name, matches, shown, truncated, text }：matches 是命中的总条数，shown 是给出的条数，truncated = shown < matches；
 * 没有命中时 text 为空串。
 * @param {Context} ctx
 * @param {{pattern: string, limit?: number}} input  limit 缺省 RECALL_LIMIT_MAX
 * @returns {Promise<{name: string, matches: number, shown: number, truncated: boolean, text: string}>}
 * @throws invalid_argument  pattern 不是非空字符串、超过 PATTERN_MAX 个字符（按 Unicode 码点计，与清单的 maxLength 同口径）、
 *                           不是合法的正则；limit 不是 1 … RECALL_LIMIT_MAX 的整数
 * @throws book_not_found    没有这本记忆
 * @throws recall_too_costly  远程调用的正则累计匹配时间用完
 * @throws recall_cancelled   远程调用被取消
 */
export async function recall(ctx, { pattern, limit } = {}) {
  checkFields(arguments[1], 'pattern', 'limit');
  if (typeof pattern !== 'string' || !pattern || pattern.length > 2 * PATTERN_MAX || [...pattern].length > PATTERN_MAX) {
    throw fail('invalid_argument', `pattern 必须是 1 至 ${PATTERN_MAX} 个字符的正则表达式`);
  }
  if (limit === undefined) limit = RECALL_LIMIT_MAX;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > RECALL_LIMIT_MAX) {
    throw fail('invalid_argument', `limit 必须是 1 至 ${RECALL_LIMIT_MAX} 的整数`);
  }
  let regex;
  try { regex = new RegExp(pattern, 'iu'); } catch { throw fail('invalid_argument', '正则表达式的语法无效'); }
  const store = await storeOf(ctx);
  const maxLines = Math.min(limit, store.sizes.partLines);
  const lines = [];
  let matches = 0, bytes = 0;
  // logScan 在每个读块之间让出事件循环。这里只保留能放进一片的最新后缀。
  for await (const line of matchingLines(ctx, regex, logScan(store, await logCount(store)))) {
    matches++;
    lines.push(line);
    bytes += Buffer.byteLength(line) + 1;
    while (lines.length > maxLines || bytes > store.sizes.partChars) {
      bytes -= Buffer.byteLength(lines.shift()) + 1;
    }
  }
  return { name: ctx.name, matches, shown: lines.length, truncated: lines.length < matches, text: lines.join('\n') };
}

/**
 * 把一个块展开成左右两半，供逐层下钻。只读。
 * 两半各按 wake 的样子渲染成一行：size 为 1 的半边给原文；更大的半边给摘要，还没压缩的写「#a-b 尚未压缩」；
 * 整个落在现有记忆之后的半边（lo ≥ T）跳过。结果 { name, block, text }，text 是一行或两行。
 * block 原样回显，只有前导零使整个结果超限时才改为规范块号。
 * @param {Context} ctx
 * @param {{block: string}} input
 * @returns {Promise<{name: string, block: string, text: string}>}
 * @throws invalid_argument  block 不是合法的块
 * @throws book_not_found    没有这本记忆
 * @throws out_of_range      块的 lo ≥ 当前条数
 * @throws summary_corrupt   某半边的摘要坏了
 */
export async function zoom(ctx, { block } = {}) {
  checkFields(arguments[1], 'block');
  const target = parseBlock(block);
  const store = await storeOf(ctx);
  const total = await logCount(store);
  if (target.lo >= total) throw fail('out_of_range', `块 ${block} 超出当前记忆范围（共 ${total} 条）`);
  const lines = [];
  if (target.hi - target.lo === 2) {
    lines.push(...await rawLines(store, target.lo, Math.min(target.hi, total)));
  } else {
    for (const half of halves(target)) {
      if (half.lo < total) lines.push(await summaryLine(store, half) ?? `#${blockLabel(half)} 尚未压缩`);
    }
  }
  const text = lines.join('\n');
  // 合法块号只含 ASCII 数字和连字符，可精确计入字节数，无须再复制一份可能很长的前导零。
  const bytes = block.length + Buffer.byteLength(JSON.stringify({ name: ctx.name, block: '', text }));
  return { name: ctx.name, block: bytes < RESULT_BYTES_MAX ? block : blockLabel(target), text };
}

/**
 * 丢掉一个块的摘要以及一切由它建出来的上层摘要，之后由 nap 重建。写操作，整体在记忆本锁内。不碰 LOG.txt。
 * 结果 { name, forgotten, from, nap? }：forgotten 是丢掉的摘要条数，from 是其中最小、最靠前的那一块（丢弃结果的第一项），
 * nap 是丢完之后的下一个待压缩块。
 * @param {Context} ctx
 * @param {{block: string}} input
 * @returns {Promise<{name: string, forgotten: number, from: string, nap?: NapPrompt}>}
 * @throws invalid_argument  block 不是合法的块
 * @throws book_not_found    没有这本记忆
 * @throws not_found         那里没有摘要（一条都没丢）
 */
export async function forget(ctx, { block } = {}) {
  checkFields(arguments[1], 'block');
  return lockedWrite(ctx, async (lock, markCommitted) => {
    const target = parseBlock(block);
    const store = await storeOf(ctx);
    const total = await logCount(store);
    const dropped = await treeDrop(store, lock, target, total);
    if (!dropped.length) throw fail('not_found', `块 ${block} 没有可丢弃的摘要`);
    const from = blockLabel(dropped[0]);
    markCommitted({ from, forgotten: dropped.length });
    return { name: ctx.name, forgotten: dropped.length, from, ...await nextNap(store, total, ctx.name) };
  });
}
