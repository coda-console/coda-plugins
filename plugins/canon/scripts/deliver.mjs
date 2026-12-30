// 环境交付（deliver.bpmn）的各步：读会话工作区各仓的改动、登记成员（过了门禁、成功结束的 canon/develop）、签署、逐仓合并、合并后流程与结果。只合一批，不等发包。
// 意图（intent.mjs）在「准备交付」定下来，记在台账里；每次改动都由做改动的那一步写进输出 intent，各仓的 develop 经 owner-context 读它。
// 台账是产物 deliver.json，每次整份原子写。接下来做什么都从台账推出来（hook-next），中断后重跑任何一步都从真实状态接着走。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { autoScope, byMember, cardOptions, inScope, needsOf, parseRegistration, readyOf, selectScope } from './deliver-lib.mjs';
import { baselineLines, deliveryMembers, located, memberOf, mountNames, movedWorkspace, quotedPath, readSnapshot, reasonsText, restoredProblem, scanBaseline, shortMount, withoutWorkspace, workspaceRoot } from './delivery-baseline.mjs';
import { closeFences } from './details.mjs';
import { checksProblem } from './github-checks.mjs';
import { defaults, missingText, pagesOf, ticked } from './hooks.mjs';
import { adoptChanges, changesText, checklistText, combine, groupedText, intentText, isFine, readChanges, readItems, reword } from './intent.mjs';
import { currentPolicy, decisionBlocks, decisionsText } from './policy.mjs';
import { byOwner, fail, followers, json, lastFailure, mergedDrift, now, output, outputs, ownEnv, ownerContext, prDrift, queued, saveAtomic, self, short, viewPr } from './shared.mjs';
import { counterexamplesText } from './verify-lib.mjs';

const env = process.env, action = process.argv[2], runId = env.GITHUB_RUN_ID, answer = json('RESPONSE', {}), note = String(answer.note ?? '').trim();
const path = join(env.CODA_ARTIFACTS, 'deliver.json');
const ledger = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { v: 3, mode: 'failed', error: '还没有读取环境', plan: { expected: [], scope: [], manual: false }, revision: 0, members: [], feedback: '' };
// 每个步骤都是新进程，协议的校验器加载慢：只在校验勾选项时加载。
const validators = () => import('@coda-console/protocol/workflow');
const save = (changes = {}) => saveAtomic(path, Object.assign(ledger, changes));
// 台账里的清单也照 v2 核对一遍：坏了或是旧版时写明原因，盘面当作还没读到，只能重新扫描或放弃。已登记、已合并的成员不靠它，照常往下走。
const restored = ledger.snapshot || ledger.mode === 'environment' ? await restoredProblem(ledger.snapshot) : '';

// —— 台账里推出来的 ——
const merged = () => ledger.members.filter(member => member.merge);
const current = () => ledger.members.find(member => member.status !== 'done');
// 还没合并的成员：一起签署，按登记的顺序逐仓合并。
const pending = () => ledger.members.filter(member => !member.merge);
const byId = id => ledger.members.find(member => member.id === id);
const headsOf = members => Object.fromEntries(members.map(({ id, ready }) => [id, ready.head]));
// 签署绑定这次登记与每个成员的提交，换了任何一个就不算。
const holds = signed => Boolean(signed) && signed.revision === ledger.revision && pending().every(({ id, ready }) => signed.heads[id] === ready.head);
const bind = more => ({ revision: ledger.revision, heads: headsOf(pending()), at: now(), ...more });
// 工作区的盘面，已按本交付合并过的换算（delivery-baseline.mjs）；非环境会话是空的。
const board = () => ledger.snapshot && !restored ? deliveryMembers(ledger.plan, ledger.snapshot.members, merged()) : [];
// 同一个仓：工作区里的按仓实例认，没有工作区的按项目认。
const sameRepository = (a, b) => a.instanceId && b.instanceId ? a.instanceId === b.instanceId : a.ready.projectId === b.ready.projectId;
// 有改动、这一批却收不了的目录：一次交付里一个项目只合一个 PR（同一项目的成员都推到 canon/<交付>），这个项目已经合过了。
// 逐个仓实例说清是哪一种：它自己合并之后又有了新改动，或它是同项目的另一份、从没合并过（twin 是合并过的那一份）。绝不当作已经覆盖。
const leftovers = () => board().filter(m => m.delivery.state === 'ready').flatMap(m => {
  const again = merged().some(({ instanceId }) => instanceId === m.instanceId), twin = !again && merged().find(({ ready }) => ready.projectId === m.projectId);
  return again || twin ? [{ instanceId: m.instanceId, mount: m.mount, projectId: m.projectId, head: m.head, reason: again ? 'changed-after-merge' : 'same-project-merged', ...twin && { twin: twin.mount } }] : [];
});
const leftText = ({ mount, head, twin }) => `- ${mount} ${head}：${twin ? `与已合并的 ${twin} 是同一个项目的两份，这一份的改动没有合并` : '合并之后又有了新改动'}`;
const leftSection = left => left.length ? ['### 没有纳入本批', '一次交付里一个项目只合一个 PR。这些目录的改动没有合并，留在原工作树里，要在这次之后另外发起一次交付。', ...left.map(leftText)] : [];
// 非环境会话里宿主只许发起项目的跨项目挂点与本机同步：别的项目只合并。
const foreign = ({ ready }) => ledger.mode === 'plain' && ready.projectId !== ledger.ownProjectId;
// 交给宿主动作的仓：工作区里的按仓实例认，没有工作区的按项目认。两个参数互斥，流程按 instance 空不空走不同的节点。
const repositoryOf = ({ instanceId, ready }) => ({ instance: instanceId ?? '', project: instanceId ? '' : ready.projectId });

