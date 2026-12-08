// 分层时序存储：写入去重、gauge / counter / delta 三种语义、原始点 → 1 分钟桶 → 15 分钟桶的降采样与清理、容量预算，
// 以及 metrics/series@1 的 describe、range、storage、preview-retention、apply-retention、purge-source。
//
// 时间口径：原始点按 at 落桶（桶 [B, B + 步长) 收 at ∈ [B, B + 步长)），查询窗口 [from, to) 也按 at 取。
//   gauge   at = 观测时刻，覆盖 [at − dur, at)，dur = min(与上一点的间隔, 2 × 期望间隔)，没有上一点为期望间隔；
//   counter at = 观测时刻，值为与基线之间的每秒速率，覆盖 [基线时刻, at)；计数回退、质量异常、无值或间隔超过
//           max(300 s, 5 × 期望间隔) 时只换基线、不出点，留下缺口，绝不产生假尖峰；不晚于已处理最晚时刻的样本一律当重放拦下；
//   delta   at = 区间起点（bucketStartMs，没给就是 观测时刻 − 期望间隔），覆盖 [at, at + dur)；同一区间重报按 at 覆盖修正。
// 降采样：汇总桶与进度水位在同一事务里落盘（w1：早于它的 1 分钟桶都已汇总；w15 同理），裁剪在汇总提交之后另做，
// 只删已汇总且过期的细粒度行，原始点按整分钟、1 分钟桶按整 15 分钟裁（rawFloor、m1Floor 记下裁到哪），
// 所以留下来的每个 1 分钟、15 分钟时段的细档都是完整的；中途崩溃重启后从水位续跑，汇总按桶整体重算（upsert），重跑不会重复累加。
// 晚到的样本落进已汇总的分钟时按完整的细档重算那个 1 分钟桶（及所在 15 分钟桶）；细档已被裁掉的时段不再接受晚到样本。
import { closeDb, fileStats, openDb, tableBytes, transaction } from './db.mjs';
import { buildPreviews, PREVIEW_POINTS, PREVIEW_SERIES_PER_OBJECT } from './preview.mjs';

const MINUTE = 60_000, M15 = 15 * MINUTE, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const LATE_MS = MINUTE;
export const MAX_RANGE_MS = 400 * DAY;
export const DEFAULT_MAX_POINTS = 1000;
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
const OBJECT_ID = /^coda:\/\/([a-z][a-z0-9-]{0,62})\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
export function normalizeObjectId(value) {
  const match = typeof value === 'string' ? OBJECT_ID.exec(value) : null;
  return match && `coda://${match[1]}/${match[2].toLowerCase()}`;
}
export const isCanonicalObjectId = value => typeof value === 'string' && normalizeObjectId(value) === value;

const KINDS = new Set(['gauge', 'counter', 'delta']);
const QUALITIES = new Set(['ok', 'error', 'unsupported']);
const BUCKET_COLUMNS = 'min, max, sum, count, covered, wsum, gaps, resets';
const UPSERT_BUCKET = `ON CONFLICT (series, start) DO UPDATE SET min = excluded.min, max = excluded.max, sum = excluded.sum, count = excluded.count, covered = excluded.covered, wsum = excluded.wsum, gaps = excluded.gaps, resets = excluded.resets`;
const RAW_AGGREGATE = `MIN(value), MAX(value), SUM(value), COUNT(*), SUM(dur), SUM(value * dur), SUM(flag = ${GAP}), SUM(flag = ${RESET})`;
const FROM_RAW = (step, where) => `SELECT series, (at / ${step}) * ${step} AS b, ${RAW_AGGREGATE} FROM raw WHERE ${where} GROUP BY series, b`;
const FROM_M1 = where => `SELECT series, (start / ${M15}) * ${M15} AS b, MIN(min), MAX(max), SUM(sum), SUM(count), SUM(covered), SUM(wsum), SUM(gaps), SUM(resets) FROM m1 WHERE ${where} GROUP BY series, b`;

export class MetricsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const invalid = message => new MetricsError('invalid_input', message);

const floorTo = (at, step) => Math.floor(at / step) * step;
const ceilTo = (at, step) => Math.ceil(at / step) * step;
const minOf = (...values) => { const known = values.filter(v => v !== null && v !== undefined); return known.length ? Math.min(...known) : null; };
const latestOf = (rawHi, m1Hi, m15Hi) => rawHi ?? (m1Hi === null || m1Hi === undefined ? (m15Hi === null || m15Hi === undefined ? null : m15Hi + M15) : m1Hi + MINUTE);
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
  const { seriesId, name, unit, kind, observedAt, value, quality, bucketStartMs, bucketEndMs } = sample;
  if (typeof seriesId !== 'string' || !seriesId) return 'invalid_sample:seriesId';
  if (typeof name !== 'string' || !name) return 'invalid_sample:name';
  if (typeof unit !== 'string') return 'invalid_sample:unit';
  if (!KINDS.has(kind)) return 'invalid_sample:kind';
  if (!isMs(observedAt) || observedAt === 0) return 'invalid_sample:observedAt';
  if (!QUALITIES.has(quality)) return 'invalid_sample:quality';
  if (value !== null && !Number.isFinite(value)) return 'invalid_sample:value';
  if ((bucketStartMs !== undefined || bucketEndMs !== undefined) && !(isMs(bucketStartMs) && isMs(bucketEndMs) && bucketStartMs < bucketEndMs)) return 'invalid_sample:bucket';
  return null;
}

