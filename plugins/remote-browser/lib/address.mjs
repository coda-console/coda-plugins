import { Failure, invalid } from './failure.mjs';

const REFUSED = /^(?:file|chrome|chrome-extension|chrome-untrusted|devtools|view-source|javascript|vbscript|data|blob|filesystem|about|ftp|ws|wss|mailto|tel|intent):/i;
const HOST = /^(?:[^\s/?#@]*@)?(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\]|(?:[\p{L}\p{N}_-]+\.)+(?:\p{L}{2,}|xn--[a-z0-9-]+)\.?)(?::\d{1,5})?(?:[/?#]|$)/iu;

// 地址栏里的字变成要打开的网址：写了 http/https 的照写，像网址的补 https，别的协议拒绝，其余用谷歌搜索。
export function address(text) {
  const typed = typeof text === 'string' ? text.trim() : '';
  if (!typed || typed.length > 8192) throw invalid('请输入网址');
  if (/^https?:\/\//i.test(typed)) {
    if (!URL.canParse(typed)) throw invalid('这个网址写得不对');
    return new URL(typed).href;
  }
  if (HOST.test(typed) && !/\s/.test(typed) && URL.canParse(`https://${typed}`)) return new URL(`https://${typed}`).href;
  if (REFUSED.test(typed) || /^[a-z][a-z0-9+.-]*:\/\//i.test(typed)) throw new Failure(400, 'blocked_scheme', '只能打开 http 和 https 网页');
  return `https://www.google.com/search?q=${encodeURIComponent(typed)}`;
}

// 网页自己跳到的地方：顶层页面只许是网页、空白页、网页自己生成的内容，和 Chrome 的加载失败页。
export const allowed = url => /^(?:https?:|about:blank|about:srcdoc|blob:https?:|data:|chrome-error:)/i.test(url) || url === '';
export const web = url => /^https?:/i.test(url);
