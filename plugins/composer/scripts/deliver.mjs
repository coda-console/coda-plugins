// 需求交付（README「需求交付」）：发现会话工作区各仓的改动，登记成员（review/simple、composer/develop 停在「待交付」的 memberReady v1），
// 单张批准卡签署本阶段，逐仓串行合并并在真实合并提交上运行各仓的合并后流程。台账是本次运行产物里的 deliver.json（v2，原子写）。
import { development, developmentContext, handoffProblem, scopeSummary, selectScope } from './environment-development.mjs';
import { baselineLines, deliveryMembers, located, memberOf, movedWorkspace, quotedPath, readSnapshot, reasonsText, restoredProblem, scanBaseline, shortMount, withoutWorkspace, workspaceRoot } from './delivery-baseline.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeFences, detailsBlock, escapeDetails } from './details.mjs';
import { command, output as write, ownEnv } from './shared.mjs';
import { allowedScopesOf, allowsOverrides, approvalPayload, categoryNames, canonical, clip, PR_QUERY, cardOptions, currentApproval, decodeAnswer, digestOf, MERGE_POLICY, mergedDrift, mergePolicy, newLedger, reviewedOverride,
  OWNER_ONLY, ownerDecisionsOf, parseRegistration, prDrift, preauthFields, PREAUTHORIZED, preauthorization, PROTECTED_CATEGORIES, readyOf, releasedScopes, reviewPassOf, saveAtomic, startProblem, workflowValidators } from './deliver-lib.mjs';
import { githubChecksProblem } from './github-checks.mjs';
import { logMerge } from './merge-log.mjs';
import { checkAcceptanceRestart, cleanupInterrupted, cleanupRoute, cleanupText, closeRound, constructedRepoError, finishCleanup, installRound, prepareRound } from './acceptance-run.mjs';
import { applyAcceptanceVerdict, cardKey, currentAcceptanceCard, initAcceptance, matchesAcceptanceHeads, parseInstallNote,
  summarizeAcceptance, validateApprovalWithAcceptance } from './acceptance.mjs';

const env = process.env, action = process.argv[2], runId = env.GITHUB_RUN_ID;
const ledgerPath = join(env.CODA_ARTIFACTS, 'deliver.json'), environmentPath = join(env.CODA_ARTIFACTS, 'environment.json');
const feedbackPath = join(env.CODA_ARTIFACTS, 'feedback.txt');
const self = (name, input) => JSON.parse(command('coda', ['self', name, JSON.stringify(input)]));
// 问不到时返回 null（由调用方当作没能确认），不让这一步失败。
const trySelf = (name, input) => {
  const done = spawnSync('coda', ['self', name, JSON.stringify(input)], { encoding: 'utf8' });
  try { return done.status === 0 ? JSON.parse(done.stdout) : null; } catch { return null; }
};
// 本运行一个节点最新实例的失败原因与它调用的子运行；读不到时 error 为空。
const lastFailure = node => {
  const instance = trySelf('node-history', { run: runId, node })?.instances?.at(-1);
  return { executionId: instance?.executionId ?? null, error: instance?.error ?? '', called: instance?.called ?? [] };
};
const stop = text => { console.error(text); process.exit(1); };
const response = () => JSON.parse(env.RESPONSE || '{}');
const now = () => new Date().toISOString();
const short = sha => sha?.slice(0, 12) ?? '';
const PAGE = 12;

// 记下对账结论时（recording 不为空）先只收集输出、不落盘，最后连同结论一次落盘。
let recording = null;
const output = (name, value) => { if (recording) recording[name] = value; write(name, value); };
const save = ledger => { if (!recording) saveAtomic(ledgerPath, ledger); };

// 用户开启时由主 Agent 写的需求：备注第一行是需求名，其后是目标与完成标准。
if (action === 'brief') {
  const [first = '', ...rest] = (response().note ?? '').trim().split(/\r?\n/);
  const title = first.trim(), goal = rest.join('\n').trim();
  output('feedback', title && goal ? '' : '备注第一行写需求名，空一行后写目标与完成标准，两样都要有。');
  output('route', title && goal ? 'init' : 'brief');
  output('title', title);
  output('goal', goal);
  process.exit(0);
}

// 台账只认 v2：旧版产物（v1）不升级、不沿用任何批准，换成一份要重新登记签署的新台账。
function load() {
  const found = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : null;
  const current = found?.v === 2 && found.deliveryId === runId;
  if (action === 'init' || !current) checkAcceptanceRestart(found);
  if (current) return found;
  const fresh = newLedger(runId);
  save(fresh);
  if (found) tell('台账是旧版产物，不能沿用为已批准：请重新登记成员并签署。');
  return fresh;
}
// 交回「登记成员」的话：收集任务展示后由下一次登记清掉。
const tell = text => writeFileSync(feedbackPath, text);
const told = () => existsSync(feedbackPath) ? readFileSync(feedbackPath, 'utf8') : '';
// 环境：mode 为 environment（带 v2 快照）、plain（宿主明说会话没有工作区）或 failed（读环境失败，只能重新扫描或放弃）。
// 上次扫描落盘的清单照 v2 重新核对一遍：文件坏了、清单坏了或是旧版，都按读环境失败处理并写明原因，不拿它往下算。
const scanned = await (async () => {
  if (!existsSync(environmentPath)) return { mode: 'failed', error: '还没有扫描环境' };
  let found;
  try { found = JSON.parse(readFileSync(environmentPath, 'utf8')); } catch { /* 往下按认不出处理 */ }
  if (!['environment', 'plain', 'failed'].includes(found?.mode)) return { mode: 'failed', error: '上次扫描留下的记录读不出来，请选「重新扫描」' };
  const error = found.mode === 'environment' ? await restoredProblem(found.snapshot) : '';
  return error ? { mode: 'failed', error } : found;
})();
const environment = () => scanned.mode !== 'environment' ? scanned
  : { ...scanned, snapshot: { ...scanned.snapshot, members: deliveryMembers(ledger.development, scanned.snapshot.members, ledger.members.filter(member => member.merge)) } };
// 环境模式下可登记的项目：工作区里各仓登记的项目。
const allowedProjects = ({ mode, snapshot }) => mode === 'environment' ? snapshot.members.map(m => m.projectId).filter(Boolean) : null;
// 非环境会话里宿主只许发起项目的跨项目挂点：别的项目的成员不列、不跑合并后流程。
const hooksSkipped = (ledger, member) => environment().mode === 'plain' && member.ready.projectId !== ledger.ownProjectId;
// 交给宿主动作的仓：工作区里的按仓实例认，没有工作区的按项目认。两个参数互斥，流程按 instance 空不空走不同的节点。
const repositoryOf = member => ({ instance: member.instanceId ?? '', project: member.instanceId ? '' : member.ready.projectId });
// 实时 PR：gh pr view --json 没有合并队列字段，用 GraphQL 一次查全（GH_REPO 让 gh 按仓库的 owner 选账号，不带会话）。
// owner、name 用 -f 原样传字符串（-F 会把纯数字、true/false/null 转型，把 @ 开头的当文件读），只有 number 用 -F 传整数。
const viewPr = url => {
  const [, host, owner, name, number] = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)$/i.exec(url);
  return JSON.parse(command('gh', ['api', 'graphql', '--hostname', host, '-f', `query=${PR_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`,
    '--jq', '.data.repository.pullRequest'], { ...ownEnv(), GH_REPO: `${host}/${owner}/${name}` }));
};
// 合并已受理但还没合：进了合并队列，或开了自动合并。
const queued = pr => pr.state === 'OPEN' && Boolean(pr.mergeQueueEntry || pr.autoMergeRequest);
// 停在确认卡（reconcile）：写明原因，等主 Agent 在卡上选「再查一次」或「退回登记，重跑检查」。
// 每次停下都是一张新的确认卡，带递增的序号（hold）：处理结果按它落盘，重放同一张卡的答复照原结论走。
let held = '';
const hold = (ledger, problem) => {
  ledger.state = 'reconcile';
  held = String(ledger.reconcileSeq = (ledger.reconcileSeq ?? 0) + 1);
  save(ledger); output('route', 'reconcile'); output('problem', problem);
};
// 项目里跟着这个 PR 的进行中 pull-request 运行：有就是被接管了，写明是哪条，绝不取消。
const followers = ready => self('pull-request-runs', { project: ready.projectId, url: ready.pr.url }).runs;
const links = runs => runs.map(({ id }) => `coda://workflow-runs/${id}`).join('、');
const stageOf = ledger => ledger.members.find(member => !member.merge)?.stage ?? null;
const pendingIn = (ledger, stage) => ledger.members.map((member, index) => [member, index]).filter(([member]) => member.stage === stage && !member.merge);
const byId = (ledger, id) => ledger.members.find(member => member.id === id);
// 设备验收（acceptance.mjs）的有效签署：本阶段、每端都给了结论，且冻结的 heads 仍是本阶段待合并成员现在的 head（换 head 后旧签署失效）。
const stageHeads = ledger => pendingIn(ledger, stageOf(ledger)).map(([m]) => ({ repo: m.ready.repo, commit: m.ready.head }));
const signedAcceptance = ledger => {
  const state = ledger.acceptance;
  return state?.outcome === 'passed' && state.stage === ledger.stages[stageOf(ledger)]?.id && matchesAcceptanceHeads(state, stageHeads(ledger)) ? state : null;
};
const acceptanceSummary = ledger => { const state = signedAcceptance(ledger); return state ? summarizeAcceptance(state) : null; };
// 本阶段的签署内容：设备验收有有效签署时带上它与这次答复是否勾了确认项（首次签署与重放共用）。
const stagePayload = (ledger, stage, picked, confirmed) => {
  const acceptance = signedAcceptance(ledger);
  return approvalPayload(ledger, stage, picked, acceptance && { acceptance, confirmUnverified: confirmed === true });
};
// 全部跳过（0 端实测）时批准卡多一个不默认勾选的确认项：它只是签署时的确认，不是合并后流程。
const CONFIRM = 'confirmUnverified';
const confirmOptions = ledger => acceptanceSummary(ledger)?.requiresUnverifiedConfirm
  ? [{ id: CONFIRM, name: '确认按 0 端实测合并', detail: '本轮设备验收全部跳过，没有任何一端实测；勾上才能合并', default: false }] : [];
// 已合并成员所依据的签署（批准时记下的 approvalDigest），每次签署一份。
const signatureOf = (ledger, member) => ledger.approvals.findLast(a => a.payloadDigest === member.approvalDigest);
const signatures = ledger => [...new Set(ledger.members.filter(member => member.merge).map(member => signatureOf(ledger, member)))].filter(Boolean);
// 自动签署的两种授权来历各叫什么；用户批准的、没有来历的是 undefined。
const AUTOMATIC = { [PREAUTHORIZED]: '预授权', [MERGE_POLICY]: '合并策略' };
const automatic = approval => AUTOMATIC[approval?.origin?.kind];
// 各次签署是谁批的；来源没有记录的不写。
const originText = ledger => signatures(ledger).flatMap(approval => {
  const { origin } = approval, by = { [PREAUTHORIZED]: `预授权后自动合并（第 ${origin?.attempt} 轮的授权）`, [MERGE_POLICY]: `按合并策略自动合并（策略到期 ${origin?.until}）`, user: '用户批准' }[origin?.kind];
  const names = ledger.members.filter(member => member.merge && member.approvalDigest === approval.payloadDigest).map(member => member.name);
  if (!by) return [];
  const extended = allowsOverrides(origin), released = origin.kind === PREAUTHORIZED ? releasedScopes(approval.payload) : [];
  const lines = [`- 第 ${approval.stage + 1} 阶段（${names.join('、')}）：${by}${extended ? '，允许主 Agent 带问题放行' : ''}${released.length ? `，按预授权放行的受保护范围：${categoryNames(released)}` : ''}`];
  if (extended) for (const { run, pr, expectedHead, reviewOverride: released } of approval.payload.members) {
    const member = byId(ledger, run);
    if (!released || !member?.merge || member.approvalDigest !== approval.payloadDigest) continue;
    lines.push(`  - ${pr}（${short(expectedHead)}）`, ...overrideLines(released),
      ...released.openFindings.map(f => `    - ${escapeDetails(f.title.replace(/[\r\n]+/g, ' '))}`));
  }
  return lines;
}).join('\n');
// 合并时没写成的落地台账再补一次（记过的按去重键略过），返回仍写不成的那一段，没有是空串。交付结果与放弃的两个出口共用。
const unloggedText = ledger => {
  const lines = ledger.members.filter(member => member.merge).flatMap(member => {
    const problem = logMerge(env, member, signatureOf(ledger, member));
    return problem ? [`- ${member.ready.repo} PR #${member.ready.pr.number}：${problem}`] : [];
  });
  return lines.length ? ['### 落地台账没写成（「合并回看」里可能查不到）', ...lines].join('\n') : '';
};
// 各阶段合并所依据的设备验收：每次签署一行，写验收的 head、逐端结论与跳过原因，全部跳过写明 0 端实测（已确认）。没有设备验收是空串。
const acceptanceText = ledger => signatures(ledger).filter(approval => approval.payload.acceptance).map(({ payload }) => {
  const { items, installed, allSkipped, confirmUnverified } = payload.acceptance, summary = summarizeAcceptance({ verdicts: items });
  return `- 第 ${payload.stage + 1} 阶段（验收 ${installed.map(i => `${i.repo} ${i.commit}`).join('、')}）：`
    + `${allSkipped ? `0 端实测${confirmUnverified ? '（已确认）' : ''}` : `实测 ${summary.passedCount} 端、跳过 ${summary.skippedCount} 端`}：${summary.text}`;
}).join('\n');
// 依赖发布回执按 (阶段, 成员, 包, 版本) 绑定：两个成员不能共用一份。
const sameReceipt = (a, r) => r.member === a.member && r.package === a.package && r.version === a.version;
const receiptsText = ledger => ledger.stages.flatMap(stage => stage.receipts).map(r => `${r.package}@${r.version}（integrity ${r.integrity}，来源 ${r.sourceRun}，核验于 ${r.observedAt}）`).join('、');
const receiptsDone = stage => stage.after.every(a => stage.receipts.some(r => sameReceipt(a, r)));
// 欠着发布回执的阶段：原有成员都合并且挂点做完（含 after 指的成员），回执还没齐。
const owed = ledger => ledger.stages.findIndex(stage => stage.members.every(id => byId(ledger, id)?.status === 'done') && !receiptsDone(stage));
const invalidate = (member, reason, receiptAt) => ({ runId: member.id, attempt: member.ready.attempt, head: member.ready.head, checkedBase: member.ready.checkedBase, reason,
  ...receiptAt ? { receiptAt } : {} });

