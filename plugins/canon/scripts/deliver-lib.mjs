// 环境交付（deliver.mjs）的纯函数：成员凭据核对、登记备注、开工范围、批准卡勾选项、发布时间核对。不碰 git、gh、coda，测试直接引入。
import { parseAddress, recordOf } from '@coda-console/protocol/address';
import { clip, isSha } from './shared.mjs';

const isText = value => typeof value === 'string' && value.trim() !== '';
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

// 须本人批准的改动类别：登记时报备了任何一类，都不能按合并策略自动签署。
export const PROTECTED = {
  constructionRules: '施工活路牌与约定文档', checkDecisions: '检查报出的本人决定项', dataMigration: '数据迁移与存储变更',
  externalAuth: '对外人的授权与门禁裁决变更', protocolMajor: '协议大版本升级', updateChannel: '更新通道变更',
};
export const protectedNames = ids => ids.map(id => PROTECTED[id]).join('、');

// —— 开工范围 ——
export const names = text => [...new Set(String(text ?? '').split(/[\s,，、]+/).filter(Boolean))];
const scoped = m => ({ mount: m.mount, projectId: m.projectId, head: m.head });
// 有改动的目录都在开工预计里、主 Agent 又没手动核对过，就直接算核对过；多出来的须它核对。
export function autoScope(plan, members) {
  const ready = members.filter(m => m.disposition === 'ready');
  if (!plan.manual && plan.expected.length && ready.every(m => plan.expected.includes(m.mount))) plan.scope = ready.map(scoped);
}
// 「核对本次范围」：备注是目录名。不通过返回原因。
export function selectScope(plan, members, note) {
  const mounts = names(note), chosen = mounts.map(mount => members.find(m => m.mount === mount)), missing = mounts.filter((_, i) => !chosen[i]);
  if (!mounts.length) return '备注写本需求涉及的目录名，以空格分隔';
  if (missing.length) return `环境里没有目录 ${missing.join('、')}`;
  const bad = chosen.filter(m => m.disposition === 'blocked' || !['entry', 'unique'].includes(m.mapping));
  if (bad.length) return `${bad.map(m => `${m.mount}（${m.reasons.join('、')}）`).join('、')} 现在不能交接：先处理工作树或项目映射，再选「重新扫描」`;
  Object.assign(plan, { manual: true, scope: chosen.map(scoped) });
  return '';
}
// 这个目录现在的提交核对过没有。
export const inScope = (plan, m) => plan.scope.some(s => s.mount === m.mount && s.projectId === m.projectId && s.head === m.head);

