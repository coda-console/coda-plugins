// 头顶那块里的列表（菜单、准备按钮、候选目录）的节点：`doc` 是 document，`dataset` 只能写进 node.dataset，不能整个赋值。
import { menuModel } from './rules.js';

export const el = (doc, tag, props = {}, ...children) => {
  const { dataset, ...rest } = props, node = doc.createElement(tag);
  Object.assign(node, rest);
  if (dataset) Object.assign(node.dataset, dataset);
  node.append(...children.filter(Boolean));
  return node;
};

const row = (doc, label, tag, act, dataset = {}) => el(doc, 'button', { dataset: { act, ...dataset } }, el(doc, 'span', { textContent: label }),
  tag ? el(doc, 'span', { className: `tag${tag.alert ? ' alert' : ''}`, textContent: tag.text }) : null);

/** 当前面板（'menu'、'prepare'、'candidates'）要显示的节点；`ui` 是 `{ busy, error, reused, settingsOpen }`，`world` 是 main.mjs 推来的状态。 */
export function listNodes(doc, panel, world, ui) {
  if (panel === 'prepare') {
    const label = ui.busy ? '正在准备…' : ui.reused ? '重新发起' : '准备管家目录';
    return [el(doc, 'button', { className: 'primary', disabled: ui.busy, textContent: label, dataset: { act: 'prepare' } }),
      ui.error ? el(doc, 'div', { className: 'note err', textContent: ui.error }) : null].filter(Boolean);
  }
  if (panel === 'candidates') {
    // 同名的候选在名称后附上 ID 前 8 位（单独一段、不收缩，名称再长也省略名称而不是它），好分得清。
    const candidates = world.project?.candidates ?? [], names = candidates.map(each => each.name);
    const twin = each => each.name && names.indexOf(each.name) !== names.lastIndexOf(each.name);
    return candidates.map(each => {
      const node = row(doc, each.name || each.id, null, 'select', { id: each.id });
      if (twin(each)) node.append(el(doc, 'span', { className: 'short-id', textContent: each.id.slice(0, 8) }));
      return node;
    });
  }
  const model = menuModel(world);
  return [
    ...model.threads.map(each => row(doc, each.title, each.needsAction ? { text: '等你', alert: true } : each.running ? { text: '在跑' } : null, 'thread', { id: each.id })),
    model.threads.length ? el(doc, 'hr') : null,
    row(doc, '控制面', model.control ? { text: model.control, alert: model.control !== '?' } : null, 'control'),
    row(doc, '收起到边缘', null, 'tuck'),
    row(doc, '设置', null, 'settings'),
    ui.settingsOpen ? el(doc, 'div', { className: 'note', textContent: model.settingsHint }) : null,
    ...model.hints.map(text => el(doc, 'div', { className: 'note err', textContent: text })),
  ].filter(Boolean);
}
