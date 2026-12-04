// 头顶列表的节点（plugins/space-butler/view/list.js）：dataset 是只读属性，只能往里写键，不能整个赋值。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { listNodes } from '../../../plugins/space-butler/view/list.js';

// 模拟 DOM：dataset 只有 getter，整个赋值就在严格模式里抛 TypeError。
const doc = { createElement: tag => {
  const store = {}, node = { tag, children: [], append(...kids) { node.children.push(...kids); } };
  Object.defineProperty(node, 'dataset', { get: () => store, enumerable: true });
  return node;
} };
const ui = { busy: false, error: null, settingsOpen: false };
const buttons = nodes => nodes.filter(node => node.tag === 'button');

test('菜单：会话、控制面、收起、设置都渲染出带 act 的按钮，设置展开一行提示', () => {
  const world = { pendingCount: 2, threads: [{ id: 't1', title: '一个会话', running: true, needsAction: false }], project: { status: 'ready', id: 'p', missingAdmin: true, notEmpty: false } };
  const nodes = listNodes(doc, 'menu', world, ui);
  assert.deepEqual(buttons(nodes).map(node => [node.dataset.act, node.dataset.id]), [['thread', 't1'], ['control', undefined], ['tuck', undefined], ['settings', undefined]]);
  assert.equal(nodes.filter(node => node.tag === 'div').length, 1, '缺 coda-admin 的提示行');
  const open = listNodes(doc, 'menu', world, { ...ui, settingsOpen: true });
  assert.ok(open.some(node => node.textContent === '前往 Coda → 设置 → 插件 → 空间管家'));
});

test('多候选目录：每个候选一个 select 按钮，带目录 ID', () => {
  const world = { project: { status: 'ambiguous', candidates: [{ id: 'a', name: '管家 A' }, { id: 'b', name: '' }] } };
  assert.deepEqual(buttons(listNodes(doc, 'candidates', world, ui)).map(node => [node.dataset.act, node.dataset.id]), [['select', 'a'], ['select', 'b']]);
});

test('同名候选目录：名称后另起一段不收缩的 ID 前 8 位，各自点到自己的 ID；不重名的保持原名', () => {
  const long = '空间管家'.repeat(20);
  const world = { project: { status: 'ambiguous', candidates: [
    { id: '11111111-aaaa', name: long }, { id: '22222222-bbbb', name: long }, { id: '33333333-cccc', name: '别的' }] } };
  const shown = buttons(listNodes(doc, 'candidates', world, ui))
    .map(node => [node.dataset.id, ...node.children.map(span => [span.className ?? '', span.textContent])]);
  assert.deepEqual(shown, [
    ['11111111-aaaa', ['', long], ['short-id', '11111111']],
    ['22222222-bbbb', ['', long], ['short-id', '22222222']],
    ['33333333-cccc', ['', '别的']],
  ]);
  const css = readFileSync(new URL('../../../plugins/space-butler/view/butler.html', import.meta.url), 'utf8');
  assert.match(css, /#list \.short-id \{[^}]*flex-shrink: 0/, '短 ID 不收缩');
  assert.match(css, /#list button span:first-child \{[^}]*text-overflow: ellipsis; white-space: nowrap/, '只省略名称');
});

test('准备面板：一个按钮，忙碌时禁用，出错时多一行错误', () => {
  const [button] = listNodes(doc, 'prepare', { project: { status: 'missing' } }, ui);
  assert.deepEqual([button.dataset.act, button.disabled, button.textContent], ['prepare', false, '准备管家目录']);
  const busy = listNodes(doc, 'prepare', {}, { ...ui, busy: true });
  assert.deepEqual([busy[0].disabled, busy[0].textContent], [true, '正在准备…']);
  const failed = listNodes(doc, 'prepare', {}, { ...ui, error: '没发出去' });
  assert.equal(failed[1].textContent, '没发出去');
  const [again] = listNodes(doc, 'prepare', {}, { ...ui, reused: true });
  assert.deepEqual([again.dataset.act, again.textContent], ['prepare', '重新发起'], '复用了旧提议：可以重新发起');
});
