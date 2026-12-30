// 分层时序存储：写入去重、gauge / counter / delta 三种语义、原始点 → 1 分钟桶 → 15 分钟桶的降采样与清理、容量预算，
// 以及 metrics/series@1 的 describe、range、storage、preview-retention、apply-retention、purge-source。
//
// 时间口径：原始点按 at 落桶（桶 [B, B + 步长) 收 at ∈ [B, B + 步长)），查询窗口 [from, to) 也按 at 取。
//   gauge   at = 观测时刻，覆盖 [at − dur, at)，dur = min(与上一点的间隔, 2 × 期望间隔)，没有上一点为期望间隔；
//   counter at = 观测时刻，值为与基线之间的每秒速率，覆盖 [基线时刻, at)；计数回退、来源标明断段（reset: true）或换了计数器代际（resetToken 变了）、
//           质量异常、无值或间隔超过 max(300 s, 5 × 期望间隔) 时只换基线、不出点，留下缺口，绝不产生假尖峰；不晚于已处理最晚时刻的样本一律当重放拦下；
//   delta   at = 区间起点（bucketStartMs，没给就是 观测时刻 − 期望间隔），覆盖 [at, at + dur)；同一区间重报按 at 覆盖修正。
// 期望间隔是调度实际采用的周期 max(全局采样周期, 来源声明的周期)。晚到的 gauge、delta 插进已有点之前时，同一事务里重算直接后继点的覆盖与中断标记。
// 降采样：汇总桶与进度水位在同一事务里落盘（w1：早于它的 1 分钟桶都已汇总；w15 同理），裁剪在汇总提交之后另做，
// 只删已汇总且过期的细粒度行，原始点按整分钟、1 分钟桶按整 15 分钟裁（rawFloor、m1Floor 记下裁到哪；delta 原始点要整段区间都早于截断才删，见 RAW_EXPIRED），
// 所以留下来的每个 1 分钟、15 分钟时段的细档都是完整的；中途崩溃重启后从水位续跑，汇总按桶整体重算（upsert），重跑不会重复累加。
// 晚到的样本落进已汇总的分钟时按完整的细档重算受影响的 1 分钟桶（及所在 15 分钟桶）；细档已被裁掉的时段不再接受晚到样本（delta 按区间终点判，只重算细档完整的那段尾部）。
// 覆盖按观测区间与桶、窗口的交集计：gauge、counter 的 [at − dur, at) 与 delta 的 [at, at + dur) 跨几个桶就拆进几个桶，同一桶、同一窗口里重叠的区间按并集只算一次（见 rollRaw、rawRange）。
// range 只在查询起点不早于细档完整留存的下界（全局裁剪水位 rawFloor / m1Floor 与该来源的按源清除水位）时才选细档。
// 缩短保留期必须先 preview-retention：预览发一枚绑定「策略 + 截止时刻 asOf」的短期令牌，apply-retention 凭它按同一个 asOf 截断。
import { createHmac, randomBytes } from 'node:crypto';
import { closeDb, closingOnError, fileStats, openDb, tableBytes, transaction } from './db.mjs';
import { buildPreviews, PREVIEW_POINTS, PREVIEW_SERIES_PER_OBJECT } from './preview.mjs';

const MINUTE = 60_000, M15 = 15 * MINUTE, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const LATE_MS = MINUTE;
export const MAX_RANGE_MS = 400 * DAY;
export const DEFAULT_MAX_POINTS = 1000;
// 一次 range 响应序列化后的字节上限，比宿主对操作结果的 1 MiB 上限留足余量。
export const RANGE_MAX_BYTES = 800 * 1024;
// 一次 range 选档时整份查询合计的点数配额（单序列的 maxPoints 更大时以它为准）：超了先降档，不先构造出大结果。
export const RANGE_MAX_POINTS = 8000;
export const PREVIEW_TTL_MS = 10 * MINUTE;
export const DEFAULTS = Object.freeze({ rawRetentionHours: 2, m1RetentionHours: 48, m15RetentionDays: 30, maxBytes: 128 * 1024 * 1024, maxSeries: 500 });
export const counterBreakMs = expectedMs => Math.max(300_000, 5 * expectedMs);
const GAP = 1, RESET = 2;

// 全局序列 ID：来源 ID 与来源内序列 ID 各自 encodeURIComponent 后用「/」连起来，可逆、无歧义。
export const encodeSeriesId = (sourceId, seriesId) => `${encodeURIComponent(sourceId)}/${encodeURIComponent(seriesId)}`;
export function decodeSeriesId(id) {
  const parts = id.split('/');
  if (parts.length !== 2) return null;
  try { return { sourceId: decodeURIComponent(parts[0]), seriesId: decodeURIComponent(parts[1]) }; } catch { return null; }
}

