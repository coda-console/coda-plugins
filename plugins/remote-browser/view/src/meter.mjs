// 慢在哪：操作到画面、网络往返、浏览器出图、本机显示各多少毫秒，每秒几帧、多少流量。只用页面自己的时钟。
const KEPT = 15;           // 每项取最近这么多次的中位数
const SECOND = 1000;

// 过去一秒里的几个数，过了的一添新的就扔。
export class Lately {
  #list = [];
  add(at, value) { this.#list.push([at, value]); this.#trim(at); }
  #trim(now) { while (this.#list.length && this.#list[0][0] <= now - SECOND) this.#list.shift(); }
  get kept() { return this.#list.length; }
  // 到 `now` 还算数的那些。
  at(now) { this.#trim(now); return this.#list.map(([, value]) => value); }
}

export class Meter {
  #clock; #sent = new Map(); #recent; #draws; #bytes; #last = null;
  constructor(clock = () => performance.now()) { this.#clock = clock; this.reset(); }
  reset() {
    this.#sent.clear();
    this.#recent = { operation: [], trip: [], browser: [], local: [] };
    this.#draws = new Lately();
    this.#bytes = new Lately();
    this.#last = null;
  }

  add(name, ms) {
    const recent = this.#recent[name];
    recent.push(ms);
    if (recent.length > KEPT) recent.shift();
  }
  // 发出了第 `seq` 批输入，里面的操作是这些时刻做的。
  sent(seq, times) { if (times.length) this.#sent.set(seq, times); }
  // 弹窗等人答：开着时发的不算慢。
  forget() { this.#sent.clear(); }
  got(size) { this.#bytes.add(this.#clock(), size); }
  // 画出了一帧，回答 { local, operations }：收齐到画出，和它头一次带上的每个操作从做到现在。
  drew({ at, first, input, browser, quality, scale }) {
    const now = this.#clock(), local = now - at, operations = [];
    this.#last = { quality, scale };
    this.#draws.add(now, 1);
    this.add('local', local);
    if (input) this.add('browser', browser);
    for (const [seq, times] of this.#sent) if (seq <= input) {
      this.#sent.delete(seq);
      if (seq >= first) operations.push(...times.map(time => now - time));
    }
    for (const ms of operations) this.add('operation', ms);
    return { local, operations };
  }

  middle(name) { return this.#recent[name].toSorted((a, b) => a - b)[this.#recent[name].length >> 1] ?? null; }
  // 每秒几帧、多少字节，按过去一秒；`quality`、`scale` 是画着的那一张的，全尺寸的 `scale` 是 0。
  get numbers() {
    const now = this.#clock();
    return { ...Object.fromEntries(Object.keys(this.#recent).map(name => [name, this.middle(name)])), fps: this.#draws.at(now).length, bytes: this.#bytes.at(now).reduce((sum, size) => sum + size, 0), ...this.#last };
  }
}