// 细粒度桶并成粗粒度桶（桶行：start、min、max、sum、count、covered、wsum、gaps、resets）。
function mergeBuckets(rows, step) {
  const merged = new Map();
  for (const row of rows) {
    const start = floorTo(row.start, step), into = merged.get(start);
    if (!into) { merged.set(start, { ...row, start }); continue; }
    into.min = Math.min(into.min, row.min); into.max = Math.max(into.max, row.max);
    into.sum += row.sum; into.count += row.count; into.covered += row.covered; into.wsum += row.wsum; into.gaps += row.gaps; into.resets += row.resets;
  }
  return [...merged.values()].sort((a, b) => a.start - b.start);
}

export function openStore({ stateDir, config = {}, now = Date.now }) {
  return new Store(stateDir, config, now);
}

class Store {
  constructor(stateDir, config, now) {
    ({ db: this.db, path: this.path } = openDb(stateDir));
    this.now = now;
    this.statements = new Map();
    this.config = { ...DEFAULTS };
    this.configure(config);
    const policy = this.q('SELECT raw_hours, m1_hours, m15_days FROM retention_policy').get();
    if (policy) this.configure({ rawRetentionHours: policy.raw_hours, m1RetentionHours: policy.m1_hours, m15RetentionDays: policy.m15_days });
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

  setStatus(patch) { this.setMeta('status', { ...this.status, ...patch, ...(typeof patch.lastError === 'string' && { lastError: clip(patch.lastError) }), updatedAt: this.now() }); }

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

  // source：{ sourceId, objectId, name, sourceType, intervalSeconds, group? }（metrics/source@1 的记录 ID 与 spec）；samples：sample 的结果。
  // 来源已登记的对象绑定；没登记过返回 undefined。
  objectOf(sourceId) { return this.q('SELECT object_id FROM sources WHERE source_id = ?').get(sourceId)?.object_id; }

  // 超出容量预算且已无历史可删时（overBudget）整批拒收。
  // 一个来源记录终身绑定一个目标对象：objectId 不是规范地址、或与已登记的不同，整批拒绝（抛错），不改 sources 与既有序列。
  ingest(source, samples) {
    const objectId = normalizeObjectId(source.objectId);
    if (objectId === null) throw invalid(`来源 ${source.sourceId} 的 objectId 不是规范 Coda 对象地址（coda://<种类>/<UUID>）`);
    const bound = this.objectOf(source.sourceId);
    if (bound !== undefined && bound !== objectId) throw new MetricsError('conflict', `来源 ${source.sourceId} 已绑定 ${bound}，不能改绑 ${objectId}：换目标请发布新的来源记录`);
    const now = this.now(), result = { accepted: 0, duplicates: 0, skipped: 0, rejected: 0, late: 0, errors: [] };
    const reject = (sample, code) => { result.rejected++; if (result.errors.length < 20) result.errors.push({ seriesId: typeof sample?.seriesId === 'string' ? sample.seriesId : null, code }); };
    if (this.status.overBudget) { for (const sample of samples) reject(sample, 'over_budget'); return result; }
    transaction(this.db, () => {
      const intervalMs = source.intervalSeconds * 1000;
      const { purged_before: purgedBefore, purged_raw_until: purgedRawUntil, purged_m1_until: purgedM1Until } = this.q(`INSERT INTO sources (source_id, object_id, name, source_type, interval_ms, grp) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (source_id) DO UPDATE SET name = excluded.name, source_type = excluded.source_type, interval_ms = excluded.interval_ms, grp = excluded.grp
        RETURNING purged_before, purged_raw_until, purged_m1_until`).get(source.sourceId, objectId, source.name, source.sourceType, intervalMs, source.group ?? null);
      const w1 = this.meta('w1', 0), w15 = this.meta('w15', 0), floor = Math.max(this.meta('rawFloor', 0), this.meta('m1Floor', 0));
      const dirty = new Map();
      let lastError = null;
      for (const sample of samples) {
        const problem = sampleProblem(sample);
        if (problem) { reject(sample, problem); continue; }
        const series = this.seriesFor(source.sourceId, sample, intervalMs);
        if (typeof series === 'string') { reject(sample, series); lastError = `${series}：${sample.seriesId}`; continue; }
        if (sample.quality !== 'ok' || sample.value === null) {
          if (series.kind === 'counter' && !this.q(`INSERT INTO baselines (series, value, at, valid, pending) VALUES (?, 0, ?, 0, 0)
            ON CONFLICT (series) DO UPDATE SET at = excluded.at, valid = 0 WHERE baselines.at < excluded.at`).run(series.id, sample.observedAt).changes) { result.duplicates++; continue; }
          result.skipped++;
          if (sample.quality === 'error') lastError = `${sample.seriesId}：${sample.error ?? 'error'}`;
          continue;
        }
        const at = series.kind === 'delta' ? sample.bucketStartMs ?? sample.observedAt - series.expected_ms : sample.observedAt;
        if (at < purgedBefore) { reject(sample, 'purged'); continue; }
        // 已汇总的分钟：细档（这一分钟的原始点；所在 15 分钟也已汇总时，还有那 15 分钟的 1 分钟桶）不完整就不接收，免得残缺重算覆盖汇总桶。
        if (at < w1 && at < Math.max(floor, floorTo(at, M15) < w15 ? purgedM1Until : purgedRawUntil)) { result.late++; continue; }
        const point = this.pointFor(series, sample, at);
        if (point === 'duplicate') { result.duplicates++; continue; }
        if (point === null) continue;
        const sql = series.kind === 'delta'
          ? 'INSERT INTO raw (series, at, value, dur, flag) VALUES (?, ?, ?, ?, ?) ON CONFLICT (series, at) DO UPDATE SET value = excluded.value, dur = excluded.dur WHERE raw.value <> excluded.value OR raw.dur <> excluded.dur'
          : 'INSERT INTO raw (series, at, value, dur, flag) VALUES (?, ?, ?, ?, ?) ON CONFLICT (series, at) DO NOTHING';
        if (!this.q(sql).run(series.id, at, point.value, point.dur, point.flag).changes) { result.duplicates++; continue; }
        result.accepted++;
        if (at < w1) dirty.set(`${series.id}:${floorTo(at, MINUTE)}`, [series.id, floorTo(at, MINUTE)]);
      }
      for (const [series, start] of dirty.values()) this.recompute(series, start, w1, w15);
      this.q('UPDATE sources SET last_write_at = CASE WHEN ? THEN ? ELSE last_write_at END, last_error = ? WHERE source_id = ?').run(result.accepted ? 1 : 0, now, lastError && clip(lastError), source.sourceId);
      if (lastError?.startsWith('max_series')) this.setStatus({ lastError });
    });
    return result;
  }

  // 序列目录里的这条序列；没有就登记，到了 maxSeries 上限返回 'max_series'。类型或单位变了返回 'kind_mismatch'、'unit_mismatch'（不写该样本）；显示名、分组、overview 可更新。
  seriesFor(sourceId, sample, expectedMs) {
    const row = this.q('SELECT * FROM series WHERE source_id = ? AND series_key = ?').get(sourceId, sample.seriesId);
    const fields = [sample.name, sample.group ?? null, sample.unit, sample.overview ? 1 : 0, expectedMs];
    if (!row) {
      if (this.q('SELECT COUNT(*) AS n FROM series').get().n >= this.config.maxSeries) return 'max_series';
      return this.q('INSERT INTO series (source_id, series_key, kind, name, grp, unit, overview, expected_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *').get(sourceId, sample.seriesId, sample.kind, ...fields);
    }
    if (row.kind !== sample.kind) return 'kind_mismatch';
    if (row.unit !== sample.unit) return 'unit_mismatch';
    if (row.name !== fields[0] || row.grp !== fields[1] || row.overview !== fields[3] || row.expected_ms !== fields[4]) {
      this.q('UPDATE series SET name = ?, grp = ?, overview = ?, expected_ms = ? WHERE id = ?').run(fields[0], fields[1], fields[3], fields[4], row.id);
      return { ...row, expected_ms: expectedMs };
    }
    return row;
  }

  // 一条有效样本要写的原始点：{ value, dur, flag }；counter 的段起点返回 null（只记基线），重放或乱序返回 'duplicate'。
  // flag：这一点之前有没有覆盖不到的中断（GAP），或计数器回退（RESET）。
  pointFor(series, sample, at) {
    const expected = series.expected_ms;
    if (series.kind !== 'counter') {
      const prev = this.q('SELECT at, dur FROM raw WHERE series = ? AND at < ? ORDER BY at DESC LIMIT 1').get(series.id, at);
      if (series.kind === 'delta') return { value: sample.value, dur: sample.bucketEndMs === undefined ? expected : sample.bucketEndMs - sample.bucketStartMs, flag: prev && at - (prev.at + prev.dur) >= expected ? GAP : 0 };
      return { value: sample.value, dur: prev ? Math.min(at - prev.at, 2 * expected) : expected, flag: prev && at - prev.at >= 3 * expected ? GAP : 0 };
    }
    const base = this.q('SELECT value, at, valid, pending FROM baselines WHERE series = ?').get(series.id);
    if (base && at <= base.at) return 'duplicate';
    const resumed = base && base.valid === 1 && sample.value >= base.value && at - base.at <= counterBreakMs(expected);
    const pending = resumed || !base ? 0 : base.valid === 1 && sample.value < base.value ? RESET : GAP;
    this.q('INSERT INTO baselines (series, value, at, valid, pending) VALUES (?, ?, ?, 1, ?) ON CONFLICT (series) DO UPDATE SET value = excluded.value, at = excluded.at, valid = 1, pending = excluded.pending')
      .run(series.id, sample.value, at, pending);
    if (!resumed) return null;
    return { value: (sample.value - base.value) / ((at - base.at) / 1000), dur: at - base.at, flag: base.pending };
  }

  // 按原始点重算一个已汇总的 1 分钟桶，并按 1 分钟桶重算它所在的已汇总 15 分钟桶。只对细档完整的时段调用（见 ingest 的 floor）。
  recompute(series, start, w1, w15) {
    if (start >= w1) return;
    this.q(`INSERT INTO m1 (series, start, ${BUCKET_COLUMNS}) ${FROM_RAW(MINUTE, 'series = ? AND at >= ? AND at < ?')} ${UPSERT_BUCKET}`).run(series, start, start + MINUTE);
    const start15 = floorTo(start, M15);
    if (start15 >= w15) return;
    this.q(`INSERT INTO m15 (series, start, ${BUCKET_COLUMNS}) ${FROM_M1('series = ? AND start >= ? AND start < ?')} ${UPSERT_BUCKET}`).run(series, start15, start15 + M15);
  }

  // —— 降采样、清理与预算 ——

  maintain() {
    return { rolled: this.rollup(), pruned: this.prune(), budget: this.enforceBudget() };
  }

  // 汇总并按 retentionMs 裁剪之后的水位与各档截断（不改库）；裁剪与 preview-retention、apply-retention 共用。
  //   原始点删 at < rawCut（整分钟、已汇总）；1 分钟桶删 start < m1Cut（整 15 分钟、已汇总）；15 分钟桶删 start + 15 分钟 ≤ m15Cut。
  plan(retentionMs, now) {
    const w1 = this.meta('w1', 0), w15 = this.meta('w15', 0), W1 = Math.max(w1, floorTo(now - LATE_MS, MINUTE)), W15 = Math.max(w15, floorTo(W1, M15));
    return { w1, w15, W1, W15, rawCut: floorTo(Math.min(W1, now - retentionMs.raw), MINUTE), m1Cut: floorTo(Math.min(W15, now - retentionMs.m1), M15), m15Cut: now - retentionMs.m15 };
  }

  // 汇总：结束早于 现在 − LATE_MS 的分钟汇总进 1 分钟桶，整段已汇总的 15 分钟汇总进 15 分钟桶；桶与水位同一事务落盘。
  rollup() { return transaction(this.db, () => this.rollupIn(this.now())); }

  rollupIn(now) {
    const { w1, w15, W1, W15 } = this.plan(this.retentionMs, now);
    let m1Buckets = 0, m15Buckets = 0;
    if (W1 > w1) {
      m1Buckets = this.q(`INSERT INTO m1 (series, start, ${BUCKET_COLUMNS}) ${FROM_RAW(MINUTE, 'at >= ? AND at < ?')} ${UPSERT_BUCKET}`).run(w1, W1).changes;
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
    const rawPoints = this.q('DELETE FROM raw WHERE at < ?').run(rawCut).changes;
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
        this.raiseMeta('rawFloor', cut);
        this.raiseMeta('m1Floor', cut);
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
    return key && (this.q('SELECT s.*, src.object_id FROM series s JOIN sources src USING (source_id) WHERE s.source_id = ? AND s.series_key = ?').get(key.sourceId, key.seriesId) ?? null);
  }

  describe({ sourceId, objectId, cursor, limit = 100 } = {}) {
    if (cursor !== undefined && !/^\d+$/.test(cursor)) throw invalid('cursor 无效');
    if (objectId !== undefined && normalizeObjectId(objectId) === null) throw invalid('objectId 须为规范 Coda 对象地址（coda://<种类>/<UUID>）');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw invalid('limit 须在 1 到 500 之间');
    const rows = this.q(`SELECT s.*, src.object_id FROM series s JOIN sources src USING (source_id)
      WHERE (?1 IS NULL OR s.source_id = ?1) AND (?2 IS NULL OR src.object_id = ?2) AND s.id > ?3 ORDER BY s.id LIMIT ?4`)
      .all(sourceId ?? null, objectId === undefined ? null : normalizeObjectId(objectId), cursor === undefined ? 0 : Number(cursor), limit + 1);
    const page = rows.slice(0, limit);
    const series = page.map(row => {
      const e = this.q(`SELECT (SELECT MIN(at) FROM raw WHERE series = ?1) AS rawLo, (SELECT MAX(at) FROM raw WHERE series = ?1) AS rawHi,
        (SELECT MIN(start) FROM m1 WHERE series = ?1) AS m1Lo, (SELECT MAX(start) FROM m1 WHERE series = ?1) AS m1Hi,
        (SELECT MIN(start) FROM m15 WHERE series = ?1) AS m15Lo, (SELECT MAX(start) FROM m15 WHERE series = ?1) AS m15Hi`).get(row.id);
      return {
        seriesId: encodeSeriesId(row.source_id, row.series_key), sourceSeriesId: row.series_key, sourceId: row.source_id, objectId: row.object_id,
        name: row.name, group: row.grp, unit: row.kind === 'counter' ? `${row.unit}/s` : row.unit, kind: row.kind, overview: row.overview === 1,
        expectedIntervalMs: row.expected_ms,
        resolutions: [['raw', e.rawLo], ['1m', e.m1Lo], ['15m', e.m15Lo]].filter(([, lo]) => lo !== null).map(([name]) => name),
        earliestAt: minOf(e.rawLo, e.m1Lo, e.m15Lo), latestAt: latestOf(e.rawHi, e.m1Hi, e.m15Hi),
      };
    });
    return { series, nextCursor: rows.length > limit ? String(page.at(-1).id) : null };
  }

  // 一条序列在 [lo, hi) 里某一档的桶（lo 按该档对齐；hi 不对齐时末桶只取到 hi）：已汇总的读桶表，水位之后的从更细的一档现算。
  bucketRows(series, resolution, lo, hi) {
    if (resolution === '1m') {
      const w1 = this.meta('w1', 0);
      const stored = this.q(`SELECT start, ${BUCKET_COLUMNS} FROM m1 WHERE series = ? AND start >= ? AND start < ? ORDER BY start`).all(series, lo, Math.min(hi, w1));
      const live = this.q(`SELECT (at / ${MINUTE}) * ${MINUTE} AS start, MIN(value) AS min, MAX(value) AS max, SUM(value) AS sum, COUNT(*) AS count, SUM(dur) AS covered, SUM(value * dur) AS wsum,
        SUM(flag = ${GAP}) AS gaps, SUM(flag = ${RESET}) AS resets FROM raw WHERE series = ? AND at >= ? AND at < ? GROUP BY start ORDER BY start`).all(series, Math.max(lo, w1), hi);
      return [...stored, ...live];
    }
    const w15 = this.meta('w15', 0);
    const stored = this.q(`SELECT start, ${BUCKET_COLUMNS} FROM m15 WHERE series = ? AND start >= ? AND start < ? ORDER BY start`).all(series, lo, Math.min(hi, w15));
    const from = Math.max(lo, w15);
    return [...stored, ...(from < hi ? mergeBuckets(this.bucketRows(series, '1m', from, hi), M15) : [])];
  }

  // 每个序列从细到粗选第一档点数不超过 maxPoints 的：raw 要窗口在原始点保留期内且实际点数（带上限地数）不超；
  // 1m 要窗口在 1 分钟桶保留期内且对齐后的桶数不超；只有真要落到 15m 且对齐后仍超时才拒绝（too_many_points）。
  range({ seriesIds, from, to, maxPoints = DEFAULT_MAX_POINTS } = {}) {
    if (!Array.isArray(seriesIds) || !seriesIds.length || seriesIds.length > 50 || !seriesIds.every(id => typeof id === 'string' && id)) throw invalid('seriesIds 须为 1 到 50 个非空字符串');
    if (!isMs(from) || !isMs(to) || to <= from) throw invalid('from、to 须为毫秒时刻且 to 大于 from');
    if (to - from > MAX_RANGE_MS) throw invalid('窗口至多 400 天');
    if (!Number.isSafeInteger(maxPoints) || maxPoints < 1 || maxPoints > 10000) throw invalid('maxPoints 须在 1 到 10000 之间');
    const buckets = step => (ceilTo(to, step) - floorTo(from, step)) / step;
    const now = this.now(), retention = this.retentionMs, end = Math.max(from, Math.min(to, now)), series = [], missing = [];
    for (const id of seriesIds) {
      const row = this.seriesByGlobalId(id);
      if (!row) { missing.push(id); continue; }
      const rawFits = () => this.q('SELECT COUNT(*) AS n FROM (SELECT 1 FROM raw WHERE series = ? AND at >= ? AND at < ? LIMIT ?)').get(row.id, from, end, maxPoints + 1).n <= maxPoints;
      const resolution = from >= now - retention.raw && rawFits() ? 'raw' : from >= now - retention.m1 && buckets(MINUTE) <= maxPoints ? '1m' : '15m';
      if (resolution === '15m' && buckets(M15) > maxPoints) throw new MetricsError('too_many_points', `${id} 在 15 分钟精度下也要 ${buckets(M15)} 个点，超过 maxPoints ${maxPoints}：缩小窗口或调大 maxPoints`);
      const head = { seriesId: id, kind: row.kind, unit: row.kind === 'counter' ? `${row.unit}/s` : row.unit, resolution };
      series.push(resolution === 'raw' ? { ...head, ...this.rawRange(row, from, end) } : { ...head, ...this.bucketRange(row, resolution, from, to, now) });
    }
    return { series, missing };
  }

  // 点与统计取 at ∈ [from, end)；覆盖与缺口按各点的覆盖区间算，gauge、counter 的点向前覆盖，所以多取 end 之后一段的点补上窗口尾部。
  rawRange(row, from, end) {
    const delta = row.kind === 'delta';
    const covering = this.q('SELECT at, value, dur, flag FROM raw WHERE series = ? AND at >= ? AND at < ? ORDER BY at').all(row.id, from, delta ? end : end + counterBreakMs(row.expected_ms));
    const rows = covering.filter(r => r.at < end);
    const spans = covering.map(({ at, dur, flag }) => (delta ? [at, at + dur, flag] : [at - dur, at, flag])).sort((a, b) => a[0] - b[0]);
    const gaps = [];
    let cursor = from, covered = 0;
    for (const [start, stop, flag] of spans) {
      if (start >= end) break;
      if (start - cursor >= row.expected_ms) gaps.push({ from: cursor, to: start, reason: flag === RESET ? 'reset' : 'no_data' });
      if (stop > cursor) { covered += Math.max(0, Math.min(stop, end) - Math.max(start, cursor)); cursor = Math.min(stop, end); }
    }
    if (end - cursor >= row.expected_ms) gaps.push({ from: cursor, to: end, reason: 'no_data' });
    const values = rows.map(r => r.value), sorted = [...values].sort((a, b) => a - b), weight = rows.reduce((sum, r) => sum + r.dur, 0);
    const n = values.length, total = values.reduce((sum, v) => sum + v, 0);
    return {
      stepMs: row.expected_ms, effectiveFrom: from, effectiveTo: end,
      points: rows.map(r => ({ at: r.at, value: r.value, avg: r.value, min: r.value, max: r.value, count: 1, coveredMs: r.dur })),
      gaps,
      coverageRatio: end > from ? Math.min(1, covered / (end - from)) : 0,
      stats: {
        min: n ? sorted[0] : null, max: n ? sorted[n - 1] : null,
        avg: !n ? null : delta ? total / n : rows.reduce((sum, r) => sum + r.value * r.dur, 0) / weight,
        avgBasis: delta ? 'sample' : 'duration', sum: delta && n ? total : null, count: n,
        p95: n ? sorted[Math.ceil(0.95 * n) - 1] : null, p95Basis: 'raw_samples',
      },
    };
  }

  // 桶档的实际统计区间是 [from 向下对齐, min(to 向上对齐, 现在))：点、统计、缺口与覆盖率都按它算。
  // 缺口：没有桶的连续时段（no_data），以及桶内记有中断或回退的桶（interrupted / reset），后者不论前一个桶在不在都单独上报。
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
      if (!r) {
        if (open) open.to = stop;
        else gaps.push(open = { from: start, to: stop, reason: 'no_data' });
      } else {
        if (r.gaps || r.resets) gaps.push({ from: start, to: stop, reason: r.resets ? 'reset' : 'interrupted' });
        open = null;
      }
    }
    const covered = rows.reduce((sum, r) => sum + Math.min(r.covered, step), 0);
    const count = rows.reduce((sum, r) => sum + r.count, 0), total = rows.reduce((sum, r) => sum + r.sum, 0);
    const weight = rows.reduce((sum, r) => sum + r.covered, 0), wsum = rows.reduce((sum, r) => sum + r.wsum, 0);
    return {
      stepMs: step, effectiveFrom: lo, effectiveTo,
      points: rows.map(r => ({ at: r.start, value: delta ? r.sum : avgOf(r), avg: avgOf(r), min: r.min, max: r.max, count: r.count, coveredMs: Math.min(r.covered, step) })),
      gaps: gaps.filter(gap => gap.reason !== 'no_data' || gap.to - gap.from >= row.expected_ms),
      coverageRatio: effectiveTo > lo ? Math.min(1, covered / (effectiveTo - lo)) : 0,
      stats: {
        min: rows.length ? Math.min(...rows.map(r => r.min)) : null, max: rows.length ? Math.max(...rows.map(r => r.max)) : null,
        avg: !count ? null : delta || !weight ? total / count : wsum / weight,
        avgBasis: delta ? 'sample' : 'duration', sum: delta && count ? total : null, count,
        p95: null, p95Basis: 'unavailable_at_rollup',
      },
    };
  }