// 规范对象地址：coda://<种类复数名>/<UUID>（种类 ^[a-z][a-z0-9-]{0,62}$，同 @coda-console/protocol 的 plural）。
// 入参里的 UUID 大小写不限，归一化为小写；无 scheme 的裸字符串、别的 scheme、?query、#fragment、多余路径段都不是。
// 内置对象的新址 coda://coda.<模块>/<类型>/<UUID>（严格小写、不带参数）换成同一对象的旧址，库里只存旧址；同一对象的几种旧址见 objectKeys。
// 表同 @coda-console/protocol/address 的 BUILTIN_TYPES：有别名用别名，没有的用协议的转义短名；模型来源（model/source）说不出旧址的接口，不收。
const BUILTIN_KINDS = {
  'session/thread': 'threads', 'session/external': 'sessions', 'agent/instance': 'agents', 'agent/gateway': 'agent-gateways',
  'agent/sandbox': 'agent-sandboxes', 'agent/runtime': 'coda-1agent-0runtime-21', 'agent/runtime-gateway': 'coda-1agent-0runtime-0gateway-21', 'agent/quota': 'coda-1agent-0quota-21',
  'model/receiver': 'coda-1model-0receiver-21', 'workflow/workflow': 'coda-1workflow-21', 'workflow/run': 'workflow-runs', 'workflow/group': 'coda-1group-21',
  'run/run': 'coda-1run-21', 'card/card': 'cards', 'project/project': 'projects', 'environment/environment': 'coda-1work-0environment-23',
  'environment/external': 'coda-1environment-21', 'machine/machine': 'machines', 'machine/inbox': 'coda-1inbox-21', 'plugin/shared': 'coda-1shared-0plugin-21',
  'resource/type': 'resource-types', 'resource/sample': 'coda-1resource-0sample-21', 'access/grant-book': 'coda-1resource-0grant-21', 'access/share-receiver': 'coda-1share-0receiver-21',
  'composer/composer': 'coda-1composer-21',
};
// 有别名的内置类型，别名与它的协议的转义短名并存，指同一个对象（同上表的 aliases 与 traits）。
const ALIAS_KINDS = {
  threads: ['coda-1thread-21'], sessions: ['coda-1session-21'], agents: ['coda-1agent-21'], 'agent-gateways': ['coda-1agent-0gateway-21'], 'agent-sandboxes': ['coda-1agent-0sandbox-21'],
  'coda-1workflow-21': ['coda-1workflow-22'],
  'workflow-runs': ['coda-1workflow-0run-21', 'coda-1workflow-0run-22'], cards: ['coda-1card-21'], projects: ['coda-1project-21'], machines: ['coda-1machine-21', 'coda-1control-21', 'coda-1macos-21'], 'resource-types': ['coda-1resource-21'],
};
const SAME_KINDS = new Map(Object.entries(ALIAS_KINDS).flatMap(([alias, names]) => [alias, ...names].map(kind => [kind, [alias, ...names]])));
const BUILTIN_ID = /^coda:\/\/coda\.([a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const OBJECT_ID = /^coda:\/\/([a-z][a-z0-9-]{0,62})\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
export function normalizeObjectId(value) {
  if (typeof value !== 'string') return null;
  const builtin = BUILTIN_ID.exec(value);
  if (builtin) return BUILTIN_KINDS[builtin[1]] ? `coda://${BUILTIN_KINDS[builtin[1]]}/${builtin[2]}` : null;
  const match = OBJECT_ID.exec(value);
  return match && `coda://${match[1]}/${match[2].toLowerCase()}`;
}
/** 同一对象在库里可能登记成的全部旧址，等价的写法给出同一份（第一条是别名写法）；不是规范地址返回 []。 */
export function objectKeys(value) {
  const [, , kind, id] = normalizeObjectId(value)?.split('/') ?? [];
  return kind ? (SAME_KINDS.get(kind) ?? [kind]).map(name => `coda://${name}/${id}`) : [];
}
/** 两个地址是不是同一个对象（都不是规范地址也算没变）。 */
export const sameObject = (a, b) => objectKeys(a)[0] === objectKeys(b)[0];
export const isCanonicalObjectId = value => typeof value === 'string' && normalizeObjectId(value) === value;

const KINDS = new Set(['gauge', 'counter', 'delta']);
const QUALITIES = new Set(['ok', 'error', 'unsupported']);
const BUCKET_COLUMNS = 'min, max, sum, count, covered, wsum, gaps, resets';
const UPSERT_BUCKET = `ON CONFLICT (series, start) DO UPDATE SET min = excluded.min, max = excluded.max, sum = excluded.sum, count = excluded.count, covered = excluded.covered, wsum = excluded.wsum, gaps = excluded.gaps, resets = excluded.resets`;
// 原始点里已过期、可删的行（?1 是截断时刻）：at 早于截断，且整段区间都不晚于截断——gauge、counter 的区间止于 at；delta 的止于 at + dur，
// 尾部还伸进截断之后（尚未汇总）的长 delta 留着。维护裁剪与 preview-retention 共用。
const RAW_EXPIRED = `at < ?1 AND (at + dur <= ?1 OR series IN (SELECT id FROM series WHERE kind <> 'delta'))`;
// 原始点（别名 t，序列别名 s，来源别名 src，见 RAW_ROWS）可查的下界与上界：下界不早于该来源按源清除的截止时刻（跨截止留下的 delta 只从截止算起）；
// 上界 delta 是区间终点 at + dur，gauge、counter 是 at。describe、storage 的时间窗用它们。
const RAW_ROWS = 'raw t JOIN series s ON s.id = t.series JOIN sources src USING (source_id)';
const RAW_START = 'MAX(t.at, src.purged_before)';
const RAW_END = "CASE WHEN s.kind = 'delta' THEN t.at + t.dur ELSE t.at END";
const FROM_M1 = where => `SELECT series, (start / ${M15}) * ${M15} AS b, MIN(min), MAX(max), SUM(sum), SUM(count), SUM(covered), SUM(wsum), SUM(gaps), SUM(resets) FROM m1 WHERE ${where} GROUP BY series, b`;

export class MetricsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const invalid = message => new MetricsError('invalid_input', message);

const floorTo = (at, step) => Math.floor(at / step) * step;
const ceilTo = (at, step) => Math.ceil(at / step) * step;
// 一组值里（跳过 null / undefined）最小、最大的；没有为 null。逐个比较，不展开成参数，几十万个值也不会撑爆调用栈。
const minOf = values => { let low = null; for (const v of values) if (v !== null && v !== undefined && (low === null || v < low)) low = v; return low; };
const maxOf = values => { let high = null; for (const v of values) if (v !== null && v !== undefined && (high === null || v > high)) high = v; return high; };
// 一行原始点的观测区间 [起, 止)：delta 向后 [at, at + dur)；gauge、counter 向前 [at − dur, at)；起点都不早于该来源按源清除的截止时刻 purgedBefore，
// 免得截止之后留下的点（含跨截止留下的 delta）把已清除的时段又算回覆盖。raw 查询与汇总共用。
const spanOf = (kind, at, dur, purgedBefore) => [Math.max(kind === 'delta' ? at : at - dur, purgedBefore), kind === 'delta' ? at + dur : at];
// 若干 [起, 止) 区间并集的长度：重叠部分只算一次。
const unionLength = spans => {
  let total = 0, reached = -Infinity;
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) if (to > reached) { total += to - Math.max(from, reached); reached = to; }
  return total;
};
// 各档可查上界的最大值：原始点取上界本身，1 分钟、15 分钟桶取末桶终点；都没有为 null。
const latestOf = (rawHi, m1Hi, m15Hi) => maxOf([rawHi, m1Hi === null ? null : m1Hi + MINUTE, m15Hi === null ? null : m15Hi + M15]);
// 持久化进库的错误文案至多这么长，免得超长的序列 ID 或来源报错撑大库。
export const ERROR_MAX = 512;
const clip = text => (text.length > ERROR_MAX ? `${text.slice(0, ERROR_MAX - 1)}…` : text);
const isMs = value => Number.isSafeInteger(value) && value >= 0;

function retentionProblem({ rawRetentionHours: raw, m1RetentionHours: m1, m15RetentionDays: m15 }) {
  if (![raw, m1, m15].every(n => Number.isSafeInteger(n) && n >= 1)) return '保留期须为正整数';
  if (m1 < raw) return '1 分钟桶保留期须不小于原始点保留期';
  if (m15 * 24 < m1) return '15 分钟桶保留期须不短于 1 分钟桶保留期';
  return null;
}
const retentionOf = config => ({ rawRetentionHours: config.rawRetentionHours, m1RetentionHours: config.m1RetentionHours, m15RetentionDays: config.m15RetentionDays });
const retentionMsOf = r => ({ raw: r.rawRetentionHours * HOUR, m1: r.m1RetentionHours * HOUR, m15: r.m15RetentionDays * DAY });

function sampleProblem(sample) {
  if (!sample || typeof sample !== 'object') return 'invalid_sample';
  const { seriesId, name, unit, kind, observedAt, value, quality, bucketStartMs, bucketEndMs, resetToken, reset } = sample;
  if (typeof seriesId !== 'string' || !seriesId) return 'invalid_sample:seriesId';
  if (typeof name !== 'string' || !name) return 'invalid_sample:name';
  if (typeof unit !== 'string') return 'invalid_sample:unit';
  if (!KINDS.has(kind)) return 'invalid_sample:kind';
  if (!isMs(observedAt)) return 'invalid_sample:observedAt';
  if (!QUALITIES.has(quality)) return 'invalid_sample:quality';
  if (value !== null && !Number.isFinite(value)) return 'invalid_sample:value';
  if ((bucketStartMs !== undefined || bucketEndMs !== undefined) && !(isMs(bucketStartMs) && isMs(bucketEndMs) && bucketStartMs < bucketEndMs)) return 'invalid_sample:bucket';
  if (resetToken !== undefined && typeof resetToken !== 'string') return 'invalid_sample:resetToken';
  if (reset !== undefined && typeof reset !== 'boolean') return 'invalid_sample:reset';
  return null;
}

// 细粒度桶并成粗粒度桶（桶行：start、min、max、sum、count、covered、wsum、gaps、resets；只有覆盖的桶 min / max 为 null）。
function mergeBuckets(rows, step) {
  const merged = new Map();
  for (const row of rows) {
    const start = floorTo(row.start, step), into = merged.get(start);
    if (!into) { merged.set(start, { ...row, start }); continue; }
    into.min = minOf([into.min, row.min]); into.max = maxOf([into.max, row.max]);
    into.sum += row.sum; into.count += row.count; into.covered += row.covered; into.wsum += row.wsum; into.gaps += row.gaps; into.resets += row.resets;
  }
  return [...merged.values()].sort((a, b) => a.start - b.start);
}

// gauge、delta 的一点相对前一点（prev：{ at, dur }）的覆盖与中断标记：gauge 覆盖 min(间隔, 2 × 期望间隔)，没有前一点为期望间隔，间隔 ≥ 3 × 期望间隔记中断；
// delta 覆盖自己的区间 dur，与前一区间终点之间空出不短于期望间隔记中断。
const follow = (kind, expected, prev, at, dur) => (kind === 'delta'
  ? { dur, flag: prev && at - (prev.at + prev.dur) >= expected ? GAP : 0 }
  : { dur: prev ? Math.min(at - prev.at, 2 * expected) : expected, flag: prev && at - prev.at >= 3 * expected ? GAP : 0 });

export function openStore({ stateDir, config = {}, now = Date.now }) {
  return new Store(stateDir, config, now);
}

class Store {
  constructor(stateDir, config, now) {
    ({ db: this.db, path: this.path } = openDb(stateDir));
    this.now = now;
    this.statements = new Map();
    // 预览令牌的签名钥匙只在内存里：重启后旧令牌一律失效，要重新预览。
    this.previewKey = randomBytes(32);
    this.config = { ...DEFAULTS };
    closingOnError(this.db, () => {
      this.configure(config);
      const policy = this.q('SELECT raw_hours, m1_hours, m15_days FROM retention_policy').get();
      if (policy) this.configure({ rawRetentionHours: policy.raw_hours, m1RetentionHours: policy.m1_hours, m15RetentionDays: policy.m15_days });
    });
  }

  q(sql) {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, statement = this.db.prepare(sql));
    return statement;
  }

  meta(key, fallback) {
    const row = this.q('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }

  setMeta(key, value) {
    this.q('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  raiseMeta(key, value) { if (value > this.meta(key, 0)) this.setMeta(key, value); }

  get status() { return this.meta('status', { overBudget: false, lastError: null, updatedAt: 0 }); }

  setStatus(patch) {
    const current = { ...this.status };
    delete current.updatedAt;
    const changes = { ...patch };
    delete changes.updatedAt;
    const next = { ...current, ...changes };
    if (typeof next.lastError === 'string') next.lastError = clip(next.lastError);
    const keys = new Set([...Object.keys(current), ...Object.keys(next)]);
    for (const key of keys) if (current[key] !== next[key]) { this.setMeta('status', { ...next, updatedAt: this.now() }); return; }
  }

  // 设置：rawRetentionHours、m1RetentionHours、m15RetentionDays、maxBytes、maxSeries；不给的沿用当前值。
  configure(config) {
    const next = { ...this.config };
    for (const key of Object.keys(DEFAULTS)) if (config[key] !== undefined) next[key] = config[key];
    const problem = retentionProblem(next);
    if (problem) throw invalid(problem);
    if (!Number.isSafeInteger(next.maxBytes) || next.maxBytes < 1 || !Number.isSafeInteger(next.maxSeries) || next.maxSeries < 1) throw invalid('maxBytes 与 maxSeries 须为正整数');
    this.config = next;
  }

  get retentionMs() { return retentionMsOf(this.config); }

  close() { closeDb(this.db); }

  // —— 写入 ——

  // source：{ sourceId, objectId, name, sourceType, intervalSeconds, group?, expectedIntervalMs? }（metrics/source@1 的记录 ID 与 spec，
  // expectedIntervalMs 是调度实际采用的周期，不给按 intervalSeconds）；samples：sample 的结果。
  // 来源已登记的对象绑定；没登记过返回 undefined。
  objectOf(sourceId) { return this.q('SELECT object_id FROM sources WHERE source_id = ?').get(sourceId)?.object_id; }

  // 超出容量预算且已无历史可删时（overBudget）整批拒收。
  // 一个来源记录终身绑定一个目标对象：objectId 不是规范地址、或与已登记的不是同一个对象，整批拒绝（抛错），不改 sources 与既有序列；同一对象换了写法不算改绑，已登记的地址原样保留。
  ingest(source, samples) {
    const objectId = normalizeObjectId(source.objectId);
    if (objectId === null) throw invalid(`来源 ${source.sourceId} 的 objectId 不是规范 Coda 对象地址（coda://<种类>/<UUID>）`);
    const bound = this.objectOf(source.sourceId);
    if (bound !== undefined && !sameObject(bound, objectId)) throw new MetricsError('conflict', `来源 ${source.sourceId} 已绑定 ${bound}，不能改绑 ${objectId}：换目标请发布新的来源记录`);
    const now = this.now(), result = { accepted: 0, duplicates: 0, skipped: 0, rejected: 0, late: 0, errors: [] };
    const reject = (sample, code) => { result.rejected++; if (result.errors.length < 20) result.errors.push({ seriesId: typeof sample?.seriesId === 'string' ? sample.seriesId : null, code }); };
    if (this.status.overBudget) { for (const sample of samples) reject(sample, 'over_budget'); return result; }
    transaction(this.db, () => {
      const intervalMs = source.expectedIntervalMs ?? source.intervalSeconds * 1000;
      const { purged_before: purgedBefore, purged_raw_until: purgedRawUntil, purged_m1_until: purgedM1Until } = this.q(`INSERT INTO sources (source_id, object_id, name, source_type, interval_ms, grp) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (source_id) DO UPDATE SET name = excluded.name, source_type = excluded.source_type, interval_ms = excluded.interval_ms, grp = excluded.grp
        RETURNING purged_before, purged_raw_until, purged_m1_until`).get(source.sourceId, objectId, source.name, source.sourceType, intervalMs, source.group ?? null);
      const w1 = this.meta('w1', 0), w15 = this.meta('w15', 0), rawFloor = this.meta('rawFloor', 0), floor = Math.max(rawFloor, this.meta('m1Floor', 0));
      // 已汇总的分钟：细档（这一分钟的原始点；所在 15 分钟也已汇总时，还有那 15 分钟的 1 分钟桶）完整才能按它重算，免得残缺重算覆盖汇总桶。
      const whole = at => !(at < w1 && at < Math.max(floor, floorTo(at, M15) < w15 ? purgedM1Until : purgedRawUntil));
      // 要重算的已汇总 1 分钟桶：观测区间 [from, to) 跨过的、早于 w1 且细档完整的整分钟。
      const dirty = new Map();
      const touch = (series, from, to) => { for (let start = floorTo(from, MINUTE); start < Math.min(to, w1); start += MINUTE) if (whole(start)) dirty.set(`${series}:${start}`, [series, start]); };
      let spanMax = 0, lastError = null;
      for (const sample of samples) {
        const problem = sampleProblem(sample);
        if (problem) { reject(sample, problem); continue; }
        // 先按清理水位拦，再登记序列、动基线：截止前的样本、落进细档已不完整时段的晚到样本不复活已清空的序列，也不写回旧基线。
        // delta 按区间终点判：终点还在截止、细档完整的下界之后就收下，汇总只把下界之后的尾部算进还能重算的桶（见 touch、spanOf）；
        // 容量裁剪可能把 rawFloor 推过 w1，终点不晚于 rawFloor 的 delta 一律算迟到，免得把已裁掉的时段又算回覆盖。
        const at = sample.kind === 'delta' ? sample.bucketStartMs ?? sample.observedAt - intervalMs : sample.observedAt;
        const last = sample.kind === 'delta' ? (sample.bucketEndMs ?? at + intervalMs) - 1 : at;
        if (last < purgedBefore) { reject(sample, 'purged'); continue; }
        if (!whole(last) || (sample.kind === 'delta' && last < rawFloor)) { result.late++; continue; }
        const series = this.seriesFor(source.sourceId, sample, intervalMs);
        if (typeof series === 'string') { reject(sample, series); lastError = `${series}：${sample.seriesId}`; continue; }
        if (sample.quality !== 'ok' || sample.value === null) {
          if (series.kind === 'counter' && !this.q(`INSERT INTO baselines (series, value, at, valid, pending) VALUES (?, 0, ?, 0, 0)
            ON CONFLICT (series) DO UPDATE SET at = excluded.at, valid = 0 WHERE baselines.at < excluded.at`).run(series.id, sample.observedAt).changes) { result.duplicates++; continue; }
          result.skipped++;
          if (sample.quality === 'error') lastError = `${sample.seriesId}：${sample.error ?? 'error'}`;
          continue;
        }
        const point = this.pointFor(series, sample, at);
        if (point === 'duplicate') { result.duplicates++; continue; }
        if (point === null) continue;
        const delta = series.kind === 'delta', before = delta ? this.q('SELECT dur FROM raw WHERE series = ? AND at = ?').get(series.id, at) : undefined;
        const sql = delta
          ? 'INSERT INTO raw (series, at, value, dur, flag) VALUES (?, ?, ?, ?, ?) ON CONFLICT (series, at) DO UPDATE SET value = excluded.value, dur = excluded.dur WHERE raw.value <> excluded.value OR raw.dur <> excluded.dur'
          : 'INSERT INTO raw (series, at, value, dur, flag) VALUES (?, ?, ?, ?, ?) ON CONFLICT (series, at) DO NOTHING';
        if (!this.q(sql).run(series.id, at, point.value, point.dur, point.flag).changes) { result.duplicates++; continue; }
        result.accepted++;
        spanMax = Math.max(spanMax, point.dur);
        // 这一点的观测区间跨过的桶都要重算（gauge、counter 向前覆盖 [at − dur, at)）；delta 改了区间终点时，旧区间覆盖过的桶也要。
        if (delta) touch(series.id, at, at + Math.max(point.dur, before?.dur ?? 0));
        else touch(series.id, at - point.dur, at + 1);
        // 插在已有点之前的 gauge、delta（含改了终点的 delta）：直接后继点的覆盖与中断标记跟着改，它所在的桶一并重算。
        if (series.kind === 'counter') continue;
        const next = this.q('SELECT at, dur, flag FROM raw WHERE series = ? AND at > ? ORDER BY at LIMIT 1').get(series.id, at);
        if (!next) continue;
        const fixed = follow(series.kind, series.expected_ms, { at, dur: point.dur }, next.at, next.dur);
        if (fixed.dur === next.dur && fixed.flag === next.flag) continue;
        this.q('UPDATE raw SET dur = ?, flag = ? WHERE series = ? AND at = ?').run(fixed.dur, fixed.flag, series.id, next.at);
        // gauge 后继点的覆盖可能被拉长：新旧覆盖的并集跨过的桶都重算，最长区间也跟着放宽，查询与重算才取得到它。
        spanMax = Math.max(spanMax, fixed.dur);
        if (delta) touch(series.id, next.at, next.at + next.dur);
        else touch(series.id, next.at - Math.max(next.dur, fixed.dur), next.at + 1);
      }
      this.raiseMeta('spanMax', spanMax);
      this.recompute(dirty.values(), w1, w15);
      this.q('UPDATE sources SET last_write_at = CASE WHEN ? THEN ? ELSE last_write_at END, last_error = ? WHERE source_id = ?').run(result.accepted ? 1 : 0, now, lastError && clip(lastError), source.sourceId);
      if (lastError?.startsWith('max_series')) this.setStatus({ lastError });
    });
    return result;
  }

  // 序列目录里的这条序列；没有就登记。类型或单位与登记过的（含已清空、不再活跃的）不同返回 'kind_mismatch'、'unit_mismatch'（不写该样本）；
  // 新登记或重新启用一条不活跃的序列要占 maxSeries 名额，到了上限返回 'max_series'。显示名、分组、overview 可更新。
  seriesFor(sourceId, sample, expectedMs) {
    const row = this.q('SELECT * FROM series WHERE source_id = ? AND series_key = ?').get(sourceId, sample.seriesId);
    const fields = [sample.name, sample.group ?? null, sample.unit, sample.overview ? 1 : 0, expectedMs];
    if (row && row.kind !== sample.kind) return 'kind_mismatch';
    if (row && row.unit !== sample.unit) return 'unit_mismatch';
    if ((!row || !row.active) && this.q('SELECT COUNT(*) AS n FROM series WHERE active = 1').get().n >= this.config.maxSeries) return 'max_series';
    if (!row) return this.q('INSERT INTO series (source_id, series_key, kind, name, grp, unit, overview, expected_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *').get(sourceId, sample.seriesId, sample.kind, ...fields);
    if (!row.active || row.name !== fields[0] || row.grp !== fields[1] || row.overview !== fields[3] || row.expected_ms !== fields[4]) {
      this.q('UPDATE series SET name = ?, grp = ?, overview = ?, expected_ms = ?, active = 1 WHERE id = ?').run(fields[0], fields[1], fields[3], fields[4], row.id);
      return { ...row, expected_ms: expectedMs, active: 1 };
    }
    return row;
  }

  // 调度的实际周期变了（全局采样周期热更新）：来源与它的序列的期望周期跟着改，缺口与计数器断段按新周期判。
  retime(sourceId, intervalMs) {
    transaction(this.db, () => {
      this.q('UPDATE sources SET interval_ms = ? WHERE source_id = ?').run(intervalMs, sourceId);
      this.q('UPDATE series SET expected_ms = ? WHERE source_id = ?').run(intervalMs, sourceId);
    });
  }

  // 一条有效样本要写的原始点：{ value, dur, flag }；counter 的段起点返回 null（只记基线），重放或乱序返回 'duplicate'。
  // flag：这一点之前有没有覆盖不到的中断（GAP），或计数器回退（RESET）。
  // counter 换了代际（reset: true，或 resetToken 与基线的不同）时即便累计值更大也只换基线、记回退，不出跨代的速率点。
  pointFor(series, sample, at) {
    const expected = series.expected_ms;
    if (series.kind !== 'counter') {
      const prev = this.q('SELECT at, dur FROM raw WHERE series = ? AND at < ? ORDER BY at DESC LIMIT 1').get(series.id, at);
      return { value: sample.value, ...follow(series.kind, expected, prev, at, sample.bucketEndMs === undefined ? expected : sample.bucketEndMs - sample.bucketStartMs) };
    }
    const base = this.q('SELECT value, at, valid, pending, reset_token FROM baselines WHERE series = ?').get(series.id);
    if (base && at <= base.at) return 'duplicate';
    const token = sample.resetToken ?? null, restarted = sample.reset === true || (base && base.reset_token !== token);
    const resumed = base && !restarted && base.valid === 1 && sample.value >= base.value && at - base.at <= counterBreakMs(expected);
    const pending = resumed || !base ? 0 : base.valid === 1 && (restarted || sample.value < base.value) ? RESET : GAP;
    this.q(`INSERT INTO baselines (series, value, at, valid, pending, reset_token) VALUES (?, ?, ?, 1, ?, ?)
      ON CONFLICT (series) DO UPDATE SET value = excluded.value, at = excluded.at, valid = 1, pending = excluded.pending, reset_token = excluded.reset_token`)
      .run(series.id, sample.value, at, pending, token);
    if (!resumed) return null;
    return { value: (sample.value - base.value) / ((at - base.at) / 1000), dur: at - base.at, flag: base.pending };
  }

  // 按原始点重算已汇总的 1 分钟桶（dirty：[序列, 桶起点]），再按 1 分钟桶重算它们所在的已汇总 15 分钟桶；整桶先删后算，算出来没有了的桶（如 delta 区间改短）就此消失。
  // 只对细档完整的时段调用（见 ingest 的 floor）。
  recompute(dirty, w1, w15) {
    const coarse = new Map();
    for (const [series, start] of dirty) {
      if (start >= w1) continue;
      this.q('DELETE FROM m1 WHERE series = ? AND start = ?').run(series, start);
      for (const row of this.rollRaw(start, start + MINUTE, series)) this.putBucket(row);
      const start15 = floorTo(start, M15);
      if (start15 < w15) coarse.set(`${series}:${start15}`, [series, start15]);
    }
    for (const [series, start15] of coarse.values()) {
      this.q('DELETE FROM m15 WHERE series = ? AND start = ?').run(series, start15);
      this.q(`INSERT INTO m15 (series, start, ${BUCKET_COLUMNS}) ${FROM_M1('series = ? AND start >= ? AND start < ?')}`).run(series, start15, start15 + M15);
    }
  }

  // 原始点汇总成 1 分钟桶，桶起点 ∈ [lo, hi)（lo 对齐到整分钟；hi 不对齐时覆盖截到 hi），series 不给就是全部序列。
  // min、max、sum、count、gaps、resets 归 at 所在的桶；覆盖按观测区间（gauge、counter 为 [at − dur, at)，delta 为 [at, at + dur)）与桶的交集计：
  // 跨几个桶就拆进几个桶，covered 是桶里各段交集的并集长度（重叠的区间只算一次），wsum 是 Σ 值 × 交集长度。只被覆盖、没有样本归属的桶 count 为 0、min / max 为 null。
  // 与 [lo, hi) 相交的区间一个不漏：at ∈ [lo − spanMax, hi + spanMax)，spanMax 是写入过的最长区间。
  // 按源清除后跨截止留下的 delta（at 早于 purgedBefore）只算截止之后的覆盖，不把样本归回截止前的桶。
  rollRaw(lo, hi, series) {
    const reach = this.meta('spanMax', 0), one = series !== undefined;
    const rows = this.q(`SELECT r.series, r.at, r.value, r.dur, r.flag, s.kind, src.purged_before FROM raw r JOIN series s ON s.id = r.series JOIN sources src USING (source_id)
      WHERE ${one ? 'r.series = ? AND ' : ''}r.at >= ? AND r.at < ?`)
      .all(...(one ? [series] : []), lo - reach, hi + reach);
    const buckets = new Map();
    const bucket = (id, start) => {
      const key = `${id}:${start}`;
      let row = buckets.get(key);
      if (!row) buckets.set(key, row = { series: id, start, min: null, max: null, sum: 0, count: 0, covered: 0, wsum: 0, gaps: 0, resets: 0, spans: [] });
      return row;
    };
    for (const { series: id, at, value, dur, flag, kind, purged_before: purgedBefore } of rows) {
      if (at >= lo && at < hi && at >= purgedBefore) {
        const own = bucket(id, floorTo(at, MINUTE));
        Object.assign(own, { min: minOf([own.min, value]), max: maxOf([own.max, value]), sum: own.sum + value, count: own.count + 1, gaps: own.gaps + (flag === GAP), resets: own.resets + (flag === RESET) });
      }
      const [from, to] = spanOf(kind, at, dur, purgedBefore);
      for (let start = Math.max(floorTo(from, MINUTE), lo); start < Math.min(to, hi); start += MINUTE) {
        const piece = [Math.max(from, start), Math.min(to, start + MINUTE, hi)], into = bucket(id, start);
        into.spans.push(piece);
        into.wsum += value * (piece[1] - piece[0]);
      }
    }
    return [...buckets.values()].map(({ spans, ...row }) => ({ ...row, covered: unionLength(spans) })).sort((a, b) => a.series - b.series || a.start - b.start);
  }

  putBucket(row) {
    this.q(`INSERT INTO m1 (series, start, ${BUCKET_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ${UPSERT_BUCKET}`)
      .run(row.series, row.start, row.min, row.max, row.sum, row.count, row.covered, row.wsum, row.gaps, row.resets);
  }

  // —— 降采样、清理与预算 ——

  maintain() {
    return { rolled: this.rollup(), pruned: this.prune(), budget: this.enforceBudget() };
  }

  // 汇总并按 retentionMs 裁剪之后的水位与各档截断（不改库）；裁剪与 preview-retention、apply-retention 共用。
  //   r1 是这次汇总的起点：不早于原始点完整留存的下界 rawFloor——水位丢了重跑时，裁剪线之后的点向前覆盖进已裁时段的那一小段不会把那里完整的桶改写成残缺的。
  //   原始点删 at < rawCut（整分钟、已汇总）；1 分钟桶删 start < m1Cut（整 15 分钟、已汇总）；15 分钟桶删 start + 15 分钟 ≤ m15Cut。
  plan(retentionMs, now) {
    const w1 = this.meta('w1', 0), w15 = this.meta('w15', 0), W1 = Math.max(w1, floorTo(now - LATE_MS, MINUTE)), W15 = Math.max(w15, floorTo(W1, M15));
    return { w1, w15, W1, W15, r1: Math.max(w1, this.meta('rawFloor', 0)), rawCut: floorTo(Math.min(W1, now - retentionMs.raw), MINUTE), m1Cut: floorTo(Math.min(W15, now - retentionMs.m1), M15), m15Cut: now - retentionMs.m15 };
  }

  // 汇总：结束早于 现在 − LATE_MS 的分钟汇总进 1 分钟桶，整段已汇总的 15 分钟汇总进 15 分钟桶；桶与水位同一事务落盘。
  rollup() { return transaction(this.db, () => this.rollupIn(this.now())); }

  rollupIn(now) {
    const { w1, w15, W1, W15, r1 } = this.plan(this.retentionMs, now);
    let m1Buckets = 0, m15Buckets = 0;
    if (W1 > w1) {
      const rows = this.rollRaw(r1, W1);
      for (const row of rows) this.putBucket(row);
      m1Buckets = rows.length;
      this.setMeta('w1', W1);
    }
    if (W15 > w15) {
      m15Buckets = this.q(`INSERT INTO m15 (series, start, ${BUCKET_COLUMNS}) ${FROM_M1('start >= ? AND start < ?')} ${UPSERT_BUCKET}`).run(w15, W15).changes;
      this.setMeta('w15', W15);
    }
    return { m1Buckets, m15Buckets };
  }

  // 裁剪：只删已汇总进下一档且超出保留期的整段细档；15 分钟桶超出保留期就删。与来源是否还在采集无关。
  prune() { return transaction(this.db, () => this.pruneIn(this.now(), this.retentionMs)); }

  pruneIn(now, retentionMs) {
    const { rawCut, m1Cut, m15Cut } = this.plan(retentionMs, now);
    const rawPoints = this.q(`DELETE FROM raw WHERE ${RAW_EXPIRED}`).run(rawCut).changes;
    const m1Buckets = this.q('DELETE FROM m1 WHERE start < ?').run(m1Cut).changes;
    const m15Buckets = this.q('DELETE FROM m15 WHERE start <= ?').run(m15Cut - M15).changes;
    this.raiseMeta('rawFloor', rawCut);
    this.raiseMeta('m1Floor', m1Cut);
    return { rawPoints, m1Buckets, m15Buckets };
  }

  // 维护的最后一步，返回的是写完状态、截断 WAL 之后的最终文件字节。主库加 WAL 的真实文件字节超过 maxBytes 时，从最旧的数据起按整 15 分钟成段删除（每轮跨度按超出比例估，至少 1/64），
  // 每轮之后 incremental_vacuum 并截断 WAL，直到文件回到预算内；至多 64 轮。删完仍超出（已无历史可删）就保持 overBudget，ingest 拒收。
  enforceBudget() {
    const { maxBytes } = this.config;
    const disk = () => {
      this.db.exec('PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE);');
      const { dbBytes, walBytes } = fileStats(this.db, this.path);
      return dbBytes + walBytes;
    };
    let bytes = disk(), deleted = 0;
    const before = bytes;
    for (let round = 0; round < 64 && bytes > maxBytes; round++) {
      const { lo, hi } = this.q(`SELECT MIN(t) AS lo, MAX(t) AS hi FROM (SELECT MIN(at) AS t FROM raw UNION ALL SELECT MAX(at) FROM raw
        UNION ALL SELECT MIN(start) FROM m1 UNION ALL SELECT MAX(start) FROM m1 UNION ALL SELECT MIN(start) FROM m15 UNION ALL SELECT MAX(start) FROM m15)`).get();
      if (lo === null) break;
      const cut = ceilTo(lo + Math.max(1, Math.ceil((hi - lo + 1) * Math.max(1 / 64, (bytes - maxBytes) / bytes))), M15);
      deleted += transaction(this.db, () => {
        const n = this.q('DELETE FROM raw WHERE at < ?').run(cut).changes + this.q('DELETE FROM m1 WHERE start < ?').run(cut).changes + this.q('DELETE FROM m15 WHERE start < ?').run(cut).changes;
        // 完整留存的下界只推到已封闭的整分钟、整 15 分钟：cut 越过现在时，之后写进当前分钟的样本仍要汇总进 1 分钟、15 分钟桶。
        const now = this.now();
        this.raiseMeta('rawFloor', Math.min(cut, floorTo(now, MINUTE)));
        this.raiseMeta('m1Floor', Math.min(cut, floorTo(now, M15)));
        return n;
      });
      bytes = disk();
    }
    let over = false;
    // 按当前字节核定并写状态，写完再截断 WAL 重新量：状态写入把文件推过预算（未超 → 超）、或截断后回到预算内（超 → 回到预算内），都按最终字节再核定，至多再核定 3 次。
    const settle = () => {
      over = bytes > maxBytes;
      const lastError = deleted ? `over_budget：文件 ${before} 字节超出预算 ${maxBytes}，从最旧的数据起裁剪了 ${deleted} 行${over ? '，仍超出预算，暂停写入' : ''}`
        : over ? `over_budget：文件 ${bytes} 字节超出预算 ${maxBytes}，已无可删的历史，暂停写入` : null;
      transaction(this.db, () => this.setStatus(lastError ? { overBudget: over, lastError } : { overBudget: false }));
      bytes = disk();
    };
    settle();
    for (let again = 0; again < 3 && over !== bytes > maxBytes; again++) settle();
    return { overBudget: over, bytes, deleted };
  }

  // —— 查询 ——

  seriesByGlobalId(id) {
    const key = decodeSeriesId(id);
    return key && (this.q(`SELECT s.*, src.object_id, src.purged_before, src.purged_raw_until, src.purged_m1_until FROM series s JOIN sources src USING (source_id)
      WHERE s.source_id = ? AND s.series_key = ? AND s.active = 1`).get(key.sourceId, key.seriesId) ?? null);
  }

  describe({ sourceId, objectId, cursor, limit = 100 } = {}) {
    if (cursor !== undefined && !/^\d+$/.test(cursor)) throw invalid('cursor 无效');
    if (objectId !== undefined && normalizeObjectId(objectId) === null) throw invalid('objectId 须为规范 Coda 对象地址（coda://<种类>/<UUID>）');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw invalid('limit 须在 1 到 500 之间');
    const rows = this.q(`SELECT s.*, src.object_id FROM series s JOIN sources src USING (source_id)
      WHERE s.active = 1 AND (?1 IS NULL OR s.source_id = ?1) AND (?2 IS NULL OR src.object_id IN (SELECT value FROM json_each(?2))) AND s.id > ?3 ORDER BY s.id LIMIT ?4`)
      .all(sourceId ?? null, objectId === undefined ? null : JSON.stringify(objectKeys(objectId)), cursor === undefined ? 0 : Number(cursor), limit + 1);
    const page = rows.slice(0, limit);
    const series = page.map(row => {
      const e = this.q(`SELECT (SELECT MIN(${RAW_START}) FROM ${RAW_ROWS} WHERE t.series = ?1) AS rawLo, (SELECT MAX(${RAW_END}) FROM ${RAW_ROWS} WHERE t.series = ?1) AS rawHi,
        (SELECT MIN(start) FROM m1 WHERE series = ?1) AS m1Lo, (SELECT MAX(start) FROM m1 WHERE series = ?1) AS m1Hi,
        (SELECT MIN(start) FROM m15 WHERE series = ?1) AS m15Lo, (SELECT MAX(start) FROM m15 WHERE series = ?1) AS m15Hi`).get(row.id);
      return {
        seriesId: encodeSeriesId(row.source_id, row.series_key), sourceSeriesId: row.series_key, sourceId: row.source_id, objectId: row.object_id,
        name: row.name, group: row.grp, unit: row.kind === 'counter' ? `${row.unit}/s` : row.unit, kind: row.kind, overview: row.overview === 1,
        expectedIntervalMs: row.expected_ms,
        resolutions: [['raw', e.rawLo], ['1m', e.m1Lo], ['15m', e.m15Lo]].filter(([, lo]) => lo !== null).map(([name]) => name),
        earliestAt: minOf([e.rawLo, e.m1Lo, e.m15Lo]), latestAt: latestOf(e.rawHi, e.m1Hi, e.m15Hi),
      };
    });
    return { series, nextCursor: rows.length > limit ? String(page.at(-1).id) : null };
  }

  // 一条序列在 [lo, hi) 里某一档的桶（lo 按该档对齐；hi 不对齐时末桶只取到 hi）：已汇总的读桶表，水位之后的从更细的一档现算。
  bucketRows(series, resolution, lo, hi) {
    if (resolution === '1m') {
      const w1 = this.meta('w1', 0);
      const stored = this.q(`SELECT start, ${BUCKET_COLUMNS} FROM m1 WHERE series = ? AND start >= ? AND start < ? ORDER BY start`).all(series, lo, Math.min(hi, w1));
      // 现算的部分也不早于原始点完整留存的下界 rawFloor：跨过它的长 delta 只算它之后的尾部。
      const live = this.rollRaw(Math.max(lo, w1, this.meta('rawFloor', 0)), hi, series);
      return [...stored, ...live];
    }
    const w15 = this.meta('w15', 0);
    const stored = this.q(`SELECT start, ${BUCKET_COLUMNS} FROM m15 WHERE series = ? AND start >= ? AND start < ? ORDER BY start`).all(series, lo, Math.min(hi, w15));
    const from = Math.max(lo, w15);
    return [...stored, ...(from < hi ? mergeBuckets(this.bucketRows(series, '1m', from, hi), M15) : [])];
  }

  // 每个序列从细到粗选第一档点数不超过 maxPoints 的：raw 要窗口在原始点保留期内、起点不早于原始点完整留存的下界且实际点数（带上限地数）不超；
  // 1m 要窗口在 1 分钟桶保留期内、起点不早于 1 分钟桶完整留存的下界且对齐后的桶数不超；只有真要落到 15m 且对齐后仍超时才拒绝（too_many_points）。
  // 完整留存的下界是全局裁剪水位（rawFloor / m1Floor，延长保留期后它仍挡着已裁掉的时段）与该来源按源清除后的水位中较晚的那个。
  // 整份查询合计的点数（raw 按带上限的实际点数，1m、15m 按对齐桶数）超过 max(RANGE_MAX_POINTS, maxPoints)，或构造出的响应序列化超过 RANGE_MAX_BYTES 时，
  // 全部序列的最细可选档依次收到 1m、15m 重选；点数超配额时不构造结果就降档。全落到 15m 仍超就拒绝（too_many_points）。
  range({ seriesIds, from, to, maxPoints = DEFAULT_MAX_POINTS } = {}) {
    if (!Array.isArray(seriesIds) || !seriesIds.length || seriesIds.length > 50 || !seriesIds.every(id => typeof id === 'string' && id)) throw invalid('seriesIds 须为 1 到 50 个非空字符串');
    if (!isMs(from) || !isMs(to) || to <= from) throw invalid('from、to 须为毫秒时刻且 to 大于 from');
    if (to - from > MAX_RANGE_MS) throw invalid('窗口至多 400 天');
    if (!Number.isSafeInteger(maxPoints) || maxPoints < 1 || maxPoints > 10000) throw invalid('maxPoints 须在 1 到 10000 之间');
    const buckets = step => (ceilTo(to, step) - floorTo(from, step)) / step;
    const now = this.now(), retention = this.retentionMs, end = Math.max(from, Math.min(to, now)), missing = [];
    const rawFloor = this.meta('rawFloor', 0), m1Floor = this.meta('m1Floor', 0), found = [];
    for (const id of seriesIds) {
      const row = this.seriesByGlobalId(id);
      if (row) found.push([id, row]); else missing.push(id);
    }
    const quota = Math.max(RANGE_MAX_POINTS, maxPoints);
    // finest：0 各档都可选，1 最细选到 1m，2 只选 15m。
    for (let finest = 0; ; finest++) {
      const picks = found.map(([id, row]) => {
        const rawWhole = finest < 1 && from >= now - retention.raw && from >= Math.max(rawFloor, row.purged_raw_until);
        const m1Whole = finest < 2 && from >= now - retention.m1 && from >= Math.max(m1Floor, row.purged_m1_until);
        const rawPoints = rawWhole && this.q('SELECT COUNT(*) AS n FROM (SELECT 1 FROM raw WHERE series = ? AND at >= ? AND at < ? LIMIT ?)').get(row.id, from, end, maxPoints + 1).n;
        const [resolution, points] = rawWhole && rawPoints <= maxPoints ? ['raw', rawPoints] : m1Whole && buckets(MINUTE) <= maxPoints ? ['1m', buckets(MINUTE)] : ['15m', buckets(M15)];
        if (resolution === '15m' && points > maxPoints) throw new MetricsError('too_many_points', `${id} 在 15 分钟精度下也要 ${points} 个点，超过 maxPoints ${maxPoints}：缩小窗口或调大 maxPoints`);
        return { id, row, resolution, points };
      });
      const total = picks.reduce((sum, pick) => sum + pick.points, 0), coarsest = picks.every(pick => pick.resolution === '15m');
      if (total > quota && !coarsest) continue;
      if (total > quota) throw new MetricsError('too_many_points', `${picks.length} 条序列在 15 分钟精度下合计也要 ${total} 个点，超过单次查询上限 ${quota}：缩小窗口或分几次查询`);
      const series = picks.map(({ id, row, resolution }) => {
        const head = { seriesId: id, kind: row.kind, unit: row.kind === 'counter' ? `${row.unit}/s` : row.unit, resolution };
        return resolution === 'raw' ? { ...head, ...this.rawRange(row, from, end) } : { ...head, ...this.bucketRange(row, resolution, from, to, now) };
      });
      const result = { series, missing }, bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
      if (bytes <= RANGE_MAX_BYTES) return result;
      if (series.every(s => s.resolution === '15m')) throw new MetricsError('too_many_points', `${series.length} 条序列在 15 分钟精度下的结果也有 ${bytes} 字节，超过单次响应上限 ${RANGE_MAX_BYTES}：缩小窗口或分几次查询`);
    }
  }

  // 点与统计取 at ∈ [from, end)；覆盖与缺口按与窗口相交的全部观测区间（起 < end 且止 > from，含 end 之后向前覆盖的 gauge、counter 点与
  // from 之前开始的 delta，后两者不算进点与统计）的并集计，重叠的区间只算一次。
  rawRange(row, from, end) {
    const delta = row.kind === 'delta', reach = this.meta('spanMax', 0);
    const near = this.q('SELECT at, value, dur, flag FROM raw WHERE series = ? AND at >= ? AND at < ? ORDER BY at').all(row.id, from - reach, end + reach);
    const rows = near.filter(r => r.at >= from && r.at < end);
    const spans = near.map(({ at, value, dur, flag }) => [...spanOf(row.kind, at, dur, row.purged_before), flag, value]).filter(([start, stop]) => start < end && stop > from).sort((a, b) => a[0] - b[0]);
    const gaps = [];
    let cursor = from, covered = 0;
    for (const [start, stop, flag] of spans) {
      if (start >= end) break;
      if (start - cursor >= row.expected_ms) gaps.push({ from: cursor, to: start, reason: flag === RESET ? 'reset' : 'no_data' });
      if (stop > cursor) { covered += Math.max(0, Math.min(stop, end) - Math.max(start, cursor)); cursor = Math.min(stop, end); }
    }
    if (end - cursor >= row.expected_ms) gaps.push({ from: cursor, to: end, reason: 'no_data' });
    // 时长加权的均值与汇总档同一口径：每段观测区间按它与 [from, end) 的交集长度加权（含 end 之后向前覆盖进窗口的点）；样本数与 P95 仍按 at ∈ [from, end)。
    let weight = 0, wsum = 0;
    for (const [start, stop, , value] of spans) { const piece = Math.min(stop, end) - Math.max(start, from); weight += piece; wsum += value * piece; }
    const values = rows.map(r => r.value), sorted = [...values].sort((a, b) => a - b);
    const n = values.length, total = values.reduce((sum, v) => sum + v, 0);
    // gauge、counter 有交集时长就按时长加权（窗口里没有样本也给）；没有交集时长时退回样本均值并标 sample。
    const byTime = !delta && (weight > 0 || !n);
    return {
      stepMs: row.expected_ms, effectiveFrom: from, effectiveTo: end,
      points: rows.map(r => ({ at: r.at, value: r.value, avg: r.value, min: r.value, max: r.value, count: 1, coveredMs: r.dur })),
      gaps,
      coverageRatio: end > from ? Math.min(1, covered / (end - from)) : 0,
      stats: {
        min: n ? sorted[0] : null, max: n ? sorted[n - 1] : null,
        avg: byTime ? (weight ? wsum / weight : null) : n ? total / n : null,
        avgBasis: byTime ? 'duration' : 'sample', sum: delta && n ? total : null, count: n,
        p95: n ? sorted[Math.ceil(0.95 * n) - 1] : null, p95Basis: 'raw_samples',
      },
    };
  }

  // 桶档的实际统计区间是 [from 向下对齐, min(to 向上对齐, 现在))：点、统计、缺口与覆盖率都按它算。
  // 只被别的桶里的点跨桶覆盖、没有样本归属的桶（count 为 0）算覆盖、不算缺口，但不出点、不进统计。
  // 缺口：没有覆盖的连续时段（no_data：没有桶，或桶的覆盖为 0——有样本归属、但还没有区间覆盖到它），
  // 以及桶内记有中断或回退的桶（interrupted / reset），后者与 no_data 各自独立，不论前一个桶在不在都单独上报。
  // 取数上界就是 effectiveTo：未结束的桶只取到现在。
  bucketRange(row, resolution, from, to, now) {
    const step = resolution === '1m' ? MINUTE : M15, delta = row.kind === 'delta', lo = floorTo(from, step), hi = ceilTo(to, step);
    const effectiveTo = Math.max(lo, Math.min(hi, now));
    const rows = this.bucketRows(row.id, resolution, lo, effectiveTo);
    const avgOf = r => (delta || !r.covered ? r.sum / r.count : r.wsum / r.covered);
    const gaps = [], byStart = new Map(rows.map(r => [r.start, r]));
    let open = null;
    for (let start = lo; start < effectiveTo; start += step) {
      const r = byStart.get(start), stop = Math.min(start + step, effectiveTo);
      if (!r?.covered) {
        if (open) open.to = stop;
        else gaps.push(open = { from: start, to: stop, reason: 'no_data' });
      } else open = null;
      if (r?.gaps || r?.resets) gaps.push({ from: start, to: stop, reason: r.resets ? 'reset' : 'interrupted' });
    }
    const covered = rows.reduce((sum, r) => sum + Math.min(r.covered, step), 0), sampled = rows.filter(r => r.count);
    const count = rows.reduce((sum, r) => sum + r.count, 0), total = rows.reduce((sum, r) => sum + r.sum, 0);
    const weight = rows.reduce((sum, r) => sum + r.covered, 0), wsum = rows.reduce((sum, r) => sum + r.wsum, 0);
    const byTime = !delta && (weight > 0 || !count);
    return {
      stepMs: step, effectiveFrom: lo, effectiveTo,
      points: sampled.map(r => ({ at: r.start, value: delta ? r.sum : avgOf(r), avg: avgOf(r), min: r.min, max: r.max, count: r.count, coveredMs: Math.min(r.covered, step) })),
      gaps: gaps.filter(gap => gap.reason !== 'no_data' || gap.to - gap.from >= row.expected_ms),
      coverageRatio: effectiveTo > lo ? Math.min(1, covered / (effectiveTo - lo)) : 0,
      stats: {
        min: minOf(sampled.map(r => r.min)), max: maxOf(sampled.map(r => r.max)),
        avg: byTime ? (weight ? wsum / weight : null) : count ? total / count : null,
        avgBasis: byTime ? 'duration' : 'sample', sum: delta && count ? total : null, count,
        p95: null, p95Basis: 'unavailable_at_rollup',
      },
    };
  }

  // 每档按来源分组的行数与时间范围。
  perSource() {
    const result = new Map();
    for (const [key, rows, lo, hi] of [['raw', RAW_ROWS, RAW_START, RAW_END], ['m1', 'm1 t JOIN series s ON s.id = t.series', 't.start', 't.start'], ['m15', 'm15 t JOIN series s ON s.id = t.series', 't.start', 't.start']]) {
      for (const row of this.q(`SELECT s.source_id AS sourceId, COUNT(*) AS n, MIN(${lo}) AS lo, MAX(${hi}) AS hi FROM ${rows} GROUP BY s.source_id`).all()) {
        result.set(row.sourceId, { ...result.get(row.sourceId), [key]: row });
      }
    }
    return result;
  }

  storage() {
    const files = fileStats(this.db, this.path), bytes = tableBytes(this.db), retention = this.retentionMs, status = this.status;
    const totals = this.q('SELECT (SELECT COUNT(*) FROM raw) AS raw, (SELECT COUNT(*) FROM m1) AS m1, (SELECT COUNT(*) FROM m15) AS m15, (SELECT COUNT(*) FROM series WHERE active = 1) AS series').get();
    const window = (from, lo, hi, step, retentionMs) => {
      const row = this.q(`SELECT MIN(${lo}) AS lo, MAX(${hi}) AS hi FROM ${from}`).get();
      return { retentionMs, earliestAt: row.lo, latestAt: row.hi === null ? null : row.hi + step };
    };
    const counts = this.perSource();
    const seriesCounts = new Map(this.q('SELECT source_id, COUNT(*) AS n FROM series WHERE active = 1 GROUP BY source_id').all().map(row => [row.source_id, row.n]));
    const share = (table, n, total) => (total ? (bytes[table] ?? 0) * n / total : 0);
    const sources = this.q('SELECT * FROM sources ORDER BY source_id').all().map(src => {
      const c = counts.get(src.source_id) ?? {}, seriesCount = seriesCounts.get(src.source_id) ?? 0;
      const rawPoints = c.raw?.n ?? 0, m1Buckets = c.m1?.n ?? 0, m15Buckets = c.m15?.n ?? 0;
      return {
        sourceId: src.source_id, sourceName: src.name, objectId: src.object_id, seriesCount, rawPoints, m1Buckets, m15Buckets,
        estimatedBytes: Math.round(share('raw', rawPoints, totals.raw) + share('m1', m1Buckets, totals.m1) + share('m15', m15Buckets, totals.m15) + share('series', seriesCount, totals.series)),
        earliestAt: minOf([c.raw?.lo, c.m1?.lo, c.m15?.lo]), latestAt: latestOf(c.raw?.hi ?? null, c.m1?.hi ?? null, c.m15?.hi ?? null),
        lastWriteAt: src.last_write_at, lastError: src.last_error,
      };
    });
    return {
      path: this.path, ...files,
      retention: retentionOf(this.config),
      windows: {
        raw: window(RAW_ROWS, RAW_START, RAW_END, 0, retention.raw),
        m1: window('m1', 'start', 'start', MINUTE, retention.m1), m15: window('m15', 'start', 'start', M15, retention.m15),
      },
      budget: { maxBytes: this.config.maxBytes, maxSeries: this.config.maxSeries, seriesCount: totals.series, overBudget: status.overBudget, lastError: status.lastError },
      sources,
    };
  }

  // —— 管理 ——

  proposedRetention(input = {}) {
    const proposed = { ...retentionOf(this.config) };
    for (const key of Object.keys(proposed)) if (input[key] !== undefined) proposed[key] = input[key];
    const problem = retentionProblem(proposed);
    if (problem) throw invalid(problem);
    return proposed;
  }

  // 预览令牌：「截止时刻 asOf . HMAC(策略, asOf)」，只认本进程签的、策略一致、未过期（asOf + PREVIEW_TTL_MS）的。
  sign(retention, asOf) {
    return createHmac('sha256', this.previewKey).update(JSON.stringify([retention.rawRetentionHours, retention.m1RetentionHours, retention.m15RetentionDays, asOf])).digest('base64url');
  }

  // 令牌绑定的 asOf；无效、与这组保留期不符或已过期就抛 preview_required，要调用方重新预览。
  previewAsOf(token, retention, now) {
    const [head, signature, ...rest] = typeof token === 'string' ? token.split('.') : [];
    const asOf = /^\d+$/.test(head ?? '') ? Number(head) : null;
    if (asOf === null || rest.length || signature !== this.sign(retention, asOf)) throw new MetricsError('preview_required', 'previewToken 无效或与这组保留期不符：请重新预览后再应用');
    if (now > asOf + PREVIEW_TTL_MS) throw new MetricsError('preview_required', `预览已过期（${PREVIEW_TTL_MS / MINUTE} 分钟内有效）：请重新预览后再应用`);
    return asOf;
  }

  // 只读地数出 apply-retention 会删的行：已有的过期行，加上应用时先从细档新汇总出来、随即又过期被删的桶；
  // earliestKeptAt 是应用后实际还留着的数据里最早的时刻（各档留下的行与新汇总出来的桶取最早，没有数据为 null）。
  // 返回的 previewToken 绑定这组策略与截止时刻 asOf，凭它在 expiresAt 之前 apply-retention 按同一个 asOf 截断。
  previewRetention(input) {
    const now = this.now(), retention = this.proposedRetention(input);
    const { w1, w15, W1, W15, r1, rawCut, m1Cut, m15Cut } = this.plan(retentionMsOf(retention), now);
    const m15Limit = Math.min(W15, floorTo(m15Cut, M15)), m15Kept = ceilTo(m15Cut - M15 + 1, M15);
    const bySource = (sql, ...params) => new Map(this.q(`SELECT s.source_id AS id, COUNT(*) AS n FROM (${sql}) t JOIN series s ON s.id = t.series GROUP BY s.source_id`).all(...params).map(r => [r.id, r.n]));
    const add = (...maps) => { const sum = new Map(); for (const map of maps) for (const [id, n] of map) sum.set(id, (sum.get(id) ?? 0) + n); return sum; };
    const owner = new Map(this.q('SELECT id, source_id FROM series').all().map(row => [row.id, row.source_id]));
    // 应用时新汇总出的桶（rollRaw 的行）按来源计数；进 15 分钟桶的按 (序列, 15 分钟) 去重。
    const tally = rows => { const sum = new Map(); for (const { series } of rows) sum.set(owner.get(series), (sum.get(owner.get(series)) ?? 0) + 1); return sum; };
    const raw = bySource(`SELECT series FROM raw WHERE ${RAW_EXPIRED}`, rawCut);
    const m1 = add(bySource('SELECT series FROM m1 WHERE start < ?', m1Cut), tally(this.rollRaw(r1, Math.min(W1, m1Cut))));
    const quarters = [...this.q('SELECT series, start FROM m1 WHERE start >= ? AND start < ?').all(w15, m15Limit), ...this.rollRaw(r1, m15Limit)];
    const m15 = add(bySource('SELECT series FROM m15 WHERE start <= ?', m15Cut - M15), tally(new Map(quarters.map(r => [`${r.series}:${floorTo(r.start, M15)}`, r])).values()));
    const names = new Map(this.q('SELECT source_id, name FROM sources').all().map(row => [row.source_id, row.name]));
    const sources = [...new Set([...raw.keys(), ...m1.keys(), ...m15.keys()])].sort().map(sourceId => ({ sourceId, sourceName: names.get(sourceId) ?? sourceId, rawPoints: raw.get(sourceId) ?? 0, m1Buckets: m1.get(sourceId) ?? 0, m15Buckets: m15.get(sourceId) ?? 0 }));
    const affected = sources.reduce((sum, s) => ({ rawPoints: sum.rawPoints + s.rawPoints, m1Buckets: sum.m1Buckets + s.m1Buckets, m15Buckets: sum.m15Buckets + s.m15Buckets }), { rawPoints: 0, m1Buckets: 0, m15Buckets: 0 });
    const first = (sql, ...params) => this.q(sql).get(...params).t;
    const earliestRolled = (lo, hi) => minOf(this.rollRaw(lo, hi).map(r => r.start));
    const new15 = minOf([first('SELECT MIN(start) AS t FROM m1 WHERE start >= ? AND start < ?', Math.max(w15, m15Kept), W15), earliestRolled(Math.max(r1, m15Kept), W15)]);
    const earliestKeptAt = minOf([
      first(`SELECT MIN(at) AS t FROM raw WHERE NOT (${RAW_EXPIRED})`, rawCut),
      first('SELECT MIN(start) AS t FROM m1 WHERE start >= ?', m1Cut),
      earliestRolled(Math.max(r1, m1Cut), W1),
      first('SELECT MIN(start) AS t FROM m15 WHERE start >= ?', m15Kept),
      new15 === null ? null : floorTo(new15, M15),
    ]);
    return { retention, asOf: now, expiresAt: now + PREVIEW_TTL_MS, previewToken: `${now}.${this.sign(retention, now)}`, cutoffs: { raw: rawCut, m1: m1Cut, m15: m15Cut }, earliestKeptAt, affected, sources };
  }

  writePolicy(retention, at) {
    this.q(`INSERT INTO retention_policy (id, raw_hours, m1_hours, m15_days, applied_at) VALUES (1, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET raw_hours = excluded.raw_hours, m1_hours = excluded.m1_hours, m15_days = excluded.m15_days, applied_at = excluded.applied_at`)
      .run(retention.rawRetentionHours, retention.m1RetentionHours, retention.m15RetentionDays, at);
  }

  // 库里还没有保留策略（首次建库）时，按 input（不给的沿用当前值）定下初始策略并持久化；已有策略就什么都不做——之后只有 apply-retention 能改它。
  initRetention(input) {
    if (this.q('SELECT 1 FROM retention_policy').get()) return;
    const retention = this.proposedRetention(input);
    this.writePolicy(retention, this.now());
    this.configure(retention);
  }

  // 在一个事务里写入保留策略、汇总、按新保留期裁剪；提交成功后才换内存里的策略。重开时以写入的策略为准。
  // 任何一档比现行策略短（会删数据）都必须带 preview-retention 发的、策略一致且未过期的 previewToken；带了令牌就按它的 asOf 汇总与截断，
  // 同一枚有效令牌重发做同一件事。只延长或不变的可以不带令牌，按现在截断。
  applyRetention(input) {
    const now = this.now(), retention = this.proposedRetention(input), current = retentionOf(this.config);
    const shorter = Object.keys(retention).some(key => retention[key] < current[key]);
    if (input.previewToken === undefined && shorter) throw new MetricsError('preview_required', '缩短保留期会删除数据：先 preview-retention 预览，再带它返回的 previewToken 应用');
    const asOf = input.previewToken === undefined ? now : this.previewAsOf(input.previewToken, retention, now);
    const before = fileStats(this.db, this.path);
    const deleted = transaction(this.db, () => {
      this.writePolicy(retention, now);
      this.rollupIn(asOf);
      return this.pruneIn(asOf, retentionMsOf(retention));
    });
    this.configure(retention);
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return { retention, deleted, before, after: fileStats(this.db, this.path) };
  }

  // 清除一个来源 beforeAt 之前的原始点（delta 要整段区间都不晚于 beforeAt，跨截止的留着、只算截止之后的覆盖）、结束不晚于 beforeAt 的完整桶、基线与预览缓存；
  // 跨 beforeAt 的桶整桶保留，不重算。
  // effectiveBeforeAt（beforeAt 向下对齐到 15 分钟）之前的数据在各档都已清除，[effectiveBeforeAt, beforeAt) 的观测可能仍在跨界的桶里；
  // 不早于 beforeAt 的观测绝不删除。记下 purged_before，之后迟到的更早样本不再写入；记下细档不再完整的时段上界，落进去的晚到点不触发跨界桶重算；
  // 不再有任何数据的序列停用（active = 0）：移出目录、让出序列名额，但 kind / unit 的身份绑定保留，之后同一序列 ID 改报类型或单位仍被拒绝。
  purgeSource({ sourceId, beforeAt } = {}) {
    if (typeof sourceId !== 'string' || !sourceId) throw invalid('sourceId 须为非空字符串');
    const now = this.now();
    if (!isMs(beforeAt) || beforeAt > now) throw invalid('beforeAt 须为不晚于现在的毫秒时刻');
    if (!this.q('SELECT 1 FROM sources WHERE source_id = ?').get(sourceId)) throw new MetricsError('not_found', `没有来源 ${sourceId}`);
    const before = fileStats(this.db, this.path);
    const ids = 'SELECT id FROM series WHERE source_id = ?';
    const deleted = transaction(this.db, () => {
      const counts = {
        rawPoints: this.q(`DELETE FROM raw WHERE series IN (SELECT id FROM series WHERE source_id = ?2) AND ${RAW_EXPIRED}`).run(beforeAt, sourceId).changes,
        m1Buckets: this.q(`DELETE FROM m1 WHERE series IN (${ids}) AND start <= ?`).run(sourceId, beforeAt - MINUTE).changes,
        m15Buckets: this.q(`DELETE FROM m15 WHERE series IN (${ids}) AND start <= ?`).run(sourceId, beforeAt - M15).changes,
        baselines: this.q(`DELETE FROM baselines WHERE series IN (${ids}) AND at < ?`).run(sourceId, beforeAt).changes,
        previews: this.q('DELETE FROM previews WHERE source_id = ?').run(sourceId).changes,
      };
      counts.series = this.q(`UPDATE series SET active = 0 WHERE source_id = ? AND active = 1 AND NOT EXISTS (SELECT 1 FROM raw WHERE series = series.id) AND NOT EXISTS (SELECT 1 FROM m1 WHERE series = series.id)
        AND NOT EXISTS (SELECT 1 FROM m15 WHERE series = series.id) AND NOT EXISTS (SELECT 1 FROM baselines WHERE series = series.id)`).run(sourceId).changes;
      this.q('UPDATE sources SET purged_before = MAX(purged_before, ?), purged_raw_until = MAX(purged_raw_until, ?), purged_m1_until = MAX(purged_m1_until, ?) WHERE source_id = ?')
        .run(beforeAt, ceilTo(beforeAt, MINUTE), ceilTo(beforeAt, M15), sourceId);
      return counts;
    });
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const after = fileStats(this.db, this.path);
    return { sourceId, beforeAt, effectiveBeforeAt: floorTo(beforeAt, M15), deletedPoints: deleted.rawPoints + deleted.m1Buckets + deleted.m15Buckets, deleted, reclaimableBytes: after.reclaimableBytes, before, after };
  }

  // —— 预览 ——

  // 当前有效来源（activeSourceIds，不给就是库里全部来源）各取至多 2 条首选序列最近 24 个完整分钟的值，缓存进 previews 表，其余来源的缓存撤掉；
  // 已停用的来源历史仍在库里（storage、describe、range 照常），只是不再出现在现行预览里。
  // 超出容量预算期间不写（同 ingest 拒收），返回 { refreshed: false, reason: 'over_budget' }，调用方据此知道缓存没有更新。
  refreshPreviews(activeSourceIds) {
    if (this.status.overBudget) return { refreshed: false, reason: 'over_budget' };
    const end = floorTo(this.now(), MINUTE), start = end - PREVIEW_POINTS * MINUTE, active = activeSourceIds && new Set(activeSourceIds);
    transaction(this.db, () => {
      for (const { source_id: id } of this.q('SELECT source_id FROM previews').all()) if (active && !active.has(id)) this.q('DELETE FROM previews WHERE source_id = ?').run(id);
      for (const src of this.q('SELECT source_id, object_id FROM sources').all()) {
        if (active && !active.has(src.source_id)) continue;
        const picks = this.q('SELECT * FROM series WHERE source_id = ? AND active = 1 ORDER BY overview DESC, id LIMIT ?').all(src.source_id, PREVIEW_SERIES_PER_OBJECT);
        const series = picks.map(row => {
          const byStart = new Map(this.bucketRows(row.id, '1m', start, end).filter(r => r.count).map(r => [r.start, row.kind === 'delta' ? r.sum : r.covered ? r.wsum / r.covered : r.sum / r.count]));
          return { sourceId: row.source_id, seriesId: encodeSeriesId(row.source_id, row.series_key), name: row.name, unit: row.kind === 'counter' ? `${row.unit}/s` : row.unit, overview: row.overview === 1,
            start, stepMs: MINUTE, values: Array.from({ length: PREVIEW_POINTS }, (_, i) => byStart.get(start + i * MINUTE) ?? null) };
        });
        this.q('INSERT INTO previews (source_id, object_id, body, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (source_id) DO UPDATE SET object_id = excluded.object_id, body = excluded.body, updated_at = excluded.updated_at')
          .run(src.source_id, src.object_id, JSON.stringify(series), this.now());
      }
    });
    return { refreshed: true };
  }

  // metrics/series@1 发现记录的 spec：来源数、序列数与按对象合并的有界预览（来自预览缓存，只含 activeSourceIds 里的当前有效来源；不给就是缓存里全部）。
  record({ name, machineName, activeSourceIds }) {
    const objects = new Map(), active = activeSourceIds && new Set(activeSourceIds);
    for (const row of this.q('SELECT source_id, object_id, body FROM previews ORDER BY source_id').all()) {
      if (active && !active.has(row.source_id)) continue;
      const series = objects.get(row.object_id) ?? [];
      objects.set(row.object_id, series.concat(JSON.parse(row.body)));
    }
    const counts = this.q('SELECT (SELECT COUNT(*) FROM sources) AS sources, (SELECT COUNT(*) FROM series WHERE active = 1) AS series').get();
    return { name, machineName, sourceCount: counts.sources, seriesCount: counts.series, previews: buildPreviews([...objects].map(([objectId, series]) => ({ objectId, series }))) };
  }
}