// 一张清单：每一条在各成员那里的结论合成一个。
const checklist = () => combine(ledger.intent, ledger.members.map(({ name, ready }) => ({ name, results: ready.results })), ledger.intent.shared);
const publish = () => output('intent', JSON.stringify(ledger.intent));

// 交回「登记成员」：原因写在卡上，签署作废。
const back = (text, changes = {}) => save({ feedback: text, approval: null, sign: null, ...changes });
const collect = (text, changes) => { back(text, changes); output('route', 'collect'); };
// 这个成员的凭据作废：须由同一个项目新的一条 develop 换掉。已合并的保留，别的成员不受影响。gone 是它的 PR 已经不开着，提交不变、另开 PR 也行。
const stale = (member, reason, gone = false) => { Object.assign(member, { stale: { reason, gone } }); delete member.mergingHead; };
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
  Object.assign(member, { merge: { oid: pr.mergeCommit.oid, at: now(), worktreeHead: ledger.snapshot?.members.find(m => m.instanceId === member.instanceId)?.head }, status: 'merged' });
  save();
  output('route', 'hooks');
}

// 自动签署只认对着目标分支此刻的提交跑过的保护检查；机主本人批准的，目标分支无冲突地前进照常合并。
const baseMoved = ({ base, checkedBase }, pr) => pr.baseTip === checkedBase ? '' : `目标分支 ${base} 在保护检查之后又前进了`;
// 不能按合并策略自动签署的原因：设了策略却不能时写在批准卡最上面。
function autoBlocks(members, missing) {
  const { deferred, handed, intent } = ledger, rest = checklist().filter(row => !isFine(row));
  const blocks = [deferred && '你选过「暂不合并」，之后都由你批准', handed, !intent.confirmed && '意图还没经你确认', rest.length && groupedText(rest),
    ...members.flatMap(({ name, ready }) => [ready.openCounterexamples.length && '核验后还有没解的反例', ...decisionBlocks(needsOf(ready))].filter(Boolean).map(why => `${name} ${why}`)),
    missing.length && `默认勾选的合并后流程要你填字（${missingText(missing)}）`].filter(Boolean);
  // 都满足才逐个读此刻的 GitHub 检查与目标分支，有一个不过就不再读。
  for (const { name, ready } of blocks.length ? [] : members) {
    const problem = checksProblem(ready.pr.url);
    if (problem) return [`${name} 的 ${problem}`];
    const moved = baseMoved(ready, viewPr(ready.pr.url));
    if (moved) return [`${name} 的${moved}`];
  }
  return blocks;
}

