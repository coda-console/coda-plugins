// Accord 昵称的统一呈现（WebView 标准库 coda-view://lib/v1/accord-name.js）的适配：旧版客户端没有这个模块，静态 import 会让整页加载失败，
// 所以页面先用普通文字渲染，模块加载成功后再通知页面重画；加载失败就一直用普通文字。
import { isAuthor } from 'coda-view://lib/v1/accord.js';

let lib = null;

/** 异步加载标准库；成功后调一次 `onReady`（页面据此重画），失败（旧版客户端没有这个模块）静默保持普通文字。 */
export function loadAccordName(onReady) {
  import('coda-view://lib/v1/accord-name.js').then(module => { lib = module; onReady(); }, () => {});
}

/** 一个昵称节点：`title` 是已算好的展示名，`author` 是合法 Accord 公钥时才套统一样式；没有公钥、不是公钥（或标准库还没到）时只是带文字的普通节点。 */
export function accordName({ author, title }, { tagName = 'span', className = '' } = {}) {
  if (lib && isAuthor(author)) return lib.renderAccordName({ author, title }, { doc: document, tagName, className });
  const node = document.createElement(tagName);
  if (className) node.className = className;
  node.textContent = title;
  return node;
}
