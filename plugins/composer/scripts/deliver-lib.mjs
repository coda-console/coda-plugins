// 需求交付（deliver.mjs）的纯函数：环境改动清单与勾选项的校验、成员凭据核对、单卡短 ID、规范化摘要与台账的原子写。
// 不碰 gh、coda，测试直接引入；环境改动清单与勾选项的校验用协议包 @coda-console/protocol/workflow 的 environmentChangesProblem、optionsProblem（插件运行时依赖）。
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const SHA = /^[0-9a-f]{40}$/;
const isText = value => typeof value === 'string' && /\S/u.test(value);
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const length = value => [...value].length;
const unique = list => new Set(list).size === list.length;

// 环境改动清单（session-environment-changes 的 snapshot）、单卡勾选项与动态卡片字段直接用协议包的校验器：合法返回 null，否则一句原因。
export { environmentChangesProblem, fieldsProblem, optionsProblem } from '@coda-console/protocol/workflow';

// 按字符截到 max 个（Unicode 码点），超了末尾换成「…」。
export const clip = (value, max) => length(value) <= max ? value : `${[...value].slice(0, max - 1).join('')}…`;
// 确定性短编号：成员在台账 members 里的序号、它的候选项在 hook-joiners 列表里的序号、输入在候选项 inputs 里的序号。不从流程名、输入名派生。
export const optionId = (member, option) => `o_${member}_${option}`;
export const inputId = (member, option, input) => `i_${member}_${option}_${input}`;
// 系统派生的输入（旧兼容，只在成员所在阶段没有任何 v1 泳道记录时生效）：只有 develop 成员的 preview-lane-reclaim（回收它的泳道）的 run 由系统注入成员运行 ID，
// 不出现在卡上，也不许卡片文字覆盖；其他挂点（含自己声明了 run 输入的 deploy 等）的输入都照常上卡，用用户签署的值。
const reclaims = (member, workflow) => member.ready.source === 'develop' && workflow === 'preview-lane-reclaim';
export const systemInput = (member, workflow, id) => reclaims(member, workflow) && id === 'run';
// 台账里有没有 v1 泳道记录（active、reclaim-pending、reclaimed、reconcile 都算）：给 stageId 只看那个阶段，否则看全部。旧台账没有 lanes，按没有读。
// 有记录就由泳道台账（owner 按 attemptId 回收、或待人工对账）管，成员与独立 develop 自己的 preview-lane-reclaim 一律不跑，绝不按成员运行 ID 去猜。
// 需求交付（laneManaged）与独立 develop（经 lanes.mjs）共用这一个判定。
export const lanesRecorded = (ledger, stageId) => (ledger.lanes ?? []).some(lane => stageId === undefined || lane.stageId === stageId);
// 成员所在阶段有 v1 泳道记录（含只有待对账 reconcile 记录、binding 为 null 的）时，所有来源（develop、simple）成员的
// preview-lane-reclaim 一律不上卡、不进映射、不注入、不执行：有绑定的由交付统一回收，待对账的只在交付结果里列出、等人工对账；
// 成员的 offered 与 optionsDigest 不动，其余选项的 ID 仍按原 offered 下标，不重新编号。只有完全没有 v1 记录的阶段（旧台账、无泳道项目）走旧逻辑。
export const laneManaged = (ledger, member) => {
  const stageId = ledger.stages?.[member.stage]?.id;
  return stageId !== undefined && lanesRecorded(ledger, stageId);
};
export const reclaimByDelivery = (ledger, member, workflow) => workflow === 'preview-lane-reclaim' && laneManaged(ledger, member);

