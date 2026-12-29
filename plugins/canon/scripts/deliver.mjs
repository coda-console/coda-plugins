// 环境交付（deliver.bpmn）的各步：读冻结环境的改动、登记成员（过了门禁、成功结束的 canon/develop）、签署、逐仓合并、合并后流程、依赖发布与结果。
// 台账是产物 deliver.json，每次整份原子写。接下来做什么都从台账推出来（hook-next），中断后重跑任何一步都从真实状态接着走。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { autoScope, byMember, cardOptions, decisionsOf, inScope, isPublish, names, parseRegistration, PROTECTED, protectedNames, publishRuns, readyOf, receiptsDone, sameReceipt, selectScope, timeProblem } from './deliver-lib.mjs';
import { deliveryMembers, scanBaseline } from './delivery-baseline.mjs';
import { closeFences } from './details.mjs';
import { checksProblem } from './github-checks.mjs';
import { defaults, missingText, pagesOf, ticked } from './hooks.mjs';
import { currentPolicy, decisionBlocks, decisionsText } from './policy.mjs';
import { attached, byOwner, fail, followers, json, lastFailure, mergedDrift, now, output, outputs, ownEnv, prDrift, queued, recordLive, saveAtomic, self, short, trySelf, viewPr } from './shared.mjs';
import { openText } from './verify-lib.mjs';

const env = process.env, action = process.argv[2], runId = env.GITHUB_RUN_ID, answer = json('RESPONSE', {}), note = String(answer.note ?? '').trim();
const path = join(env.CODA_ARTIFACTS, 'deliver.json');
const ledger = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { v: 1, mode: 'failed', error: '还没有读取环境', plan: { expected: [], scope: [], manual: false }, revision: 0, stages: [], members: [], guards: {}, feedback: '' };
// 每个步骤都是新进程，协议的校验器加载慢：只在校验环境清单与勾选项时加载。
const validators = () => import('@coda-console/protocol/workflow');
const save = (changes = {}) => saveAtomic(path, Object.assign(ledger, changes));

// —— 台账里推出来的 ——
const merged = () => ledger.members.filter(member => member.merge);
const current = () => ledger.members.find(member => member.status !== 'done');
const pendingIn = stage => ledger.members.filter(member => member.stage === stage && !member.merge);
const stageMembers = () => pendingIn(current()?.stage);
const stageOf = id => ledger.stages.find(stage => stage.id === id);
const byId = id => ledger.members.find(member => member.id === id);
const headsOf = members => Object.fromEntries(members.map(({ id, ready }) => [id, ready.head]));
// 签署与设备验收都绑定这次登记、这个阶段与每个成员的提交，换了任何一个就不算。
const holds = signed => Boolean(signed) && signed.revision === ledger.revision && signed.stage === current()?.stage && stageMembers().every(({ id, ready }) => signed.heads[id] === ready.head);
const bind = more => ({ revision: ledger.revision, stage: current().stage, heads: headsOf(stageMembers()), at: now(), ...more });
// 欠着发布回执的阶段：成员都合并并收尾了，回执还没齐。
const owed = () => ledger.stages.find(stage => !receiptsDone(stage) && ledger.members.every(member => member.stage !== stage.id || member.status === 'done'));
// 冻结环境的盘面，已按本交付合并过的换算（delivery-baseline.mjs）；非环境会话是空的。
const board = () => ledger.snapshot ? deliveryMembers(ledger.plan, ledger.snapshot.members, merged()) : [];
const mapped = m => ['entry', 'unique'].includes(m.mapping);
// 非环境会话里宿主只许发起项目的跨项目挂点与本机同步：别的项目只合并。
const foreign = ({ ready }) => ledger.mode !== 'environment' && ready.projectId !== ledger.entryProjectId;

// 交回「登记成员」：原因写在卡上，签署作废。
const collect = (text, changes = {}) => { save({ feedback: text, approval: null, acceptance: null, sign: null, ...changes }); output('route', 'collect'); };
// 这个成员的凭据作废：须由同一个项目新的一条 develop 换掉。已合并的保留，别的成员不受影响。gone 是它的 PR 已经不开着，提交不变、另开 PR 也行。
const stale = (member, reason, gone = false) => { Object.assign(member, { stale: { reason, gone } }); delete member.merging; };
// 依赖发布后的门槛按项目记：成员换了运行也还在。旧台账按成员运行记。
const guardOf = (project, ...ids) => [project, ...ids].map(key => ledger.guards[key]).find(Boolean);
const AGAIN = '在它的目录里改好并提交，重新扫描后照「交接」重新发起 develop（inputs 带 report，沿用原来的 PR），过了门禁再登记剩余的成员：换过的写新的运行 ID，没作废的仍写原来的';
function recheck(member, reason, gone) {
  stale(member, reason, gone);
  collect(`${reason}\n已停止后续合并，合并过的保留。${member.name} 要交出新版本：${AGAIN}。`);
}
const hold = problem => { save(); outputs({ route: 'reconcile', problem }); };
const queuedText = ({ name, ready }) => `${name} 的 PR ${ready.pr.url} 已进合并队列（或开了自动合并），GitHub 还没合并它。流程不会重复发起。`;

// 按 GitHub 上的合并记账：与签署的不符就停在对账卡，不跑它的合并后流程，也不合后面的。
function recordMerged(member, pr) {
  const drift = mergedDrift(pr, { url: member.ready.pr.url, base: member.ready.base, head: member.ready.head });
  if (drift.length) return hold(`${member.name} 的 PR ${member.ready.pr.url} 已在 GitHub 合并，但与批准的不符：${drift.join('；')}。流程不会重新合并，也不会回滚。`);
  Object.assign(member, { merge: { oid: pr.mergeCommit.oid, at: now(), worktreeHead: ledger.snapshot?.members.find(m => m.projectId === member.ready.projectId)?.head }, status: 'merged' });
  for (const key of [member.ready.projectId, member.id]) delete ledger.guards[key];
  save();
  output('route', 'hooks');
}

