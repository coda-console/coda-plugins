// iPhone 的键盘什么时候自己弹、自己收：受控端说点到了可输入的地方才弹，网页自己抢的焦点不弹；网页的焦点离开输入框就收。
// 在没有输入框的网页上手动打开的，只由手动收。
export const SETTLE = 120;

const MODES = { email: 'email', url: 'url', tel: 'tel', number: 'decimal' };
export const modeOf = ({ input, mode }) => mode && mode !== 'none' ? mode : MODES[input] ?? 'text';

export class Typing {
  #show; #open = false; #auto = false; #editable = false; #timer = null;
  // `show(要不要开)`。
  constructor({ show }) { this.#show = show; }
  // 要着键盘：系统给没给是另一回事。
  get open() { return this.#open; }

  #set(open) { clearTimeout(this.#timer); this.#open = open; this.#show(open); }
  // 按了键盘按钮。
  ask() { this.#auto = this.#editable; this.#set(true); }
  close() { if (this.#open) this.#set(false); }

  tapped() {
    if (!this.#editable) return;
    this.#auto = true;
    if (!this.#open) this.#set(true);
  }
  focus(editable) {
    this.#editable = editable;
    clearTimeout(this.#timer);
    // 从一个输入框到另一个，中间会先报一次离开。
    if (!editable && this.#open && this.#auto) this.#timer = setTimeout(() => this.#set(false), SETTLE);
  }
}