// 展示名（≤ 40 字）：先给序号 [i] 与同名动作的区分标识 tag 留够位置，余下的给「项目名: 动作名」；放不下时先缩短项目名，
// 再放不下就不带项目名、只截动作名，绝不截掉 tag。
function optionName(order, project, action, tag) {
  const head = `[${order}] `, tail = tag ? ` (${tag})` : '', room = 40 - length(head) - length(tail);
  const projectRoom = room - length(`: ${action}`);
  return projectRoom >= 2 ? `${head}${clip(project, projectRoom)}: ${action}${tail}` : `${head}${clip(action, room)}${tail}`;
}
// 同名动作的区分标识：流程 ID 不长就用原样；长的从它与同组其他 ID 最长公共前缀之后（第一个不同的字符）起取，前面写「…」。
const TAG = 16;
function tagOf(id, ids) {
  if (length(id) <= TAG) return id;
  const start = Math.max(...ids.filter(other => other !== id).map(other => { let i = 0; while (i < other.length && other[i] === id[i]) i++; return i; }));
  return start ? `…${clip(id.slice(start), TAG - 1)}` : clip(id, TAG);
}
// 整卡去重兜底：区分标识仍一样（如 production-…-east 与 staging-…-east 都留下「…east」）、或不同动作名截断后一样的，
// 按出现顺序在区分标识后补「#序号」（同样先留位置再截动作名，≤ 40 字），跳过已被占用的名字：整卡的名字两两不同。
function distinctNames(parts) {
  const names = parts.map(part => optionName(...part)), count = new Map();
  for (const name of names) count.set(name, (count.get(name) ?? 0) + 1);
  const taken = new Set(names.filter(name => count.get(name) === 1));
  return names.map((name, i) => {
    if (count.get(name) === 1) return name;
    const [order, project, action, tag] = parts[i];
    let k = 0, next;
    do next = optionName(order, project, action, `${tag ? `${tag} ` : ''}#${++k}`); while (taken.has(next));
    taken.add(next);
    return next;
  });
}
// 一组成员（台账里的序号）的卡片勾选项与 ID 映射。展示名前缀是成员在这组里的序号（与批准卡正文的编号一致）和项目名，
// 同一成员有同名动作时补上流程名；detail 写明仓库、PR 与流程名，截断、重名时也分得清。offered 是成员的 hook-joiners 列表（或重签时传入的那一份）。
export function cardOptions(ledger, indexes, offeredOf = member => member.offered) {
  const options = [], optionMap = {}, inputMap = {}, parts = [];
  for (const [order, m] of indexes.entries()) {
    const member = ledger.members[m], offered = offeredOf(member), title = offer => offer.name ?? offer.id;
    offered.forEach((offer, k) => {
      if (reclaimByDelivery(ledger, member, offer.id)) return;
      const id = optionId(m, k), inputs = [];
      optionMap[id] = [member.id, offer.id];
      (offer.inputs ?? []).forEach((input, j) => {
        if (systemInput(member, offer.id, input.id)) return;
        const at = inputId(m, k, j);
        inputMap[at] = [member.id, offer.id, input.id];
        inputs.push({ id: at, label: clip(input.label || input.id, 40) });
      });
      const same = offered.filter(o => title(o) === title(offer)).map(o => o.id);
      const detail = [`${member.ready.repo} PR #${member.ready.pr.number} · ${offer.id}`, offer.detail].filter(Boolean).join('：');
      parts.push([order + 1, member.name, title(offer), same.length > 1 ? tagOf(offer.id, same) : '']);
      options.push({ id, name: '', detail: clip(detail, 200),
        ...typeof offer.default === 'boolean' ? { default: offer.default } : {}, ...inputs.length ? { inputs } : {} });
    });
  }
  distinctNames(parts).forEach((name, i) => { options[i].name = name; });
  return { options, optionMap, inputMap };
}
// 卡的答复按映射解码成每个成员本地的勾选：{ [memberId]: [{ workflow, inputs }] }，以及勾了却没写的输入（每项「成员名: 流程 的 输入」）。
export function decodeAnswer(ledger, answer, optionMap, inputMap) {
  const ticked = answer?.options ?? {}, written = answer?.inputs ?? {}, picked = {}, missing = [];
  const byId = Object.fromEntries(ledger.members.map(member => [member.id, member]));
  for (const [id, [memberId, workflow]] of Object.entries(optionMap)) {
    if (ticked[id] !== true || reclaimByDelivery(ledger, byId[memberId], workflow)) continue;
    const inputs = {};
    for (const [at, [owner, flow, local]] of Object.entries(inputMap)) {
      if (owner !== memberId || flow !== workflow) continue;
      const text = String(written[at] ?? '').trim();
      if (text) inputs[local] = text;
      else missing.push(`${byId[memberId].name}: ${workflow} 的 ${local}`);
    }
    (picked[memberId] ??= []).push({ workflow, inputs });
  }
  return { picked, missing };
}
// run-workflows 的 inputs：批准的文字；develop 成员的 preview-lane-reclaim 再注入系统派生的 run（覆盖任何同名文字），其他挂点与 simple 成员不注入；
// 传入台账且成员所在阶段有 v1 泳道记录时也不注入（它不会被执行，绝不按成员运行 ID 回收）。
export const hookInputs = (member, hook, ledger = null) => ({ ...hook.inputs,
  ...reclaims(member, hook.workflow) && !(ledger && laneManaged(ledger, member)) ? { run: member.ready.runId } : {} });