// 不能按合并策略自动签署的原因：设了策略却不能时写在批准卡最上面。
function autoBlocks(members, missing) {
  const { noProtectedChanges, protectedCategories, deferred, handed } = ledger;
  const blocks = [deferred && '你选过「暂不合并」，之后都由你批准', handed, protectedCategories.length ? `涉及受保护改动：${protectedNames(protectedCategories)}` : !noProtectedChanges && '登记时没有确认已排除须你批准的改动',
    ...members.flatMap(({ name, ready }) => [!ready.cleanVerify && '核验后还有没解的原话偏离或反例', ...decisionBlocks(decisionsOf(ready))].filter(Boolean).map(why => `${name} ${why}`)),
    missing.length && `默认勾选的合并后流程要你填字（${missingText(missing)}）`].filter(Boolean);
  // 都满足才逐个读此刻的 GitHub 检查，有一个不过就不再读。
  for (const { name, ready } of blocks.length ? [] : members) {
    const problem = checksProblem(ready.pr.url);
    if (problem) return [`${name} 的 ${problem}`];
  }
  return blocks;
}

// —— 写给人看的 ——
const scopeText = () => `开工预计：${ledger.plan.expected.join('、') || '没有指定'}。`;
function contextText() {
  const lines = [], { mode, plan, snapshot } = ledger, members = board();
  if (mode === 'environment') {
    lines.push(`${scopeText()}环境 checkout ${snapshot.checkoutId}。`);
    const blocked = members.filter(m => m.disposition === 'blocked'), ready = members.filter(m => m.disposition === 'ready'), done = members.filter(m => m.disposition === 'already-merged');
    if (blocked.length) lines.push('', '### 阻塞', '不处理不能登记。流程不会替你提交、切分支或注册项目。处理后选「重新扫描」。', ...blocked.map(m =>
      `- ${m.mount}（${m.repo}）：${m.reasons.join('、')}${m.candidates.length > 1 ? `。候选项目：${m.candidates.map(c => `${c.name}（${c.id}）`).join('、')}，请交用户确定` : ''}`));
    if (done.length) lines.push('', `已合入、不用再登记：${done.map(m => m.mount).join('、')}。不要回退它们的工作树。`);
    const unscoped = ready.filter(m => !inScope(plan, m)), handoff = ready.filter(m => inScope(plan, m) && mapped(m));
    if (unscoped.length) lines.push('', '### 先核对范围', '这些目录有改动，但不在开工预计里，或核对过后提交又变了。确认是本需求的就选「核对本次范围」，备注写全部目录名；归属不明先问用户，不要擅自提交或清理。',
      ...unscoped.map(m => `- ${m.mount}（${m.repo}）${m.head}`));
    if (handoff.length) {
      lines.push('', '### 交接', '每个目录照做一次，不再 confirm。还在进行中的成员继续用原来那条运行，不要重复发起；已经结束、又有新提交的才照新的命令再发起一次，它用自己的本地分支，推到同一条远端分支、沿用同一个 PR。',
        '发起前把 `report` 换成你写的三节汇报（`### 做了什么`、`### 需要你知道`、`### 自报未做与未验`），就不用再答「交上改动」。');
      for (const m of handoff) {
        const ref = `refs/heads/delivery/${runId}/${m.head}`;
        const inputs = { ...env.TITLE && { title: env.TITLE }, delivery: runId, handoffRef: ref, handoffHead: m.head, base: m.baseRef || '', report: '<三节汇报>', ...plan.reviewer && { reviewer: plan.reviewer } };
        lines.push(`- **${m.mount}**（${m.repo}）${m.head}`, `  1. 推送：\`git -C "${m.mount}" push --force-with-lease=${ref}: origin ${m.head}:${ref}\`（引用已指向这个提交也算成功，指向别的就停下交用户）`,
          `  2. 发起：workflow_run(project=${JSON.stringify(m.projectId)}, workflow="develop", message="<本仓分工：这个仓要做哪些、哪些归别的仓>", inputs=${JSON.stringify(inputs)})`);
      }
      lines.push('', '成员在自己的分支上返工出了新提交时：核实原工作树没有额外改动，再把它快进到成员交出的提交，然后「重新扫描」。登记只认与盘面一致的提交，不要强制重置。');
    }
    if (!blocked.length && !ready.length) lines.push('', '冻结环境里没有待交付的改动。');
  } else if (mode === 'plain') lines.push('这不是多仓环境的会话：请在各项目分别发起 canon 的 develop，inputs 带 '
    + `delivery="${runId}" 与 title，message 写本仓分工，等它们过了门禁成功结束再登记；要交新版本就照样再发起一次，它从远端 canon/${runId} 的上一版开自己的分支，沿用同一个 PR。别的项目的成员只合并，不跑合并后流程；要跑请从多仓环境的会话发起交付。`);
  else lines.push(`读取冻结环境失败，不能登记，也不能按没有改动结束：${ledger.error}\n排查后选「重新扫描」。`);
  if (ledger.members.length) lines.push('', '### 已登记', ...ledger.members.map(({ id, name, ready, merge, stale: old }) =>
    `- ${name} ${ready.pr.url}（运行 ${id}，${short(ready.head)}）${merge ? `已合并 ${merge.oid}` : old ? `须交出新版本：${old.reason}` : ''}`));
  if (ledger.feedback) lines.push('', '### 待处理', ledger.feedback);
  return lines.join('\n');
}
const hookNames = (member, hooks) => hooks.map(({ workflow }) => member.offered.find(o => o.id === workflow)?.name ?? workflow).join('、');
// 批准卡：最上面是要用户先看的（没解的条目、留给他决定的改动、受保护类别），然后逐仓的 PR、提交与取证，再是发布前置与后续阶段。
function cardText(members, picked) {
  const stage = stageOf(current().stage), at = ledger.stages.indexOf(stage), rest = ledger.stages.slice(at + 1);
  const open = members.filter(({ ready }) => !ready.cleanVerify), decided = members.map(member => [member, decisionsText(decisionsOf(member.ready))]).filter(([, text]) => text);
  return [
    ...open.map(({ name, ready }) => `### ⚠ ${name}：核验后仍有没解的条目\n${openText({ wordDeviations: ready.openDeviations, counterexamples: ready.openCounterexamples }).replace(/^### /gm, '#### ')}${ready.declinedReason ? `\n\n**主 Agent 不改的理由**\n${closeFences(ready.declinedReason)}` : ''}`),
    ...decided.map(([{ name }, text]) => text.replace('### ', `### ${name}：`)),
    ledger.protectedCategories.length && `### 涉及受保护改动\n${protectedNames(ledger.protectedCategories)}`,
    `### 第 ${at + 1}/${ledger.stages.length} 阶段，按顺序合并\n${members.map((member, i) => { const { id, name, ready } = member; return [`${i + 1}. **${name}** ${ready.pr.url}`,
      `   - 合进 ${ready.base}，提交 ${short(ready.head)}，方式 ${ready.method}`, `   - 真实入口：${ready.mainPath.status === 'verified' ? '已实测' : '没验到'}。${ready.mainPath.summary.replace(/\s*\n\s*/g, ' ')}`,
      guardOf(ready.projectId, id) && '   - 依赖发布后更新过的新版本', foreign(member) && '   - 只合并，不跑合并后流程（非环境会话）', picked && `   - 合并后运行：${hookNames(member, picked[i]) || '不运行'}`].filter(Boolean).join('\n'); }).join('\n')}`,
    ...members.flatMap(({ name, ready }) => (ready.mainPath.screenshots ?? []).map((path, i) => `![${name} 运行态截图 ${i + 1}](${path})`)),
    ledger.acceptance && '**设备验收**：你已通过这些提交。', stage.after.length && `### 合并后要等的发布\n${stage.after.map(a => `- ${a.package}@${a.version}`).join('\n')}`,
    rest.length && `### 后续阶段，到时另行批准\n${rest.map((s, i) => `- 第 ${at + i + 2} 阶段：${ledger.members.filter(m => m.stage === s.id).map(m => m.name).join('、')}`).join('\n')}`, scopeText(),
  ].filter(Boolean).join('\n\n');
}
const checked = async options => { const problem = (await validators()).optionsProblem(options); if (problem) fail(`批准卡勾选项不合规范：${problem}`); return JSON.stringify(options); };

