// 合并策略（设置 canon.mergePolicy）：至多一行 { until }。它不放行任何问题，只让本人开工、没有要本人定的那一批不必再点一次（canon.mjs 的 whyAsk）。
import { settings } from './shared.mjs';

const LIMIT = 7 * 24 * 60 * 60_000;
const ZONED = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

// 策略在 now（毫秒）时能不能用：{ until } 是有效，{ problem } 是不能用的原因，null 是没设。
export function mergePolicy(setting, now = Date.now()) {
  if (setting === undefined || setting === null || Array.isArray(setting) && !setting.length) return null;
  const [row] = Array.isArray(setting) && setting.length === 1 ? setting : [];
  if (typeof row !== 'object' || row === null || Object.keys(row).some(key => key !== 'until')) return { problem: '合并策略写得不对：只能有一行，且只有 until' };
  const [, local] = typeof row.until === 'string' && ZONED.exec(row.until) || [];
  // Date 会把 2 月 30 日、24:00 进位成下一个有效时刻：按 UTC 读回来对不上原文的不算。
  const end = local && new Date(`${local}Z`).toJSON()?.startsWith(local) ? Date.parse(row.until) : NaN;
  if (Number.isNaN(end)) return { problem: '合并策略写得不对：until 不是带时区的有效时间' };
  if (end <= now) return { problem: `合并策略已在 ${row.until} 到期` };
  return end > now + LIMIT ? { problem: `合并策略写得不对：到期时间 ${row.until} 超过现在起 7 天` } : { until: row.until };
}

// 此刻能不能按策略合并：{ until } 能；{ problem } 设了却不能，写明原因；null 没设。开工来历由宿主在每个脚本步骤给出（CODA_RUN_START）。
export function currentPolicy(env = process.env) {
  const policy = mergePolicy(settings()['canon.mergePolicy']);
  return policy?.until && env.CODA_RUN_START !== 'user' ? { problem: '这次不是你本人开工的（或 Coda 没有给出开工来历）' } : policy;
}

// 要不要本人批准的汇总（owner-decisions.mjs）：不能自动合并的原因。
export const decisionBlocks = ({ items, unknown }) => [items.length && `有 ${items.length} 项改动须你批准`, unknown.length && `有 ${unknown.length} 处说不清要不要你批准`].filter(Boolean);
// 批准卡上的那一段；没有理由也没有说不清的是空串。原文是仓里的检查写的，加引号写在行内。
export const decisionsText = ({ items, unknown }) => items.length || unknown.length
  ? ['### 须你批准的改动', ...items.map(text => `- 「${text}」`), ...unknown.map(why => `- 说不清：${why}`)].join('\n') : '';
