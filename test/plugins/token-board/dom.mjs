// 本插件的页面保留节点、只改变了的部分，共用的假 DOM（../view-dom.mjs）之外还用到挪动、移除节点与文本节点，在这里补上。
import { FakeNode, deferred, flush, openPage as open } from '../view-dom.mjs';

class FakeText extends FakeNode {
  constructor(text) { super('#text'); this._text = String(text); }
  get data() { return this._text; }
  set data(value) { this._text = String(value); }
}
globalThis.Text = FakeText;
Object.assign(FakeNode.prototype, {
  insertBefore(node, next) {
    node.remove();
    const at = next ? this.children.indexOf(next) : this.children.length;
    if (at < 0) throw new Error('insertBefore：参照节点不在这个父节点里');
    this.children.splice(at, 0, node);
    node.parentNode = this;
  },
  remove() {
    const list = this.parentNode?.children;
    if (list) list.splice(list.indexOf(this), 1);
    this.parentNode = undefined;
  },
});

Object.defineProperty(FakeNode.prototype, 'lastChild', { get() { return this.children.at(-1); } });

// 页面开的记录流：默认都回 404（这台没有实时，页面立刻照目录画）；给了 `live` 就由测试来答，没答之前一直等着。
// `page.streams` 按先后是每次的 `{ url, signal, send(...帧), end(), fail(状态码) }`。
async function openPage(t, path, coda, { live = false } = {}) {
  const streams = [], real = globalThis.fetch;
  globalThis.fetch = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
    let body;
    const answer = () => { if (!body) resolve(new Response(new ReadableStream({ start: controller => { body = controller; signal.addEventListener('abort', () => { try { controller.error(signal.reason); } catch {} }); } }))); };
    streams.push({ url, signal, send(...frames) { answer(); for (const frame of frames) body.enqueue(new TextEncoder().encode(frame === null ? '\n' : `${JSON.stringify(frame)}\n`)); }, end() { answer(); body.close(); }, fail: status => resolve({ ok: false, status }) });
    if (!live) streams.at(-1).fail(404);
  });
  const page = { streams };
  // 页面看得见、看不见。一个用例开了几页时，收尾的时候全局的 document 已经不是这一页的，先换回来。
  let own;
  page.see = visible => {
    const now = globalThis.document;
    globalThis.document = own;
    own.hidden = !visible;
    page.dispatch('visibilitychange');
    globalThis.document = now;
  };
  t.after(() => { page.see(false); globalThis.fetch = real; });   // 看不见了，页面自己关掉流，不再重连
  Object.assign(page, await open(t, path, coda));
  own = globalThis.document;
  return page;
}

export { FakeNode, deferred, flush, openPage };
