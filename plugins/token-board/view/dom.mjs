// 页面的节点：`h`、`s` 只描述要什么，`draw` 拿它和上次画的比，同一个键沿用同一个节点，只改变了的属性与文字，只挪换了位置的节点。
// 这样重画不打断动画，也不丢滚动位置、焦点与悬停。文字一律是文本节点，不拼 innerHTML。
const SVG = 'http://www.w3.org/2000/svg';

class Element { constructor(tag, { key, slide = false, ...attrs }, children, svg) { Object.assign(this, { tag, key, slide, attrs, children, svg }); } }
class Widget { constructor(make, args, update, key) { Object.assign(this, { make, args, update, key }); } }

/** 一个元素：`key` 是它在同级里的身份（没写就按位置），`slide` 让换了次序的子节点从旧位置滑过来，`style` 是样式对象，`on*` 是监听器；子项可以是文字、数组、真实节点，空值不画。 */
export const h = (tag, attrs = {}, ...children) => new Element(tag, attrs, children, false);
export const s = (tag, attrs = {}, ...children) => new Element(tag, attrs, children, true);
/** 自己管内部的节点：`make(...args)` 造一次；参数变了有 `update` 就调 `update(node, ...args)`，没有就重造。 */
export const widget = (make, args, update, key) => new Widget(make, args, update, key);

/** 此刻该不该直接落位、不做动画：系统要求减弱动态效果，或页面看不见。 */
export const still = () => document.hidden || Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
const MOTION = { duration: 480, easing: 'cubic-bezier(.2,.8,.2,1)' };

const drawn = new WeakMap();   // 节点 → 上次画它用的描述、子节点 `{ slot, node }` 与当前的监听器
const empty = value => value === undefined || value === null || value === false;

function slots(children, prefix = '', found = []) {
  children.forEach((child, i) => {
    if (empty(child)) return;
    if (Array.isArray(child)) slots(child, `${prefix}${i}.`, found);
    else found.push([`${prefix}${child.key ?? `#${i}`}`, child]);
  });
  return found;
}

const fits = (node, want) => {
  const was = drawn.get(node)?.want;
  if (want instanceof Element) return was instanceof Element && was.tag === want.tag && was.svg === want.svg;
  if (want instanceof Widget) return was instanceof Widget && was.make === want.make && (Boolean(want.update) || was.args.every((arg, i) => arg === want.args[i]));
  return typeof want === 'object' ? node === want : typeof was === 'string';
};

/** 按描述造一个新节点。 */
export function create(want) {
  if (want instanceof Element) {
    const node = want.svg ? document.createElementNS(SVG, want.tag) : document.createElement(want.tag);
    drawn.set(node, { want: new Element(want.tag, {}, [], want.svg), kids: [], on: {} });
    patch(node, want);
    return node;
  }
  if (want instanceof Widget) {
    const node = want.make(...want.args);
    drawn.set(node, { want });
    return node;
  }
  if (typeof want === 'object') return want;
  const node = new Text(String(want));
  drawn.set(node, { want: String(want) });
  return node;
}

/** 把已画的节点改成新的描述。 */
export function patch(node, want) {
  const state = drawn.get(node);
  if (!state) return;   // 别处造的真实节点，原样留着
  const was = state.want;
  if (want instanceof Widget) {
    if (want.args.some((arg, i) => arg !== was.args[i])) want.update(node, ...want.args);
  } else if (want instanceof Element) {
    for (const key of Object.keys({ ...was.attrs, ...want.attrs })) {
      const value = want.attrs[key], old = was.attrs[key];
      if (key === 'style') {
        for (const name of Object.keys({ ...old, ...value })) if (value?.[name] !== old?.[name]) node.style[name] = value?.[name] ?? '';
      } else if (key.startsWith('on')) {
        const type = key.slice(2);
        if (!(type in state.on)) node.addEventListener(type, event => state.on[type]?.(event));
        state.on[type] = value;
      } else if (value !== old) {
        if (empty(value)) node.removeAttribute(key); else node.setAttribute(key, value === true ? '' : value);
      }
    }
    draw(node, want.children, want.slide);
  } else if (String(want) !== was) { node.data = String(want); want = String(want); }
  state.want = want;
}

// 新次序里不用挪的那些：旧位置的最长递增子序列。
function settled(order) {
  const best = order.map(() => 1), from = order.map(() => -1);
  let end = -1;
  order.forEach((at, i) => {
    if (at < 0) return;
    for (let j = 0; j < i; j++) if (order[j] >= 0 && order[j] < at && best[j] + 1 > best[i]) { best[i] = best[j] + 1; from[i] = j; }
    if (end < 0 || best[i] > best[end]) end = i;
  });
  const keep = new Set();
  for (; end >= 0; end = from[end]) keep.add(end);
  return keep;
}

/** 让 `parent` 里正好是这些子项。 */
export function draw(parent, children, slide = false) {
  if (!drawn.has(parent)) drawn.set(parent, { kids: [], on: {} });
  const state = drawn.get(parent), old = state.kids, at = new Map(old.map((kid, i) => [kid.slot, i]));
  const kept = [], kids = slots(children).map(([slot, want]) => {
    const i = at.get(slot) ?? -1, reuse = i >= 0 && fits(old[i].node, want);
    kept.push(reuse ? i : -1);
    return { slot, want, node: reuse ? old[i].node : null };
  });
  const keep = settled(kept), moved = kept.some((i, n) => i >= 0 && !keep.has(n));
  const tops = slide && moved && !still() ? new Map(kids.filter(kid => kid.node).map(({ node }) => [node, node.offsetTop])) : null;
  const staying = new Set(kids.map(kid => kid.node));
  for (const { node } of old) if (!staying.has(node)) node.remove();
  const reused = kids.filter(kid => kid.node);
  for (const kid of kids) kid.node ??= create(kid.want);
  for (let i = kids.length - 1; i >= 0; i--) if (!keep.has(i)) parent.insertBefore(kids[i].node, kids[i + 1]?.node ?? null);
  // 先挪好、让位置生效，再改内容：挪动会取消节点里的过渡，反过来做的话，换位的那一栏数字就不滚动了。
  if (tops) parent.offsetTop;
  for (const { node, want } of reused) patch(node, want);
  for (const kid of kids) delete kid.want;
  state.kids = kids;
  for (const [node, top] of tops ?? []) if (top !== node.offsetTop) node.animate([{ transform: `translateY(${top - node.offsetTop}px)` }, { transform: 'none' }], MOTION);
}
