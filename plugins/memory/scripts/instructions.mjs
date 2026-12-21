// 会话开场指令（contributes.instructions）：按 CODA_WORKSPACE 与 CODA_WORKSPACE_MEMBERS 读工作区里的 .coda/memory.json，
// 有声明才给 Agent 一段说明；没有工作区或没有声明时 stdout 一个字节都不写（普通仓零影响）。
// 只依赖 lib/declarations.mjs，不加载引擎。坏的声明文件只报相对路径与原因，不带内容；成员清单不合规时报错（退出码 1）。
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readDeclarations } from '../lib/declarations.mjs';

// 没有声明返回空串；有声明时不超过 5 行。
export function formatInstructions(names, problems = []) {
  if (!names.length) return '';
  const several = names.length > 1;
  return [
    `当前工作区声明了研究记忆：${names.join('、')}。开工前调 memory_engine_wake（省略 name）${several ? '，对返回的 books 里 state 为 pending 的每本依次调 wake（带上它的 name 与 wakeLines），跳过 deferred 的，' : '，'}按 next 续调到 awake 为 true；返回 blocked 时先按 nap 提示压缩再重调。`,
    '宿主按权限父链判定能否调用：访客能否使用以宿主答复为准，访客事件派生的会话不可用。仅当记忆工具返回 forbidden 且提示「只接受本机机主会话的调用」时，立即跳过本轮研究记忆，不重试、不换方式读取，直接继续正常任务。其他 forbidden 按提示改用列出的本名或放弃这一步，不原样重试；其他错误按提示处理或转告用户（如 forget 只能在持有机本机使用、service_unavailable）。',
    `任何结果带 nap 时立刻调 memory_engine_nap（带上提示里的 name）完成压缩，再做别的。${several ? '声明了多本，note、nap、recall、zoom、forget 都要带 name。' : ''}`,
    '只记已在默认分支或本次改动确定会合入的长期结论，用 memory_engine_note 记成一行并附仓内出处。',
    `子 Agent 不得写记忆（不调 note、nap、forget）。详见 Skill research-memory。${problems.length ? `没有生效的声明：${problems.join('；')}。` : ''}`,
  ].join('\n');
}

// CODA_WORKSPACE_MEMBERS 是紧凑 JSON 数组；解析不了就原样交出去，由 readDeclarations 判为不合规。
export function membersFromEnv(text) {
  if (text === undefined) return undefined;
  try { return JSON.parse(text); } catch { return text; }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const root = process.env.CODA_WORKSPACE || undefined;
  const { names, problems, invalid } = await readDeclarations(root, root ? membersFromEnv(process.env.CODA_WORKSPACE_MEMBERS) : undefined);
  const text = formatInstructions(names, problems);
  if (text) process.stdout.write(`${text}\n`);
  else for (const problem of problems) console.error(`研究记忆：${problem}`);
  if (invalid) process.exitCode = 1;
}
