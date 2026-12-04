// 六个记忆工具的业务编排：wake、note、nap、recall、zoom、forget。
// 这个文件不碰文件系统：磁盘读写只经 store.mjs，算法只用 optmem.mjs，项目锁只用 queue.mjs。
//
// 读写纪律
//   · wake、recall、zoom 是只读操作，不拿项目锁，前后记忆目录逐字节不变（I6），记忆目录不存在时也不创建它；研究仓从不被写。
//   · note、nap（带参数）、forget 是写操作：从打开记忆目录、取条数、算下一个待压缩块、比对，到调用 store.mjs 的写函数，
//     整体在同一把项目锁里，凭证原样传给写函数（I7）。nap 不带参数时只读，不拿锁。
//   · 旧版（0.2.x）的仓内记忆在项目第一次调用任一工具时导入一次（storeOf）：只读检出目录，只写状态目录；
//     只读操作也会为此取锁，但只在确有旧记忆待导入时。导入后不再读写仓内文件。
//   · 共享仓（持有端设置 memory.shared 开放的项目）：持有端的本机调用带 prepare，在工作区确认项目身份的这次调用里检查并导入旧仓内记忆，
//     之后仍没有 LOG.txt 就建一个空的 LOG.txt 当「已准备」标记（落在稳定的项目状态里，不依赖检出路径是否还在、会不会被别的仓复用）。
//     共享调用（remote）永远不读任何检出路径，只按项目 ID 读写；见不到 LOG.txt 就报 not_ready，不把「没准备」当成「没有记忆」。
//   · 共享调用的 recall 在 vm 里分批匹配，累计匹配时间受 regexMs（单调时钟）限制、每批之间看 signal：灾难性回溯的正则会被中止，不拖住持有端。
//   · 插件自己从不调用模型，也没有后台任务：摘要由宿主会话里的 Agent 写，这里只把要压缩的原文或两半摘要交出去（NapPrompt）。
//   · 写操作在磁盘改动已经生效之后才发现的问题（组装下一条压缩提示时读到坏的摘要或坏的日志记录）照常抛出，
//     但消息必须先说清已经生效的部分（note 以「已记为 #<id>，不要重记」开头），免得调用方把同一件事再做一遍。
//
// 参数
//   · 每个操作自己校验全部参数，不依赖宿主按清单 schema 做过的校验；不合法一律 invalid_argument，且发生在任何磁盘改动之前。
//   · 文案一律中文。结果里的 text 是按 \n 连接的多行串，行的格式与上游一致：
//     一条记忆是 `#12 2026-11-29 正文`，一个块的摘要是 `#16-31 摘要`（块的两端都含）。每行以 # 开头，行首行尾没有多余的空白，
//     末尾没有多余的换行；wake、zoom、recall 与压缩提示里的同一条记忆，写出来逐字相同。
//
// 每个操作都可能抛：memory_dir_invalid、memory_dir_outside、config_invalid、store_corrupt（见 store.mjs 的 openStore）；
// 写操作另可能抛 lock_timeout。各操作自己的错误码写在各自的说明里。错误都是 definitions.mjs 的 fail(code, message)。
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { PATTERN_MAX, RAW_MAX, RECALL_LIMIT_MAX, RESULT_BYTES_MAX, fail } from './definitions.mjs';
import { blockLabel, checkText, cover, paginate, parseBlock, pendingBlocks, pendingCount } from './optmem.mjs';
import { memoryRel, withProjectLock } from './queue.mjs';
import { importLegacy, legacyPending, logAppend, logCount, logExists, logPrepare, logScan, logSlice, openStore, repoBind, repoGet, treeCount, treeDrop, treeGet, treePut } from './store.mjs';

