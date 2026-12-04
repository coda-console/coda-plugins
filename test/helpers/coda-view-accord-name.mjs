// coda-view://lib/v1/accord-name.js 的契约实现（测试用）：Coda 客户端在页面里提供这个模块，仓库里没有它的源码，
// 这里按约定的导出写一份自足的，底层复用协议包的 accord（昵称、尾号），供 test/coda-view-loader.mjs 映射。
import { accordIdentity, identityTitle } from '@coda-console/protocol/accord';

export const ACCORD_NAME_STYLES = Object.freeze({ '8888': 'gold', '6666': 'silver', '0000': 'frost' });
const STYLE_ID = 'coda-accord-name-style';

export const nicknameStyleForTag = tagOrTail => ACCORD_NAME_STYLES[String(tagOrTail ?? '').slice(-4)] ?? 'standard';

// 合法公钥且拼出非空昵称才可能命中；无昵称回退短码恒为 standard。
export function nicknameStyleForAuthor(author) {
  const identity = accordIdentity(author);
  return identity && identity.name !== '' ? nicknameStyleForTag(identity.tail) : 'standard';
}

export function describeAccordName({ author, title, tag } = {}) {
  const text = title ?? identityTitle(author);
  const [, stem = text, suffix = ''] = /^(.*?) ?(#\d+)$/.exec(text) ?? [];
  return { text, stem, suffix, style: author ? nicknameStyleForAuthor(author) : tag ? nicknameStyleForTag(tag) : 'standard' };
}

export function ensureAccordNameStyles(doc = document) {
  if (!doc.head || doc.head.children.some(node => node.attrs?.id === STYLE_ID)) return;
  const style = doc.createElement('style');
  style.setAttribute('id', STYLE_ID);
  style.textContent = '.coda-accord-name{}';
  doc.head.append(style);
}

export function applyAccordName(element, input, { doc = document } = {}) {
  const { text, style } = describeAccordName(input);
  ensureAccordNameStyles(doc);
  element.textContent = text;
  element.setAttribute('data-accord-style', style);
  const base = (element.className || '').split(/\s+/).filter(name => name && !name.startsWith('coda-accord-name'));
  element.className = [...base, 'coda-accord-name', `coda-accord-name--${style}`].join(' ');
  return element;
}

export function renderAccordName(input, { doc = document, tagName = 'span', className = '' } = {}) {
  const element = doc.createElement(tagName);
  element.className = className;
  return applyAccordName(element, input, { doc });
}
