// observe 的持久账本与重放：上报的样本先判幂等与冲突、落盘（fsync）之后才回执「已接收」，写进引擎并读回核对后记「已写入」。
// 每个窗口的进度显式记在账本里（STATES）：已接收（样本待写）→ 样本已核对 → 标记待写 → 已写（标记已核对）。
// 引擎写入成功不等于落盘（内存缓冲按 -inmemoryDataFlushInterval 落盘），所以样本再按引擎健康运行时长保留一段；
// 每一代模块打开账本时、以及引擎每次重新就绪时，先暂停新入库，把保留着的全部重放一遍，成功后才恢复入库并从这一刻重新计保留期。
// 释放样本之后，各样本键的值仍按墙钟保留到补报期限，期限内的重报照样判幂等或冲突，过期的窗口不再收。
// 追加、重放、补写、改状态、淘汰与压缩都在同一个串行执行器里（#run），一次只有一件在改账本与窗口状态。
//
// 不变量（随机交错测试 test/plugins/observe/interleave.test.mjs 逐步核对）：
// 1. 引擎里某窗口的标记为 1 ⇒ 该窗口清单里的每个样本都在引擎里，值等于账本里先到的那个值。
//    做法：标记只在本代引擎核对过样本之后发；核对绑定引擎代次（样本 verifiedGen、标记 markedGen），一次写入只打到任务开头取定的那个引擎进程，
//    途中换代就作废；冲突按先到者胜，已存的值不改。
// 2. 回执为 written 时，回执里的 complete 等于引擎里的标记。做法：written 与 complete 在执行器里同一次读出。
// 3. 故障停止后，每个已接收的窗口经有限次补写或重放都到 written。做法：没到 written 的都在补写或重放名单里，
//    失败只留在原地等下次，不会被跳过；重放名单清空才收尾。
// 4. 已回执 written 的样本，之后任何强杀重启都还查得到。做法：样本按引擎健康运行时长保留，每次重新就绪全量重放。
// 发标记前先把「准备发布，值为 v」记进账本（intent）：写入结果不确定时按记下的值续写；intent 或已发布的值是 1 时，
// 窗口就算完整，之后的冲突只拒那一条，不再改成 0（引擎同一毫秒留最大值，降不下来）。
import { createHash } from 'node:crypto';
import { mkdir, open as openFile, readFile, rename, rm, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { realClock } from './clock.mjs';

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
// 已淘汰的字节超过账本的一半，或超过这个数，就压缩。
const DEAD_MAX = 4 * 2 ** 20;

export class ObserveError extends Error {
  // reason：健康计数里的拒收原因，不写就用 code。
  constructor(code, message, { effects = 'none', retryAfterMs, reason } = {}) {
    super(message);
    Object.assign(this, { code, effects, retryAfterMs, reason });
  }
}

// 样本键：导入行的序列（指标名加全部标签，含 producer、node）与时间戳。计数器与直方图桶的时间戳是窗口终点，
// 窗口不重叠，所以同一窗口里它就是（node、producer、序列、区间起点）；读数的时间戳是 observedAt。
export const sampleKey = line => createHash('sha256')
  .update(JSON.stringify([Object.entries(line.metric).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), line.timestamps[0]]))
  .digest('hex').slice(0, 16);