/**
 * 一次调用的上下文，由 main.mjs 按会话的工作区拼出。
 *   projectId  项目 ID，项目锁按它分
 *   repoDir    研究仓检出目录的绝对路径（可以是 worktree）：只读，只用来找旧版的仓内记忆做一次性导入；共享调用（remote）为 null
 *   prepare    持有端的本机调用且这个项目已对空间开放：检查完旧记忆后若仍没有 LOG.txt，建空的 LOG.txt 作「已准备」标记
 *   remote     共享调用（别的机器的会话）：只按项目 ID 读写，项目没有 LOG.txt 报 not_ready；recall 的匹配受 regexMs（毫秒，累计）与 signal 约束，
 *              clock（缺省 performance.now）测这段时间
 *   repo       调用方本次已确认的仓库来源摘要：note 首写后在同一把项目锁内持久化归属（store.mjs 的 repoBind，写下后不改）；
 *              同仓转发的写由持有端带上自己确认的来源，显式共享不带（不得把来访仓的来源绑成持有仓的）
 *   stateDir   插件状态目录，记忆（projects/<项目>/memory/）与锁目录都在它下面
 *   settings   settings.mjs 的 readSettings 的结果；这里用 memoryDir（旧仓内记忆目录，只用于导入）与 wakeLines
 *   now        取日期用的时刻，缺省为调用时的 new Date()；测试用它固定日期
 * @typedef {{projectId: string, repoDir: string | null, stateDir: string, settings: {enabled: boolean, wakeLines: number, memoryDir: string}, now?: Date, prepare?: boolean, remote?: boolean, repo?: string, regexMs?: number, clock?: () => number, signal?: AbortSignal}} Context
 */

/**
 * 一条压缩提示：请宿主 Agent 把一个块压成一行摘要，再调 memory_engine_nap 交回来。
 *   block        要压缩的块，如 "0-1"、"16-31"；交回时原样填进 nap 的 block
 *   limit        摘要的 UTF-8 字节数上限（这个记忆目录的 entryChars）
 *   source       'raw'：块不超过 RAW_MAX 条，text 是原始记忆，每条一行；'summaries'：text 是左右两半的摘要，共两行
 *   text         要压缩的内容，行的格式同上
 *   remaining    压完这一块之后还剩几块待压缩（不含这一块）
 *   instruction  给 Agent 的中文指示：压成一行、不超过 limit 字节、只留有长期价值的、不要编造，然后调 memory_engine_nap
 * @typedef {{block: string, limit: number, source: 'raw' | 'summaries', text: string, remaining: number, instruction: string}} NapPrompt
 */

function checkFields(input = {}, ...allowed) {
  if (typeof input !== 'object' || Array.isArray(input)) throw fail('invalid_argument', '参数必须是对象');
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw fail('invalid_argument', `无法识别参数 ${key}`);
  }
}

