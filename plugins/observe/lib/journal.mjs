// observe 的持久账本与重放：上报的样本先判幂等与冲突、落盘（fsync）之后才回执「已接收」，写进引擎并读回核对后记「已写入」。
// 每个窗口的进度显式记在账本里（STATES）：已接收（样本待写）→ 样本已核对 → 标记待写 → 已写（标记已核对）。
// 引擎写入成功不等于落盘（内存缓冲按 -inmemoryDataFlushInterval 落盘），所以样本再按引擎健康运行时长保留一段；
// 每一代模块打开账本时、以及引擎每次重新就绪时，先暂停新入库，把保留着的每个都重放一遍（首轮），都试过就恢复入库；没成的单独搁置，
// 由定时补写隔开重试，不挡别的窗口。各窗口从自己核对成功那一刻重新计保留期。
// 释放样本之后，各样本键的值仍按墙钟保留到补报期限，期限内的重报照样判幂等或冲突，过期的窗口不再收。
// 宿主内存里的索引是紧凑的：样本引用的序列键全局驻留成整数 ID（同一序列各窗口共用一份，压缩时回收活窗口不再引用的），每个窗口的
// 样本键值是共用索引区里的一段（升序的紧凑键加对应的值，Float64Array），二分查找，判幂等与冲突都按精确的键比，不用哈希。
// 完整性清单只在窗口到 written 之前常驻，之后只记它在账本里的位置，要用（同窗重报比清单、补齐后重算完整性、压缩）时从账本读回；
// 清单里的序列不登记 ID，被样本引用着的记 ID，别的直接记序列键。
// 追加、重放、补写、改状态、淘汰与压缩都在同一个串行执行器里（#run），一次只有一件在改账本与窗口状态。
//
// 不变量（随机交错测试 test/plugins/observe/interleave.test.mjs 逐步核对）：
// 「核对过」（#confirmed）：样本已释放（早已落盘），或进度是 written 且标记是在当前这代引擎核对的（markedGen）。其余都是待核对，不看账本里
// 记的 written：那是以前某代引擎的结论。待核对的必定留着 lines（没到 written 的不会是 null，见 #apply），重试资格由账本内容推出，不另存。
// 1. 引擎里某窗口的标记为 1，且这个窗口核对过 ⇒ 该窗口清单里的每个样本都在引擎里，值等于账本里留下的那个值。
//    待核对的窗口，引擎里可能留着旧的 1 而样本不对，1 又降不下来：查询按 unverified() 把它们当不完整排除（query.mjs）。
//    做法：标记只在本代引擎核对过样本之后发，样本没核对成就不发新标记；核对绑定引擎代次（样本 verifiedGen、标记 markedGen），一次写入只打到任务开头取定的那个引擎进程，
//    途中换代就作废；收件时的冲突按先到者胜，已存的值不改；只有读回重叠的追加时取较大的。
// 2. 回执为 written 时，窗口核对过，回执里的 complete 等于引擎里的标记。做法：两者在执行器里同一次读出，待核对的只回 accepted。
// 3. 故障停止后，每个已接收的窗口经有限次补写或重放都到 written。做法：待核对的都在补写名单里，失败只推迟它自己的下一次（至多 RETRY_MAX_MS），
//    每轮先试失败次数少的，坏的多也轮得到每一个。永远核对不过的（引擎丢精度、超过引擎保留期）一直报在状态里，不挡别的。
// 4. 已回执 written 的样本，之后任何强杀重启都还查得到，或者窗口待核对、样本仍在账本里等重试。做法：样本从核对成功起按引擎健康运行时长保留，
//    每次重新就绪全量重放；待核对的不释放、不淘汰。
// 发标记前先把「准备发布，值为 v」记进账本（intent）：写入结果不确定时按记下的值续写；intent 或已发布的值是 1 时，
// 窗口就算完整，之后的冲突只拒那一条，不再改成 0（引擎同一毫秒留最大值，降不下来）。
// 账本里也可能有收件时判不到的冲突：新旧宿主交接时两个写者重叠，后一个不知道窗口已收过，又追加了一遍。读回时（#apply）同键异值
// 一律取较大的值并记日志，不论谁先谁后、核对过没有：引擎里留下的就是最大的那个。标记同理，可能已按 1 发出的不退回。
// 清单有几份时：标记 1 只对发布它的写者的清单成立，所以标记可能已按 1 发出的，留样本齐全的那份（有几份就取先到的）；没发过 1 的用最后一份重算。
import { mkdir, open as openFile, readFile, rename, rm, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { realClock } from './clock.mjs';
import { sampleText } from './vm.mjs';

// 引擎先把样本在内存里攒约 1 秒，再每 -inmemoryDataFlushInterval（默认 5 秒，engine.mjs 不改它）落盘一次；
// 非正常退出丢的是最后这几秒。保留 60 秒健康运行时长，覆盖这段并留足余量。
export const RETAIN_MS = 60_000;
// 补报期限：终点早于它的窗口不收，样本键的值也保留到它为止，期限内的重报都能判幂等或冲突。
export const BACKFILL_MS = 24 * 3_600_000;
export const COMPLETE = 'observe_window_complete';
// 窗口进度：accepted 有样本待写；verified 样本已写进引擎并核对；marking 只差完整性标记（没有新样本，或完整性结论变了）；
// written 标记也已写进引擎并核对。只有 written 才回执「已写入」。
export const STATES = ['accepted', 'verified', 'marking', 'written'];
const TICK_MS = 5_000;
// 核对失败的窗口隔多久再试：从 RETRY_MS 起每次翻倍，封顶 RETRY_MAX_MS。
const RETRY_MS = 5_000, RETRY_MAX_MS = 5 * 60_000;
// 一轮补写里失败满这么多个就收手，剩下的留到下一轮：一次失败可能要等到引擎请求超时。
const ROUND_FAILURES = 10;
// 已淘汰的字节超过账本的一半，或超过这个数，就压缩。
const DEAD_MAX = 4 * 2 ** 20;
// 账本的第一行：格式版本。没有它的是旧格式（样本键是截短的哈希），读不回精确的索引。
const FORMAT = { t: 'journal', format: 2 };
// 紧凑键 = 序列 ID × SPAN + 时间戳距窗口终点的毫秒数。窗口不长于 1 小时（< 2^22 毫秒），ID < 2^31，乘积在 2^53 以内，Float64 精确表示。
const SPAN = 2 ** 22;
// 共用索引区的最小容量（Float64 个数）。
const ARENA_MIN = 4096;
// 压缩时按这么大的块写临时文件、读原账本，不在内存里拼出整份账本。
const CHUNK = 2 ** 20;

export class ObserveError extends Error {
  // reason：健康计数里的拒收原因，不写就用 code。
  constructor(code, message, { effects = 'none', retryAfterMs, reason } = {}) {
    super(message);
    Object.assign(this, { code, effects, retryAfterMs, reason });
  }
}

// 样本键：导入行的序列（指标名加全部标签，含 producer、node）与时间戳。计数器与直方图桶的时间戳是窗口终点，
// 窗口不重叠，所以同一窗口里它就是（node、producer、序列、区间起点）；读数的时间戳是 observedAt。两者都是精确的文本，不是哈希。
export const seriesKey = metric => JSON.stringify(Object.entries(metric).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
export const sampleKey = line => JSON.stringify([seriesKey(line.metric), line.timestamps[0]]);
const windowKey = ({ node, producer, start }) => JSON.stringify([node, producer, start]);
const streamKey = ({ node, producer }) => JSON.stringify([node, producer]);
// 本机插件沿用原目录键。原生端共用 producer=client，目录事件另记节点，以免不同端互相绑定版本。
const catalogKey = ({ producer, node }) => node ? streamKey({ producer, node }) : producer;
// 日志里的窗口：生产方/节点与起止。
const windowText = ({ producer, node, start, end }) => `${producer}/${node} ${new Date(start).toISOString()} – ${new Date(end).toISOString()}`;
const marker = (w, value) => ({ metric: { __name__: COMPLETE, producer: w.producer, node: w.node }, values: [value], timestamps: [w.end] });

// [[紧凑键, 值]] → Float64Array：前一半是升序的键，后一半是对应的值。
function pack(pairs) {
  pairs.sort((a, b) => a[0] - b[0]);
  const n = pairs.length, out = new Float64Array(2 * n);
  pairs.forEach(([key, value], i) => { out[i] = key; out[n + i] = value; });
  return out;
}
// 清单项 [序列键, 时间戳, 值] 按（序列键、时间戳）排序。
const byKey = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]);
// 索引区里一段的 [[序列 ID, 距终点的毫秒, 值]]（keep 筛紧凑键）。
const triples = (a, from, n, keep = () => true) => {
  const out = [];
  for (let i = 0; i < n; i++) if (keep(a[from + i])) out.push([Math.floor(a[from + i] / SPAN), a[from + i] % SPAN, a[from + n + i]]);
  return out;
};
// 在 a[from, from + n) 的升序键里二分找 key，返回相对下标，没有是 -1。
function find(a, from, n, key) {
  for (let lo = 0, hi = n - 1; lo <= hi;) {
    const mid = (lo + hi) >> 1, k = a[from + mid];
    if (k === key) return mid;
    if (k < key) lo = mid + 1; else hi = mid - 1;
  }
  return -1;
}

