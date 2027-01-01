// 逐位滚动的数字：只动变了的那几位，9 到 0 也往上滚；位数变了就整个换掉。读屏与取文字用的是藏起来的完整数字，滚动的各位只是画面（数字画在 CSS 里）。
import { create, h, still, widget } from './dom.mjs';

const shift = at => `translateY(${-at * 5}%)`;   // 一条上 20 位，一位占 5%；按自身高度算，行高被取整也不会错位

// 不带过渡地放到某一位上。
function rest(strip, at) {
  strip.style.transition = 'none';
  strip.style.transform = shift(at);
  strip.offsetHeight;   // 让上面两行先生效，再恢复过渡
  strip.style.transition = '';
}

const digits = new WeakMap();   // .roll 节点 → { text, full, cols }

function set(node, text) {
  const state = digits.get(node);
  if (state.text?.length !== text.length) {
    state.cols = [...text].map(char => {
      if (char === ',') return { node: create(h('span', { class: 'comma' })) };
      const strip = create(h('span', { class: 'strip' })), col = { node: create(h('span', { class: 'col' }, strip)), strip, at: Number(char), over: false };
      strip.style.transform = shift(col.at);
      strip.addEventListener('transitionend', () => { col.over = false; rest(strip, col.at); });
      return col;
    });
    state.face.replaceChildren(...state.cols.map(col => col.node));
  } else {
    [...text].forEach((char, i) => {
      const col = state.cols[i], to = Number(char);
      if (!col.strip || to === col.at) return;
      if (still()) { col.at = to; return rest(col.strip, to); }
      if (col.over) rest(col.strip, col.at);   // 上一次滚到了下一圈（10～19）、还没归位
      col.over = to < col.at;
      col.at = to;
      col.strip.style.transform = shift(col.over ? to + 10 : to);
    });
  }
  state.full.data = state.text = text;
}

function make(text) {
  const full = new Text(''), face = create(h('span', { class: 'face', 'aria-hidden': 'true' }));
  const node = create(h('span', { class: 'roll' }, h('span', { class: 'sr' }, full), face));
  digits.set(node, { text: null, full, face, cols: [] });
  set(node, text);
  return node;
}

/** 一个会滚动的数字，`text` 是写好千分位的完整数字。 */
export const rolling = text => widget(make, [text], set);
