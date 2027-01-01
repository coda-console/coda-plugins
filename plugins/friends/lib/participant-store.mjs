// 隔离会话的参与者映射：rpc/agent-participants.sqlite（Node 内置 node:sqlite，WAL 且 synchronous = FULL，写事务一律 BEGIN IMMEDIATE，PRAGMA user_version 迁移）。
// 一张表 participants，两种行各有各的唯一性：
//   直连（delegated = 0）  (participant, target, grant_id) 唯一，mapped 是给运行时的参与者 UUID；
//   委托（delegated = 1）  (participant, target) 唯一：同一个参与者只归一份授权，撤权后仍留着供续接和回查时核对；isolation_json 是首次连接选定的隔离目录身份。
// 首次使用时一次性导入旧的 agent-participants.json（v1、v2），成功后只认这个库，旧文件原样留着，不再读也不再写。
// 完成标记 agent-participants.migrated 在提交后、交出库之前落盘：有标记而重开时库丢了、空了或读不出，就是正本损坏，抛 `corrupt`，不当成首次使用；没标记而库已建好的（两步之间退出）只补标记。
// 目录 0700，库文件 0600（WAL、SHM 由 SQLite 按主库的权限新建）。
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const PARTICIPANT_DB = 'agent-participants.sqlite';
export const LEGACY_PARTICIPANTS = 'agent-participants.json';
const MIGRATED = 'agent-participants.migrated';

const SCHEMA = `
CREATE TABLE participants (
  grant_id TEXT NOT NULL,
  target TEXT NOT NULL,
  participant TEXT NOT NULL,
  delegated INTEGER NOT NULL CHECK (delegated IN (0, 1)),
  mapped TEXT,
  isolation_json TEXT,
  CHECK ((delegated = 0) = (mapped IS NOT NULL))
);
CREATE UNIQUE INDEX participants_direct ON participants (participant, target, grant_id) WHERE delegated = 0;
CREATE UNIQUE INDEX participants_delegated ON participants (participant, target) WHERE delegated = 1;
CREATE INDEX participants_grant ON participants (grant_id);
`;
const VERSION = 1;

const found = path => statSync(path, { throwIfNoEntry: false });
const syncAndClose = fd => { try { fsyncSync(fd); } finally { closeSync(fd); } };
// SQLITE_ERROR（语句都是固定的，出错就是库的结构不对）、SQLITE_CORRUPT、SQLITE_NOTADB。
const DAMAGED = [1, 11, 26];

const versionOf = db => Number(db.prepare('PRAGMA user_version').get().user_version);
const transaction = (db, work) => {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
};

/**
 * `dir`：插件状态目录下的 `rpc/`；`parseLegacy(text)`：校验旧表全文、给回各项，不合格就抛错；`valid(entry)`：一项的形状对不对，读到的每一行都过它；
 * `corrupt(file, why)`：造损坏的错误。方法都是同步的。
 */
export function openParticipantStore(dir, { parseLegacy, valid, corrupt }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, PARTICIPANT_DB), migrated = found(join(dir, MIGRATED)) !== undefined;
  // 空文件也在打开之前拒绝：SQLite 打开空库会删掉留下的 WAL。
  if (migrated && !found(path)?.size) throw corrupt(PARTICIPANT_DB, '迁移过的库丢失或被清空');
  // 已有的库只按路径改权限：在同一进程里开关它的描述符会放掉别的连接的文件锁。
  if (!found(path)) closeSync(openSync(path, 'wx', 0o600));
  for (const file of [path, `${path}-wal`, `${path}-shm`]) if (found(file)) chmodSync(file, 0o600);
  const guard = work => {
    try { return work(); } catch (e) {
      throw DAMAGED.includes(e?.errcode & 0xff) ? corrupt(PARTICIPANT_DB, e.message) : e;
    }
  };
  const db = new DatabaseSync(path);
  try {
    return guard(() => {
      db.exec('PRAGMA busy_timeout = 5000;');
      if (migrated && versionOf(db) === 0) throw corrupt(PARTICIPANT_DB, '迁移过的库没有内容');
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      migrate(db, { dir, parseLegacy, corrupt });
      if (!migrated) markMigrated(dir);
      return bindings(db, { valid, corrupt, guard });
    });
  } catch (e) {
    // 关连接再出错也抛原错误。
    try { db.close(); } catch {}
    throw e;
  }
}