// —— 写给人看的 ——
const scopeText = () => `开工预计：${ledger.plan.expected.join('、') || '没有指定'}。`;
function contextText() {
  const { mode, plan, snapshot, intent } = ledger, members = board();
  const lines = [intent.confirmed ? '### 意图' : '### 意图（Agent 写的，机主还没确认过）', intentText(intent), ''];
  if (mode === 'environment' && !restored) {
    lines.push(`${scopeText()}工作区 ${snapshot.workspaceId}，环境 ${snapshot.environmentId}。目录名都是相对工作区根的路径，仓之间没有主次。`);
    const blocked = members.filter(m => m.delivery.state === 'blocked'), left = leftovers(), ready = members.filter(m => m.delivery.state === 'ready' && !left.some(({ instanceId }) => instanceId === m.instanceId)), done = members.filter(m => m.delivery.state === 'already-merged');
    if (blocked.length) lines.push('', '### 阻塞', '不处理不能登记。流程不会替你提交、切分支、注册项目，也不会建远端仓库。处理后选「重新扫描」。', ...blocked.map(m =>
      `- ${m.mount}（${m.repo ?? '没有远端仓库'}）：${reasonsText(m.delivery.reasons)}`));
    if (done.length) lines.push('', `已合入、不用再登记：${done.map(m => m.mount).join('、')}。不要回退它们的工作树。`);
    if (left.length) lines.push('', ...leftSection(left));
    lines.push(...baselineLines(plan));
    const unscoped = ready.filter(m => !inScope(plan, m)), handoff = ready.filter(m => inScope(plan, m));
    if (unscoped.length) lines.push('', '### 先核对范围', '这些目录有改动，但不在开工预计里，或核对过后提交又变了。确认是本需求的就选「核对本次范围」，备注写全部目录名；归属不明先问用户，不要擅自提交或清理。',
      ...unscoped.map(m => `- ${m.mount}（${m.repo}）${m.head}`));
    if (handoff.length) {
      lines.push('', '### 交接', '每个目录照做一次，不再 confirm。还在进行中的成员继续用原来那条运行，不要重复发起；已经结束、又有新提交的才照新的命令再发起一次，它用自己的本地分支，推到同一条远端分支、沿用同一个 PR。',
        '发起前把 `report` 换成你写的三节汇报（`### 做了什么`、`### 需要你知道`、`### 自报未做与未验`），就不用再答「交上改动」。');
      const { root, problem } = workspaceRoot(snapshot);
      if (problem && problem !== plan.baselineProblem) lines.push(`没能在本机证实工作区在哪，下面的目录都写成相对工作区根的路径：${problem}。`);
      for (const m of handoff) {
        const at = located(root, m), ref = `refs/heads/delivery/${runId}/${m.head}`;
        const inputs = { ...env.TITLE && { title: env.TITLE }, delivery: runId, handoffRef: ref, handoffHead: m.head, base: m.baseRef || '', report: '<三节汇报>', ...plan.reviewer && { reviewer: plan.reviewer } };
        lines.push(`- **${m.mount}**（${m.repo}）${m.head}`, `  1. 推送${at ? '' : '（目录相对工作区根）'}：\`git -C ${quotedPath(at ?? m.mount)} push --force-with-lease=${ref}: origin ${m.head}:${ref}\`（引用已指向这个提交也算成功，指向别的就停下交用户）`,
          `  2. 发起：workflow_run(project=${JSON.stringify(m.projectId)}, workflow="develop", message="<本仓分工：这个仓要做哪些、哪些归别的仓>", inputs=${JSON.stringify(inputs)})`);
      }
      lines.push('', '成员在自己的分支上返工出了新提交时：核实原工作树没有额外改动，再把它快进到成员交出的提交，然后「重新扫描」。登记只认与盘面一致的提交，不要强制重置。');
    }
    if (!blocked.length && !left.length && !ready.length) lines.push('', '工作区里没有待交付的改动。');
  } else if (mode === 'plain') lines.push('这不是多仓环境的会话：请在各项目分别发起 canon 的 develop，inputs 带 '
    + `delivery="${runId}" 与 title，message 写本仓分工，等它们过了门禁成功结束再登记；要交新版本就照样再发起一次，它从远端 canon/${runId} 的上一版开自己的分支，沿用同一个 PR。别的项目的成员只合并，不跑合并后流程；要跑请从多仓环境的会话发起交付。`);
  else lines.push(`读取环境改动失败，不能登记，也不能按没有改动结束：${restored && mode === 'environment' ? restored : ledger.error}\n排查后选「重新扫描」。`);
  if (ledger.members.length) lines.push('', '### 已登记', ...ledger.members.map(({ id, name, mount, ready, merge, stale: old }) =>
    `- ${name}${mount && mount !== name ? `（${mount}）` : ''} ${ready.pr.url}（运行 ${id}，${short(ready.head)}）${merge ? `已合并 ${merge.oid}` : old ? `须交出新版本：${old.reason}` : ''}`));
  if (ledger.feedback) lines.push('', '### 待处理', ledger.feedback);
  return lines.join('\n');
}
const hookNames = (member, hooks) => hooks.map(({ workflow }) => member.offered.find(o => o.id === workflow)?.name ?? workflow).join('、');
// 批准卡：最上面是意图的清单，然后是没解的反例、须他批准的改动，最后逐仓的 PR 与提交，都在一张卡上。why 是合并策略没有自动签署的原因。
function cardText(members, picked, why) {
  const open = members.filter(({ ready }) => ready.openCounterexamples.length), decided = members.map(member => [member, decisionsText(needsOf(member.ready))]).filter(([, text]) => text);
  return [
    checklistText(ledger.intent, checklist()), why,
    ...open.map(({ name, ready }) => `### ⚠ ${name}：核验后仍没解的反例\n${counterexamplesText(ready.openCounterexamples)}${ready.declinedReason ? `\n\n**主 Agent 不改的理由**\n${closeFences(ready.declinedReason)}` : ''}`),
    ...decided.map(([{ name }, text]) => text.replace('### ', `### ${name}：`)),
    `### 按顺序合并\n${members.map((member, i) => { const { name, ready } = member; return [`${i + 1}. **${name}** ${ready.pr.url}`,
      `   - ${member.mount ? `目录 ${member.mount}，` : ''}合进 ${ready.base}，提交 ${short(ready.head)}，方式 ${ready.method}`,
      foreign(member) && '   - 只合并，不跑合并后流程（非环境会话）', picked && `   - 合并后运行：${hookNames(member, picked[i]) || '不运行'}`].filter(Boolean).join('\n'); }).join('\n')}`,
    leftSection(leftovers()).join('\n'),
    scopeText(),
  ].filter(Boolean).join('\n\n');
}
const checked = async options => { const problem = (await validators()).optionsProblem(options); if (problem) fail(`批准卡勾选项不合规范：${problem}`); return JSON.stringify(options); };

