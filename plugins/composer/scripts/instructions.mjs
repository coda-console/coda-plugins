// 会话开场说明（contributes.instructions）：「启用旧版开发流程」关掉后 stdout 一个字节都不写，与流程的 coda:enabled 同一个开关。
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const INSTRUCTIONS = '合入默认分支前，每需求 workflow_run 带 confirm: true，message 写需求，开工再改。多仓环境在会话里开 deliver（仓不分主次），inputs 给 title、environmentMode（小修 simple，监督 develop）、expected（相对工作区根的挂载路径，空格分隔）；成员带 delivery 不再确认。单仓用 simple 或 develop（给 title）。';

// 设置没给或读不出都按默认启用。
export function instructions(raw = '') {
  let settings;
  try { settings = JSON.parse(raw); } catch {}
  return settings?.['composer.developmentWorkflows'] === false ? '' : `${INSTRUCTIONS}\n`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const text = instructions(process.env.CODA_PLUGIN_SETTINGS);
  if (text) process.stdout.write(text);
}
