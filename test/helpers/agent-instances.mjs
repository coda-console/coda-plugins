// Agent 实例引用（coda://agents/<UUID>）的测试辅助：本机实例与借来的（别台的）实例，以及假的 `coda` 命令，
// 照 Coda 后端 adapters/coda/resources.mjs 的 `coda resources explain <引用>` 输出它们的字段（agent 是实现 ID，title 是名字）；
// 表里没有的引用像后端那样以 1 结束。
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IMPLS = ['codex', 'claude-sdk', 'kimi', 'grok', 'opencode', 'antigravity', 'cursor'];
const TITLES = { codex: 'Codex', 'claude-sdk': 'Claude', kimi: 'Kimi', grok: 'Grok', opencode: 'OpenCode', antigravity: 'Antigravity', cursor: 'Cursor' };

/** 实现 ID 的本机实例（`borrowed`：别台借来的那条）的引用。 */
export const instance = (impl, borrowed = false) =>
  `coda://agents/${borrowed ? 'b' : 'a'}0000000-0000-4000-8000-${String(IMPLS.indexOf(impl) + 1).padStart(12, '0')}`;

const table = Object.fromEntries(IMPLS.flatMap(impl => [false, true].map(borrowed => [instance(impl, borrowed),
  { impl, title: TITLES[impl], where: borrowed ? 'rig' : '本机' }])));

/** 在 `bin` 里写假的 `coda`（只答 `resources explain <引用>`），把 `bin` 放在 PATH 前面就能用。 */
export function fakeCoda(bin) {
  const path = join(bin, 'coda');
  writeFileSync(path, `#!${process.execPath}\n` + String.raw`
const table = ${JSON.stringify(table)};
const [group, command, ref] = process.argv.slice(2), found = table[ref];
// 插件模块经 coda self 回答的运行记录（照 CODA_RUNS 按运行 ID 取、CODA_FOLLOWERS 是跟着 PR 的运行、CODA_HISTORY 是按节点的失败实例）；问过什么记在 $FIXTURE/coda-calls。
if (group === 'self') {
  const env = process.env, input = JSON.parse(ref), run = JSON.parse(env.CODA_RUNS || '{}')[input.run];
  if (env.FIXTURE) require('node:fs').appendFileSync(env.FIXTURE + '/coda-calls', JSON.stringify(process.argv.slice(2)) + '\n');
  if (command === 'run') { if (!run) { console.error('运行不存在或宿主暂不可用'); process.exit(1); } console.log(JSON.stringify({ id: input.run, ...run })); }
  else if (command === 'pull-request-runs') console.log(JSON.stringify({ runs: JSON.parse(env.CODA_FOLLOWERS || '[]') }));
  else if (command === 'node-history') console.log(JSON.stringify({ instances: JSON.parse(env.CODA_HISTORY || '{}')[input.node] ?? [] }));
  else process.exit(9);
  process.exit(0);
}
if (group !== 'resources' || command !== 'explain' || !found) { console.error('这台找不到 ' + ref); process.exit(1); }
console.log('Agent：' + found.title + ' · ' + found.where);
console.log('用法：开会话时 spawn（或 new_session）的 agent 原样写这个引用 ' + ref + '，不用换成 Agent 的 ID（这里是 ' + found.impl + '）');
console.log('字段：\n  agent  ' + found.impl + '\n  title  ' + found.title + '\n  plugin  ' + found.impl);
console.log('来源：' + found.where);
`);
  chmodSync(path, 0o755);
  return path;
}
