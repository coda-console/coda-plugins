// 设备验收的纯逻辑：需求交付（deliver）与监督开发（develop）共用。不碰 gh、coda，测试直接引入；状态对象可原样 JSON 序列化存进流程状态文件。
// 1. 「安装预览版」备注：按所选答复分为「已装好」（plain：合法的验收清单按清单读，其余纯文本，单条验收项「设备」）与验收清单（manifest，严格 JSON 对象 installed、items、lane）。
// 2. 验收游标：一次只出当前一张卡，三态结论 yes / skip / no，no 立即终止；换 head 后旧签署失效。
// 3. 批准卡的验收汇总与「0 端实测」守卫。
// 4. 受管泳道台账：同一 attemptId 复用，换轮、退回或改回不带泳道的一轮时把还 active 的排入待回收；preview-lane-reclaim 的调用参数、按项目的多仓挂点去重与三态回收结果记账。
import { canonical } from './deliver-lib.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
const isText = value => typeof value === 'string' && /\S/u.test(value);
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTrue = value => value === true || value === 'true';
const length = value => [...value].length;
const TARGET_MAX = 40, GUIDE_MAX = 500, GUIDE_LINES = 3;

// —— 1. 「安装预览版」备注 ——

// preview-lane-open(managed=true) 的真实输出：必有 8 个字段，可能还有 environment、projectId（泳道里 demo-repo 的项目，不是后端项目）、fixtureCommit；
// 另可选 backendProjectId（后端项目，由调用方从可信来源取：deliver 取冻结的 coda-console/coda 成员的项目，develop 取本运行或开泳道运行的项目，填了须相同）
// 与 openRunId（开泳道的运行，不是后端仓的 develop 要它核对泳道）。
const LANE_REQUIRED = ['attemptId', 'ownerRunId', 'host', 'space', 'spaceName', 'network', 'machine', 'backendCommit'];
const LANE_KEYS = [...LANE_REQUIRED, 'environment', 'projectId', 'fixtureCommit', 'backendProjectId', 'openRunId'];
const LANE_UUIDS = ['attemptId', 'ownerRunId', 'machine', 'openRunId'], LANE_SHAS = ['backendCommit', 'fixtureCommit'];
const LANE_TEXTS = ['host', 'space', 'spaceName', 'network', 'environment', 'projectId', 'backendProjectId'];
// 受管泳道信息：闭合字段集（多出的、planDigest、walkthrough、lane-binding-v1 都拒收），出现的字段逐个校验格式。合法返回 null，否则一句原因。
export function laneProblem(lane) {
  if (!isObject(lane)) return 'lane 须为对象';
  for (const key of ['planDigest', 'walkthrough', 'lane-binding-v1']) if (key in lane) return `lane 不接受字段 ${key}`;
  const extra = Object.keys(lane).find(key => !LANE_KEYS.includes(key));
  if (extra !== undefined) return `lane 有不认识的字段 ${extra}`;
  const missing = LANE_REQUIRED.find(key => !(key in lane));
  if (missing !== undefined) return `lane 缺字段 ${missing}`;
  const badId = LANE_UUIDS.find(key => key in lane && (typeof lane[key] !== 'string' || !UUID.test(lane[key])));
  if (badId !== undefined) return `lane.${badId} 须为小写 UUID`;
  const badSha = LANE_SHAS.find(key => key in lane && (typeof lane[key] !== 'string' || !SHA.test(lane[key])));
  if (badSha !== undefined) return `lane.${badSha} 须为 40 位小写十六进制提交`;
  const blank = LANE_TEXTS.find(key => key in lane && !isText(lane[key]));
  if (blank !== undefined) return `lane.${blank} 须为非空字符串`;
  return 'projectId' in lane && lane.backendProjectId === lane.projectId ? DEMO_PROJECT : null;
}
export const DEMO_PROJECT = 'lane.projectId 是泳道里 demo-repo 的项目，不是后端项目：backendProjectId 不能与它相同';
// 合法的泳道信息投影进台账：projectId 改记为 demoProjectId，绝不当作 backendProjectId。
const laneOf = ({ projectId, ...lane }) => projectId === undefined ? lane : { ...lane, demoProjectId: projectId };

const ITEM_KEYS = ['target', 'guide', 'lane'];
function itemOf(raw, i, laneGiven) {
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
  if (raw.lane !== undefined && typeof raw.lane !== 'boolean') return { error: `${where}.lane 须为布尔` };
  const lane = raw.lane ?? laneGiven;
  if (lane && !laneGiven) return { error: `${where} 要用泳道，但备注没有给出合法的 lane` };
  return { item: { target: raw.target.trim(), guide, lane } };
}