// 记忆按项目放在插件状态目录里。项目级 LOG.txt 还不存在、而检出目录里有旧版的仓内记忆时，先导入一次（见 store.mjs 的 importLegacy）：
// 写操作已在锁内，把凭证传进来；只读操作只在确有待导入的旧记忆时才取锁，没有旧记忆就什么都不创建。
// 共享仓例外：本机调用（持有端，工作区确认了项目身份）带 prepare 时，检查完旧记忆后若仍没有 LOG.txt，就建一个空的作「已准备」的标记，
// 之后别的机器只按项目 ID 读写，不再依赖任何检出路径；共享调用（remote）见不到 LOG.txt 说明持有端还没检查过，报 not_ready。
async function storeOf({ projectId, repoDir, stateDir, settings, prepare, remote, repo }, lock) {
  const open = () => openStore(stateDir, memoryRel(projectId), settings);
  const store = await open();
  if (remote) {
    if (!await logExists(store)) throw fail('not_ready', '持有机还没有准备好这份共享仓（可能有待导入的旧仓内记忆）：请在持有机该仓的会话里调一次 memory_engine_wake，再从这里读写');
    return store;
  }
  if (repoDir && await legacyPending(store, repoDir, settings.memoryDir)) {
    // 导入随日志一起原子发布归属（importLegacy 的暂存目录带上 REPO）：首条日志可见时其已知来源同见，中断两样都没有、可重试。
    if (lock) await importLegacy(store, lock, repoDir, settings.memoryDir, repo);
    else await withProjectLock(stateDir, projectId, held => importLegacy(store, held, repoDir, settings.memoryDir, repo));
    return open(); // 导入带进来的 config 会改变尺寸，重新打开；别的会话抢先导入了也一样
  }
  if (prepare && !await logExists(store)) {
    if (lock) await logPrepare(store, lock);
    else await withProjectLock(stateDir, projectId, held => logPrepare(store, held));
  }
  return store;
}
/**
 * 这份记忆此刻的条数与确认过的仓库归属，供 main.mjs 同仓选路与公布：{ total, repo }。
 * 先照 storeOf 处理 ctx（给了 repoDir 才看旧仓内记忆，prepare 时建空日志作准备标记；本次确认的来源随导入
 * 一起原子发布）；日志为空时 repo 为 null。日志非空、还没确认过归属、又给了 repo 时，在项目锁内写下它
 * （store.mjs 的 repoBind，写下后不改），返回生效的归属。
 * @param {Context} ctx
 * @param {string | null} [repo]  调用方此刻确认的仓库来源摘要
 * @returns {Promise<{total: number, repo: string | null}>}
 */
export async function owner(ctx, repo) {
  const store = await storeOf(repo === null || repo === undefined ? ctx : { ...ctx, repo });
  const total = await logCount(store);
  if (!total) return { total, repo: null };
  const bound = await repoGet(store);
  if (bound !== null || !repo) return { total, repo: bound };
  return { total, repo: await withProjectLock(ctx.stateDir, ctx.projectId, lock => repoBind(store, lock, repo)) };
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

async function nextNap(store, total) {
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
    block: blockLabel(next), limit, source: raw ? 'raw' : 'summaries', text: lines.join('\n'), remaining: pending - 1,
    instruction: `只保留有长期价值的内容，压成一行，最多 ${limit} 个 UTF-8 字节。不要编造，用 memory_engine_nap 提交这个 block 和摘要 summary。`,
  } };
}

function describeWrite({ id, block, from, forgotten }) {
  if (id !== undefined) return `已记为 #${id}，不要重记`;
  if (block !== undefined) return `摘要 ${block} 已写入，不要重提`;
  return `已从 ${from} 丢弃 ${forgotten} 条摘要`;
}

