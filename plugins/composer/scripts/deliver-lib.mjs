// 需求交付（deliver.mjs）的纯函数：环境改动清单与勾选项的自足校验、成员凭据核对、单卡短 ID、规范化摘要与台账的原子写。
// 不碰 gh、coda，测试直接引入；与协议包 @coda-console/protocol/workflow 的 environmentChangesProblem、optionsProblem 判定一致（测试交叉核对）。
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const SHA = /^[0-9a-f]{40}$/;
const isText = value => typeof value === 'string' && /\S/u.test(value);
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const length = value => [...value].length;
// 对象恰有这些键（required 都在、没有别的）。
const exactKeys = (value, keys, optional = []) => Object.keys(value).every(key => keys.includes(key) || optional.includes(key)) && keys.every(key => Object.hasOwn(value, key));
const nullOr = (value, test) => value === null || test(value);
const unique = list => new Set(list).size === list.length;

// —— 环境改动清单（workflow/environment-changes.json 与其上的不变量）——
const MAPPINGS = ['entry', 'unique', 'missing', 'ambiguous'];
const TREES = ['present', 'absent', 'foreign', 'unreadable'];
const DISPOSITIONS = ['unchanged', 'no-net-change', 'ready', 'blocked'];
const REASONS = ['DIRTY', 'WRONG_BRANCH', 'DETACHED', 'DIVERGED', 'NO_PROJECT', 'AMBIGUOUS_PROJECT', 'TREE_ABSENT', 'FOREIGN_TREE', 'READ_FAILED'];
const MAPPING_REASONS = ['NO_PROJECT', 'AMBIGUOUS_PROJECT'];
const TREE_REASONS = { absent: 'TREE_ABSENT', foreign: 'FOREIGN_TREE', unreadable: 'READ_FAILED' };
const GIT_REASONS = ['DIRTY', 'WRONG_BRANCH', 'DETACHED', 'DIVERGED'];
export const MEMBER_FIELDS = ['mount', 'repo', 'baseRef', 'frozenCommit', 'expectedBranch', 'mapping', 'projectId', 'candidates', 'worktree', 'branch', 'head',
  'dirty', 'descendsFromFrozen', 'treeChanged', 'disposition', 'reasons'];

