// 一次连接的各项数字，结束时成一行日志。只有数字与档位：没有网址、标题、文字、设备名和人名。
// 每项按两位有效数字归堆，连多久都不占多少内存。
class Heap {
  #counts = new Map(); #total = 0; most = 0;
  add(ms) {
    const value = ms > 0 ? Number(ms.toPrecision(2)) : 0;
    this.#counts.set(value, (this.#counts.get(value) ?? 0) + 1);
    this.#total++;
    this.most = Math.max(this.most, value);
  }
  at(share) {
    let left = Math.ceil(this.#total * share);
    for (const [value, count] of [...this.#counts].sort(([a], [b]) => a - b)) if ((left -= count) <= 0) return value;
    return null;
  }
  get summary() { return { p50: this.at(0.5), p95: this.at(0.95) }; }
}
const PAUSE = 300;         // 两帧隔这么久以上，中间算停着，不算进帧率

export class Tally {
  // operation 操作到画面，trip 网络往返，browser 浏览器出图，local 本机显示（收齐到画出），gap 动着时相邻两帧隔多久，load 网页加载。
  #heaps = { operation: new Heap(), trip: new Heap(), browser: new Heap(), local: new Heap(), gap: new Heap(), load: new Heap() };
  #levels = {}; #sent = 0; #dropped = 0; #bytes = 0; #castAt = 0; #moved = 0; #moving = 0; #waiting = null; #stall = 0;

  add(name, ms) { this.#heaps[name].add(ms); }
  // `more`：后面还有几段，整张发完才算一帧。
  sent({ level, still, bytes, more }, now) {
    this.#bytes += bytes;
    this.#waiting ??= now;
    if (more) return;
    this.#sent++;
    this.#levels[level] = (this.#levels[level] ?? 0) + 1;
    if (still) return;
    if (now - this.#castAt < PAUSE) { this.#moved++; this.#moving += now - this.#castAt; this.add('gap', now - this.#castAt); }
    this.#castAt = now;
  }
  dropped() { this.#dropped++; }
  // 画出了新的一帧；`left` 是还有没有没画的。
  shown(left, now) {
    this.#stalled(now);
    this.#waiting = left ? now : null;
  }
  #stalled(now) { if (this.#waiting !== null) this.#stall = Math.max(this.#stall, now - this.#waiting); }

  summary(now) {
    this.#stalled(now);
    const { load, ...rest } = this.#heaps;
    return {
      ...Object.fromEntries(Object.entries(rest).map(([name, heap]) => [name, heap.summary])),
      fps: this.#moving ? Math.round(this.#moved / this.#moving * 1000) : null,
      sent: this.#sent, dropped: this.#dropped, levels: this.#levels,
      // 有帧没画出来的最长一段，或等得最久的一次操作。
      stall: Math.max(this.#stall, rest.operation.most),
      bytes: this.#bytes, load: load.at(0.5),
    };
  }
}
