// iPhone 的键盘什么时候自己弹、自己收。手动打开的只由手动收；点到输入框弹出的，焦点离开输入框就收。
// iOS 只许刚点过之后弹键盘，所以只有点按引起的焦点才弹，网页自己抢的焦点不弹。
export const TAP_FRESH = 1500, SETTLE = 120;

const MODES = { email: 'email', url: 'url', tel: 'tel', number: 'decimal' };
export const modeOf = ({ input, mode }) => mode && mode !== 'none' ? mode : MODES[input] ?? 'text';

export class Typing {
  #show; #wait; #clock; #open = false; #auto = false; #editable = false; #tapAt = -Infinity; #timer = null;
  // `show(要不要开)`；`wait()`：点下去之后多久，焦点的变化该到了。
  constructor({ show, wait, clock = () => performance.now() }) { this.#show = show; this.#wait = wait; this.#clock = clock; }
  get open() { return this.#open; }

  shown(open) { this.#open = open; if (!open) this.#auto = false; }
  toggle() { this.#auto = false; this.#show(!this.#open); }
  close() { clearTimeout(this.#timer); this.#tapAt = -Infinity; if (this.#open) this.#show(false); }

  // 画面上点了一下。本来就在那个输入框里时焦点不会再变，等一等看它还在不在。
  tapped() {
    this.#tapAt = this.#clock();
    if (this.#editable && !this.#open) this.#later(this.#wait());
  }
  focus(editable) {
    this.#editable = editable;
    if (editable && !this.#open && this.#clock() - this.#tapAt < TAP_FRESH) return this.#settle();
    // 从一个输入框到另一个，中间会先报一次离开。
    if (!editable && this.#open && this.#auto) this.#later(SETTLE);
  }
  #later(ms) { clearTimeout(this.#timer); this.#timer = setTimeout(() => this.#settle(), ms); }
  #settle() {
    clearTimeout(this.#timer);
    if (this.#editable && !this.#open) { this.#auto = true; this.#show(true); }
    if (!this.#editable && this.#open && this.#auto) this.#show(false);
  }
}