// 当前及之后未合并的成员都要重跑门禁、重签，记下作废的代次；已合并成员的合并与挂点回执保留，绝不回滚或重合。本轮验收与签署作废、验收环境先回收（abandonRound）。
function recheck(ledger, reason) {
  for (const member of ledger.members.slice(ledger.cursor)) {
    if (!member.merge) Object.assign(member, { status: 'needs-recheck', phase: null, intent: null, recheck: reason, invalidated: invalidate(member, 'recheck') });
  }
  ledger.state = 'collecting';
  const merged = ledger.members.filter(member => member.merge).map(member => `${member.name} ${member.ready.pr.url} → ${member.merge.oid}`);
  tell(`${reason}\n已停止后续写入。${merged.length ? `已合并并保留：\n${merged.join('\n')}\n` : ''}剩余成员须重跑门禁（在成员运行的「待交付」选「退回修改」或等它交出新的 memberReady），再重新登记并签署全部剩余成员。`);
  output('route', abandonRound());
}

// 已合并却没收尾的成员：还停在旧版确认卡（merge.hold），或合并后流程没做完。之后合并任何成员前都先回到它。
// merge.hold 只有旧版运行写过（现在合并后不再因目标分支前进暂停）：仍先停在确认卡，点「再查一次」放行。
const settleText = member => member.merge.hold ? `；⚠ 旧版流程把它停在确认卡上（${member.merge.hold}）：批准后先回到这张卡，点「再查一次」后才合并后续成员`
  : member.status !== 'done' ? '；合并后流程还没做完，合并后续成员前先做完它' : '';
// 合并策略每次从步骤环境现读：宿主在每个脚本进程启动时给出设置的当前值。
const currentPolicy = () => mergePolicy(JSON.parse(env.CODA_PLUGIN_SETTINGS || '{}')['composer.mergePolicy'], Date.now());
const policyProblem = ({ state, until, problem }) => ({ none: '合并策略已经清掉', unreadable: `合并策略的设置写得不对（${problem}）`,
  expired: `合并策略已在 ${until} 到期`, tooLong: `合并策略的设置写得不对（到期时间 ${until} 超过现在起 7 天）` })[state];
// 读 GitHub 检查可能很久，读完再比一次到期时间：期间到期的写明原因，没到期是空串。
const expiredReading = until => `合并策略在读 GitHub 检查期间到期（${until}）`;
const policyExpired = () => { const { state, until } = currentPolicy(); return state === 'expired' ? expiredReading(until) : ''; };
const policyReady = () => currentPolicy().state === 'valid' && !startProblem(env);
// 收集任务正文：环境发现（阻塞、无净改动、可交付及交接指引）、已登记成员、待处理反馈。
function contextText(ledger) {
  const found = environment(), lines = [];
  const handoff = `refs/heads/delivery/${runId}`;
  if (found.mode === 'environment') {
    const { snapshot } = found;
    lines.push(`工作区 ${snapshot.workspaceId}，环境 ${snapshot.environmentId}。目录名都是相对工作区根的路径，仓之间没有主次。`);
    const blocked = snapshot.members.filter(m => m.delivery.state === 'blocked'), unchanged = snapshot.members.filter(m => m.delivery.state === 'no-net-change');
    const plan = ledger.development;
    const work = plan && developmentContext(plan, snapshot, runId);
    if (work) lines.push(...work.lines, ...baselineLines(plan));
    const ready = work?.ready ?? snapshot.members.filter(m => m.delivery.state === 'ready');
    if (blocked.length) {
      lines.push('', '### 阻塞（不处理不能签署；处理后选「重新扫描」。流程不会替你提交、切分支、注册项目，也不会建远端仓库）');
      for (const m of blocked) {
        lines.push(`- ${m.mount}（${m.repo ?? '没有远端仓库'}，工作树 ${m.worktree}）：${reasonsText(m.delivery.reasons)}`);
      }
    }
    if (unchanged.length) {
      lines.push('', '### 没有净改动，不交付');
      for (const m of unchanged) lines.push(`- ${m.mount}（${m.repo ?? '没有远端仓库'}）：head ${short(m.head)} 与冻结提交 ${short(m.frozenCommit)} 的树相同`);
    }
    if (ready.length) {
      lines.push('', '### 有改动，可交付（每仓先推送精确提交，再在那个项目发起成员流程；都要登记进某个阶段才能签署）');
      const { root, problem } = workspaceRoot(snapshot);
      if (problem && problem !== plan?.baselineProblem) lines.push(`没能在本机证实工作区在哪，下面的目录都写成相对工作区根的路径：${problem}。`);
      for (const m of ready) {
        const at = located(root, m);
        const ref = `${handoff}/${m.head}`;
        // 冻结基线是这个仓要投的目标分支：交接参数显式带上 base，不让成员流程按默认分支另找目标。
        const base = m.baseRef ? `, base: "${m.baseRef}"` : '';
        lines.push(`- ${m.mount}（${m.repo}，项目 ${m.projectId}）head ${m.head}，冻结基线 ${m.baseRef || '未知'}`,
          `  1. 推送${at ? '' : '（目录相对工作区根）'}：git -C ${quotedPath(at ?? m.mount)} push --force-with-lease=${ref}: origin ${m.head}:${ref}（只在引用不存在时成功；被拒时用 git ls-remote origin ${ref} 查看，已指向 ${m.head} 即算成功，否则是冲突，停下交用户，不要强推）`,
          `  2. 发起：workflow_run(project="${m.projectId}", workflow="simple", inputs={ delivery: "${runId}", handoffRef: "${ref}", handoffHead: "${m.head}"${base}${plan?.agents.reviewer ? `, reviewer: ${JSON.stringify(plan.agents.reviewer)}` : ''} })。${base && !plan ? `若有意改投其他目标分支，请显式修改 base。` : ''}不要用跨项目 callActivity 调插件流程。`,
          `  冻结工作树的提交 ${short(m.head)} 只能按上面的 simple 交接交付：不要另起不带这个提交的 develop，head 不是 ${short(m.head)} 的 develop 成员登记会被拒。复杂改动要改走独立 develop 分支（workflow="develop"、inputs={ delivery: "${runId}"${base}, … }），先确认这些改动已进入那条 PR，清理或同步工作树后选「重新扫描」。`);
      }
    }
    if (!work && !blocked.length && !ready.length) lines.push('', '工作区里没有待交付的改动。');
  } else if (found.mode === 'plain') {
    lines.push('非环境会话：成员须是本机停在「待交付」、交出 memberReady v1 的 review/simple 或 composer/develop 运行（inputs.delivery 为本运行）。宿主只许发起项目的跨项目挂点：非发起项目的成员只合并，不列、不跑合并后流程；需要跨仓挂点请从多仓环境会话发起交付。');
  } else lines.push(`读取环境改动失败，不能登记也不能按「无待交付成员」结束：${found.error || '原因读不到'}\n排查后选「重新扫描」，或选「放弃」。`);
  if (!ledger.development) lines.push('', '复杂成员已在独立的 develop 分支开发、仓在这个工作区里的，也可凭它的 memberReady 登记：那个仓的冻结工作树须没有改动，或停在与它的 PR 相同的 head。');
  if (policyReady()) lines.push('', '合并策略有效：逐仓核对后勾选「已逐仓排除须本人批准的改动」（noProtectedChanges）才会自动签署；涉及受保护类别就照常报备，由本人批准。');
  if (ledger.members.length) {
    lines.push('', '### 已登记成员');
    for (const member of ledger.members) {
      lines.push(`- 阶段 ${member.stage + 1}：${member.name}${member.mount && member.mount !== member.name ? `（${member.mount}）` : ''} ${member.ready.pr.url}（运行 ${member.id}，attempt ${member.ready.attempt}，head ${short(member.ready.head)}）${member.merge ? `已合并 ${member.merge.oid}${settleText(member)}` : member.status === 'needs-recheck' ? `须重跑门禁：${member.recheck}` : ''}`);
    }
  }
  const feedback = told();
  if (feedback) lines.push('', '### 待处理', feedback);
  return lines.join('\n');
}

// 成员带问题放行（memberReady.reviewOverride）在批准卡上该成员那一段醒目写明：先读主 Agent 的意见（逐行引用，保留原换行、编号与段落间空行，只裁掉首尾空白行）；
// 未关闭的必须修不在列表项下铺开，成员列表结束后每个成员各收进一个顶层 <details>（cardBody；列表项内缩进的 <details> 解析器不折叠）。
const quoted = text => {
  const lines = text.split(/\r?\n/);
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  return lines.map(line => line.trim() ? `   > ${line}` : '   >');
};
const overrideLines = o => !o ? [] : [`   ⚠ **评审要求修改 · 主 Agent 带问题放行**${Number.isInteger(o.reworks) ? `（已返工 ${o.reworks} 轮）` : ''}：未关闭的必须修 ${o.openFindings.length} 条`,
  '   **主 Agent 的意见**', ...quoted(closeFences(o.reason))];