// —— 成员凭据 ——
const DOUBT = '凭据里的这项信息读不懂';
const line = value => isText(value) && !/[\r\n\u2028\u2029]/.test(value);
// 检查报出的、留给用户本人决定的改动：读不懂、或说的不是要合并的提交，按说不清处理，绝不当作没有。
export function decisionsOf({ head, ownerDecisions: found }) {
  if (!(isObject(found) && Array.isArray(found.items) && found.items.every(line) && Array.isArray(found.unknown) && found.unknown.every(line))) return { items: [], unknown: [DOUBT] };
  return found.head === head ? { items: found.items, unknown: found.unknown } : { items: [], unknown: ['凭据里的这项信息说的不是要合并的提交'] };
}
// coda self run 读到的成员运行 → { ready, finishedAt }：成员过了门禁就成功结束，凭据在「核对版本」的输出里（finishedAt 是它完成的时刻）或 { error }。allowed 是冻结环境里能交付的项目，非环境会话为 null。
export function readyOf(found, { id, delivery, allowed = null }) {
  if (!found?.local || found.plugin !== 'canon' || found.workflow !== 'develop') return { error: `${id} 不是本机的 canon/develop 运行` };
  if (found.spec?.inputs?.delivery !== delivery) return { error: `${id} 的 inputs.delivery 不是本交付 ${delivery}` };
  if (found.state !== 'succeeded') return { error: `${id} 还没有过门禁并成功结束（${found.state}）` };
  const { jobs = [] } = found.status ?? {};
  const job = (Array.isArray(jobs) ? jobs : Object.entries(jobs).map(([job, value]) => ({ job, ...value }))).findLast(job => job.job === 'ready');
  let ready;
  try { ready = JSON.parse(job.outputs.memberReady); } catch { /* 往下按没有凭据处理 */ }
  if (!isObject(ready) || ready.v !== 1) return { error: `${id} 没有 memberReady v1` };
  const lists = ['openDeviations', 'openCounterexamples'].filter(key => !Array.isArray(ready[key]));
  const bad = [
    ready.delivery !== delivery && 'delivery', ready.source !== 'canon' && 'source', ready.runId !== id && 'runId', ready.projectId !== found.project && 'projectId', !isText(ready.repo) && 'repo',
    !(Number.isInteger(ready.attempt) && ready.attempt > 0) && 'attempt', !(isObject(ready.pr) && Number.isInteger(ready.pr.number) && isText(ready.pr.url)) && 'pr', !isText(ready.base) && 'base',
    !isSha(ready.checkedBase) && 'checkedBase', !isSha(ready.head) && 'head', !['merge', 'squash', 'rebase'].includes(ready.method) && 'method', !isObject(ready.checks) && 'checks',
    !(isObject(ready.mainPath) && isText(ready.mainPath.summary)) && 'mainPath', ...lists,
    (typeof ready.cleanVerify !== 'boolean' || !lists.length && ready.cleanVerify !== !(ready.openDeviations.length + ready.openCounterexamples.length)) && 'cleanVerify',
  ].filter(Boolean);
  if (bad.length) return { error: `${id} 的 memberReady 不合法：${bad.join('、')}` };
  return allowed && !allowed.includes(ready.projectId) ? { error: `${id} 的项目 ${ready.projectId} 不在冻结环境能交付的项目里` } : { ready, finishedAt: job.finishedAt ?? null };
}

// 登记的成员：裸运行 ID，或运行的引用；别的地址是 null。
function memberId(value) {
  const text = String(value ?? '').trim(), id = text.replace(/^coda:\/\/workflow-runs\//, '');
  if (!/[:?]/.test(id)) return id;
  const address = parseAddress(text);
  return address && !address.parameters.length ? recordOf(address, 'coda/workflow-run@1')?.id ?? null : null;
}
// 登记的备注：每行一个成员运行（一个阶段），或 {"stages":[{"members":[…],"after":[{kind,member,package,version,dependents}]}],"protected":[类别]}。
// dependents 是后续阶段里要用上这个产物的成员：发布核实后只作废它们。没写就是没有。
export function parseRegistration(note) {
  const text = String(note ?? '').trim();
  let stages, reported = [];
  if (text.startsWith('{')) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { error: '登记的 JSON 读不出来' }; }
    if (!Array.isArray(parsed.stages) || !parsed.stages.length) return { error: 'stages 须为非空数组' };
    reported = parsed.protected ?? [];
    if (!Array.isArray(reported) || !reported.every(id => Object.hasOwn(PROTECTED, id))) return { error: `protected 每项只能是 ${Object.keys(PROTECTED).join('、')}` };
    stages = parsed.stages.map(stage => ({ members: (Array.isArray(stage?.members) ? stage.members : []).map(memberId),
      after: Array.isArray(stage?.after ?? []) ? (stage?.after ?? []).map(a => isObject(a) ? { ...a, member: memberId(a.member), dependents: a.dependents === undefined ? [] : Array.isArray(a.dependents) ? a.dependents.map(memberId) : null } : a) : null }));
  } else stages = [{ members: text.split(/\r?\n/).filter(row => row.trim()).map(memberId), after: [] }];
  const all = stages.flatMap(stage => stage.members);
  if (stages.some(stage => !stage.members.length) || all.some(id => !id)) return { error: '每个阶段至少一个成员，写运行 ID 或 coda://workflow-runs/<ID>' };
  if (new Set(all).size !== all.length) return { error: '同一个成员运行不能登记两次' };
  const known = (a, stage) => isObject(a) && a.kind === 'npm-published' && stage.members.includes(a.member) && isText(a.package) && isText(a.version) && (a.workflow === undefined || isText(a.workflow));
  if (stages.some(stage => !stage.after?.every(a => known(a, stage)))) return { error: 'after 每项须是 {"kind":"npm-published","member":本阶段的成员,"package":…,"version":…}，可另给 workflow（发布它的流程名）与 dependents' };
  const after = stages.map((_, i) => stages.slice(i + 1).flatMap(stage => stage.members));
  return stages.some((stage, i) => stage.after.some(a => !a.dependents?.every(id => id && after[i].includes(id))))
    ? { error: 'dependents 须是数组，每项都是排在后面的阶段里的成员运行 ID' } : { stages, reported };
}