// —— 依赖发布的回执 ——
const RUN_FIELDS = 'headSha,status,conclusion,workflowName,name,createdAt,startedAt,updatedAt', spanOf = run => [run.startedAt || run.createdAt, run.updatedAt];
// 读一条命令的 JSON 输出：失败、超时、读不懂都是 null。
function ask(bin, args) {
  const done = spawnSync(bin, args, { encoding: 'utf8', env: bin === 'gh' ? ownEnv() : env, timeout: 20_000 });
  try { return done.status === 0 ? JSON.parse(done.stdout) : null; } catch { return null; }
}
// npm 上这个版本的 { published, integrity }，查不到是 null。带 scope 的包在默认源查不到时再向公网源查一次：.npmrc 里按 scope 配的源优先于 --registry，两样都要给。
function npmOf({ package: name, version }) {
  const PUBLIC = 'https://registry.npmjs.org', scope = /^(@[^/]+)\//.exec(name)?.[1];
  for (const more of [[], ...scope ? [[`--registry=${PUBLIC}`, `--${scope}:registry=${PUBLIC}`]] : []]) {
    const found = ask('npm', ['view', `${name}@${version}`, 'time', 'dist.integrity', '--json', ...more]), published = found?.time?.[version];
    if (published) return { published, integrity: found['dist.integrity'] ?? '' };
  }
  return null;
}
// sourceRun 须是这个成员的合并提交上成功的发布运行：GitHub Actions（数字 ID）或本机 Coda 运行；发布时刻与 integrity 向 npm 核对。没问题是空串。自动核验也走这里，npm 上的 found 已经查过就不再查。
function receiptProblem(after, { integrity, sourceRun }, found = null) {
  const { merge, ready } = byId(after.member);
  let start, end;
  if (/^\d+$/.test(sourceRun)) {
    const run = ask('gh', ['run', 'view', sourceRun, '-R', ready.repo, '--json', RUN_FIELDS]);
    if (!(run?.headSha === merge.oid && run.status === 'completed' && run.conclusion === 'success')) return `GitHub Actions 运行 ${sourceRun} 不是 ${ready.repo} 在 ${merge.oid} 上成功完成的运行`;
    if (!isPublish(after, run.workflowName, run.name)) return `GitHub Actions 运行 ${sourceRun}（${run.workflowName ?? run.name}）不是发布流程`;
    [start, end] = spanOf(run);
  } else {
    const run = trySelf('run', { run: sourceRun });
    if (!(run?.local && run.project === ready.projectId && run.state === 'succeeded' && (run.spec.commit ?? run.status.outputs?.commit) === merge.oid)) return `Coda 运行 ${sourceRun} 不是这个项目在 ${merge.oid} 上成功结束的本机运行`;
    if (!isPublish(after, run.workflow)) return `Coda 运行 ${sourceRun}（${run.workflow}）不是发布流程`;
    [start, end] = [run.status.startedAt, run.status.finishedAt];
  }
  found ??= npmOf(after);
  if (!found?.published) return 'npm 上还查不到它的发布时间，请稍后重试';
  return timeProblem(found.published, start, end) || (found.integrity === integrity ? '' : `npm 上的 integrity 是「${found.integrity || '查不到'}」，与回执不符`);
}
// 自动核验一项发布：{ receipt } 是核实过的；{ fatal } 是等也没用，交人看；{ why } 是还没好，接着等。
// 发布可能跑在 GitHub Actions，也可能跑在本机 Coda：有一次成功且对得上就采纳；两边都读到了、都没有还在跑的，才说得上等也没用。
function probe(after) {
  const { merge, ready } = byId(after.member), spec = `${after.package}@${after.version}`, about = text => `${spec}：${text}`;
  const runs = ask('gh', ['run', 'list', '-R', ready.repo, '--commit', merge.oid, '--limit', '100', '--json', `databaseId,${RUN_FIELDS}`]);
  const { done, final, failed, why } = publishRuns(after, merge.oid, Array.isArray(runs) ? runs : null, trySelf('publish-runs', { project: ready.projectId, commit: merge.oid })?.runs ?? null);
  if (failed) return { fatal: about(failed) };
  if (!done.length) return { why: about(why) };
  const found = npmOf(after);
  if (!found?.published || !found.integrity) return { why: about('发布运行成功了，npm 上还查不到发布时间或 integrity') };
  const fits = done.filter(run => !timeProblem(found.published, run.start, run.end));
  if (!fits.length) return { [final ? 'fatal' : 'why']: about(timeProblem(found.published, done[0].start, done[0].end)) };
  let problem;
  for (const { id } of fits) {
    const receipt = { member: after.member, package: after.package, version: after.version, integrity: found.integrity, sourceRun: id };
    problem = receiptProblem(after, receipt, found);
    if (!problem) return { receipt: { ...receipt, at: now() } };
  }
  return { why: about(problem) };
}
// 回执记进台账，自动与手动共用。只改内存，由 released 写出结果后落盘：只作废点名依赖这些产物的成员，它们须换新提交、重新过门禁、重新登记与签署。没点名的不受影响。
function settle(stage, receipts) {
  const named = new Set(stage.after.flatMap(a => a.dependents ?? [])), hit = ledger.members.filter(m => !m.merge && named.has(m.id));
  const what = receipts.map(r => `${r.package}@${r.version}`).join('、');
  for (const m of hit) {
    const uses = stage.after.filter(a => a.dependents?.includes(m.id)), used = uses.map(a => `${a.package}@${a.version}`).join('、'), key = m.ready.projectId, old = guardOf(key, m.id);
    // 门槛是它依赖的那几份回执里最晚核实的一份（各份是先后核实的，与排列无关），也不早于原来的门槛。
    const at = [...receipts.filter(r => uses.some(a => sameReceipt(a, r))).map(r => r.at), ...old ? [old.at] : []].reduce((a, b) => Date.parse(b) > Date.parse(a) ? b : a);
    stale(m, `依赖 ${used} 已发布，须更新依赖版本`);
    ledger.guards[key] = { heads: [...new Set([...old?.heads ?? [], m.ready.head])], at };
  }
  stage.receipts = receipts;
  const absent = unlisted();
  Object.assign(ledger, { approval: null, acceptance: null, sign: null, feedback: afterRelease() === 'next' ? '' : [`已核实发布：${what}。`, hit.length && `${hit.map(m => m.name).join('、')} 要更新依赖版本：${AGAIN}。`,
    absent.length && `预计目录里还没登记：${absent.join('、')}。要改的更新依赖后照常交接、登记，连同没合并的成员一起写。`,
    '没有别的成员了就选「无待交付成员」，接着做真实环境验证。'].filter(Boolean).join('\n') });
}
// 开工预计里还没有登记成员的目录。盘面里没有的（非环境会话），按成员名或仓库名认。
function unlisted() {
  return ledger.plan.expected.filter(mount => {
    const project = ledger.snapshot?.members.find(m => m.mount === mount)?.projectId;
    return !ledger.members.some(({ name, ready }) => project ? ready.projectId === project : [name, ready.repo.split('/').at(-1)].includes(mount));
  });
}
// 回执落盘后去哪：有作废的、预计目录还没登记全，就回登记；没写过预计目录、后面又没有成员，说不清完没完，也回登记。其余直接往下走。
function afterRelease() {
  const left = ledger.members.filter(m => !m.merge);
  return left.some(m => m.stale) || unlisted().length || !left.length && !ledger.plan.expected.length ? 'collect' : 'next';
}