// 留给用户本人决定的改动（memberReady.ownerDecisions）：旧版成员流程交的凭据没有这项信息，按说不清算。
const decisionsOf = ({ ready }) => ownerDecisionsOf(ready) ?? { items: [], unknown: ['这份凭据是旧版成员流程交的，没有这项信息'] };
// 一个成员最多报 20 行，再多的并在末行（「另有 N 项」），满 20 行就只说「20 项以上」。
const countOf = items => items.length < 20 ? `${items.length} 项` : '20 项以上';
// 批准卡最上面的一段：按成员列出检查报出的原文与说不清的原因，都确认没有就没有这一段。原文是别的仓的检查写的：加引号写在行内（不会被当成标题、围栏或注释），details 标签照折叠块的办法转义。
// 各成员合计约 40 行，按列出的成员平分（每个至少 2 行），放不下的写明还有几条、去哪看。末尾的换行留出空行，免得后一行接进列表。
const DECISION_LINES = 40;
function decisionsText(members) {
  const shown = members.map(member => [member, decisionsOf(member)]).filter(([, { items, unknown }]) => items.length || unknown.length);
  if (!shown.length) return '';
  const room = Math.max(2, Math.floor(DECISION_LINES / shown.length));
  return `### 留给你决定的改动（批准前请先看）\n${shown.map(([{ id, name, ready }, { items, unknown }]) => {
    const lines = [...unknown.map(why => `说不清有没有：${clip(why, 200)}`), ...items.map(text => `「${text}」`)];
    const kept = lines.length > room ? [...lines.slice(0, room - 1), `还有 ${lines.length - room + 1} 条没列出，见成员运行 coda://workflow-runs/${id}`] : lines;
    return [`- **${ready.repo}** PR #${ready.pr.number}（${name}）${items.length ? `：检查报出 ${countOf(items)}` : ''}`, ...kept.map(line => `  - ${escapeDetails(line)}`)].join('\n');
  }).join('\n')}\n`;
}
// 批准卡正文：最上面是留给用户决定的改动，然后是执行顺序、每仓项目与挂载、PR、base 与 checkedBase、expectedHead、合并方式、检查与设备证据、带问题放行、依赖发布前置、后续阶段。
function cardBody(ledger, frozen = false) {
  const stage = stageOf(ledger);
  const pending = pendingIn(ledger, stage), released = pending.filter(([member]) => member.ready.reviewOverride).map(([member]) => member.name);
  const summary = acceptanceSummary(ledger);
  const lines = [decisionsText(pending.map(([member]) => member)), ...summary ? [...summary.allSkipped ? [`**${summary.warning}** 合并须勾选「确认按 0 端实测合并」。`] : [],
    `**设备验收**：实测 ${summary.passedCount} 端、跳过 ${summary.skippedCount} 端（${summary.text}）`] : [],
    `**交付**：${env.TITLE ?? ''}`, ...released.length ? [`**⚠ 本阶段有成员是评审要求修改、由主 Agent 带问题放行的（${released.join('、')}）：请先看下面各成员的主 Agent 意见，确认后再批准。**`] : [],
    ...ledger.development ? [scopeSummary(ledger.development, [...new Set(ledger.members.map(m => m.mount ?? m.name))])] : [],
    ...ledger.protectedCategories?.length ? [`**登记时报备的受保护改动**：${categoryNames(ledger.protectedCategories)}`] : [],
    `### 第 ${stage + 1}/${ledger.stages.length} 阶段：按顺序逐仓合并`];
  pending.forEach(([member], order) => {
    const { ready } = member, checks = ready.checks ?? {};
    lines.push(`${order + 1}. **${ready.repo}** PR #${ready.pr.number}（${member.name}，项目 ${ready.projectId}${member.mount ? `，${member.mount}` : ''}）${ready.pr.url}`,
      `   base ${ready.base} @ ${ready.checkedBase}，expectedHead ${ready.head}，合并方式 ${ready.method}`,
      `   检查：项目检查 ${checks.checkRuns?.length ?? 0} 项、合并前检查 ${checks.premergeRuns?.length ?? 0} 项、GitHub 检查于 ${short(checks.githubHead)}；设备验收：${!member.acceptance ? '未参与' : summary?.allSkipped ? `已安装 ${member.acceptance.head}（设备验收全部跳过）` : `验收了 ${member.acceptance.head}`}`,
      ...overrideLines(ready.reviewOverride));
    const guard = ledger.releaseGuards?.[member.id];
    if (guard) lines.push(`   依赖发布后更新：head ${guard.froms.join('、')} → ${ready.head}；前置发布回执：${receiptsText(ledger)}`);
    if (hooksSkipped(ledger, member)) lines.push('   合并后动作：非环境会话跳过非发起项目的合并后挂点；需跨仓挂点请从多仓环境会话发起交付');
    else if (frozen) {
      lines.push(`   合并后动作：${hooksText(member.draft ?? [])}`);
    }
  });
  // 顶层 0 缩进的折叠块：前后各留一个空行（空串元素会在末尾被滤掉，所以空行写在元素里）。
  for (const [{ ready }] of pending) {
    const open = ready.reviewOverride?.openFindings ?? [];
    if (open.length) lines.push(`\n${detailsBlock(`${ready.repo} PR #${ready.pr.number} 未关闭的必须修（${open.length} 条）`, open.map(f => `- ${f.id ? `${f.id} ` : ''}${f.title}${f.location ? `（${f.location}）` : ''}`).join('\n'))}\n`);
  }
  const after = ledger.stages[stage].after;
  if (after.length) {
    lines.push('### 依赖发布前置（不可取消）');
    for (const a of after) lines.push(`- 合并 ${byId(ledger, a.member)?.name ?? a.member} 后等 npm 发布 ${a.package}@${a.version}（发布流程：${a.workflow ?? '未声明，按名称像 publish 核验'}），核验回执后才进入后续阶段`);
  }
  lines.push(frozen ? '' : '### 合并后动作：每仓独立勾选（卡上各项前缀 [序号] 对应上面的成员编号）');
  const later = ledger.stages.slice(stage + 1);
  if (later.length) {
    lines.push('### 后续阶段', '后续阶段须更新 pin、重跑门禁并另行批准，本次签署仅覆盖本阶段成员：');
    later.forEach((s, i) => lines.push(`- 阶段 ${stage + i + 2}：${s.members.map(id => byId(ledger, id)?.name ?? id).join('、')}`));
  }
  return lines.filter(line => line !== '').join('\n');
}
const outputOptions = async options => {
  const { optionsProblem } = await workflowValidators();
  const problem = optionsProblem(options);
  if (problem) stop(`批准卡勾选项不合规范：${problem}`);
  output('options', JSON.stringify(options));
};
// 分页：每张卡最多 12 项，第 k 页是映射里的第 12k 起的 12 项。各页的答复按页号存（pages[k]），同一页重放只覆盖那一页；第一个还没答的页是下一页。
const pageIds = (ids, k) => ids.slice(k * PAGE, (k + 1) * PAGE);
const openPage = (ids, pages) => { for (let k = 0; k < Math.max(1, Math.ceil(ids.length / PAGE)); k++) if (!pages[k]) return k; return -1; };
// 各页答复按页号顺序拼成每个成员的勾选。
const fromPages = pages => Object.keys(pages).map(Number).sort((a, b) => a - b)
  .reduce((all, k) => { for (const [id, hooks] of Object.entries(pages[k])) (all[id] ??= []).push(...hooks); return all; }, {});
const only = (map, ids) => Object.fromEntries(Object.entries(map).filter(([id]) => ids.includes(id)));
const stageIndexes = ledger => pendingIn(ledger, stageOf(ledger)).map(([, index]) => index);
const stageEntry = ledger => ledger.stages[stageOf(ledger)];
const pageBody = (ids, k) => `第 ${k + 1}/${Math.max(1, Math.ceil(ids.length / PAGE))} 页`;
const hooksText = hooks => hooks.length ? hooks.map(h => `${h.workflow}${Object.keys(h.inputs).length ? `（${Object.entries(h.inputs).map(([k, v]) => `${k}=${v}`).join('，')}）` : ''}`).join('；') : '不运行';

// 成员有留给用户决定的改动（本人没在预授权卡上放行 checkDecisions 时）、或说不清有没有（始终）：不能自动签署的原因，没有是空数组。只看凭据，不读外部。
function decisionBlocks(member, allowedScopes) {
  const { items, unknown } = decisionsOf(member), who = `${member.name} PR #${member.ready.pr.number}`;
  return [items.length && !allowedScopes.includes('checkDecisions') && `${who} 有 ${countOf(items)}留给你决定的改动`,
    unknown.length && escapeDetails(`${who} 说不清有没有留给你决定的改动（${clip(unknown[0], 200)}${unknown.length > 1 ? `，等 ${unknown.length} 条原因` : ''}）`)].filter(Boolean);
}
// 两档都不能越过本人没放行的决定项。只有扩展授权可用当前提交的放行凭据代替通过凭据。
function memberBlocks(member, origin) {
  const { name, ready } = member, decisions = decisionBlocks(member, allowedScopesOf(origin));
  const pass = reviewPassOf(ready), who = `${name} PR #${ready.pr.number}`;
  if (allowsOverrides(origin) && ready.reviewOverride) {
    return [...reviewedOverride(ready) ? [] : [`${who} 缺少与当前提交一致的有效评审和放行记录，或评审结论冲突`], ...decisions];
  }
  return [
    ready.overrideReview !== undefined && !ready.reviewOverride && `${who} 有放行评审凭据却没有放行记录`,
    ready.reviewPass === undefined ? `${who} 没有评审通过的证据` : !pass ? `${who} 凭据里的评审通过证据读不懂`
      : pass.head !== ready.head && `${who} 评审通过的是 ${short(pass.head)}，不是要合并的 ${short(ready.head)}`,
    ready.reviewOverride && `${who} 评审要求修改，是主 Agent 带问题放行的`,
    ...decisions,
  ].filter(Boolean);
}
// 登记时报备的受保护类别：协议大版本与更新通道固定须本人批准，其余要在预授权卡上勾选放行（合并策略不放行任何一类）；既没排除也没报备同样不能自动签署。
function scopeBlocks({ noProtectedChanges, protectedCategories = [] }, origin) {
  const allowedScopes = allowedScopesOf(origin), fixed = protectedCategories.filter(id => OWNER_ONLY.includes(id));
  const refused = protectedCategories.filter(id => !fixed.includes(id) && !allowedScopes.includes(id));
  return [
    fixed.length && `本波涉及${categoryNames(fixed)}，固定须本人批准`,
    refused.length && `本波涉及${origin?.kind === MERGE_POLICY ? '合并策略不放行' : '开场预授权没有勾选放行'}的受保护范围：${categoryNames(refused)}`,
    noProtectedChanges !== true && !protectedCategories.length && '登记时未排除须本人批准的改动（数据迁移、协议大版本、对外人的授权、更新通道等），也没有报备涉及哪些受保护类别',
  ];
}
function stageBlocks(ledger, stage, origin) {
  return [
    ...scopeBlocks(ledger, origin),
    ...pendingIn(ledger, stage).flatMap(([member]) => memberBlocks(member, origin)),
  ].filter(Boolean);
}
// 成员要合并的提交现在的 GitHub 检查为什么不算通过，通过是空串。只有自动签署读它：签署前、合并前各一次。
const checksBlock = ({ name, ready }) => {
  const problem = githubChecksProblem(ready.pr.url, ready.head);
  return problem && `${name} PR #${ready.pr.number} 的 GitHub 检查${problem}`;
};
// 自动签署前逐个成员读检查，累计最多这么久（毫秒）：加上最后一个成员两次调用的最长时间（2 × 20 秒）是 160 秒，明显小于签署两步的时限 5 分钟。
const CHECKS_LIMIT = 120_000;
// 用户在批准卡上选过「暂不合并」（ledger.deferred，记着当时的预授权卡是哪一轮出的）：只要还是那张预授权卡（或认不出是不是），之后的签署都由用户批准，原地续跑也一样。没有就是空串。
const deferral = ({ deferred }) => deferred && (!deferred.preauthAttempt || !env.PREAUTH_ATTEMPT || deferred.preauthAttempt === env.PREAUTH_ATTEMPT)
  ? '你在批准卡上选过「暂不合并」，之后的签署都由你批准' : '';
// 能不能自动签署（整理批准卡与写签署共用）：能就给出签署来历 origin 与默认勾选的合并后流程 picked；不能时 origin 为 null，reason 是授权有效却不能自动的原因，notice 是批准卡最上面的说明（没出过预授权卡、没设合并策略、又不能确认是本人开工时为空）；没有授权来历时 lost 写明此刻哪一条不成立，自动签署据此记 handedBack。
// 授权来历：预授权有效就用它，不看合并策略；否则预授权卡没被明确拒绝、合并策略有效、又是本人开工，用合并策略；都不是就没有来历。
// 验收阶段或提交已变、台账不在签署阶段时，用户批准也会被退回登记，这里同样不自动签。
// 授权有效、其余条件都满足，才逐个成员读现在的 GitHub 检查；有一个不算通过、或累计读得太久，就不再读后面的，免得超过步骤时限。
// 自动签署时再判没过的（阶段上的 handedBack，记着登记版本、轮次与原因）：这次签署已经交给用户，只用记下的原因，不再判。重新登记或新一轮后对不上，重新判。
function autoSigning(ledger) {
  const { options, optionMap, inputMap } = cardOptions(ledger, stageIndexes(ledger)), acceptance = acceptanceSummary(ledger);
  const { picked, missing } = decodeAnswer(ledger, { options: Object.fromEntries(options.map(o => [o.id, o.default === true])) }, optionMap, inputMap);
  const { offered, declined, origin: preauth } = preauthorization(env), policy = currentPolicy(), { until, overrides } = policy;
  const { handedBack } = stageEntry(ledger), held = deferral(ledger), refused = [startProblem(env), declined && '你拒绝过这次交付的预授权卡'].filter(Boolean);
  const origin = preauth ?? (policy.state === 'valid' && !refused.length ? { kind: MERGE_POLICY, until, overrides } : null);
  const blocked = handedBack?.revision === ledger.revision && handedBack.attempt === env.RUN_ATTEMPT ? [handedBack.reason] : [
    held,
    ...stageBlocks(ledger, stageOf(ledger), origin),
    acceptance?.allSkipped && '本轮设备验收全部跳过（0 端实测）',
    missing.length && `默认勾选的合并后流程要填文字（${missing.join('、')}）`,
    ledger.constructed && !acceptance && '验收阶段或提交已变',
    ledger.state !== 'signing' && '台账不在签署阶段',
  ].filter(Boolean);
  if (origin && !blocked.length) {
    const members = pendingIn(ledger, stageOf(ledger)), started = Date.now();
    for (const [read, [member]] of members.entries()) {
      const spent = Date.now() - started;
      const problem = spent > CHECKS_LIMIT ? `GitHub 检查读不到：读得太慢，${members.length} 个成员只读了 ${read} 个就花了 ${Math.round(spent / 1000)} 秒` : checksBlock(member);
      if (problem) { blocked.push(problem); break; }
    }
    const expired = !blocked.length && origin.kind === MERGE_POLICY && policyExpired();
    if (expired) blocked.push(expired);
  }
  const reason = origin ? blocked.join('；') : '';
  const preauthNotice = !offered || origin && !reason ? ''
    : !preauth ? `这次按没有预授权处理：没有收到你的有效预授权。${held ? `${held}，现在再去答预授权卡也不改变这一点` : '现在再去答那张卡，只对以后的签署有效，不改这一次'}。`
    : `已预授权，但这次仍需你批准：${reason}。`;
  const policyNotice = preauth ? ''
    : policy.state === 'none' ? startProblem(env) ? '' : '没有设置合并策略，这次由你批准。'
    : blocked[0] === expiredReading(until) ? `${blocked[0]}，这次按没有合并策略处理。`
    : policy.state !== 'valid' ? `${policyProblem(policy)}，这次按没有合并策略处理。`
    : !origin ? `合并策略有效，但${refused.join('；')}，这次仍需你批准。`
    : reason ? `合并策略有效，但这次仍需你批准：${reason}。` : '';
  const notice = [preauthNotice, policyNotice].filter(Boolean).join('\n');
  const lost = origin ? '' : `自动签署前再看时${[offered && !declined && '没有收到你的有效预授权', policyProblem(policy), ...refused].filter(Boolean).join('；')}`;
  return { picked, origin: reason ? null : origin, reason, lost, notice };
}
// 按合并策略签署后、合并每个仓之前重读环境：策略、开工来历或带问题放行的许可现在不成立的原因，都成立是空串。
// 签署靠不靠带问题放行的许可，看落盘的签署内容：带问题放行的成员已经合并了也算。
function policyLapse(ledger, { payload }) {
  const policy = currentPolicy(), released = payload.members.filter(signed => signed.reviewOverride).map(signed => byId(ledger, signed.run).name);
  return policy.state !== 'valid' ? policyProblem(policy)
    : startProblem(env) || (released.length && !policy.overrides ? `合并策略现在不允许带问题放行（${released.join('、')} 是主 Agent 带问题放行的）` : '');
}
const tooMany = (ledger, options) => options.length + confirmOptions(ledger).length > PAGE;
const withNotice = (notice, body) => notice ? `${notice}\n${body}` : body;
// 用户答复的来历：照答复里的 responder.kind 记，读不到就不记。
const answeredBy = ({ responder }) => responder?.kind ? { kind: responder.kind } : null;
// 「合并后流程失败」卡上写给答卡人的处理办法。已确认是绑定冲突的那一项用 CONFLICT：主 Agent 不能跳过，用户本人可以。
const RECOVER = '主 Agent：看失败的子运行，修好环境后选「重跑这一项」；不再运行就选「跳过」，备注写原因。';
const CONFLICT = '候选已经变了，要等重列成功后由用户重新确认，主 Agent 不能跳过：环境修好后选「重跑这一项」；一直修不好就把这张卡交给用户，只有用户本人能写明原因跳过。';
// 本阶段最新的签署正是这份内容：签署已落盘、出口还没记下就中断后的重放，照原出口去合并。
const alreadySigned = (ledger, stage, picked, confirmed) => ledger.approvals.findLast(a => a.kind === 'stage' && a.revision === ledger.revision && a.stage === stage)
  ?.payloadDigest === digestOf(stagePayload(ledger, stage, picked, confirmed));
