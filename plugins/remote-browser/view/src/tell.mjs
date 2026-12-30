// 告诉旁边会话的 Agent：用户在远程浏览器里打开着哪一页。只说当前标签页的标题与地址，停稳了才说；用户在这个会话旁边动手之前不说。
export const SETTLED = 2000;
const TITLE = 80;

// 说的那一句；空白页与 http(s) 以外的没有。地址只留协议、主机和路径：用户名密码、查询串和 # 之后的部分常带令牌。
export function lineOf({ url, title }) {
  let at;
  try { at = new URL(url); } catch { return null; }
  if (!['http:', 'https:'].includes(at.protocol)) return null;
  const text = [...title.replace(/[\s\p{Cc}]+/gu, ' ').trim()];
  // 网页没写标题时 Chrome 拿网址当标题（http 的省掉协议，查询串还解了码）：那不是标题，也不能照抄。
  const bare = text.join('').replace(/^https?:\/\//i, ''), address = bare === at.host || bare.startsWith(`${at.host}/`) || /^\S*[.:]\S*\/.*[?#]/.test(bare);
  const name = address ? '' : text.length > TITLE ? `${text.slice(0, TITLE - 1).join('')}…` : text.join('');
  return `用户在远程浏览器里打开着${name && `「${name}」`}：${at.protocol}//${at.host}${at.pathname}`;
}

export class Teller {
  #coda; #session = null; #acted = false; #line = null; #loading = false; #timer; #said = new Map();
  constructor(coda) { this.#coda = coda; }
  // 旁边的会话；换了一个，在那边动手之前不补说。
  #beside() {
    const now = this.#coda.context?.session ?? null;
    if (now !== this.#session) { this.#session = now; this.#acted = false; }
    return now;
  }
  // 用户动手了。
  act() {
    this.#beside();
    if (this.#acted) return;
    this.#acted = true;
    this.#wait();
  }
  // 当前标签页现在的样子。
  see(page) {
    this.#beside();
    const line = lineOf(page);
    if (line === this.#line && page.loading === this.#loading) return;
    this.#line = line;
    this.#loading = page.loading;
    this.#wait();
  }
  // 连接没了：等着说的不说了，下次连上要重新动手。
  quit() {
    this.#acted = false;
    clearTimeout(this.#timer);
  }
  #wait() {
    clearTimeout(this.#timer);
    if (this.#acted && this.#line && !this.#loading) this.#timer = setTimeout(() => this.#say(), SETTLED);
  }
  #say() {
    const session = this.#beside(), text = this.#line;
    if (!session || !this.#acted || this.#said.get(session) === text) return;
    this.#said.set(session, text);
    // 旧版 Coda 没有这个操作、好友打开的页面不给调：说不成就算了。
    Promise.resolve(this.#coda.call({ kind: 'coda/thread@1', id: session }, 'tell', { text, key: 'page' })).catch(() => {});
  }
}
