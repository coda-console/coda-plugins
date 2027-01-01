// 单仓开发（develop.bpmn）的各步：准备分支、推送、开 PR、记下核验并决定去向、批准与合并、给交付交出合格凭据。
// 本地分支每条运行独占：canon/<运行 ID>，主 Agent 提交到它。远端分支（也是 PR 的分支）单仓与它同名；交付的成员是 canon/<交付>，同一交付在同一仓重开时推到同一条、沿用同一个 PR。交付的成员开出本地分支时另写引用 refs/canon/<交付>/<运行 ID>，同一交付在本仓的替换运行按它找以前的核验。运行到哪一步记在产物 develop.json，每次整份原子写；核验结果由 verify.mjs 写进 verify.json。
// 意图（intent.mjs）在「准备分支」定下来，写进 develop.json 的 intent；交付的成员每次开 PR、核验前按交付此刻的意图重来一遍，自己这边机主同意改过的（reworded）接着算。
// 核验结论只认它核验过的那个提交与那时的说法。因核验而返工至多一次：处理卡（triage）只开一次，之后没解的直接交机主。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { closeFences } from './details.mjs';
import { checksProblem } from './github-checks.mjs';
import { defaults, missingText, pagesOf, ticked } from './hooks.mjs';
import { addChanges, changesText, checklistText, combine, missingItems, readChanges, readItems, rebase, reword, staleItems } from './intent.mjs';
import { ownerDecisions } from './owner-decisions.mjs';
import { currentPolicy, decisionBlocks, decisionsText } from './policy.mjs';
import { byOwner, fail, followers, gh, ghOrigin, git, isSha, json, lastFailure, mergedDrift, mergeMethod, now, output, outputs, ownEnv, ownerContext, parentProblem, parsePrUrl, prDrift, queued, saveAtomic, self, targetBranch, tryGit, trySelf, viewPr } from './shared.mjs';
import { counterexamplesText, isClean, needsWork, recordText, selfReported, workText } from './verify-lib.mjs';

const env = process.env, action = process.argv[2], runId = env.GITHUB_RUN_ID, delivery = env.DELIVERY ?? '';
const statePath = join(env.CODA_ARTIFACTS, 'develop.json');
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
// 分支名定在「准备分支」落盘的那一刻：别的步骤没有 DELIVERY，一律用落盘的。
const branch = state?.branch ?? `canon/${runId}`, remote = state ? state.remote : delivery ? `canon/${delivery}` : branch;
const remoteHead = () => git('ls-remote', 'origin', `refs/heads/${remote}`).split('\t')[0];
const save = (changes = {}) => saveAtomic(statePath, Object.assign(state, changes));
// 要主 Agent 改的地方，下一张「修改后答复」读它。
const ask = (text, changes = {}) => save({ ...changes, feedback: text });
const expected = () => ({ url: state.pr, base: state.base, head: state.head });
const runLink = `coda://workflow-runs/${runId}`;
const clean = () => isClean(state);
const noted = answer => String(answer?.note ?? '').trim();
// 核验状态给同一交付的替换运行接着用（只读桥 prior-develop）：每次改动它的步骤都写一份。
const carried = () => JSON.stringify({ verify: state.verify, reworded: state.reworded, triaged: state.triaged, reworks: state.reworks });
// 交回修改时写的说明，留给核验者对照。这一步被重跑时不重复记。
const notesWith = answer => { const text = noted(answer); return text && text !== state.notes.at(-1) ? [...state.notes, text] : state.notes; };
// 目标分支自检查后已前进：项目检查、合并前检查与保护检查都没看过新的目标分支，这一轮不再自动签署，由机主决定。
// 记在这一轮推送上：之后因别的原因重跑保护检查、读到新的提交，也不算没前进过；交了新提交、全部检查重跑才重新算。
function moved(tip) {
  const { approvalBase, approvalNeeds, pushedSeq } = state;
  if (approvalBase && !(tip === approvalBase && approvalNeeds.base === approvalBase)) save({ movedSeq: pushedSeq });
  return state.movedSeq === pushedSeq ? `目标分支 ${state.base} 自检查后已前进` : '';
}
// 每次交回改动是一轮推送：pushSeq 是现在这一轮，pushedSeq 是已推上去并落盘的那一轮。从已推的往下数，记这一步被重跑也还是同一轮。
const nextPush = () => ({ pushSeq: state.pushedSeq + 1 });

