// 会话开场指令（contributes.instructions）：读 CODA_PLUGIN_SETTINGS 里的目录级设置（memory.enabled），打印一段说明给 Agent；
// 没启用研究记忆就什么都不打印。记忆按研究仓存在持有机的插件状态目录里，说明里不提目录，也不校验它：设置里的记忆目录是旧版仓内记忆目录，只用于首次导入，写法有误时由工具在导入时报错。
// 只读设置，不加载引擎（lib/service.mjs、lib/store.mjs、lib/optmem.mjs 都不 import）。
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readMachineSettings, readSettings } from '../lib/settings.mjs';

// 没启用返回空串；启用时不超过 5 行。
export function formatInstructions(settings = readSettings()) {
  if (!settings.enabled) return '';
  return [
    '当前目录已启用研究记忆：开工前先调 memory_engine_wake，按返回的 next 继续调，直到结果里 awake 为 true（返回 blocked 时先按 nap 提示压缩再重调）。',
    '同一 Git 仓库在空间里各机器、各检出的会话共用一份记忆，存在持有它的那台机器的插件状态目录里，不随仓库提交、没有备份；只记已在默认分支或本次改动确定会合入的结论，用 memory_engine_note 记成一行，附仓内出处。',
    '任何结果里带 nap 压缩提示时，立刻调 memory_engine_nap 完成压缩，再做别的。',
    '调用 memory_engine_* 工具时省略 target 与 project，插件自动找到这个仓的那份记忆；报 repo_conflict、holder_offline、discovery_incomplete 等状态错误时把消息转告用户，不要另记。',
    '子 Agent 不得写记忆（不调 note、nap、forget）。详见 Skill research-memory。',
  ].join('\n');
}

// 目录层设置叠上机器层的记忆目录：记忆目录以本机插件层为准，目录覆盖对它不生效。
export const settingsFromEnv = (raw, stateDir) => {
  let directory = {};
  try { directory = JSON.parse(raw || '{}') ?? {}; } catch {}
  return readSettings({ ...directory, ...readMachineSettings(stateDir) });
};

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const text = formatInstructions(settingsFromEnv(process.env.CODA_PLUGIN_SETTINGS, process.env.CODA_PLUGIN_STATE));
  if (text) console.log(text);
}