// 写下本阶段的签署，用户批准与自动签署共用。留痕：签署时的设备验收汇总与是否确认按 0 端实测合并。成员记下批准它的签署，交付结果按它写各阶段的来历与设备验收。
function recordSignature(ledger, stage, picked, confirmed, origin) {
  const members = pendingIn(ledger, stage).map(([member]) => member), acceptance = acceptanceSummary(ledger);
  const payload = stagePayload(ledger, stage, picked, confirmed), payloadDigest = digestOf(payload);
  ledger.approvals.push({ kind: 'stage', revision: ledger.revision, stage, payload, payloadDigest, at: now(),
    acceptance: acceptance && { text: acceptance.text, passedCount: acceptance.passedCount, skippedCount: acceptance.skippedCount, allSkipped: acceptance.allSkipped, confirmUnverified: confirmed === true },
    ...origin && { origin } });
  for (const member of members) Object.assign(member, { selected: (picked[member.id] ?? []).map(hook => ({ ...hook, state: 'pending' })), draft: null, status: 'approved', approvalDigest: payloadDigest });
  Object.assign(ledger, { state: 'approved', cursor: ledger.members.indexOf(members[0]) });
  save(ledger);
}

// 一个提交的首父；读不到是空串。
function parentOf(repo, sha) {
  const [host, owner, name] = repo.split('/');
  const read = spawnSync('gh', ['api', '--hostname', host, `repos/${owner}/${name}/commits/${sha}`, '--jq', '.parents[0].sha'], { encoding: 'utf8', env: ownEnv() });
  const first = read.status === 0 ? read.stdout.trim() : '';
  return /^[0-9a-f]{40}$/.test(first) ? first : '';
}
// 合并落在目标分支的哪个提交上：squash、merge 是合并提交的首父；rebase 是 PR 重放链首个提交的父提交（从最后一个重放提交沿首父回退 PR 的提交数）。读不到是空串。
function landedOn(ready, oid) {
  let steps = 1;
  if (ready.method === 'rebase') {
    const read = spawnSync('gh', ['pr', 'view', ready.pr.url, '--json', 'commits'], { encoding: 'utf8', env: ownEnv() });
    try { steps = read.status === 0 ? JSON.parse(read.stdout).commits.length : 0; } catch { steps = 0; }
  }
  let at = steps > 0 ? oid : '';
  for (let i = 0; i < steps && at; i++) at = parentOf(ready.repo, at);
  return at;
}
// 已合并的 PR：仓库、编号、目标分支名、head 与非空合并提交都对得上才记 merged，进合并后流程；否则标记 mismatch，停在确认卡。
// 落点（合并提交在目标分支上的父提交）只尽力记下：目标分支在核对后前进了（baseDrift）或读不到落点都照常继续，不暂停。
function recordMerged(ledger, member, pr) {
  const drift = mergedDrift(pr, member.ready);
  if (drift.length) {
    if (member.intent) member.intent.mismatch = true;
    hold(ledger, `${member.name} 的 PR ${member.ready.pr.url} 已在 GitHub 合并，但与批准时记录的不符：${drift.join('；')}。`
      + '已暂停本仓的合并后流程和后续仓的合并；流程不会重新合并，也不会回滚。点「再查一次」会重新读取 PR（仍不符就再停在这里）；要中止本轮点「退回登记，重跑检查」，没合并的成员须重跑检查后重新登记。');
    return;
  }
  // worktreeHead 是最近一次快照里冻结工作树停的提交（非环境会话没有）。
  const merge = { oid: pr.mergeCommit.oid, prHead: pr.headRefOid, baseRef: pr.baseRefName, observedAt: now(),
    worktreeHead: environment().snapshot?.members.find(m => m.instanceId === member.instanceId)?.head };
  const first = landedOn(member.ready, merge.oid);
  if (first) Object.assign(merge, { firstParent: first, baseDrift: first !== member.ready.checkedBase });
  Object.assign(member, { merge, phase: 'merged', status: 'merged' });
  // 合并完成：发布约束到此解除。
  if (ledger.releaseGuards) delete ledger.releaseGuards[member.id];
  ledger.state = 'approved';
  save(ledger);
  const unlogged = logMerge(env, member, signatureOf(ledger, member));
  if (unlogged) console.error(`落地台账没写成：${unlogged}。整理交付结果时再补一次。`);
  output('route', 'hooks');
}
// 旧版运行台账里遗留的 merge.hold（因目标分支前进或读不到落点暂停）：点「再查一次」放行。
const heldText = member => `${member.name} 的 PR ${member.ready.pr.url} 已合并为 ${member.merge.oid}，旧版流程因「${member.merge.hold}」把它停在这里，本仓的合并后流程和后续仓的合并都还没做。`
  + '点「再查一次」继续运行本仓合并后流程与后续仓；要中止本轮点「退回登记，重跑检查」。流程不会重新合并，也不会回滚。';
const queuedText = member => `${member.name} 的 PR ${member.ready.pr.url} 已进入合并队列（或已开启自动合并），GitHub 还没合并它。流程不会重复发起合并。`
  + 'GitHub 合并后点「再查一次」重新读取 PR 并自动继续；要中止本轮，先在 GitHub 把它移出合并队列或关闭自动合并，再点「退回登记，重跑检查」。';

// npm 发布走 OIDC 异步处理，registry 记录的发布时间可能晚于运行结束；下界仍严格，上界给这段宽限。
const NPM_PUBLISH_GRACE_MS = 15 * 60_000;
// 发布回执的 sourceRun 要能核实是这个成员合并提交上真正的发布运行：GitHub Actions 运行（数字 ID）或本机 Coda 运行；
// 流程名要是声明的 workflow（没声明时像发布流程），npm 上这个版本的发布时刻不得早于运行开始（那是拿旧版本冒充），也不得晚于运行结束超过 15 分钟（npm 异步处理的宽限；再晚不是这次运行发的）。
function sourceProblem(member, after, sourceRun) {
  const oid = member.merge.oid;
  const named = (name, fallback) => after.workflow ? name === after.workflow : fallback.test(name ?? '');
  // 发布时刻查不成（命令失败、不是 JSON）或查不到都是证据不足：留在发布等待重试，不跳过时间核验。
  const timed = (start, end) => {
    const { failed, time } = npmTime(after);
    if (failed || !time) return `npm 上 ${after.package}@${after.version} 的发布时间暂未核验完成，请重试`;
    const startMs = Date.parse(start), endMs = Date.parse(end), timeMs = Date.parse(time);
    if (startMs <= timeMs && timeMs <= endMs + NPM_PUBLISH_GRACE_MS) return '';
    const base = `npm 上 ${after.package}@${after.version} 的发布时间 ${time} 不在运行 ${sourceRun} 的起止（${start} – ${end}）之间`;
    // 起止或发布时间任一不是有效时刻时没有可算的截止，只报起止（避免 new Date(NaN).toISOString() 抛 RangeError）。
    return Number.isFinite(startMs) && Number.isFinite(endMs) && Number.isFinite(timeMs)
      ? `${base}（允许晚于运行结束最多 15 分钟，截止 ${new Date(endMs + NPM_PUBLISH_GRACE_MS).toISOString()}）` : base;
  };
  if (/^\d+$/.test(sourceRun)) {
    const seen = spawnSync('gh', ['run', 'view', sourceRun, '-R', member.ready.repo, '--json', 'headSha,status,conclusion,workflowName,name,createdAt,startedAt,updatedAt'], { encoding: 'utf8', env: ownEnv() });
    let found = null;
    try { found = seen.status === 0 ? JSON.parse(seen.stdout) : null; } catch { found = null; }
    if (!(found?.headSha === oid && found.status === 'completed' && found.conclusion === 'success')) return `GitHub Actions 运行 ${sourceRun} 不是 ${member.ready.repo} 在 ${oid} 上成功完成的运行`;
    if (!named(found.workflowName, /publish/i) && !named(found.name, /publish/i)) return `GitHub Actions 运行 ${sourceRun}（${found.workflowName ?? found.name}）不是${after.workflow ? `声明的发布流程 ${after.workflow}` : '发布流程'}`;
    return timed(found.startedAt || found.createdAt, found.updatedAt);
  }
  // 本机 Coda 运行：spec.commit 有值就以它为准（outputs.commit 不能盖过冲突的 spec.commit），没有才看 outputs.commit。
  const found = trySelf('run', { run: sourceRun });
  const commit = found?.spec?.commit ? found.spec.commit === oid : found?.status?.outputs?.commit === oid;
  if (!(found?.local === true && found.spec?.project === member.ready.projectId && found.status?.state === 'succeeded' && commit))
    return `Coda 运行 ${sourceRun} 不是项目 ${member.ready.projectId} 在 ${oid} 上成功结束的本机运行`;
  if (!named(found.spec.workflow, /publish|release/i)) return `Coda 运行 ${sourceRun}（${found.spec.workflow}）不是${after.workflow ? `声明的发布流程 ${after.workflow}` : '发布流程'}`;
  return timed(found.status.startedAt, found.status.finishedAt);
}
// npm 上这个版本的发布时间：{ time }（查成了，没有这个版本的时间是 null），查询失败或读不出 JSON 是 { failed: true }。
function npmTime(after) {
  const seen = spawnSync('npm', ['view', `${after.package}@${after.version}`, 'time', '--json'], { encoding: 'utf8' });
  if (seen.status !== 0) return { failed: true };
  try { return { time: JSON.parse(seen.stdout)?.[after.version] ?? null }; } catch { return { failed: true }; }
}

// 自动签署的成员没有要运行的合并后流程时，仍按签署时的摘要核对一次候选：交给 run-workflows 的 only 是空数组，宿主只比摘要、不启动流程；变了就走重签。
const CHECK = '核对合并后流程的候选';
// 重签落定：没勾的未执行动作记为跳过，批准写进台账，接着运行。
function settleRebind(member, picked, origin) {
  const { rebind } = member, ran = member.selected.filter(h => h.state === 'succeeded'), left = member.selected.filter(h => h.state !== 'succeeded');
  const dropped = left.filter(h => !picked.some(p => p.workflow === h.workflow)).map(h => ({ ...h, state: 'skipped', reason: h.check ? '候选变了，已重新签署' : '绑定变化后重签时没有勾选' }));
  const payload = { deliveryId: runId, revision: ledger.revision, member: member.id, mergeOid: member.merge.oid, optionsDigest: rebind.optionsDigest, selected: picked };
  ledger.approvals.push({ kind: 'hooks', revision: ledger.revision, stage: member.stage, payload, payloadDigest: digestOf(payload), at: now(), ...origin && { origin } });
  Object.assign(member, { offered: rebind.offered, optionsDigest: rebind.optionsDigest, selected: [...ran, ...dropped, ...picked.map(hook => ({ ...hook, state: 'pending' }))] });
  delete member.rebind;
  ledger.state = 'approved';
  save(ledger);
  output('feedback', '');
  output('route', 'next');
}

if (action === 'acceptance-cancel' && !existsSync(ledgerPath)) process.exit(0);
const ledger = load();
// 回收请求和本轮决定一起保存。段内清理完成后才出普通卡或退回登记。
const afterCleanup = resume => { const route = cleanupRoute(ledger, resume); save(ledger); return route; };
const finish = route => output('route', afterCleanup(route));
const backToCollect = () => afterCleanup('collect');
// 批准退回、重跑门禁或签署作废时，保留已合并成员的签署，收回本轮再回到登记。
const abandonRound = () => {
  const merged = new Set(ledger.members.filter(member => member.merge).map(member => member.approvalDigest));
  ledger.approvals = ledger.approvals.filter(approval => approval.kind !== 'stage' || merged.has(approval.payloadDigest));
  for (const member of ledger.members) if (!member.merge) member.acceptance = null;
  delete ledger.acceptance;
  return backToCollect();
};
// 登记的成员全部合并，挂点与发布回执也都做完：长程模式回去刷新环境、接着登记下一波，否则整条交付完成。
const waveDone = () => {
  if (!ledger.continuous) { ledger.state = 'done'; finish('done'); return; }
  ledger.state = 'collecting';
  if (ledger.development) ledger.development.scope = [];
  tell('本波已全部合并，合并后流程与发布回执也已收尾。还有改动就接着登记下一波（环境开发先核对本次范围），全部做完选「完成长程交付」。');
  finish('discover');
};
const cursorMember = () => ledger.members[ledger.cursor];
const firstPending = member => member.selected?.find(hook => hook.state === 'pending');
const bindingConflict = ({ called, error }) => !called.length && /binding_conflict|的加入者已经变了/.test(error);
const failedHook = member => member.selected.find(hook => hook.state === 'failed');

