// 发给 POST /input 的一批批输入，编着号，受控端按号的先后做。
// 按键、点按、起落马上发，不等前面的；指针移动只留最后一个，滚轮相加，前面还有在途的就隔 PACE 发一次，其余不丢也不乱序。
export const RETRY = 400, PACE = 16;
export const AHEAD = 64;               // 受控端只肯先收下这么多批（lib/batches.mjs），最早一批没确认时不发到它外面去
const MOVES = 4, MOST_FLYING = 8;      // 在途的批数：到 MOVES 就先不发移动与滚轮，到 MOST_FLYING 什么都等着
const MOST = 500, LETTERS = 100_000;

const same = (a, b) => (a.modifiers ?? 0) === (b.modifiers ?? 0);
// 只是挪鼠标，画面多半不变，不拿来量快慢。
const idle = event => event.type === 'mouse' && event.phase === 'move' && !event.buttons;
const slack = event => event.type === 'wheel' || event.phase === 'move';
// 排在最后的那个能不能并进新来的：能就回答并好的一个。
function merged(last, next) {
  if (!last || last.type !== next.type) return null;
  if (next.type === 'wheel') return same(last, next) ? { ...next, dx: last.dx + next.dx, dy: last.dy + next.dy } : null;
  return slack(next) && slack(last) && same(last, next) ? next : null;
}

export class Outbox {
  #send; #gone; #sent; #trip; #clock; #queue = []; #seq = 0; #flying = new Set(); #at = -Infinity; #timer = null; #run = null;

  // `send(一批)`：送到就 resolve；没做成就以带 `code` 的错误失败，没有 `code` 是没连上。`gone()`：这次连接没了。
  // `sent(seq, 时刻们)`：发出了哪一批，里面的操作各是什么时候做的；`trip(毫秒)`：一批的来回要多久。
  constructor({ send, gone, sent = () => {}, trip = () => {}, clock = () => performance.now() }) {
    this.#send = send;
    this.#gone = gone;
    this.#sent = sent;
    this.#trip = trip;
    this.#clock = clock;
  }

  // 新的连接：从头数，上次没送出去的不要了。
  start() { this.stop(); this.#run = {}; }
  stop() {
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#run = null;
    this.#queue = [];
    this.#seq = 0;
    this.#flying = new Set();
    this.#at = -Infinity;
  }

  push(...events) {
    if (!this.#run) return;
    // 每个输入带着自己是什么时候做的一起排队，并在一起的都留着。
    for (const event of events) {
      const last = this.#queue.at(-1), one = merged(last?.event, event), times = idle(event) ? [] : [this.#clock()];
      if (one) { last.event = one; last.times.push(...times); } else this.#queue.push({ event, times });
    }
    this.#flush();
  }

  #flush() {
    // 在途的按号排着，头一个就是最早还没确认的。
    while (this.#queue.length && this.#flying.size < MOST_FLYING && this.#seq + 1 < ([...this.#flying][0] ?? Infinity) + AHEAD) {
      if (this.#flying.size && this.#queue.every(({ event }) => slack(event))) {
        if (this.#flying.size >= MOVES) return;
        const wait = this.#at + PACE - this.#clock();
        if (wait > 0) { this.#timer ??= setTimeout(() => { this.#timer = null; this.#flush(); }, wait); return; }
      }
      let count = 0, letters = 0;
      while (count < Math.min(MOST, this.#queue.length) && (!count || letters + (this.#queue[count].event.text?.length ?? 0) <= LETTERS)) letters += this.#queue[count++].event.text?.length ?? 0;
      const taken = this.#queue.splice(0, count);
      this.#deliver({ seq: ++this.#seq, events: taken.map(({ event }) => event) }, taken.flatMap(({ times }) => times), this.#run);
    }
  }
  // 没连上、离前面的太远没收，都原样重发，受控端做过的不会再做；别的都是没做成：不跳过它，断开重连。
  async #deliver(batch, times, run) {
    this.#flying.add(batch.seq);
    this.#at = this.#clock();
    this.#sent(batch.seq, times);
    for (;;) {
      const at = this.#clock();
      let problem = null;
      try { await this.#send(batch); } catch (error) { problem = error; }
      if (run !== this.#run) return;
      if (!problem) { this.#trip(this.#clock() - at); break; }
      if (problem.code && problem.code !== 'seq_ahead') {
        if (problem.code !== 'session_gone') console.error('远程浏览器：', problem);
        return this.#gone();
      }
      await new Promise(resolve => setTimeout(resolve, RETRY));
      if (run !== this.#run) return;
    }
    this.#flying.delete(batch.seq);
    this.#flush();
  }
}
