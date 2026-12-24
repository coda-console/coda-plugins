// 线路送得动多少：由每一帧的收到时刻估计每秒字节数与最小往返，据此回答某么大的一份还要等多久才发。
const QUEUE = 50;          // 除了刚好填满管道的，最多再多排这么久，毫秒。实测再短压不低尾延迟，慢线路上拖动反而更卡
const AHEAD = 20;          // 前面的还要这么久才送完时就发下一份，线路不空着，也不多排，毫秒
const MEMORY = 1000;       // 送达速度按这么久的时间衰减，变快变慢几秒内跟上
const TRIP_FOR = 5000;     // 最小往返只看最近这一两段
const START = 20_000;      // 还不知道线路快慢时，一次至多发这么多字节

export class Pace {
  #sent = []; #lastAt = 0; #bytes = 0; #busy = 0; #decayedAt = 0; #early = []; #clearAt = 0;
  #trip = Infinity; #tripWas = Infinity; #tripAt = 0; #late = 0;

  // 每毫秒送得动多少字节；还不知道时是 null。
  get rate() { return this.#busy ? this.#bytes / this.#busy : null; }
  // 只认单独量的：一帧从发到收还含着送它的时间，拿来当往返会放出去太多。
  get trip() { return Math.min(this.#trip, this.#tripWas); }
  get flying() { return this.#sent.reduce((sum, each) => sum + each.bytes, 0); }
  // `ms` 毫秒送得动多少字节；还不知道线路快慢时给一个保守的数。
  carries(ms) { return this.rate === null ? START : Math.ceil(this.rate * ms); }

  // 再发 `bytes` 字节还要等多久，毫秒；Infinity 是要等页面说收到了。路上没有东西时总能发；
  // 其余发出去仍不超过在途上限，而且排在前面的估计 AHEAD 之内送得完：回执几帧合成一次，光看在途的会一下子放出去一堆。
  wait(bytes, now) {
    const { rate, flying } = this;
    if (!flying) return 0;
    if (rate === null || flying + bytes > rate * (this.trip + this.#late + QUEUE)) return Infinity;
    return Math.max(0, Math.ceil(Math.min(this.#clearAt - now, flying / rate) - AHEAD));
  }
  sent(number, bytes, now) {
    this.#clearAt = Math.max(this.#sent.length ? this.#clearAt : 0, now) + bytes / (this.rate ?? Infinity);
    this.#sent.push({ number, bytes, at: now });
  }

  // 页面的一次回执：收到的各帧 [帧号, 收到多久了]。几帧合成一次才说，在途的要多放等得最久的那么多，不然线路空着等回执。
  got(list, now) {
    if (list.length) this.#late += (list[0][1] - this.#late) * 0.2;
    for (const [number, age] of list) this.#came(number, age, now);
  }
  // 扣掉 `age`，页面自己等的、解码的都不算在线路上。
  #came(number, age, now) {
    const at = this.#sent.findIndex(each => each.number === number);
    if (at < 0) return;
    // 帧按顺序到，前面的一定也到了。
    const came = this.#sent.splice(0, at + 1), one = { from: came[0].at, bytes: came.reduce((sum, each) => sum + each.bytes, 0), arrived: now - age };
    // 往返还没量到时分不出送它用了多久，先记着。
    if (this.trip === Infinity) this.#early.push(one); else this.#measure(one, now);
  }
  #measure({ from, bytes, arrived }, now) {
    // 从轮到它送（前一帧到了，且它自己过得来）到它送完，是线路花在它身上的时间。
    const took = Math.max(1, arrived - Math.max(from + this.trip, this.#lastAt)), kept = Math.exp((this.#decayedAt - now) / MEMORY);
    this.#lastAt = arrived;
    this.#decayedAt = now;
    this.#bytes = this.#bytes * kept + bytes;
    this.#busy = this.#busy * kept + took;
  }
  // 量到的一次往返；变长了的，过一两段也认。
  trips(ms, now) {
    if (now - this.#tripAt >= TRIP_FOR) {
      this.#tripWas = this.#trip;
      this.#trip = Infinity;
      this.#tripAt = now;
    }
    this.#trip = Math.min(this.#trip, Math.max(0, ms));
    for (const one of this.#early.splice(0)) this.#measure(one, now);
  }
}
