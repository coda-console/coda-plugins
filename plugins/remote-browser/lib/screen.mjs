// 画面的节奏：哪一帧发、什么时候补清晰图、用多高的画质。只管决定，取画面与发送由外面给。
//   source: { start({ quality, nth, full }), stop(), shot(quality) → Promise<Buffer> }
//   send(帧号, 是否清晰图, JPEG)
const REST = 300;          // 这么久没有变化算停下来，补一张清晰图
const LONE = 60;           // 停着时来了一帧：再等这么久看是不是真的动起来了
const QUIET = 500;         // 这么久没有操作，单独的一下变化（光标闪）不当成动起来
const LONE_EVERY = 1000;   // 这种单独的变化至多这么久补一张
const STALLED = 1000;      // 页面这么久没确认，就不再替它向 Chrome 要新帧
const MAX_WINDOW = 8;
const STILL = 85;
// 自动画质的几档，从好到省。
export const LEVELS = [{ quality: 75, nth: 1 }, { quality: 60, nth: 1 }, { quality: 45, nth: 1 }, { quality: 45, nth: 2 }, { quality: 30, nth: 3 }];
const FIXED = { smooth: { quality: 45, nth: 1 }, sharp: { quality: 80, nth: 1, full: true } };
export const MODES = ['auto', ...Object.keys(FIXED)];

export class Screen {
  #source; #send; #running = false; #number = 0; #inflight = new Map(); #held = null; #owed = [];
  #last = null; #frameAt = 0; #castAt = 0; #inputAt = 0; #stillAt = 0; #timer = null; #shooting = null;
  #window = 2; #base = Infinity; #blockedAt = 0; #level = 1; #period = null; #good = 0;
  mode = 'auto';

  constructor(source, send) { this.#source = source; this.#send = send; }
  get sent() { return this.#number; }
  get inflight() { return this.#inflight.size; }

  // 开始看，或看的东西整个换了（切标签、改视口）：先给一张清晰的，再接着给流。
  show() {
    this.#running = true;
    this.#last = null;
    this.#drop();
    this.#cast();
    this.#still(true);
  }
  // 网页换了：正在截的那张不会有应答，不等它，重新等停下来。
  turn() {
    this.#shooting = null;
    this.#rest(REST);
  }
  hide() {
    this.#running = false;
    clearTimeout(this.#timer);
    this.#drop();
    this.#source.stop();
  }
  quality(mode) {
    this.mode = mode;
    if (this.#running) this.#cast();
  }
  #cast() {
    this.#period = null;
    this.#source.start(FIXED[this.mode] ?? LEVELS[this.#level]);
  }
  #drop() {
    this.#held?.done?.();
    this.#held = null;
    for (const done of this.#owed.splice(0)) done();
  }

  // Chrome 出了一帧。`done` 是给它的确认：没确认的满两帧，它就停下来等。
  frame(data, done) {
    // 截图会让 Chrome 把没变的画面再出一遍。
    if (!this.#running || data === this.#last) return done();
    const now = Date.now(), rested = now - this.#frameAt >= REST;
    this.#last = data;
    this.#frameAt = now;
    if (rested && now - this.#inputAt >= QUIET) {
      this.#rest(Math.max(LONE, this.#stillAt + LONE_EVERY - now));
      return done();
    }
    this.#rest(REST);
    this.#measure(now);
    this.#castAt = now;
    this.#push({ data: Buffer.from(data, 'base64'), still: false, done });
  }
  input() { this.#inputAt = Date.now(); }

  #push(image) {
    if (this.#inflight.size < this.#window) return this.#transmit(image);
    this.#blockedAt ||= Date.now();
    // 被顶掉的这一帧照样确认，Chrome 接着给更新的；对面久久不动，就欠着，让 Chrome 停下来。
    const old = this.#held;
    if (old?.done) { if (Date.now() - this.#blockedAt < STALLED) old.done(); else this.#owed.push(old.done); }
    this.#held = image;
  }
  #transmit({ data, still, done }) {
    this.#inflight.set(++this.#number, Date.now());
    if (this.#period && !still) this.#period.sent++;
    this.#send(this.#number, still, data);
    done?.();
  }

  // 页面已经显示到第 `number` 帧。
  ack(number) {
    const at = this.#inflight.get(number), full = this.#inflight.size >= this.#window;
    for (const each of this.#inflight.keys()) if (each <= number) this.#inflight.delete(each);
    if (at !== undefined) {
      // 比最快的一次慢出一截，是帧在路上排队：少放几帧；放满了还不慢，就多放一帧。
      const delay = Date.now() - at;
      this.#base = Math.min(this.#base * 1.02, delay);
      if (delay > this.#base * 1.5 + 30) this.#window = Math.max(1, this.#window - 1);
      else if (full) this.#window = Math.min(MAX_WINDOW, this.#window + 1);
    }
    if (this.#inflight.size >= this.#window) return;
    this.#blockedAt = 0;
    const image = this.#held;
    this.#held = null;
    if (image) this.#transmit(image);
    if (this.#owed.length) {
      this.#rest(REST);
      for (const done of this.#owed.splice(0)) done();
    }
  }

  #rest(after) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#still(), after);
  }
  // `first`：刚开始看的那一张，不管后来又动没动都要给。
  async #still(first = false) {
    if (this.#shooting && !first) return this.#rest(REST);
    const asked = this.#shooting = {}, at = Date.now();
    let data;
    try { data = await this.#source.shot(STILL); } catch { data = null; }
    if (this.#shooting !== asked) return;
    this.#shooting = null;
    // 截图的这会儿又给过更新的帧，这张就旧了；停下来会再补。
    if (!data || !this.#running || (!first && this.#castAt > at)) return;
    this.#stillAt = Date.now();
    // 顶掉还没发的旧帧。
    this.#push({ data, still: true });
  }

  // 自动画质：每秒看一次 Chrome 给的帧发出去了几成，跟不上就降一档，连着跟得上才升一档。
  #measure(now) {
    if (this.mode !== 'auto') return;
    const period = this.#period ??= { at: now, came: 0, sent: 0 };
    if (now - period.at >= 1000) {
      const ratio = period.came >= 5 ? period.sent / period.came : null;
      this.#period = { at: now, came: 0, sent: 0 };
      this.#good = ratio === null || ratio < 0.95 ? 0 : this.#good + 1;
      const level = ratio !== null && ratio < 0.6 ? Math.min(LEVELS.length - 1, this.#level + 1) : this.#good >= 5 ? Math.max(0, this.#level - 1) : this.#level;
      if (level !== this.#level) { this.#level = level; this.#good = 0; this.#cast(); }
    }
    this.#period ??= { at: now, came: 0, sent: 0 };
    this.#period.came++;
  }
}
