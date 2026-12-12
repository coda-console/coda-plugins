// 好友页建节点的小工具：只用 DOM API（createElement / createElementNS / textContent），不拼 HTML。
import qrcode from './vendor/qrcode.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';

const present = children => children.flat().filter(c => c !== null && c !== undefined && c !== false);

function build(node, attrs, children) {
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value); else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...present(children));
  return node;
}

/** replaceChildren，但跳过 null / undefined / false（原生的会把它们当文字插进去）。 */
export const fill = (node, ...children) => node.replaceChildren(...present(children));
export const h = (tag, attrs = {}, ...children) => build(document.createElement(tag), attrs, children);
export const svg = (tag, attrs = {}, ...children) => build(document.createElementNS(SVG_NS, tag), attrs, children);

// 焦点：重画会换掉控件，带稳定标识（data-focus-id）的控件按标识在此刻的文档里找回同一个；不在了或已禁用的不聚焦。
const disabled = node => node.disabled === true || node.getAttribute?.('disabled') != null;
/** 能把焦点放上去的控件（还在文档里、没禁用），否则 null。 */
export const focusable = node => (node && node.isConnected !== false && !disabled(node) ? node : null);
/** 此刻文档里带这个稳定标识、能聚焦的控件。 */
export const byFocusId = id => (id ? focusable(document.querySelector(`[data-focus-id=${JSON.stringify(id)}]`)) : null);
/** 重画：`redraw()` 换掉了此刻有焦点、带稳定标识的控件时，画完把焦点放回同一标识的新控件；它不在了就回到它的 data-focus-return（如菜单项回到菜单按钮）。 */
export function keepFocus(redraw) {
  const active = document.activeElement, id = active?.getAttribute?.('data-focus-id');
  redraw();
  if (id && active.isConnected === false) (byFocusId(id) ?? byFocusId(active.getAttribute('data-focus-return')))?.focus();
}

/** 5×5 几何纹（identiconPattern 的格子）画成矢量 SVG，颜色随 currentColor。 */
export const identiconSvg = grid => svg('svg', { viewBox: '-1 -1 7 7', 'shape-rendering': 'crispEdges', 'aria-hidden': 'true' },
  grid.flatMap((row, r) => row.map((on, c) => (on ? svg('rect', { x: c, y: r, width: 1, height: 1, fill: 'currentColor' }) : null))));

/** 一段文字的二维码，画成矢量 SVG；`label` 是读屏念的名字（邀请码、红包分享码各用各的）。编码库抛错照样抛给调用方。 */
export function qrSvg(text, label) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount(), edge = count + 8;
  let path = '';
  for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) if (qr.isDark(r, c)) path += `M${c} ${r}h1v1h-1z`;
  return svg('svg', { viewBox: `-4 -4 ${edge} ${edge}`, 'shape-rendering': 'crispEdges', role: 'img', 'aria-label': label },
    svg('rect', { x: -4, y: -4, width: edge, height: edge, fill: '#fff' }), svg('path', { d: path, fill: '#000' }));
}