// 在释放项目锁前保留已写入的标识，包括整条写完但同步失败的情形。
async function lockedWrite(ctx, write) {
  let committed;
  const markCommitted = receipt => { committed = receipt; };
  try {
    return await withProjectLock(ctx.stateDir, ctx.projectId, lock => write(lock, markCommitted).catch(error => {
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

function wakeDigest(total, { partChars, partLines, wakeLines }, lines) {
  const view = JSON.stringify([total, partChars, partLines, wakeLines, lines.join('\n')]);
  return createHash('sha256').update(view).digest('hex').slice(0, 16);
}

/**
 * 读出近清远粗的全景记忆。只读。
 *
 * 取 T = snapshot ?? 当前条数，按 cover(T, sizes.wakeLines) 渲染：size 为 1 的块给原文，更大的块给摘要；
 * 全部行按 paginate 分片，返回第 part 片。续页校验 T、预算和全部渲染行的 digest。
 *
 * 三种结果：
 *   空库（T 为 0）  { awake: true, total: 0, text }
 *                   text 是初始提示，提示用 memory_engine_note 记第一条。不建目录；此时不检查 part 的范围。
 *                   只在没给 snapshot 且日志为空时出现（给了 snapshot 时它不小于 1，大于当前条数即报错）。
 *   被阻塞          { awake: false, blocked: { block, pending }, nap }
 *                   覆盖里有块还没有摘要。blocked.block 是其中最靠前（最旧）的那一块，blocked.pending 是按当前条数算的待压缩总块数，
 *                   nap 是下一个该压的块（最小的优先，不一定就是 blocked.block）。压完再 wake。
 *   正常            { awake, part, parts, snapshot, total, text, next?, nap? }
 *                   awake 当且仅当这是最后一片；part、parts 是第几片、共几片；snapshot 是渲染用的 T；total 是此刻日志的条数（不小于 snapshot）；
 *                   text 是这一片的行。不是最后一片时带 next: { part: part + 1, snapshot, digest }，照着再调一次。
 *                   最后一片按当前条数返回 nap。
 * awake: true 只出现在最后一片（或空库）；nap 只随最后一片或被阻塞的结果出现。
 *
 * @param {Context} ctx
 * @param {{part?: number, snapshot?: number, digest?: string}} input  part 从 1 起，缺省 1；续页照抄 next
 * @returns {Promise<object>}
 * @throws invalid_argument  part 不是正整数或超过片数；snapshot 不是正整数或大于当前条数
 * @throws summary_corrupt   覆盖里某一块的摘要坏了
 */
export async function wake(ctx, { part = 1, snapshot } = {}) {
  const input = arguments[1];
  checkFields(input, 'part', 'snapshot', 'digest');
  const digest = input?.digest;
  if (!Number.isSafeInteger(part) || part < 1) throw fail('invalid_argument', 'part 必须是正整数');
  if (snapshot !== undefined && (!Number.isSafeInteger(snapshot) || snapshot < 1)) throw fail('invalid_argument', 'snapshot 必须是正整数');
  if (digest !== undefined && (typeof digest !== 'string' || !/^[0-9a-f]{16}$/.test(digest))) {
    throw fail('invalid_argument', 'digest 必须是 16 位小写十六进制字符串');
  }
  const store = await storeOf(ctx);
  const total = await logCount(store);
  const T = snapshot ?? total;
  if (T > total) throw fail('invalid_argument', `snapshot 超过当前记忆条数 ${total}`);
  if (T === 0) return { awake: true, total, text: `这个项目还没有记忆。用 memory_engine_note 记下第一条有长期价值的发现。` };
  if (part > 1 && (snapshot === undefined || digest === undefined)) {
    throw fail('invalid_argument', '续页须带回 next 中的 snapshot 和 digest，请从第 1 页重新 wake');
  }

  const summaries = [];
  let firstRaw = T;
  for (const block of cover(T, store.sizes.wakeLines)) {
    // 覆盖按块大小递减，末尾连续的原文可以一次读完。
    if (block.hi - block.lo === 1) { firstRaw = block.lo; break; }
    let line = await summaryLine(store, block);
    while (line === null) {
      const { nap } = await nextNap(store, total);
      if (nap) return { awake: false, blocked: { block: blockLabel(block), pending: nap.remaining + 1 }, nap };
      // 无锁读取期间最后一块刚被补齐，直接重读这一行。
      line = await summaryLine(store, block);
    }
    summaries.push(line);
  }
  const lines = summaries.concat(await rawLines(store, firstRaw, T));
  const pages = paginate(lines, store.sizes);
  const currentDigest = pages.length > 1 || digest !== undefined ? wakeDigest(T, store.sizes, lines) : undefined;
  if (digest !== undefined && digest !== currentDigest) {
    throw fail('invalid_argument', '记忆在翻页期间变了，请不带 part/snapshot 从第 1 页重新 wake');
  }
  if (part > pages.length) throw fail('invalid_argument', `part 超过总片数 ${pages.length}`);
  const awake = part === pages.length;
  return {
    awake, part, parts: pages.length, snapshot: T, total, text: pages[part - 1].join('\n'),
    ...(awake ? await nextNap(store, total) : { next: { part: part + 1, snapshot: T, digest: currentDigest } }),
  };
}

/**
 * 追加一条记忆。写操作，整体在项目锁内。
 * 文本先过 checkText(text, sizes.entryChars)；日期取 ctx.now 的本机日期（YYYY-MM-DD，本机时区）。第一条记忆顺带建出记忆目录。
 * 给了 ctx.repo 时（调用方本次已确认的来源），归属在条目之前原子发布：日志可见时归属必已可见，换 origin 后
 * 别的仓不能认领或续写；归属发布中断则条目还没写（可安全重记），空库留下的孤儿归属无人认领（条数为 0 时
 * 读取端不看归属）。没给就不绑定。
 * 结果 { id, date, total, nap? }：id 是这条记忆的编号，total = id + 1，nap 是按 T = id + 1 算的下一个待压缩块（没有就不带）。
 * 同一项目的并发调用拿到的 id 恰为连续整数，不重复、不跳号。
 * @param {Context} ctx
 * @param {{text: string}} input
 * @returns {Promise<{id: number, date: string, total: number, nap?: NapPrompt}>}
 * @throws invalid_argument  文本为空、多行、含控制字符、有孤立代理项、超过 entryChars 字节
 * @throws summary_corrupt   组装压缩提示时发现缺了半边摘要；这时记忆已经写下，消息以「已记为 #<id>，不要重记」开头
 */
export async function note(ctx, { text } = {}) {
  checkFields(arguments[1], 'text');
  return lockedWrite(ctx, async (lock, markCommitted) => {
    const store = await storeOf(ctx, lock);
    const entry = checkText(text, store.sizes.entryChars);
    if (ctx.repo) {
      const bound = await repoBind(store, lock, ctx.repo); // 归属先于条目落盘：日志可见时归属必已可见
      if (bound !== ctx.repo) {
        // 既有归属（含条目未写时留下的）与本次确认的不同：不写入，原件保留，不自动改归属。
        throw fail('repo_mismatch', `这份日志的归属已确认为另一个 Git 仓库来源，与本次确认的不同：这次没有写入，原件保留；把目录的 origin 改回原来的即恢复，或在它所在机器的 memory.retired 停用这份`);
      }
    }
    const date = localDate(ctx.now);
    const id = await logAppend(store, lock, date, entry);
    markCommitted({ id });
    const total = id + 1;
    return { id, date, total, ...await nextNap(store, total) };
  });
}

/**
 * 查询或完成压缩。block 与 summary 必须同给或同缺。
 *
 * 不带参数（只读，不拿锁）：{ done, nap? }。done 为 true 表示没有待压缩的块；否则 nap 是下一个。
 *
 * 带参数（写操作，「取 T → 算下一个待压缩块 → 比对 → 写摘要」整体在项目锁内）：{ status, block, done, nap? }
 *   status 'saved'            block 正是下一个待压缩的块，摘要已写下
 *          'already_settled'  block 不是下一个，但它的摘要已经建成（别的会话先做了），什么都没改
 *          'raced'            block 是下一个，但写的时候这一层的条数已经变了（store.mjs 的写函数返回 false），什么都没改
 *   block 原样回显；done、nap 是这次调用之后的状态，含义同上。
 * 校验顺序：先 parseBlock(block)，再比对，比对通过才 checkText(summary, sizes.entryChars)。
 * 压缩提示的正文：size ≤ RAW_MAX 取原始日志，更大的取左右两半的摘要。
 *
 * @param {Context} ctx
 * @param {{block?: string, summary?: string}} input
 * @returns {Promise<{done: boolean, nap?: NapPrompt, status?: 'saved' | 'already_settled' | 'raced', block?: string}>}
 * @throws invalid_argument  只给了 block 或只给了 summary；block 不是合法的块；summary 不合 checkText
 * @throws wrong_block       block 不是下一个待压缩的块，也还没建成；消息指出正确的块（没有待压缩的块时照实说）
 * @throws summary_corrupt   组装提示时发现缺了半边摘要；消息提示用 memory_engine_forget 丢掉坏的那一块
 */
export async function nap(ctx, { block, summary } = {}) {
  checkFields(arguments[1], 'block', 'summary');
  if ((block === undefined) !== (summary === undefined)) throw fail('invalid_argument', 'block 与 summary 须同时给出');
  if (block === undefined) {
    const store = await storeOf(ctx);
    const prompt = await nextNap(store, await logCount(store));
    return { done: !prompt.nap, ...prompt };
  }
  return lockedWrite(ctx, async (lock, markCommitted) => {
    const target = parseBlock(block);
    const store = await storeOf(ctx, lock);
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
    const prompt = await nextNap(store, total);
    return { status, block, done: !prompt.nap, ...prompt };
  });
}

// 命中正则的行，旧到新。本机调用逐行直接匹配；共享调用把行分批交给 vm 匹配：一批超出总预算（ctx.regexMs）就被中止，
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
 * 结果 { matches, shown, truncated, text }：matches 是命中的总条数，shown 是给出的条数，truncated = shown < matches；
 * 没有命中时 text 为空串。
 * @param {Context} ctx
 * @param {{pattern: string, limit?: number}} input  limit 缺省 RECALL_LIMIT_MAX
 * @returns {Promise<{matches: number, shown: number, truncated: boolean, text: string}>}
 * @throws invalid_argument  pattern 不是非空字符串、超过 PATTERN_MAX 个字符（按 Unicode 码点计，与清单的 maxLength 同口径）、
 *                           不是合法的正则；limit 不是 1 … RECALL_LIMIT_MAX 的整数
 * @throws not_ready         共享调用：持有端还没准备好这个项目（任一操作）
 * @throws recall_too_costly  共享调用的正则累计匹配时间用完
 * @throws recall_cancelled   共享调用被取消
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
  return { matches, shown: lines.length, truncated: lines.length < matches, text: lines.join('\n') };
}

/**
 * 把一个块展开成左右两半，供逐层下钻。只读。
 * 两半各按 wake 的样子渲染成一行：size 为 1 的半边给原文；更大的半边给摘要，还没压缩的写「#a-b 尚未压缩」；
 * 整个落在现有记忆之后的半边（lo ≥ T）跳过。结果 { block, text }，text 是一行或两行。
 * block 原样回显，只有前导零使整个结果超限时才改为规范块号。
 * @param {Context} ctx
 * @param {{block: string}} input
 * @returns {Promise<{block: string, text: string}>}
 * @throws invalid_argument  block 不是合法的块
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
  const bytes = block.length + Buffer.byteLength(JSON.stringify({ block: '', text }));
  return { block: bytes < RESULT_BYTES_MAX ? block : blockLabel(target), text };
}

/**
 * 丢掉一个块的摘要以及一切由它建出来的上层摘要，之后由 nap 重建。写操作，整体在项目锁内。不碰 LOG.txt。
 * 结果 { forgotten, from, nap? }：forgotten 是丢掉的摘要条数，from 是其中最小、最靠前的那一块（丢弃结果的第一项），
 * nap 是丢完之后的下一个待压缩块。
 * @param {Context} ctx
 * @param {{block: string}} input
 * @returns {Promise<{forgotten: number, from: string, nap?: NapPrompt}>}
 * @throws invalid_argument  block 不是合法的块
 * @throws not_found         那里没有摘要（一条都没丢）
 */
export async function forget(ctx, { block } = {}) {
  checkFields(arguments[1], 'block');
  return lockedWrite(ctx, async (lock, markCommitted) => {
    const target = parseBlock(block);
    const store = await storeOf(ctx, lock);
    const total = await logCount(store);
    const dropped = await treeDrop(store, lock, target, total);
    if (!dropped.length) throw fail('not_found', `块 ${block} 没有可丢弃的摘要`);
    const from = blockLabel(dropped[0]);
    markCommitted({ from, forgotten: dropped.length });
    return { forgotten: dropped.length, from, ...await nextNap(store, total) };
  });
}