// ---- 一次性迁移 ----

// 建表、导入旧表与写版本号在同一个事务里：旧表读不出或不合格就整个回滚并抛错，下次使用再试，不当成空表。
function migrate(db, { dir, parseLegacy, corrupt }) {
  transaction(db, () => {
    const version = versionOf(db);
    if (version > VERSION) throw corrupt(PARTICIPANT_DB, `版本 ${version} 比本插件新`);
    if (version === VERSION) return;
    db.exec(SCHEMA);
    const insert = db.prepare('INSERT INTO participants (grant_id, target, participant, delegated, mapped, isolation_json) VALUES (?, ?, ?, ?, ?, ?)');
    for (const { grant, target, participant, delegated, mapped, isolation } of legacyEntries(dir, parseLegacy)) {
      insert.run(grant, target, participant, delegated ? 1 : 0, mapped ?? null, isolation ? JSON.stringify(isolation) : null);
    }
    db.exec(`PRAGMA user_version = ${VERSION}`);
  });
}

function legacyEntries(dir, parseLegacy) {
  let text;
  try { text = readFileSync(join(dir, LEGACY_PARTICIPANTS), 'utf8'); } catch (e) {
    if (e?.code === 'ENOENT') return [];
    throw e;
  }
  return parseLegacy(text);
}

function markMigrated(dir) {
  syncAndClose(openSync(join(dir, MIGRATED), 'w', 0o600));
  syncAndClose(openSync(dir, 'r'));
}

// ---- 日常查询与写入 ----

function bindings(db, { valid, corrupt, guard }) {
  const entryOf = row => {
    if (!row) return undefined;
    const entry = { grant: row.grant_id, target: row.target, participant: row.participant, ...(row.delegated ? { delegated: true } : {}), ...(row.mapped === null ? {} : { mapped: row.mapped }) };
    if (row.isolation_json !== null) {
      try { entry.isolation = JSON.parse(row.isolation_json); } catch { throw corrupt(PARTICIPANT_DB, 'isolation_json 不是合法的 JSON'); }
    }
    if (!valid(entry)) throw corrupt(PARTICIPANT_DB, `参与者 ${row.participant} 的绑定形状不对`);
    return entry;
  };

  const directOf = db.prepare('SELECT * FROM participants WHERE participant = ? AND target = ? AND grant_id = ? AND delegated = 0');
  const delegatedOf = db.prepare('SELECT * FROM participants WHERE participant = ? AND target = ? AND delegated = 1');
  const grantOf = db.prepare('SELECT * FROM participants WHERE grant_id = ? ORDER BY rowid');
  const putDirect = db.prepare(`INSERT INTO participants (grant_id, target, participant, delegated, mapped) VALUES (?, ?, ?, 0, ?)
    ON CONFLICT (participant, target, grant_id) WHERE delegated = 0 DO NOTHING`);
  // 已归别的授权、或已选定隔离身份的不改。
  const putDelegated = db.prepare(`INSERT INTO participants (grant_id, target, participant, delegated, isolation_json) VALUES (?, ?, ?, 1, ?)
    ON CONFLICT (participant, target) WHERE delegated = 1 DO UPDATE SET isolation_json = excluded.isolation_json
    WHERE grant_id = excluded.grant_id AND isolation_json IS NULL`);
  const dropDirect = db.prepare('DELETE FROM participants WHERE participant = ? AND target = ? AND grant_id = ? AND delegated = 0');

  return {
    direct: ({ grant, target, participant }) => guard(() => entryOf(directOf.get(participant, target, grant))),
    delegated: ({ target, participant }) => guard(() => entryOf(delegatedOf.get(participant, target))),
    ofGrant: grant => guard(() => grantOf.all(grant).map(entryOf)),
    addDirect: ({ grant, target, participant, mapped }) => guard(() => transaction(db, () => putDirect.run(grant, target, participant, mapped))),
    addDelegated: ({ grant, target, participant, isolation }) => guard(() => transaction(db, () => putDelegated.run(grant, target, participant, JSON.stringify(isolation)))),
    removeDirect: ({ grant, target, participant }) => guard(() => transaction(db, () => dropDirect.run(participant, target, grant))),
    close: () => db.close(),
  };
}