// 一个成员的形状（16 个字段与各自的类型、条件约束）：不合返回原因。
function memberShape(member) {
  if (!isObject(member)) return '须为对象';
  if (!exactKeys(member, MEMBER_FIELDS)) return `须恰有 ${MEMBER_FIELDS.join('、')} 这 16 个字段`;
  const { mapping, worktree, disposition, reasons, candidates } = member;
  const bool = value => nullOr(value, v => typeof v === 'boolean');
  const wrong = [
    !['mount', 'repo', 'baseRef', 'expectedBranch'].every(key => isText(member[key])) && 'mount、repo、baseRef、expectedBranch 须为非空文字',
    !(typeof member.frozenCommit === 'string' && SHA.test(member.frozenCommit)) && 'frozenCommit 须为 40 位小写十六进制',
    !MAPPINGS.includes(mapping) && 'mapping 不合法',
    !nullOr(member.projectId, isText) && 'projectId 须为非空文字或 null',
    !(Array.isArray(candidates) && candidates.every(c => isObject(c) && exactKeys(c, ['id', 'name']) && isText(c.id) && isText(c.name)) && unique(candidates.map(c => c.id))) && 'candidates 不合法',
    !TREES.includes(worktree) && 'worktree 不合法',
    !nullOr(member.branch, isText) && 'branch 须为非空文字或 null',
    !nullOr(member.head, v => typeof v === 'string' && SHA.test(v)) && 'head 须为 40 位小写十六进制或 null',
    !['dirty', 'descendsFromFrozen', 'treeChanged'].every(key => bool(member[key])) && 'dirty、descendsFromFrozen、treeChanged 须为布尔或 null',
    !DISPOSITIONS.includes(disposition) && 'disposition 不合法',
    !(Array.isArray(reasons) && reasons.every(r => REASONS.includes(r)) && unique(reasons)) && 'reasons 不合法',
  ].find(Boolean);
  if (wrong) return wrong;
  const git = [member.head, member.dirty, member.descendsFromFrozen, member.treeChanged];
  if (worktree === 'present' && !(typeof member.head === 'string' && git.slice(1).every(v => typeof v === 'boolean'))) return 'worktree 为 present 时 head 须是提交，dirty、descendsFromFrozen、treeChanged 须是布尔';
  if (worktree !== 'present' && !([member.branch, ...git].every(v => v === null) && disposition === 'blocked')) return `worktree 为 ${worktree} 时 Git 字段都须为 null、disposition 须为 blocked：不能当作没有改动`;
  if (mapping === 'missing' && !(member.projectId === null && candidates.length === 0)) return 'mapping 为 missing 时 projectId 须为 null、candidates 为空';
  if (mapping === 'ambiguous' && !(member.projectId === null && candidates.length >= 2)) return 'mapping 为 ambiguous 时 projectId 须为 null、candidates 至少 2 项';
  if ((mapping === 'entry' || mapping === 'unique') && !(typeof member.projectId === 'string' && candidates.length === 1)) return 'mapping 为 entry 或 unique 时 projectId 须为文字、candidates 恰一项';
  if (disposition === 'ready' && !(reasons.length === 0 && worktree === 'present' && member.dirty === false && member.descendsFromFrozen === true && member.treeChanged === true
    && (mapping === 'entry' || mapping === 'unique'))) return 'ready 的事实不符';
  if (disposition === 'blocked' && reasons.length < 1) return 'blocked 须至少有一个原因';
  return null;
}
// 一个成员的跨字段不变量（形状已合）：映射与原因、树状态与 Git 事实、四种 disposition 各自的含义。
function memberFacts(member) {
  const { mapping, worktree, reasons, disposition } = member, has = reason => reasons.includes(reason);
  const isUnique = mapping === 'entry' || mapping === 'unique', present = worktree === 'present';
  if (isUnique && !(member.candidates[0].id === member.projectId && !MAPPING_REASONS.some(has))) return 'entry、unique 的候选须恰为 projectId，且不含映射原因';
  if (mapping === 'missing' && !(has('NO_PROJECT') && !has('AMBIGUOUS_PROJECT'))) return 'missing 须含 NO_PROJECT 且不含 AMBIGUOUS_PROJECT';
  if (mapping === 'ambiguous' && !(has('AMBIGUOUS_PROJECT') && !has('NO_PROJECT'))) return 'ambiguous 须含 AMBIGUOUS_PROJECT 且不含 NO_PROJECT';
  if (!present) {
    const own = TREE_REASONS[worktree];
    if (!(has(own) && !GIT_REASONS.some(has) && Object.values(TREE_REASONS).every(r => r === own || !has(r)))) return `worktree 为 ${worktree} 时原因须恰含 ${own}，不含 Git 原因`;
  } else {
    const wrongBranch = member.branch !== null && member.branch !== member.expectedBranch;
    if (Object.values(TREE_REASONS).some(has)) return 'present 时不含树状态原因';
    if (has('DETACHED') !== (member.branch === null) || (member.branch === null && has('WRONG_BRANCH'))) return 'DETACHED 与 branch 为 null 不对应';
    if (has('WRONG_BRANCH') !== wrongBranch) return 'WRONG_BRANCH 与分支不对应';
    if (has('DIRTY') !== member.dirty) return 'DIRTY 与 dirty 不对应';
    if (has('DIVERGED') !== (member.descendsFromFrozen === false)) return 'DIVERGED 与 descendsFromFrozen 不对应';
    if (member.head === member.frozenCommit && member.treeChanged !== false) return 'head 等于 frozenCommit 时 treeChanged 须为 false';
  }
  const same = present && member.branch === member.expectedBranch && member.dirty === false && member.descendsFromFrozen === true && member.treeChanged === false;
  if (disposition === 'unchanged') return same && member.head === member.frozenCommit ? null : 'unchanged 的事实不符';
  if (disposition === 'no-net-change') return same && member.head !== member.frozenCommit ? null : 'no-net-change 的事实不符';
  if (disposition === 'ready') {
    return isUnique && present && member.branch === member.expectedBranch && member.head !== member.frozenCommit && member.dirty === false
      && member.descendsFromFrozen === true && member.treeChanged === true && reasons.length === 0 ? null : 'ready 的事实不符';
  }
  const blocking = reasons.some(r => !MAPPING_REASONS.includes(r)) || (member.treeChanged === true && !isUnique);
  return reasons.length >= 1 && blocking ? null : 'blocked 须有阻断的原因；没改动的成员只有映射诊断时不阻断';
}
// session-environment-changes 的 snapshot（已解析）：合法返回 null，否则一句原因。读不到、不存在、不是这个环境的工作树绝不当没有改动。
export function snapshotProblem(snapshot) {
  if (!isObject(snapshot) || !exactKeys(snapshot, ['version', 'checkoutId', 'entryProjectId', 'members'])) return '须为恰有 version、checkoutId、entryProjectId、members 的对象';
  if (snapshot.version !== 1) return 'version 须为 1';
  if (!isText(snapshot.checkoutId) || !isText(snapshot.entryProjectId)) return 'checkoutId、entryProjectId 须为非空文字';
  const { members } = snapshot;
  if (!Array.isArray(members) || !members.length) return 'members 至少一项';
  for (const [index, member] of members.entries()) {
    const problem = memberShape(member);
    if (problem) return `成员 ${isObject(member) && isText(member.mount) ? member.mount : index + 1}：${problem}`;
  }
  if (!unique(members.map(m => m.mount))) return 'mount 不能重复';
  if (members[0].mapping !== 'entry' || members.filter(m => m.mapping === 'entry').length !== 1) return 'members 须恰有一个 entry，且在最前';
  if (members[0].projectId !== snapshot.entryProjectId) return '入口成员的 projectId 须等于 entryProjectId';
  for (const member of members) {
    const problem = memberFacts(member);
    if (problem) return `成员 ${member.mount}：${problem}`;
  }
  return null;
}