// 结束输出 result 里的成员：外部流程按这几项接着做，不用再读内部步骤。
const STATE = { succeeded: '已运行', skipped: '跳过', failed: '失败', pending: '没运行' };
const resultOf = ({ id, instanceId, mount, ready, merge, sync, selected }) => ({ projectId: ready.projectId, instanceId: instanceId ?? '', mount: mount ?? '', repo: ready.repo, pr: ready.pr, base: ready.base, head: ready.head, commit: merge?.oid ?? '', runId: id, localSync: sync ?? '',
  afterMerge: !merge ? '' : (selected ?? []).map(hook => `${hook.workflow}：${STATE[hook.state]}${hook.reason ? `（${hook.reason}）` : ''}`).join('、') || '没有合并后的流程要跑' });
// 没有纳入本批的目录，有才写。
const leftOf = () => { const left = leftovers().map(({ twin, ...rest }) => rest); return left.length ? { notIncluded: left } : {}; };
// 放弃时各成员停在哪一步。
const stateOf = member => member.merge ? 'merged' : member.stale ? 'stale' : 'registered';

const TWICE = '同一个项目登记了两个 PR：一次交付里一个项目只合一个，另一个留到下一次交付';
// 登记：全部核对过才改台账。不通过抛出原因。
function register() {
  const no = text => { throw Object.assign(new Error(text), { refused: true }); };
  const { members: listed, error } = parseRegistration(note);
  if (error) no(error);
  const members = board(), left = leftovers(), open = ledger.members.filter(m => !m.merge), renamed = new Map();
  const blocked = members.filter(m => m.delivery.state === 'blocked');
  if (blocked.length) no(`环境里还有被阻塞的目录：${blocked.map(m => `${m.mount}（${reasonsText(m.delivery.reasons)}）`).join('、')}`);
  const allowed = ledger.mode === 'environment' ? members.map(m => m.projectId).filter(Boolean) : null;
  const fresh = new Map(listed.map(id => {
    if (byId(id)?.merge) no(`${id} 已合并，不用再登记`);
    const record = self('run', { run: id }), { ready, error: bad } = readyOf(record, { id, delivery: runId, allowed });
    if (bad) no(bad);
    const { member: m, error: unclear } = memberOf(members, ready, record.spec.inputs);
    // 它换掉台账里哪个还没合并的成员：同一条运行、同一个 PR，或同一个仓。换新运行随时可以；作废过的必须换，提交也要变（PR 已经关了的除外）。
    const spare = open.filter(m => !listed.includes(m.id) && !renamed.has(m.id)), url = ready.pr.url.toLowerCase();
    const old = open.find(m => m.id === id) ?? spare.find(m => m.ready.pr.url.toLowerCase() === url) ?? spare.find(o => sameRepository(o, { instanceId: m?.instanceId, ready }));
    if (old?.stale && old.id === id) no(`${id} 是作废的旧运行，要重新发起 develop：${old.stale.reason}`);
    if (old?.stale && !old.stale.gone && ready.head === old.ready.head) no(`${id} 仍是作废的旧提交 ${short(ready.head)}：${old.stale.reason}`);
    if (old) renamed.set(old.id, id);
    const taken = followers(ready.projectId, ready.pr.url);
    if (taken) no(`${ready.pr.url} 已被进行中的 pull-request 运行接管：${taken}（流程不会取消它）`);
    const pr = viewPr(ready.pr.url), drift = [pr.state !== 'OPEN' && `状态 ${pr.state}`, ...prDrift(pr, { url: ready.pr.url, base: ready.base, head: ready.head })].filter(Boolean);
    if (drift.length) no(`${id} 的 PR ${ready.pr.url} 与它交出的不符：${drift.join('；')}`);
    if (queued(pr)) no(`${ready.pr.url} 已在合并队列里或开了自动合并：先在 GitHub 取消`);
    const late = left.find(({ instanceId }) => instanceId === m?.instanceId);
    if (late) no(`${TWICE}。${late.twin ? `${m.mount} 与已合并的 ${late.twin} 是同一个项目的两份` : `${m.mount} 已经合并过一个`}`);
    // 盘面：有改动的目录，交出的必须就是核对过的那个提交。没改动的目录可以由成员在自己的工作树里做。
    if (unclear) no(`${id}：${unclear}`);
    if (m?.delivery.state === 'ready' && ready.head !== m.head) no(`${m.mount} 的盘面是 ${m.head}，${id} 交出的是 ${ready.head}：确认没有遗漏的改动，把工作树快进到交出的提交后「重新扫描」`);
    if (m?.delivery.state === 'ready' && !inScope(ledger.plan, m)) no(`${m.mount} 的提交还没核对过：先选「核对本次范围」`);
    if (m?.baseRef && ready.base !== m.baseRef) no(`${m.mount} 的目标分支应为 ${m.baseRef}，${id} 是 ${ready.base}`);
    return [id, { id, instanceId: m?.instanceId ?? null, mount: m?.mount ?? null, name: m ? shortMount(members, m) : ready.repo.split('/').at(-1), ready, status: 'registered', offered: null, digest: '', selected: null, merge: null }];
  }));
  const dropped = open.filter(m => m.stale && !m.stale.gone && !renamed.has(m.id));
  if (dropped.length) no(`须重新登记剩余的成员，缺 ${dropped.map(m => `${m.name} 的新运行（原来是 ${m.id}）`).join('、')}`);
  // 覆盖按仓实例逐个核对。这个项目已经合过一个 PR 的（leftovers）收不了，不拦其余成员，写在批准卡与结果里。
  const missing = members.filter(m => m.delivery.state === 'ready' && ![...fresh.values(), ...left].some(({ instanceId }) => instanceId === m.instanceId));
  const beside = missing.filter(m => [...fresh.values()].some(({ ready }) => ready.projectId === m.projectId));
  if (missing.length) no(`有改动的目录没有登记：${missing.map(m => m.mount).join('、')}${beside.length ? `。${beside.map(m => m.mount).join('、')} 与登记的成员是同一个项目，一次交付里一个项目只合一个 PR：先把改动并到一份工作树里` : ''}`);

  // 合并过的排在前面，其余照登记的顺序。一次交付里一个项目只合一个 PR，合并过的也算。
  const placed = [...merged(), ...fresh.values()], urls = placed.map(m => m.ready.pr.url.toLowerCase()), twice = urls.find((url, i) => urls.indexOf(url) !== i);
  if (twice) no(`同一个 PR 登记了两次：${twice}`);
  const projects = placed.map(m => m.ready.projectId);
  if (new Set(projects).size !== projects.length) no(TWICE);
  // 成员里机主同意改过的条目带进交付；说法对不上的不登记。
  const { items, problem } = adoptChanges(ledger.intent.items, [...fresh.values()].map(({ name, ready }) => ({ name, reworded: ready.reworded })));
  if (problem) no(problem);
  save({ intent: { ...ledger.intent, items }, revision: ledger.revision + 1, members: placed, feedback: '', handed: '', approval: null, sign: null });
}

