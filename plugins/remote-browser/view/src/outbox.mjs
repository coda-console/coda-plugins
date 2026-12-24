// 发给 POST /input 的一批批输入：同时只有一批在途，没答完时后来的攒进下一批。指针移动只留最后一个，滚轮相加，其余不丢也不乱序。
// 显示到的帧号随输入带上，没有输入时单独发，不密于 ACK_EVERY。
export const ACK_EVERY = 100, RETRY = 400;
const MOST = 500, LETTERS = 100_000;

const same = (a, b) => (a.modifiers ?? 0) === (b.modifiers ?? 0);
// 排在最后的那个能不能并进新来的：能就回答并好的一个。
function merged(last, next) {
  if (!last || last.type !== next.type) return null;
  if (next.type === 'wheel') return same(last, next) ? { ...next, dx: last.dx + next.dx, dy: last.dy + next.dy } : null;
  return ['mouse', 'touch'].includes(next.type) && next.phase === 'move' && last.phase === 'move' && same(last, next) ? next : null;
}

export class Outbox {
  rtt = null; // 一批的来回要多久，毫秒
  #send; #gone; #clock; #queue = []; #seq = 0; #busy = false; #shown = 0; #acked = 0; #ackAt = -Infinity; #timer = null; #run = null;

  // `send(一批)`：送到就 resolve；没做成就以带 `code`、`expected` 的错误失败，没有 `code` 是没连上。`gone()`：这次连接没了。
  constructor({ send, gone, clock = () => performance.now() }) { this.#send = send; this.#gone = gone; this.#clock = clock; }

  // 新的连接：从头数，上次没送出去的不要了。
  start() { this.stop(); this.#run = {}; }
  stop() {
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#run = null;
    this.rtt = null;
    this.#queue = [];
    this.#busy = false;
    this.#seq = this.#shown = this.#acked = 0;
    this.#ackAt = -Infinity;
  }

  push(...events) {
    if (!this.#run) return;
    for (const event of events) {
      const one = merged(this.#queue.at(-1), event);
      if (one) this.#queue[this.#queue.length - 1] = one; else this.#queue.push(event);
    }
    this.#flush();
  }
  shown(number) {
    if (!this.#run) return;
    this.#shown = number;
    this.#flush();
  }

  #flush() {
    if (this.#busy || !this.#run) return;
    if (!this.#queue.length) {
      if (this.#acked === this.#shown) return;
      const wait = this.#ackAt + ACK_EVERY - this.#clock();
      if (wait > 0) { this.#timer ??= setTimeout(() => { this.#timer = null; this.#flush(); }, wait); return; }
    }
    let count = 0, letters = 0;
    while (count < Math.min(MOST, this.#queue.length) && (!count || letters + (this.#queue[count].text?.length ?? 0) <= LETTERS)) letters += this.#queue[count++].text?.length ?? 0;
    this.#busy = true;
    this.#deliver(this.#queue.splice(0, count), this.#shown, this.#run);
  }
  async #deliver(events, ack, run) {
    for (;;) {
      const at = this.#clock();
      let problem = null;
      try { await this.#send({ seq: this.#seq + 1, ack, events }); } catch (error) { problem = error; }
      if (run !== this.#run) return;
      this.#ackAt = this.#clock();
      if (!problem) {
        const took = this.#ackAt - at;
        this.rtt = this.rtt === null ? took : this.rtt * 0.7 + took * 0.3;
        this.#seq++;
        break;
      }
      if (problem.code === 'session_gone') return this.#gone();
      // 上一次其实送到了，只是没收到回答。
      if (problem.code === 'seq_stale') { this.#seq = problem.expected - 1; break; }
      if (problem.code === 'seq_gap') { this.#seq = problem.expected - 1; continue; }
      // 这一批不对，整批没做，序号也没用掉。
      if (problem.code) { console.error('远程浏览器：', problem); break; }
      await new Promise(resolve => setTimeout(resolve, RETRY));
      if (run !== this.#run) return;
    }
    this.#acked = ack;
    this.#busy = false;
    this.#flush();
  }
}
