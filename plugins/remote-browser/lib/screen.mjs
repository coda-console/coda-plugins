// 画面的节奏：哪一帧发、什么时候补清晰图、用多高的画质。只管决定，取画面与发送由外面给。
//   source: { start({ quality, scale }), stop(), shot(quality) → Promise<Buffer> }；scale 是网页大小的几倍，full 是全尺寸
//   send({ number, still, first, input, browser, quality, scale, jpeg })
import { Pace } from './pace.mjs';
import { Tally } from './tally.mjs';

const REST = 300;          // 这么久没有变化算停下来，补一张清晰图
const STEADY = 1200;       // 线路慢时停这么久才算停稳，给全尺寸的
const LONE = 60;           // 停着时来了一帧：再等这么久看是不是真的动起来了
const QUIET = 500;         // 这么久没有操作，单独的一下变化（光标闪）不当成动起来
const LONE_EVERY = 1000;   // 这种单独的变化至多这么久补一张
const STALLED = 1000;      // 页面这么久没确认，就不再替它向 Chrome 要新帧
const CAUSED = 500;        // 操作做完这么久以后才拍的画面，不算它引起的
const SLOW = 200;          // 全尺寸的清晰图要送这么久以上，算线路慢
const STILL = { quality: 85, scale: 'full' }, SMALL = { quality: 75, scale: 1 };
// 自动画质的几档，从好到省。最省的还送不动，就只发最新的，帧率自然降下来。`cost` 是同一幅画面大约多大，以第二档为 1。
export const LEVELS = [{ quality: 75, scale: 1, cost: 1.3 }, { quality: 60, scale: 1, cost: 1 }, { quality: 45, scale: 1, cost: 0.8 },
  { quality: 45, scale: 0.75, cost: 0.5 }, { quality: 45, scale: 0.5, cost: 0.27 }, { quality: 30, scale: 0.5, cost: 0.2 }];
const PERIOD = 1000 / 30, SPARE = 0.85, RAISE_SPARE = 0.65;    // 每秒 30 帧，只用线路的这么多；要更宽裕才升
const LOWER_EVERY = 300, RAISE_AFTER = 2000, PATIENCE = 30_000;
const FIXED = { smooth: { quality: 45, scale: 1 }, sharp: { quality: 80, scale: 'full' } };
export const MODES = ['auto', ...Object.keys(FIXED)];

export class Screen {
  #source; #send; #running = false; #number = 0; #drawn = 0; #held = null; #owed = []; #pace = new Pace();
  #last = null; #shownAt = 0; #frameAt = 0; #movedAt = 0; #castAt = 0; #inputAt = 0; #stillAt = 0; #timer = null; #shooting = null;
  #blockedAt = 0; #cast = null; #level = 1; #levelAt = 0; #crowdedAt = 0; #roomySince = null; #tried = false; #patience = RAISE_AFTER; #size = null; #full = null;
  #blank = true; #clear = false; #small = false; #ran = []; #caused = null;
  mode = 'auto'; tally = new Tally();