// 「登记成员」的答复去哪里。
function answered() {
  const { choice } = answer;
  if (choice === 'stop') { outputs({ route: 'stop', result: JSON.stringify({ v: 3, title: env.TITLE ?? '', members: ledger.members.map(member => ({ ...resultOf(member), state: stateOf(member) })), ...leftOf() }) }); return; }
  if (choice === 'rescan') { save({ feedback: '' }); output('route', 'discover'); return; }
  if (choice === 'reword') {
    const { problem, ...proposal } = readChanges(note, ledger.intent.items);
    if (problem) { collect(`请机主改意图的备注没有读通：${problem}。`); return; }
    save({ proposal });
    outputs({ route: 'reword', proposal: changesText(proposal, ledger.intent) });
    return;
  }
  if (ledger.mode === 'failed' || restored) { collect(`环境改动还没读到，不能登记，也不能结束。请排查后选「重新扫描」。${restored && `\n${restored}`}`); return; }
  if (choice === 'none') {
    const left = board().filter(m => ['ready', 'blocked'].includes(m.delivery.state));
    if (ledger.members.length || left.length) collect(`还有${left.length ? `没交付的改动（${left.map(m => m.mount).join('、')}）` : '已登记还没合并的成员'}，不能按没有成员结束。`);
    else output('route', 'none');
    return;
  }
  if (choice === 'scope') { collect(ledger.mode !== 'environment' ? '这不是多仓环境，没有目录要核对，直接登记成员。' : selectScope(ledger.plan, board(), note) || '范围已核对，请照清单交接。'); return; }
  try { register(); output('route', 'next'); } catch (e) { if (!e.refused) throw e; collect(`登记没有通过：${e.message}`); }
}

