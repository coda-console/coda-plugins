// 画面：解码不堆积（正在解一张时只留最新的一张等着），与页面坐标到网页坐标的换算。
// 没画出来的 `old` 头一次带上的操作，由后来的 `frame` 交代。
const taking = (old, frame) => old?.input ? { ...frame, first: old.first, input: frame.input || old.input, browser: frame.browser || old.browser } : frame;

export class Latest {
  #decode; #draw; #skip; #busy = false; #next = null; #failed = null; #run = 0;
  // `decode(画面)` → 图；`draw(图, 画面)`；`skip(画面)`：这张解不开，不画了。
  constructor({ decode, draw, skip }) { this.#decode = decode; this.#draw = draw; this.#skip = skip; }
  // 新的一次连接：以前的都不画了。
  reset() { this.#run++; this.#next = this.#failed = null; }
  push(frame) {
    // 顶掉还没解的那张。
    this.#next = taking(this.#next ?? this.#failed, frame);
    this.#failed = null;
    if (!this.#busy) this.#work();
  }
  async #work() {
    this.#busy = true;
    while (this.#next) {
      const frame = this.#next, run = this.#run;
      this.#next = null;
      const image = await this.#decode(frame).catch(() => null);
      if (run === this.#run) {
        if (image) this.#draw(image, frame);
        else {
          // 一张解不开就等下一张。
          if (this.#next) this.#next = taking(frame, this.#next); else this.#failed = frame;
          this.#skip(frame);
        }
      }
      image?.close();
    }
    this.#busy = false;
  }
}

// 网页在画面区里显示成多大：平时一比一；手机上看电脑版网页时缩到屏幕那么宽。
export const scaleOf = (view, area) => view.desktop && area.mobile && view.width > area.width ? area.width / view.width : 1;

const clamp = (n, most) => Math.min(Math.max(n, 0), most);
// 页面上的一点对应网页的哪一点；`box` 是画面左上角。拖出画面的按在边上。
export function toPage(view, scale, box, clientX, clientY) {
  return { x: clamp((clientX - box.left) / scale, view.width - 1), y: clamp((clientY - box.top) / scale, view.height - 1) };
}