// —— 规范化与摘要 ——
export const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : isObject(value) ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
export const digestOf = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
// 一次签署覆盖的内容：本阶段每个成员的 PR、版本、合并方式、验收证据与勾选的合并后动作，以及本阶段的依赖发布前置与后续阶段。
// 签署内容也含成员的带问题放行记录（memberReady 的可选字段 reviewOverride，没有为 null）：放行内容变了，旧签署不再有效。
export function approvalPayload(ledger, stage, picked) {
  const members = ledger.members.filter(member => member.stage === stage && !member.merge).map(member => ({
    run: member.id, source: member.ready.source, projectId: member.ready.projectId, repo: member.ready.repo, pr: member.ready.pr.url, number: member.ready.pr.number,
    base: member.ready.base, checkedBase: member.ready.checkedBase, expectedHead: member.ready.head, method: member.ready.method, optionsDigest: member.optionsDigest,
    acceptance: member.acceptance?.head ?? null, selected: (picked[member.id] ?? []).filter(({ workflow }) => !reclaimByDelivery(ledger, member, workflow)).map(({ workflow, inputs }) => ({ workflow, inputs })),
    reviewOverride: member.ready.reviewOverride ?? null,
  }));
  return { deliveryId: ledger.deliveryId, revision: ledger.revision, stage, stageId: ledger.stages[stage].id, members, after: ledger.stages[stage].after,
    later: ledger.stages.slice(stage + 1).map(later => later.members) };
}
// 本阶段的有效签署：同一 revision 与阶段，摘要对得上内容，且内容里的版本仍是台账里的。
export function currentApproval(ledger, stage) {
  const approval = ledger.approvals.findLast(a => a.kind === 'stage' && a.revision === ledger.revision && a.stage === stage);
  if (!approval || digestOf(approval.payload) !== approval.payloadDigest) return null;
  const pending = ledger.members.filter(member => member.stage === stage && !member.merge);
  return pending.every(member => approval.payload.members.some(signed => signed.run === member.id && signed.expectedHead === member.ready.head
    && signed.checkedBase === member.ready.checkedBase && canonical(signed.reviewOverride ?? null) === canonical(member.ready.reviewOverride ?? null))) ? approval : null;
}

