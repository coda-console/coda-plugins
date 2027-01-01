// 本插件的页面保留节点、只改变了的部分，共用的假 DOM（../view-dom.mjs）之外还用到挪动、移除节点与文本节点，在这里补上。
import { FakeNode, deferred, flush, openPage } from '../view-dom.mjs';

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

export { FakeNode, deferred, flush, openPage };
