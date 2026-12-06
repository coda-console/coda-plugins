// 出借机上某个 Agent 的剩余套餐额度，脱敏后给好友看。只读本机已有的缓存（coda/agent-quota@1、coda/resource@1），
// 绝不启动 CLI、也不主动采样。返回值逐字段拼出来：只有 status、reason、observedAt 与各窗口的 label、remainingFraction、resetsAt；
// 账号标识、邮箱、资源名、版本号、按钮、登录入口与上游错误文案都不会带出去。
export const QUOTA = 'coda/agent-quota@1', RESOURCE = 'coda/resource@1';

// 额度来自单登录 `coda/resource@1` 资源的插件；Codex 隔离入口走 Responses / API key，没有 ChatGPT 登录额度；其余插件走 `coda/agent-quota@1`。
const RESOURCE_PLUGINS = new Set(['antigravity']);

const unavailable = reason => ({ status: 'unavailable', reason, windows: [] });
// 重置时刻已过（或读不出）的窗口，那之后用掉多少看不到：未知，不当作满也不当作空。
const passed = (at, now) => !(Date.parse(at) > now);
const slot = (label, remainingFraction, resetsAt) => ({ label, remainingFraction, ...(typeof resetsAt === 'string' ? { resetsAt } : {}) });

function fromQuota(entries, plugin, now) {
  const own = entries.filter(entry => entry.spec.plugin === plugin);
  if (!own.length) return unavailable('empty');
  // 账号的窗口都过了重置点，就不知道还剩多少。
  const live = own.filter(entry => Object.values(entry.spec.windows).some(one => !passed(one.resetsAt, now)));
  if (!live.length) return unavailable('expired');
  // 本机有几个账号的额度，就不能断定隔离运行时用的是哪一个。
  if (live.length > 1) return unavailable('ambiguous');
  const { windows, observedAt } = live[0].spec;
  return { status: 'ok', observedAt, windows: Object.values(windows).map(one => slot(one.label,
    passed(one.resetsAt, now) || !Number.isFinite(one.usedFraction) ? null : Math.min(1, Math.max(0, 1 - one.usedFraction)), one.resetsAt)) };
}

function fromResource(entries, plugin, now) {
  const own = entries.filter(entry => entry.plugin === plugin);
  if (own.some(entry => entry.spec.error !== undefined || entry.status?.error !== undefined)) return unavailable('error');
  const resources = own.flatMap(entry => (entry.spec.resources ?? []).map(resource => ({ entry, resource })));
  if (!resources.length) return unavailable('empty');
  const normal = resources.filter(({ resource }) => resource.error === undefined);
  if (!normal.length) return unavailable('error');
  if (normal.length > 1) return unavailable('ambiguous');
  const [{ entry, resource }] = normal;
  // 只取带 0..1 读数的项：CLI 版本之类不是额度。
  const windows = (resource.values ?? []).filter(one => typeof one.fraction === 'number' && one.fraction >= 0 && one.fraction <= 1)
    .map(one => slot(one.label, typeof one.time === 'string' && Date.parse(one.time) <= now ? null : one.fraction, one.time));
  return windows.length ? { status: 'ok', observedAt: entry.updatedAt, windows } : unavailable('empty');
}

const local = async (coda, kind) => {
  try { return await coda.list(kind, { scope: 'local' }); } catch (error) { if (error?.code !== 'not_found') throw error; return []; }
};

/** `plugin`：Agent 记录所属的插件。 */
export async function readQuotaSummary(coda, plugin, now = Date.now()) {
  if (plugin === 'codex') return unavailable('unsupported');
  return RESOURCE_PLUGINS.has(plugin) ? fromResource(await local(coda, RESOURCE), plugin, now) : fromQuota(await local(coda, QUOTA), plugin, now);
}
