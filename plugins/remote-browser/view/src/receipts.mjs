// 告诉受控端画到了哪一帧（POST /ack）：画出一帧、或发现它解不开就说，不与输入排队；同时只有一个在途，期间又画出的合成最新的一次。
// 一起带上各帧收到以后过了多久才说的、量到的各项数字，受控端扣掉页面自己的等待，也靠它们写日志。
export const RETRY = 400;
const MOST = 200;          // 一次至多带这么多个操作样本，多的丢掉最早的

export class Receipts {
  #send; #gone; #trip; #clock; #got = []; #operations = []; #local = []; #lastTrip; #shown = 0; #told = 0; #tripTold = false; #run = null; #busy = false;

  // `send(回执)`：同 Outbox 的；`trip(毫秒)`：一次来回要多久。
  constructor({ send, gone, trip = () => {}, clock = () => performance.now() }) { this.#send = send; this.#gone = gone; this.#trip = trip; this.#clock = clock; }

  start() { this.stop(); this.#run = {}; }
  stop() {
    this.#run = null;
    this.#busy = false;
    this.#shown = this.#told = 0;
    this.#tripTold = false;
    this.#got = [];
    this.#operations = [];
    this.#local = [];
    this.#lastTrip = undefined;
  }
  // 收齐了第 `number` 帧。
  got(number, at) { this.#got.push([number, at]); }
  // 量到的一次往返，不管是谁发的。
  measured(ms) { this.#lastTrip = ms; }
  // 画出了第 `number` 帧：收齐到画出用了 `local`；`operations` 是它让哪些操作见了效，各过了多久。
  shown(number, { local, operations }) {
    if (!this.#run) return;
    this.#local.push(local);
    this.#operations.push(...operations);
    this.done(number);
  }
  // 第 `number` 帧处理过了；只是一段、解不开、没画的只说这个，不说受控端就不再发。
  done(number) {
    if (!this.#run) return;
    this.#shown = number;
    this.#flush();
  }

  async #flush() {
    if (this.#busy) return;
    this.#busy = true;
    // 往返头一次量到、还没送到过，就为它再说一次：受控端要有它才算得出线路快慢。
    for (const run = this.#run; run === this.#run && (this.#told !== this.#shown || !this.#tripTold);) {
      const at = this.#clock(), number = this.#shown;
      const got = this.#got.splice(0), operations = this.#operations.splice(0).slice(-MOST), local = this.#local.splice(0), trip = this.#lastTrip;
      let problem = null;
      try { await this.#send({ frame: number, got: got.map(([each, came]) => [each, at - came]), trip, operations, local }); } catch (error) { problem = error; }
      if (run !== this.#run) return;
      if (!problem) {
        this.#told = number;
        this.#tripTold ||= trip !== undefined;
        this.#lastTrip = this.#clock() - at;
        this.#trip(this.#lastTrip);
      } else {
        if (problem.code === 'session_gone') return this.#gone();
        if (problem.code) console.error('远程浏览器：', problem);
        // 没送到（宿主说那台机器离线的也算）：连同后来的再说一次。往返留着没清，期间量到更新的就用新的。
        this.#got.unshift(...got);
        this.#operations.unshift(...operations);
        this.#local.unshift(...local);
        await new Promise(resolve => setTimeout(resolve, RETRY));
        if (run !== this.#run) return;
      }
    }
    this.#busy = false;
  }
}
