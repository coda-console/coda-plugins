// 画面的节奏：哪一帧发、什么时候补清晰图、用多高的画质。只管决定，取画面与发送由外面给。
//   source: { start({ quality, scale }), stop(), shot(quality) → Promise<Buffer> }；scale 是网页大小的几倍，full 是全尺寸
//   send({ number, still, rest, more, first, input, browser, quality, scale, jpeg })；一张分几段发时，`rest` 是接着上一段，`more` 是后面还有
import { Pace } from './pace.mjs';
import { Tally } from './tally.mjs';

const REST = 300;          // 这么久没有变化算停下来，补一张清晰图
const LATER = 1200;        // 没截成、或要了没来的，过这么久再补
const LONE = 60;           // 停着时来了一帧：再等这么久看是不是真的动起来了
const QUIET = 500;         // 这么久没有操作，单独的一下变化（光标闪）不当成动起来
const LONE_EVERY = 1000;   // 这种单独的变化至多这么久补一张
const STALLED = 1000;      // 页面这么久没确认，就不再替它向 Chrome 要新帧
const CAUSED = 500;        // 操作做完这么久以后才拍的画面，不算它引起的
const SLOW = 500;          // 全尺寸的清晰图要送这么久以上，算线路慢，先给一张小的
const BUDGET = 120;        // 动着的一帧至多占线路这么久，还有更省的就换。再短，每秒 100 KB 的线路上文字就糊得认不出了
const PART = 50;           // 停下来补的图切成一段段发，每段占这么久
const STILL = { quality: 85, scale: 'full' }, SMALL = { quality: 75, scale: 1 };
// 自动画质的几档，从好到省。最省的还送不动，就只发最新的，帧率自然降下来。`cost` 是同一幅画面大约多大，以第二档为 1。
export const LEVELS = [{ quality: 75, scale: 1, cost: 1.3 }, { quality: 60, scale: 1, cost: 1 }, { quality: 45, scale: 1, cost: 0.8 },
  { quality: 45, scale: 0.75, cost: 0.5 }, { quality: 45, scale: 0.5, cost: 0.27 }, { quality: 30, scale: 0.5, cost: 0.2 },
  { quality: 28, scale: 0.35, cost: 0.11 }, { quality: 25, scale: 0.25, cost: 0.06 }];
const BASE = 1, LEAN = 5;                                      // 线路够快时从这一档起；为了每秒 30 帧至多省到 LEAN，再往后的只在一帧超出占线预算时用，刚连上也从它起
const PERIOD = 1000 / 30;
// 一帧占线多久算送得动：每秒 30 帧只用线路的 85%，更省的几档只看占线预算。要更宽裕才升。
const FITS = { most: PERIOD * 0.85, lean: BUDGET }, ROOMY = { most: PERIOD * 0.65, lean: 100 };
const LOWER_EVERY = 300, RAISE_AFTER = 2000, PATIENCE = 30_000;
const FIXED = { smooth: { quality: 45, scale: 1 }, sharp: { quality: 80, scale: 'full' } };
export const MODES = ['auto', ...Object.keys(FIXED)];

export class Screen {
  #source; #send; #running = false; #number = 0; #drawn = 0; #held = null; #owed = []; #pace = new Pace(); #soon = null;
  #last = null; #shownAt = 0; #frameAt = 0; #movedAt = 0; #inputAt = 0; #stillAt = 0; #timer = null; #shooting = null;
  #blockedAt = 0; #cast = null; #level = LEAN; #levelAt = 0; #crowdedAt = 0; #roomySince = null; #tried = false; #patience = RAISE_AFTER; #size = null; #full = null;
  #blank = true; #clear = null; #cut = null; #stale = false; #asked = false; #ran = []; #caused = null;
  mode = 'auto'; tally = new Tally();