switch (action) {
  // 发起时没同时给需求名与意图，由主 Agent 写：第一行需求名，其后是意图；发起时已经带了意图的只补需求名，机主确认过的文字不重写。
  case 'brief': {
    const [title, ...rest] = note.split(/\r?\n/), goal = rest.join('\n').trim(), whole = Boolean(title.trim() && (goal || env.MESSAGE));
    outputs({ route: whole ? 'init' : 'brief', title: title.trim(), goal, feedback: whole ? '' : env.MESSAGE ? '备注第一行写需求名。' : '备注第一行写需求名，空一行后写意图，两样都要有。' });
    break;
  }
  // 定下意图：带了多棒意图的用那次确认的，不能用就不开工；其余用发起这次交付的文字，没有才用「写需求」卡上写的，那时机主还没确认过。
  case 'init': {
    const { intent: { text, confirmed, shared } } = ownerContext({ intent: env.INTENT }), given = text || env.GOAL;
    save({ intent: { text: given, confirmed: Boolean(text) && confirmed, shared, items: readItems(given, env.TITLE) }, plan: { ...ledger.plan, expected: mountNames(env.EXPECTED), reviewer: json('REVIEWER') } });
    outputs({ title: env.TITLE, v: '3' });
    publish();
    break;
  }
  // 工作区的改动清单：只收 v2，不合规范直接失败，不当作没有改动。
  case 'environment': {
    const { snapshot, error } = await readSnapshot(env.SNAPSHOT);
    if (error) fail(error);
    // 旧冻结环境的台账按项目认成员，没有仓实例，接不上工作区的清单。
    if (ledger.snapshot?.checkoutId) fail(`台账来自旧冻结环境 ${ledger.snapshot.checkoutId}，不能接着用工作区 ${snapshot.workspaceId} 的清单：请重新发起交付`);
    // 台账里的清单坏到认不出工作区时，登记过的仓实例都还在才接着用。
    const was = ledger.snapshot, known = !restored || [was?.workspaceId, was?.environmentId].every(id => typeof id === 'string' && id);
    const strange = restored && ledger.members.some(({ instanceId }) => !snapshot.members.some(m => m.instanceId === instanceId));
    const moved = was && known ? movedWorkspace(was, snapshot) : strange && `台账里的清单坏了，登记过的成员也不都在工作区 ${snapshot.workspaceId} 里，证明不了是同一个工作区：请重新发起交付`;
    if (moved) fail(moved);
    scanBaseline(ledger.plan, snapshot, merged());
    Object.assign(ledger, { mode: 'environment', error: '', snapshot });
    autoScope(ledger.plan, board());
    save();
    break;
  }
  // 读环境失败：宿主明说会话没有工作区、本交付也从没读到过，才按非环境会话手动收集；别的原因都不能当作没有环境。
  case 'plain': {
    const { error } = lastFailure('discover');
    if (!ledger.snapshot && withoutWorkspace(error)) save({ mode: 'plain', error: '', ownProjectId: self('run', { run: runId }).project });
    else save({ mode: 'failed', error: error || '读不到失败的原因' });
    break;
  }
  case 'context':
    // 「核对登记」重跑时它以前的输出就没了，所以每次回到登记卡都再写一份意图。
    outputs({ text: contextText(), hasEnvironment: ledger.mode === 'environment' && !restored });
    publish();
    break;
  case 'register':
    answered();
    publish();
    break;
  // 机主本人决定改不改意图。同意就换成新说法，核验过旧说法的成员要重新核验那一条；都回登记卡。
  case 'reworded': {
    const said = note ? `：${note}` : '。';
    if (!byOwner(answer)) fail('改意图只认机主本人的答复');
    if (answer.choice === 'agree') back(`机主同意改意图${said}\n改过的条目以上面写的为准。已经核验过旧说法的成员要重新发起 develop；进行中的下一次核验会用新说法。${ledger.intent.shared ? '后面几棒要跟着改的，重新发起 intent。' : ''}`, { intent: { ...ledger.intent, items: reword(ledger.intent.items, ledger.proposal.changes) } });
    else back(`机主没有同意改意图，按原来的做${said}`);
    publish();
    break;
  }
  // 按台账决定接下来做什么：签署、当前成员的合并或收尾，或全部完成。
  case 'hook-next': {
    for (;;) {
      const next = current();
      if (!next) { output('route', 'done'); break; }
      if (!next.merge) { output('route', holds(ledger.approval) ? 'merge' : 'sign'); break; }
      if (foreign(next)) Object.assign(next, { sync: '非环境会话不同步别的项目', status: 'done' });
      const { id, ready, merge, selected, digest } = next, about = { member: id, ...repositoryOf(next), commit: merge.oid };
      if (!next.sync) { outputs({ route: 'sync', ...about, branch: ready.base, repo: ready.repo }); break; }
      const hook = next.status !== 'done' && selected.find(hook => hook.state === 'pending');
      if (hook) { outputs({ route: 'run', ...about, hook: hook.workflow, only: JSON.stringify([hook.workflow]), expected: digest, inputs: JSON.stringify(hook.inputs) }); break; }
      next.status = 'done';
      save();
    }
    break;
  }
  // 签署前逐个成员列出合并后流程；都列完去整理批准卡。
  case 'sign-next': {
    for (const m of pending()) if (foreign(m) && !m.offered) Object.assign(m, { offered: [], digest: '' });
    save();
    const next = pending().find(m => !m.offered);
    outputs(next ? { route: 'joiners', member: next.id, ...repositoryOf(next), commit: next.ready.head } : { route: 'card' });
    break;
  }
  case 'sign-record':
    Object.assign(byId(env.MEMBER), { offered: json('LIST', []), digest: env.DIGEST });
    save();
    break;
  // 能按合并策略签署就不出卡；否则出批准卡。合并后流程超过 12 项时先分页勾，最后仍是一张卡批准。
  case 'sign': {
    const members = pending(), options = cardOptions(members), policy = currentPolicy(), blocks = policy?.until ? autoBlocks(members, ticked(options, defaults(options)).missing) : [];
    if (policy?.until && !blocks.length) { output('route', 'auto'); break; }
    // 要重新出卡，之前的签署就不算了：「记下签署」凭它认出是不是重放。
    if (!holds(ledger.sign)) save({ sign: bind({ pages: [] }), approval: null });
    const pages = pagesOf(options), done = ledger.sign.pages.length;
    if (pages.length > 1 && done < pages.length) {
      outputs({ route: 'page', page: done, options: await checked(pages[done]), body: `合并后要跑哪些流程（第 ${done + 1}/${pages.length} 页，共 ${options.length} 项，[编号] 是成员的合并顺序）。都选好后在一张卡上统一批准。${ledger.sign.feedback ? `\n\n**${ledger.sign.feedback}**` : ''}` });
      break;
    }
    outputs({ route: 'card', options: pages.length > 1 ? '[]' : await checked(options), body: [ledger.sign.feedback && `**${ledger.sign.feedback}**`,
      cardText(members, pages.length > 1 ? byMember(members, ledger.sign.pages.flat()) : null, policy && `合并策略这次没有自动签署：${policy.problem ?? blocks.join('；')}。`)].filter(Boolean).join('\n\n') });
    break;
  }
  case 'configured': {
    const page = Number(env.PAGE), { picked, missing } = ticked(pagesOf(cardOptions(pending()))[page], answer);
    if (missing.length) ledger.sign.feedback = `勾上的流程还缺文字：${missingText(missing)}`;
    else { ledger.sign.pages[page] = picked; ledger.sign.feedback = ''; }
    save();
    break;
  }
  // 签署落盘：谁批的、覆盖哪些提交、每个成员合并后跑什么。自动签署在这里再判一次策略。
  case 'approval': {
    const members = pending(), options = cardOptions(members), auto = env.AUTO === 'true', by = auto ? 'merge-policy' : 'user', given = auto ? defaults(options) : answer;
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
  // 逐仓合并当前成员：先看 GitHub 上的实际状态，本运行发起过的合并只记账，绝不重发；其余重新核对，再按签署的提交合并。
  case 'merge': {
    const next = current();
    if (!next || next.merge) { output('route', 'hooks'); break; }
    const { ready, name } = next, pr = viewPr(ready.pr.url);
    if (pr.state === 'MERGED') {
      if (next.mergingHead === ready.head) recordMerged(next, pr);
      else hold(`${name} 的 PR ${ready.pr.url} 已在流程之外合并，这次交付没有发起过它的合并，不记为这次签署的结果，也不跑它的合并后流程。核实后选「退回登记」，再选「放弃」结束这次交付；已合并的不回滚。`);
      break;
    }
    if (queued(pr)) { if (next.mergingHead === ready.head) hold(queuedText(next)); else recheck(next, `${name} 的 PR ${ready.pr.url} 在交付之外开了自动合并或进了合并队列：先在 GitHub 取消。`); break; }
    if (next.queued) { delete next.queued; recheck(next, `${name} 的 PR ${ready.pr.url} 已出合并队列，没有合并（队列检查失败或被移出）。`, pr.state !== 'OPEN'); break; }
    if (!holds(ledger.approval)) { output('route', 'sign'); break; }
    const again = readyOf(self('run', { run: next.id }), { id: next.id, delivery: runId }), taken = followers(ready.projectId, ready.pr.url);
    if (!isDeepStrictEqual(again.ready, ready)) { recheck(next, `${name} 的凭据变了：${again.error ?? `现在交出的是 ${short(again.ready.head)}`}。`); break; }
    if (taken) fail(`PR ${ready.pr.url} 已被进行中的 pull-request 运行接管：${taken}。先处理它，再从这一步恢复。`);
    const drift = [pr.state !== 'OPEN' && `状态 ${pr.state}`, ...prDrift(pr, { url: ready.pr.url, base: ready.base, head: ready.head }), pr.mergeable === 'CONFLICTING' && `与 ${ready.base} 有冲突`].filter(Boolean);
    if (drift.length) { recheck(next, `${name} 的 PR ${ready.pr.url} 与签署的不符：${drift.join('；')}。`, pr.state !== 'OPEN'); break; }
    // 自动签署后可能等了前面的仓很久：合并前再看一次策略与检查，不成立就改由用户批准。
    const lapse = ledger.approval.by === 'merge-policy' && (currentPolicy()?.until ? checksProblem(ready.pr.url) || baseMoved(ready, pr) : currentPolicy()?.problem ?? '合并策略已经清掉');
    if (lapse) { save({ approval: null, handed: `合并 ${name} 前再看：${lapse}` }); output('route', 'sign'); break; }
    // 先落盘再发起：中断后重跑凭它认出是自己发起的合并。
    next.mergingHead = ready.head;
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
    else if (pr.state === 'MERGED' && next.mergingHead === next.ready.head && !mergedDrift(pr, { url: next.ready.pr.url, base: next.ready.base, head: next.ready.head }).length) output('route', 'merge');
    else { delete next.queued; recheck(next, `${next.name} 的 PR ${next.ready.pr.url} 在对账卡上退回了登记。`, pr.state !== 'OPEN'); }
    break;
  }
  // 本机托管克隆的同步与合并后流程，都只记账，不推翻已完成的合并。
  case 'synced': {
    const member = byId(env.MEMBER);
    member.sync = env.RESULT ? `${env.RESULT}${env.REASON ? `（${env.REASON}）` : ''}` : `没有同步：${lastFailure(member.instanceId ? 'sync-instance' : 'sync-local').error || '这一步出错'}`;
    save();
    break;
  }
  case 'hook-done':
    Object.assign(byId(env.MEMBER).selected.find(hook => hook.workflow === env.HOOK), { state: 'succeeded' });
    save();
    break;
  // 失败的那一项：没起子运行、且宿主说加入者变了，就去重列候选；其余交主 Agent。
  case 'hook-error': {
    const next = byId(env.MEMBER), hook = next.selected.find(hook => hook.workflow === env.HOOK), { error, called } = lastFailure(next.instanceId ? 'run-instance-hook' : 'run-hook');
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
  case 'summary': {
    const left = leftovers(), text = [...merged().map(({ id, name, mount, ready, merge, sync, selected, approvedBy }) => [`- **${name}**${mount && mount !== name ? `（${mount}）` : ''} ${ready.pr.url} → ${merge.oid}（${approvedBy === 'merge-policy' ? '按合并策略自动签署' : '你批准'}）`,
      `  - 本机托管克隆：${sync}`, ...(selected ?? []).map(hook => `  - ${hook.workflow}：${STATE[hook.state]}${hook.reason ? `（${hook.reason}）` : ''}`), `  - 成员运行：coda://workflow-runs/${id}`].join('\n')), ...left.length ? ['', ...leftSection(left)] : []].join('\n');
    outputs({ result: JSON.stringify({ v: 3, title: env.TITLE ?? '', members: merged().map(resultOf), ...leftOf(), summary: text }), left: left.length ? `\n另有 ${left.length} 个目录的改动没有纳入本批，要另外交付。` : '' });
    break;
  }
  default: fail(`未知的交付步骤：${action}`);
}