  // 每档按来源分组的行数与时间范围。
  perSource() {
    const result = new Map();
    for (const [key, table, column] of [['raw', 'raw', 'at'], ['m1', 'm1', 'start'], ['m15', 'm15', 'start']]) {
      for (const row of this.q(`SELECT s.source_id AS sourceId, COUNT(*) AS n, MIN(t.${column}) AS lo, MAX(t.${column}) AS hi FROM ${table} t JOIN series s ON s.id = t.series GROUP BY s.source_id`).all()) {
        result.set(row.sourceId, { ...result.get(row.sourceId), [key]: row });
      }
    }
    return result;
  }

  storage() {
    const files = fileStats(this.db, this.path), bytes = tableBytes(this.db), retention = this.retentionMs, status = this.status;
    const totals = this.q('SELECT (SELECT COUNT(*) FROM raw) AS raw, (SELECT COUNT(*) FROM m1) AS m1, (SELECT COUNT(*) FROM m15) AS m15, (SELECT COUNT(*) FROM series) AS series').get();
    const window = (table, column, step, retentionMs) => {
      const { lo, hi } = this.q(`SELECT MIN(${column}) AS lo, MAX(${column}) AS hi FROM ${table}`).get();
      return { retentionMs, earliestAt: lo, latestAt: hi === null ? null : hi + step };
    };
    const counts = this.perSource();
    const seriesCounts = new Map(this.q('SELECT source_id, COUNT(*) AS n FROM series GROUP BY source_id').all().map(row => [row.source_id, row.n]));
    const share = (table, n, total) => (total ? (bytes[table] ?? 0) * n / total : 0);
    const sources = this.q('SELECT * FROM sources ORDER BY source_id').all().map(src => {
      const c = counts.get(src.source_id) ?? {}, seriesCount = seriesCounts.get(src.source_id) ?? 0;
      const rawPoints = c.raw?.n ?? 0, m1Buckets = c.m1?.n ?? 0, m15Buckets = c.m15?.n ?? 0;
      return {
        sourceId: src.source_id, sourceName: src.name, objectId: src.object_id, seriesCount, rawPoints, m1Buckets, m15Buckets,
        estimatedBytes: Math.round(share('raw', rawPoints, totals.raw) + share('m1', m1Buckets, totals.m1) + share('m15', m15Buckets, totals.m15) + share('series', seriesCount, totals.series)),
        earliestAt: minOf(c.raw?.lo, c.m1?.lo, c.m15?.lo), latestAt: latestOf(c.raw?.hi ?? null, c.m1?.hi ?? null, c.m15?.hi ?? null),
        lastWriteAt: src.last_write_at, lastError: src.last_error,
      };
    });
    return {
      path: this.path, ...files,
      retention: retentionOf(this.config),
      windows: { raw: window('raw', 'at', 0, retention.raw), m1: window('m1', 'start', MINUTE, retention.m1), m15: window('m15', 'start', M15, retention.m15) },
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

  // 只读地数出 apply-retention 会删的行：已有的过期行，加上应用时先从细档新汇总出来、随即又过期被删的桶。
  previewRetention(input) {
    const now = this.now(), retention = this.proposedRetention(input);
    const { w1, w15, W1, W15, rawCut, m1Cut, m15Cut } = this.plan(retentionMsOf(retention), now);
    const m15Limit = Math.min(W15, floorTo(m15Cut, M15));
    const bySource = (sql, ...params) => new Map(this.q(`SELECT s.source_id AS id, COUNT(*) AS n FROM (${sql}) t JOIN series s ON s.id = t.series GROUP BY s.source_id`).all(...params).map(r => [r.id, r.n]));
    const add = (...maps) => { const sum = new Map(); for (const map of maps) for (const [id, n] of map) sum.set(id, (sum.get(id) ?? 0) + n); return sum; };
    const raw = bySource('SELECT series FROM raw WHERE at < ?', rawCut);
    const m1 = add(bySource('SELECT series FROM m1 WHERE start < ?', m1Cut), bySource(`SELECT DISTINCT series, at / ${MINUTE} FROM raw WHERE at >= ? AND at < ?`, w1, Math.min(W1, m1Cut)));
    const m15 = add(bySource('SELECT series FROM m15 WHERE start <= ?', m15Cut - M15),
      bySource(`SELECT series, start / ${M15} FROM m1 WHERE start >= ? AND start < ? UNION SELECT series, at / ${M15} FROM raw WHERE at >= ? AND at < ?`, w15, m15Limit, w1, m15Limit));
    const names = new Map(this.q('SELECT source_id, name FROM sources').all().map(row => [row.source_id, row.name]));
    const sources = [...new Set([...raw.keys(), ...m1.keys(), ...m15.keys()])].sort().map(sourceId => ({ sourceId, sourceName: names.get(sourceId) ?? sourceId, rawPoints: raw.get(sourceId) ?? 0, m1Buckets: m1.get(sourceId) ?? 0, m15Buckets: m15.get(sourceId) ?? 0 }));
    const affected = sources.reduce((sum, s) => ({ rawPoints: sum.rawPoints + s.rawPoints, m1Buckets: sum.m1Buckets + s.m1Buckets, m15Buckets: sum.m15Buckets + s.m15Buckets }), { rawPoints: 0, m1Buckets: 0, m15Buckets: 0 });
    return { retention, cutoffs: { raw: rawCut, m1: m1Cut, m15: m15Cut }, earliestKeptAt: m15Cut, affected, sources };
  }

  // 在一个事务里写入保留策略、汇总、按新保留期裁剪；提交成功后才换内存里的策略。重开时以写入的策略为准。
  applyRetention(input) {
    const now = this.now(), retention = this.proposedRetention(input), before = fileStats(this.db, this.path);
    const deleted = transaction(this.db, () => {
      this.q(`INSERT INTO retention_policy (id, raw_hours, m1_hours, m15_days, applied_at) VALUES (1, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET raw_hours = excluded.raw_hours, m1_hours = excluded.m1_hours, m15_days = excluded.m15_days, applied_at = excluded.applied_at`)
        .run(retention.rawRetentionHours, retention.m1RetentionHours, retention.m15RetentionDays, now);
      this.rollupIn(now);
      return this.pruneIn(now, retentionMsOf(retention));
    });
    this.configure(retention);
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return { retention, deleted, before, after: fileStats(this.db, this.path) };
  }

  // 清除一个来源 beforeAt 之前的原始点、结束不晚于 beforeAt 的完整桶、基线与预览缓存；跨 beforeAt 的桶整桶保留，不重算。
  // effectiveBeforeAt（beforeAt 向下对齐到 15 分钟）之前的数据在各档都已清除，[effectiveBeforeAt, beforeAt) 的观测可能仍在跨界的桶里；
  // 不早于 beforeAt 的观测绝不删除。记下 purged_before，之后迟到的更早样本不再写入；记下细档不再完整的时段上界，落进去的晚到点不触发跨界桶重算；不再有任何数据的序列从目录移除（让出序列名额）。
  purgeSource({ sourceId, beforeAt } = {}) {
    if (typeof sourceId !== 'string' || !sourceId) throw invalid('sourceId 须为非空字符串');
    const now = this.now();
    if (!isMs(beforeAt) || beforeAt > now) throw invalid('beforeAt 须为不晚于现在的毫秒时刻');
    if (!this.q('SELECT 1 FROM sources WHERE source_id = ?').get(sourceId)) throw new MetricsError('not_found', `没有来源 ${sourceId}`);
    const before = fileStats(this.db, this.path);
    const ids = 'SELECT id FROM series WHERE source_id = ?';
    const deleted = transaction(this.db, () => {
      const counts = {
        rawPoints: this.q(`DELETE FROM raw WHERE series IN (${ids}) AND at < ?`).run(sourceId, beforeAt).changes,
        m1Buckets: this.q(`DELETE FROM m1 WHERE series IN (${ids}) AND start <= ?`).run(sourceId, beforeAt - MINUTE).changes,
        m15Buckets: this.q(`DELETE FROM m15 WHERE series IN (${ids}) AND start <= ?`).run(sourceId, beforeAt - M15).changes,
        baselines: this.q(`DELETE FROM baselines WHERE series IN (${ids}) AND at < ?`).run(sourceId, beforeAt).changes,
        previews: this.q('DELETE FROM previews WHERE source_id = ?').run(sourceId).changes,
      };
      counts.series = this.q(`DELETE FROM series WHERE source_id = ? AND NOT EXISTS (SELECT 1 FROM raw WHERE series = series.id) AND NOT EXISTS (SELECT 1 FROM m1 WHERE series = series.id)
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
        const picks = this.q('SELECT * FROM series WHERE source_id = ? ORDER BY overview DESC, id LIMIT ?').all(src.source_id, PREVIEW_SERIES_PER_OBJECT);
        const series = picks.map(row => {
          const byStart = new Map(this.bucketRows(row.id, '1m', start, end).map(r => [r.start, row.kind === 'delta' ? r.sum : r.covered ? r.wsum / r.covered : r.sum / r.count]));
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
    const counts = this.q('SELECT (SELECT COUNT(*) FROM sources) AS sources, (SELECT COUNT(*) FROM series) AS series').get();
    return { name, machineName, sourceCount: counts.sources, seriesCount: counts.series, previews: buildPreviews([...objects].map(([objectId, series]) => ({ objectId, series }))) };
  }
}