// 写满整个缓冲：短写就接着写剩下的。
async function writeAll(handle, buffer) {
  for (let offset = 0; offset < buffer.length;) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (!bytesWritten) throw new Error('写入没有进展');
    offset += bytesWritten;
  }
}

// 内存里的健康计数：新收的窗口与样本、重复的样本、按原因的拒收、重放写入的窗口、冲突的样本。换代清零。
function newHealth() {
  return {
    windows: 0, samples: 0, duplicates: 0, rejected: {}, replayed: 0, conflicts: 0,
    reject(reason, n = 1) { this.rejected[reason] = (this.rejected[reason] ?? 0) + n; },
  };
}

export class Journal {
  // engine：{ status() }；writer：{ write(lines, window) }（vm.mjs）；gate()：{ ok, reason } 能不能写引擎（引擎就绪且预算放行）。
  // open：打开文件（测试换成会短写的）。
  constructor({ dir, engine, writer, gate, clock = realClock, retainMs = RETAIN_MS, backfillMs = BACKFILL_MS, tickMs = TICK_MS, open = openFile }) {
    Object.assign(this, { dir, engine, writer, gate, clock, retainMs, backfillMs, tickMs, openFile: open });
    this.file = join(dir, 'journal.jsonl');
    this.catalogs = new Map(); // catalogKey → Map(version → 目录)
    this.windows = new Map(); // windowKey → 窗口
    this.streams = new Map(); // streamKey → Set(窗口)
    this.ids = new Map(); // 样本引用的序列键 → 序列 ID（全局驻留；压缩时只留活窗口还引用的，重新编号）
    this.keys = []; // 序列 ID → 序列键
    this.names = new Map(); // producer、node 的文本驻留，各窗口共用一份
    // 共用索引区：每个窗口占 [off, off + 2n) 一段（n 个升序紧凑键，再 n 个值）；窗口改索引或被回收时旧段成了空洞（garbage），空洞过半就重排。
    this.arena = new Float64Array(ARENA_MIN);
    this.used = 0;
    this.garbage = 0;
    this.healthy = 0; // 本代模块里引擎健康运行（就绪且不在重放）的累计毫秒
    this.replaying = null; // 首轮重放中：{ todo: Set(还没试过的窗口), failed: 试过没成的个数 }
    this.jobs = new Set(); // 在跑的定时任务与重放，停用时等它们结束
    this.bytes = 0; // 账本里已确认的字节数（最后一条完整记录的边界）
    this.dead = 0; // 其中已淘汰、压缩时会去掉的字节数
    this.replaced = new Map(); // 只在读回时用：窗口 → 被后来的取代的各份清单 [起点, 字节数]
    this.mixed = new Map(); // 只在读回时用：几个写者记了不同终点的窗口 → 最近一条窗口元数据里的终点
    this.serial = Promise.resolve();
    this.health = newHealth();
  }