// —— 泳道台账（共享多仓泳道由交付自己登记、回收） ——
// LaneBinding v1：与后端 coda 仓 scripts/lane-plugins/lane-walkthrough/plan.mjs 的 validateBinding（后端提交 bd036c63a）逐条一致，后端拒收的这里都拒收：
// 闭合字段集（其余键一律拒收）；四个小写 UUID；backendCommit 与 heads 的 commit 是 40 位、planDigest 是 64 位、space 是 12 位小写十六进制；
// heads 1..64 项、每项只有 repo（严格的 owner/repo，按原值不重复）与 commit；repo 与可选的 spaceName、network、host 都要过后端的 plain 关；
// heads 里有后端仓（repo 严格等于 coda-console/coda，同后端 backendHead）时它的 commit 须等于 backendCommit，不论后端项目是否在本次验收中；
// 可选的 spaceName、network、host 还要含非空白字符（客户端的要求）。原因里不写未经校验的原始值（会进台账）。
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isSha = value => typeof value === 'string' && SHA.test(value);
const DIGEST = /^[0-9a-f]{64}$/, SPACE_ID = /^[0-9a-f]{12}$/, BACKEND_REPO = 'coda-console/coda';
const OWNER_REPO = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const BINDING_REQUIRED = ['v', 'ownerRunId', 'attemptId', 'backendProjectId', 'backendCommit', 'heads', 'machine', 'space', 'planDigest'];
const BINDING_KEYS = [...BINDING_REQUIRED, 'spaceName', 'network', 'host'];
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/, NEWLINE = /[\n\r]/, SHELL = /[`;|&<>\\$]/;
const UUID_LIKE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const CREDENTIAL = [/\bbearer\s+\S/i, /\bsk-[A-Za-z0-9_-]{16,}/, /\b(?:token|secret|password|passwd|authorization|api[_-]?key)\s*[:=]/i,
  /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{8,}/, /\bgithub_pat_[A-Za-z0-9_]{8,}/, /\bxox[abprs]-/, /\bAKIA[0-9A-Z]{16}\b/];
// 后端的 plain（max 200）：字符串、可见长度 1..200、单行无控制字符、不含 URL、UUID 样式与凭据样式、没有 shell 字符。合格返回 null，否则一句原因。
const plainProblem = value => typeof value !== 'string' ? '须为字符串' : length(value) < 1 || length(value) > 200 ? '长度须在 1..200 个字符'
  : CONTROL.test(value) || NEWLINE.test(value) ? '含控制字符或换行' : value.includes('://') ? '不能含 URL' : UUID_LIKE.test(value) ? '不能含 UUID 样式的 ID'
    : CREDENTIAL.some(pattern => pattern.test(value)) ? '不能含凭据样式的内容' : SHELL.test(value) ? '含不允许的符号' : null;
// 规范 JSON（canonical，即设备验收卡 lane-binding-v1 字段的文本）的长度上限（UTF-16 字符）：宿主单个选项输入与协议卡片字段文本的上限都是 16384。
const LANE_BINDING_MAX = 16384;
// 合法返回 null，否则一句原因。
export function laneBindingProblem(binding) {
  if (!isObject(binding)) return 'LaneBinding 须为对象';
  const extra = Object.keys(binding).find(key => !BINDING_KEYS.includes(key));
  if (extra !== undefined) return 'LaneBinding 有不认识的字段';
  const missing = BINDING_REQUIRED.find(key => binding[key] === undefined);
  if (missing) return `LaneBinding 缺必填字段 ${missing}`;
  if (binding.v !== 1) return 'LaneBinding.v 须为 1';
  for (const key of ['ownerRunId', 'attemptId', 'backendProjectId', 'machine']) if (typeof binding[key] !== 'string' || !UUID.test(binding[key])) return `${key} 须为小写 UUID`;
  if (!isSha(binding.backendCommit)) return 'backendCommit 须为 40 位小写十六进制';
  if (typeof binding.planDigest !== 'string' || !DIGEST.test(binding.planDigest)) return 'planDigest 须为 64 位小写十六进制';
  if (typeof binding.space !== 'string' || !SPACE_ID.test(binding.space)) return 'space 须为 12 位小写十六进制';
  if (!Array.isArray(binding.heads) || binding.heads.length < 1 || binding.heads.length > 64) return 'heads 须为 1..64 项的数组';
  // 先判类型再用值，原因只写字段路径（heads[i].repo）：畸形的原始输入（对象、数字）不做隐式字符串转换。
  for (const [i, head] of binding.heads.entries()) {
    if (!isObject(head) || Object.keys(head).some(key => key !== 'repo' && key !== 'commit')) return `heads[${i}] 须为 { repo, commit }`;
    if (!isSha(head.commit)) return `heads[${i}].commit 须为 40 位小写十六进制`;
    const problem = plainProblem(head.repo) ?? (OWNER_REPO.test(head.repo) && !head.repo.startsWith('.') ? null : '须为 owner/repo');
    if (problem) return `heads[${i}].repo ${problem}`;
  }
  if (!unique(binding.heads.map(head => head.repo))) return 'heads 的仓库不能重复';
  const backend = binding.heads.find(head => head.repo === BACKEND_REPO);
  if (backend && backend.commit !== binding.backendCommit) return `heads 里 ${BACKEND_REPO} 的提交 ${backend.commit} 须等于 backendCommit ${binding.backendCommit}`;
  for (const key of ['spaceName', 'network', 'host']) {
    const problem = binding[key] === undefined ? null : plainProblem(binding[key]) ?? (isText(binding[key]) ? null : '须含非空白字符');
    if (problem) return `${key} ${problem}`;
  }
  const size = canonical(binding).length;
  if (size > LANE_BINDING_MAX) return `LaneBinding 规范 JSON 有 ${size} 个字符，超过 ${LANE_BINDING_MAX} 字符（宿主单个输入与卡片字段文本的上限）`;
  return null;
}
const lanesOf = ledger => ledger.lanes ??= [];
// state：active | reclaim-pending | reclaimed | reconcile。以下函数原地改台账（调用方 save），登记与回收结果不通过不改动。
// 待对账记录：安装卡上声明开过泳道（勾了「登记受管泳道」）却拿不到合法绑定时记下的 { attemptId, stageId, ownerRunId, state: 'reconcile', binding: null, reason, space?, machine?, backendProjectId? }。
// 原文可能带凭据，不落盘：只从 text（绑定原文）里取通过各自格式校验的 space（12 位小写十六进制）、machine 与 backendProjectId（小写 UUID）供人工定位，不合格就不存。
// 同一 attemptId 只留一条（再拒收就整条换成新的），之后补交合法绑定时由 registerLane 原地升级为 active。绝不拿它去回收。
const LANE_CLUES = { space: SPACE_ID, machine: UUID, backendProjectId: UUID };
function laneClues(text) {
  let raw;
  try { raw = JSON.parse(text); } catch { return {}; }
  return isObject(raw) ? Object.fromEntries(Object.entries(LANE_CLUES).filter(([key, format]) => typeof raw[key] === 'string' && format.test(raw[key])).map(([key]) => [key, raw[key]])) : {};
}
export function reconcileLane(ledger, { attemptId, stageId, ownerRunId, reason, text }) {
  const found = lanesOf(ledger).findIndex(lane => lane.state === 'reconcile' && lane.binding === null && lane.attemptId === attemptId);
  const record = { attemptId, stageId, ownerRunId, state: 'reconcile', binding: null, reason, ...laneClues(text), at: new Date().toISOString() };
  if (found < 0) ledger.lanes.push(record); else ledger.lanes[found] = record;
}
const newReclaim = () => ({ attempts: 0, lastError: null, at: null, run: null, instanceReclaimed: false, spaceDeleted: false, spaceDeletionPending: false });
// 登记一条泳道：attemptId 不能重复（重验、换 head、退回修改都要换新 attemptId），ownerRunId 须是台账属主（独立监督开发的 develop.json 记 ownerRunId，
// 交付台账是 deliveryId）；同一阶段原来 active 的泳道转为 reclaim-pending（released，调用方随即进回收循环）；同一 attemptId 的待对账记录原地升级为这条登记。
// 返回 { lane, released } 或 { error }。
export function registerLane(ledger, binding, stageId) {
  const problem = laneBindingProblem(binding), owner = ledger.ownerRunId ?? ledger.deliveryId;
  if (problem) return { error: problem };
  if (binding.ownerRunId !== owner) return { error: `ownerRunId ${binding.ownerRunId} 不是${ledger.ownerRunId ? '本运行' : '本交付'} ${owner}` };
  if (!isText(stageId)) return { error: 'stageId 须为非空字符串' };
  if (lanesOf(ledger).some(lane => lane.binding?.attemptId === binding.attemptId)) return { error: `attemptId ${binding.attemptId} 已登记过：重验、换 head、退回修改都要换新的 attemptId` };
  const released = ledger.lanes.filter(lane => lane.stageId === stageId && lane.state === 'active');
  for (const lane of released) Object.assign(lane, { state: 'reclaim-pending', releaseReason: '同阶段登记了新泳道' });
  const lane = { binding, stageId, state: 'active', registeredAt: new Date().toISOString(), reclaim: newReclaim() };
  const pending = ledger.lanes.findIndex(l => l.state === 'reconcile' && l.binding === null && l.attemptId === binding.attemptId);
  if (pending < 0) ledger.lanes.push(lane); else ledger.lanes[pending] = lane;
  return { lane, released };
}
// 把 active 的泳道转为待回收（设备验收 yes/no、阶段结束、放弃）：给 stageId 只动那个阶段，否则全部。reason 记在泳道上。返回转出的泳道。
export function releaseLanes(ledger, { stageId, reason }) {
  const released = lanesOf(ledger).filter(lane => lane.state === 'active' && (stageId === undefined || lane.stageId === stageId));
  for (const lane of released) Object.assign(lane, { state: 'reclaim-pending', releaseReason: reason });
  return released;
}
// 下一条要回收的泳道与 reclaim 的调用参数。binding 缺失或不合法的泳道标 reconcile 交人工，绝不按成员 ID 或猜出来的 UUID 去删。没有就是 null。
// skip 是这一轮回收里主 Agent 选了「先保留待回收」的 attemptId：本轮跳过，仍是待回收，下一个回收点再试。
export function nextReclaim(ledger, skip = []) {
  for (const lane of lanesOf(ledger)) if ((lane.state === 'active' || lane.state === 'reclaim-pending') && laneBindingProblem(lane.binding)) lane.state = 'reconcile';
  const lane = ledger.lanes.find(l => l.state === 'reclaim-pending' && !skip.includes(l.binding.attemptId));
  if (!lane) return null;
  const { backendProjectId, backendCommit, host, attemptId, ownerRunId } = lane.binding;
  return { lane, project: backendProjectId, commit: backendCommit, inputs: { ...host ? { host } : {}, run: attemptId, ownerRunId, strict: true } };
}
// 记一次回收结果 { ok, error?, run?, unread?, instanceReclaimed?, spaceDeleted?, spaceDeletionPending? }：成功才转 reclaimed，空间删除照实写（待删时不算已删）；
// 失败或不可达保持 reclaim-pending、attempts+1、记 lastError，之后可重试，绝不静默标成已收。unread 是子运行已起、只是结果没读到（结果待读）：
// 记在 reclaim.unread，重试时重读这个子运行，不重新发起回收。返回 { lane } 或 { error }。
export function recordReclaim(ledger, attemptId, outcome) {
  const lane = lanesOf(ledger).find(l => l.binding?.attemptId === attemptId);
  if (!lane) return { error: `没有泳道 ${attemptId}` };
  if (lane.state !== 'reclaim-pending') return { error: `泳道 ${attemptId} 不在待回收（${lane.state}）` };
  const at = outcome.at ?? new Date().toISOString(), run = outcome.run ?? null;
  if (outcome.ok === true) {
    const pending = outcome.spaceDeletionPending === true;
    lane.state = 'reclaimed';
    Object.assign(lane.reclaim, { at, run, instanceReclaimed: outcome.instanceReclaimed === true, spaceDeleted: outcome.spaceDeleted === true && !pending, spaceDeletionPending: pending });
    delete lane.reclaim.unread;
  } else {
    Object.assign(lane.reclaim, { attempts: lane.reclaim.attempts + 1, lastError: isText(outcome.error) ? outcome.error : '回收失败（没有给出原因）', at, run });
    if (outcome.unread === true) lane.reclaim.unread = true; else delete lane.reclaim.unread;
  }
  return { lane };
}

// 冻结环境（session-environment-changes 的 snapshot）里能对它运行流程的项目：entry、unique 映射的成员。
export const environmentProjects = snapshot => snapshot.members.filter(m => m.mapping === 'entry' || m.mapping === 'unique').map(m => m.projectId);

// —— 成员凭据 ——
// 成员运行停在「待交付」的那张任务：review/simple 是 deliver，composer/develop 是 delivery。
export const MEMBER_FLOWS = { 'review/simple': { source: 'simple', task: 'deliver' }, 'composer/develop': { source: 'develop', task: 'delivery' } };
const finishedJob = (status, id) => {
  const jobs = Array.isArray(status?.jobs) ? status.jobs : Object.entries(status?.jobs ?? {}).map(([job, value]) => ({ job, ...value }));
  const job = jobs.find(j => j.job === id);
  return job && (job.state === undefined || job.state === 'succeeded') ? job : null;
};
// memberReady 的可选字段 reviewOverride（成员带着未关闭的必须修、由主 Agent 写明理由放行）：没有就不管；有就只能是 { by, reworks?, reason, openFindings }：
// by 为 agent、理由非空、openFindings 为带标题的条目数组，reworks（simple 成员已返工几轮）可选、是整数；多出别的字段也不收。没问题返回 false。
const OVERRIDE_KEYS = ['by', 'reworks', 'reason', 'openFindings'];
const overrideProblem = o => o !== undefined && !(isObject(o) && Object.keys(o).every(key => OVERRIDE_KEYS.includes(key)) && o.by === 'agent' && isText(o.reason)
  && Array.isArray(o.openFindings) && o.openFindings.every(f => isObject(f) && isText(f.title)) && (o.reworks === undefined || Number.isInteger(o.reworks)));
// coda self run 读到的成员运行（受信任的 coda/workflow-run@1）：返回 { ready, finishedAt }（交出它的「核对版本」作业完成的时刻）或 { error }。环境模式下 allowed 是冻结环境里 entry、unique 映射的项目。
export function readyOf(found, { runId, deliveryId, allowed = null }) {
  const flow = MEMBER_FLOWS[`${found?.plugin}/${found?.workflow}`];
  if (!found?.local || !flow) return { error: `${runId} 不是本机的 review/simple 或 composer/develop 运行` };
  if (found.spec?.inputs?.delivery !== deliveryId) return { error: `${runId} 的 inputs.delivery 不是本交付 ${deliveryId}` };
  // 宿主开着人工任务时运行仍是 running：等答复的节点是 status.tasks 里开着的那张（step），或 status.current 里的节点。
  const open = [...(found.status?.tasks ?? []).filter(task => task?.state === 'open').map(task => task.step),
    ...(found.status?.current ?? []).map(place => place?.node ?? place)].includes(flow.task);
  if (found.state !== 'running' || !open) return { error: `${runId} 没有停在「待交付」（${found.state}）` };
  const job = finishedJob(found.status, 'ready'), text = job?.outputs?.memberReady;
  let ready;
  try { ready = JSON.parse(text); } catch { ready = null; }
  if (!isObject(ready) || ready.v !== 1) return { error: `${runId} 没有 memberReady v1（旧版成员不收，请升级后重新提交验收）` };
  const bad = [
    ready.delivery !== deliveryId && 'delivery', ready.source !== flow.source && 'source', ready.runId !== runId && 'runId', ready.projectId !== found.project && 'projectId',
    !isText(ready.repo) && 'repo', !(isObject(ready.pr) && Number.isInteger(ready.pr.number) && isText(ready.pr.url)) && 'pr', !isText(ready.base) && 'base',
    !SHA.test(ready.checkedBase ?? '') && 'checkedBase', !SHA.test(ready.head ?? '') && 'head', !['merge', 'squash', 'rebase'].includes(ready.method) && 'method',
    overrideProblem(ready.reviewOverride) && 'reviewOverride',
  ].filter(Boolean);
  if (bad.length) return { error: `${runId} 的 memberReady 不合法：${bad.join('、')}` };
  if (allowed && !allowed.includes(ready.projectId)) return { error: `${runId} 的项目 ${ready.projectId} 不在冻结环境的 entry、unique 映射里` };
  return { ready, finishedAt: job.finishedAt ?? null };
}
// 读实时 PR 的 GraphQL：gh pr view --json 不支持 mergeQueueEntry。字段与 gh pr view 的同名（mergeCommit 只取 oid），另加合并队列与自动合并。
export const PR_QUERY = 'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { state number url baseRefName baseRefOid headRefOid mergeCommit { oid } mergeable mergeQueueEntry { id state position } autoMergeRequest { enabledAt mergeMethod } } } }';
// 实时 PR 与 memberReady 不符之处（开着的、仓库、编号、目标分支与其提交、head）。
export function prDrift(now, ready) {
  const repo = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/\d+$/i.exec(now.url ?? '');
  return [now.state !== 'OPEN' && `状态 ${now.state}`, (!repo || `${repo[1]}/${repo[2]}/${repo[3]}`.toLowerCase() !== ready.repo.toLowerCase()) && `仓库 ${now.url}`,
    now.number !== ready.pr.number && `编号 ${now.number}`, now.baseRefName !== ready.base && `目标分支 ${now.baseRefName}`,
    now.baseRefOid !== ready.checkedBase && `目标分支提交 ${now.baseRefOid}（核对时 ${ready.checkedBase}）`, now.headRefOid !== ready.head && `head ${now.headRefOid}（应为 ${ready.head}）`].filter(Boolean);
}
// 已合并的 PR 能否对账补记：仓库、编号、目标分支、head 与非空合并提交都要对得上。返回不符之处。
export const mergedDrift = (now, ready) => [now.state !== 'MERGED' && `状态 ${now.state}`,
  ...prDrift({ ...now, state: 'OPEN', baseRefOid: ready.checkedBase }, ready), !now.mergeCommit?.oid && '没有合并提交'].filter(Boolean);

// 登记的备注：每行一个成员运行 ID（一个阶段），或 JSON { stages: [{ members: [...], after: [{ kind, member, package, version }] }] }。返回 { stages } 或 { error }。
export function parseRegistration(note) {
  const text = String(note ?? '').trim();
  const id = value => String(value).trim().replace(/^coda:\/\/workflow-runs\//, '');
  let stages;
  if (text.startsWith('{')) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { error: '登记的 JSON 读不出来' }; }
    if (!Array.isArray(parsed?.stages) || !parsed.stages.length) return { error: 'stages 须为非空数组' };
    stages = parsed.stages.map(stage => ({ members: Array.isArray(stage?.members) ? stage.members.map(id) : [], after: stage?.after ?? [] }));
  } else stages = [{ members: text.split(/\r?\n/).map(id).filter(Boolean), after: [] }];
  const all = stages.flatMap(stage => stage.members);
  if (stages.some(stage => !stage.members.length || stage.members.some(m => !m))) return { error: '每个阶段至少一个成员运行 ID' };
  if (!unique(all)) return { error: '同一个成员运行不能登记两次' };
  for (const stage of stages) {
    if (!Array.isArray(stage.after) || !stage.after.every(a => isObject(a) && a.kind === 'npm-published' && stage.members.includes(a.member) && isText(a.package) && isText(a.version)
      && (a.workflow === undefined || isText(a.workflow))))
      return { error: 'after 每项须为 { kind: "npm-published", member（本阶段的成员）, package, version }，可选 workflow（发布它的流程名）' };
  }
  return { stages };
}

// —— 台账 ——
export const newLedger = (deliveryId, entryProjectId = null, checkoutId = null) => ({ v: 2, deliveryId, checkoutId, entryProjectId, revision: 0, cursor: 0,
  state: 'collecting', stages: [], members: [], optionMap: {}, inputMap: {}, approvals: [], lanes: [] });
// 同目录临时文件写满全部字节（writeSync 可能短写，按返回的字节数接着写）、fsync、rename，再 fsync 目录：崩溃后要么是旧台账、要么是新台账。
// 写入、fsync、关闭、rename 任一步失败都关掉文件、删掉临时文件再抛出原错，原台账不动。
export function saveAtomic(path, value) {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  const bytes = Buffer.from(JSON.stringify(value));
  let file = openSync(temporary, 'w');
  try {
    for (let offset = 0; offset < bytes.length;) {
      const wrote = writeSync(file, bytes, offset, bytes.length - offset);
      if (wrote <= 0) throw new Error(`写台账临时文件 ${temporary} 没有写进字节`);
      offset += wrote;
    }
    fsyncSync(file);
    const open = file;
    file = null;
    closeSync(open);
    renameSync(temporary, path);
  } catch (error) {
    if (file !== null) try { closeSync(file); } catch { /* 已关不了，照样清理临时文件 */ }
    try { unlinkSync(temporary); } catch { /* 没有临时文件可删 */ }
    throw error;
  }
  const folder = openSync(dirname(path), 'r');
  try { fsyncSync(folder); } finally { closeSync(folder); }
}