// 替换运行接着同一交付、同一项目以前的核验走：对着那次的提交只做窄复核，开过的处理卡不再开，机主在那边同意改过的条目不再问。以前核验的提交取不到了就重新全量核验。
function priorVerify() {
  const none = { verify: null, reworded: [], triaged: false, reworks: 0 };
  if (!delivery) return none;
  // 只认本交付在本仓的运行留下的引用（case 'lane' 写的）：没有别的运行就不用问宿主。
  const runs = git('for-each-ref', '--format=%(refname:lstrip=3)', `refs/canon/${delivery}/`).split('\n').filter(id => id && id !== runId);
  if (!runs.length) return none;
  let why = '';
  const prior = trySelf('prior-develop', { delivery, excludeRun: runId, runs }, reason => { why = reason; });
  if (!prior) { console.log(`没有读到交付 ${delivery} 以前的核验：${why}。这次按首次核验处理。`); return none; }
  const { verify, reworded, triaged, reworks } = prior, at = verify?.head;
  const reachable = at && [() => tryGit('cat-file', '-e', `${at}^{commit}`), () => tryGit('fetch', '--quiet', 'origin', at)].some(read => read() !== null);
  if (at) console.log(reachable ? `接着提交 ${at} 的核验做窄复核。` : `以前核验的提交 ${at} 已经取不到，这次重新全量核验。`);
  return { verify: reachable ? verify : null, reworded, triaged, reworks };
}

// PR 正文与批准卡共用的一份，最上面是意图的清单。why 是合并策略没有自动签署的原因，只写在卡上；只留档的（recordText）只进 PR 正文。
function bodyText({ card = false, why = '' } = {}) {
  const { intent, partial, verify, reworks, declinedReason, report } = state, open = verify?.counterexamples ?? [];
  return [verify && checklistText(intent, combine(intent, [{ name: '', results: verify.results }], partial), { pr: !card }), why,
    open.length && `### ⚠ 核验后仍没解的反例\n已因核验返工 ${reworks} 次，流程不再返工，由机主决定合不合。\n\n${counterexamplesText(open)}`,
    open.length && declinedReason && `### ⚠ 主 Agent 不改上面的反例，理由\n${closeFences(declinedReason)}`,
    card && decisionsText(state.approvalNeeds), closeFences(report), verify && `- **核验者**：${verify.who}，最后核验的提交 \`${verify.head}\``, !card && verify && recordText(verify.recordOnly)].filter(Boolean).join('\n\n');
}

