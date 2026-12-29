// 等 PR 的 GitHub 检查跑完（scripts/github-checks.mjs 直接运行，develop.bpmn「等 GitHub 检查」），以及不等待地读一次（deliver.mjs 自动签署前，以及两条流程自动签署后、合并前）。
// 检查还没登记时等 120 秒，仍没有就按没有 CI 通过。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fail, outputs, ownEnv, summary } from './shared.mjs';

const VERDICT = { pass: '通过', fail: '没通过', cancel: '取消了', skipping: '跳过', pending: '还在跑' };
export const checkLine = check => `- ${check.name}：${VERDICT[check.bucket] ?? check.state}${check.description ? `，${check.description}` : ''}`;
// 现在的检查：gh 有没跑完的退出 8、有没通过的退出 1，输出照样是列表；一项都没有是 []，读不到是 null。
function read(url) {
  const done = spawnSync('gh', ['pr', 'checks', url, '--json', 'name,state,bucket,description,link'], { encoding: 'utf8', env: ownEnv(), timeout: 20_000 });
  try { const list = JSON.parse(done.stdout); if (Array.isArray(list)) return list; } catch { /* 往下看是不是没有检查 */ }
  return /no checks reported/i.test(done.stderr ?? '') ? [] : null;
}

// 不等待：这个 PR 现在的检查为什么不算全部通过，通过是空串。
export function checksProblem(url) {
  const list = read(url);
  if (!list) return 'GitHub 检查读不到';
  const bad = list.filter(check => !['pass', 'skipping'].includes(check.bucket));
  return bad.length ? `GitHub 检查没有全部通过：${bad.map(check => check.name).join('、')}` : '';
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const every = (Number(process.env.EVERY) || 10) * 1000;
  let list, unread = 0;
  for (let waited = 0; ; waited += every) {
    list = read(process.env.URL);
    unread = list ? 0 : unread + 1;
    if (unread >= 5) fail('读不到 PR 的检查');
    if (list?.length ? !list.some(check => check.bucket === 'pending') : list && waited >= 12 * every) break;
    await delay(every);
  }
  const passed = list.every(check => ['pass', 'skipping'].includes(check.bucket)), lines = list.map(checkLine).join('\n');
  outputs({ passed, lines });
  summary(`## GitHub 检查：${!list.length ? '没有检查' : passed ? '都通过了' : '有没通过的'}\n${lines}`);
}
