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
const ui = { busy: false, prepared: null, settingsOpen: false };
const buttons = nodes => nodes.filter(node => node.tag === 'button');

test('菜单：会话、收起、设置都渲染出带 act 的按钮，设置展开一行提示', () => {
  const world = { pendingCount: 2, threads: [{ id: 't1', title: '一个会话', running: true, needsAction: false }], project: { status: 'ready', id: 'p', missingControl: true, notEmpty: false } };
  const nodes = listNodes(doc, 'menu', world, ui);
  assert.deepEqual(buttons(nodes).map(node => [node.dataset.act, node.dataset.id]), [['thread', 't1'], ['tuck', undefined], ['settings', undefined]]);
  assert.deepEqual(nodes.filter(node => node.tag === 'div').map(node => node.textContent), ['2 项操作等你批准：在发起它的会话里，或在信箱里', '这个目录没有开启「控制面」插件，去它的环境页打开']);
  const open = listNodes(doc, 'menu', world, { ...ui, settingsOpen: true });
  assert.ok(open.some(node => node.textContent === '改 Agent 和角色：在「设置 › 环境」里打开这台电脑的页面，展开「空间管家」。浮窗开关「显示空间管家」：Mac 在「设置 › 通用」，iPhone 在「设置」首页。'));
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

test('准备面板：未决前一个按钮，忙碌时只剩禁用的「正在准备…」；排进待签、复用、结果不明、拒绝与没发起各有说明和出口', () => {
  const shown = prepared => listNodes(doc, 'prepare', { project: { status: 'missing' } }, { ...ui, prepared })
    .map(node => (node.tag === 'button' ? [node.dataset.act, node.textContent] : ['note', node.className, node.textContent]));
  assert.deepEqual(shown(null), [['prepare', '准备管家目录']]);
  const busy = listNodes(doc, 'prepare', {}, { ...ui, busy: true, prepared: { kind: 'unknown', text: '旧的' } });
  assert.deepEqual(busy.map(node => [node.tag, node.disabled, node.textContent]), [['button', true, '正在准备…']], '在途只有一个禁用按钮，没有别的出口');
  assert.deepEqual(shown({ kind: 'open' }), [['note', 'note', '已提交：你在 Coda 的信箱里批准后才会创建管家目录。'], ['close', '知道了']], '送达不是批准');
  assert.deepEqual(shown({ kind: 'reused', force: true }).map(row => row[0]), ['note', 'close', 'prepare']);
  assert.equal(shown({ kind: 'reused', force: true })[2][1], '重新发起', '复用了旧提议：可以重新发起');
  const unknown = shown({ kind: 'unknown', text: '等了很久没有回音', force: false });
  assert.deepEqual(unknown.map(row => row[0]), ['note', 'close', 'prepare'], '先核对、后重试');
  assert.deepEqual(unknown.slice(1), [['close', '知道了'], ['prepare', '核对并重试准备']], '重试的按钮写明是重试准备');
  assert.equal(unknown[0][2], '结果不明（等了很久没有回音）：可能已经提交，请先看 Coda 的信箱。「核对并重试准备」会先查待签：有可复用的就沿用那一条；'
    + '读不到待签就不提议；目录仍缺且没有可复用的，会提交一条新的待签提议。只有你本人在信箱里批准后才会创建管家目录。');
  assert.match(unknown[0][2], /目录仍缺且没有可复用的，会提交一条新的待签提议/, '点之前就知道可能新提一条');
  assert.match(unknown[0][2], /只有你本人在信箱里批准后才会创建管家目录/, '提议不是批准');
  assert.doesNotMatch(unknown[0][2], /没有待签/, '读不到待签不说成没有待签');
  assert.deepEqual(shown({ kind: 'rejected', text: '没有权限', force: false }), [['note', 'note err', '控制面拒绝了：没有权限。可以重试。'], ['prepare', '准备管家目录']]);
  assert.deepEqual(shown({ kind: 'error', text: '没发出去', force: false }), [['note', 'note err', '没发出去'], ['prepare', '准备管家目录']]);
});