// —— 单卡勾选项（workflow/options.json）——
const OPTION_ID = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/, INPUT_ID = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const named = (value, max) => typeof value === 'string' && /\S/u.test(value) && length(value) <= max;
// 一个答复的勾选项：合法返回 null，否则一句原因。
export function optionsProblem(list) {
  if (!Array.isArray(list)) return '勾选项须为数组';
  if (list.length > 12) return '最多 12 个勾选项';
  for (const [index, option] of list.entries()) {
    const at = `勾选项 ${index + 1}`;
    if (!isObject(option) || !exactKeys(option, ['id', 'name'], ['detail', 'default', 'inputs'])) return `${at} 须为有 id、name，可有 detail、default、inputs 的对象`;
    if (typeof option.id !== 'string' || !OPTION_ID.test(option.id)) return `${at} 的 id 不合法`;
    if (!named(option.name, 40)) return `${at} 的 name 须为 1–40 个字`;
    if (option.detail !== undefined && !(typeof option.detail === 'string' && length(option.detail) <= 200)) return `${at} 的 detail 超过 200 字`;
    if (option.default !== undefined && typeof option.default !== 'boolean') return `${at} 的 default 须为布尔`;
    if (option.inputs !== undefined) {
      const { inputs } = option;
      if (!Array.isArray(inputs) || inputs.length > 4) return `${at} 最多带 4 个输入`;
      if (!inputs.every(input => isObject(input) && exactKeys(input, ['id', 'label']) && typeof input.id === 'string' && INPUT_ID.test(input.id) && named(input.label, 40))) return `${at} 的输入不合法`;
      if (!unique(inputs.map(input => input.id))) return `${at} 的输入 id 重复`;
    }
  }
  return unique(list.map(option => option.id)) ? null : '勾选项 id 重复';
}

// 按字符截到 max 个（Unicode 码点），超了末尾换成「…」。
export const clip = (value, max) => length(value) <= max ? value : `${[...value].slice(0, max - 1).join('')}…`;
// 确定性短编号：成员在台账 members 里的序号、它的候选项在 hook-joiners 列表里的序号、输入在候选项 inputs 里的序号。不从流程名、输入名派生。
export const optionId = (member, option) => `o_${member}_${option}`;
export const inputId = (member, option, input) => `i_${member}_${option}_${input}`;
// develop 成员的 run 由系统注入（preview-lane-reclaim 回收泳道），不出现在卡上，也不许卡片文字覆盖。
export const systemInput = (member, id) => member.ready.source === 'develop' && id === 'run';