  // 串行执行器：改账本或窗口状态的事都排进这一列，一件做完才做下一件。排进来的事不能再等这一列里排在它后面的事。
  #run(fn) {
    const run = this.serial.then(fn, fn);
    this.serial = run.catch(() => {});
    return run;
  }

  // 读回账本：末尾没有换行的残行截掉（不让它和之后追加的行拼在一起），认得的行按顺序应用，读不懂的算已淘汰。
  // 读回的样本这一代都还没确认在引擎里：先全部重放，重放完才收新窗口。
  async open() {
    await mkdir(this.dir, { recursive: true });
    let buffer = Buffer.alloc(0);
    try { buffer = await readFile(this.file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let end = buffer.lastIndexOf(0x0a) + 1;
    if (end < buffer.length) {
      await truncate(this.file, end);
      console.error(`observe：账本末尾有 ${buffer.length - end} 字节的残行，已截掉`);
    }
    // 旧格式（0.5.1 及以前，没发布过）的样本键与清单是截短的哈希，换不成精确的序列 ID：改名留着，从空账本开始。
    if (end && buffer.toString('utf8', 0, buffer.indexOf(0x0a)) !== JSON.stringify(FORMAT)) {
      await rename(this.file, join(this.dir, 'journal.v1.jsonl'));
      console.error('observe：账本是旧格式，读不回精确的样本索引，已改名为 journal.v1.jsonl，从空账本开始');
      end = 0;
    }
    // 逐行读回，直接建紧凑索引：样本只给保留中的窗口留整行，清单到 written 就不再常驻。
    for (let offset = 0; offset < end;) {
      const next = buffer.indexOf(0x0a, offset) + 1;
      const raw = buffer.subarray(offset, next);
      let event;
      try { event = JSON.parse(raw.toString('utf8')); } catch { this.dead += raw.length; offset = next; continue; }
      this.#apply(event, raw.length, offset);
      offset = next;
    }
    this.#settleManifests(buffer);
    this.bytes = end;
    if (!end) await this.#append([FORMAT]);
    this.replaying = { todo: new Set(this.unverified()), failed: 0 };
  }

  start() {
    const loop = () => { this.timer = this.clock.setTimeout(() => { if (!this.stopped) { this.tick(); loop(); } }, this.tickMs); };
    this.last = { ...this.engine.status(), at: this.clock.now() };
    loop();
  }

  // 停手：不再接新任务，等在跑的重放、补写、压缩和已排进执行器的都结束。之后不再碰引擎，也不再改账本。
  async halt() {
    this.stopped = true;
    this.clock.clearTimeout(this.timer);
    for (let serial; serial !== this.serial || this.jobs.size;) {
      serial = this.serial;
      await Promise.all([...this.jobs, serial]);
    }
  }
  async stop() {
    await this.halt();
    await this.fd?.close();
    this.fd = null;
  }
  // 登记一件跑在执行器外面的多步任务（它自己会一次次排进执行器）。
  #job(promise) {
    const job = promise.catch(() => {}).then(() => { this.jobs.delete(job); });
    this.jobs.add(job);
    return promise;
  }

  // 核对过：样本已释放，或已写且标记是在这一代引擎核对的。
  #confirmed(w, generation) { return !w.lines || (w.state === 'written' && w.markedGen === generation); }
  // 待核对的窗口。
  unverified() {
    const { generation } = this.engine.status();
    return [...this.windows.values()].filter(w => !this.#confirmed(w, generation));
  }

  // pending：待核对的窗口数。failing：其中试过、没核对成的个数与最近一条原因，没有是 null。
  status() {
    const all = [...this.windows.values()], unverified = this.unverified(), failing = unverified.filter(w => w.failure);
    const last = failing.reduce((a, b) => (a && a.failure.at >= b.failure.at ? a : b), null);
    return { windows: all.length, retained: all.filter(w => w.lines).length, pending: unverified.length,
      failing: last && { windows: failing.length, reason: `${windowText(last)}：${last.failure.reason}` },
      replaying: this.replaying ? { left: this.replaying.todo.size, failed: this.replaying.failed } : null,
      healthyMs: this.healthy, bytes: this.bytes, deadBytes: this.dead };
  }

  #name(text) {
    const known = this.names.get(text);
    if (known !== undefined) return known;
    this.names.set(text, text);
    return text;
  }

  // 窗口里某个紧凑键的值，没有是 undefined。
  #value(w, key) {
    const i = find(this.arena, w.off, w.n, key);
    return i < 0 ? undefined : this.arena[w.off + w.n + i];
  }
  #key(w, series, ts) {
    const id = this.ids.get(series);
    return id === undefined ? undefined : id * SPAN + (w.end - ts);
  }
  // 窗口里样本键（序列键、时间戳）的值，没有是 undefined。
  valueOf(w, series, ts) {
    const key = this.#key(w, series, ts);
    return key === undefined ? undefined : this.#value(w, key);
  }

  // 样本并进窗口的索引：连同原有的排成一段新的有序区，追加在索引区末尾，旧的那段算空洞。每个键只留一份，值取较大的。
  #index(w, pairs) {
    const values = new Map();
    const take = (key, value) => { if (!(values.get(key) >= value)) values.set(key, value); };
    for (let i = 0; i < w.n; i++) take(this.arena[w.off + i], this.arena[w.off + w.n + i]);
    for (const [key, value] of pairs) take(key, value);
    const merged = pack([...values]);
    this.garbage += 2 * w.n;
    w.n = 0;
    if (this.used + merged.length > this.arena.length) this.#repack(merged.length);
    this.arena.set(merged, this.used);
    w.off = this.used;
    w.n = merged.length / 2;
    this.used += merged.length;
  }

  // 重排索引区：只拷活的段，容量留 1.5 倍（再留出 extra 个位置）；空洞多时这一步也把索引区缩回去。
  #repack(extra) {
    const arena = new Float64Array(Math.max(ARENA_MIN, Math.ceil((this.used - this.garbage + extra) * 1.5)));
    let used = 0;
    for (const w of this.windows.values()) {
      arena.set(this.arena.subarray(w.off, w.off + 2 * w.n), used);
      w.off = used;
      used += 2 * w.n;
    }
    Object.assign(this, { arena, used, garbage: 0 });
  }

  // 账本里的清单 [[序列 ID 或序列键, 距终点的毫秒, 值]] → [[序列键, 时间戳, 值]]，按键排好。
  #decode(w, list) {
    return list.map(([series, offset, value]) => [typeof series === 'number' ? this.keys[series] : series, w.end - offset, value]).sort(byKey);
  }
  // [[序列键, 时间戳, 值]] → 账本里的形式：序列有 ID 的记 ID，没有的记序列键。
  #encode(w, manifest, idOf) {
    return manifest.map(([series, ts, value]) => [idOf(series) ?? series, w.end - ts, value]);
  }

  // 窗口的清单 [[序列键, 时间戳, 值]]，没有是 null。已不常驻的按记下的位置从账本读回；调用方在执行器里，读的时候账本不会被压缩替换。
  async #manifestOf(w) {
    if (w.manifest || w.manifestAt === null) return w.manifest;
    const handle = await this.openFile(this.file, 'r'), buffer = Buffer.alloc(w.manifestBytes);
    try { await handle.read(buffer, 0, buffer.length, w.manifestAt); } finally { await handle.close(); }
    return this.#decode(w, JSON.parse(buffer.toString('utf8')).manifest);
  }

  // 窗口清单的 [[序列键, 时间戳, 值]]，没有清单是 null（核对与排查用）。
  manifestOf(w) { return this.#run(() => this.#manifestOf(w)); }

  #bind({ producer, node, version, from, hash, metrics }) {
    const key = catalogKey({ producer, node });
    let versions = this.catalogs.get(key);
    if (!versions) this.catalogs.set(key, versions = new Map());
    versions.set(version, { producer, node, version, from, hash, metrics });
  }

  // 账本读完、标记的结论都知道了，再给有几份清单的窗口定留哪份。进度事件不带写者，清单到的时候还不知道谁会发标记 1，所以不能当时就定；
  // 发 1 的写者先把样本记进了账本，它那份必定样本齐全。
  #settleManifests(buffer) {
    // 终点不同的几份合成的窗口：账本里的发布进度说的是哪个终点的标记分不清，都不作数，整个重写、按留下的清单重算。
    for (const w of this.mixed.keys()) if (w.lines) Object.assign(w, { state: 'accepted', published: null, intent: null });
    this.mixed.clear();
    for (const [w, older] of this.replaced) {
      if (!this.#sent(w)) continue;
      const kept = [...older, [w.manifestAt, w.manifestBytes]].find(([at, bytes]) => {
        const manifest = this.#decode(w, JSON.parse(buffer.toString('utf8', at, at + bytes)).manifest);
        return manifest.length > 0 && manifest.every(([series, ts]) => this.valueOf(w, series, ts) !== undefined);
      });
      if (!kept || kept[0] === w.manifestAt) continue;
      this.dead += w.manifestBytes - kept[1];
      Object.assign(w, { manifest: null, manifestAt: kept[0], manifestBytes: kept[1] });
    }
    this.replaced.clear();
  }

  // 读回时，重叠的写者给同一起点记了不同的终点：窗口取较晚的，两边的样本都留着，紧凑键（按距终点的毫秒算）跟着平移。
  // 清单只认终点与窗口相同的那份：已有的清单属于较早的终点，作废。
  #stretch(w, end) {
    const shift = end - w.end;
    for (let i = 0; i < w.n; i++) this.arena[w.off + i] += shift;
    if (w.lines) w.lines = new Map([...w.lines].map(([key, line]) => [key + shift, line]));
    this.dead += w.manifestBytes;
    this.replaced.delete(w);
    Object.assign(w, { end, manifest: null, manifestAt: null, manifestBytes: 0 });
  }

  // 账本里的一条事件落到内存：size 是它在文件里的字节数，被后来者取代或淘汰时计入 dead；at 是它在文件里的起点。
  #apply(event, size, at) {
    if (event.t === 'journal') return;
    if (event.t === 'series') {
      this.ids.set(event.key, event.id);
      this.keys[event.id] = event.key;
      return;
    }
    if (event.t === 'catalog') return this.#bind(event);
    const key = windowKey(event);
    let w = this.windows.get(key);
    if (event.t === 'window') {
      if (w) {
        this.dead += w.metaBytes;
        if (event.end !== w.end || this.mixed.has(w)) this.mixed.set(w, event.end);
        if (event.end > w.end) this.#stretch(w, event.end);
      } else {
        // 没有进度记录的窗口（不该有）按最保守的 accepted 处理：样本与标记都重写。
        // lines：保留期内的样本（紧凑键 → 整行；没有样本、标记仍待写或待重放的窗口是空表），已释放为 null（只留索引区里的键值）。
        // 「已释放」显式记在窗口元数据（released）里，压缩写出、读回照用：已释放的不进重放名单，不算保留中。failure：{ reason, at, count, retryAt }，核对成了清掉。
        // off、n：索引区里的那一段；manifest：常驻的清单（[[序列键, 时间戳, 值]]），manifestAt、manifestBytes：清单在账本里的位置，没有清单为 null。
        w = { lines: event.released ? null : new Map(), state: 'accepted', published: null, intent: null, verifiedGen: null, markedGen: null, writtenAt: this.healthy,
          off: 0, n: 0, manifest: null, manifestAt: null, manifestBytes: 0, payloadBytes: 0, indexBytes: 0, stateBytes: 0, failure: null };
        this.windows.set(key, w);
        let stream = this.streams.get(streamKey(event));
        if (!stream) this.streams.set(streamKey(event), stream = new Set());
        stream.add(w);
      }
      const { producer, node, start, end, version, rejected } = event;
      return Object.assign(w, { producer: this.#name(producer), node: this.#name(node), start, end: Math.max(end, w.end ?? end), version, rejected, metaBytes: size });
    }
    if (!w) return void (this.dead += size);
    if (event.t === 'manifest') {
      if ((this.mixed.get(w) ?? w.end) !== w.end) return void (this.dead += size);
      // 重叠的写者又带来一份：先用后来的，先前的记下位置，读完整份账本再定（#settleManifests）。
      if (w.manifestAt !== null) {
        this.dead += w.manifestBytes;
        this.replaced.set(w, [...this.replaced.get(w) ?? [], [w.manifestAt, w.manifestBytes]]);
      }
      Object.assign(w, { manifest: this.#decode(w, event.manifest), manifestAt: at, manifestBytes: size });
    } else if (event.t === 'lines') {
      w.lines ??= new Map();
      const taken = new Map();
      for (const line of event.lines) {
        const { metric, values: [value], timestamps: [ts] } = line, key = this.#key(w, seriesKey(metric), ts), had = taken.get(key) ?? this.#value(w, key);
        if (had !== undefined && had !== value)
          console.error(`observe：账本里窗口 ${windowText(w)} 的同一样本有两个值，取较大的：${sampleText(metric, ts)} 保留 ${Math.max(had, value)}、丢掉 ${Math.min(had, value)}`);
        if (had > value) continue;
        w.lines.set(key, line);
        taken.set(key, value);
      }
      this.#index(w, [...taken]);
      w.payloadBytes += size;
    } else if (event.t === 'index') {
      this.#index(w, event.values.map(([id, offset, value]) => [id * SPAN + offset, value]));
      w.indexBytes += size;
    } else if (event.t === 'state') {
      this.dead += w.stateBytes;
      // 重叠的写者不知道标记 1 已发布或准备发布过：不让它的进度把 1 抹掉（intent 到 written 才清）。
      const published = w.published === 1 ? 1 : event.published, intent = w.intent === 1 && event.state !== 'written' ? 1 : event.intent ?? null;
      Object.assign(w, { state: event.state, published, intent, stateBytes: size });
      // 已释放的窗口又要写（补收清单、拒收）：重新算保留中，新标记也要过了保留期才算落盘。
      if (event.state !== 'written') w.lines ??= new Map();
      // 标记发布并核对完，清单就不再常驻，之后要用时按 manifestAt 从账本读回。
      if (event.state === 'written') w.manifest = null;
    } else this.dead += size;
  }

  #forget(w) {
    this.dead += w.metaBytes + w.manifestBytes + w.payloadBytes + w.indexBytes + w.stateBytes;
    this.garbage += 2 * w.n;
    this.windows.delete(windowKey(w));
    this.streams.get(streamKey(w))?.delete(w);
  }

  // 清单已匹配：清单不空，且清单里每一项都有收下的样本、值也对得上。清单以外的序列不推断。
  #matched(w, manifest) { return manifest.length > 0 && manifest.every(([series, ts, value]) => this.valueOf(w, series, ts) === value); }
  // 标记 1 可能已经发出去了：已按 1 发布，或记下了要按 1 发布（结果不确定也算）。
  #sent(w) { return w.published === 1 || w.intent === 1; }
  // 完整性结论：标记 1 可能已发出的就是完整（撤不回）；否则要清单已匹配、且从没拒收过。
  async #complete(w) {
    if (this.#sent(w)) return true;
    if (w.rejected) return false;
    const manifest = await this.#manifestOf(w);
    return manifest !== null && this.#matched(w, manifest);
  }

  // 目录按 (catalogKey, version) 绑定：同版本的内容（摘要）与生效起点 from 都必须一致；窗口归它起点所在的版本管
  // （按已绑定的 from），不许跨进下一版本的生效范围；新版本号要比已有的都大，from 不早于这个生产方已收窗口的终点。返回要不要新绑定。
  #checkCatalog(owner, { version, from, hash }, start, end) {
    const versions = this.catalogs.get(catalogKey(owner)) ?? new Map();
    const bound = versions.get(version);
    if (bound && (bound.hash !== hash || bound.from !== from))
      throw new ObserveError('conflict', `目录版本 ${version} 已绑定了别的内容或生效起点（from ${bound.from}），改目录要换新版本号`, { reason: 'catalog_conflict' });
    if (!bound) {
      const top = Math.max(0, ...versions.keys());
      if (version < top) throw new ObserveError('conflict', `目录版本只能递增：已有版本 ${top}，不收新的版本 ${version}`, { reason: 'catalog_conflict' });
      let latest = -Infinity;
      for (const w of this.windows.values()) if (w.producer === owner.producer && (!owner.node || w.node === owner.node)) latest = Math.max(latest, w.end);
      if (from < latest) throw new ObserveError('conflict', `新目录版本 ${version} 的生效起点 ${from} 早于已收窗口的终点 ${latest}`, { reason: 'catalog_conflict' });
    }
    for (const other of versions.values()) {
      if (other.version > version && other.from < end)
        throw new ObserveError('conflict', `窗口 [${start}, ${end}) 落进了目录版本 ${other.version} 的生效范围（从 ${other.from} 起），须按新版本上报`, { reason: 'catalog_conflict' });
    }
    return !bound;
  }

  // 判幂等与冲突后落账本。窗口区间、目录版本不一致或与别的窗口重叠，整份拒收；清单与先收的不同时保留先收的，算一次拒收；
  // 样本逐条按样本键判：同键同值是重放，同键异值是冲突（只拒这一条，保留先收的值），新键收下。
  // samples：[{ index, lines }]，一条样本展开的导入行；rejected：校验拒收的条数；manifest：[[序列键, 时间戳, 值]]，没带为 null。
  // 要写账本时须能写引擎（就绪、预算放行）且不在重放，否则整份不收、不落账本。
  accept({ producer, node, catalogNode, catalog, start, end, samples, rejected, manifest }) {
    return this.#run(async () => {
      if (this.stopped) throw new ObserveError('service_unavailable', 'observe 正在停用，稍后再报', { retryAfterMs: 10_000, reason: 'unavailable' });
      const owner = { producer, node: catalogNode };
      const bind = this.#checkCatalog(owner, catalog, start, end);
      const key = windowKey({ node, producer, start });
      let w = this.windows.get(key);
      if (w) {
        if (w.end !== end || w.version !== catalog.version)
          throw new ObserveError('conflict', `窗口起点 ${start} 已按 [${start}, ${w.end})、目录版本 ${w.version} 收过`);
      } else {
        for (const other of this.streams.get(streamKey({ node, producer })) ?? []) {
          if (other.start < end && start < other.end)
            throw new ObserveError('conflict', `窗口 [${start}, ${end}) 与已收的窗口 [${other.start}, ${other.end}) 重叠`);
        }
      }
      const added = [], conflicts = [];
      let accepted = 0, duplicates = 0;
      for (const { index, lines } of samples) {
        const states = lines.map(line => { const v = w && this.valueOf(w, seriesKey(line.metric), line.timestamps[0]); return v === undefined ? 'new' : v === line.values[0] ? 'same' : 'diff'; });
        if (states.every(s => s === 'new')) { added.push(...lines); accepted++; }
        else if (states.every(s => s === 'same')) duplicates++;
        else conflicts.push(index);
      }
      const hasManifest = w !== undefined && w.manifestAt !== null;
      const manifestConflict = manifest !== null && hasManifest && !this.#same(await this.#manifestOf(w), manifest);
      // 标记 1 可能发出之前的拒收（校验、冲突或清单不同）都记下，窗口就此不完整；之后再来的只拒那一条，窗口仍完整。
      const reject = (rejected > 0 || conflicts.length > 0 || manifestConflict) && !(w && this.#sent(w)) && !w?.rejected;
      const adopt = manifest !== null && !hasManifest;
      const meta = !w || reject || adopt;
      if (meta || added.length) {
        const gate = this.replaying ? { ok: false, reason: '正在把账本重放进引擎，全部试过一遍才收新样本', reasonCode: 'replaying' } : this.gate();
        if (!gate.ok) throw new ObserveError('service_unavailable', gate.reason, { retryAfterMs: 10_000, reason: gate.reasonCode ?? 'unavailable' });
        // 样本里头一回出现的序列先在账本里登记 ID（series），和用到它的事件同一次追加、排在前面；落盘之后才进内存的驻留表。
        // 清单不登记：清单项的序列有 ID 就记 ID，没有就记序列键。
        const fresh = new Map();
        for (const line of added) {
          const series = seriesKey(line.metric);
          if (!this.ids.has(series) && !fresh.has(series)) fresh.set(series, this.keys.length + fresh.size);
        }
        const entries = adopt ? this.#encode({ end }, manifest, series => this.ids.get(series) ?? fresh.get(series)) : null;
        const events = [];
        if (bind) events.push({ t: 'catalog', ...owner, version: catalog.version, from: catalog.from, hash: catalog.hash, metrics: catalog.metrics });
        for (const [key, id] of fresh) events.push({ t: 'series', id, key });
        if (!w || reject) events.push({ t: 'window', producer, node, start, end, version: catalog.version, rejected: reject || (w?.rejected ?? false), released: w ? w.lines === null : false });
        if (adopt) events.push({ t: 'manifest', producer, node, start, manifest: entries });
        if (added.length) events.push({ t: 'lines', producer, node, start, lines: added });
        // 新样本要先写样本；只改了元数据（新窗口、拒收、收下清单）的，标记要重发。
        const state = added.length ? 'accepted' : !w || w.state === 'written' ? 'marking' : w.state;
        if (!w || state !== w.state) events.push({ t: 'state', producer, node, start, state, published: w?.published ?? null, intent: w?.intent ?? null });
        await this.#append(events);
        if (!w) this.health.windows++;
        w = this.windows.get(key);
      }
      this.health.samples += accepted;
      this.health.duplicates += duplicates;
      this.health.conflicts += conflicts.length;
      return { record: w, accepted, duplicates, conflicts, manifestConflict };
    });
  }

  // 同窗重报的清单与先收的是否相同：都按（序列键、时间戳）排好，逐项精确比序列键、时间戳与值。
  #same(stored, manifest) {
    return stored.length === manifest.length && manifest.toSorted(byKey).every(([series, ts, value], i) => series === stored[i][0] && ts === stored[i][1] && value === stored[i][2]);
  }

  // 追加到账本：写满再 fsync，然后才落到内存。失败时把文件截回上一条已确认记录的边界，截好之前不再追加；这次不算收下。
  async #append(events) {
    const texts = events.map(event => JSON.stringify(event) + '\n'), buffer = Buffer.from(texts.join(''));
    if (this.torn) {
      await truncate(this.file, this.bytes);
      this.torn = false;
    }
    try {
      this.fd ??= await this.openFile(this.file, 'a');
      await writeAll(this.fd, buffer);
      await this.fd.sync();
    } catch (error) {
      this.torn = true;
      await this.fd?.close().catch(() => {});
      this.fd = null;
      await truncate(this.file, this.bytes).then(() => { this.torn = false; }, () => {});
      throw new ObserveError('storage_error', `账本写入失败，这次没有收下：${error.message}`, { effects: this.torn ? 'unknown' : 'none' });
    }
    let at = this.bytes;
    this.bytes += buffer.length;
    texts.forEach((text, i) => {
      const size = Buffer.byteLength(text);
      this.#apply(events[i], size, at);
      at += size;
    });
  }

  // 只留活的内容：格式行、活窗口的样本还引用着的序列 ID 与全部目录绑定；每个窗口的元数据、清单、已释放样本的键值（index）、
  // 还留着的样本（lines）。序列 ID 按原先后重编成 0..k-1（保序，各窗口那段键的升序不变），别的序列不再驻留，清单里引用它们的改记序列键。
  // 边生成边按块写进临时文件，不在内存里拼出整份账本；不常驻的清单从原账本按块顺序读出。写满并 fsync，核对长度对上才替换；
  // 对不上就删掉临时文件、保留原账本。目录在替换之前打开，打不开就不替换；改名一成功，内存里的字节边界、清单位置与序列 ID 当场切到新账本，
  // 之后目录同步或关闭失败只记下来。
  async #compact() {
    const live = new Set();
    for (const w of this.windows.values()) for (let i = 0; i < w.n; i++) live.add(Math.floor(this.arena[w.off + i] / SPAN));
    const kept = [...live].sort((x, y) => x - y), renumber = new Map(kept.map((id, i) => [id, i]));
    const idOf = series => renumber.get(this.ids.get(series)), rekey = key => renumber.get(Math.floor(key / SPAN)) * SPAN + key % SPAN;
    const sizes = [], tmp = this.file + '.tmp', handle = await this.openFile(tmp, 'w');
    const reader = [...this.windows.values()].some(w => w.manifestAt !== null && !w.manifest) ? await this.openFile(this.file, 'r') : null;
    let at = 0, chunk = [], pending = 0, block = { at: 0, buffer: Buffer.alloc(0) };
    const flush = async () => {
      await writeAll(handle, Buffer.from(chunk.join('')));
      chunk = [];
      pending = 0;
    };
    const push = async event => {
      const text = JSON.stringify(event) + '\n', size = Buffer.byteLength(text);
      chunk.push(text);
      at += size;
      if ((pending += size) >= CHUNK) await flush();
      return size;
    };
    // 原账本里 [from, from + length) 的文本：窗口按账本里的先后排，所以按块往后读，一块用完再读下一块。
    const copy = async (from, length) => {
      if (from < block.at || from + length > block.at + block.buffer.length) {
        const buffer = Buffer.alloc(Math.max(length, CHUNK)), { bytesRead } = await reader.read(buffer, 0, buffer.length, from);
        block = { at: from, buffer: buffer.subarray(0, bytesRead) };
      }
      return block.buffer.toString('utf8', from - block.at, from - block.at + length);
    };
    try {
      await push(FORMAT);
      for (const [id, old] of kept.entries()) await push({ t: 'series', id, key: this.keys[old] });
      for (const versions of this.catalogs.values()) for (const c of versions.values()) await push({ t: 'catalog', ...c });
      for (const w of this.windows.values()) {
        const { producer, node, start, end, version, rejected } = w;
        const size = { meta: await push({ t: 'window', producer, node, start, end, version, rejected, released: !w.lines }), manifestAt: null, manifest: 0, index: 0, payload: 0 };
        if (w.manifestAt !== null) {
          const manifest = w.manifest ?? this.#decode(w, JSON.parse(await copy(w.manifestAt, w.manifestBytes)).manifest);
          size.manifestAt = at;
          size.manifest = await push({ t: 'manifest', producer, node, start, manifest: this.#encode(w, manifest, idOf) });
        }
        const evicted = triples(this.arena, w.off, w.n, key => !w.lines?.has(key)).map(([id, offset, value]) => [renumber.get(id), offset, value]);
        if (evicted.length) size.index = await push({ t: 'index', producer, node, start, values: evicted });
        if (w.lines?.size) size.payload = await push({ t: 'lines', producer, node, start, lines: [...w.lines.values()] });
        size.state = await push({ t: 'state', producer, node, start, state: w.state, published: w.published, intent: w.intent });
        sizes.push([w, size]);
      }
      await flush();
      await handle.sync();
    } finally {
      await handle.close();
      await reader?.close();
    }
    const { size } = await stat(tmp);
    if (size !== at) {
      await rm(tmp, { force: true });
      throw new Error(`压缩的临时文件不完整：应有 ${at} 字节，实际 ${size} 字节，保留原账本`);
    }
    const dir = await this.openFile(this.dir, 'r');
    try {
      await this.fd?.close();
      this.fd = null;
      await rename(tmp, this.file);
    } catch (error) {
      await dir.close().catch(() => {});
      throw error;
    }
    this.bytes = at;
    this.dead = 0;
    this.torn = false;
    for (const [w, size] of sizes) Object.assign(w, { metaBytes: size.meta, manifestAt: size.manifestAt, manifestBytes: size.manifest, indexBytes: size.index, payloadBytes: size.payload, stateBytes: size.state });
    this.keys = kept.map(old => this.keys[old]);
    this.ids = new Map(this.keys.map((key, id) => [key, id]));
    for (const w of this.windows.values()) {
      for (let i = 0; i < w.n; i++) this.arena[w.off + i] = rekey(this.arena[w.off + i]);
      if (w.lines) w.lines = new Map([...w.lines].map(([key, line]) => [rekey(key), line]));
    }
    try { await dir.sync(); } catch (error) { console.error(`observe：压缩后同步账本目录失败（新账本已换上）：${error.message}`); }
    try { await dir.close(); } catch (error) { console.error(`observe：压缩后关闭账本目录失败（新账本已换上）：${error.message}`); }
  }

  // 新收的样本当场试写一次，回执要的 written 与 complete 在同一个执行器任务里读出。写不进就留在账本里，由定时补写。
  // written：引擎此刻就绪，且窗口在这一代引擎核对过（引擎停了或刚重启时，里面的可能已经丢了，要等重放）。待核对的趁重报再试一次，不等退避。
  writeNow(w) {
    return this.#run(async () => {
      await this.#attempt(w);
      // 算完整性可能要读盘：引擎是否就绪、是哪一代，在这最后一次等待之后才取。
      const complete = await this.#complete(w), target = this.#target();
      return { written: target !== null && this.#confirmed(w, target.generation), complete };
    });
  }

  // 核对失败：记下原因与下一次重试的时刻，写日志带上窗口。同一窗口接着以同样的原因失败就不再记日志，原因变了、或写成过之后又失败才记。
  #failed(w, reason) {
    const at = this.clock.now(), count = (w.failure?.count ?? 0) + 1;
    if (w.failure?.reason !== reason) console.error(`observe：窗口没写成或没核对过，留在账本里待重试（${windowText(w)}）：${reason}`);
    w.failure = { reason, at, count, retryAt: at + Math.min(RETRY_MS * 2 ** (count - 1), RETRY_MAX_MS) };
  }

  #setState(w, changes) {
    const next = { state: w.state, published: w.published, intent: w.intent, ...changes };
    if (next.state === w.state && next.published === w.published && next.intent === w.intent) return;
    return this.#append([{ t: 'state', producer: w.producer, node: w.node, start: w.start, ...next }]);
  }

  // 这一次写入打到的引擎：任务开头取定进程（端口与凭据）和代次，写完每一步都核对还是它，换了代这次就作废。
  #target() {
    const status = this.engine.status(), access = this.engine.access();
    return status.state === 'ready' && access ? { access, generation: status.generation } : null;
  }
  #current(target) {
    const status = this.engine.status();
    return status.state === 'ready' && status.generation === target.generation;
  }
  #still(target) { if (!this.#current(target)) throw new Error('引擎在写入途中重启了，这次的核对作废'); }

  // 在执行器里试一个窗口：done 核对过了；failed 试过、没成，已记下原因；skipped 没试成（停用、正在重放、预算不放行、引擎没就绪或途中换代），不算试过。
  async #attempt(w, replay = false) {
    if (this.stopped || (!replay && this.replaying) || !this.gate().ok) return 'skipped';
    const target = this.#target();
    if (!target) return 'skipped';
    if (this.#confirmed(w, target.generation)) return 'done';
    try { await this.#advance(w, target); }
    catch (error) {
      if (!this.#current(target) || !this.gate().ok) return 'skipped';
      this.#failed(w, error.message);
      return 'failed';
    }
    w.failure = null;
    return 'done';
  }

  // 把一个待核对的窗口往前推到 written，做不到就抛错。
  // 样本：没在本代引擎核对过（accepted，或核对时的代次不是现在这代），就写留着的样本、刷新并逐项读回核对（→ verified，记下代次）。
  // 标记：先把「准备发布，值为 v」记进账本，再单独写、单独核对（→ written，记下发布的值）。以前的代次写过的也重写一遍。
  async #advance(w, target) {
    if (w.state === 'accepted' || w.verifiedGen !== target.generation) {
      if (w.lines?.size) {
        await this.writer.write([...w.lines.values()], w, target.access);
        this.#still(target);
      }
      if (w.state === 'accepted') await this.#setState(w, { state: 'verified' });
      w.verifiedGen = target.generation;
    }
    const value = await this.#complete(w) ? 1 : 0;
    await this.#setState(w, { intent: value });
    await this.writer.write([marker(w, value)], w, target.access);
    this.#still(target);
    await this.#setState(w, { state: 'written', published: value, intent: null });
    w.markedGen = target.generation;
    w.writtenAt = this.healthy;
  }

  // 引擎每次就绪（含本代第一次）：在通知里当场关掉普通写入资格（新上报与普通补写），再在执行器里取本轮名单（#replay），
  // 全部重放一遍。队列里已经排着的普通任务执行时见资格已关就让出，等首轮试完、资格重开后再补写。
  // 通知到达时正在追加的窗口还没进内存：名单排在它后面取，等它落定，所以也在名单里。
  onEngineRestart() {
    this.last = { ...this.engine.status(), at: this.clock.now() };
    this.replaying = { todo: new Set(this.unverified()), failed: 0, settling: true };
    return this.#job(this.#replay());
  }

  // 首轮：逐个窗口排进执行器重写，每个试一次，成不成都从名单里去掉；没试成（skipped）的留着，下一次定时检查接着试。
  // 名单空了就重开入库，没成的仍是待核对，转给补写。每个窗口自己核对完才改成 written，收尾只清掉重放标志。
  async #replay() {
    const run = this.replaying;
    if (!run || run.running) return;
    run.running = true;
    try {
      // 本轮名单在执行器里重取：已经开始的追加都落定了，在途的窗口也进名单。
      if (run.settling) {
        run.todo = await this.#run(() => new Set(this.unverified()));
        run.settling = false;
      }
      for (const w of [...run.todo]) {
        const result = await this.#run(() => (this.replaying === run ? this.#attempt(w, true) : 'skipped'));
        if (result === 'skipped') return;
        run.todo.delete(w);
        if (result === 'done') this.health.replayed++; else run.failed++;
      }
      // 都试过了：重开写入资格，接着补写让出的。
      const reopened = await this.#run(() => {
        if (this.replaying !== run || run.todo.size) return false;
        this.replaying = null;
        this.last = { ...this.engine.status(), at: this.clock.now() };
        return true;
      });
      if (reopened) await this.#drain();
    } finally { run.running = false; }
  }

  // 补写一轮：到了重试时刻的待核对窗口各试一次，失败次数少的在前（没试过的最先）。坏的跳过、接着试后面的，失败满 ROUND_FAILURES 个就收手。
  // 每个窗口单独排进执行器，新上报插得进来。
  async #drain() {
    if (this.draining || this.replaying) return;
    this.draining = true;
    try {
      const now = this.clock.now(), tries = w => w.failure?.count ?? 0;
      const due = this.unverified().filter(w => !(w.failure?.retryAt > now)).sort((a, b) => tries(a) - tries(b) || a.start - b.start);
      let failed = 0;
      for (const w of due) {
        const result = await this.#run(() => this.#attempt(w));
        if (result === 'skipped' || (result === 'failed' && ++failed >= ROUND_FAILURES)) break;
      }
    } finally { this.draining = false; }
  }

  // 定时：累计引擎健康运行时长（同一代引擎前后两次都就绪、且不在重放，才计这一段），补写、续重放、淘汰，
  // 已淘汰的字节够多就压缩。淘汰与压缩不看磁盘预算，暂停入库时照样回收。
  tick() { return this.stopped ? undefined : this.#job(this.#tick()); }
  async #tick() {
    const status = this.engine.status(), now = this.clock.now(), last = this.last;
    if (!this.replaying && status.state === 'ready' && last?.state === 'ready' && last.generation === status.generation) this.healthy += now - last.at;
    this.last = { ...status, at: now };
    if (this.replaying) await this.#replay(); else await this.#drain();
    await this.#run(async () => {
      if (this.stopped) return;
      const { generation } = this.engine.status();
      for (const w of [...this.windows.values()]) {
        if (w.lines && this.#confirmed(w, generation) && !this.replaying && this.healthy - w.writtenAt >= this.retainMs) {
          w.lines = null;
          this.dead += w.payloadBytes;
          w.payloadBytes = 0;
        }
        if (!w.lines && w.end < now - this.backfillMs) this.#forget(w);
      }
      if (this.garbage > this.used / 2 && this.arena.length > ARENA_MIN) this.#repack(0);
      if (this.dead > this.bytes / 2 || this.dead > DEAD_MAX) {
        await this.#compact().catch(error => console.error(`observe：压缩账本失败：${error.message}`));
      }
    });
  }
}