const NOTE_KEYS = ['installed', 'items', 'lane', 'constructed'];
const DEFAULT_ITEMS = lane => [{ target: '设备', guide: '', lane }];
// 「已装好」的备注像验收清单：以 { 开头、是非空的 JSON 对象、顶层键都在 installed、items、lane 之内，返回这个对象；否则 null（按纯文本读）。
function manifestIn(raw) {
  if (!raw.startsWith('{')) return null;
  let note;
  try { note = JSON.parse(raw); } catch { return null; }
  const keys = isObject(note) ? Object.keys(note) : [];
  return keys.includes('constructed') || keys.length && keys.every(key => NOTE_KEYS.includes(key)) ? note : null;
}
// 解析备注：返回 { structured, installedText, installedLines, items, lane } 或 { error }。mode 由所选答复决定（deliver、develop 都显式传）：
// plain 是合法验收清单（见 manifestIn）时按清单完整校验（lane 等不合法照样报错，不把清单原文当安装结果），其余（非 JSON、非对象、空对象、有清单以外的键）一律纯文本：
// 原文（不裁剪）作为安装结果，单条验收项「设备」；manifest 严格按 JSON 对象解析，不合法、字段不认识、类型不对、lane 不合法都报错。
// 结构化备注给了 lane 又省略 items 时，默认项用泳道。lane 的 backendProjectId 可省略，由调用方按可信来源补齐并核对。
export function parseInstallNote(text, { mode }) {
  const original = String(text ?? ''), raw = original.trim();
  let note;
  if (mode === 'plain') {
    note = manifestIn(raw);
    if (!note) return { structured: false, installedText: original, installedLines: raw.split('\n').map(line => line.trim()).filter(Boolean), items: DEFAULT_ITEMS(false), lane: null };
  } else {
    try { note = JSON.parse(raw); } catch { return { error: '验收清单不是合法的 JSON' }; }
    if (!isObject(note)) return { error: '备注须为 JSON 对象' };
    const extra = Object.keys(note).find(key => !NOTE_KEYS.includes(key));
    if (extra !== undefined) return { error: `备注有不认识的字段 ${extra}` };
  }
  if ('constructed' in note) {
    if ('lane' in note) return { error: 'constructed 与 lane 互斥' };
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
  if (note.lane !== undefined) {
    const problem = laneProblem(note.lane);
    if (problem) return { error: problem };
  }
  const laneGiven = note.lane !== undefined;
  let items = DEFAULT_ITEMS(laneGiven);
  if (note.items !== undefined) {
    if (!Array.isArray(note.items) || !note.items.length) return { error: 'items 须为非空数组' };
    items = [];
    for (const [i, raw] of note.items.entries()) {
      const { item, error } = itemOf(raw, i, laneGiven);
      if (error) return { error };
      items.push(item);
    }
  }
  return { structured: true, installedText: installedLines.join('\n'), installedLines, items, lane: laneGiven ? laneOf(note.lane) : null };
}

// 仓库标识统一成小写 owner/repo（去 https://、.git 与主机名），只用于比对。
export const repoKey = repo => repo.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\.git$/, '').split('/').slice(-2).join('/');
export const BACKEND_REPO = 'coda-console/coda';
// 多仓 deliver：lane 的后端提交须是冻结成员（[{ repo, commit }]）里 coda-console/coda 的提交，属主须是当前运行。合法返回 null，否则一句原因。
export function laneBackendProblem(lane, { members, runId }) {
  if (lane.ownerRunId !== runId) return `lane.ownerRunId ${lane.ownerRunId} 不是当前运行 ${runId}`;
  const backend = members.filter(member => repoKey(member.repo) === BACKEND_REPO);
  if (backend.length !== 1) return backend.length ? `冻结成员里有多个 ${BACKEND_REPO}，分不清该核对哪一个` : `冻结成员里没有 ${BACKEND_REPO}，无法核对 lane.backendCommit`;
  return backend[0].commit === lane.backendCommit ? null
    : `lane.backendCommit ${lane.backendCommit} 不是冻结成员 ${backend[0].repo} 的提交 ${backend[0].commit}`;
}

// —— 2. 验收游标 ——

// 本轮验收状态：heads 是冻结的待验 head（形状由调用方定，比对按规范 JSON、与顺序无关）。outcome：null 进行中 | passed | returned。
export const initAcceptance = ({ heads, installedText, items, lane = null }) =>
  ({ heads: structuredClone(heads), installedText, items, lane, index: 0, verdicts: [], outcome: null });

// 当前这一张卡；验收已结束（全部给出结论或被退回）时为 null。
export function currentAcceptanceCard(state) {
  if (state.outcome !== null) return null;
  const { target, guide, lane } = state.items[state.index];
  const index = state.index + 1, total = state.items.length, useLane = lane === true && state.lane !== null;
  const heading = total === 1 ? `设备验收 · ${target}` : `设备验收（${index}/${total} · ${target}）`;
  const fields = useLane ? [{ type: 'operations', id: 'lane-enter', label: '进入泳道', steps: [
    { op: 'space.join', args: { id: state.lane.space, name: state.lane.spaceName, network: state.lane.network } },
    { op: 'machine.open', args: { id: state.lane.machine } }] }] : [];
  return { index, total, target, guide, heading, useLane, fields };
}

// 旧卡沿用序号。构造式卡在宿主的 CARD 原样传回本轮和目标，不能把旧答复记到同序号的新设备。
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

// —— 4. 受管泳道台账 ——

