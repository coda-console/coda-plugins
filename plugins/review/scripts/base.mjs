import { baseOf, output, summary } from './step.mjs';

const read = await baseOf(process.env.URL, process.env.TARGET);
if (read.error) { console.error(read.error); process.exit(1); }
const stacked = read.base !== read.target;
output('stacked', stacked);
output('base', read.base);
output('target', read.target);
if (stacked) summary(`## 叠放\n\nbase 是 ${read.base}，不是合并目标分支 ${read.target}，只合并进目标分支：等下层 PR 合并、base 改到 ${read.target} 后接着走。` +
  `仓库开了合并后删分支时 GitHub 会自己改；没开就用 \`gh pr edit ${read.url} --base ${read.target}\` 改。流程不会自动修改 PR 的 base。`);
