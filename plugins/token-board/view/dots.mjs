// 「几个在跑」前面的小圆点：一个会话一个点，多过 8 个只画 6 个、越往后越淡，准数看文字。用量涨了就轮流亮一个。
import { create, h, still, widget } from './dom.mjs';

const MOST = 8, FEW = 6, FLASH = [{ opacity: 1, transform: 'scale(1.5)' }, { opacity: 1, offset: 0.4 }, {}];
const states = new WeakMap();   // .dots 节点 → { value, turn }

function set(node, count, value, color) {
  const state = states.get(node), many = count > MOST, size = many ? FEW : count;
  while (node.children.length > size) node.lastChild.remove();
  while (node.children.length < size) node.append(create(h('i')));
  [...node.children].forEach((dot, i) => { dot.style.background = color; dot.style.opacity = many && i >= 3 ? (i >= 5 ? 0.12 : 0.24) : 0.38; });
  if (size && value > state.value && !still()) node.children[state.turn++ % size].animate(FLASH, { duration: 1000, easing: 'ease-out' });
  state.value = value;
}
function make(...args) {
  const node = create(h('span', { class: 'dots', 'aria-hidden': 'true' }));
  states.set(node, { value: Infinity, turn: 0 });
  set(node, ...args);
  return node;
}

/** `count` 个在跑，`value` 是这一栏的用量，`color` 是它在曲线上的颜色。 */
export const dots = (count, value, color) => widget(make, [count, value, color], set);
