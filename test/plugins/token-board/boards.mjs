// 造目录里 token-board/usage@1 的记录条目（页面 watch 到的样子 `{ owner, location, local, id, version, spec }`）：本机用量、这台的状态、镜像来的签名记录。
// 记录体用真的 buildArchiveBodies、buildTodayBody 造，和模块写出去的一致。
import { buildArchiveBodies, buildMeteredBodies, buildTodayBody } from '../../../plugins/token-board/lib/usage.mjs';

export const A = `ed25519:${'a'.repeat(64)}`, B = `ed25519:${'b'.repeat(64)}`, C = `ed25519:${'c'.repeat(64)}`;
export const DAY = Date.UTC(2026, 10, 20);
export const NOW = DAY + 4 * 3_600_000;
export const X = { id: 'x', name: 'Mac' }, Y = { id: 'y', name: 'rig' };
const DAY_KIND = 'coda/token-day', TODAY_KIND = 'coda/token-today', LENDING_KIND = 'coda/token-lending';

export const bucket = (start, input) => ({ start, agent: 'claude', model: 'opus', input, output: 0, cacheRead: 0, cacheWrite: 0, turns: 1, reportedTurns: 1 });

// 目录条目与签名记录的版本都是写下它的毫秒时刻，页面拿它当「最后更新」。测试里的小数字只表示第几版，落在 now 上。
const writtenAt = (version, now) => (version < DAY ? now + version - 1 : version);
let count = 0;
const entry = (machine, spec, now = NOW) => ({ owner: machine.id, location: machine.name, local: machine.id === 'x', id: `record-${++count}`, version: String(now), spec });

// 一台的状态记录。
export const stateOf = (machine, { author = null, share = true, syncState = 'synced', lastSyncAt = null, error = null, withdrawal = null, friends = [], provider } = {}) =>
  entry(machine, { record: 'state', share, syncState, lastSyncAt, error, withdrawal, author, friends, ...(provider === undefined ? {} : { provider }) });

// 一台的本机用量记录（月块日归档与 48 小时曲线两条）：author 是写它时的作者，legacy 是这台已弃用的旧来源 ID。
export const usageOf = (machine, { author, sourceId, buckets, legacy = [], now = NOW, month = '2026-11' }) => [
  entry(machine, { record: 'usage', kind: DAY_KIND, id: `${sourceId}/${month}`, author, sourceId, legacy, body: buildArchiveBodies(buckets)[month] }, now),
  entry(machine, { record: 'usage', kind: TODAY_KIND, id: sourceId, author, sourceId, legacy, body: buildTodayBody(buckets, { now }) }, now),
];

// 一台镜像来的签名记录。
export const mirrorOf = (machine, { author, kind, id, version = 1, body, now = NOW }) => entry(machine, { record: 'mirror', author, kind, id, version: writtenAt(version, now), body });
export const mirrorDay = (machine, author, sourceId, buckets, version = 1, month = '2026-11') => mirrorOf(machine, { author, kind: DAY_KIND, id: `${sourceId}/${month}`, version, body: buildArchiveBodies(buckets)[month] });
export const mirrorToday = (machine, author, sourceId, buckets, version = 1, now = NOW) => mirrorOf(machine, { author, kind: TODAY_KIND, id: sourceId, version, now, body: buildTodayBody(buckets, { now }) });

// 一台的价格记录：models 是 `{ 型号名: [input, output, cacheRead, cacheWrite] }`（美元每百万 Token）。
export const pricesOf = (machine, models, { source = 'litellm', fetchedAt = NOW } = {}) => entry(machine, { record: 'prices', source, fetchedAt, models });

// 借用：coda/token-lending v1 的记录体（rows 是 `[整点, 角色, 型号序号, input, output, cacheRead, cacheWrite, 回合]`）、本机记录、镜像记录，以及这台自己的 `lending` 记录。
export const lendingBodyOf = (rows, { models = ['opus'], incomplete = false } = {}) => ({ v: 1, models, rows, incomplete });
export const lendingUsageOf = (machine, { author, sourceId, rows, legacy = [], month = '2026-11', part = '', ...options }) =>
  entry(machine, { record: 'usage', kind: LENDING_KIND, id: `${sourceId}/${month}${part}`, author, sourceId, legacy, body: lendingBodyOf(rows, options) });
export const mirrorLending = (machine, author, sourceId, rows, { version = 1, month = '2026-11', part = '', body = lendingBodyOf(rows, {}) } = {}) =>
  mirrorOf(machine, { author, kind: LENDING_KIND, id: `${sourceId}/${month}${part}`, version, body });
export const lendingOf = (machine, body) => entry(machine, { record: 'lending', body });

// 提供机本地的 coda/resource-usage 回执（消费方根签，目录里去掉了 audience）与本机插件的显示名。
export const resourceUsageOf = (machine, record) => entry(machine, { record: 'resource-usage', ...record });
export const pluginsOf = (machine, names) => entry(machine, { record: 'plugins', names });

// 一台的本机记账（访客的 Agent 轮次与插件自报桶，buildMeteredBodies 造）：owner 是这台的机主身份，author 是写它时的本机作者。
export const meteredOf = (machine, { author = null, sourceId, owner = author, buckets }) =>
  buildMeteredBodies(buckets, { provider: sourceId, owner }).map(({ body }) => entry(machine, { record: 'metered', author, sourceId, body }));

// 一台上好友用了分享出去的模型服务（buckets 的 scope: 'friend'，没有应用也没有 Agent）。
export const friendBucket = (person, start, input, over = {}) => ({ start, person, agent: '', service: 'coda://openai-responses/11111111-2222-3333-4444-555555555555', asked: 'gpt-5', served: null, input, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, reportedTurns: 0, ...over });
export const friendUseOf = (machine, { author = null, sourceId, buckets }) =>
  buildMeteredBodies(buckets, { provider: sourceId }).map(({ body }) => entry(machine, { record: 'friend-use', author, sourceId, body }));
