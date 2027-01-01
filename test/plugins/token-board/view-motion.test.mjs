// 动效：名次变了那一栏滑过去、数字逐位滚动；系统要求减弱动态效果、或页面看不见时直接落位。读屏读到的始终是完整的新数字。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeNode } from './dom.mjs';
import { draw, h } from '../../../plugins/token-board/view/dom.mjs';
import { rolling } from '../../../plugins/token-board/view/roller.mjs';

// 一栏高 78，按它在列表里的位置给出 offsetTop。
Object.defineProperty(FakeNode.prototype, 'offsetTop', { configurable: true, get() { return (this.parentNode?.children.indexOf(this) ?? 0) * 78; } });

function swap(t, { reduced = false, hidden = false } = {}) {
  const saved = [globalThis.document, globalThis.matchMedia], moves = [];
  globalThis.document = { hidden, createElement: tag => new FakeNode(tag) };
  globalThis.matchMedia = () => ({ matches: reduced });
  FakeNode.prototype.animate = function (frames) { moves.push([this.textContent, frames[0].transform]); };
  t.after(() => { [globalThis.document, globalThis.matchMedia] = saved; delete FakeNode.prototype.animate; });
  const root = new FakeNode('main'), list = rows => draw(root, [h('div', { slide: true }, rows.map(([name, total]) => h('div', { key: name }, h('b', {}, name), rolling(total))))]);
  list([['a', '1,299'], ['b', '1,200']]);
  list([['b', '1,300'], ['a', '1,299']]);
  return { moves, root };
}
const find = (node, name, found = []) => { for (const child of node.children ?? []) { if (child.attrs?.class === name) found.push(child); find(child, name, found); } return found; };

test('名次变了的那一栏从旧位置滑过来；读屏读到完整的新数字，滚动的画面不进读屏', t => {
  const { moves, root } = swap(t);
  assert.deepEqual(moves.map(([, from]) => from).sort(), ['translateY(-78px)', 'translateY(78px)']);
  assert.deepEqual(find(root, 'sr').map(node => node.textContent), ['1,300', '1,299']);
  assert.ok(find(root, 'face').every(node => node.attrs['aria-hidden'] === 'true'));
});

test('减弱动态效果、页面不可见：不滑动，次序与数字照样是新的', t => {
  for (const options of [{ reduced: true }, { hidden: true }]) {
    const { moves, root } = swap(t, options);
    assert.deepEqual(moves, [], JSON.stringify(options));
    assert.deepEqual(find(root, 'sr').map(node => node.textContent), ['1,300', '1,299']);
  }
});
