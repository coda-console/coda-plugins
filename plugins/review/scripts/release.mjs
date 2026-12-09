// 「处理评审意见」选「不改，带问题放行」（../.coda/workflows/pull-request.bpmn「核对放行理由」）：放行理由必填（step.mjs 的 releaseReason，与简易开发共用）。
// 空白理由不放行，带着原因回到那张卡；TOKEN 是这次评审实例（提交与这条运行第几次评审），原因只在同一次评审的卡上显示，同一个提交换了 base 重评时
// 不会带出旧提示。有理由就交给放行出口；给了 PR 地址（PR）时先把放行记录写回 PR 正文：被评提交（HEAD）、已返工轮数（REWORKS）、未关闭的必须修
// （OPEN_LIST，review.mjs 的逐条清单）与理由，夹在带本运行 ID（GITHUB_RUN_ID）的 HTML 注释标记之间（step.mjs overrideMarkers），作者的原文不动
// （正文里的通用标记示例也不动），重试或再次放行时只替换本运行写的那一段。
// 读写正文都走 `gh api …/pulls/<编号>`（改正文不会引发 pull_request.edited，那只在 base 变时有）；写不进去这一步失败，不当作已放行。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeFences } from './details.mjs';
import { RELEASE_REASON_MISSING, json, output, overrideRecord, parsePrUrl, releaseReason, withOverrideRecord } from './step.mjs';

const answered = releaseReason(json('ANSWER', {})), reason = closeFences(answered);
const pr = answered && process.env.PR ? parsePrUrl(process.env.PR) : null;
if (pr) {
  const gh = (...args) => {
    const done = spawnSync('gh', ['api', '--hostname', pr.host, `repos/${pr.repo}/pulls/${pr.number}`, ...args], { encoding: 'utf8' });
    if (done.status !== 0) { console.error(`没能把放行记录写回 PR ${pr.url}：${(done.stderr || done.error?.message || '').trim().split('\n').at(-1)}`); process.exit(1); }
    return done.stdout;
  };
  const body = gh('--jq', '.body // ""').replace(/\n$/, '');
  const file = join(mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'release-')), 'body.json');
  const runId = process.env.GITHUB_RUN_ID ?? '';
  writeFileSync(file, JSON.stringify({ body: withOverrideRecord(body, overrideRecord({ runId, head: process.env.HEAD ?? '', reworks: process.env.REWORKS || '0', openCount: process.env.OPEN_COUNT, openList: process.env.OPEN_LIST ?? '', reason }), runId) }));
  gh('-X', 'PATCH', '--input', file);
}
output('route', answered ? 'released' : 'fix');
output('reason', reason);
output('token', process.env.TOKEN ?? '');
output('feedback', answered ? '' : RELEASE_REASON_MISSING);
