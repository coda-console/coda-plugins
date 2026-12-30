// 告诉旁边会话的 Agent：用户在远程浏览器里打开着哪一页。只说当前标签页的标题与地址，停稳了才说；用户在这个会话旁边动手之前不说。
export const SETTLED = 2000;
const TITLE = 80;
const ADDRESS = 300;
const TAIL = 100;

const flat = text => text.replace(/[\s\p{Cc}]+/gu, ' ').trim();
// 能解的百分号编码解开，解不了的原样留着。
const decoded = text => text.replace(/(%[\da-f]{2})+/gi, run => { try { return decodeURIComponent(run); } catch { return run; } });
// 像令牌的参数值：连写 16 个字以上、没有空白，不看是数字、字母还是汉字。长的中文搜索词因此也丢标题：宁可少说。
const token = value => /^\S{16,}$/u.test(value);

// 标题里有没有地址上要去掉的那部分（网页常把参数写进标题）：查询串或片段整段，或者其中某个像令牌的参数值。
// 三个字以内的不比：#1、#/ 这样的到处都有，比了会丢掉正常的标题。
function echoes(title, at) {
  return [at.search.slice(1), at.hash.slice(1)].some(part => {
    const values = part.split('&').map(pair => pair.slice(pair.indexOf('=') + 1)).filter(value => token(decoded(value)));
    // 表单里的 + 是空格：整段照着换了再比一次；单个值不换：+ 连起来的长搜索词，不会对上带空格的标题。
    return [part, decoded(part.replaceAll('+', ' ')), ...values].some(piece => [piece, decoded(piece)].map(flat).some(form => form.length > 3 && title.includes(form)));
  });
}

// 说的那一句；空白页与 http(s) 以外的没有。地址只留协议、主机和路径：用户名密码、查询串和 # 之后的部分常带令牌。
// 地址超过 ADDRESS 字截掉中间，留着末尾：整句超了 tell 的上限会被拒，Agent 那边就停在上一页。
export function lineOf({ url, title }) {
  let at;
  try { at = new URL(url); } catch { return null; }
  if (!['http:', 'https:'].includes(at.protocol)) return null;
  const text = [...flat(title)];
  // 网页没写标题时 Chrome 拿网址当标题（http 的省掉协议，查询串还解了码）：那不是标题，也不能照抄。
  const bare = text.join('').replace(/^https?:\/\//i, ''), address = bare === at.host || bare.startsWith(`${at.host}/`) || /^\S*[.:]\S*\/.*[?#]/.test(bare);
  const name = address || echoes(text.join(''), at) ? '' : text.length > TITLE ? `${text.slice(0, TITLE - 1).join('')}…` : text.join('');
  const where = `${at.protocol}//${at.host}${at.pathname}`;
  return `用户在远程浏览器里打开着${name && `「${name}」`}：${where.length > ADDRESS ? `${where.slice(0, ADDRESS - TAIL - 1)}…${where.slice(-TAIL)}` : where}`;
}

export class Teller {
  #coda; #session = null; #acted = false; #line = null; #place = null; #loading = false; #timer; #said = new Map();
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
    // 是不是同一页按整个地址认（不带查询串和 #，只在内存里比）：很长的地址截断后说法会一样。
    const line = lineOf(page), at = line && new URL(page.url), place = line && line + at.origin + at.pathname;
    if (place === this.#place && page.loading === this.#loading) return;
    this.#line = line;
    this.#place = place;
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
    const session = this.#beside(), text = this.#line, place = this.#place;
    if (!session || !this.#acted || this.#said.get(session) === place) return;
    // 发出去就记下：还没答时回到上一页也要说。
    this.#said.set(session, place);
    // 旧版 Coda 没有这个操作、好友打开的页面不给调：说不成就算了，不重试；那一页不算说过，下次停稳照说。
    Promise.resolve(this.#coda.call({ kind: 'coda/thread@1', id: session }, 'tell', { text, key: 'page' }))
      .catch(() => { if (this.#said.get(session) === place) this.#said.delete(session); });
  }
}
