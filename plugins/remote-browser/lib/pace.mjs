// 线路送得动多少：由每一帧的收到时刻估计每秒字节数与最小往返，据此回答现在还能不能再发一帧。
const QUEUE = 50;          // 除了刚好填满管道的，最多再多排这么久，毫秒。实测再短压不低尾延迟，慢线路上拖动反而更卡
const MEMORY = 1000;       // 送达速度按这么久的时间衰减，变快变慢几秒内跟上
const TRIP_FOR = 5000;     // 最小往返只看最近这一两段

export class Pace {
  #sent = []; #lastAt = 0; #bytes = 0; #busy = 0; #decayedAt = 0;
  #trip = Infinity; #tripWas = Infinity; #tripAt = 0; #late = 0;

  // 每毫秒送得动多少字节；还不知道时是 null。
  get rate() { return this.#busy ? this.#bytes / this.#busy : null; }
  // 只认单独量的：一帧从发到收还含着送它的时间，拿来当往返会放出去太多。还没量到时当作 0，只放刚好多排的那一点。
  get trip() { const least = Math.min(this.#trip, this.#tripWas); return least === Infinity ? 0 : least; }
  get flying() { return this.#sent.reduce((sum, each) => sum + each.bytes, 0); }

  // 路上没有东西时总能发；其余要发完仍不超过在途上限。
  room(bytes) {
    return !this.#sent.length || (this.rate !== null && this.flying + bytes <= this.rate * (this.trip + this.#late + QUEUE));
  }
  sent(number, bytes, now) { this.#sent.push({ number, bytes, at: now }); }

  // 页面收到了第 `number` 帧，`age` 毫秒之后才说：扣掉它，页面自己等的、解码的都不算在线路上。
  got(number, age, now) {
    const at = this.#sent.findIndex(each => each.number === number);
    if (at < 0) return;
    // 帧按顺序到，前面的一定也到了。
    const came = this.#sent.splice(0, at + 1), arrived = now - age, first = came[0];
    this.#late += (age - this.#late) * 0.2;
    // 从轮到它送（前一帧到了，且它自己过得来）到它送完，是线路花在它身上的时间。
    const took = Math.max(1, arrived - Math.max(first.at + this.trip, this.#lastAt)), kept = Math.exp((this.#decayedAt - now) / MEMORY);
    this.#lastAt = arrived;
    this.#decayedAt = now;
    this.#bytes = this.#bytes * kept + came.reduce((sum, each) => sum + each.bytes, 0);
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
  }
}
