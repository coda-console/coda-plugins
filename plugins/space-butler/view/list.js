// 头顶那块里的列表（菜单、准备按钮、候选目录）的节点：`doc` 是 document，`dataset` 只能写进 node.dataset，不能整个赋值。
import { menuModel, unreadNote } from './rules.js';

export const el = (doc, tag, props = {}, ...children) => {
  const { dataset, ...rest } = props, node = doc.createElement(tag);
  Object.assign(node, rest);
  if (dataset) Object.assign(node.dataset, dataset);
  node.append(...children.filter(Boolean));
  return node;
};

const row = (doc, label, tag, act, dataset = {}) => el(doc, 'button', { dataset: { act, ...dataset } }, el(doc, 'span', { textContent: label }),
  tag ? el(doc, 'span', { className: `tag${tag.alert ? ' alert' : ''}`, textContent: tag.text }) : null);

// 准备面板按上一次的结果（rules.js 的 preparedOutcome）显示：提议只是进了待签，在 Coda 的信箱里批准前不会创建目录。
const PREPARED = {
  open: () => ({ note: '已提交：你在 Coda 的信箱里批准后才会创建管家目录。', seen: true }),
  reused: () => ({ note: '信箱里已有一条同样的待签，你批准后才会创建管家目录；它若已被拒，可以重新发起。', seen: true, again: '重新发起' }),
  unconfirmed: () => ({ note: '上次提议的状态尚未确认，请先看 Coda 的信箱。若已被拒，可以重新发起。', seen: true, again: '重新发起' }),
  // 重试走的是同一个准备：可能提交新的待签提议，点之前要写明。
  unknown: out => ({ note: `结果不明（${out.text}）：可能已经提交，请先看 Coda 的信箱。「核对并重试准备」会先查待签：有可复用的就沿用那一条；`
    + '读不到待签就不提议；目录仍缺且没有可复用的，会提交一条新的待签提议。只有你本人在信箱里批准后才会创建管家目录。', err: true, seen: true, again: '核对并重试准备' }),
  rejected: out => ({ note: `控制面拒绝了：${out.text}。可以重试。`, err: true, again: '准备管家目录', primary: true }),
  error: out => ({ note: out.text, err: true, again: '准备管家目录', primary: true }),
};

/** 当前面板（'menu'、'prepare'、'candidates'、'unknown'）要显示的节点；`ui` 是 `{ busy, prepared, settingsOpen }`（prepared 是上一次准备的结果或 null），`world` 是 main.mjs 推来的状态。 */
export function listNodes(doc, panel, world, ui) {
  if (panel === 'prepare') {
    if (ui.busy) return [el(doc, 'button', { className: 'primary', disabled: true, textContent: '正在准备…', dataset: { act: 'prepare' } })];
    const shown = ui.prepared ? PREPARED[ui.prepared.kind](ui.prepared) : { again: '准备管家目录', primary: true };
    return [
      shown.note ? el(doc, 'div', { className: shown.err ? 'note err' : 'note', textContent: shown.note }) : null,
      shown.seen ? el(doc, 'button', { className: 'primary', textContent: '知道了', dataset: { act: 'close' } }) : null,
      shown.again ? el(doc, 'button', { className: shown.primary ? 'primary' : '', textContent: shown.again, dataset: { act: 'prepare' } }) : null,
    ].filter(Boolean);
  }
  if (panel === 'unknown') return [
    el(doc, 'div', { className: 'note err', textContent: unreadNote(world.project) }),
    el(doc, 'button', { className: 'primary', textContent: '重试', dataset: { act: 'retry' } }),
  ];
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
    model.waiting ? el(doc, 'div', { className: 'note', textContent: model.waiting }) : null,
    row(doc, '收起到边缘', null, 'tuck'),
    row(doc, '设置', null, 'settings'),
    ui.settingsOpen ? el(doc, 'div', { className: 'note', textContent: model.settingsHint }) : null,
    ...model.hints.map(text => el(doc, 'div', { className: 'note err', textContent: text })),
  ].filter(Boolean);
}
