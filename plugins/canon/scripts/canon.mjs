// 流程 canon（canon.bpmn）的各机械步骤：一个意图从开工到结束的台账、收 PR、汇总检查、批准卡、按顺序合并、收尾。判断都在核验者那里（canon-verify.mjs），这里只搬运。
// 台账是产物 canon.json，每次整份原子写。每一步都先落盘再写输出，中断后重跑结果一样。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeFences, detailsBlock } from './details.mjs';
import { defaults, missingText, PAGE, ticked } from './hooks.mjs';
import { ownerDecisions } from './owner-decisions.mjs';
import { currentPolicy, decisionBlocks, decisionsText } from './policy.mjs';
import { byOwner, clip, fail, followers, json, mergedDrift, mergeMethod, outputs, ownEnv, ownerContext, parsePrUrl, prDrift, queued, saveAtomic, self, short, tryGit, trySelf, viewPr } from './shared.mjs';

const env = process.env, path = join(env.CODA_ARTIFACTS, 'canon.json');
const ledger = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
const save = (values = {}) => saveAtomic(path, Object.assign(ledger, values));
const answer = json('ANSWER', {}), note = String(answer.note ?? '').trim(), results = json('RESULTS', []);

// 出问题只有这一条路：记下原因，回到「交上改动」。退回过，批准就作废：合并只紧跟在记下批准之后。news 是核验者还没听说的事，它下次接着看时一并告诉它。
function back(why) {
  for (const pr of ledger.prs) delete pr.approved;
  save({ back: why, news: ledger.news.at(-1) === why ? ledger.news : [...ledger.news, why] });
  outputs({ route: 'back' });
}
const nameOf = pr => `${pr.repo.split('/').slice(1).join('/')} 的 ${pr.url}`;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const mergedOf = url => ledger.merged.find(pr => same(pr.url, url));
// 核验者说要合的 PR，按它给的顺序。
const chosen = () => ledger.verdict.merge.map(url => ledger.prs.find(pr => pr.url === url));
// 多实例的一份占一行、各项以空格隔开：表达式读不了 JSON，只能拆文字。值里不能有空格，JSON 的空格写成转义。
const rows = list => list.map(fields => fields.join(' ')).join('\n');
const packed = value => JSON.stringify(value).replaceAll(' ', '\\u0020');

// 多实例子流程最近一轮第 i 份里，这几个节点失败的原因与它调用的子运行；没有失败的是 null。几份同时跑，不能取最后一个实例。
function failureIn(scope, i, nodes) {
  const history = node => self('node-history', { run: env.GITHUB_RUN_ID, node }).instances;
  const all = history(scope), round = all.findLast(x => x.iteration === undefined), part = all.findLast(x => x.parent === round?.executionId && x.iteration === i);
  return nodes.flatMap(history).findLast(x => part && x.parent === part.executionId && x.state === 'failed') ?? null;
}
const both = base => [`${base}-project`, `${base}-instance`];
const failedRuns = ({ called = [], error }) => called.filter(({ state }) => state !== 'succeeded').map(({ workflow, run }) => `${workflow}（coda://workflow-runs/${run}）`).join('、') || error || '读不到原因';

