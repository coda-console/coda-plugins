// 只给了键名的按键，补上 Chrome 要的键码与文字。
const NAMED = { Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Pause: 19, CapsLock: 20, Escape: 27, ' ': 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46, Meta: 91, ContextMenu: 93,
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 112 + i])) };
const TEXT = { Enter: '\r', Tab: '\t' };
const ALT = 1, CTRL = 2, META = 4;

export function keyEvent({ phase, key, code, keyCode, modifiers, repeat }) {
  const single = [...key].length === 1, text = modifiers & (ALT | CTRL | META) ? undefined : TEXT[key] ?? (single ? key : undefined);
  const windowsVirtualKeyCode = keyCode ?? NAMED[key] ?? (/^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0);
  return { type: phase === 'up' ? 'keyUp' : text === undefined ? 'rawKeyDown' : 'keyDown', key, code: code ?? (single ? '' : key), windowsVirtualKeyCode, modifiers,
    ...(phase === 'down' && text !== undefined ? { text } : {}), ...(repeat ? { autoRepeat: true } : {}) };
}