  constructor(source, send) { this.#source = source; this.#send = send; }
  get sent() { return this.#number; }

  // 开始看，或看的东西整个换了（切标签、改视口）：先给一张清晰的，再接着给流。
  show() {
    this.#running = true;
    this.#last = this.#size = this.#full = this.#clear = this.#cut = null;
    this.#blank = true;
    this.#shownAt = this.#levelAt = Date.now();
    this.#movedAt = 0;
    this.#drop();
    this.#start();
    this.#still(true);
  }
  // 网页换了：正在截的那张不会有应答，没发完的清晰图是原来那页的，都不要了，重新等停下来。
  turn() {
    this.#halt();
    this.#shooting = this.#cut = this.#clear = null;
    this.#stale = true;
    this.#stillAt = 0;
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
    if (this.#running) this.#start();
  }
  // 动着的时候用的画质。
  get #moving() { return FIXED[this.mode] ?? LEVELS[this.#level]; }
  #start(options = this.#moving) {
    this.#asked = options === SMALL;
    this.#cast = options;
    this.#source.start(options);
  }
  #drop() {
    clearTimeout(this.#soon);
    this.#held?.done?.();
    this.#held = this.#caused = null;
    for (const done of this.#owed.splice(0)) done();
  }

  // Chrome 出了一帧，`taken` 是拍下它的时刻。`done` 是给它的确认：没确认的满两帧，它就停下来等。
  frame(data, done, taken) {
    // 截图会让 Chrome 把没变的画面再出一遍。
    if (!this.#running || data === this.#last) return done();
    const now = Date.now();
    let rested = now - this.#frameAt >= REST;
    this.#last = data;
    const image = { data: Buffer.from(data, 'base64'), still: true, cast: this.#cast, done };
    // 正截着的旧了，下面都会重新安排；刚开始看的那张除外。
    if (!this.#blank) this.#shooting = null;
    // 没发完的清晰图，还在发的、更早就停下的，画面和它不一样了就作废，后面都不用再管它。
    // 只有好一会儿没有操作、又变回它的样子（光标闪）才接着发，不然慢线路上永远发不完；刚操作过的，总是先给现在的画面。
    this.#halt();
    if (this.#cut) {
      if (this.#cut.of === data && now - this.#inputAt >= QUIET) {
        this.#push(this.#cut);
        this.#rest(this.#pause);
        return done();
      }
      // 上一帧就不一样了，又变成别的：是真的在变，当作动起来。
      if (this.#stale) rested = false;
      this.#stale = true;
      this.#rest(REST);
    }
    // 清晰图还没截好，先给现成的。
    if (this.#blank) return this.#fit(image, now) ? done() : this.#push(image);
    // 停下来后要的那张小的：重开画面流，Chrome 马上给一张现在的。
    if (this.#asked && now - this.#inputAt >= REST) {
      this.#asked = false;
      this.#push({ ...image, parted: true, of: data });
      return this.#rest(LONE);
    }
    this.#frameAt = now;
    if (rested && now - this.#inputAt >= QUIET) {
      this.#rest(this.#pause);
      return done();
    }
    this.#movedAt = now;
    this.#rest(REST);
    // 又动起来了：换回运动的画质，它会马上按新的给一张。
    if (this.#cast !== this.#moving) { this.#start(); return done(); }
    if (this.#fit(image, now)) return done();
    // 拍的时候已经做完的，它头一次带上。
    const caused = this.#ran.filter(each => each.at <= taken && taken - each.at < CAUSED);
    this.#ran = this.#ran.filter(each => each.at > taken);
    if (caused.length) {
      // 前面的还没发出去就被顶掉、作废了：并进来，由下一张发出去的交代。
      const seqs = caused.map(each => each.seq).concat(this.#caused ? [this.#caused.first, this.#caused.input] : []);
      this.#caused = { first: Math.min(...seqs), input: Math.max(...seqs), browser: Math.round(caused.reduce((sum, each) => sum + now - each.from, 0) / caused.length) };
    }
    this.#push({ ...image, still: false });
  }
  // 要做第 `seq` 批操作了；做完时调用回答的那个，可以说是几时做完的。没发完的清晰图停在这里，给操作引起的画面让路。
  input(seq) {
    const from = this.#inputAt = Date.now();
    if (!this.#blank) this.#halt();
    if (this.#drawn) {
      this.#shooting = null;
      this.#rest(REST);
    }
    // 做到一半换了看的东西，或弹窗等人答完才算做完的，不拿来量。
    return (at = Date.now()) => { if (from >= this.#shownAt) this.#ran = [...this.#ran.filter(each => at - each.at < CAUSED), { seq, from, at }]; };
  }

  // 没发完的清晰图停在这里，画面没变才接着发剩下的。
  #halt() {
    if (!this.#held?.parted) return;
    this.#held.done?.();
    this.#cut = Object.assign(this.#held, { done: null });
    this.#held = null;
  }
  // 要发的只有一个位置：先放进去、顶掉旧的，再看发不发得了，所以发出去的只会越来越新。
  #push(image) {
    const old = this.#held, now = Date.now();
    // 被顶掉的这一帧照样确认，Chrome 接着给更新的；对面久久不动，就欠着，让 Chrome 停下来。
    if (old?.done) { if (now - this.#blockedAt < STALLED) old.done(); else this.#owed.push(old.done); }
    if (old && !old.still) this.tally.dropped();
    this.#held = image;
    this.#cut = null;
    this.#stale = false;
    if (!this.#flush() && !image.still) this.#crowdedAt = now;
  }
  // 发得了就发，堵着就回 false。动着的一帧、刚开始看的那张整张发，不然一直在动的网页一张都到不了；
  // 停下来补的（`parted`）一段段发，来了更新的，剩下的就不发了。
  #flush() {
    clearTimeout(this.#soon);
    for (let image; (image = this.#held);) {
      const now = Date.now(), left = image.data.length - (image.at ?? 0), bytes = image.parted ? Math.min(left, this.#pace.carries(PART)) : left, wait = this.#pace.wait(bytes, now);
      if (wait) {
        this.#blockedAt ||= now;
        if (wait < Infinity) this.#soon = setTimeout(() => this.#flush(), wait);
        return false;
      }
      this.#blockedAt = 0;
      if (bytes === left) this.#held = null;
      this.#transmit(image, bytes);
    }
    this.#blockedAt = 0;
    if (this.#owed.length) {
      this.#rest(REST);
      for (const done of this.#owed.splice(0)) done();
    }
    return true;
  }
  #transmit(image, bytes) {
    const now = Date.now(), { data, still, cast: { quality, scale }, at = 0 } = image, more = at + bytes < data.length;
    // 收齐才画得出来，所以操作由最后一段交代。
    const { first, input, browser } = !more && this.#caused || { first: 0, input: 0, browser: 0 };
    this.#pace.sent(++this.#number, bytes, now);
    this.tally.sent({ level: `${quality}@${scale}`, still, bytes, more }, now);
    image.at = at + bytes;
    if (!more) {
      this.#caused = null;
      this.#blank = false;
      this.#clear = still && scale === 'full' ? data : null;
      if (this.#clear) this.#stillAt = now;
      if (input) this.tally.add('browser', browser);
      // 清楚了就换回运动的画质，下一次操作不用等它重开；Chrome 会把没变的再出一遍，当作单独的变化，哪怕光标刚闪过。
      if (this.#clear && this.#cast !== this.#moving && now - this.#inputAt >= QUIET) {
        this.#frameAt = 0;
        this.#start();
      }
    }
    this.#send({ number: this.#number, still, rest: at > 0, more, first, input, browser, quality, scale, jpeg: data.subarray(at, at + bytes) });
    image.done?.();
    image.done = null;
  }

  // 页面画到了第 `frame` 帧；`got` 是上次说过以后收到的各帧 [帧号, 收到多久了]，`trip` 是它量到的一次往返。
  ack({ frame, got, trip }) {
    const now = Date.now(), knew = this.#pace.rate !== null;
    if (trip !== undefined) this.#pace.trips(trip, now);
    this.#pace.got(got, now);
    if (frame > this.#drawn) this.tally.shown((this.#drawn = frame) < this.#number, now);
    // 头一次知道线路快慢：直接到合适的档，等着的清晰图也可以补了。
    if (!knew && this.#pace.rate !== null) {
      this.#level = Math.max(BASE, this.#best(FITS));
      this.#levelAt = now;
      this.#rest(Math.max(0, this.#movedAt + REST - now));
    }
    this.#flush();
  }

  #rest(after) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#still(), after);
  }
  // 一张全尺寸的清晰图要送多久，毫秒；还不知道时是 null。
  get #fullTakes() { return this.#full && this.#pace.rate ? this.#full / this.#pace.rate : null; }
  // 单独的一下变化，过多久补清晰图：占线路的时间不超过四分之一；有一张停着的，等一等看变不变得回去。
  get #pause() { return this.#cut ? LONE_EVERY : Math.max(LONE, this.#stillAt + Math.max(LONE_EVERY, 4 * (this.#fullTakes ?? 0)) - Date.now()); }
  // `first`：刚开始看的那一张，马上要。
  async #still(first = false) {
    if (!first) {
      // 正截着，或前面的还没发完。
      if (this.#shooting || this.#held) return this.#rest(LONE);
      // 已经有得看，又不知道线路快不快：知道了再补。
      if (!this.#blank && this.#pace.rate === null) return;
      // 小的那张刚才让了路：接着发。
      if (this.#cut?.cast === SMALL && !this.#stale) {
        this.#push(this.#cut);
        return this.#rest(LONE);
      }
      // 画着的比小的那张还差，或者已经不是现在的样子：先给小的，它发完接着给全尺寸的。
      if (!this.#clear && this.#fullTakes > SLOW && (this.#stale || this.#cast.scale < 1 || this.#cast.quality < 60)) {
        // 画质没换时 Chrome 给的和上一帧一样，也要。
        this.#last = this.#cut = null;
        this.#stale = false;
        this.#start(SMALL);
        return this.#rest(LATER);
      }
    }
    const asked = this.#shooting = {};
    let data, failed = false;
    try { data = await this.#source.shot(STILL.quality); } catch { failed = true; }
    if (this.#shooting !== asked) return;
    this.#shooting = null;
    if (!this.#running) return;
    if (failed) return this.#rest(LATER);
    if (!data) return;
    this.#full = data.length;
    // 不知道线路快不快，或者知道慢：先给现成的。
    if (first && !(this.#fullTakes !== null && this.#fullTakes <= SLOW)) return this.#rest(this.#blank ? REST : 0);
    // 页面上画着的就是它：操作没有引起变化。
    if (this.#clear?.equals(data)) return;
    // 刚才让路停下的还是这一张，就接着发剩下的。
    this.#push(this.#cut?.data.equals(data) ? this.#cut : { data, still: true, parted: true, cast: STILL, of: this.#last });
  }

  // 送得动的最好一档：前几档要够每秒 30 帧，再省的只要一帧不超出占线预算。
  #best({ most, lean }) {
    const at = LEVELS.findIndex((each, i) => this.#size * each.cost <= this.#pace.carries(i < LEAN ? most : lean));
    return at < 0 ? LEVELS.length - 1 : at;
  }
  // 自动画质。这一帧自己就超出占线预算、又有更省的，马上换，不发它，回 true。其余真的挤了才降，宽裕了一阵才升。
  // 小帧量不准快的线路，所以一直不挤也试着升一档，刚升就挤的，下次隔更久再试。
  #fit({ data, cast }, now) {
    if (this.mode !== 'auto') return false;
    const size = data.length / cast.cost, heavy = data.length > this.#pace.carries(BUDGET);
    this.#size = this.#size === null || heavy ? size : this.#size * 0.7 + size * 0.3;
    if (heavy && this.#level < LEVELS.length - 1) {
      const fits = LEVELS.findIndex((each, i) => i > this.#level && size * each.cost <= this.#pace.carries(BUDGET));
      this.#change(fits < 0 ? LEVELS.length - 1 : fits, false, now);
      return true;
    }
    if (!this.#pace.rate) return false;
    const lower = this.#best(FITS), raise = this.#best(ROOMY), held = now - this.#levelAt;
    if (raise < this.#level) this.#roomySince ??= now; else this.#roomySince = null;
    if (lower > this.#level && held >= LOWER_EVERY && now - this.#crowdedAt < LOWER_EVERY) {
      if (this.#tried) this.#patience = held < RAISE_AFTER ? Math.min(PATIENCE, this.#patience * 2) : RAISE_AFTER;
      this.#change(lower, false, now);
    } else if (this.#roomySince !== null && now - this.#roomySince >= RAISE_AFTER) this.#change(raise, false, now);
    else if (this.#level > 0 && now - Math.max(this.#levelAt, this.#crowdedAt) >= this.#patience
      && this.#size * LEVELS[this.#level - 1].cost <= this.#pace.carries(BUDGET)) this.#change(this.#level - 1, true, now);
    return false;
  }
  #change(level, tried, now) {
    this.#level = level;
    this.#levelAt = now;
    this.#roomySince = null;
    this.#tried = tried;
    this.#start();
  }
}
