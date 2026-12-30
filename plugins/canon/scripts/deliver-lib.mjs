// 环境交付（deliver.mjs）的纯函数：成员凭据核对、登记备注、开工范围、批准卡勾选项。不碰 git、gh、coda，测试直接引入。
import { parseAddress, recordOf } from '@coda-console/protocol/address';
import { mountNamed, mountNames, obstacles, reasonsText } from './delivery-baseline.mjs';
import { clip, isSha, parsePrUrl } from './shared.mjs';

const isText = value => typeof value === 'string' && value.trim() !== '';
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

// —— 开工范围 ——
const scoped = m => ({ instanceId: m.instanceId, mount: m.mount, projectId: m.projectId, head: m.head });
// 有改动的目录都在开工预计里、主 Agent 又没手动核对过，就直接算核对过；多出来的须它核对。
export function autoScope(plan, members) {
  const ready = members.filter(m => m.delivery.state === 'ready'), expected = plan.expected.map(name => mountNamed(members, name).member);
  if (!plan.manual && expected.length && ready.every(m => expected.includes(m))) plan.scope = ready.map(scoped);
}
// 「核对本次范围」：备注是目录名。不通过返回原因。
export function selectScope(plan, members, note) {
  const found = mountNames(note, members).map(name => mountNamed(members, name)), wrong = found.flatMap(({ error }) => error ?? []), chosen = [...new Set(found.flatMap(({ member }) => member ?? []))];
  if (!found.length) return '备注写本需求涉及的目录名，以空格分隔';
  if (wrong.length) return wrong.join('；');
  const bad = chosen.filter(m => obstacles(m).length);
  if (bad.length) return `${bad.map(m => `${m.mount}（${reasonsText(obstacles(m))}）`).join('、')} 现在不能交接：先处理工作树、项目登记或远端仓库，再选「重新扫描」`;
  Object.assign(plan, { manual: true, scope: chosen.map(scoped) });
  return '';
}
// 这个目录现在的提交核对过没有。
export const inScope = (plan, m) => plan.scope.some(s => s.instanceId === m.instanceId && s.projectId === m.projectId && s.head === m.head);

// —— 成员凭据 ——
const DOUBT = '凭据里的这项信息读不懂';
const line = value => isText(value) && !/[\r\n\u2028\u2029]/.test(value);
// 要不要本人批准的汇总（owner-decisions.mjs）：读不懂、说的不是要合并的提交、或没有一条目标分支的保护检查成功过，按说不清处理，绝不当作没有。
export function needsOf({ head, checkedBase, checks, approvalNeeds: found }) {
  if (!(isObject(found) && Array.isArray(found.items) && found.items.every(line) && Array.isArray(found.unknown) && found.unknown.every(line))) return { items: [], unknown: [DOUBT] };
  const { items, unknown } = found, guarded = Array.isArray(checks?.approvalRuns) && checks.approvalRuns.length > 0;
  return { items, unknown: [...unknown, ...found.head === head ? [] : ['凭据里的这项信息说的不是要合并的提交'], ...found.base === checkedBase ? [] : ['凭据里的这项信息不是对着它检查过的目标分支提交'], ...guarded || unknown.length ? [] : ['目标分支的保护检查（approval）没有成功跑过']] };
}
// coda self run 读到的成员运行 → { ready }：过了门禁成功结束，凭据是它公开的结束输出 result；或 { error }。只读结束输出，不看它的内部步骤。allowed 是工作区里各仓登记的项目，非环境会话为 null。
export function readyOf(found, { id, delivery, allowed = null }) {
  if (!found?.local || found.plugin !== 'canon' || found.workflow !== 'develop') return { error: `${id} 不是本机的 canon/develop 运行` };
  if (found.spec?.inputs?.delivery !== delivery) return { error: `${id} 的 inputs.delivery 不是本交付 ${delivery}` };
  if (found.state !== 'succeeded') return { error: `${id} 还没有过门禁并成功结束（${found.state}）` };
  const outputs = found.status?.outputs;
  if (outputs?.outcome !== 'ready') return { error: `${id} 的结束输出 outcome 不是 ready（${outputs?.outcome || '没有'}）` };
  let ready;
  try { ready = JSON.parse(outputs.result); } catch { /* 往下按没有凭据处理 */ }
  if (!isObject(ready) || ready.v !== 2) return { error: `${id} 的结束输出 result 不是第 2 版的合格凭据` };
  const pr = isObject(ready.pr) ? parsePrUrl(ready.pr.url) : null, runs = ready.checks?.approvalRuns, shots = ready.mainPath?.screenshots;
  const lists = ['openDeviations', 'openCounterexamples'].filter(key => !Array.isArray(ready[key]));
  const bad = [
    ready.delivery !== delivery && 'delivery', ready.source !== 'canon' && 'source', ready.runId !== id && 'runId', ready.projectId !== found.project && 'projectId', !isText(ready.repo) && 'repo',
    !(Number.isInteger(ready.attempt) && ready.attempt > 0) && 'attempt', !pr && 'pr', pr && (pr.repo !== ready.repo || pr.number !== ready.pr.number) && 'pr 与 repo、编号对不上', !isText(ready.base) && 'base',
    // 空的 checkedBase 是没读到目标分支：保护检查没跑成，汇总里必有说不清。
    !(isSha(ready.checkedBase) || ready.checkedBase === '' && ready.approvalNeeds?.unknown?.length) && 'checkedBase', !isSha(ready.head) && 'head', !['merge', 'squash', 'rebase'].includes(ready.method) && 'method', !isObject(ready.checks) && 'checks', isObject(ready.checks) && !(Array.isArray(runs) && runs.every(run => isObject(run) && isText(run.workflow) && isText(run.runId))) && 'checks.approvalRuns',
    !(isObject(ready.mainPath) && isText(ready.mainPath.summary)) && 'mainPath', !(shots === undefined || Array.isArray(shots) && shots.every(path => typeof path === 'string')) && 'mainPath.screenshots', ...lists,
    (typeof ready.cleanVerify !== 'boolean' || !lists.length && ready.cleanVerify !== !(ready.openDeviations.length + ready.openCounterexamples.length)) && 'cleanVerify',
  ].filter(Boolean);
  if (bad.length) return { error: `${id} 的合格凭据不合法：${bad.join('、')}` };
  return allowed && !allowed.includes(ready.projectId) ? { error: `${id} 的项目 ${ready.projectId} 不在这个工作区的仓里` } : { ready };
}

