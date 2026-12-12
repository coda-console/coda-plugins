// 设备验收的纯逻辑：需求交付（deliver）与监督开发（develop）共用。不碰 gh、coda，测试直接引入；状态对象可原样 JSON 序列化存进流程状态文件。
// 1. 「安装预览版」备注：纯文本、普通清单或单独的 constructed 计划。
// 2. 验收游标：一次只出当前一张卡，三态结论 yes / skip / no，no 立即终止；换 head 后旧签署失效。
// 3. 批准卡的验收汇总与「0 端实测」守卫。
import { canonical } from './deliver-lib.mjs';

const isText = value => typeof value === 'string' && /\S/u.test(value);
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const length = value => [...value].length;
const TARGET_MAX = 40, GUIDE_MAX = 500, GUIDE_LINES = 3;

// —— 1. 「安装预览版」备注 ——

const ITEM_KEYS = ['target', 'guide'];
function itemOf(raw, i) {
  const where = `items[${i}]`;
  if (!isObject(raw)) return { error: `${where} 须为对象` };
  const extra = Object.keys(raw).find(key => !ITEM_KEYS.includes(key));
  if (extra !== undefined) return { error: `${where} 有不认识的字段 ${extra}` };
  if (!isText(raw.target)) return { error: `${where}.target 须为非空字符串` };
  if (length(raw.target.trim()) > TARGET_MAX) return { error: `${where}.target 超过 ${TARGET_MAX} 字` };
  if (raw.guide !== undefined && typeof raw.guide !== 'string') return { error: `${where}.guide 须为字符串` };
  if (length(raw.guide ?? '') > GUIDE_MAX) return { error: `${where}.guide 超过 ${GUIDE_MAX} 字` };
  // 换行统一成 \n、去掉首尾空白后按行计数（中间的空行也算一行）。
  const guide = (raw.guide ?? '').replace(/\r\n?/g, '\n').trim();
  if (guide.split('\n').length > GUIDE_LINES) return { error: `${where}.guide 超过 ${GUIDE_LINES} 行上限` };
  return { item: { target: raw.target.trim(), guide } };
}

const NOTE_KEYS = ['installed', 'items', 'constructed'];
const defaultItems = () => [{ target: '设备', guide: '' }];
const hasLane = value => isObject(value) && Object.hasOwn(value, 'lane');

// 两个入口都先识别已退役的字段。即使有额外键，也不能把旧清单当作「已装好」的纯文本。
export function parseInstallNote(text, { mode }) {
  const original = String(text ?? ''), raw = original.trim();
  const plain = () => ({ structured: false, installedText: original, installedLines: raw.split('\n').map(line => line.trim()).filter(Boolean), items: defaultItems() });
  let note;
  try { note = JSON.parse(raw); } catch { return mode === 'plain' ? plain() : { error: '验收清单不是合法的 JSON' }; }
  if (!isObject(note)) return mode === 'plain' ? plain() : { error: '备注须为 JSON 对象' };
  if (hasLane(note) || (Array.isArray(note.items) && note.items.some(hasLane)) || hasLane(note.constructed)
    || (Array.isArray(note.constructed?.targets) && note.constructed.targets.some(hasLane))) {
    return { error: '旧验收泳道已退役，请移除清单和各端的 lane 字段，改用普通清单或单独提交 constructed 计划' };
  }
  const keys = Object.keys(note), extra = keys.find(key => !NOTE_KEYS.includes(key));
  if (mode === 'plain' && !('constructed' in note) && (!keys.length || extra !== undefined)) return plain();
  if (extra !== undefined) return { error: `备注有不认识的字段 ${extra}` };
  if ('constructed' in note) {
    const plan = note.constructed;
    if (Object.keys(note).length !== 1 || !isObject(plan) || Object.keys(plan).some(k => !['targets', 'network', 'egress'].includes(k))
      || !Array.isArray(plan.targets) || !plan.targets.length || !plan.targets.every(t => isObject(t) && isText(t.itemId)
        && isText(t.guidePlan?.landing) && isText(t.guidePlan?.action))) return { error: 'constructed 须单独提交，填写目标、首屏核对点和触发动作' };
    return { structured: true, constructed: plan };
  }
  let installedLines;
  if (note.installed === undefined) installedLines = [];
  else if (typeof note.installed === 'string') installedLines = note.installed.split('\n');
  else if (Array.isArray(note.installed) && note.installed.every(line => typeof line === 'string')) installedLines = note.installed;
  else return { error: 'installed 须为字符串数组或换行分隔的文本' };
  installedLines = installedLines.map(line => line.trim()).filter(Boolean);
  let items = defaultItems();
  if (note.items !== undefined) {
    if (!Array.isArray(note.items) || !note.items.length) return { error: 'items 须为非空数组' };
    items = [];
    for (const [i, raw] of note.items.entries()) {
      const { item, error } = itemOf(raw, i);
      if (error) return { error };
      items.push(item);
    }
  }
  return { structured: true, installedText: installedLines.join('\n'), installedLines, items };
}