  constructor(source, send) { this.#source = source; this.#send = send; }
  get sent() { return this.#number; }

  // 开始看，或看的东西整个换了（切标签、改视口）：先给一张清晰的，再接着给流。
  show() {
    this.#running = true;
    this.#last = null;
    this.#size = this.#full = null;
    this.#blank = true;
    this.#shownAt = this.#movedAt = this.#levelAt = Date.now();
    this.#drop();
    this.#start();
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
    if (this.#running) this.#start();
  }
  #start(options = FIXED[this.mode] ?? LEVELS[this.#level]) {
    this.#small = false;
    this.#cast = options;
    this.#source.start(options);
  }
  #drop() {
    this.#held?.done?.();
    this.#held = this.#caused = null;
    for (const done of this.#owed.splice(0)) done();
  }

  // Chrome 出了一帧，`taken` 是拍下它的时刻。`done` 是给它的确认：没确认的满两帧，它就停下来等。
  frame(data, done, taken) {
    // 截图会让 Chrome 把没变的画面再出一遍。
    if (!this.#running || data === this.#last) return done();
    const now = Date.now(), rested = now - this.#frameAt >= REST;
    this.#last = data;
    // 清晰图还没截好，先给现成的。
    if (this.#blank) return this.#push({ data: Buffer.from(data, 'base64'), still: true, cast: this.#cast, done });
    // 停下来后要的那张小的：重开画面流，Chrome 马上给一张现在的。
    if (this.#small === 'asked' && now - this.#inputAt >= REST) {
      this.#small = 'given';
      return this.#push({ data: Buffer.from(data, 'base64'), still: true, cast: SMALL, done });
    }
    this.#frameAt = now;
    this.#clear = false;
    if (rested && now - this.#inputAt >= QUIET) {
      // 清晰图占线路的时间不超过四分之一。
      this.#rest(Math.max(LONE, this.#stillAt + Math.max(LONE_EVERY, 4 * (this.#fullTakes ?? 0)) - now));
      return done();
    }
    this.#movedAt = now;
    this.#rest(REST);
    // 又动起来了：换回运动的画质，它会马上按新的给一张。
    if (this.#small) { this.#start(); return done(); }
    const image = { data: Buffer.from(data, 'base64'), still: false, cast: this.#cast, done };
    // 拍的时候已经做完的，它头一次带上。
    const caused = this.#ran.filter(each => each.at <= taken && taken - each.at < CAUSED);
    this.#ran = this.#ran.filter(each => each.at > taken);
    if (caused.length) {
      // 前面的还没发出去就被顶掉、作废了：并进来，由下一张发出去的交代。
      const seqs = caused.map(each => each.seq).concat(this.#caused ? [this.#caused.first, this.#caused.input] : []);
      this.#caused = { first: Math.min(...seqs), input: Math.max(...seqs), browser: Math.round(caused.reduce((sum, each) => sum + now - each.from, 0) / caused.length) };
    }
    this.#castAt = now;
    this.#fit(image, now);
    this.#push(image);
  }
  // 要做第 `seq` 批操作了；做完时调用回答的那个，可以说是几时做完的。还没发的清晰图作废，给操作引起的画面让路。
  input(seq) {
    const from = this.#inputAt = Date.now();
    if (this.#held?.still) {
      this.#held.done?.();
      this.#held = null;
    }
    if (!this.#clear && this.#drawn) {
      this.#shooting = null;
      this.#rest(REST);
    }
    // 做到一半换了看的东西，或弹窗等人答完才算做完的，不拿来量。
    return (at = Date.now()) => { if (from >= this.#shownAt) this.#ran = [...this.#ran.filter(each => at - each.at < CAUSED), { seq, from, at }]; };
  }

  // 要发的只有一个位置：先放进去、顶掉旧的，再看发不发得了，所以发出去的只会越来越新。
  #push(image) {
    const old = this.#held, now = Date.now();
    // 被顶掉的这一帧照样确认，Chrome 接着给更新的；对面久久不动，就欠着，让 Chrome 停下来。
    if (old?.done) { if (now - this.#blockedAt < STALLED) old.done(); else this.#owed.push(old.done); }
    if (old && !old.still) this.tally.dropped();
    this.#held = image;
    if (this.#flush()) return;
    this.#crowdedAt = now;
    this.#blockedAt ||= now;
  }
  // 发得了就发，堵着就回 false。
  #flush() {
    const image = this.#held;
    if (image && !this.#pace.room(image.data.length)) return false;
    this.#blockedAt = 0;
    this.#held = null;
    if (image) this.#transmit(image);
    if (this.#owed.length) {
      this.#rest(REST);
      for (const done of this.#owed.splice(0)) done();
    }
    return true;
  }
  #transmit({ data, still, cast: { quality, scale }, done }) {
    const now = Date.now(), { first, input, browser } = this.#caused ?? { first: 0, input: 0, browser: 0 };
    this.#caused = null;
    this.#blank = false;
    this.#pace.sent(++this.#number, data.length, now);
    this.tally.sent({ level: `${quality}@${scale}`, still, bytes: data.length }, now);
    if (input) this.tally.add('browser', browser);
    if (scale === 'full' && still) this.#clear = true;
    this.#send({ number: this.#number, still, first, input, browser, quality, scale, jpeg: data });
    done?.();
  }

  // 页面画到了第 `frame` 帧；`got` 是上次说过以后收到的各帧 [帧号, 收到多久了]，`trip` 是它量到的一次往返。
  ack({ frame, got, trip }) {
    const now = Date.now();
    if (trip !== undefined) this.#pace.trips(trip, now);
    for (const [number, age] of got) this.#pace.got(number, age, now);
    if (frame > this.#drawn) this.tally.shown((this.#drawn = frame) < this.#number, now);
    this.#flush();
  }

  #rest(after) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#still(), after);
  }
  // 一张全尺寸的清晰图要送多久，毫秒；还不知道时是 null。
  get #fullTakes() { return this.#full && this.#pace.rate ? this.#full / this.#pace.rate : null; }
  // `first`：刚开始看的那一张，马上要。
  async #still(first = false) {
    if (this.#shooting && !first) return this.#rest(REST);
    const at = Date.now(), wait = this.#movedAt + STEADY - at;
    if (!first && wait > 0 && this.#fullTakes > SLOW) {
      if (!this.#small && (this.#cast.scale < 1 || this.#cast.quality < 60)) {
        this.#start(SMALL);
        this.#small = 'asked';
      }
      return this.#rest(wait);
    }
    const asked = this.#shooting = {};
    let data;
    try { data = await this.#source.shot(STILL.quality); } catch { data = null; }
    if (this.#shooting !== asked) return;
    this.#shooting = null;
    // 截图的这会儿又给过更新的帧，这张就旧了；停下来会再补。
    if (!data || !this.#running || this.#castAt > at) return;
    this.#full = data.length;
    // 已经有得看，又不知道线路快不快，或者知道慢：等停稳了再给。
    if (first && !this.#blank && !(this.#fullTakes <= SLOW)) return this.#rest(REST);
    this.#stillAt = Date.now();
    // 顶掉还没发的旧帧。
    this.#push({ data, still: true, cast: STILL });
  }

  // 自动画质：选每秒 30 帧送得动的最好一档。真的挤了才降，马上降；宽裕了一阵才升。
  // 小帧量不准快的线路，所以一直不挤也试着升一档，刚升就挤的，下次隔更久再试。
  #fit(image, now) {
    if (this.mode !== 'auto' || !this.#pace.rate) return;
    const size = image.data.length / image.cast.cost;
    this.#size = this.#size === null ? size : this.#size * 0.7 + size * 0.3;
    const best = spare => { const at = LEVELS.findIndex(each => this.#size * each.cost <= this.#pace.rate * PERIOD * spare); return at < 0 ? LEVELS.length - 1 : at; };
    const lower = best(SPARE), raise = best(RAISE_SPARE), held = now - this.#levelAt;
    if (raise < this.#level) this.#roomySince ??= now; else this.#roomySince = null;
    if (lower > this.#level && held >= LOWER_EVERY && now - this.#crowdedAt < LOWER_EVERY) {
      if (this.#tried) this.#patience = held < RAISE_AFTER ? Math.min(PATIENCE, this.#patience * 2) : RAISE_AFTER;
      this.#change(lower, false, now);
    } else if (this.#roomySince !== null && now - this.#roomySince >= RAISE_AFTER) this.#change(raise, false, now);
    else if (this.#level > 0 && now - Math.max(this.#levelAt, this.#crowdedAt) >= this.#patience) this.#change(this.#level - 1, true, now);
  }
  #change(level, tried, now) {
    this.#level = level;
    this.#levelAt = now;
    this.#roomySince = null;
    this.#tried = tried;
    this.#start();
  }
}