switch (action) {
  case 'init':
    if (env.MODE && !ledger.development) ledger.development = development(env);
    ledger.continuous = env.CONTINUOUS === 'true';
    save(ledger);
    output('preauthFields', JSON.stringify(preauthFields));
    output('title', env.TITLE);
    output('goal', env.GOAL);
    break;
  // 环境会话：严格校验工作区的改动清单，只收 v2；不合规范直接失败，不当作没有改动。
  case 'environment': {
    const { snapshot, error } = await readSnapshot(env.SNAPSHOT);
    if (error) stop(error);
    // 旧冻结环境的台账按项目认成员，没有仓实例，接不上工作区的清单。
    if (ledger.checkoutId) stop(`台账来自旧冻结环境 ${ledger.checkoutId}，不能接着用工作区 ${snapshot.workspaceId} 的清单：请重新发起交付`);
    const moved = ledger.workspaceId && movedWorkspace(ledger, snapshot);
    if (moved) stop(moved);
    scanBaseline(ledger.development, snapshot, ledger.members.filter(member => member.merge));
    Object.assign(ledger, { workspaceId: snapshot.workspaceId, environmentId: snapshot.environmentId });
    save(ledger);
    writeFileSync(environmentPath, JSON.stringify({ mode: 'environment', snapshot }));
    break;
  }
  // session-environment-changes 失败：只有宿主明确说会话没有工作区、且本交付从没在环境模式下时，才降级为多仓收集（仍只收 memberReady v1）；
  // 清单读不到、越权、或问不清原因时一律阻断，把宿主的原话交给主 Agent，只能重新扫描或放弃。
  case 'plain': {
    const { error } = lastFailure('discover');
    if (!ledger.development && !ledger.workspaceId && !ledger.checkoutId && withoutWorkspace(error)) {
      ledger.ownProjectId ??= self('run', { run: runId }).project;
      save(ledger);
      writeFileSync(environmentPath, JSON.stringify({ mode: 'plain', snapshot: null }));
    } else writeFileSync(environmentPath, JSON.stringify({ mode: 'failed', error: error || '读不到「读取环境改动」失败的原因，不能确认会话没有工作区' }));
    break;
  }
  case 'context':
    output('text', contextText(ledger));
    output('hasEnvironment', String(environment().mode === 'environment'));
    output('mergePolicy', String(policyReady()));
    break;
  case 'register': {
    const { choice, note = '', options } = response(), found = environment();
    if (choice === 'stop') {
      ledger.state = 'stopped';
      const route = afterCleanup('stop');
      output('route', route);
      // 要先回收验收环境的，由 acceptance-cleanup 补记。
      if (route === 'stop') output('unlogged', unloggedText(ledger));
      break;
    }
    if (choice === 'rescan') { output('route', 'discover'); break; }
    if (found.mode === 'failed') { tell(`读取环境改动失败，不能登记也不能结束为无待交付成员：${found.error}\n排查后选「重新扫描」或「放弃」。`); output('route', 'collect'); break; }
    if (choice === 'scope') {
      const problem = ledger.development && found.snapshot ? selectScope(ledger.development, found.snapshot.members, note) : '手动交付请直接登记成员';
      if (!problem) save(ledger);
      tell(problem || '范围已核对，请按本次清单交接。');
      output('route', 'collect');
      break;
    }
    const pending = (found.snapshot?.members ?? []).filter(m => m.delivery.state === 'ready' || m.delivery.state === 'blocked');
    if (choice === 'complete') {
      const unfinished = ledger.members.filter(m => !m.merge || m.status !== 'done'), release = ledger.stages[owed(ledger)];
      const left = !ledger.continuous ? ['这次交付没有开长程模式，登记的成员做完会自动收尾'] : [
        unfinished.length && `还没合并或没收尾的成员：${unfinished.map(m => `${m.name} ${m.ready.pr.url}`).join('、')}`,
        release && `还没核验的依赖发布：${release.after.map(a => `${a.package}@${a.version}`).join('、')}`,
        pending.length && `环境里还有待交付或被阻塞的改动：${pending.map(m => `${m.mount}${m.delivery.state === 'blocked' ? `（${m.delivery.reasons.join('、')}）` : ` ${m.head}`}`).join('、')}`,
      ].filter(Boolean);
      if (left.length) { tell(`不能完成长程交付：${left.join('；')}。`); output('route', 'collect'); break; }
      ledger.state = ledger.members.length ? 'done' : 'empty';
      save(ledger);
      if (ledger.members.length) finish('done'); else output('route', 'none');
      break;
    }
    if (choice === 'none') {
      if (ledger.members.length || pending.length) { tell('还有已登记成员或环境里有待交付、被阻塞的改动，不能按「无待交付成员」结束。'); output('route', 'collect'); break; }
      ledger.state = 'empty';
      save(ledger);
      output('route', 'none');
      break;
    }
    const fail = text => { tell(`登记没有通过：${text}`); output('route', 'collect'); process.exit(0); };
    const parsed = parseRegistration(note);
    if (parsed.error) fail(parsed.error);
    const protectedCategories = PROTECTED_CATEGORIES.filter(id => options?.[id] === true || parsed.reported.includes(id));
    if (options?.noProtectedChanges === true && protectedCategories.length) fail(`noProtectedChanges（已排除须本人批准的改动）与报备的受保护类别（${categoryNames(protectedCategories)}）互斥：有受保护改动就不要勾 noProtectedChanges，只勾实际涉及的类别`);
    const kept = ledger.members.filter(member => member.merge), stale = ledger.members.filter(member => !member.merge && member.invalidated);
    const listed = parsed.stages.flatMap(stage => stage.members), allowed = allowedProjects(found), fresh = new Map();
    const uncovered = stale.filter(member => !listed.includes(member.id));
    if (uncovered.length) fail(`须重新登记全部剩余未合并成员，缺 ${uncovered.map(m => m.id).join('、')}`);
    for (const id of listed) {
      if (kept.some(member => member.id === id)) fail(`${id} 已合并`);
      const record = self('run', { run: id });
      if (record.found === false) fail(`没有运行 ${id}：核对成员运行 ID 后重新登记`);
      const read = readyOf(record, { runId: id, deliveryId: runId, allowed });
      if (read.error) fail(read.error);
      const { ready, finishedAt } = read, old = stale.find(member => member.id === id)?.invalidated, guard = ledger.releaseGuards?.[id];
      // 作废过的成员只收更新的门禁代次：同一份 (runId, attempt) 的旧凭据不收。
      if (old && !(ready.attempt > old.attempt)) fail(`${id} 仍是作废的旧凭据（attempt ${ready.attempt}、head ${ready.head}，${old.reason === 'release' ? '依赖发布后' : '退回后'}须重跑门禁交出 attempt 大于 ${old.attempt} 的新版本）`);
      // 依赖发布后（约束按成员运行 ID 记在台账上直到它合并：暂不合并、验收退回、中途不登记再加回都不丢，多次发布前的 head 全都记着）：
      // 要换了 head（更新了 pin 的新提交），交出它的门禁也要在最近一次发布回执之后完成；发布前的 head 重跑门禁、等发布前就拿到的门禁代次都不算。
      if (guard?.froms.includes(ready.head)) fail(`${id} 仍是依赖发布前的 head ${ready.head}：更新 pin 提交新 head 后重跑门禁再登记`);
      if (guard && !(finishedAt && Date.parse(finishedAt) > Date.parse(guard.receiptAt))) fail(`${id} 的门禁在依赖发布回执（${guard.receiptAt}）之前就完成了（${finishedAt ?? '读不到完成时刻'}）：更新 pin 后重跑门禁再登记`);
      const taken = followers(ready);
      if (taken.length) fail(`${ready.pr.url} 已被进行中的 pull-request 运行接管：${links(taken)}（流程不会取消它）`);
      const pr = viewPr(ready.pr.url), drift = prDrift(pr, ready);
      if (drift.length) fail(`${id} 的 PR ${ready.pr.url} 与 memberReady 不符：${drift.join('；')}`);
      // 外部已开自动合并或已入队：GitHub 随时可能合并它，不是本交付签署后才合的，不收。
      if (queued(pr)) fail(`${id} 的 PR ${ready.pr.url} 已开启自动合并或已在合并队列中，请先在 GitHub 取消后再登记`);
      const { member: mapped, error: unclear } = memberOf(found.snapshot?.members ?? [], ready, record.spec.inputs);
      if (unclear) fail(`${id}：${unclear}`);
      if (ledger.development) {
        const problem = handoffProblem(ledger.development, mapped, ready, record.spec.inputs);
        if (problem) fail(problem);
      }
      fresh.set(id, { id, instanceId: mapped?.instanceId ?? null, mount: mapped?.mount ?? null, stage: null, name: mapped ? shortMount(found.snapshot.members, mapped) : ready.repo.split('/').at(-1), ready, status: 'registered', offered: null, optionsDigest: null,
        signed: null, draft: null, selected: null, phase: null, merge: null, acceptance: null });
    }
    // 有已合并成员的阶段保留身份与 after 归属：它原来的成员重新登记时回到同一阶段；其余按登记的阶段接在后面。
    const homeOf = id => ledger.stages.find(stage => stage.members.includes(id) && stage.members.some(m => kept.some(k => k.id === m)));
    const stages = ledger.stages.filter(stage => stage.members.some(id => kept.some(k => k.id === id)))
      .map(stage => ({ ...stage, members: stage.members.filter(id => kept.some(k => k.id === id) || listed.includes(id)) }));
    parsed.stages.forEach((stage, index) => {
      const members = stage.members.filter(id => !homeOf(id));
      for (const a of stage.after.filter(a => homeOf(a.member))) {
        const home = stages.find(s => s.id === homeOf(a.member).id), at = home.after.findIndex(b => sameReceipt(b, a));
        // 已在的声明还没收到回执时按这次登记的更新（如更正 workflow）；收到了回执的不动。
        if (at < 0) home.after.push(a);
        else if (!home.receipts.some(r => sameReceipt(a, r))) home.after[at] = a;
      }
      if (members.length) stages.push({ id: `${ledger.revision + 1}.${index}`, members, after: stage.after.filter(a => members.includes(a.member)), receipts: [] });
    });
    const members = stages.flatMap((stage, index) => stage.members.map(id => Object.assign(kept.find(k => k.id === id) ?? fresh.get(id), { stage: index })));
    for (const [index, stage] of stages.entries()) {
      const own = members.filter(m => m.stage === index);
      const pr = own.find((m, i) => own.findIndex(o => o.ready.pr.url.toLowerCase() === m.ready.pr.url.toLowerCase()) !== i);
      if (pr) fail(`PR ${pr.ready.pr.url} 重复登记`);
      const project = own.find((m, i) => own.findIndex(o => o.ready.projectId === m.ready.projectId) !== i);
      if (project) fail(`阶段 ${index + 1} 里项目 ${project.ready.projectId} 有两条 PR：同仓第二条请排入下一阶段`);
      if (stage.after.some(a => !stage.members.includes(a.member))) fail(`阶段 ${index + 1} 的 after 指向不在本阶段的成员`);
    }
    const urls = members.map(m => m.ready.pr.url.toLowerCase());
    if (new Set(urls).size !== urls.length) fail('同一条 PR 登记了两次');
    // 环境模式：最新快照里还有被阻塞的仓，或有改动的仓没登记进任何阶段，都不能签署。
    if (found.mode === 'environment') {
      const blocked = found.snapshot.members.filter(m => m.delivery.state === 'blocked');
      if (blocked.length) fail(`环境里还有被阻塞的仓：${blocked.map(m => `${m.mount}（${m.delivery.reasons.join('、')}）`).join('、')}。处理后选「重新扫描」`);
      // 已合并的成员只在它的 head 或合并提交就是盘面上的 head 时才算覆盖；盘面又有了新 head 就要为它登记未合并的新凭据。
      // 未合并的成员（simple 与 develop 都一样）head 要就是盘面上的 head：冻结工作树的提交不被别的 head 的凭据静默顶掉。
      // 使用独立分支的 develop 成员只在冻结工作树没有改动（不是 ready）时按自己的 PR 登记。
      const covers = (member, m) => member.instanceId === m.instanceId && (member.ready.head === m.head || member.merge?.oid === m.head);
      const mismatches = found.snapshot.members.filter(m => m.delivery.state === 'ready').flatMap(m => members.filter(member => !member.merge && member.ready.source === 'develop'
        && member.instanceId === m.instanceId && member.ready.head !== m.head).map(member => `${m.mount} 有冻结工作树提交 ${m.head}，登记的 develop 成员 ${member.id} 的 head 是 ${member.ready.head}`));
      if (mismatches.length) fail(`${mismatches.join('；')}。要交付冻结工作树的提交，请推送它并按 simple 交接（handoffHead 是这个提交）；要改走独立 develop 分支，请确认这些改动已进入那条 PR，清理或同步工作树后选「重新扫描」`);
      const missing = found.snapshot.members.filter(m => m.delivery.state === 'ready' && !members.some(member => covers(member, m)));
      if (missing.length) fail(`有改动的仓没有登记进任何阶段（已合并的旧记录、停在别的 head 的凭据都不覆盖盘面的 head）：${missing.map(m => `${m.mount} ${m.head}`).join('、')}`);
    }
    // 核对覆盖这次登记的全部成员。重新登记时不继承前一版的勾选。
    Object.assign(ledger, { noProtectedChanges: options?.noProtectedChanges === true, protectedCategories, revision: ledger.revision + 1, cursor: members.findIndex(m => !m.merge), state: 'signing', stages, members, optionMap: {}, inputMap: {} });
    save(ledger);
    tell('');
    output('route', env.DEVICES === 'true' ? 'acceptance' : 'sign');
    break;
  }
  // 设备验收按当前阶段：列出这一阶段要验收的「仓库 提交」。
  case 'acceptance-heads':
    output('text', pendingIn(ledger, stageOf(ledger)).map(([m]) => `${m.ready.repo} ${m.ready.head}`).join('\n'));
    break;
  case 'acceptance-prepare':
  case 'acceptance-up': {
    const members = pendingIn(ledger, stageOf(ledger)).map(([m]) => ({ run: m.id, repo: m.ready.repo, commit: m.ready.head }));
    if (action === 'acceptance-prepare') await prepareRound(ledger, members, stageEntry(ledger).id);
    else await installRound(ledger, members, stageEntry(ledger).id);
    save(ledger);
    break;
  }
  case 'acceptance-cancel':
  case 'acceptance-failed':
    if (!await cleanupInterrupted(ledger, action)) break;
    delete ledger.acceptance;
    if (action === 'acceptance-failed') tell('构造式安装失败，请核对计划、冻结提交与 CLI 回执。' + cleanupText(ledger));
    save(ledger);
    break;

  // 两个入口共用清单解析。安装行须与当前阶段成员的仓库和 head 一致，核对失败不修改台账。
  case 'preview': {
    const { choice, note = '' } = response(), current = pendingIn(ledger, stageOf(ledger)).map(([m]) => m);
    if (choice === 'back') {
      if (!note.trim()) { output('feedback', '回到登记必须在备注中写原因。'); output('route', 'preview'); break; }
      tell(`安装预览版需处理：\n${note}`);
      output('feedback', '');
      output('route', backToCollect());
      break;
    }
    const again = text => { output('feedback', text); output('route', 'preview'); process.exit(0); };
    const parsed = parseInstallNote(note, { mode: choice === 'manifest' ? 'manifest' : 'plain' });
    if (parsed.error) again(`备注没有通过：${parsed.error}。「提交验收清单」的 JSON 写法见上面的说明；纯文本的「仓库 提交」请选「已装好」。`);
    if (parsed.constructed) {
      const error = constructedRepoError(current.map(m => m.ready.repo));
      if (error) again(error);
      for (const member of current) member.acceptance = null;
      delete ledger.acceptance;
      save(ledger);
      output('feedback', '');
      output('route', 'prepare');
      break;
    }
    const heads = [];
    for (const line of parsed.installedLines) {
      const [repo, head] = line.split(/\s+/);
      const member = current.find(m => m.ready.repo.toLowerCase() === repo?.toLowerCase() && m.ready.head === head);
      if (!member) again(`「${line}」不是当前阶段成员的仓库与 head：每行写「仓库 提交」，如 ${current[0]?.ready.repo ?? 'github.com/owner/repo'} <40 位 head>。`);
      heads.push([member, head]);
    }
    if (!heads.length) again('「已装好」备注每行写「仓库 提交」（验收清单写在 installed 里），列出这次验收装的各仓 head。');
    const frozen = stageHeads(ledger);
    for (const member of current) member.acceptance = null;
    ledger.acceptance = { ...initAcceptance({ heads: frozen, installedText: parsed.installedText, items: parsed.items }), stage: stageEntry(ledger).id,
      installed: heads.map(([member, head]) => ({ run: member.id, repo: member.ready.repo, commit: head })) };
    output('feedback', '');
    output('route', afterCleanup('device'));
    break;
  }
  // 每次只展示当前端的标题、安装版本和指引。
  case 'device-card': {
    const state = ledger.acceptance, card = currentAcceptanceCard(state);
    output('index', cardKey(state));
    output('heading', card.heading);
    output('installed', state.installedText.trim());
    output('guide', card.guide);
    break;
  }
  // 任一端不通过即停止出卡，清空该阶段的验收签署，回收后退回登记。
  // 每端都给了结论就记下签署：各成员验收的 head 与冻结的 heads（passed）。CARD 是答的那张卡的序号：已记过（落盘后中断的重放）就照记下的结论走，不行的照样先接着回收。
  case 'device': {
    const { choice, note = '', attachments = [] } = response(), state = ledger.acceptance;
    if (env.CARD !== cardKey(state)) { output('feedback', ''); output('route', state.outcome === 'returned' ? backToCollect() : state.outcome ?? 'next'); break; }
    const { state: next, route } = applyAcceptanceVerdict(state, { choice, note });
    ledger.acceptance = next;
    if (route === 'return') {
      for (const [member] of pendingIn(ledger, stageOf(ledger))) member.acceptance = null;
      const files = attachments.length ? `附件：\n${attachments.map(path => `- ${path}`).join('\n')}` : '';
      const body = [note.trim() && note, files].filter(Boolean).join('\n');
      tell(`设备验收不通过（${next.verdicts[0].target}）${body ? `：\n${body}` : '。'}`);
    }
    if (route === 'passed') {
      next.signedAt = now();
      for (const { run, commit } of next.installed) byId(ledger, run).acceptance = { head: commit, stage: next.stage, at: next.signedAt };
    }
    save(ledger);
    output('feedback', '');
    output('route', route === 'return' ? backToCollect() : route);
    break;
  }
  // 签署：本阶段每个待签成员按顺序交给 hook-joiners（仓实例或项目、head、挂点 merged），记下 optionsDigest 与候选项。
  // 非环境会话里非发起项目的成员不列（宿主不许），记为没有合并后流程。
  case 'sign-next': {
    if (ledger.state !== 'signing') { tell('台账不在签署阶段：请重新登记成员并签署。'); output('route', ledger.constructed ? abandonRound() : 'collect'); break; }
    let next;
    while ((next = pendingIn(ledger, stageOf(ledger)).find(([member]) => member.signed !== ledger.revision || member.offered === null)) && hooksSkipped(ledger, next[0])) {
      Object.assign(next[0], { offered: [], optionsDigest: null, signed: ledger.revision, draft: null });
    }
    save(ledger);
    output('route', next ? 'joiners' : 'card');
    if (next) { output('member', next[0].id); for (const [name, value] of Object.entries(repositoryOf(next[0]))) output(name, value); output('commit', next[0].ready.head); }
    break;
  }
  // 按 sign-next 给出的成员落盘：同一输入重放只覆盖这个成员，不写到下一个待签成员。
  case 'sign-record': {
    const member = pendingIn(ledger, stageOf(ledger)).map(([m]) => m).find(m => m.id === env.MEMBER);
    if (!member) stop(`${env.MEMBER} 不是本阶段待签的成员`);
    const offered = JSON.parse(env.LIST || '[]');
    if (!Array.isArray(offered) || !/^sha256:[0-9a-f]{64}$/.test(env.DIGEST ?? '')) stop(`hook-joiners 没有给出合法的 list 与 optionsDigest：${env.DIGEST}`);
    Object.assign(member, { offered, optionsDigest: env.DIGEST, signed: ledger.revision, draft: null });
    save(ledger);
    break;
  }
  // 有授权来历（预授权或合并策略）且条件都满足时去自动签署（auto），不出卡，勾选项多少都一样；不满足就照常出卡，最上面写明原因（清单卡由 configure-next 写，先记在阶段上）。
  // 单张批准卡：本阶段总勾选项不超过 12 个就直接放进卡里；超过时先分页配置（每页最多 12 项），再在卡上展示冻结的清单。
  case 'sign-card': {
    const { options, optionMap, inputMap } = cardOptions(ledger, stageIndexes(ledger));
    Object.assign(ledger, { optionMap, inputMap });
    const { origin, notice } = autoSigning(ledger), many = !origin && tooMany(ledger, options);
    if (many) Object.assign(stageEntry(ledger), { pages: {}, notice });
    save(ledger);
    output('body', withNotice(notice, cardBody(ledger)));
    if (origin || many) { output('options', '[]'); output('route', origin ? 'auto' : 'configure'); }
    else { await outputOptions([...options, ...confirmOptions(ledger)]); output('route', 'approve'); }
    break;
  }
  // 自动签署：按这一刻的预授权与合并策略再判一次，不满足（授权来历已经没了也算）就把这次签署交给用户的原因记在阶段上（handedBack）、交回整理批准卡直接出卡，免得读取时好时坏来回转；满足就写下与用户批准同形的签署，合并后流程取默认勾选的。
  case 'auto-approval': {
    const { picked, origin, reason, lost } = autoSigning(ledger), stage = stageOf(ledger);
    if (ledger.state === 'approved' && alreadySigned(ledger, stage, picked, false)) { output('route', 'merge'); break; }
    if (origin) recordSignature(ledger, stage, picked, false, origin);
    else { stageEntry(ledger).handedBack = { revision: ledger.revision, attempt: env.RUN_ATTEMPT, reason: reason || lost }; save(ledger); }
    output('route', origin ? 'merge' : 'sign');
    break;
  }
  case 'configure-next': {
    const ids = Object.keys(ledger.optionMap), stage = stageEntry(ledger), k = openPage(ids, stage.pages);
    if (k < 0) {
      const drafts = fromPages(stage.pages);
      for (const [member] of pendingIn(ledger, stageOf(ledger))) member.draft = drafts[member.id] ?? [];
      save(ledger);
      await outputOptions(confirmOptions(ledger));
      output('route', 'card');
      output('body', withNotice(stage.notice, cardBody(ledger, true)));
      break;
    }
    const page = pageIds(ids, k);
    await outputOptions(cardOptions(ledger, stageIndexes(ledger)).options.filter(option => page.includes(option.id)));
    output('route', 'configure');
    output('page', String(k));
    output('body', `配置本阶段合并后要运行的流程（${pageBody(ids, k)}，每项前缀 [序号] 是本阶段成员的编号）：勾上的每个文字都必填。都配完后在一张卡上统一批准。`);
    break;
  }
  // 配置页的答复：页号由准备这一页的步骤给出，按页号覆盖写入；重放同一页得到同样的去向，不会吃掉还没看的下一页。
  case 'configure-result': {
    const k = Number(env.PAGE), page = pageIds(Object.keys(ledger.optionMap), k);
    const { picked, missing } = decodeAnswer(ledger, response(), only(ledger.optionMap, page), ledger.inputMap);
    if (missing.length) { output('feedback', `勾上的流程缺少文字：${missing.join('；')}。请补上或取消勾选。`); output('route', 'configure'); break; }
    stageEntry(ledger).pages[k] = picked;
    save(ledger);
    output('feedback', '');
    output('route', 'next');
    break;
  }
  // 批准：签署内容（规范化 payload 与摘要）写进台账；缺必填文字退回重签，批准后不补字。
  case 'approval': {
    const answer = response(), stage = stageOf(ledger), list = env.MODE === 'list';
    // 确认项不是合并后流程：解码勾选前先剔除。
    const { [CONFIRM]: confirmed = false, ...ticked } = answer.options ?? {}, hooksAnswer = { ...answer, options: ticked };
    output('feedback', '');
    // 批准已落盘、出口还没记下就中断后重放同一张卡：本阶段最新的签署正是这次答复的内容，照原出口去合并，不重复记批准。
    if (answer.choice === 'approve' && ledger.state === 'approved' && stage !== null) {
      const picked = list ? fromPages(ledger.stages[stage].pages) : decodeAnswer(ledger, hooksAnswer, ledger.optionMap, ledger.inputMap).picked;
      // 用这次答复的确认项重建：全部跳过却没勾确认的答复对不上已确认的签署，不放行。
      if (alreadySigned(ledger, stage, picked, confirmed)) { output('route', 'merge'); break; }
    }
    if (ledger.state !== 'signing') { tell('台账不在签署阶段：请重新登记成员并签署。'); output('route', ledger.constructed ? abandonRound() : 'collect'); break; }
    if (answer.choice === 'stop') {
      ledger.deferred = { attempt: env.RUN_ATTEMPT ?? '', preauthAttempt: env.PREAUTH_ATTEMPT ?? '' };
      tell(String(answer.note ?? '').trim() ? `用户选了暂不合并：\n${answer.note}` : '用户选了暂不合并。');
      output('route', abandonRound());
      break;
    }
    if (answer.choice === 'revise') { ledger.stages[stage].pages = {}; save(ledger); output('route', 'configure'); break; }
    // 「批准合并」即合并：本轮设备验收全部跳过（0 端实测）时须勾上确认项，否则不批准、打回批准卡（清单卡经 configure 回到它）。
    const acceptance = acceptanceSummary(ledger);
    if (ledger.constructed && !acceptance) { tell('验收阶段或提交已变，请重新登记。'); output('route', abandonRound()); break; }
    const refusal = acceptance && validateApprovalWithAcceptance({ acceptanceSummary: acceptance, choice: 'merge', options: answer.options ?? {} });
    if (refusal) { output('feedback', `${refusal}。本次没有批准。`); output('route', list ? 'configure' : 'approve'); break; }
    let picked;
    if (list) {
      if (openPage(Object.keys(ledger.optionMap), ledger.stages[stage].pages) >= 0) { output('route', 'configure'); break; }
      picked = fromPages(ledger.stages[stage].pages);
    } else {
      const decoded = decodeAnswer(ledger, hooksAnswer, ledger.optionMap, ledger.inputMap);
      if (decoded.missing.length) { output('feedback', `勾选的合并后动作缺少文字：${decoded.missing.join('；')}。本次没有批准，请补上或取消勾选后重新签署。`); output('route', 'approve'); break; }
      picked = decoded.picked;
    }
    recordSignature(ledger, stage, picked, confirmed, answeredBy(answer));
    output('route', 'merge');
    break;
  }
  // 逐仓串行合并 cursor 指的成员：实时重验，写 intent 落盘，按签署的 head 合并，再核实 MERGED 与合并提交。
  case 'merge': {
    // 先收尾更早的成员：已合并却还停在旧版确认卡（merge.hold）、或合并后流程没做完的，把 cursor 钉回它，绝不越过它合并后面的成员。
    const unsettled = ledger.members.findIndex(m => m.merge && m.status !== 'done');
    if (unsettled >= 0 && unsettled !== ledger.cursor) { ledger.cursor = unsettled; save(ledger); }
    const member = cursorMember();
    if (member?.merge) { if (member.merge.hold) hold(ledger, heldText(member)); else output('route', 'hooks'); break; }
    // 本交付已写 merging（或记下入队）：先按实时 PR 对账，再看台账状态。入队已落盘（停在 reconcile）、出口还没记下就中断后重放，
    // 也照样停在对账，绝不退回收集丢掉入队的账。已合并就严格对账；还在队列里就停在对账（同一张没答复的对账卡沿用它的序号），绝不重发合并；
    // 曾入队现已出队（队列检查失败、被移出）或 PR 关了都没合并，明确交回收集；写了 merging 却从没入队的，已批准时照常复核合并。
    const live = member && (member.intent?.queued || member.phase === 'merging') ? viewPr(member.ready.pr.url) : null;
    if (live?.state === 'MERGED') { recordMerged(ledger, member, live); break; }
    if (live && queued(live)) {
      member.intent.queued = true;
      if (ledger.state === 'reconcile' && !ledger.reconciles?.[ledger.reconcileSeq]) {
        held = String(ledger.reconcileSeq);
        save(ledger); output('route', 'reconcile'); output('problem', queuedText(member));
      } else hold(ledger, queuedText(member));
      break;
    }
    if (live && member.intent?.queued) {
      recheck(ledger, `${member.name} 的 PR ${member.ready.pr.url} ${live.state === 'OPEN' ? '已出合并队列（队列检查失败或被移出）' : `已${live.state === 'CLOSED' ? '关闭' : `是 ${live.state}`}`}，没有合并。`);
      break;
    }
    const approval = member && ledger.state === 'approved' ? currentApproval(ledger, member.stage) : null;
    // 自动签署在原地续跑后仍有效；用户选过「暂不合并」，或按预授权签的读不到轮次（或早于出卡的轮次），就当作没签，不沿用它合并后面的仓。
    const by = automatic(approval), voided = `本阶段是按${by}自动签署的，这次签署作废：请重新登记剩余成员并签署。`;
    const deferred = by && deferral(ledger), stale = approval?.origin?.kind === PREAUTHORIZED && !(Number(env.RUN_ATTEMPT) >= Number(approval.origin.attempt));
    const unsigned = reason => { ledger.state = 'collecting'; tell(reason); output('route', abandonRound()); };
    if (!approval || stale || deferred) {
      unsigned(deferred ? `${deferred}。${voided}` : stale ? `本阶段是第 ${approval.origin.attempt} 轮按预授权自动签署的，现在是${env.RUN_ATTEMPT ? `第 ${env.RUN_ATTEMPT} 轮` : '读不到轮次的一轮'}，旧的预授权不再有效：请重新登记剩余成员并签署。`
        : '没有本阶段有效的签署：请重新登记成员并签署。');
      break;
    }
    if (owed(ledger) >= 0 && owed(ledger) < member.stage) { output('route', 'release'); break; }
    const { ready } = member, pr = live ?? viewPr(ready.pr.url);
    // 写 merging 后崩溃、或别处已合并：只对账，不重发合并。
    if (pr.state === 'MERGED') { recordMerged(ledger, member, pr); break; }
    // 走到这里本交付还没写 merging（写了的已按上面对账），PR 却已开了自动合并或在合并队列里（GitHub 外部受理的）：不写 merging、不发合并，交回收集。
    if (queued(pr)) {
      recheck(ledger, `${member.name} 的 PR ${ready.pr.url} 已在 GitHub 开启自动合并或已在合并队列中（不是本交付发起的）：请先在 GitHub 取消后重新登记。`);
      break;
    }
    const again = readyOf(self('run', { run: member.id }), { runId: member.id, deliveryId: runId, allowed: allowedProjects(environment()) });
    if (again.error || canonical(again.ready) !== canonical(ready)) { recheck(ledger, `${member.name}：成员凭据变了（${again.error ?? `现在交出的是 attempt ${again.ready.attempt}、head ${again.ready.head}`}）。`); break; }
    const taken = followers(ready);
    if (taken.length) stop(`PR ${ready.pr.url} 已被进行中的 pull-request 运行接管：${links(taken)}。先处理它（流程不会替你取消），再从这一步恢复。`);
    const drift = prDrift(pr, ready);
    if (drift.length || pr.mergeable === 'CONFLICTING') { recheck(ledger, `${member.name} 的 PR ${ready.pr.url} 与签署的不符：${[...drift, pr.mergeable === 'CONFLICTING' ? '与目标分支冲突' : ''].filter(Boolean).join('；')}。`); break; }
    // 自动签署后可能等了前面的仓很久。合并前先看合并策略现在还成不成立（按它签的才看），再重验本阶段剩余成员的评审与本人决定项，再读一次 GitHub 检查，读完再看策略有没有到期，不满足就当作没签。
    const byPolicy = approval.origin?.kind === MERGE_POLICY;
    const unchecked = by && (byPolicy && policyLapse(ledger, approval) || stageBlocks(ledger, member.stage, approval.origin).join('；') || checksBlock(member) || byPolicy && policyExpired());
    if (unchecked) { unsigned(`${unchecked}。${voided}`); break; }
    Object.assign(member, { phase: 'merging', intent: { head: ready.head, at: now() } });
    save(ledger);
    const done = spawnSync('gh', ['pr', 'merge', '-R', ready.repo, String(ready.pr.number), `--${ready.method}`, '--match-head-commit', ready.head], { encoding: 'utf8', env: ownEnv() });
    if (done.error) throw done.error;
    process.stdout.write(done.stdout);
    process.stderr.write(done.stderr);
    const after = viewPr(ready.pr.url);
    if (after.state === 'MERGED') { recordMerged(ledger, member, after); break; }
    // 受理了但还没合（合并队列、自动合并）：gh 退出码非零也一样（以实时 PR 为准），保留 merging 与凭据，停在对账等重查同一个 PR。
    if (queued(after)) { member.intent.queued = true; hold(ledger, queuedText(member)); break; }
    member.phase = null;
    recheck(ledger, `${member.name} 的 PR ${ready.pr.url} 没有合并（${after.state}${after.mergeable ? `，${after.mergeable}` : ''}）：${(done.stderr || done.stdout).trim().split('\n').at(-1) ?? ''}`);
    break;
  }
  case 'reconcile': {
    // 同一张对账卡（HOLD）的答复已有落盘的结论：照原样输出（落盘后中断的重放，不按已变的台账再判一次）。
    const done = env.HOLD && ledger.reconciles?.[env.HOLD];
    if (done) { for (const [name, value] of Object.entries(done)) write(name, value); process.exit(0); }
    if (env.HOLD) recording = {};
    // 停回对账的写明原因（problem），其余出口写空，对账任务就不会显示上次的原因。
    const { choice } = response(), member = cursorMember();
    if (choice === 'collect') {
      // 已入队（或写了 merging）的成员先看实时 PR：期间合了就照常记账，还在队列里不退回（GitHub 随时可能合并它），确认出队才退回。
      // 已因合并后与批准记录不符（mismatch）停在卡上的，直接退回，不再查一遍又停回来。
      if (!member.merge && !member.intent?.mismatch && (member.intent?.queued || member.phase === 'merging')) {
        const pr = viewPr(member.ready.pr.url);
        if (pr.state === 'MERGED') { recordMerged(ledger, member, pr); if (ledger.state !== 'reconcile') output('problem', ''); break; }
        if (queued(pr)) {
          member.intent.queued = true;
          hold(ledger, `${member.name} 的 PR ${member.ready.pr.url} 仍在合并队列里（或自动合并仍开着），现在退回 GitHub 仍可能合并它，所以没有退回。`
            + '先在 GitHub 把它移出合并队列或关闭自动合并，再点「退回登记，重跑检查」；或等它合并后点「再查一次」继续。流程不会重复发起合并。');
          break;
        }
      }
      output('problem', '');
      recheck(ledger, `${member.name} 的 PR ${member.ready.pr.url} 在确认卡上选了「退回登记，重跑检查」，本轮合并已中止。`);
      break;
    }
    output('problem', '');
    // 旧版运行遗留的 merge.hold：点「再查一次」即放行，记下确认了什么。
    const { merge } = member;
    if (merge?.hold) { merge.confirmed = { problem: merge.hold, at: now() }; delete merge.hold; }
    ledger.state = 'approved';
    save(ledger);
    output('route', 'merge');
    break;
  }
  // cursor 成员已合并：逐项运行它批准的合并后流程（跳过已成功的）；做完前进到下一仓，或收尾本阶段。
  case 'hook-next': {
    // 合并回执已落盘，最后一个成员确认合并后就收本阶段，不等挂点或发布。
    const stageId = ledger.constructed?.stageId;
    if (stageId && !ledger.members.some(m => ledger.stages[m.stage].id === stageId && !m.merge)) {
      await closeRound(ledger);
      save(ledger);
    }
    // 阶段收尾已落盘后重放：欠着发布回执就仍去等发布；已进入下一阶段签署就仍去签署，不按越过的 cursor 误判。
    if (owed(ledger) >= 0) { ledger.state = 'releasing'; save(ledger); output('route', 'release'); break; }
    const member = cursorMember();
    if (ledger.state === 'signing' && member && !member.merge) { output('route', env.DEVICES === 'true' ? 'acceptance' : 'sign'); break; }
    if (!member) { waveDone(); break; }
    if (!member.merge || member.merge.hold) { output('route', 'merge'); break; }
    // 已合并（旧版遗留的 merge.hold 须先在确认卡放行）：先请宿主快进这个成员的本机托管克隆，每个成员一次。结果只记进台账与交付结果，跳过、失败都不影响合并与之后的步骤。
    // 非环境会话里宿主只许发起项目，别的项目不请求，记为跳过（同合并后流程）。
    if (!member.localSync && hooksSkipped(ledger, member)) { member.localSync = { result: 'skipped', reason: '非环境会话不同步非发起项目的本机托管克隆', at: now() }; save(ledger); }
    if (!member.localSync) {
      output('route', 'sync');
      output('member', member.id);
      for (const [name, value] of Object.entries(repositoryOf(member))) output(name, value);
      output('branch', member.merge.baseRef);
      output('commit', member.merge.oid);
      output('repo', member.ready.repo);
      break;
    }
    if (automatic(signatureOf(ledger, member)) && !member.selected.length && member.optionsDigest) member.selected.push({ workflow: CHECK, inputs: {}, check: true, state: 'pending' });
    const hook = firstPending(member);
    if (hook) {
      // 这一项正要交给 run-workflows：记下它，失败时认得出是哪一项。
      hook.running = true;
      save(ledger);
      output('route', 'run');
      output('member', member.id);
      output('hook', hook.workflow);
      for (const [name, value] of Object.entries(repositoryOf(member))) output(name, value);
      output('commit', member.merge.oid);
      output('only', JSON.stringify(hook.check ? [] : [hook.workflow]));
      output('expected', member.optionsDigest);
      output('inputs', JSON.stringify(hook.inputs ?? {}));
      break;
    }
    member.status = 'done';
    ledger.cursor += 1;
    const next = cursorMember(), stage = ledger.stages[member.stage];
    if (next && next.stage === member.stage) { save(ledger); output('route', 'merge'); break; }
    if (!receiptsDone(stage)) { ledger.state = 'releasing'; save(ledger); output('route', 'release'); break; }
    if (!next) { waveDone(); break; }
    ledger.state = 'signing';
    save(ledger);
    // 开了设备验收：下一阶段先验收再签署。
    output('route', env.DEVICES === 'true' ? 'acceptance' : 'sign');
    break;
  }
  // fast-forward-repo 的结果记到 hook-next 给出的成员；从错误边界来的（没有 RESULT）记为 failed，原因取节点历史里的原始错误。
  case 'sync-done': {
    const member = byId(ledger, env.MEMBER);
    if (!member?.merge) stop(`台账里没有已合并的成员 ${env.MEMBER}`);
    member.localSync = env.RESULT ? { result: env.RESULT, reason: env.REASON ?? '', before: env.BEFORE ?? '', after: env.AFTER ?? '', at: now() }
      : { result: 'failed', reason: `同步这一步出错：${lastFailure(member.instanceId ? 'sync-instance' : 'sync-local').error || '读不到原因'}`, at: now() };
    save(ledger);
    break;
  }
  // 按 hook-next 给出的 (成员, 挂点) 记成功：同一输入重放只覆盖这一项，不写到下一个还没运行的挂点。
  case 'hook-done': {
    const hook = byId(ledger, env.MEMBER)?.selected?.find(h => h.workflow === env.HOOK);
    if (!hook) stop(`台账里没有 ${env.MEMBER} 的合并后流程 ${env.HOOK}`);
    delete hook.running;
    Object.assign(hook, { state: 'succeeded', runs: JSON.parse(env.RUNS || '[]'), at: now() });
    save(ledger);
    break;
  }
  // run-workflows 失败：先从节点历史读出这一次的原始错误与子运行写进台账；只有没起子运行、错误明确是 binding_conflict 时才去重列选项。
  case 'hook-error': {
    // 同一次失败（同一个 executionId）已入账就原样复用；否则记到正在运行的那一项。两样都认不出就不改台账，交主 Agent 人工恢复。
    const member = cursorMember(), { executionId, error, called } = lastFailure(member?.instanceId ? 'run-instance-hook' : 'run-hook');
    let hook = executionId && member.selected.find(h => h.lastErrorExecution === executionId);
    if (!hook) {
      hook = member.selected.find(h => h.running);
      if (!hook) {
        output('route', 'failed');
        output('body', `**${member.name}**（已合并为 ${member.merge.oid}）的合并后流程失败，但认不出是哪一项（节点历史${executionId ? `的实例 ${executionId} 没有对应` : '读不到 executionId'}，也没有正在运行的挂点），台账没有改动：请在 coda://workflow-runs/${runId} 查看后重跑或跳过；不会重新合并。\n${RECOVER}`);
        break;
      }
      delete hook.running;
      Object.assign(hook, { state: 'failed', error: error || '读不到失败原因', run: called[0]?.run ?? null, called, lastErrorExecution: executionId, at: now() });
      // 确认过绑定冲突就一直记着，重跑后换成别的失败也算：直到用户重签（换成新的条目），或它起了子运行（宿主核对过候选没变）。
      hook.conflict = !called.length && (hook.conflict === true || bindingConflict(hook));
      save(ledger);
    }
    output('route', bindingConflict(hook) ? 'rebind' : 'failed');
    output('body', `**${member.name}**（已合并为 ${member.merge.oid}）的合并后流程 ${hook.workflow} 失败：${hook.error}${hook.run ? `\n子运行：coda://workflow-runs/${hook.run}` : ''}\n${hook.conflict ? `${CONFLICT}不会重新合并。`
      : '可以重跑这一项，或跳过（写明原因）；不会重新合并。\n' + RECOVER}`);
    break;
  }
  // binding_conflict：在真实合并提交上重列的选项摘要与签署的不同，只重签未执行的合并后动作（分页，每页最多 12 项）；相同就按普通失败交回。
  case 'hook-failed': {
    const member = cursorMember(), index = ledger.cursor;
    if (env.DIGEST === member.optionsDigest) { output('route', 'failed'); break; }
    const offered = JSON.parse(env.LIST || '[]');
    member.rebind = { offered, optionsDigest: env.DIGEST, pages: {} };
    const { optionMap, inputMap } = cardOptions(ledger, [index], () => offered);
    Object.assign(ledger, { state: 'hooks-approval', optionMap, inputMap });
    save(ledger);
    const left = member.selected.filter(h => h.state !== 'succeeded' && !h.check), ran = member.selected.filter(h => h.state === 'succeeded');
    output('route', 'reapprove');
    output('body', [`**${member.name}** 已合并为 ${member.merge.oid}，但合并后流程的绑定变了（binding_conflict），未执行的动作要重新签署；不会重新合并。`,
      `签署时：${member.optionsDigest}，现在：${env.DIGEST}`,
      `签署时提供：${member.offered.map(o => o.id).join('、') || '无'}`, `现在提供：${offered.map(o => o.id).join('、') || '无'}`,
      `已执行（保留）：${ran.map(h => h.workflow).join('、') || '无'}`, `待重签：${left.map(h => h.workflow).join('、') || '无'}`].join('\n'));
    break;
  }
  // 重签分页：不超过 12 项时这一页就是批准卡；超过时各页只存配置，配完再出一张冻结清单的最终批准卡。
  case 'rebind-next': {
    const member = cursorMember(), ids = Object.keys(ledger.optionMap), k = openPage(ids, member.rebind.pages);
    if (k < 0) {
      output('route', 'card');
      output('body', `重签的合并后动作清单（批准后才运行）：${hooksText(fromPages(member.rebind.pages)[member.id] ?? [])}`);
      break;
    }
    const page = pageIds(ids, k);
    await outputOptions(cardOptions(ledger, [ledger.cursor], () => member.rebind.offered).options.filter(option => page.includes(option.id)));
    output('route', 'page');
    output('page', String(k));
    output('body', ids.length ? `${pageBody(ids, k)}${ids.length > PAGE ? '：这里只保存配置，全部配完后再统一批准' : ''}` : '现在没有可运行的合并后流程。');
    break;
  }
  // 重签页的答复：按页号覆盖写入；只有一页时直接批准。已经批准过（重放）就照原样去下一步。
  case 'rebind': {
    const answer = response(), member = cursorMember(), { rebind } = member;
    if (!rebind) { output('feedback', ''); output('route', 'next'); break; }
    if (answer.choice === 'skip') { settleRebind(member, [], answeredBy(answer)); break; }
    const ids = Object.keys(ledger.optionMap), k = Number(env.PAGE);
    const decoded = decodeAnswer(ledger, answer, only(ledger.optionMap, pageIds(ids, k)), ledger.inputMap);
    if (decoded.missing.length) { output('feedback', `勾选的合并后动作缺少文字：${decoded.missing.join('；')}。请补上或取消勾选后重新签署。`); output('route', 'reapprove'); break; }
    const ran = member.selected.filter(h => h.state === 'succeeded');
    const picked = (decoded.picked[member.id] ?? []).filter(hook => !ran.some(h => h.workflow === hook.workflow));
    if (ids.length <= PAGE) { settleRebind(member, picked, answeredBy(answer)); break; }
    rebind.pages[k] = { [member.id]: picked };
    save(ledger);
    output('feedback', '');
    output('route', 'page');
    break;
  }
  // 重签的最终清单卡：「批准此清单」才写入批准，「返回修改」从第一页重配，「都不运行」放弃剩余动作。
  case 'rebind-final': {
    const answer = response(), { choice } = answer, member = cursorMember();
    if (!member.rebind) { output('route', 'next'); break; }
    if (choice === 'revise') { member.rebind.pages = {}; save(ledger); output('route', 'page'); break; }
    settleRebind(member, choice === 'approve' ? fromPages(member.rebind.pages)[member.id] ?? [] : [], answeredBy(answer));
    break;
  }
  case 'hook-stuck': {
    const answer = response(), { choice, note = '' } = answer, hook = failedHook(cursorMember());
    if (choice === 'skip' && hook?.conflict && answeredBy(answer)?.kind !== 'user') { output('feedback', `没有跳过：${CONFLICT}`); output('route', 'stuck'); break; }
    if (choice === 'skip' && !note.trim()) { output('feedback', '跳过必须在备注中写原因。'); output('route', 'stuck'); break; }
    // 认不出失败项时台账没改过：重跑、跳过都回到下一个合并后流程，由它重新交给 run-workflows。
    if (hook) Object.assign(hook, choice === 'skip' ? { state: 'skipped', reason: note.trim() } : { state: 'pending' });
    save(ledger);
    output('feedback', '');
    output('route', 'next');
    break;
  }
  // 依赖发布：本阶段声明的每项按 (阶段, 成员, 包, 版本) 收回执，核实成员已合并、sourceRun 出自它的合并提交、npm 上的 integrity 一致；
  // 记下后后续阶段成员作废旧凭据，须更新 pin、重跑门禁并重签。
  case 'release-ask': {
    const stage = ledger.stages[owed(ledger)];
    output('stage', stage.id);
    output('text', stage.after.map(a => `- ${a.package}@${a.version}（由成员 ${a.member}「${byId(ledger, a.member)?.name ?? a.member}」的合并发布）`).join('\n'));
    break;
  }
  case 'release': {
    const { note = '' } = response(), stage = env.STAGE ? ledger.stages.find(s => s.id === env.STAGE) : ledger.stages[owed(ledger)], receipts = [];
    // 回执已落盘、在记下出口前中断后重放：照原出口走，不重复作废后续成员。
    if (receiptsDone(stage)) { output('feedback', ''); if (ledger.members.some(m => !m.merge)) output('route', abandonRound()); else waveDone(); break; }
    const ask = text => { output('feedback', text); output('route', 'release'); process.exit(0); };
    let given;
    try { given = note.trim().split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)); } catch { ask('每行一个 JSON 回执：{"member","package","version","integrity","sourceRun"}。'); }
    for (const a of stage.after) {
      const matching = given.filter(r => sameReceipt(a, r ?? {}));
      if (matching.length !== 1) ask(`${a.package}@${a.version}（成员 ${a.member}）须恰有一份回执，member 写发布它的成员。`);
      const [receipt] = matching, member = byId(ledger, a.member);
      if (typeof receipt.integrity !== 'string' || !receipt.integrity.trim() || typeof receipt.sourceRun !== 'string' || !receipt.sourceRun.trim()) ask(`${a.package}@${a.version} 的回执须有 integrity 与 sourceRun。`);
      if (!member?.merge?.oid || member.status !== 'done') ask(`成员 ${a.member} 还没有完成合并，不能收 ${a.package}@${a.version} 的回执。`);
      const source = sourceProblem(member, a, receipt.sourceRun.trim());
      if (source) ask(`${a.package}@${a.version} 的 sourceRun 核实不了：${source}。`);
      const seen = spawnSync('npm', ['view', `${a.package}@${a.version}`, 'dist.integrity'], { encoding: 'utf8' });
      if (seen.status !== 0 || seen.stdout.trim() !== receipt.integrity) ask(`npm 上 ${a.package}@${a.version} 的 integrity 是「${seen.stdout.trim() || '查不到'}」，与回执的「${receipt.integrity}」不符。`);
      receipts.push({ stage: stage.id, member: a.member, package: a.package, version: a.version, integrity: receipt.integrity, sourceRun: receipt.sourceRun.trim(), observedAt: now() });
    }
    stage.receipts = receipts;
    const later = ledger.members.filter(member => !member.merge);
    for (const member of later) {
      Object.assign(member, { status: 'needs-recheck', recheck: `依赖 ${receipts.map(r => `${r.package}@${r.version}`).join('、')} 已发布`, invalidated: invalidate(member, 'release', receipts.at(-1).observedAt) });
      // 发布约束记在台账上、按成员运行 ID：历次发布前的 head 都留着，门禁时刻以最近一次回执为准，合并后才解除。
      const guard = (ledger.releaseGuards ??= {})[member.id] ??= { froms: [], receiptAt: null };
      if (!guard.froms.includes(member.ready.head)) guard.froms.push(member.ready.head);
      guard.receiptAt = receipts.at(-1).observedAt;
    }
    if (later.length) ledger.state = 'collecting';
    save(ledger);
    if (later.length) tell(`依赖发布已核验：${receipts.map(r => `${r.package}@${r.version}`).join('、')}。之前的签署不再覆盖后续阶段：后续阶段的成员须更新 pin、重跑门禁，交出新的 memberReady 后重新登记并签署全部剩余成员。`);
    output('feedback', '');
    if (later.length) output('route', abandonRound());
    else waveDone();
    break;
  }
  // 全部阶段完成：逐仓 PR、实际合并提交、挂点结果与跳过原因；主 Agent 在各成员「待交付」确认已合并，再做真实环境验证。
  case 'summary': {
    const lines = ledger.members.filter(member => member.merge).map(member => [`- **${member.name}** ${member.ready.pr.url} → ${member.merge.oid}${member.merge.baseDrift ? `（核对时 ${member.merge.baseRef} 为 ${member.ready.checkedBase}，实际合并基于 ${member.merge.firstParent}）` : ''}`,
      `  - 本机托管克隆：${member.localSync ? `${member.localSync.result}${member.localSync.reason ? `（${member.localSync.reason}）` : ''}` : '没有同步'}`,
      ...hooksSkipped(ledger, member) ? ['  - 合并后流程：非环境会话跳过非发起项目的挂点'] : [],
      ...member.selected.map(hook => `  - ${hook.workflow}：${{ succeeded: '已运行', skipped: `跳过（${hook.reason}）`, failed: '失败', pending: '未运行' }[hook.state]}`),
      `  成员运行 coda://workflow-runs/${member.id}：在它的「待交付」选「确认已合并」（acknowledge-merged）收尾`].join('\n'));
    const origins = originText(ledger), devices = acceptanceText(ledger), cleanup = cleanupText(ledger);
    const unlogged = unloggedText(ledger);
    output('text', [lines.join('\n') || '没有合并任何成员。', ...origins ? ['### 批准', origins] : [], ...devices ? ['### 设备验收', devices] : [], ...cleanup ? [cleanup] : [],
      ...unlogged ? [unlogged] : []].join('\n'));
    break;
  }
  case 'acceptance-cleanup': {
    const route = await finishCleanup(ledger);
    save(ledger);
    output('route', route);
    output('summary', cleanupText(ledger));
    if (route === 'stop') output('unlogged', unloggedText(ledger));
    break;
  }
  case 'verify': {
    const { choice, note = '', attachments = [] } = response();
    const missing = choice === 'no' && !note.trim() && !attachments.length;
    output('feedback', missing ? '有问题时必须在备注中写实际问题。' : '');
    output('route', missing ? 'verify' : 'done');
    break;
  }
  default: throw new Error(`未知交付步骤：${action}`);
}
// 合并与对账：停在对账时给出这张对账卡的序号，其余出口是空。对账结论连同台账变动一起落盘。
if (action === 'merge' || action === 'reconcile') output('hold', held);
if (recording) {
  const record = recording;
  recording = null;
  (ledger.reconciles ??= {})[env.HOLD] = record;
  save(ledger);
}