// 仓库标识统一成小写 owner/repo（去 https://、.git 与主机名），只用于比对。
export const repoKey = repo => repo.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\.git$/, '').split('/').slice(-2).join('/');

// —— 2. 验收游标 ——

// 本轮验收状态：heads 是冻结的待验 head（形状由调用方定，比对按规范 JSON、与顺序无关）。outcome：null 进行中 | passed | returned。
export const initAcceptance = ({ heads, installedText, items }) =>
  ({ heads: structuredClone(heads), installedText, items, index: 0, verdicts: [], outcome: null });

// 当前这一张卡；验收已结束（全部给出结论或被退回）时为 null。
export function currentAcceptanceCard(state) {
  if (state.outcome !== null) return null;
  const { target, guide } = state.items[state.index];
  const index = state.index + 1, total = state.items.length;
  const heading = total === 1 ? `设备验收 · ${target}` : `设备验收（${index}/${total} · ${target}）`;
  return { index, total, target, guide, heading };
}

// 普通卡沿用序号。构造式卡在宿主的 CARD 原样传回本轮和目标，不能把旧答复记到同序号的新设备。
export function cardKey(state) {
  return state.roundId ? state.roundId + '/' + state.items[state.index]?.itemId : String(state.index + 1);
}

const VERDICTS = { yes: 'passed', skip: 'skipped', no: 'rejected' };
// 记下当前项的结论，返回 { state, route }：route 为 next（还有下一项）、passed（全部给出结论）、return（不行，退回）。
export function applyAcceptanceVerdict(state, { choice, note = '' }) {
  if (state.outcome !== null) throw new Error(`验收已结束（${state.outcome}），不再收结论`);
  if (choice !== 'yes' && choice !== 'skip' && choice !== 'no') throw new Error(`不认识的验收结论 ${choice}`);
  const { target, itemId } = state.items[state.index], text = note.trim();
  const identity = itemId ? { target, itemId } : { target };
  if (choice === 'no') {
    return { route: 'return', state: { ...state, index: state.index + 1, verdicts: [{ ...identity, verdict: 'rejected', note: text }], outcome: 'returned' } };
  }
  const verdict = choice === 'yes' ? { ...identity, verdict: 'passed', note: text } : { ...identity, verdict: 'skipped', reason: text };
  const index = state.index + 1, done = index === state.items.length;
  return { route: done ? 'passed' : 'next', state: { ...state, index, verdicts: [...state.verdicts, verdict], outcome: done ? 'passed' : null } };
}

const headsKey = heads => heads.map(canonical).sort().join('\n');
// 当前 head 与本轮冻结的一致才能沿用这轮的签署。
export const matchesAcceptanceHeads = (state, currentHeads) => headsKey(state.heads) === headsKey(currentHeads);

// —— 3. 批准卡汇总与「0 端实测」守卫 ——

const verdictText = v => v.verdict === 'passed' ? `${v.target}：通过${v.note ? `（${v.note}）` : ''}`
  : v.verdict === 'skipped' ? `${v.target}：跳过${v.reason ? `（${v.reason}）` : ''}` : `${v.target}：不行${v.note ? `（${v.note}）` : ''}`;
export const UNVERIFIED_WARNING = '⚠️ 本轮设备验收全部跳过（0 端实测）：没有任何一端实际验过。';
export function summarizeAcceptance(state) {
  const count = verdict => state.verdicts.filter(v => v.verdict === verdict).length;
  const passedCount = count('passed'), skippedCount = count('skipped');
  const allSkipped = passedCount === 0 && state.verdicts.length > 0 && skippedCount === state.verdicts.length;
  return { passedCount, skippedCount, allSkipped, text: state.verdicts.map(verdictText).join('；'),
    ...allSkipped ? { warning: UNVERIFIED_WARNING, requiresUnverifiedConfirm: true } : { warning: '', requiresUnverifiedConfirm: false } };
}

export const UNVERIFIED_REFUSAL = '本轮设备验收全部跳过（0 端实测），请勾选「确认按 0 端实测合并」后再合并，或退回补验';
// 批准卡答复：选合并且全部跳过时须勾 confirmUnverified。放行返回 null，否则返回打回批准卡的提示。
export const validateApprovalWithAcceptance = ({ acceptanceSummary, choice, options = {} }) =>
  choice === 'merge' && acceptanceSummary.allSkipped && options.confirmUnverified !== true ? UNVERIFIED_REFUSAL : null;