// 发布核实了：先写出结果再落盘。写不出（磁盘满、文件没了）这一步就失败，台账仍欠着回执，照常重来或请人交；落盘后才中断的，重跑时已经不欠，照样走到这里。
function released() {
  outputs({ route: afterRelease(), feedback: '' });
  save();
}

// 登记：全部核对过才改台账。不通过抛出原因。
function register() {
  const no = text => { throw Object.assign(new Error(text), { refused: true }); };
  const { stages: listedStages, reported, error } = parseRegistration(note);
  if (error) no(error);
  const protectedCategories = Object.keys(PROTECTED).filter(id => answer.options?.[id] === true || reported.includes(id)), noProtectedChanges = answer.options?.noProtectedChanges === true;
  if (noProtectedChanges && protectedCategories.length) no(`「已排除须本人批准的改动」与报备的类别（${protectedNames(protectedCategories)}）互斥，只能选一边`);
  const listed = listedStages.flatMap(stage => stage.members), members = board(), open = ledger.members.filter(m => !m.merge), renamed = new Map();
  const blocked = members.filter(m => m.disposition === 'blocked');
  if (blocked.length) no(`环境里还有被阻塞的目录：${blocked.map(m => `${m.mount}（${m.reasons.join('、')}）`).join('、')}`);
  const allowed = ledger.mode === 'environment' ? members.filter(mapped).map(m => m.projectId) : null;
  const fresh = new Map(listed.map(id => {
    if (byId(id)?.merge) no(`${id} 已合并，不用再登记`);
    const { ready, finishedAt, error: bad } = readyOf(self('run', { run: id }), { id, delivery: runId, allowed });
    if (bad) no(bad);
    // 它换掉台账里哪个还没合并的成员：同一条运行、同一个 PR，或同一个项目。换新运行随时可以；作废过的必须换，提交也要变（PR 已经关了的除外）。
    const spare = open.filter(m => !listed.includes(m.id) && !renamed.has(m.id)), url = ready.pr.url.toLowerCase();
    const old = open.find(m => m.id === id) ?? spare.find(m => m.ready.pr.url.toLowerCase() === url) ?? spare.find(m => m.ready.projectId === ready.projectId), guard = guardOf(ready.projectId, id, old?.id);
    if (old?.stale && old.id === id) no(`${id} 是作废的旧运行，要重新发起 develop：${old.stale.reason}`);
    if (old?.stale && !old.stale.gone && ready.head === old.ready.head) no(`${id} 仍是作废的旧提交 ${short(ready.head)}：${old.stale.reason}`);
    if (old) renamed.set(old.id, id);
    // 依赖发布后还须门禁在最近一次回执之后才完成。
    if (guard?.heads.includes(ready.head)) no(`${id} 仍是依赖发布前的提交 ${short(ready.head)}：更新依赖版本、提交后重新过门禁`);
    if (guard && !(Date.parse(finishedAt) > Date.parse(guard.at))) no(`${id} 的门禁在依赖发布回执（${guard.at}）之前就完成了：更新依赖版本后重新过门禁`);
    const taken = followers(ready.projectId, ready.pr.url);
    if (taken) no(`${ready.pr.url} 已被进行中的 pull-request 运行接管：${taken}（流程不会取消它）`);
    const pr = viewPr(ready.pr.url), drift = [pr.state !== 'OPEN' && `状态 ${pr.state}`, ...prDrift(pr, { url: ready.pr.url, base: ready.base, head: ready.head })].filter(Boolean);
    if (drift.length) no(`${id} 的 PR ${ready.pr.url} 与它交出的不符：${drift.join('；')}`);
    if (queued(pr)) no(`${ready.pr.url} 已在合并队列里或开了自动合并：先在 GitHub 取消`);
    // 盘面：有改动的目录，交出的必须就是核对过的那个提交。没改动的目录可以由成员在自己的工作树里做。
    const m = members.find(m => m.projectId === ready.projectId);
    if (m?.disposition === 'ready' && ready.head !== m.head) no(`${m.mount} 的盘面是 ${m.head}，${id} 交出的是 ${ready.head}：确认没有遗漏的改动，把工作树快进到交出的提交后「重新扫描」`);
    if (m?.disposition === 'ready' && !inScope(ledger.plan, m)) no(`${m.mount} 的提交还没核对过：先选「核对本次范围」`);
    if (m?.baseRef && ready.base !== m.baseRef) no(`${m.mount} 的目标分支应为 ${m.baseRef}，${id} 是 ${ready.base}`);
    return [id, { id, name: m?.candidates.find(c => c.id === m.projectId)?.name ?? ready.repo.split('/').at(-1), ready, status: 'registered', offered: null, digest: '', selected: null, merge: null }];
  }));
  const covered = project => [...fresh.values()].some(({ ready }) => ready.projectId === project), dropped = open.filter(m => m.stale && !m.stale.gone && !covered(m.ready.projectId));
  if (dropped.length) no(`须重新登记剩余的成员，缺 ${dropped.map(m => `${m.name} 的新运行（原来是 ${m.id}）`).join('、')}`);
  const missing = members.filter(m => m.disposition === 'ready' && !covered(m.projectId));
  if (missing.length) no(`有改动的目录没有登记：${missing.map(m => m.mount).join('、')}`);

  // 已有成员合并的阶段留着，它原来的成员（或换掉它的新运行）回到原阶段；其余按登记的阶段接在后面。
  const revision = ledger.revision + 1, kept = merged(), here = id => listed.includes(id) || kept.some(m => m.id === id), rename = id => renamed.get(id) ?? id, was = new Map([...renamed].map(([from, to]) => [to, from]));
  const stages = ledger.stages.filter(stage => kept.some(m => m.stage === stage.id)).map(stage => ({ ...stage,
    after: stage.after.map(a => ({ ...a, member: rename(a.member), dependents: (a.dependents ?? []).map(rename).filter(here) })).filter(a => here(a.member)) }));
  const home = id => { const old = byId(was.get(id) ?? id)?.stage; return stages.some(stage => stage.id === old) ? old : null; };
  const placed = [...kept];
  listedStages.forEach((stage, i) => {
    const id = `${revision}.${i + 1}`;
    for (const run of stage.members) placed.push(Object.assign(fresh.get(run), { stage: home(run) ?? id }));
    for (const a of stage.after) { const at = stages.find(s => s.id === home(a.member)), same = at?.after.find(b => sameReceipt(a, b)); if (same) Object.assign(same, a.dependents.length && { dependents: a.dependents }); else at?.after.push(a); }
    if (stage.members.some(run => !home(run))) stages.push({ id, after: stage.after.filter(a => !home(a.member)), receipts: [] });
  });
  const urls = placed.map(m => m.ready.pr.url.toLowerCase()), twice = urls.find((url, i) => urls.indexOf(url) !== i);
  if (twice) no(`同一个 PR 登记了两次：${twice}`);
  for (const [i, stage] of stages.entries()) {
    const projects = placed.filter(m => m.stage === stage.id).map(m => m.ready.projectId);
    if (new Set(projects).size !== projects.length) no(`第 ${i + 1} 阶段里同一个项目有两个 PR：第二个排进下一阶段`);
  }
  const order = Object.fromEntries(stages.map((stage, i) => [stage.id, i]));
  save({ revision, stages, members: placed.sort((a, b) => order[a.stage] - order[b.stage]), noProtectedChanges, protectedCategories, feedback: '', handed: '', approval: null, acceptance: null, sign: null });
}

