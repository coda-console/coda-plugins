// 需求交付（deliver.mjs）的纯函数：勾选项的校验、成员凭据核对、单卡短 ID、规范化摘要与台账的原子写。
// 不碰 gh、coda，测试直接引入；勾选项的校验用协议包 @coda-console/protocol/workflow 的 optionsProblem（插件运行时依赖）；环境改动清单的校验在 delivery-baseline.mjs。
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseAddress, recordOf } from '@coda-console/protocol/address';

const SHA = /^[0-9a-f]{40}$/;
const isText = value => typeof value === 'string' && /\S/u.test(value);
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const length = value => [...value].length;
const unique = list => new Set(list).size === list.length;

// 每个流程步骤都起新进程。只在校验勾选项时加载协议包，避免连只用 canonical 的开发步骤也初始化 BPMN 和 AJV。
export const workflowValidators = () => import('@coda-console/protocol/workflow');

// 按字符截到 max 个（Unicode 码点），超了末尾换成「…」。
export const clip = (value, max) => length(value) <= max ? value : `${[...value].slice(0, max - 1).join('')}…`;
// 确定性短编号：成员在台账 members 里的序号、它的候选项在 hook-joiners 列表里的序号、输入在候选项 inputs 里的序号。不从流程名、输入名派生。
export const optionId = (member, option) => `o_${member}_${option}`;
export const inputId = (member, option, input) => `i_${member}_${option}_${input}`;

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
      const id = optionId(m, k), inputs = [];
      optionMap[id] = [member.id, offer.id];
      (offer.inputs ?? []).forEach((input, j) => {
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
    if (ticked[id] !== true) continue;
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

// —— 规范化与摘要 ——
export const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : isObject(value) ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
export const digestOf = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
// 签署时的设备验收（acceptanceSign 为 { acceptance: 本阶段每端都给了结论的验收状态, confirmUnverified }）规范化成签署内容：
// 逐端结论（没有的 reason、note 记空串）、实际安装的「仓库 提交」、是否全部跳过，以及这次答复是否确认按 0 端实测合并。
export function acceptanceSnapshot({ acceptance, confirmUnverified }) {
  const items = acceptance.verdicts.map(v => ({ ...v.itemId && { itemId: v.itemId }, target: v.target, verdict: v.verdict, reason: v.reason ?? '', note: v.note ?? '' }));
  const { roundId, planDigest, receipts } = acceptance;
  return { ...roundId && { roundId, planDigest, receipts }, items, installed: acceptance.installed.map(({ repo, commit }) => ({ repo, commit })), allSkipped: items.length > 0 && items.every(item => item.verdict === 'skipped'),
    confirmUnverified: confirmUnverified === true };
}
// memberReady 的可选字段 reviewPass { head, kind }（评审确实通过）：形状合法时给出这两项，没带或读不懂（含不认识的 kind）是 null，不因此拒收成员。
const PASS_KINDS = ['overall', 'piece', 'simple'];
export const reviewPassOf = ({ reviewPass: pass }) => isObject(pass) && [pass.head, pass.kind].every(value => typeof value === 'string')
  && SHA.test(pass.head) && PASS_KINDS.includes(pass.kind) ? { head: pass.head, kind: pass.kind } : null;
// memberReady 的字段 ownerDecisions { head, items, unknown }（各检查报出的、留给用户本人决定的改动）的规范形式：items 是检查写的原文，unknown 是说不清的原因，两样都空就是确认没有。
// 形状不对、或说的不是凭据的 head，按说不清处理，不拒收成员；没有这个字段（旧版成员流程交的）是 null。
const oneLine = value => isText(value) && !/[\r\n\u2028\u2029]/.test(value);
// items 每一行的判定同成员写凭据时的 linesOf（owner-decisions.mjs），纯空白的行也收：两边不一样会把合法凭据整份判成读不懂。
const itemLine = value => typeof value === 'string' && value && value.length <= 200 && !/[\r\n\u2028\u2029]/.test(value);
export function ownerDecisionsOf({ head, ownerDecisions: found }) {
  if (found === undefined) return null;
  const doubt = why => ({ head, items: [], unknown: [why] });
  if (!(isObject(found) && typeof found.head === 'string' && SHA.test(found.head) && Array.isArray(found.items) && found.items.every(itemLine)
    && Array.isArray(found.unknown) && found.unknown.every(oneLine))) return doubt('凭据里的这项信息读不懂');
  if (found.head !== head) return doubt(`凭据里的这项信息说的是 ${found.head.slice(0, 12)}，不是要合并的 ${head.slice(0, 12)}`);
  return { head, items: found.items, unknown: found.unknown };
}
// 须本人批准的改动类别，键的顺序就是台账里的固定顺序。前四类本人可在开场的预授权卡上勾选放行；协议大版本与更新通道固定由本人在批准卡上批准。
const PREAUTH_SCOPES = [
  { id: 'constructionRules', label: '施工活路牌与约定文档', detail: '如 .coda/construction-rules.md、AGENTS.md' },
  { id: 'checkDecisions', label: '骨架与检查报出的本人决定项', detail: '各仓检查报出的 ownerDecisions.items（禁止面仍由检查硬拦）' },
  { id: 'dataMigration', label: '需求内数据迁移与存储变更', detail: '本次需求范围内的格式升级、迁移与表列变更' },
  { id: 'externalAuth', label: '需求内对外人授权与门禁裁决变更', detail: '本次需求范围内的好友/访客授权与门禁裁决切换' },
];
export const OWNER_ONLY = ['protocolMajor', 'updateChannel'];
const CATEGORY_LABELS = { ...Object.fromEntries(PREAUTH_SCOPES.map(({ id, label }) => [id, label])), protocolMajor: '协议大版本升级', updateChannel: '更新通道变更' };
export const PROTECTED_CATEGORIES = Object.keys(CATEGORY_LABELS);
export const categoryNames = ids => ids.map(id => CATEGORY_LABELS[id]).join('、');
// 预授权卡的字段（coda:fields）。
export const preauthFields = [{ type: 'choices', id: 'allowedScopes', label: '允许自动放行的受保护范围', required: false, default: [], options: PREAUTH_SCOPES }];
// 本人在预授权卡上勾选放行的范围，只认可预批的四类。合并策略的来历没有卡的答复，恒为空。
export function allowedScopesOf(origin) {
  const ticked = origin?.answer?.values?.allowedScopes;
  return Array.isArray(ticked) ? PREAUTH_SCOPES.map(({ id }) => id).filter(id => ticked.includes(id)) : [];
}
// 一次自动签署实际按预授权放行的范围：登记时报备的类别，以及成员的检查报出了本人决定项时的 checkDecisions。
export const releasedScopes = ({ protectedCategories = [], members }) => PROTECTED_CATEGORIES.filter(id => protectedCategories.includes(id)
  || id === 'checkDecisions' && members.some(member => member.ownerDecisions?.items.length));
// 签署记录的来历 origin（放在记录上，不进 payload）：用户批准为 { kind: 答复里的 responder.kind }；预授权后自动签署为 { kind: PREAUTHORIZED, attempt, answer }；按合并策略自动签署为 { kind: MERGE_POLICY, until, overrides }。旧记录没有它，按来源未记录处理。
export const PREAUTHORIZED = 'preauthorization';
const ALLOW_OVERRIDES = 'authorize-overrides';
export const MERGE_POLICY = 'merge-policy';
export const allowsOverrides = origin => origin?.kind === MERGE_POLICY ? origin.overrides === true
  : origin?.kind === PREAUTHORIZED && origin.answer?.choice === ALLOW_OVERRIDES;
// 放行记录也可能来自旧块或上次评完的提交。另有当前提交的独立评审凭据，才可以按扩展授权签署。
export function reviewedOverride(ready) {
  const { overrideReview: review, reviewOverride: override, head, source } = ready;
  return ready.reviewPass === undefined && review?.head === head && review.kind === (source === 'simple' ? 'simple' : 'overall')
    && override?.by === 'agent' && isText(override.reason) && Array.isArray(override.openFindings) && override.openFindings.length > 0
    && override.openFindings.every(f => f?.level === 'must' && isText(f.title));
}
// 流程定义传来的预授权：offered 是出没出过那张卡；origin 是有效授权的来历，无效为 null；declined 是明确拒绝过。
// 明确拒绝只认两种：本人答了「不预授权」；卡被拒绝，宿主留下 { result: 'rejected' }（没有 responder）。别的都按没答。
// 有效须是本人答了「预授权」，且现在的轮次不早于出卡的轮次：原地续跑（workflow_resume）轮次递增，授权照样有效；轮次没记下或读不懂是无效。
const ATTEMPT = /^[1-9]\d*$/;
export function preauthorization({ PREAUTH_OFFERED, PREAUTH, PREAUTH_ATTEMPT, RUN_ATTEMPT }) {
  let answer;
  try { answer = JSON.parse(PREAUTH || 'null'); } catch { answer = null; }
  const offered = PREAUTH_OFFERED === 'true';
  const valid = offered && answer?.result === 'completed' && ['authorize', ALLOW_OVERRIDES].includes(answer.choice)
    && answer.responder?.kind === 'user' && ATTEMPT.test(PREAUTH_ATTEMPT) && ATTEMPT.test(RUN_ATTEMPT) && Number(RUN_ATTEMPT) >= Number(PREAUTH_ATTEMPT);
  const declined = offered && (answer?.result === 'rejected' || answer?.result === 'completed' && answer.choice === 'decline' && answer.responder?.kind === 'user');
  return { offered, declined, origin: valid ? { kind: PREAUTHORIZED, attempt: PREAUTH_ATTEMPT, answer } : null };
}
// 合并策略（设置 composer.mergePolicy）在 now（毫秒）时的状态。设置是至多一行的列表，那一行是 { until, overrides }。
// none 没有；unreadable 读不懂（problem 是原因）；expired 已过期；tooLong 超过 7 天；valid 有效。
const POLICY_LIMIT = 7 * 24 * 60 * 60_000;
const ZONED_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
export function mergePolicy(setting, now) {
  if (setting === undefined || setting === null || Array.isArray(setting) && !setting.length) return { state: 'none' };
  const unreadable = problem => ({ state: 'unreadable', problem });
  if (!Array.isArray(setting) || setting.length > 1 || !isObject(setting[0])) return unreadable('只能写一行，列是 until 与 overrides');
  const [{ until, overrides = false, ...unknown }] = setting;
  // 正则与 Date.parse 会把别的类型隐式转成字符串（单元素数组能过），先按类型判。
  const [, local] = typeof until === 'string' && ZONED_TIME.exec(until) || [];
  // Date 会把 2 月 30 日、24:00 进位成下一个有效时刻：按 UTC 读回来对不上原文的不算有效时间。
  const end = local && new Date(`${local}Z`).toJSON()?.startsWith(local) ? Date.parse(until) : NaN;
  if (Object.keys(unknown).length) return unreadable('有不认识的列');
  if (Number.isNaN(end)) return unreadable('until 不是有效的带时区时间');
  if (typeof overrides !== 'boolean') return unreadable('overrides 不是布尔值');
  return { state: end <= now ? 'expired' : end > now + POLICY_LIMIT ? 'tooLong' : 'valid', until, overrides };
}
// 宿主给每个脚本步骤的开工来历 CODA_RUN_START 为什么不算本人开工，是本人为空串。
export const startProblem = ({ CODA_RUN_START }) => CODA_RUN_START === 'user' ? ''
  : CODA_RUN_START ? '这次交付不是你本人开工的' : '这个版本的 Coda 没有提供开工来历，不能确认是你本人开工的';
// 一次签署覆盖的内容：本阶段每个成员的 PR、版本、合并方式、验收证据与勾选的合并后动作，本阶段的设备验收（acceptanceSign，没开验收为 null），以及本阶段的依赖发布前置与后续阶段。
// 签署内容也含成员的带问题放行记录（memberReady 的可选字段 reviewOverride，没有为 null）：放行内容变了，旧签署不再有效。
// 带了形状合法的 reviewPass 才多这个键，带了 ownerDecisions 才多这个键（规范形式，就是批准卡列出的）：没带的成员，签署内容与摘要不变。
export function approvalPayload(ledger, stage, picked, acceptanceSign = null) {
  const members = ledger.members.filter(member => member.stage === stage && !member.merge).map(member => ({
    run: member.id, source: member.ready.source, ...member.instanceId && { instanceId: member.instanceId }, ...member.mount && { mount: member.mount }, projectId: member.ready.projectId, repo: member.ready.repo, pr: member.ready.pr.url, number: member.ready.pr.number,
    base: member.ready.base, checkedBase: member.ready.checkedBase, expectedHead: member.ready.head, method: member.ready.method, optionsDigest: member.optionsDigest,
    acceptance: member.acceptance?.head ?? null, selected: (picked[member.id] ?? []).map(({ workflow, inputs }) => ({ workflow, inputs })),
    reviewOverride: member.ready.reviewOverride ?? null, ...reviewPassOf(member.ready) && { reviewPass: reviewPassOf(member.ready) },
    ...member.ready.overrideReview && { overrideReview: member.ready.overrideReview },
    ...ownerDecisionsOf(member.ready) && { ownerDecisions: ownerDecisionsOf(member.ready) },
  }));
  return { deliveryId: ledger.deliveryId, revision: ledger.revision, stage, stageId: ledger.stages[stage].id, members, after: ledger.stages[stage].after,
    ...ledger.noProtectedChanges === true && { noProtectedChanges: true }, ...ledger.protectedCategories?.length && { protectedCategories: ledger.protectedCategories },
    later: ledger.stages.slice(stage + 1).map(later => later.members), acceptance: acceptanceSign && acceptanceSnapshot(acceptanceSign) };
}
// 本阶段的有效签署：同一 revision 与阶段，摘要对得上落盘的内容，内容里的版本仍是台账里剩余未合并成员的，签了设备验收的台账里本阶段的验收仍是签的那一轮。
// 只核对落盘的签署内容，不按合并途中已缩小的待合并成员重建整阶段的内容。
export function currentApproval(ledger, stage) {
  const approval = ledger.approvals.findLast(a => a.kind === 'stage' && a.revision === ledger.revision && a.stage === stage);
  if (!approval || digestOf(approval.payload) !== approval.payloadDigest) return null;
  if ((approval.payload.noProtectedChanges === true) !== (ledger.noProtectedChanges === true)) return null;
  if (canonical(approval.payload.protectedCategories ?? []) !== canonical(ledger.protectedCategories ?? [])) return null;
  const signed = approval.payload.acceptance, now = ledger.acceptance;
  if (signed && !(ledger.stages[stage].id === approval.payload.stageId && now?.stage === approval.payload.stageId && canonical(acceptanceSnapshot({ acceptance: now, confirmUnverified: signed.confirmUnverified })) === canonical(signed))) return null;
  const pending = ledger.members.filter(member => member.stage === stage && !member.merge);
  return pending.every(member => approval.payload.members.some(signed => signed.run === member.id && signed.expectedHead === member.ready.head
    && signed.checkedBase === member.ready.checkedBase && canonical(signed.reviewOverride ?? null) === canonical(member.ready.reviewOverride ?? null)
    && canonical(signed.reviewPass ?? null) === canonical(reviewPassOf(member.ready))
    && canonical(signed.overrideReview ?? null) === canonical(member.ready.overrideReview ?? null)
    && canonical(signed.ownerDecisions ?? null) === canonical(ownerDecisionsOf(member.ready)))) ? approval : null;
}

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
// coda self run 读到的成员运行（受信任的 coda/workflow-run@2）：返回 { ready, finishedAt }（交出它的「核对版本」作业完成的时刻）或 { error }。环境模式下 allowed 是工作区里各仓登记的项目。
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
  if (allowed && !allowed.includes(ready.projectId)) return { error: `${runId} 的项目 ${ready.projectId} 不在这个工作区的仓里` };
  return { ready, finishedAt: job.finishedAt ?? null };
}
// 读实时 PR 的 GraphQL：gh pr view --json 不支持 mergeQueueEntry。字段与 gh pr view 的同名（mergeCommit 只取 oid），另加合并队列与自动合并。
export const PR_QUERY = 'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { state number url baseRefName baseRefOid headRefOid mergeCommit { oid } mergeable mergeQueueEntry { id state position } autoMergeRequest { enabledAt mergeMethod } } } }';
// 实时 PR 与 memberReady 不符之处（开着的、仓库、编号、目标分支名、head）。目标分支只是前进了（baseRefOid 不再是 checkedBase）不算不符：
// 门禁后目标分支合入别的 PR 是常态，冲突另由 mergeable 判断。
export function prDrift(now, ready) {
  const repo = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/\d+$/i.exec(now.url ?? '');
  return [now.state !== 'OPEN' && `状态 ${now.state}`, (!repo || `${repo[1]}/${repo[2]}/${repo[3]}`.toLowerCase() !== ready.repo.toLowerCase()) && `仓库 ${now.url}`,
    now.number !== ready.pr.number && `编号 ${now.number}`, now.baseRefName !== ready.base && `目标分支 ${now.baseRefName}`,
    now.headRefOid !== ready.head && `head ${now.headRefOid}（应为 ${ready.head}）`].filter(Boolean);
}
// 已合并的 PR 能否记账：仓库、编号、目标分支名、head 与非空合并提交都要对得上。返回不符之处。
export const mergedDrift = (now, ready) => [now.state !== 'MERGED' && `状态 ${now.state}`,
  ...prDrift({ ...now, state: 'OPEN' }, ready), !now.mergeCommit?.oid && '没有合并提交'].filter(Boolean);

// 登记的成员：裸运行 ID，或运行的引用（旧别名 coda://workflow-runs/<UUID>、规范地址 coda://coda.workflow/run/<UUID>），都归一成运行 ID。
// 地址须恰好是这两种：UUID 写全、不带 ? 参数、# 片段或多余的路径。别的都是 null。
const RUN_ALIAS = /^coda:\/\/workflow-runs\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
function memberId(value) {
  const text = String(value ?? '').trim();
  if (/^[\w-]+$/.test(text)) return text;
  const alias = RUN_ALIAS.exec(text), address = alias ? null : parseAddress(text);
  return alias?.[1] ?? (address && !address.parameters.length ? recordOf(address, 'coda/workflow-run@2')?.id ?? null : null);
}
// 登记的备注：每行一个成员运行 ID（一个阶段），或 JSON { stages: [{ members: [...], after: [{ kind, member, package, version }] }], protected?: [类别] }。返回 { stages, reported }（reported 是报备的受保护类别）或 { error }。
export function parseRegistration(note) {
  const text = String(note ?? '').trim();
  let stages, reported = [];
  if (text.startsWith('{')) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { error: '登记的 JSON 读不出来' }; }
    if (!Array.isArray(parsed?.stages) || !parsed.stages.length) return { error: 'stages 须为非空数组' };
    stages = parsed.stages.map(stage => ({ members: Array.isArray(stage?.members) ? stage.members.map(memberId) : [], after: stage?.after ?? [] }));
    if (parsed.protected !== undefined) reported = parsed.protected;
    if (!Array.isArray(reported) || !reported.every(id => PROTECTED_CATEGORIES.includes(id))) return { error: `protected 须为数组，每项只能是 ${PROTECTED_CATEGORIES.join('、')}` };
  } else stages = [{ members: text.split(/\r?\n/).filter(line => line.trim()).map(memberId), after: [] }];
  const all = stages.flatMap(stage => stage.members);
  if (all.includes(null)) return { error: '成员须写运行 ID、coda://workflow-runs/<UUID> 或 coda://coda.workflow/run/<UUID>，UUID 写全，不带 ? 参数或 # 片段' };
  if (stages.some(stage => !stage.members.length || stage.members.some(m => !m))) return { error: '每个阶段至少一个成员运行 ID' };
  if (!unique(all)) return { error: '同一个成员运行不能登记两次' };
  for (const stage of stages) {
    if (!Array.isArray(stage.after) || !stage.after.every(a => isObject(a) && a.kind === 'npm-published' && stage.members.includes(a.member) && isText(a.package) && isText(a.version)
      && (a.workflow === undefined || isText(a.workflow))))
      return { error: 'after 每项须为 { kind: "npm-published", member（本阶段的成员）, package, version }，可选 workflow（发布它的流程名）' };
  }
  return { stages, reported };
}

// —— 台账 ——
// 第一次读到清单时记下它说的是哪一个工作区：v2 是 workspaceId、environmentId，v1 是 checkoutId、entryProjectId（读到才有这两项）。ownProjectId 只在不是多仓的会话里记：这次运行自己的项目。
export const newLedger = deliveryId => ({ v: 2, deliveryId, workspaceId: null, environmentId: null, ownProjectId: null, revision: 0, cursor: 0,
  state: 'collecting', stages: [], members: [], optionMap: {}, inputMap: {}, approvals: [] });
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