// 台账 { lanes: [{ lane, state, result }] }，state：active | reclaim-pending | reclaimed | space-pending | failed。
// 还 active 的泳道全部转为 reclaim-pending（不再用，等流程逐条回收）。
export const retireActiveLanes = lanes => lanes.map(entry => entry.state === 'active' ? { ...entry, state: 'reclaim-pending' } : entry);
// 登记本轮泳道：同 attemptId 仍 active 且内容相同就复用不动，已转待回收、已回收或内容不同的重放报错（须换新 attemptId）；换了 attemptId 时把上一轮 active 的转为 reclaim-pending（released，流程切换前先回收）。
export function trackLane(ledger, lane) {
  const lanes = ledger.lanes ?? [];
  const known = lanes.find(entry => entry.lane.attemptId === lane.attemptId);
  if (known) {
    if (known.state !== 'active' || canonical(known.lane) !== canonical(lane)) throw new Error(`泳道 ${lane.attemptId} 已${known.state === 'active' ? '以不同内容登记' : `转为 ${known.state}`}，请用新的 attemptId 重开泳道`);
    return { ledger: { ...ledger, lanes }, released: [] };
  }
  const released = lanes.filter(entry => entry.state === 'active').map(entry => entry.lane.attemptId);
  return { released, ledger: { ...ledger, lanes: [...retireActiveLanes(lanes), { lane, state: 'active', result: null }] } };
}
// 放开全部 active，供流程逐条回收。
export const releaseAllLanes = ledger => ({ ...ledger, lanes: retireActiveLanes(ledger.lanes ?? []) });

export const reclaimRequest = lane => ({ project: lane.backendProjectId, workflow: 'preview-lane-reclaim', commit: lane.backendCommit,
  inputs: { host: lane.host, run: lane.attemptId, ownerRunId: lane.ownerRunId, strict: true } });
// 待回收的调用参数（reclaim-pending 与先前失败的都在内），按登记顺序。
export const pendingReclaims = ledger => (ledger.lanes ?? []).filter(entry => entry.state === 'reclaim-pending' || entry.state === 'failed').map(entry => reclaimRequest(entry.lane));

// 多仓 deliver 由父流程管理泳道时，从成员 merged 挂点列表（hook-joiners 的 [{ id, … }]）剔除 preview-lane-reclaim；不管理时原样返回。
export const memberMergedHooks = (hooks, { laneManaged }) => laneManaged ? hooks.filter(hook => hook.id !== 'preview-lane-reclaim') : hooks;
// 父流程接管了这个项目的泳道回收：台账里有泳道的后端项目就是它。只有这时才剔除该项目成员的 preview-lane-reclaim。
export const managesProject = (lanes, projectId) => (lanes ?? []).some(entry => entry.lane?.backendProjectId === projectId);

// preview-lane-reclaim 的输出（布尔或 "true"/"false" 文字）。
export const reclaimOutputs = outputs => ({ instanceReclaimed: isTrue(outputs.instanceReclaimed), spaceDeleted: isTrue(outputs.spaceDeleted),
  spaceDeletionPending: isTrue(outputs.spaceDeletionPending), environment: String(outputs.environment ?? ''), note: String(outputs.note ?? '') });
// 记一条回收结果：outcome 为 { outputs } 或 { error }。实例回收且空间已删为 reclaimed，实例回收但空间未删为 space-pending，其余为 failed。
export function recordReclaim(ledger, attemptId, outcome) {
  const result = outcome.error !== undefined ? { error: outcome.error } : reclaimOutputs(outcome.outputs);
  const state = result.error !== undefined || !result.instanceReclaimed ? 'failed' : result.spaceDeleted && !result.spaceDeletionPending ? 'reclaimed' : 'space-pending';
  if (!(ledger.lanes ?? []).some(entry => entry.lane.attemptId === attemptId)) throw new Error(`台账里没有泳道 ${attemptId}`);
  return { ...ledger, lanes: ledger.lanes.map(entry => entry.lane.attemptId === attemptId ? { ...entry, state, result } : entry) };
}

// 结束汇总：lines 每条泳道一行；pending 是待处理清单（未回收、回收失败、空间未删），每项 { attemptId, space, reason }。
export function reclaimSummary(ledger) {
  const lines = [], pending = [];
  for (const { lane, state, result } of ledger.lanes ?? []) {
    const label = `泳道 ${lane.attemptId}（空间 ${lane.space}）`, extra = result && !result.error ? [result.environment, result.note].filter(Boolean).join('；') : '';
    const reason = state === 'reclaimed' ? null
      : state === 'space-pending' ? (result.spaceDeletionPending ? '实例已回收，空间待删除' : '实例已回收，空间删除未确认')
        : state === 'failed' ? (result.error !== undefined ? `回收失败：${result.error}` : '回收运行没有报告实例已回收')
          : `未回收（${state}）`;
    lines.push(`${label}：${reason ?? '已回收，空间已删除'}${extra ? `（${extra}）` : ''}`);
    if (reason) pending.push({ attemptId: lane.attemptId, space: lane.space, reason });
  }
  return { lines, pending };
}