switch (action) {
  // 发起时没同时给需求名与需求原文，由主 Agent 写：第一行需求名，其后是目标。
  case 'brief': {
    const [title, ...rest] = note.split(/\r?\n/), goal = rest.join('\n').trim(), whole = Boolean(title.trim() && goal);
    outputs({ route: whole ? 'init' : 'brief', title: title.trim(), goal, feedback: whole ? '' : '备注第一行写需求名，空一行后写目标与完成标准，两样都要有。' });
    break;
  }
  case 'init':
    save({ plan: { ...ledger.plan, expected: names(env.EXPECTED), reviewer: json('REVIEWER') } });
    outputs({ title: env.TITLE, goal: env.GOAL });
    break;
  // 冻结环境的改动清单：不合规范直接失败，不当作没有改动。
  case 'environment': {
    const snapshot = json('SNAPSHOT'), problem = (await validators()).environmentChangesProblem(snapshot);
    if (problem) fail(`环境改动清单不合规范：${problem}`);
    if (ledger.snapshot && ledger.snapshot.checkoutId !== snapshot.checkoutId) fail(`冻结环境变了：原来是 ${ledger.snapshot.checkoutId}，现在是 ${snapshot.checkoutId}`);
    scanBaseline(ledger.plan, snapshot, merged());
    Object.assign(ledger, { mode: 'environment', error: '', snapshot, entryProjectId: snapshot.entryProjectId });
    autoScope(ledger.plan, board());
    save();
    break;
  }
  // 读环境失败：宿主明说会话没有冻结环境、本交付也从没读到过，才按非环境会话手动收集；别的原因都不能当作没有环境。
  case 'plain': {
    const { error } = lastFailure('discover');
    if (!ledger.snapshot && /运行所属的会话没有冻结的环境|没有本机会话/.test(error)) save({ mode: 'plain', error: '', entryProjectId: self('run', { run: runId }).project });
    else save({ mode: 'failed', error: error || '读不到失败的原因' });
    break;
  }
  case 'context':
    outputs({ text: contextText(), hasEnvironment: ledger.mode === 'environment' });
    break;
  case 'register': {
    const { choice } = answer;
    if (choice === 'stop') { output('route', 'stop'); break; }
    if (choice === 'rescan') { save({ feedback: '' }); output('route', 'discover'); break; }
    if (ledger.mode === 'failed') { collect('冻结环境还没读到，不能登记，也不能结束。请排查后选「重新扫描」。'); break; }
    if (choice === 'none') {
      const left = board().filter(m => ['ready', 'blocked'].includes(m.disposition));
      // 登记过的都合并了、盘面也没有剩下的：没有别的成员了，接着往下走。
      if (ledger.members.length && !left.length && ledger.members.every(m => m.merge)) { save({ feedback: '' }); output('route', 'next'); }
      else if (ledger.members.length || left.length) collect(`还有${left.length ? `没交付的改动（${left.map(m => m.mount).join('、')}）` : '已登记还没合并的成员'}，不能按没有成员结束。`);
      else output('route', 'none');
      break;
    }
    if (choice === 'scope') { collect(ledger.mode !== 'environment' ? '这不是多仓环境，没有目录要核对，直接登记成员。' : selectScope(ledger.plan, board(), note) || '范围已核对，请照清单交接。'); break; }
    try { register(); output('route', 'next'); } catch (e) { if (!e.refused) throw e; collect(`登记没有通过：${e.message}`); }
    break;
  }
  // 按台账决定接下来做什么：依赖发布、当前成员的合并或收尾、下一阶段的验收与签署，或全部完成。
  case 'hook-next': {
    for (;;) {
      if (owed()) { output('route', 'release'); break; }
      const next = current();
      if (!next) { output('route', 'done'); break; }
      if (!next.merge) {
        const route = holds(ledger.approval) ? 'merge' : env.DEVICES === 'true' && !holds(ledger.acceptance) ? 'acceptance' : 'sign';
        outputs({ route, heads: stageMembers().map(({ name, ready }) => `- ${name}：${ready.repo} ${ready.head}（${ready.pr.url}）`).join('\n') });
        break;
      }
      if (foreign(next)) Object.assign(next, { sync: '非环境会话不同步别的项目', status: 'done' });
      const { id, ready, merge, selected, digest } = next, about = { member: id, project: ready.projectId, commit: merge.oid };
      if (!next.sync) { outputs({ route: 'sync', ...about, branch: ready.base, repo: ready.repo }); break; }
      const hook = next.status !== 'done' && selected.find(hook => hook.state === 'pending');
      if (hook) { outputs({ route: 'run', ...about, hook: hook.workflow, only: JSON.stringify([hook.workflow]), expected: digest, inputs: JSON.stringify(hook.inputs) }); break; }
      next.status = 'done';
      save();
    }
    break;
  }
  // 设备验收：预览版由主 Agent 装，结论只认机主本人，绑定本阶段的提交。
  case 'accepted': {
    const preview = json('PREVIEW', {});
    if (preview.choice === 'back') { collect(`设备验收前要先处理：\n${String(preview.note ?? '').trim()}`); break; }
    if (!byOwner(answer)) fail('设备验收只认机主本人的答复');
    if (answer.choice === 'yes') { save({ acceptance: bind() }); output('route', 'sign'); } else collect(`设备验收不通过：\n${attached(answer)}`);
    break;
  }
  // 签署前逐个成员列出合并后流程；都列完去整理批准卡。
  case 'sign-next': {
    for (const m of stageMembers()) if (foreign(m) && !m.offered) Object.assign(m, { offered: [], digest: '' });
    save();
    const next = stageMembers().find(m => !m.offered);
    outputs(next ? { route: 'joiners', member: next.id, project: next.ready.projectId, commit: next.ready.head } : { route: 'card' });
    break;
  }
  case 'sign-record':
    Object.assign(byId(env.MEMBER), { offered: json('LIST', []), digest: env.DIGEST });
    save();
    break;
  // 能按合并策略签署就不出卡；否则出批准卡。合并后流程超过 12 项时先分页勾，最后仍是一张卡批准。
  case 'sign': {
    const members = stageMembers(), options = cardOptions(members), policy = currentPolicy(), blocks = policy?.until ? autoBlocks(members, ticked(options, defaults(options)).missing) : [];
    if (policy?.until && !blocks.length) { output('route', 'auto'); break; }
    // 要重新出卡，之前的签署就不算了：「记下签署」凭它认出是不是重放。
    if (!holds(ledger.sign)) save({ sign: bind({ pages: [] }), approval: null });
    const pages = pagesOf(options), done = ledger.sign.pages.length;
    if (pages.length > 1 && done < pages.length) {
      outputs({ route: 'page', page: done, options: await checked(pages[done]), body: `合并后要跑哪些流程（第 ${done + 1}/${pages.length} 页，共 ${options.length} 项，[编号] 是成员的合并顺序）。都选好后在一张卡上统一批准。${ledger.sign.feedback ? `\n\n**${ledger.sign.feedback}**` : ''}` });
      break;
    }
    outputs({ route: 'card', options: pages.length > 1 ? '[]' : await checked(options), body: [ledger.sign.feedback && `**${ledger.sign.feedback}**`, policy && `合并策略这次没有自动签署：${policy.problem ?? blocks.join('；')}。`,
      cardText(members, pages.length > 1 ? byMember(members, ledger.sign.pages.flat()) : null)].filter(Boolean).join('\n\n') });
    break;
  }
  case 'configured': {
    const page = Number(env.PAGE), { picked, missing } = ticked(pagesOf(cardOptions(stageMembers()))[page], answer);
    if (missing.length) ledger.sign.feedback = `勾上的流程还缺文字：${missingText(missing)}`;
    else { ledger.sign.pages[page] = picked; ledger.sign.feedback = ''; }
    save();
    break;
  }
  // 签署落盘：谁批的、覆盖哪些提交、每个成员合并后跑什么。自动签署在这里再判一次策略。
  case 'approval': {
    const members = stageMembers(), options = cardOptions(members), auto = env.AUTO === 'true', by = auto ? 'merge-policy' : 'user', given = auto ? defaults(options) : answer;
    if (!auto && !byOwner(given)) fail('批准交付只认机主本人的答复');
    // 签署已落盘、出口还没记下就中断后重放：照原出口去合并，不重复记签署。合并前仍会逐项核对。
    if (given.choice !== 'stop' && holds(ledger.approval) && ledger.approval.by === by && members.every(m => m.selected)) { output('route', 'merge'); break; }
    if (given.choice === 'stop') { collect(`用户选了暂不合并。${note ? `\n${note}` : ''}`, { deferred: true }); break; }
    if (auto && !currentPolicy()?.until) { output('route', 'sign'); break; }
    const paged = !auto && pagesOf(options).length > 1;
    // 分页选的不在了或不是这一版的：回去重新选，不能当作什么都没选。
    if (paged && !holds(ledger.sign)) { output('route', 'sign'); break; }
    const pages = paged ? ledger.sign.pages : null, { picked, missing } = paged ? { picked: pages.flat(), missing: [] } : ticked(options, given);
    if (missing.length) { ledger.sign.feedback = `没有批准：勾上的流程还缺文字（${missingText(missing)}）。请补上或取消勾选。`; save(); output('route', 'sign'); break; }
    byMember(members, picked).forEach((hooks, i) => { members[i].selected = hooks.map(hook => ({ ...hook, state: 'pending' })); });
    for (const m of members) m.approvedBy = by;
    save({ approval: bind({ by, ...paged && { pages } }), sign: null });
    output('route', 'merge');
    break;
  }
  // 逐仓合并当前成员：先看 GitHub 上的实际状态，已合并只记账，绝不重发；其余重新核对，再按签署的提交合并。
  case 'merge': {
    const next = current();
    if (!next || next.merge) { output('route', 'hooks'); break; }
    const { ready, name } = next, pr = viewPr(ready.pr.url);
    if (pr.state === 'MERGED' && next.selected) { recordMerged(next, pr); break; }
    if (queued(pr)) { if (next.merging) hold(queuedText(next)); else recheck(next, `${name} 的 PR ${ready.pr.url} 在交付之外开了自动合并或进了合并队列：先在 GitHub 取消。`); break; }
    if (next.queued) { delete next.queued; recheck(next, `${name} 的 PR ${ready.pr.url} 已出合并队列，没有合并（队列检查失败或被移出）。`, pr.state !== 'OPEN'); break; }
    if (!holds(ledger.approval)) { output('route', 'sign'); break; }
    const again = readyOf(self('run', { run: next.id }), { id: next.id, delivery: runId }), taken = followers(ready.projectId, ready.pr.url);
    if (!isDeepStrictEqual(again.ready, ready)) { recheck(next, `${name} 的凭据变了：${again.error ?? `现在交出的是 ${short(again.ready.head)}`}。`); break; }
    if (taken) fail(`PR ${ready.pr.url} 已被进行中的 pull-request 运行接管：${taken}。先处理它，再从这一步恢复。`);
    const drift = [pr.state !== 'OPEN' && `状态 ${pr.state}`, ...prDrift(pr, { url: ready.pr.url, base: ready.base, head: ready.head }), pr.mergeable === 'CONFLICTING' && `与 ${ready.base} 有冲突`].filter(Boolean);
    if (drift.length) { recheck(next, `${name} 的 PR ${ready.pr.url} 与签署的不符：${drift.join('；')}。`, pr.state !== 'OPEN'); break; }
    // 自动签署后可能等了前面的仓很久：合并前再看一次策略与检查，不成立就改由用户批准。
    const lapse = ledger.approval.by === 'merge-policy' && (currentPolicy()?.until ? checksProblem(ready.pr.url) : currentPolicy()?.problem ?? '合并策略已经清掉');
    if (lapse) { save({ approval: null, handed: `合并 ${name} 前再看：${lapse}` }); output('route', 'sign'); break; }
    next.merging = true;
    save();
    const done = spawnSync('gh', ['pr', 'merge', String(ready.pr.number), '--repo', ready.repo, `--${ready.method}`, '--match-head-commit', ready.head], { encoding: 'utf8', env: ownEnv() });
    process.stdout.write(done.stdout ?? ''); process.stderr.write(done.stderr ?? '');
    const after = viewPr(ready.pr.url);
    if (after.state === 'MERGED') { recordMerged(next, after); break; }
    if (queued(after)) { next.queued = true; hold(queuedText(next)); break; }
    recheck(next, `${name} 的 PR ${ready.pr.url} 没有合并：${(done.stderr || done.stdout || after.state).trim().split('\n').at(-1)}`, after.state !== 'OPEN');
    break;
  }
  // 对账卡：再查一次就回去重读；退回登记时先确认 GitHub 不会再合并它。
  case 'reconciled': {
    const next = current(), pr = viewPr(next.ready.pr.url);
    if (answer.choice !== 'collect') output('route', 'merge');
    else if (queued(pr)) hold(`${queuedText(next)}现在退回，GitHub 仍可能合并它：先在 GitHub 移出队列或关掉自动合并。`);
    else if (pr.state === 'MERGED' && !mergedDrift(pr, { url: next.ready.pr.url, base: next.ready.base, head: next.ready.head }).length) output('route', 'merge');
    else { delete next.queued; recheck(next, `${next.name} 的 PR ${next.ready.pr.url} 在对账卡上退回了登记。`, pr.state !== 'OPEN'); }
    break;
  }
  // 本机托管克隆的同步与合并后流程，都只记账，不推翻已完成的合并。
  case 'synced':
    byId(env.MEMBER).sync = env.RESULT ? `${env.RESULT}${env.REASON ? `（${env.REASON}）` : ''}` : `没有同步：${lastFailure('sync-local').error || '这一步出错'}`;
    save();
    break;
  case 'hook-done':
    Object.assign(byId(env.MEMBER).selected.find(hook => hook.workflow === env.HOOK), { state: 'succeeded' });
    save();
    break;
  // 失败的那一项：没起子运行、且宿主说加入者变了，就去重列候选；其余交主 Agent。
  case 'hook-error': {
    const next = byId(env.MEMBER), hook = next.selected.find(hook => hook.workflow === env.HOOK), { error, called } = lastFailure('run-hook');
    Object.assign(hook, { state: 'failed', conflict: !called.length && (hook.conflict || /binding_conflict|的加入者已经变了/.test(error)) });
    save();
    outputs({ route: hook.conflict ? 'relist' : 'stuck', body: `**${next.name}** 已合并为 ${next.merge.oid}，合并后流程「${hookNames(next, [hook])}」失败：${error || '读不到原因'}${called[0]?.run ? `\n子运行：coda://workflow-runs/${called[0].run}` : ''}\n不会重新合并。${hook.conflict ? '候选已经变了，只有用户本人能决定跳过。' : ''}` });
    break;
  }
  // 候选真的变了才请用户确认：只能照现有候选继续跑他批准过的，或都不跑。新出现的不会自动加进来。
  case 'relisted': {
    const next = byId(env.MEMBER), list = json('LIST', []);
    if (env.DIGEST === next.digest) { output('route', 'stuck'); break; }
    const left = next.selected.filter(hook => hook.state !== 'succeeded' && hook.state !== 'skipped');
    const keep = left.filter(hook => { const found = list.find(o => o.id === hook.workflow); return found && (found.inputs ?? []).every(input => hook.inputs[input.id]); });
    next.relist = { digest: env.DIGEST, offered: list, keep: keep.map(hook => hook.workflow) };
    save();
    outputs({ route: 'confirm', body: `**${next.name}** 已合并为 ${next.merge.oid}。合并后流程的候选和你批准时不一样了，剩下的还没跑。\n\n- 还能跑的：${hookNames(next, keep) || '没有'}\n- 已经没有、或要的文字变了：${hookNames(next, left.filter(hook => !keep.includes(hook))) || '没有'}` });
    break;
  }
  case 'reconfirmed': {
    const next = byId(env.MEMBER), { relist } = next;
    if (!byOwner(answer)) fail('合并后流程的重新确认只认机主本人的答复');
    for (const hook of relist ? next.selected.filter(hook => !['succeeded', 'skipped'].includes(hook.state)) : []) {
      const run = answer.choice === 'continue' && relist.keep.includes(hook.workflow);
      Object.assign(hook, run ? { state: 'pending', conflict: false } : { state: 'skipped', reason: '候选变了，重新确认时没有继续' });
    }
    if (relist) Object.assign(next, { digest: relist.digest, offered: [...relist.offered, ...next.offered.filter(o => !relist.offered.some(n => n.id === o.id))] });
    delete next.relist;
    save();
    break;
  }
  case 'hook-stuck': {
    const hook = byId(env.MEMBER).selected.find(hook => hook.state === 'failed'), skip = answer.choice === 'skip';
    const why = skip && (hook?.conflict && !byOwner(answer) ? '候选已经变了，只有用户本人能跳过：修好环境后重跑，或请用户答这张卡。' : !note && '跳过要在备注写原因。');
    if (why) { outputs({ route: 'stuck', feedback: why }); break; }
    if (hook) Object.assign(hook, skip ? { state: 'skipped', reason: note } : { state: 'pending' });
    save();
    outputs({ route: 'next', feedback: '' });
    break;
  }
  // 要主 Agent 交哪些回执。自动核验落盘后才出错的，到这里已经不欠了，直接走它本来的出口。
  case 'release-ask': {
    const stage = owed();
    if (!stage) { outputs({ route: afterRelease(), stage: '', text: '' }); break; }
    outputs({ route: 'ask', stage: stage.id, text: stage.after.map(a => `- ${a.package}@${a.version}，由 ${byId(a.member).name}（运行 ${a.member}）的合并提交 ${byId(a.member).merge.oid} 发布`).join('\n') });
    break;
  }
  // 自动核验欠着的发布：查合并提交上的发布运行（GitHub Actions 与本机 Coda）与 npm，都核实了就落盘；发布失败立刻、等到上限仍没好，就交「等依赖发布」。
  case 'release-auto': {
    const stage = owed(), every = Number(env.RELEASE_POLL_MS) || 10_000, limit = Number(env.RELEASE_TIMEOUT_MS) || 480_000, until = Date.now() + limit, receipts = new Map();
    // 没有欠着的：上一次已经落盘、出口还没记下就中断了，照原出口走。
    while (stage) {
      const waiting = [];
      let fatal;
      for (const after of stage.after.filter(a => !receipts.has(a))) {
        const found = probe(after);
        if (found.receipt) receipts.set(after, found.receipt); else if (found.fatal) { ({ fatal } = found); break; } else waiting.push(found.why);
      }
      if (!fatal && !waiting.length) { settle(stage, stage.after.map(a => receipts.get(a))); break; }
      if (fatal || Date.now() + every > until) { outputs({ route: 'ask', feedback: fatal ?? `等了 ${Math.round(limit / 60_000)} 分钟仍没核实：${waiting.join('；')}` }); process.exit(0); }
      console.log(waiting.join('\n'));
      await delay(every);
    }
    released();
    break;
  }
  // 手动给的回执：逐项核实后与自动的一样落盘。
  case 'release': {
    const stage = stageOf(env.STAGE), again = feedback => { outputs({ route: 'release', feedback }); process.exit(0); };
    if (!receiptsDone(stage)) {
      let given;
      try { given = note.split(/\r?\n/).filter(row => row.trim()).map(row => JSON.parse(row)); } catch { again('每行写一个 JSON 回执：{"member","package","version","integrity","sourceRun"}。'); }
      settle(stage, stage.after.map(a => {
        const own = given.filter(r => sameReceipt(a, r)), [receipt] = own, spec = `${a.package}@${a.version}`;
        if (own.length !== 1 || !['integrity', 'sourceRun'].every(key => typeof receipt[key] === 'string' && receipt[key])) again(`${spec} 须恰有一份回执，写全 integrity 与 sourceRun，member 是发布它的成员。`);
        const problem = receiptProblem(a, receipt);
        if (problem) again(`${spec} 的回执核实不了：${problem}。`);
        return { member: a.member, package: a.package, version: a.version, integrity: receipt.integrity, sourceRun: receipt.sourceRun, at: now() };
      }));
    }
    released();
    break;
  }
  case 'summary': {
    const STATE = { succeeded: '已运行', skipped: '跳过', failed: '失败', pending: '没运行' };
    output('text', merged().map(({ id, name, ready, merge, sync, selected, approvedBy }) => [`- **${name}** ${ready.pr.url} → ${merge.oid}（${approvedBy === 'merge-policy' ? '按合并策略自动签署' : '你批准'}）`,
      `  - 本机托管克隆：${sync}`, ...(selected ?? []).map(hook => `  - ${hook.workflow}：${STATE[hook.state]}${hook.reason ? `（${hook.reason}）` : ''}`), `  - 成员运行：coda://workflow-runs/${id}`].join('\n')).join('\n'));
    break;
  }
  case 'live':
    recordLive(answer);
    break;
  default: fail(`未知的交付步骤：${action}`);
}
