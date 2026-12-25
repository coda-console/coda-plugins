// 在 Node 里跑用页面库写的插件页面：jsdom 加编译产物 view/<名字>.js 和 scripts/view-kit/v1 里真的页面库（地址由 test/coda-view-loader.mjs 映射）。
//   const page = await openView(t, 'plugins/metrics/view/index.js', coda)
// coda 是测试自己给的假桥；每次打开都是一份新的页面和页面库，React 全程只有一份。
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
// 页面跑在没有来源的沙箱里，取 localStorage、sessionStorage 会抛，这里也不给。
for (const name of Object.getOwnPropertyNames(window)) if (!(name in globalThis) && !name.endsWith('Storage')) globalThis[name] = window[name];

// 页面库直接用的几样全局：jsdom 把监听挂在原型上，没有 matchMedia 和 animate。animate 记下页面库标出过的元素。
for (const name of ['addEventListener', 'removeEventListener']) globalThis[name] = window[name].bind(window);
window.matchMedia = globalThis.matchMedia = () => ({ matches: false });
export const lit = [];
window.Element.prototype.animate = function () { lit.push(this); };

// 等页面把已经到了的回包、重画和展开收起都做完；没有真的计时，每一帧算过了 50 毫秒。
let frame = 0;
window.requestAnimationFrame = globalThis.requestAnimationFrame = callback => setImmediate(() => callback(frame += 50));
window.cancelAnimationFrame = globalThis.cancelAnimationFrame = clearImmediate;
export const flush = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); };

let opened = 0;

export async function openView(t, path, coda) {
  window.coda = coda;
  await import(`${new URL(`../../${path}`, import.meta.url).href}?page=${++opened}`);
  const root = document.body.lastElementChild;
  t.after(() => root.remove());
  await flush();
  const all = (selector, within = root) => [...within.querySelectorAll(selector)];
  const button = (label, within) => all('button', within).find(node => node.textContent === label);
  const field = label => root.querySelector(`[aria-label="${label}"]`);
  return {
    root, all, button, field,
    text: () => root.textContent,
    /** 点一个按钮（文字或元素），等页面画完。 */
    async click(target, within) {
      (typeof target === 'string' ? button(target, within) : target).click();
      await flush();
    },
    /** 把一个输入框改成 value，等页面画完。 */
    async type(label, value) {
      const node = field(label);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value);
      node.dispatchEvent(new window.Event('input', { bubbles: true }));
      await flush();
    },
  };
}
/** 按不动：disabled，或正在做（还留着焦点，所以是 aria-disabled）。 */
export const off = button => button.disabled || button.getAttribute('aria-disabled') === 'true';