// 一组成员（台账里的序号）的卡片勾选项与 ID 映射：展示名加项目前缀。offered 是成员的 hook-joiners 列表（或重签时传入的那一份）。
export function cardOptions(ledger, indexes, offeredOf = member => member.offered) {
  const options = [], optionMap = {}, inputMap = {};
  for (const m of indexes) {
    const member = ledger.members[m];
    offeredOf(member).forEach((offer, k) => {
      const id = optionId(m, k), inputs = [];
      optionMap[id] = [member.id, offer.id];
      (offer.inputs ?? []).forEach((input, j) => {
        if (systemInput(member, input.id)) return;
        const at = inputId(m, k, j);
        inputMap[at] = [member.id, offer.id, input.id];
        inputs.push({ id: at, label: clip(input.label || input.id, 40) });
      });
      options.push({ id, name: clip(`${member.name}: ${offer.name ?? offer.id}`, 40), ...offer.detail ? { detail: clip(offer.detail, 200) } : {},
        ...typeof offer.default === 'boolean' ? { default: offer.default } : {}, ...inputs.length ? { inputs } : {} });
    });
  }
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
// run-workflows 的 inputs：批准的文字；develop 成员再注入系统派生的 run（覆盖任何同名文字），simple 成员不注入。
export const hookInputs = (member, hook) => ({ ...hook.inputs, ...member.ready.source === 'develop' ? { run: member.ready.runId } : {} });

// —— 规范化与摘要 ——
export const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : isObject(value) ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
export const digestOf = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
// 一次签署覆盖的内容：本阶段每个成员的 PR、版本、合并方式、验收证据与勾选的合并后动作，以及本阶段的依赖发布前置与后续阶段。
export function approvalPayload(ledger, stage, picked) {
  const members = ledger.members.filter(member => member.stage === stage && !member.merge).map(member => ({
    run: member.id, source: member.ready.source, projectId: member.ready.projectId, repo: member.ready.repo, pr: member.ready.pr.url, number: member.ready.pr.number,
    base: member.ready.base, checkedBase: member.ready.checkedBase, expectedHead: member.ready.head, method: member.ready.method, optionsDigest: member.optionsDigest,
    acceptance: member.acceptance?.head ?? null, selected: (picked[member.id] ?? []).map(({ workflow, inputs }) => ({ workflow, inputs })),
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
    && signed.checkedBase === member.ready.checkedBase)) ? approval : null;
}

// —— 成员凭据 ——
// 成员运行停在「待交付」的那张任务：review/simple 是 deliver，composer/develop 是 delivery。
export const MEMBER_FLOWS = { 'review/simple': { source: 'simple', task: 'deliver' }, 'composer/develop': { source: 'develop', task: 'delivery' } };
const finishedJob = (status, id) => {
  const jobs = Array.isArray(status?.jobs) ? status.jobs : Object.entries(status?.jobs ?? {}).map(([job, value]) => ({ job, ...value }));
  const job = jobs.find(j => j.job === id);
  return job && (job.state === undefined || job.state === 'succeeded') ? job : null;
};
// coda self run 读到的成员运行（受信任的 coda/workflow-run@1）：返回 { ready, finishedAt }（交出它的「核对版本」作业完成的时刻）或 { error }。环境模式下 allowed 是冻结环境里 entry、unique 映射的项目。
export function readyOf(found, { runId, deliveryId, allowed = null }) {
  const flow = MEMBER_FLOWS[`${found?.plugin}/${found?.workflow}`];
  if (!found?.local || !flow) return { error: `${runId} 不是本机的 review/simple 或 composer/develop 运行` };
  if (found.spec?.inputs?.delivery !== deliveryId) return { error: `${runId} 的 inputs.delivery 不是本交付 ${deliveryId}` };
  const waiting = (found.status?.current ?? []).some(place => (place?.node ?? place) === flow.task);
  if (found.state !== 'waiting' || !waiting) return { error: `${runId} 没有停在「待交付」（${found.state}）` };
  const job = finishedJob(found.status, 'ready'), text = job?.outputs?.memberReady;
  let ready;
  try { ready = JSON.parse(text); } catch { ready = null; }
  if (!isObject(ready) || ready.v !== 1) return { error: `${runId} 没有 memberReady v1（旧版成员不收，请升级后重新提交验收）` };
  const bad = [
    ready.delivery !== deliveryId && 'delivery', ready.source !== flow.source && 'source', ready.runId !== runId && 'runId', ready.projectId !== found.project && 'projectId',
    !isText(ready.repo) && 'repo', !(isObject(ready.pr) && Number.isInteger(ready.pr.number) && isText(ready.pr.url)) && 'pr', !isText(ready.base) && 'base',
    !SHA.test(ready.checkedBase ?? '') && 'checkedBase', !SHA.test(ready.head ?? '') && 'head', !['merge', 'squash', 'rebase'].includes(ready.method) && 'method',
  ].filter(Boolean);
  if (bad.length) return { error: `${runId} 的 memberReady 不合法：${bad.join('、')}` };
  if (allowed && !allowed.includes(ready.projectId)) return { error: `${runId} 的项目 ${ready.projectId} 不在冻结环境的 entry、unique 映射里` };
  return { ready, finishedAt: job.finishedAt ?? null };
}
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
  state: 'collecting', stages: [], members: [], optionMap: {}, inputMap: {}, approvals: [] });
// 同目录临时文件写入、fsync、rename，再 fsync 目录：崩溃后要么是旧台账、要么是新台账。
export function saveAtomic(path, value) {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  const file = openSync(temporary, 'w');
  try { writeSync(file, JSON.stringify(value)); fsyncSync(file); } finally { closeSync(file); }
  renameSync(temporary, path);
  const folder = openSync(dirname(path), 'r');
  try { fsyncSync(folder); } finally { closeSync(folder); }
}