// 登记的成员：裸运行 ID，或运行的引用（旧别名 coda://workflow-runs/<UUID>、规范地址 coda://coda.workflow/run/<UUID>），都归一成运行 ID。
// 地址须恰好是这两种：UUID 写全、不带 ? 参数、# 片段或多余的路径。别的都是 null。
const RUN_ALIAS = /^coda:\/\/workflow-runs\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
function memberId(value) {
  const text = String(value ?? '').trim();
  if (/^[\w-]+$/.test(text)) return text;
  const alias = RUN_ALIAS.exec(text), address = alias ? null : parseAddress(text);
  return alias?.[1] ?? (address && !address.parameters.length ? recordOf(address, 'coda/workflow-run@2')?.id ?? null : null);
}
// 登记的备注：每行一个成员运行，按合并顺序。
export function parseRegistration(note) {
  const members = String(note ?? '').split(/\r?\n/).filter(row => row.trim()).map(memberId);
  if (!members.length || members.some(id => !id)) return { error: '备注每行写一个成员的运行 ID、coda://workflow-runs/<UUID> 或 coda://coda.workflow/run/<UUID>，UUID 写全，不带 ? 参数或 # 片段，按合并顺序' };
  return new Set(members).size === members.length ? { members } : { error: '同一个成员运行不能登记两次' };
}

// —— 批准卡的勾选项 ——
// 一组成员的合并后流程合成一张卡：短 ID o_<成员>_<候选>、i_<成员>_<候选>_<输入>，名字 ≤ 40 字且两两不同，前缀是成员在卡上的编号。
export function cardOptions(members) {
  const taken = new Set();
  return members.flatMap((member, m) => member.offered.map((offer, k) => {
    const full = `[${m + 1}] ${clip(member.name, 14)}: ${offer.name ?? offer.id}`;
    let name = clip(full, 40);
    for (let n = 2; taken.has(name); n++) name = `${clip(full, 39 - String(n).length - 1)} #${n}`;
    taken.add(name);
    const inputs = (offer.inputs ?? []).map((input, j) => ({ id: `i_${m}_${k}_${j}`, label: clip(input.label || input.id, 40) }));
    return { id: `o_${m}_${k}`, name, detail: clip([`${member.ready.repo} PR #${member.ready.pr.number} · ${offer.id}`, offer.detail].filter(Boolean).join('：'), 200), default: offer.default === true, ...inputs.length && { inputs } };
  }));
}
// 卡上勾的（hooks.mjs 的 ticked）还原成每个成员自己的 [{ workflow, inputs }]，按成员的顺序。
export const byMember = (members, picked) => members.map((member, m) => picked.map(({ id, inputs }) => [id.split('_').map(Number), inputs]).filter(([[, at]]) => at === m)
  .map(([[, , k], inputs]) => ({ workflow: member.offered[k].id, inputs: Object.fromEntries(Object.entries(inputs).map(([id, text]) => [member.offered[k].inputs[Number(id.split('_')[3])].id, text])) })));
