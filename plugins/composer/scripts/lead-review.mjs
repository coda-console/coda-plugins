import { spawnSync } from 'node:child_process';
import { git } from './shared.mjs';

// 只识别这些入口支持的原生模型 ID。Antigravity 可选多厂模型，没给模型时无法确定厂商。
const models = {
  openai: /^(?:gpt-[56](?:\.\d+)?(?:-(?:codex(?:-mini)?|sol|asl|astra|terra|luna|mini|nano|pro|spark))?(?:-\d{8}|-\d{4}-\d{2}-\d{2})?|gpt-oss-(?:20b|120b))$/,
  anthropic: /^claude-(?:(?:opus|sonnet|haiku)-\d+(?:[.-]\d+)?(?:-\d{8})?|fable-5-1)(?:\[1m\])?$/,
  google: /^(?:gemini-[234](?:\.\d+)?-(?:pro|flash|flash-lite|neon|carbon)(?:-(?:preview|low|medium|high))?(?:-\d{2}-\d{2}|-\d{8})?|gemini-4-hydrogen)$/,
  xai: /^(?:grok-[34](?:\.\d+)?(?:-fast|-code-fast-1)?|grok-4\.7-build-fast)$/,
  moonshot: /^(?:kimi-k2(?:\.\d+|-thinking)?|kimi-code\/(?:kimi-for-coding(?:-highspeed)?|k3(?:-256k|\.1-pro(?:-highspeed)?)?))$/,
};
const agents = {
  codex: ['openai'],
  'claude-sdk': ['anthropic'],
  antigravity: ['google', 'anthropic', 'openai'],
  grok: ['xai'],
  kimi: ['moonshot'],
};
const modelNeutralOptions = { codex: ['service-tier', 'fast-mode'], 'claude-sdk': ['ultracode'], antigravity: ['thought_level'] };

export function vendorOf(selection) {
  const { agent, model, agentTarget, options } = selection ?? {};
  if (!Object.hasOwn(agents, agent) || agentTarget
    || Object.keys(options ?? {}).some(id => !modelNeutralOptions[agent]?.includes(id))) return null;
  const allowed = agents[agent];
  if (!model) return allowed.length === 1 ? allowed[0] : null;
  return allowed.find(vendor => models[vendor].test(model)) ?? null;
}

// 要归给执行会话的提交须在它从固定起点推进的第一父链上。合并带进来的历史须在已知引用内。
export function workerCommits(start, head, ...known) {
  if (!start || spawnSync('git', ['merge-base', '--is-ancestor', start, head]).status !== 0) return null;
  const first = git('rev-list', '--first-parent', head, '--not', start).split('\n').filter(Boolean);
  if (head !== start && (!first.length || git('show', '-s', '--format=%P', first.at(-1)).split(' ')[0] !== start)) return null;
  const introduced = git('rev-list', head, '--not', start, ...known).split('\n').filter(Boolean);
  const onWorkerChain = new Set(first);
  return introduced.every(sha => onWorkerChain.has(sha)) ? introduced : null;
}

export function heterogeneousCheck(lead, commits, sources) {
  const leadVendor = vendorOf(lead);
  if (!leadVendor) return { ok: false, reason: '无法确定开工主 Agent 的模型厂商' };
  let workers = 0;
  for (const sha of commits) {
    const source = sources?.[sha];
    if (!source) return { ok: false, reason: `提交 ${sha.slice(0, 12)} 缺少可核验的流程来源` };
    if (source.cleanSync) continue;
    const vendor = vendorOf(source.agent);
    if (!vendor) return { ok: false, reason: `提交 ${sha.slice(0, 12)} 的执行者厂商不明` };
    if (vendor === leadVendor) return { ok: false, reason: `提交 ${sha.slice(0, 12)} 的执行者与开工主 Agent 同厂（${vendor}）` };
    workers++;
  }
  return workers ? { ok: true, leadVendor } : { ok: false, reason: '没有可核验的执行者提交' };
}