const windowKey = ({ node, producer, start }) => JSON.stringify([node, producer, start]);
const streamKey = ({ node, producer }) => JSON.stringify([node, producer]);
const marker = (w, value) => ({ metric: { __name__: COMPLETE, producer: w.producer, node: w.node }, values: [value], timestamps: [w.end] });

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
    this.catalogs = new Map(); // producer → Map(version → { version, from, hash, metrics })
    this.windows = new Map(); // windowKey → 窗口
    this.streams = new Map(); // streamKey → Set(窗口)
    this.healthy = 0; // 本代模块里引擎健康运行（就绪且不在重放）的累计毫秒
    this.replaying = null; // 重放中：{ todo: Set(本轮要重放的窗口), failed }
    this.bytes = 0; // 账本里已确认的字节数（最后一条完整记录的边界）
    this.dead = 0; // 其中已淘汰、压缩时会去掉的字节数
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
    const end = buffer.lastIndexOf(0x0a) + 1;
    if (end < buffer.length) {
      await truncate(this.file, end);
      console.error(`observe：账本末尾有 ${buffer.length - end} 字节的残行，已截掉`);
    }
    this.bytes = end;
    for (let offset = 0; offset < end;) {
      const next = buffer.indexOf(0x0a, offset) + 1;
      const raw = buffer.subarray(offset, next);
      offset = next;
      let event;
      try { event = JSON.parse(raw.toString('utf8')); } catch { this.dead += raw.length; continue; }
      this.#apply(event, raw.length);
    }
    this.replaying = { todo: this.#retained(), failed: 0 };
  }

  start() {
    const loop = () => { this.timer = this.clock.setTimeout(() => { if (!this.stopped) { this.tick(); loop(); } }, this.tickMs); };
    this.last = { ...this.engine.status(), at: this.clock.now() };
    loop();
  }

  async stop() {
    this.stopped = true;
    this.clock.clearTimeout(this.timer);
    await this.#run(() => this.fd?.close());
    this.fd = null;
  }

  status() {
    const all = [...this.windows.values()];
    return { windows: all.length, retained: all.filter(w => w.lines).length, pending: all.filter(w => w.state !== 'written').length,
      replaying: this.replaying ? { left: this.replaying.todo.size, failed: this.replaying.failed } : null,
      healthyMs: this.healthy, bytes: this.bytes, deadBytes: this.dead };
  }

  // 要重放的：还留着样本的，和还没到 written 的。
  #retained() { return new Set([...this.windows.values()].filter(w => w.lines || w.state !== 'written')); }

  #bind({ producer, version, from, hash, metrics }) {
    let versions = this.catalogs.get(producer);
    if (!versions) this.catalogs.set(producer, versions = new Map());
    versions.set(version, { version, from, hash, metrics });
  }

  // 账本里的一条事件落到内存：size 是它在文件里的字节数，被后来者取代或淘汰时计入 dead。
  #apply(event, size) {
    if (event.t === 'catalog') return this.#bind(event);
    const key = windowKey(event);
    let w = this.windows.get(key);
    if (event.t === 'window') {
      if (w) this.dead += w.metaBytes;
      else {
        // 没有进度记录的窗口（不该有）按最保守的 accepted 处理：样本与标记都重写。
        // lines：保留期内的样本（没有样本、标记仍待写或待重放的窗口是空表），已释放为 null（只留 values 作索引）。
        // 「已释放」显式记在窗口元数据（released）里，压缩写出、读回照用：已释放的不进重放名单，不算保留中。
        w = { values: new Map(), lines: event.released ? null : new Map(), state: 'accepted', published: null, intent: null, verifiedGen: null, markedGen: null, writtenAt: this.healthy, payloadBytes: 0, indexBytes: 0, stateBytes: 0 };
        this.windows.set(key, w);
        let stream = this.streams.get(streamKey(event));
        if (!stream) this.streams.set(streamKey(event), stream = new Set());
        stream.add(w);
      }
      const { producer, node, start, end, version, manifest, rejected } = event;
      return Object.assign(w, { producer, node, start, end, version, manifest, rejected, metaBytes: size });
    }
    if (!w) return void (this.dead += size);
    if (event.t === 'lines') {
      w.lines ??= new Map();
      for (const line of event.lines) {
        const k = sampleKey(line);
        w.values.set(k, line.values[0]);
        w.lines.set(k, line);
      }
      w.payloadBytes += size;
    } else if (event.t === 'index') {
      for (const [k, value] of Object.entries(event.values)) w.values.set(k, value);
      w.indexBytes += size;
    } else if (event.t === 'state') {
      this.dead += w.stateBytes;
      Object.assign(w, { state: event.state, published: event.published, intent: event.intent ?? null, stateBytes: size });
    } else this.dead += size;
  }

  #forget(w) {
    this.dead += w.metaBytes + w.payloadBytes + w.indexBytes + w.stateBytes;
    this.windows.delete(windowKey(w));
    this.streams.get(streamKey(w))?.delete(w);
  }

  // 清单已匹配：清单不空，且清单里每一项都有收下的样本、值也对得上。清单以外的序列不推断。
  #matched(w) { return w.manifest?.length > 0 && w.manifest.every(([k, value]) => w.values.get(k) === value); }
  // 标记 1 可能已经发出去了：已按 1 发布，或记下了要按 1 发布（结果不确定也算）。
  #sent(w) { return w.published === 1 || w.intent === 1; }
  // 完整性结论：标记 1 可能已发出的就是完整（撤不回）；否则要清单已匹配、且从没拒收过。
  #complete(w) { return this.#sent(w) || (!w.rejected && this.#matched(w)); }

  // 目录按 (producer, version) 绑定：同版本的内容（摘要）与生效起点 from 都必须一致；窗口归它起点所在的版本管
  // （按已绑定的 from），不许跨进下一版本的生效范围；新版本号要比已有的都大，from 不早于这个生产方已收窗口的终点。返回要不要新绑定。
  #checkCatalog(producer, { version, from, hash }, start, end) {
    const versions = this.catalogs.get(producer) ?? new Map();
    const bound = versions.get(version);
    if (bound && (bound.hash !== hash || bound.from !== from))
      throw new ObserveError('conflict', `目录版本 ${version} 已绑定了别的内容或生效起点（from ${bound.from}），改目录要换新版本号`, { reason: 'catalog_conflict' });
    if (!bound) {
      const top = Math.max(0, ...versions.keys());
      if (version < top) throw new ObserveError('conflict', `目录版本只能递增：已有版本 ${top}，不收新的版本 ${version}`, { reason: 'catalog_conflict' });
      let latest = -Infinity;
      for (const w of this.windows.values()) if (w.producer === producer) latest = Math.max(latest, w.end);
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
  // samples：[{ index, lines }]，一条样本展开的导入行；rejected：校验拒收的条数；manifest：[[样本键, 值]]，没带为 null。
  // 要写账本时须能写引擎（就绪、预算放行）且不在重放，否则整份不收、不落账本。
  accept({ producer, node, catalog, start, end, samples, rejected, manifest }) {
    return this.#run(async () => {
      const bind = this.#checkCatalog(producer, catalog, start, end);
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
        const states = lines.map(line => { const v = w?.values.get(sampleKey(line)); return v === undefined ? 'new' : v === line.values[0] ? 'same' : 'diff'; });
        if (states.every(s => s === 'new')) { added.push(...lines); accepted++; }
        else if (states.every(s => s === 'same')) duplicates++;
        else conflicts.push(index);
      }
      const manifestConflict = manifest !== null && w?.manifest != null && JSON.stringify(manifest) !== JSON.stringify(w.manifest);
      // 标记 1 可能发出之前的拒收（校验、冲突或清单不同）都记下，窗口就此不完整；之后再来的只拒那一条，窗口仍完整。
      const reject = (rejected > 0 || conflicts.length > 0 || manifestConflict) && !(w && this.#sent(w)) && !w?.rejected;
      const adopt = manifest !== null && !w?.manifest;
      const meta = !w || reject || adopt;
      if (meta || added.length) {
        const gate = this.replaying ? { ok: false, reason: '正在把账本重放进引擎，重放完才收新样本', reasonCode: 'replaying' } : this.gate();
        if (!gate.ok) throw new ObserveError('service_unavailable', gate.reason, { retryAfterMs: 10_000, reason: gate.reasonCode ?? 'unavailable' });
        const events = [];
        if (bind) events.push({ t: 'catalog', producer, version: catalog.version, from: catalog.from, hash: catalog.hash, metrics: catalog.metrics });
        if (meta) events.push({ t: 'window', producer, node, start, end, version: catalog.version, manifest: adopt ? manifest : w?.manifest ?? null, rejected: reject || (w?.rejected ?? false), released: w ? w.lines === null : false });
        if (added.length) events.push({ t: 'lines', producer, node, start, lines: added });
        // 新样本要先写样本；只改了元数据（新窗口、拒收、收下清单）的，标记要重发。
        const state = added.length ? 'accepted' : !w || w.state === 'written' ? 'marking' : w.state;
        if (!w || state !== w.state) events.push({ t: 'state', producer, node, start, state, published: w?.published ?? null, intent: w?.intent ?? null });
        const sizes = await this.#append(events);
        events.forEach((event, i) => this.#apply(event, sizes[i]));
        if (!w) this.health.windows++;
        w = this.windows.get(key);
      }
      this.health.samples += accepted;
      this.health.duplicates += duplicates;
      this.health.conflicts += conflicts.length;
      return { record: w, accepted, duplicates, conflicts, manifestConflict };
    });
  }

  // 追加到账本：写满再 fsync。失败时把文件截回上一条已确认记录的边界，截好之前不再追加；这次不算收下。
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
    this.bytes += buffer.length;
    return texts.map(text => Buffer.byteLength(text));
  }

  // 只留活的内容：全部目录绑定；每个窗口的元数据、已释放样本的键值（index）、还留着的样本（lines）。
  // 先写临时文件、写满并 fsync，核对长度对上才改名替换；对不上就删掉临时文件、保留原账本。
  async #compact() {
    const texts = [], sizes = [];
    const push = event => { const text = JSON.stringify(event) + '\n'; texts.push(text); return Buffer.byteLength(text); };
    for (const [producer, versions] of this.catalogs) for (const c of versions.values()) push({ t: 'catalog', producer, ...c });
    for (const w of this.windows.values()) {
      const { producer, node, start, end, version, manifest, rejected } = w;
      const size = { meta: push({ t: 'window', producer, node, start, end, version, manifest, rejected, released: !w.lines }), index: 0, payload: 0 };
      const evicted = [...w.values].filter(([k]) => !w.lines?.has(k));
      if (evicted.length) size.index = push({ t: 'index', producer, node, start, values: Object.fromEntries(evicted) });
      if (w.lines?.size) size.payload = push({ t: 'lines', producer, node, start, lines: [...w.lines.values()] });
      size.state = push({ t: 'state', producer, node, start, state: w.state, published: w.published, intent: w.intent });
      sizes.push([w, size]);
    }
    const buffer = Buffer.from(texts.join('')), tmp = this.file + '.tmp';
    const handle = await this.openFile(tmp, 'w');
    try { await writeAll(handle, buffer); await handle.sync(); } finally { await handle.close(); }
    const { size } = await stat(tmp);
    if (size !== buffer.length) {
      await rm(tmp, { force: true });
      throw new Error(`压缩的临时文件不完整：应有 ${buffer.length} 字节，实际 ${size} 字节，保留原账本`);
    }
    await this.fd?.close();
    this.fd = null;
    await rename(tmp, this.file);
    const dir = await openFile(this.dir, 'r');
    try { await dir.sync(); } catch { /* 有的平台不许 fsync 目录 */ } finally { await dir.close(); }
    this.bytes = buffer.length;
    this.dead = 0;
    this.torn = false;
    for (const [w, size] of sizes) Object.assign(w, { metaBytes: size.meta, indexBytes: size.index, payloadBytes: size.payload, stateBytes: size.state });
  }

  // 新收的样本当场试写一次，回执要的 written 与 complete 在同一个执行器任务里读出。写不进就留在账本里，由定时补写。
  // written：到了 written，引擎此刻就绪，且还在保留期里的窗口的标记是在这一代引擎核对过的（引擎停了或刚重启时，
  // 里面的可能已经丢了，要等重放）；已释放的窗口早已落盘。
  writeNow(w) {
    return this.#run(async () => {
      if (w.state !== 'written') await this.#advance(w).catch(error => this.#failed(error));
      const target = this.#target();
      return { written: w.state === 'written' && target !== null && (!w.lines || w.markedGen === target.generation), complete: this.#complete(w) };
    });
  }

  #failed(error) { console.error(`observe：窗口写入引擎失败，留在账本里待重写：${error.message}`); }

  #setState(w, changes) {
    const next = { state: w.state, published: w.published, intent: w.intent, ...changes };
    if (next.state === w.state && next.published === w.published && next.intent === w.intent) return;
    const event = { t: 'state', producer: w.producer, node: w.node, start: w.start, ...next };
    return this.#append([event]).then(([size]) => this.#apply(event, size));
  }

  // 这一次写入打到的引擎：任务开头取定进程（端口与凭据）和代次，写完每一步都核对还是它，换了代这次就作废。
  #target() {
    const status = this.engine.status(), access = this.engine.access();
    return status.state === 'ready' && access ? { access, generation: status.generation } : null;
  }
  #still(target) {
    const status = this.engine.status();
    if (status.state !== 'ready' || status.generation !== target.generation) throw new Error('引擎在写入途中重启了，这次的核对作废');
  }

  // 在执行器里把一个窗口往前推到 written，做到了回答 true。先在这里重新查资格：补写不和重放抢，要预算放行、引擎就绪。
  // 样本：没在本代引擎核对过（accepted，或核对时的代次不是现在这代），就写留着的样本、刷新并逐项读回核对（→ verified，记下代次）。
  // 标记：先把「准备发布，值为 v」记进账本，再单独写、单独核对（→ written，记下发布的值）。rewrite：重放，已写过的也重写一遍。
  async #advance(w, rewrite = false) {
    if ((!rewrite && this.replaying) || !this.gate().ok) return false;
    const target = this.#target();
    if (!target) return false;
    if (rewrite || w.state === 'accepted' || w.verifiedGen !== target.generation) {
      if (w.lines?.size) {
        await this.writer.write([...w.lines.values()], w, target.access);
        this.#still(target);
      }
      if (w.state === 'accepted') await this.#setState(w, { state: 'verified' });
      w.verifiedGen = target.generation;
    }
    if (rewrite || w.state !== 'written') {
      const value = this.#complete(w) ? 1 : 0;
      await this.#setState(w, { intent: value });
      await this.writer.write([marker(w, value)], w, target.access);
      this.#still(target);
      w.markedGen = target.generation;
      await this.#setState(w, { state: 'written', published: value, intent: null });
    }
    w.writtenAt = this.healthy;
    return true;
  }

  // 引擎每次就绪（含本代第一次）：在通知里当场关掉普通写入资格（新上报与普通补写），再在执行器里取本轮名单（#replay），
  // 全部重放一遍。队列里已经排着的普通任务执行时见资格已关就让出，等本代重放成功、资格重开后再补写。
  // 通知到达时正在追加的窗口还没进内存：名单排在它后面取，等它落定，所以也在名单里。
  onEngineRestart() {
    this.last = { ...this.engine.status(), at: this.clock.now() };
    this.replaying = { todo: this.#retained(), failed: 0, settling: true };
    return this.#replay();
  }

  // 逐个窗口排进执行器重写；每个窗口自己核对完才改成 written，收尾只清掉重放标志，不替没核对过的窗口改状态。
  async #replay() {
    const run = this.replaying;
    if (!run || run.running) return;
    run.running = true;
    try {
      // 本轮名单在执行器里重取：已经开始的追加都落定了，在途的窗口也进名单。
      if (run.settling) {
        run.todo = await this.#run(() => this.#retained());
        run.settling = false;
      }
      run.failed = 0;
      for (const w of [...run.todo]) {
        if (this.replaying !== run || !this.gate().ok) return;
        const ok = await this.#run(() => this.replaying === run && this.#advance(w, true)).then(done => done, error => {
          console.error(`observe：重放窗口失败，保留待下次重放：${error.message}`);
          return false;
        });
        if (ok) { run.todo.delete(w); this.health.replayed++; } else run.failed++;
      }
      // 全部重放成功：重开写入资格，接着补写让出的；各窗口的保留期已在核对时从这一刻重新算。
      const reopened = await this.#run(() => {
        if (this.replaying !== run || run.todo.size) return false;
        this.replaying = null;
        this.last = { ...this.engine.status(), at: this.clock.now() };
        return true;
      });
      if (reopened) await this.#drain();
    } finally { run.running = false; }
  }

  async #drain() {
    if (this.draining || this.replaying) return;
    this.draining = true;
    try {
      const pending = [...this.windows.values()].filter(w => w.state !== 'written').sort((a, b) => a.start - b.start);
      for (const w of pending) {
        if (this.replaying || !this.gate().ok) break;
        if (!await this.#run(() => this.#advance(w)).catch(error => { this.#failed(error); return false; })) break;
      }
    } finally { this.draining = false; }
  }

  // 定时：累计引擎健康运行时长（同一代引擎前后两次都就绪、且不在重放，才计这一段），补写、续重放、淘汰，
  // 已淘汰的字节够多就压缩。淘汰与压缩不看磁盘预算，暂停入库时照样回收。
  async tick() {
    const status = this.engine.status(), now = this.clock.now(), last = this.last;
    if (!this.replaying && status.state === 'ready' && last?.state === 'ready' && last.generation === status.generation) this.healthy += now - last.at;
    this.last = { ...status, at: now };
    if (this.replaying) await this.#replay(); else await this.#drain();
    await this.#run(async () => {
      for (const w of [...this.windows.values()]) {
        if (w.lines && w.state === 'written' && !this.replaying && this.healthy - w.writtenAt >= this.retainMs) {
          w.lines = null;
          this.dead += w.payloadBytes;
          w.payloadBytes = 0;
        }
        if (!w.lines && w.state === 'written' && w.end < now - this.backfillMs) this.#forget(w);
      }
      if (this.dead > this.bytes / 2 || this.dead > DEAD_MAX) {
        await this.#compact().catch(error => console.error(`observe：压缩账本失败：${error.message}`));
      }
    });
  }
}
