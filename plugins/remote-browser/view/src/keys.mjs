// 按键变成输入事件：实体键盘（Mac 的、iPad 外接的），和 iPhone 屏幕键盘上方那一排，那排的修饰键按下后管到下一个键。
import { modifiers } from './pointer.mjs';

const ALT = 1, CTRL = 2, META = 4, SHIFT = 8;
export const LATCHES = { ctrl: CTRL, alt: ALT, shift: SHIFT };
const MODIFIER_KEYS = ['Alt', 'Control', 'Meta', 'Shift', 'CapsLock', 'Fn'];
const code = key => /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : undefined;

// 远端是 Linux：Mac 上编辑用的 ⌘、⌥ 组合换成那边的同一件事。
const WITH_COMMAND = { ArrowLeft: ['Home', 0], ArrowRight: ['End', 0], ArrowUp: ['Home', CTRL], ArrowDown: ['End', CTRL], Enter: ['Enter', CTRL],
  ...Object.fromEntries([...'azxbiuk'].map(key => [key, [key, CTRL]])) };
const WITH_OPTION = { ArrowLeft: CTRL, ArrowRight: CTRL, Backspace: CTRL, Delete: CTRL };
// 页面自己做的 ⌘ 组合。
export const SHORTCUTS = { c: 'copy', x: 'cut', l: 'address', r: 'reload', t: 'new-tab', w: 'close-tab', '[': 'back', ']': 'forward' };
export const shortcut = event => event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey ? SHORTCUTS[event.key.toLowerCase()] ?? null : null;

export class Keyboard {
  #send; #held = new Map();
  latched = new Set();
  constructor(send) { this.#send = send; }

  press(key, mods = 0) {
    for (const phase of ['down', 'up']) this.#send({ type: 'key', phase, key, ...(code(key) ? { code: code(key) } : {}), modifiers: mods });
  }
  // 实体键按下；回答要不要自己留着（不留的交给客户端的菜单）。
  down(event) {
    const { key, keyCode, repeat } = event, mods = modifiers(event);
    if (MODIFIER_KEYS.includes(key) || key === 'Dead') return false;
    if (event.metaKey) {
      const [as, extra] = WITH_COMMAND[key.length === 1 ? key.toLowerCase() : key] ?? [];
      if (!as) return false;
      // 按着 ⌘ 时 macOS 不报抬起，按下就跟着抬起。
      this.press(as, extra | (mods & SHIFT));
      return true;
    }
    if (event.altKey && !event.ctrlKey && WITH_OPTION[key]) { this.press(key, WITH_OPTION[key] | (mods & SHIFT)); return true; }
    // ⌥ 打出来的字符（å、∑）是文字，不是组合键。
    if (event.altKey && !event.ctrlKey && [...key].length === 1) { this.#send({ type: 'text', text: key }); return true; }
    const pressed = { key, code: event.code, keyCode, modifiers: mods };
    this.#held.set(event.code, pressed);
    this.#send({ type: 'key', phase: 'down', ...pressed, repeat });
    return true;
  }
  up(event) {
    const pressed = this.#held.get(event.code);
    if (!pressed) return false;
    this.#held.delete(event.code);
    this.#send({ type: 'key', phase: 'up', ...pressed, modifiers: modifiers(event) });
    return true;
  }
  release() {
    for (const pressed of this.#held.values()) this.#send({ type: 'key', phase: 'up', ...pressed, modifiers: 0 });
    this.#held.clear();
  }

  // —— 屏幕键盘 ——
  latch(name) { if (!this.latched.delete(name)) this.latched.add(name); }
  tap(key) {
    this.press(key, [...this.latched].reduce((sum, name) => sum | LATCHES[name], 0));
    this.latched.clear();
  }
  // 打出来的字；有修饰键按着时，头一个字母或数字算组合键。
  type(text) {
    const [first, ...rest] = text;
    if (first && this.latched.size && code(first)) { this.tap(first); text = rest.join(''); }
    this.paste(text);
  }
  // 粘贴的字原样送去，按着的修饰键不管它，也就此松开。`at`：只贴进这一处，焦点已经不在那里就不贴；不写不管。
  paste(text, at) {
    this.latched.clear();
    for (const part of pieces(text)) this.#send({ type: 'text', text: part, ...(at === undefined ? {} : { at }) });
  }
}

const LONGEST = 50_000;
// 一次插入的文字有上限，长的切开；不切断一个字，也不留网页不认的控制字符。
export function pieces(text) {
  const clean = text.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, ''), parts = [];
  for (let at = 0; at < clean.length;) {
    let end = Math.min(clean.length, at + LONGEST);
    if (/[\uD800-\uDBFF]/.test(clean[end - 1]) && end < clean.length) end--;
    parts.push(clean.slice(at, end));
    at = end;
  }
  return parts;
}
