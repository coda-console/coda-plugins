// 管理页共用的 DOM 小工具。外来文字只经 textContent / 文本节点渲染，从不拼 innerHTML。
const build = (node, attrs, children) => {
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value); else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
  return node;
};
export const h = (tag, attrs = {}, ...children) => build(document.createElement(tag), attrs, children);
// 原生 replaceChildren 会把 null、数组当文字插进去：重画都经它，先摊平、去掉空的。
export const fill = (node, ...children) => node.replaceChildren(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
export const message = error => String(error?.message ?? error);
export const empty = (text, small) => h('p', { class: small ? 'empty small' : 'empty' }, text);
export const tag = (text, kind) => h('span', { class: `tag${kind ? ` ${kind}` : ''}` }, text);
// 一律 type="button"：页面里没有表单提交，文本框里按回车不会触发任何按钮。
export const act = (text, onclick, extra = {}) => h('button', { class: 'act', type: 'button', onclick, ...extra }, text);