switch (action) {
  // 开本运行自己的本地分支。交接来的（交付的成员，或单仓已有提交再开工）是一个精确的提交：按引用取、核对提交号，就从它开；同一交付没带交接再发起的，接着远端分支上还没合并的上一版做；其余从目标分支的最新提交开。只开分支，主 Agent 自己开工作树。
  // 发起时就带了合规的汇报、分支上也已有新提交：汇报落盘，直接去推送，不出「交上改动」。
  case 'lane': {
    const ref = env.HANDOFF_REF ?? '', head = env.HANDOFF_HEAD ?? '';
    if (delivery) {
      const problem = parentProblem(self('run', { run: delivery }), delivery);
      if (problem) fail(problem);
    }
    // 带的多棒意图不能用，就不开分支。
    const { intent, partial } = ownerContext({ intent: env.INTENT, delivery });
    if (!ref !== !head) fail('handoffRef 与 handoffHead 须同时给出');
    const place = delivery ? `refs/heads/delivery/${delivery}` : 'refs/heads/canon/handoff';
    if (ref && (!isSha(head) || ref !== `${place}/${head}`)) fail(`交接引用须是 ${place}/<40 位小写提交>，且与 handoffHead 一致：${ref}`);
    const base = env.BASE || targetBranch();
    // 分支只开一次，恢复重跑不动已有的提交。
    if (tryGit('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`) === null) {
      let from = ref || base;
      const last = !ref && delivery ? remoteHead() : '';
      if (last) {
        // 上一版已经合并的不能接着做：squash 之后它相对目标分支永远有「新提交」。
        const merged = JSON.parse(ghOrigin('pr', 'list', '--head', remote, '--base', base, '--state', 'merged', '--json', 'headRefOid,isCrossRepository')).some(pr => !pr.isCrossRepository && pr.headRefOid === last);
        if (!merged) from = `refs/heads/${remote}`;
      }
      git('fetch', '--quiet', 'origin', from);
      if (ref && git('rev-parse', 'FETCH_HEAD') !== head) fail(`${ref} 的提交不是 handoffHead ${head}`);
      git('branch', '--no-track', branch, 'FETCH_HEAD');
    }
    if (delivery) git('update-ref', `refs/canon/${delivery}/${runId}`, `refs/heads/${branch}`);
    if (!state) {
      git('fetch', '--quiet', 'origin', base);
      const start = git('rev-parse', `refs/heads/${branch}`), given = String(env.REPORT ?? '').trim(), ahead = git('rev-list', '--count', `FETCH_HEAD..${start}`) !== '0', direct = ahead && Boolean(selfReported(given));
      const feedback = !given || direct ? '' : `发起时带的 report 没有用上：${ahead ? '里面没有「### 自报未做与未验」这一节，或它是空的' : `分支 ${branch} 上还没有比 ${base} 新的提交`}。请在这里交上改动。`;
      const { verify, reworded: before, triaged, reworks } = priorVerify(), title = env.TITLE ?? '';
      // 没写意图也没写需求名的，等推送时用 PR 标题当唯一的一条。
      const { items, reworded } = rebase(intent.items ?? (intent.text || title ? readItems(intent.text, title) : []), before);
      // handoffHead 是发起时带来的汇报说的那个提交，第一次推送要对得上；汇报走「交上改动」卡的，以那时的分支为准。
      saveAtomic(statePath, { branch, remote, handoffHead: direct ? ref ? head : start : '', origin: ref ? '交接来的提交' : !ahead ? `${base} 的最新提交` : delivery ? `远端 ${remote} 的上一版` : '已有的提交', base, delivery, title, intent: { ...intent, items }, reworded, partial, head: '', pr: '', report: direct ? given : '', notes: [], pushSeq: 1, pushedSeq: 0, ...verify && { verify }, reworks, triaged, attempt: 0, awaits: direct ? '' : 'report', feedback });
    }
    const { awaits, feedback, origin } = state ?? JSON.parse(readFileSync(statePath, 'utf8'));
    outputs({ route: awaits === 'report' ? 'report' : 'push', feedback, branch, origin: origin ?? '准备分支时的提交', base, repo: dirname(git('rev-parse', '--path-format=absolute', '--git-common-dir')) });
    break;
  }
  // 每次交回改动都从这里走。发起时已带汇报的（awaits 为空）不读「交上改动」的答复。汇报不全、分支上没有新提交就交回去；推上去的是新提交时，核验后选的「已修改」才算一次返工。
  case 'push': {
    // 这一轮已经推上去并落盘、出口还没记下就中断后重跑：照原出口去检查。没推过的一轮（交回改动的步骤会开新的一轮）往下照常核对。
    if (state.pushedSeq === state.pushSeq && state.head) { outputs({ route: 'checks', feedback: '', head: state.head }); break; }
    const back = (text, route = state.awaits === 'report' ? 'report' : 'fix') => { ask(text); outputs({ route, feedback: text }); process.exit(0); };
    if (state.awaits === 'report') {
      const answer = json('REPORT', {});
      if (!selfReported(answer.note)) back('备注里没有「### 自报未做与未验」这一节，或它是空的。请如实补上：还没做到或缺少验证的条目，没有就写「无」。');
      save({ report: noted(answer) });
    }
    git('fetch', '--quiet', 'origin', state.base);
    const head = tryGit('rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
    if (!head) back(`读不到分支 ${branch}：请把改动提交到这个分支再答复。`);
    if (state.handoffHead && head !== state.handoffHead) back(`发起时带的汇报说的是 ${state.handoffHead}，分支 ${branch} 现在却是 ${head}，没有推送。核对多出来的改动是不是你的：是就在备注写明它们再答复，不是就先把分支改回去。`, 'fix');
    if (git('rev-list', '--count', `FETCH_HEAD..${head}`) === '0') back(`分支 ${branch} 上没有比 ${state.base} 新的提交：请提交后再答复。`);
    if (head === state.head) back(`分支 ${branch} 上没有新的提交（还是 ${head}）：请修改并提交后再答复。`, 'fix');
    // 流程自己的远端分支：主 Agent 可能变基过，所以强推。推的是上面读到的那个提交。
    git('push', '--quiet', '--force', '--no-follow-tags', 'origin', `${head}:refs/heads/${remote}`);
    const { pendingRework, reworks } = state, reworked = pendingRework && pendingRework !== head;
    const title = state.title || git('log', '--reverse', '--format=%s', `FETCH_HEAD..${head}`).split('\n')[0];
    save({ head, title, pushedSeq: state.pushSeq, awaits: '', feedback: '', handoffHead: '', reworks: reworks + (reworked ? 1 : 0), pendingRework: reworked ? null : pendingRework,
      ...!state.intent.items.length && { intent: { ...state.intent, items: readItems('', title) } } });
    outputs({ route: 'checks', feedback: '', head });
    break;
  }
  case 'failed':
    ask(`${env.STEP}没通过，提交 ${state.head}。运行 ${runLink}：用 workflow_status 看「${env.STEP}」调用的流程、失败的步骤和日志，查明原因修好。${env.LINES ? `\n${env.LINES}` : ''}`);
    break;
  case 'problem':
    output('text', state.feedback);
    break;
  // 「修改后答复」：说明留给核验者对照。
  case 'fixed':
    save({ ...nextPush(), handoffHead: '', notes: notesWith(json('ANSWER', {})) });
    break;
  // 开 PR 或更新正文，再说接下来做什么：现在的提交还没核验、或有条目的说法改过，就去核验。
  case 'pr': {
    // 同一交付的另一条运行可能已经把同一条远端分支推成它的提交：这时不动 PR，免得把这边的汇报写到那边的提交上。
    const there = state.delivery ? remoteHead() : state.head;
    if (there !== state.head) {
      ask(`远端分支 ${remote} 现在是 ${there || '空的'}，不是本运行推的 ${state.head}：同一交付的另一条运行推过它，PR 没有改动。只能留一条：以那条为准就取消本运行；以这条为准就先取消那条，再选「已修改」，流程会重新推送 ${branch}。`, { head: '' });
      output('route', 'fix');
      break;
    }
    const known = state.pr || JSON.parse(ghOrigin('pr', 'list', '--head', remote, '--base', state.base, '--state', 'open', '--json', 'url,headRefName,baseRefName,isCrossRepository'))
      .find(pr => !pr.isCrossRepository && pr.headRefName === remote && pr.baseRefName === state.base)?.url;
    const base = known && viewPr(known).baseRefName;
    if (base && base !== state.base) {
      ask(`PR ${known} 的目标分支现在是 ${base}，应是 ${state.base}：用 gh pr edit ${known} --base ${state.base} 改回后答复。`, { pr: known, head: '' });
      output('route', 'fix');
      break;
    }
    if (state.delivery) {
      const { intent } = ownerContext({ delivery: state.delivery }), { items, reworded } = rebase(intent.items, state.reworded);
      save({ intent: { ...intent, items }, reworded });
    }
    const path = join(env.RUNNER_TEMP, 'pr.md');
    writeFileSync(path, bodyText());
    if (known) gh('pr', 'edit', known, '--body-file', path);
    save({ pr: known || ghOrigin('pr', 'create', '--base', state.base, '--head', remote, '--title', state.title, '--body-file', path) });
    outputs({ route: state.verify?.head !== state.head || staleItems(state.intent, state.verify.results).length ? 'verify' : 'gates', url: state.pr, number: parsePrUrl(state.pr).number, head: state.head });
    break;
  }
  // 核验的去向：第一次有没做到的条目或没解的反例，开处理卡；处理过或返工过的不再开，带着没解的往下走，交机主决定。没验到的不让作者返工，也往下走。
  case 'verified': {
    const verify = JSON.parse(readFileSync(join(env.CODA_ARTIFACTS, 'verify.json'), 'utf8'));
    if (verify.head !== state.head) fail(`核验的是 ${verify.head}，不是现在的 ${state.head}`);
    save({ verify });
    const triage = needsWork(state) && state.reworks === 0 && !state.triaged;
    // 这时 develop.json 的 triaged 要等处理完才记，要开处理卡的这里先算开过。
    outputs({ route: triage ? 'triage' : 'pr', text: triage ? workText(state) : '', clean: clean(), state: JSON.stringify({ verify, reworded: state.reworded, triaged: state.triaged || triage, reworks: state.reworks }) });
    break;
  }
  case 'triaged': {
    const answer = json('ANSWER', {}), again = feedback => outputs({ route: 'triage', feedback });
    if (answer.choice === 'fixed') {
      save({ ...nextPush(), triaged: true, pendingRework: state.head, notes: notesWith(answer) });
      outputs({ route: 'push', feedback: '', state: carried() });
    } else if (answer.choice === 'declined') {
      if (missingItems(state.intent, state.verify.results).length) again('还有没做到的条目，不能只写理由：补齐实现，或选「请机主改意图」。');
      else if (!noted(answer)) again('不改反例要在备注写明理由，机主批准时会先看它。');
      else { save({ triaged: true, declinedReason: noted(answer) }); outputs({ route: 'pr', feedback: '', state: carried() }); }
    } else if (answer.choice === 'reword') {
      const { problem, ...proposal } = readChanges(answer.note, state.intent.items);
      if (problem) again(`请机主改意图的备注没有读通：${problem}。`);
      else { save({ proposal }); outputs({ route: 'reword', feedback: '', proposal: changesText(proposal, state.intent), state: carried() }); }
    } else fail(`处理卡没有这个选项：${answer.choice}`);
    break;
  }
  // 机主本人决定改不改意图。同意就换成新说法，它的结论随之过时，回去对现在的提交再核验一次；那之后还有没做到的或反例，仍回到同一张处理卡。
  case 'reworded': {
    const answer = json('ANSWER', {}), { proposal, intent } = state;
    if (!byOwner(answer)) { outputs({ route: 'reword', feedback: '这张卡只认机主本人的答复。' }); break; }
    if (answer.choice === 'agree') {
      // 重跑时条目已经换过的不再记一次。
      const changes = proposal.changes.filter(({ id, from }) => intent.items.some(item => item.id === id && item.text === from));
      save({ intent: { ...intent, items: reword(intent.items, changes) }, reworded: addChanges(state.reworded, changes) });
      outputs({ route: 'pr', feedback: '', state: carried() });
    } else {
      ask(`机主没同意改意图，按原来的做${noted(answer) ? `：${noted(answer)}` : '。'}\n\n${workText(state)}\n\n只改这些，这是唯一一次因核验返工。`, { triaged: true, pendingRework: state.head });
      outputs({ route: 'fix', feedback: '', state: carried() });
    }
    break;
  }
  // 保护规则取自目标分支此刻的提交：PR 在自己的提交里删改它们，这次执行的仍是目标分支上的那一版。
  case 'approval-base': {
    git('fetch', '--quiet', 'origin', `refs/heads/${state.base}`);
    const sha = git('rev-parse', 'FETCH_HEAD'), { approvalBase: last, approvalSeq, pushedSeq } = state;
    save({ approvalBase: sha, approvalSeq: pushedSeq, approvalFailure: '', approvalCalled: [], ...approvalSeq === pushedSeq && last && last !== sha && { movedSeq: pushedSeq } });
    output('sha', sha);
    break;
  }
  // 这一轮的保护检查没有成功：记下原因与这一批已经发起的子运行，成功的那几条给出的理由不能丢。没读到目标分支的，连上一轮的提交也不留。
  case 'approval-failed': {
    const { error, called } = lastFailure(env.STEP), read = env.STEP === 'approval-base';
    save({ ...read && { approvalBase: '' }, approvalFailure: error || '读不到失败的原因', approvalCalled: read ? [] : called.map(({ run, workflow, state }) => ({ workflow, runId: run, state })) });
    break;
  }
  // 门禁都过了：PR 仍是这一版、没被别的运行接管。目标分支只是前进了照常走，但不再自动签署；冲突才交回。交付的成员在这里交出合格凭据，运行随即成功结束，批准与合并归交付。
  case 'gate': {
    const { project } = self('run', { run: runId }), taken = followers(project, state.pr);
    if (taken) fail(`PR ${state.pr} 已被进行中的 pull-request 运行接管：${taken}。先处理它（流程不会替你取消），再从这一步恢复。`);
    const pr = viewPr(state.pr);
    if (pr.state === 'MERGED') fail(`PR ${state.pr} 已在流程之外合并，没有经过这里的批准。请核实后取消本次运行。`);
    const drift = [pr.state !== 'OPEN' && `状态 ${pr.state}`, ...prDrift(pr, expected()), pr.mergeable === 'CONFLICTING' && `与 ${state.base} 有冲突`].filter(Boolean);
    if (drift.length) {
      ask(`检查期间 PR ${state.pr} 变了，之前的检查不算数：${drift.join('；')}。处理好（冲突就把最新的 ${state.base} 合进 ${branch}）、提交后答复。`, { head: '', ...pr.state !== 'OPEN' && { pr: '' } });
      output('route', 'fix');
      break;
    }
    // 这一轮失败过就不看 APPROVAL_RUNS：那是上一轮留下的，改看这一轮已经发起的子运行。原因写上卡，不能当作没有理由。
    const approvalError = state.approvalFailure, approval = approvalError ? state.approvalCalled : json('APPROVAL_RUNS'), check = json('CHECK_RUNS'), premerge = json('PREMERGE_RUNS');
    const needs = ownerDecisions({ base: state.base, baseSha: state.approvalBase, head: state.head, approval, check, premerge, approvalFailed: Boolean(approvalError), approvalError },
      run => { const found = trySelf('run', { run }); return found?.spec && { state: found.state, plugin: found.plugin, commit: found.spec.commit, inputs: found.spec.inputs, outputs: found.status.outputs }; });
    save({ approvalNeeds: needs });
    const late = moved(pr.baseTip);
    if (late) { needs.unknown.push(late); save(); }
    if (!delivery) { output('route', 'sign'); break; }
    const { repo, number, url } = parsePrUrl(state.pr), { results, counterexamples, numbered } = state.verify;
    const ran = runs => (runs ?? []).map(({ workflow, runId, state }) => ({ workflow, runId, state }));
    save({ attempt: state.attempt + 1 });
    save({ ready: { v: 3, delivery, source: 'canon', runId, attempt: state.attempt, projectId: project, repo, pr: { number, url }, base: state.base, checkedBase: state.approvalBase, head: state.head, method: mergeMethod(),
      checks: { approvalRuns: ran(approval), checkRuns: ran(check), premergeRuns: ran(premerge), githubHead: state.head }, approvalNeeds: needs, clean: clean(), items: state.intent.items, results, reworded: state.reworded, openCounterexamples: counterexamples, numbered, triaged: state.triaged, reworks: state.reworks,
      declinedReason: counterexamples.length ? state.declinedReason ?? '' : '' } });
    outputs({ route: 'ready', result: JSON.stringify(state.ready) });
    break;
  }
  // 能不能按合并策略自动签署；不能就出批准卡，超过 12 项先分页配置。
  case 'sign': {
    const options = json('JOINERS', []), policy = currentPolicy(), pages = pagesOf(options);
    const blocked = [!clean() && '有条目不是「做到」，或还有没解的反例', !state.intent.confirmed && '意图还没经你确认', ...decisionBlocks(state.approvalNeeds),
      ticked(options, defaults(options)).missing.length && `默认勾选的合并后流程要你填字（${missingText(ticked(options, defaults(options)).missing)}）`].filter(Boolean);
    if (policy?.until) {
      const late = moved(viewPr(state.pr).baseTip);
      if (late) blocked.push(late);
      if (!blocked.length) { output('route', 'auto'); break; }
    }
    if (state.sign?.head !== state.head || state.sign.digest !== env.DIGEST) save({ sign: { head: state.head, digest: env.DIGEST, pages: [] } });
    const next = pages.length > 1 ? state.sign.pages.length : pages.length;
    if (next < pages.length) {
      outputs({ route: 'page', page: next, options: JSON.stringify(pages[next]), body: `合并后要跑哪些流程（第 ${next + 1}/${pages.length} 页，共 ${options.length} 项）。都选好后在一张卡上统一批准。` });
      break;
    }
    const chosen = state.sign.pages.flat(), names = chosen.map(({ id }) => options.find(option => option.id === id).name).join('、') || '不运行';
    outputs({ route: 'card', options: JSON.stringify(pages.length > 1 ? [] : options), body: [bodyText({ card: true, why: policy && `合并策略这次没有自动签署：${policy.problem ?? blocked.join('；')}。` }),
      `---\n- **检查**：项目检查、合并前检查${env.LINES ? `、GitHub 检查都通过\n${env.LINES.replace(/^/gm, '  ')}` : '通过'}\n- **PR**：${state.pr}`, pages.length > 1 && `- **合并后运行**：${names}`].filter(Boolean).join('\n\n') });
    break;
  }
  case 'configured': {
    const page = Number(env.PAGE), pages = [...state.sign.pages];
    pages[page] = ticked(pagesOf(json('JOINERS', []))[page], json('ANSWER', {})).picked;
    save({ sign: { ...state.sign, pages } });
    break;
  }
  // 批准落成要跑的流程与它们的文字；卡上没写的文字逐项交主 Agent 补。
  case 'approval': {
    const options = json('JOINERS', []), auto = env.AUTO === 'true', answer = auto ? defaults(options) : json('APPROVED', {});
    if (!auto && !byOwner(answer)) fail('批准合并只认机主本人的答复');
    const picked = !auto && pagesOf(options).length > 1 ? state.sign.pages.flat() : ticked(options, answer).picked, inputs = Object.assign({}, ...picked.map(hook => hook.inputs)), needs = {};
    for (const { id } of picked) for (const input of options.find(option => option.id === id).inputs ?? []) if (!inputs[input.id]) (needs[input.id] ??= { label: input.label, for: [] }).for.push(id);
    const nameOf = id => options.find(option => option.id === id).name;
    save({ approval: { by: auto ? 'merge-policy' : 'user', until: auto ? currentPolicy()?.until : undefined, head: state.head, at: now() } });
    outputs({ only: JSON.stringify(picked.map(hook => hook.id)), inputs: JSON.stringify(inputs), missing: Object.keys(needs).join(','), needs: JSON.stringify(Object.fromEntries(Object.entries(needs).map(([id, need]) => [id, need.for]))),
      asks: Object.values(needs).map(need => `「${need.label}」：${need.for.map(nameOf).join('、')}要`).join('\n') });
    break;
  }
  // 按批准的提交合并，再读回来核实。本运行发起过合并、中断后重跑的只核实，绝不重发；没发起过就已经合并的，不算这次签署的结果。
  case 'merge': {
    const merged = pr => {
      const drift = mergedDrift(pr, expected());
      if (drift.length) fail(`PR ${state.pr} 已合并，但与批准的不符：${drift.join('；')}`);
      outputs({ route: 'merged', commit: pr.mergeCommit.oid, branch: state.base, repo: parsePrUrl(state.pr).repo });
    };
    const before = viewPr(state.pr);
    if (before.state === 'MERGED') {
      if (state.mergingHead !== state.head) fail(`PR ${state.pr} 已在流程之外合并，本运行没有发起过合并，不记为这次签署的结果。请核实后取消本次运行。`);
      merged(before);
      break;
    }
    const drift = [before.state !== 'OPEN' && `状态 ${before.state}`, ...prDrift(before, expected())].filter(Boolean);
    if (drift.length) fail(`PR ${state.pr} 与批准的不符，没有合并：${drift.join('；')}`);
    if (queued(before)) fail(state.mergingHead === state.head ? `PR ${state.pr} 已在合并队列里或开了自动合并：等 GitHub 合并后恢复运行，会从这一步核实。` : `PR ${state.pr} 在流程之外开了自动合并或进了合并队列，没有合并：先在 GitHub 取消，再恢复运行。`);
    // 签署不在（作废后中断、重跑这一步）或不是这个提交的：重新签署，绝不直接合并。
    // 自动签署后可能隔了很久：策略到期或清掉就重新签署（这时会出批准卡）；GitHub 检查变红或又在跑，就回到检查门禁再等一次，没过照常交回修改；目标分支自检查后已前进，就作废签署、出批准卡。机主本人批准的不受后两样影响。
    const late = state.approval?.by === 'merge-policy' && moved(before.baseTip);
    const lapse = state.approval?.head !== state.head ? 'sign' : state.approval.by !== 'merge-policy' ? '' : !currentPolicy()?.until ? 'sign' : checksProblem(state.pr) ? 'checks' : late ? 'sign' : '';
    if (lapse) { save({ approval: null }); output('route', lapse); break; }
    save({ mergingHead: state.head });
    const done = spawnSync('gh', ['pr', 'merge', state.pr, '--repo', parsePrUrl(state.pr).repo, `--${mergeMethod()}`, '--match-head-commit', state.head, '--delete-branch'], { encoding: 'utf8', env: ownEnv() });
    process.stdout.write(done.stdout ?? ''); process.stderr.write(done.stderr ?? '');
    const after = viewPr(state.pr);
    if (after.state === 'MERGED') { merged(after); break; }
    if (after.mergeable === 'CONFLICTING') {
      ask(`PR ${state.pr} 与目标分支 ${state.base} 有冲突，没有合并。把最新的 ${state.base} 合进 ${branch}，解决冲突并提交。流程会重跑检查并重新申请批准。`);
      output('route', 'fix');
      break;
    }
    fail(queued(after) ? `PR ${state.pr} 已进入合并队列，GitHub 还没合并：合并后恢复运行，会从这一步核实。` : `没有合并 ${state.pr}：${(done.stderr || done.stdout || after.state).trim().split('\n').at(-1)}`);
    break;
  }
  // 主 Agent 补的文字；选「这一项这次不跑」的，要它的流程都不跑。
  case 'filled': {
    const inputs = json('INPUTS', {}), needs = json('NEEDS', {}), fills = json('FILLS', []), dropped = new Set();
    (env.MISSING || '').split(',').filter(Boolean).forEach((id, i) => {
      if (fills[i]?.choice === 'skip') needs[id].forEach(hook => dropped.add(hook));
      else inputs[id] = noted(fills[i]) || fail(`合并后流程要的文字 ${id} 没有填写`);
    });
    outputs({ inputs: JSON.stringify(inputs), only: JSON.stringify(json('ONLY', []).filter(id => !dropped.has(id))) });
    break;
  }
  // 合并后流程的结果写成一行，放进结束输出。没有 RUNS 是它们没有全部成功。
  case 'ran': {
    const names = Object.fromEntries(json('JOINERS', []).map(option => [option.id, option.name])), runs = json('RUNS');
    output('line', runs ? `合并后的流程都成功了：${runs.map(run => names[run.workflow] ?? run.workflow).join('、')}` : `合并后的流程没有全部成功，详见 ${runLink} 的「合并后的流程」，请先处理`);
    break;
  }
  default: fail(`未知的开发步骤：${action}`);
}
