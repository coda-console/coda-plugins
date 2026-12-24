// 一批批输入按 `seq` 一批接一批地做：先到的等着前面的，重复的不再做。
const WAIT = 3000;         // 中间缺一批，等它这么久
export const AHEAD = 64;   // 最多提前这么多批；页面的 outbox.mjs 按同一个数限制自己

export class Batches {
  #run; #lost; #next = 1; #waiting = new Map(); #timer = null;
  // `run(seq, events)` 做一批；`lost()`：缺的那批没等到。
  constructor({ run, lost }) { this.#run = run; this.#lost = lost; }

  // 收下一批；离得太远的不收，回 false，等前面的做了再发来。
  take(seq, events) {
    if (seq >= this.#next + AHEAD) return false;
    if (seq < this.#next || this.#waiting.has(seq)) return true;
    this.#waiting.set(seq, events);
    const from = this.#next;
    for (let ready; (ready = this.#waiting.get(this.#next)); this.#next++) {
      this.#waiting.delete(this.#next);
      this.#run(this.#next, ready);
    }
    if (this.#next !== from) this.stop();
    if (this.#waiting.size) this.#timer ??= setTimeout(this.#lost, WAIT);
    return true;
  }
  stop() {
    clearTimeout(this.#timer);
    this.#timer = null;
  }
}
