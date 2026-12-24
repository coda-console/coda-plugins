// 本机时序库：<stateDir>/metrics.sqlite，Node 内置 node:sqlite，WAL 模式。
// 表：sources 来源、series 序列目录、raw 原始点、m1 / m15 降采样桶、baselines 计数器基线、previews 预览缓存、meta 水位与状态。
// raw 的一行覆盖 [at - dur, at)（delta 为 [at, at + dur)）：gauge 为观测值，counter 为相邻有效样本的每秒速率，delta 为区间增量；
// flag 标记这一点之前有中断：1 断采（或质量异常、超长间隔），2 计数器回退。
// 桶存 min、max、sum、count、covered（覆盖毫秒）、wsum（Σ 值 × 覆盖毫秒）、gaps / resets（桶内中断与回退次数），可无损再汇总成更粗的桶；
// covered 是桶内各观测区间交集的并集长度（区间跨桶就按交集拆进各桶）；只被别的桶里的点覆盖、没有样本归属的桶 count 为 0，min / max 为 NULL。
// series 的 active 为 0 表示按源清空后已没有数据的序列：不占 maxSeries 名额、不出现在目录里，但 kind / unit 的身份绑定仍在，不能改报。
// baselines 是 counter 的基线：at 是已处理的最晚观测时刻（不晚于它的重放一律拦下），valid 为 0 表示最近一次是坏样本，
// pending 是下一个速率点要带的中断标记，reset_token 是基线所在的计数器代际（来源给的 resetToken）。sources 的 purged_raw_until / purged_m1_until 是按源清除后这个来源的原始点、1 分钟桶
// 不再完整的时段上界（对齐到整分钟、整 15 分钟），晚到的点落进去不触发重算。retention_policy 是建库时定下、此后只由 apply-retention 改动的保留策略，重开时优先于默认配置。
// auto_vacuum 为 INCREMENTAL：容量裁剪后用 incremental_vacuum 真正缩小文件。
import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DB_FILE = 'metrics.sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources (
  source_id TEXT PRIMARY KEY,
  object_id TEXT NOT NULL,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL,
  interval_ms INTEGER NOT NULL,
  grp TEXT,
  last_write_at INTEGER,
  last_error TEXT,
  purged_before INTEGER NOT NULL DEFAULT 0,
  purged_raw_until INTEGER NOT NULL DEFAULT 0,
  purged_m1_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS series (
  id INTEGER PRIMARY KEY,
  source_id TEXT NOT NULL,
  series_key TEXT NOT NULL,
  name TEXT NOT NULL,
  grp TEXT,
  unit TEXT NOT NULL,
  kind TEXT NOT NULL,
  overview INTEGER NOT NULL,
  expected_ms INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (source_id, series_key)
);
CREATE TABLE IF NOT EXISTS raw (
  series INTEGER NOT NULL,
  at INTEGER NOT NULL,
  value REAL NOT NULL,
  dur INTEGER NOT NULL,
  flag INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (series, at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS raw_at ON raw (at);
CREATE TABLE IF NOT EXISTS m1 (
  series INTEGER NOT NULL, start INTEGER NOT NULL,
  min REAL, max REAL, sum REAL NOT NULL, count INTEGER NOT NULL, covered INTEGER NOT NULL, wsum REAL NOT NULL,
  gaps INTEGER NOT NULL, resets INTEGER NOT NULL,
  PRIMARY KEY (series, start)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS m1_start ON m1 (start);
CREATE TABLE IF NOT EXISTS m15 (
  series INTEGER NOT NULL, start INTEGER NOT NULL,
  min REAL, max REAL, sum REAL NOT NULL, count INTEGER NOT NULL, covered INTEGER NOT NULL, wsum REAL NOT NULL,
  gaps INTEGER NOT NULL, resets INTEGER NOT NULL,
  PRIMARY KEY (series, start)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS m15_start ON m15 (start);
CREATE TABLE IF NOT EXISTS baselines (series INTEGER PRIMARY KEY, value REAL NOT NULL, at INTEGER NOT NULL, valid INTEGER NOT NULL, pending INTEGER NOT NULL, reset_token TEXT);
CREATE TABLE IF NOT EXISTS retention_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  raw_hours INTEGER NOT NULL, m1_hours INTEGER NOT NULL, m15_days INTEGER NOT NULL, applied_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS previews (source_id TEXT PRIMARY KEY, object_id TEXT NOT NULL, body TEXT NOT NULL, updated_at INTEGER NOT NULL);
`;

export function openDb(stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, DB_FILE);
  const db = new DatabaseSync(path);
  closingOnError(db, () => {
    db.exec('PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    db.exec(SCHEMA);
  });
  return { db, path };
}

// 打开连接之后的步骤抛错：关掉连接，抛原错误（关连接再出错不盖掉它）。
export function closingOnError(db, fn) {
  try { fn(); } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
}

// 事务：fn 抛错就回滚，库里什么都没变。
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const sizeOf = file => { try { return statSync(file).size; } catch (e) { if (e.code === 'ENOENT') return 0; throw e; } };
const pragma = (db, name) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get())[0]);

// 文件真实字节与页统计：主库、WAL、SHM 各自的大小，空闲页可复用字节，已用页字节。
export function fileStats(db, path) {
  const dbBytes = sizeOf(path), walBytes = sizeOf(`${path}-wal`), shmBytes = sizeOf(`${path}-shm`);
  const pageSize = pragma(db, 'page_size'), pageCount = pragma(db, 'page_count'), freelist = pragma(db, 'freelist_count');
  return { dbBytes, walBytes, shmBytes, totalBytes: dbBytes + walBytes + shmBytes, reclaimableBytes: freelist * pageSize, usedBytes: (pageCount - freelist) * pageSize };
}

// 各表（含其索引）实际占用的页字节，来自 dbstat。
export function tableBytes(db) {
  const owner = new Map(db.prepare("SELECT name, tbl_name FROM sqlite_schema WHERE type IN ('table', 'index')").all().map(row => [row.name, row.tbl_name]));
  const bytes = {};
  for (const { name, size } of db.prepare('SELECT name, SUM(pgsize) AS size FROM dbstat GROUP BY name').all()) {
    const table = owner.get(name) ?? name;
    bytes[table] = (bytes[table] ?? 0) + Number(size);
  }
  return bytes;
}

// WAL 合回主库并截断，再关闭。
export function closeDb(db) {
  if (!db.isOpen) return;
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
}