// —— 收下 PR ——
const LINK = /https:\/\/[^\s/]+\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;
// origin 写成与清单、PR 地址一样的「主机/owner/仓名」。
const originRepo = () => (tryGit('remote', 'get-url', 'origin') ?? '').replace(/^\w+:\/\//, '').replace(/^[^@/]*@/, '').replace(/^([^/:]+):/, '$1/').replace(/(\.git)?\/?$/, '');
// 这个仓怎么找：先查会话的清单（环境工作区给仓实例，按目录开的给项目），再看是不是本次运行自己的仓。
function placeOf(repo) {
  const member = json('SNAPSHOT')?.members?.find(m => m.repo && same(m.repo, repo) && (m.instanceId || m.projectId));
  if (member) return { kind: member.instanceId ? 'instance' : 'project', id: member.instanceId ?? member.projectId, project: member.projectId ?? '' };
  const own = same(originRepo(), repo) && self('run', { run: env.GITHUB_RUN_ID }).project;
  return own ? { kind: 'project', id: own, project: own } : null;
}
// 一个链接 → { pr }、{ done }（已经合并，不用再做什么）或 { problem }。
function receive(link) {
  const at = parsePrUrl(link);
  // viewPr 读不到就整步退出，所以先问一声：写错的链接要能退回去改。
  const found = at && spawnSync('gh', ['pr', 'view', at.url, '--json', 'number'], { encoding: 'utf8', env: ownEnv() });
  if (found?.status !== 0) return { problem: `${link} 读不到：${found?.stderr?.trim().split('\n').at(-1) || '不是标准的 PR 地址'}` };
  if (mergedOf(at.url)) return { done: true };
  const live = viewPr(at.url), started = ledger.started.find(pr => same(pr.url, at.url)), no = why => ({ problem: `${at.url} ${why}` });
  if (live.state === 'MERGED') {
    if (!started || mergedDrift(live, started).length) return no('在流程之外合并了');
    landed(started, live);
    return { done: true };
  }
  if (live.state !== 'OPEN') return no('没有开着');
  if (queued(live)) return no('在合并队列里，或开了自动合并：等它合完再交，或先在 GitHub 取消');
  if (live.mergeable === 'CONFLICTING') return no(`和 ${live.baseRefName} 有冲突`);
  const place = placeOf(at.repo), taken = place?.project && followers(place.project, at.url);
  if (!place) return no(`所在的仓 ${at.repo} 不在这个会话里（或没有登记成项目），跑不了它的检查`);
  if (taken) return no(`被进行中的 pull-request 运行接管了：${taken}。先处理它；开 PR 时去掉 CODA_THREAD_ID 就不会被接管`);
  return { pr: { url: at.url, number: at.number, repo: at.repo, base: live.baseRefName, head: live.headRefOid, ...place } };
}

// —— 合并 ——
// 记成已合并。settled 由「收尾」写：在那之前中断，重跑照样列出它要同步、要跑的流程。
function landed(pr, live) {
  ledger.merged.push({ ...pr, commit: live.mergeCommit.oid });
  save({ started: ledger.started.filter(other => !same(other.url, pr.url)) });
}
// 自动合并没有人再看一眼，发起前一刻核对：策略还有效，目标分支还是保护检查看过的那个提交（或这条运行刚合进去的），GitHub 检查还是过的。返回变了什么，没变是空串。
function changed(pr, live) {
  const policy = currentPolicy(), own = ledger.merged.findLast(other => same(other.repo, pr.repo) && other.base === pr.base)?.commit;
  if (!policy?.until) return `合并策略已经失效（${policy?.problem ?? '设置已清空'}）`;
  if (!live.baseTip || ![pr.needs.base, own].includes(live.baseTip)) return `保护检查之后，目标分支 ${pr.base} 又变了（查的是 ${short(pr.needs.base)}，现在是 ${short(live.baseTip) || '读不到'}）`;
  return ['', 'SUCCESS'].includes(live.checks) ? '' : `GitHub 检查变了，现在${['PENDING', 'EXPECTED'].includes(live.checks) ? '还在跑' : '没有通过'}（${live.checks}）`;
}
// 合一个，返回没合成的原因，合成了（含中断前已经合成的）是空串。先看 GitHub 现状；先落盘「发起过」再发起，重跑凭它认出自己合的，不会合第二次。
function mergeOne(pr) {
  if (mergedOf(pr.url)) return '';
  const mine = () => ledger.started.some(other => other.url === pr.url && other.head === pr.head);
  let live = viewPr(pr.url), said = '';
  if (live.state === 'OPEN' && !queued(live)) {
    const drift = [...prDrift(live, pr), live.mergeable === 'CONFLICTING' && `和 ${pr.base} 有冲突`].filter(Boolean);
    if (drift.length) return `和核验过的不一样了：${drift.join('；')}`;
    const why = pr.by === 'policy' && changed(pr, live);
    if (why) return `${why}，没有自动合并`;
    // 以前发起过的也换成这一次的：勾了哪些流程，以最近一次批准为准。
    save({ started: [...ledger.started.filter(other => !same(other.url, pr.url)), pr] });
    const done = spawnSync('gh', ['pr', 'merge', String(pr.number), '--repo', pr.repo, `--${pr.method}`, '--match-head-commit', pr.head], { encoding: 'utf8', env: ownEnv() });
    process.stdout.write(done.stdout ?? ''); process.stderr.write(done.stderr ?? '');
    said = (done.stderr || done.stdout || '').trim().split('\n').at(-1);
    live = viewPr(pr.url);
  }
  if (live.state === 'MERGED') {
    if (!mine() || mergedDrift(live, pr).length) return '在流程之外合并了';
    landed(pr, live);
    return '';
  }
  return queued(live) ? '进了合并队列（或开了自动合并），还没合：等它合完，再交一次同一个链接' : `没有合并：${said || live.state}`;
}

// —— 卡片文字 ——
const BY = { owner: '机主批准', policy: '自动合并' };
const mergedText = () => ledger.merged.length && `### 已经合并的\n${ledger.merged.map(pr => `- ${pr.url} → ${short(pr.commit)}（${BY[pr.by]}）`).join('\n')}`;
const section = list => list.filter(Boolean).join('\n\n');
const TODO = `### 要做什么
1. 照意图改，推上去，开好 PR，正文写清做了什么、哪些没验，核验者会去看。改几个仓就开几个，也可以先交一部分。合进哪个分支，在那个仓里运行 \`canon-target-branch\` 查。
2. 开 PR 用 \`env -u CODA_THREAD_ID gh pr create …\`：不去掉它，别的流程会接管这个 PR。
3. 选「交上」，备注里每行一个 PR 链接就行，正文里写过的不用再写。

之后会跑检查、核验，由机主批准合并，或按机主设的合并策略自动合并。没过或要改，会带着原因回到这张卡。`;
// 各 PR 合并后的流程列成勾选项，默认勾选的排前面。
function optionsOf(prs) {
  return prs.flatMap((pr, i) => pr.offered.map((offer, k) => ({ pr: pr.url, workflow: offer.id, label: offer.name ?? offer.id, option: {
    id: `o_${i}_${k}`, name: clip(`[${i + 1}] ${offer.name ?? offer.id}`, 40), default: offer.default === true, ...offer.detail && { detail: clip(offer.detail, 200) },
    ...offer.inputs?.length && { inputs: offer.inputs.map((input, j) => ({ id: `i_${i}_${k}_${j}`, label: clip(input.label || input.id, 40) })) } },
    inputs: (offer.inputs ?? []).map(({ id }) => id) }))).sort((a, b) => b.option.default - a.option.default);
}
// 勾选项里的文字输入换回流程自己的参数名。
const hooksOf = (picked, pr) => picked.flatMap(({ id, inputs }) => {
  const found = ledger.options.find(({ option }) => option.id === id);
  return found.pr === pr.url ? { workflow: found.workflow, label: found.label, inputs: Object.fromEntries(Object.entries(inputs).map(([key, text]) => [found.inputs[key.split('_').at(-1)], text])) } : [];
});
const picks = given => { const options = ledger.options.map(({ option }) => option); return ticked(options, given ?? defaults(options)); };
// 记下批准：合哪个提交、跑哪些流程、谁批的。机主点的和自动合并的都走这里。
function approve(picked, by) {
  for (const pr of chosen()) Object.assign(pr, { approved: pr.head, hooks: hooksOf(picked, pr), by });
  save({ retry: '' });
  outputs({ route: 'merge' });
}
// 这一批为什么要问机主：没设合并策略是 null；设了就逐条列原因，一条都没有就自动合并。
function whyAsk(unlisted) {
  const policy = currentPolicy(), { missing } = picks();
  return policy && [policy.problem, ledger.declined && '你在这次运行里选过「暂不合并」', ledger.verdict.ask && '核验者说有要你拿主意的',
    ...ledger.prs.flatMap(pr => decisionBlocks(pr.needs).map(why => `${pr.repo}#${pr.number} ${why}`)),
    unlisted.length && `没列出来合并后的流程：${unlisted.join('、')}`, missing.length && `默认勾选的流程要填字：${missingText(missing)}`].filter(Boolean);
}

const unsettled = () => ledger.merged.filter(pr => !pr.settled);
const actions = {
  ask() {
    if (!ledger.v) begin();
    outputs({ body: section([ledger.back && `### 为什么回到这里\n${closeFences(ledger.back)}`, mergedText(), `### 意图\n${closeFences(ledger.intent.text)}`, TODO]) });
  },
  // 一个没通过就整批退回，一次写清全部原因。
  take() {
    const links = [...new Set(note.match(LINK) ?? [])], words = note.split('\n').filter(line => !line.trim() || line.replace(LINK, '').replace(/[-*\s]/g, '')).join('\n').trim();
    const taken = links.map(receive), problems = taken.flatMap(({ problem }) => problem ?? []), prs = taken.flatMap(({ pr }) => pr ?? []);
    if (!links.length) return back('备注里没有 PR 链接：每行写一个，例如 https://github.com/owner/repo/pull/1。');
    if (problems.length) return back(`交上来的 PR 收不下：\n${problems.map(problem => `- ${problem}`).join('\n')}`);
    // 交的都已经合了：不用再看，直接去收尾，还差什么由「收尾」说。
    if (!prs.length) return outputs({ route: 'merge' });
    save({ prs, words, verdict: null, judged: null, retry: '', stop: '' });
    outputs({ route: 'checks', prs: rows(prs.map(pr => [pr.kind, pr.id, pr.head, pr.url])) });
  },
  checked() {
    const broken = ledger.prs.flatMap((pr, i) => results[i]?.passed === true ? [] : `- ${nameOf(pr)}：${failedRuns(failureIn('checks', i, both('check')) ?? {})}`);
    if (broken.length) return back(`项目检查没过，用 workflow_status 看失败的步骤和日志：\n${broken.join('\n')}`);
    ledger.prs.forEach((pr, i) => { pr.checks = JSON.parse(results[i].runs); });
    save();
    outputs({ route: 'verify' });
  },
  // 保护检查对着目标分支此刻的提交跑。几个 PR 同时走到这里，所以只写输出，不写台账。
  tip() {
    outputs({ tip: viewPr(env.URL).baseTip });
  },
  // 检查看这一批的每个 PR，几份结果的次序就是 ledger.prs 的；变没变只看要合的。
  gated() {
    const broken = ledger.prs.flatMap((pr, i) => {
      if (results[i]?.passed === true) return [];
      const premerge = failureIn('gates', i, both('premerge'));
      return `- ${nameOf(pr)}：${premerge ? `合并前检查 ${failedRuns(premerge)}` : `GitHub 检查\n${(results[i]?.lines || '- 读不到').replace(/^/gm, '  ')}`}`;
    });
    if (broken.length) return back(`合并前的检查没过：\n${broken.join('\n')}`);
    const prs = chosen(), live = prs.map(pr => viewPr(pr.url));
    const moved = prs.flatMap((pr, i) => [live[i].state !== 'OPEN' && '没有开着', ...prDrift(live[i], pr), live[i].mergeable === 'CONFLICTING' && `和 ${pr.base} 有冲突`].filter(Boolean).map(why => `- ${nameOf(pr)}：${why}`));
    if (moved.length) return back(`PR 和核验过的不一样了：\n${moved.join('\n')}`);
    ledger.prs.forEach((pr, i) => { pr.premerge = JSON.parse(results[i].premerge); });
    save();
    outputs({ route: 'guard' });
  },
  card() {
    const prs = chosen(), method = mergeMethod(), { say, done } = ledger.verdict;
    // 结果的次序是 ledger.prs 的；这次不合的也查过，要机主批的照样写出来。
    ledger.prs.forEach((pr, i) => Object.assign(pr, { method, needs: needsOf(pr, i), offered: JSON.parse(results[i].list || '[]'), digest: results[i].digest }));
    const unlisted = prs.filter(pr => !pr.digest).map(pr => pr.repo);
    save({ options: optionsOf(prs) });
    // 一批只判一次：中断重跑、答复不算数重新出卡，都照第一次的结论。
    save({ judged: ledger.judged ?? { why: whyAsk(unlisted) } });
    const { why } = ledger.judged, left = ledger.options.length - PAGE;
    if (why?.length === 0) return approve(picks().picked, 'policy');
    outputs({ route: 'approve', options: JSON.stringify(ledger.options.slice(0, PAGE).map(({ option }) => option)), body: section([
      why && `**这次没有自动合并：**\n${why.map(one => `- ${one}`).join('\n')}`, ledger.retry && `**上次没有批成：${ledger.retry}**`, !ledger.intent.confirmed && '**这份意图是 Agent 写的，还没经你确认。**',
      `### 核验者怎么说\n${closeFences(say)}\n\n核验者：${ledger.who}${done ? '' : '。它认为合完这些，意图还没有做完，之后会接着做'}`,
      `### 要合并的，按这个顺序\n${prs.map((pr, i) => `${i + 1}. ${pr.url}\n   合进 ${pr.base}，提交 ${short(pr.head)}，方式 ${pr.method}`).join('\n')}`,
      ...ledger.prs.map(pr => { const text = decisionsText(pr.needs); return text && `**${pr.repo}#${pr.number}**${prs.includes(pr) ? '' : '（这次不合）'}\n\n${text}`; }),
      unlisted.length && `没列出来合并后的流程：${unlisted.join('、')}。这次不跑，要跑就合并后另外发起。`,
      left > 0 && `合并后的流程只列出前 ${PAGE} 项，还有 ${left} 项没列，要跑就合并后另外发起。`, mergedText(), !why && '没有设合并策略，所以由你批准。', detailsBlock('意图原文', ledger.intent.text)]) });
  },
  approved() {
    const again = why => { save({ retry: why }); outputs({ route: 'card' }); };
    if (!byOwner(answer)) return again('答复的不是机主本人，不算');
    if (answer.choice !== 'approve') {
      ledger.declined = true; // 亲口说过不要合，这条运行之后都由机主批。
      return back(`机主选了暂不合并。${note ? `机主说：\n\n${note}` : '没有写原因。'}`);
    }
    const { picked, missing } = picks(answer);
    if (missing.length) return again(`勾了的流程要填字：${missingText(missing)}`);
    approve(picked, 'owner');
  },
  merge() {
    let stop = '';
    for (const pr of (ledger.verdict ? chosen() : []).filter(pr => pr.approved === pr.head)) {
      const why = mergeOne(pr);
      if (why) { stop = `${nameOf(pr)} ${why}`; break; }
    }
    save({ stop });
    const fresh = unsettled();
    outputs({ repos: rows(fresh.map(pr => [pr.kind, pr.id, pr.base, pr.commit, pr.repo])),
      hooks: rows(fresh.flatMap(pr => pr.hooks.map(hook => [pr.kind, pr.id, pr.commit, packed([hook.workflow]), pr.digest, packed(hook.inputs)]))) });
  },
  finish() {
    settle();
    const { title, merged, stop } = ledger, verdict = ledger.verdict ?? { merge: [], done: false, say: '还没有看过这一批。' }, failed = failedHooks(merged);
    const left = verdict.merge.filter(url => !mergedOf(url)), said = failed.length && `没成功的合并后流程：\n${failed.map(({ repo, workflow, reason }) => `- ${repo} 的 ${workflow}：${reason}`).join('\n')}`;
    if (stop || left.length) return back(section([stop ? `合并停下了：${stop}。后面的没有合，要重新交上、重新核验。` : `还有核验者说要合的没有合：${left.join('、')}。要重新交上、重新核验。`, said]));
    // 最近这一批是自动合的：机主没看过核验者的话，当批就请主 Agent 转告。
    const unseen = verdict.merge.some(url => mergedOf(url).by === 'policy');
    if (!verdict.done) return back(section([`这一批已经合并，意图还没有做完。${unseen ? '这一批是自动合并的，机主没有看过批准卡，请主 Agent 把下面核验者的话转告机主。' : ''}核验者说：\n\n${verdict.say}`, said]));
    const waiting = ledger.started.flatMap(stillComing);
    if (waiting.length) return back(section([`这些 PR 发起过合并，还没收尾，现在不能结束：\n${waiting.join('\n')}`, said]));
    const relay = unseen && `### 请转告机主：核验者的话\n最后这一批是自动合并的，机主没有看过批准卡。\n\n${closeFences(verdict.say)}`;
    const result = { v: 1, title, prs: merged.map(({ url, repo, base, head, commit, by }) => ({ url, repo, base, head, commit, by })), failed, summary: section([mergedText(), said, relay]) };
    outputs({ route: 'done', result: JSON.stringify(result) });
  },
};
// 发起过合并的 PR，要么合上、要么关掉，流程才结束：还差一步的写成一行，说明怎么办。关掉了、合上的不是核验过的提交，不挡。
function stillComing(pr) {
  const live = viewPr(pr.url), line = text => `- ${nameOf(pr)}：${text}`;
  if (live.state === 'MERGED') return mergedDrift(live, pr).length ? [] : line('已经合上了，再交一次它的链接');
  if (live.state !== 'OPEN') return [];
  return line(queued(live) ? '还在合并队列里，或开了自动合并：等它合上，再交一次它的链接' : '没有合上，也不在合并队列里：要合就再交它的链接，不要了就关掉它');
}
// 第一次进来：定下意图，建台账。
function begin() {
  const { intent } = ownerContext(), text = intent.text?.trim() || fail('发起时要写意图：workflow_run 的 message 写清为什么、做成什么样、不做不动。');
  const title = clip(env.TITLE?.trim() || text.split('\n')[0].replace(/^#+\s*/, ''), 60);
  save({ v: 1, title, intent: { text, confirmed: intent.confirmed }, back: '', news: [], session: null, who: '', prs: [], words: '', verdict: null, judged: null, declined: false, options: [], retry: '', stop: '', started: [], merged: [] });
}
// 要机主批的改动：保护检查没成功不算没过，由 ownerDecisions 记成说不清。
function needsOf(pr, i) {
  const { approval, tip } = results[i];
  const lost = !tip ? { error: '读不到目标分支现在的提交' } : approval ? null : failureIn('guard', i, both('approval')) ?? { error: '读不到原因' };
  const runs = !lost ? JSON.parse(approval) : (lost.called ?? []).map(({ run, workflow, state }) => ({ workflow, runId: run, state }));
  return ownerDecisions({ base: pr.base, baseSha: tip, head: pr.head, approval: runs, check: pr.checks, premerge: pr.premerge, approvalFailed: Boolean(lost), approvalError: lost?.error ?? '' },
    run => { const found = trySelf('run', { run }); return found?.spec && { state: found.state, plugin: found.plugin, commit: found.spec.commit, inputs: found.spec.inputs, outputs: found.status.outputs }; });
}
// 把同步与各流程的结果记到刚合并的 PR 上，顺序与「合并」给出的两份列表一样。
function settle() {
  const synced = json('SYNCED', []), ran = json('HOOKS', []), fresh = unsettled();
  fresh.forEach((pr, i) => { pr.sync = synced[i] ?? null; });
  fresh.flatMap(pr => pr.hooks).forEach((hook, i) => {
    const broken = ran[i]?.passed === true ? null : failureIn('after', i, both('hook')) ?? {};
    if (broken) Object.assign(hook, { failed: failedRuns(broken), run: broken.called?.[0]?.run ?? '' });
  });
  for (const pr of fresh) pr.settled = true;
  save();
}
const failedHooks = merged => merged.flatMap(pr => pr.hooks.filter(hook => hook.failed).map(hook => ({ repo: pr.repo, workflow: hook.label, run: hook.run, reason: hook.failed })));

actions[process.argv[2]]();
