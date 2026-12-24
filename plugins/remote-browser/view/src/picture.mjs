// 画面：解码不堆积（正在解一张时只留最新的一张等着），与页面坐标到网页坐标的换算。
export class Latest {
  #decode; #draw; #busy = false; #next = null; #run = 0;
  // `decode(画面)` → 图；`draw(图, 画面)`。
  constructor({ decode, draw }) { this.#decode = decode; this.#draw = draw; }
  // 新的一次连接：以前的都不画了。
  reset() { this.#run++; this.#next = null; }
  push(frame) {
    // 顶掉还没解的那张：它头一次带上的操作，由这一张交代。
    this.#next = this.#next?.input ? { ...frame, first: this.#next.first, input: frame.input || this.#next.input, browser: frame.browser || this.#next.browser } : frame;
    if (!this.#busy) this.#work();
  }
  async #work() {
    this.#busy = true;
    while (this.#next) {
      const frame = this.#next, run = this.#run;
      this.#next = null;
      // 一张解不开就等下一张。
      const image = await this.#decode(frame).catch(() => null);
      if (image && run === this.#run) this.#draw(image, frame);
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