// —— 依赖发布 ——
export const sameReceipt = (a, b) => a.member === b?.member && a.package === b.package && a.version === b.version;
export const receiptsDone = stage => stage.after.every(a => stage.receipts.some(r => sameReceipt(a, r)));
// 发布流程：点了名（after.workflow）就只认它，否则名字里有 publish 或 release。
export const isPublish = (after, ...flows) => flows.some(name => after.workflow ? name === after.workflow : /publish|release/i.test(name ?? ''));
// 合并提交上的发布运行：GitHub Actions 的（github）与本机 Coda 的（local）合在一起看，null 是那一边读不到。
// done 是成功的，新的在前；final 是再等也不会有别的结果：两边都读到了，也没有还在跑的。failed 是 final 且没有一个成功；其余没有成功的还要等，why 说明在等什么。
export function publishRuns(after, oid, github, local) {
  const all = [
    ...(github ?? []).filter(run => run.headSha === oid && isPublish(after, run.workflowName, run.name)).map(run => ({ id: String(run.databaseId), name: run.workflowName || run.name,
      state: run.status !== 'completed' ? 'busy' : run.conclusion === 'success' ? 'done' : run.conclusion, start: run.startedAt || run.createdAt, end: run.updatedAt })),
    ...(local ?? []).filter(run => isPublish(after, run.workflow)).map(run => ({ id: run.id, name: run.workflow,
      state: run.state === 'succeeded' ? 'done' : ['failed', 'cancelled'].includes(run.state) ? run.state : 'busy', start: run.startedAt, end: run.finishedAt })),
  ];
  const named = run => `${run.name}（${run.id}）`, busy = all.filter(run => run.state === 'busy'), done = all.filter(run => run.state === 'done').sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
  const unread = [!github && 'GitHub Actions', !local && '本机 Coda'].filter(Boolean), final = !busy.length && !unread.length;
  if (done.length) return { done, final };
  if (final && all.length) return { done, failed: `合并提交 ${oid} 上的发布运行没有成功：${all.map(run => `${named(run)} ${run.state}`).join('、')}` };
  return { done, why: [busy.length ? `发布运行还没跑完：${busy.map(named).join('、')}` : `合并提交 ${oid} 上还没有${all.length ? '成功的' : ''}发布运行`, unread.length && `读不到 ${unread.join('、')} 的运行`].filter(Boolean).join('，') };
}
// npm 上的发布时刻须在发布运行的起止之间：早了是拿旧版本冒充。npm 异步处理，允许晚于运行结束 15 分钟。没问题是空串。
export function timeProblem(published, start, end) {
  const [from, to, at] = [start, end, published].map(Date.parse);
  return from <= at && at <= to + 15 * 60_000 ? '' : `npm 上的发布时间 ${published} 不在这次运行的起止（${start} – ${end}）之间`;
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
