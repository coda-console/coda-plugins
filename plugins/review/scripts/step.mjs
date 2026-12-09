// What the scripts of the pull request's workflow share (../.coda/workflows/pull-request.bpmn): reading the values the
// process gives them, writing their outputs and summary, and asking GitHub where the pull request is based.
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { detailsBlock } from './details.mjs';

// A value the process gave as JSON (an object, or a step's outputs); none or unreadable is the fallback.
export const json = (name, fallback = null) => { try { return JSON.parse(process.env[name] || 'null') ?? fallback; } catch { return fallback; } };
export const output = (name, value) => {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<EOF_${name}\n${value ?? ''}\nEOF_${name}\n`);
};
export const summary = text => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`); };

// 「不改，带问题放行」的理由（简易开发的「处理评审意见」与 PR 生命流程的「核对放行理由」共用）：答复的备注去掉首尾空白；空白不放行，带着这句回到原卡。
// Agent 侧的卡已要求备注，这里是脚本侧的兜底。
export const releaseReason = answer => String(answer?.note ?? '').trim();
export const RELEASE_REASON_MISSING = '选「不改，带问题放行」必须在备注写明放行理由（为什么这些必须修可以不修、依据的规则；次要问题可附自行记录的 issue 链接）。这次没有放行，请重新答复。';
// 返工满三轮起每一轮都在主 Agent 的原卡上提醒（简易开发、PR 生命流程同一句话）：写实际返工了几轮，不推算评审序号。
export const overdue = reworks => `⚠ 已超三轮：已按评审意见返工 ${reworks} 轮，评审仍要求修改，返工效率已经很低。`
  + '如果不是非常大、绝对必须修的问题，这里就应该选「不改，带问题放行」，在备注写明放行理由；次要问题可按需自行记录 issue，把链接附在理由里（流程不强制建单）。'
  + '只有确认存在绝对必须修的大问题时才继续修。';

// A pull request's standard HTTPS address on any GitHub host (github.com or an Enterprise one): `https://host/owner/name/pull/N`
// and nothing else (`pull` in lower case, as gh has it); the host is lower-cased, at most 253 characters, and no IP literal (its last
// label is not all digits). Null for anything else.
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const PR_URL = new RegExp(`^[hH][tT][tT][pP][sS]://((?:${LABEL}\\.)+${LABEL})/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/pull/([1-9][0-9]*)$`);
export function parsePrUrl(url) {
  const at = PR_URL.exec(url ?? '');
  if (!at || [at[2], at[3]].some(part => part === '.' || part === '..')) return null;
  const [, , owner, name, number] = at, host = at[1].toLowerCase();
  if (host.length > 253 || /^\d+$/.test(host.split('.').at(-1))) return null;
  return { host, owner, name, repo: `${owner}/${name}`, number, url: `https://${host}/${owner}/${name}/pull/${number}` };
}

// The pull request at `url` as GitHub has it based now: its base branch, its repository's default branch (`main`), the merge
// target (`target`: the configured branch, or the default branch), and its number; asked a few times a few seconds apart.
// `error` says why when it cannot be read.
export async function baseOf(url, targetBranch = '') {
  const parsed = parsePrUrl(url);
  if (!parsed) return { error: '不是 GitHub 上的 PR，需要标准 HTTPS PR 地址' };
  let error = '';
  for (let i = 1; i <= 3; i++) {
    if (i > 1) await delay(3000);
    const done = spawnSync('gh', ['api', '--hostname', parsed.host, `repos/${parsed.repo}/pulls/${parsed.number}`, '--jq', '{base: .base.ref, main: .base.repo.default_branch}'], { encoding: 'utf8' });
    let read = null;
    try { read = done.status === 0 ? JSON.parse(done.stdout) : null; } catch {}
    if (read?.base && read?.main) return { base: read.base, main: read.main, target: targetBranch.trim() || read.main, number: parsed.number, host: parsed.host, repo: parsed.repo, url: parsed.url };
    error = (done.stderr || '').trim().split('\n').at(-1) || '没有读到';
  }
  return { error: `读不到 PR 的 base：${error}` };
}

// PR 生命流程写回 PR 正文的放行记录（release.mjs）。标记带本运行的 ID：作者正文里（比如代码围栏中的文档示例）出现的通用写法
// `<!-- coda:review-override -->` 或别的运行的标记都不是它，绝不替换；本运行的标记已在就原地替换那一段（重试、再次放行），没有就接在作者原文后面。
export const overrideMarkers = runId => [`<!-- coda:review-override:${runId} -->`, `<!-- /coda:review-override:${runId} -->`];
// 主 Agent 的意见在前；未关闭的必须修（openCount 条，清单 openList）冗长，收进默认收起的顶层 <details>，没有就不写。reason 由调用方先收束未闭合的围栏。
export const overrideRecord = ({ runId, head, reworks, openCount, openList, reason }) => {
  const [open, close] = overrideMarkers(runId);
  return [open, '### ⚠ 评审要求修改 · 主 Agent 带问题放行', `- **被评提交**：\`${head}\``, `- **已返工**：${reworks} 轮`, '',
    `**主 Agent 的意见**：\n${reason.split(/\r?\n/).map(line => `> ${line}`).join('\n')}`,
    ...Number(openCount) > 0 ? ['', detailsBlock(`未关闭的必须修（${Number(openCount)} 条）`, openList.trim())] : [], close].join('\n');
};
export const withOverrideRecord = (body, block, runId) => {
  const [open, close] = overrideMarkers(runId), text = String(body ?? ''), start = text.indexOf(open), end = start >= 0 ? text.indexOf(close, start) : -1;
  if (start >= 0 && end >= 0) return `${text.slice(0, start)}${block}${text.slice(end + close.length)}`;
  return text.trim() ? `${text.replace(/\s+$/, '')}\n\n${block}` : block;
};
