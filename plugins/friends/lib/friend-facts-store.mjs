// 好友事实库：独立的 friend-facts.sqlite（Node 内置 node:sqlite，WAL 且 synchronous = FULL，写事务一律 BEGIN IMMEDIATE），
// 只收已验签的 coda/friend-claim 与 coda/friend-close（lib/friend-graph.mjs），与插件其余的库互不相干。
// 一张表 heads，主键 (lane, author, id)，三层：
//   claim    每个 (author, peer) 一条当前声明（含 {"roundId": null} 清空），id = peer；
//   reserve  每个 (author, peer, roundId) 一条已接纳的非空 claim 原始记录，id = "<peer>/<roundId>"：只为关轮预留槽位，折叠不读它；
//   close    每个 (author, peer, roundId) 一条永久墓碑，id 同上；落库时同事务删掉本作者同 id 的 reserve。
// 每个作者的占用 used = 三层键数之和，配额 quota（默认 1024）拦本人和寄宿作者提交的 claim 新增键（寄宿不计墓碑）；
// 已认证节点转带的（source = "replica"）照收，保证分区恢复后确定性收敛；close 不受配额限制。
// 同步：scan 按 (lane, author, id) ASCII 升序分页列 Head，fetch 按完整 Head 取原始记录，push 在单个事务里逐条接纳。
// epoch 建库时随机生成并落盘，写入不变（fetch 按它与完整 Head 核对）；meta 里的修订号 rev 在 push 有一条 stored 时同事务加 1。
// 游标绑定 epoch、rev、范围与位置，对不上一律 { reset: true }：翻页途中 heads 有任何实际变更，续扫就要从头来，不会漏掉游标之前的新事实。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize } from './jcs.mjs';
import { CLAIM_KIND, CLOSE_KIND, factOf, foldFriendPair, friendRecordProblem, friendSignatureOk, higher } from './friend-graph.mjs';

export const FRIEND_FACTS_DB = 'friend-facts.sqlite';
export const DEFAULT_QUOTA = 1024;
export const PAGE_MAX = 32;
const LANES = ['claim', 'reserve', 'close'];
const EPOCH = /^[0-9a-f]{32}$/;
const CURSOR = /^[A-Za-z0-9_-]{1,512}$/;

const MIGRATIONS = [`
CREATE TABLE heads (
  lane TEXT NOT NULL CHECK (lane IN ('claim', 'reserve', 'close')),
  author TEXT NOT NULL,
  id TEXT NOT NULL,
  peer TEXT NOT NULL,
  version INTEGER NOT NULL,
  sig TEXT NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (lane, author, id)
) WITHOUT ROWID;
CREATE INDEX heads_peer ON heads (peer);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
`];

const refuse = (code, message) => Object.assign(new Error(message), { code, effects: 'none' });
const pageSize = (value, what) => {
  if (!Number.isSafeInteger(value) || value < 1 || value > PAGE_MAX) throw refuse('invalid_input', `${what} 须是 1..${PAGE_MAX}`);
};
const scopeTag = (servedRoot, peer) => createHash('sha256').update(`${servedRoot}\n${peer ?? ''}`).digest('hex').slice(0, 32);
// (servedRoot, peer) 看得见的：peer 为 null 时是 servedRoot 自己写的或写给它的；否则只限这一对之间。
const visible = (servedRoot, peer, author, counterparty) => (peer === null
  ? author === servedRoot || counterparty === servedRoot
  : (author === servedRoot && counterparty === peer) || (author === peer && counterparty === servedRoot));

/**
 * `path`：库文件路径（如 <stateDir>/friend-facts.sqlite）；`servedRoots`：本节点服务的个人根身份（之后可用 setServedRoots 换）；`quota`：每个作者的键数上限。
 * 方法都是同步的。
 */
export function openFriendFactsStore(path, { servedRoots, quota = DEFAULT_QUOTA } = {}) {
  const served = new Set(servedRoots);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    return initialize(db, served, quota);
  } catch (e) {
    db.close();
    throw e;
  }
}

function initialize(db, served, quota) {
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
  const tx = fn => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  const pending = () => JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'pending'").get()?.value ?? 'null');
  const epoch = tx(() => {
    const version = Number(db.prepare('PRAGMA user_version').get().user_version);
    if (version > MIGRATIONS.length) throw refuse('corrupt', `好友事实库的版本 ${version} 比本插件新，停止使用`);
    for (let at = version; at < MIGRATIONS.length; at++) db.exec(MIGRATIONS[at]);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('epoch', ?)").run(randomBytes(16).toString('hex'));
    db.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('rev', '0')");
    // v1 的 meta 可直接扩展，旧库保留 epoch、rev 和全部 Head。
    db.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('seq', '0')");
    // 旧 begin 的内容变更时，须在重放前连同新幂等键一起落盘。
    const input = pending();
    if (input?.phase === 'begin') {
      const peerKeys = [...new Set(input.peerKeys)].sort();
      if (input.peerKeys.some((key, i) => key !== peerKeys[i])) {
        db.prepare("UPDATE meta SET value = ? WHERE key = 'pending'").run(JSON.stringify({ ...input, tx: randomUUID(), peerKeys }));
      }
    }
    return db.prepare("SELECT value FROM meta WHERE key = 'epoch'").get().value;
  });

  const getHead = db.prepare('SELECT lane, author, id, peer, version, sig, record FROM heads WHERE lane = ? AND author = ? AND id = ?');
  const putHead = db.prepare('INSERT OR REPLACE INTO heads (lane, author, id, peer, version, sig, record) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const dropHead = db.prepare('DELETE FROM heads WHERE lane = ? AND author = ? AND id = ?');
  const countOf = db.prepare('SELECT COUNT(*) AS n FROM heads WHERE author = ?');
  const hostedCount = db.prepare("SELECT COUNT(*) AS n FROM heads WHERE author = ? AND lane != 'close'");
  const revOf = db.prepare("SELECT value FROM meta WHERE key = 'rev'");
  const bumpRev = db.prepare("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rev'");
  const put = (lane, id, record, peer) => putHead.run(lane, record.author, id, peer, record.version, record.sig, canonicalize(record));
  const used = author => Number(countOf.get(author).n);
  const checkServed = servedRoot => {
    if (!served.has(servedRoot)) throw refuse('out_of_scope', '本节点不服务这个根身份');
  };
  const checkPeer = peer => {
    if (peer !== null && typeof peer !== 'string') throw refuse('invalid_input', 'peer 须是根身份或 null');
  };

  // 只认当前 claim。机主为接受方时，必须已有另一方同轮 init。已关闭的绑定仅供补送、查回墓碑。
  function hostedPair(servedRoot, peer, roundId) {
    const owner = getHead.get('claim', servedRoot, peer);
    const other = getHead.get('claim', peer, servedRoot);
    const body = owner && JSON.parse(owner.record).body;
    const remote = other && JSON.parse(other.record).body;
    if (!roundId || !body || body.roundId !== roundId || (body.role !== 'init' && !(remote?.roundId === roundId && remote.role === 'init'))) {
      throw refuse('forbidden', '没有本轮邀请');
    }
    const closed = getHead.get('close', servedRoot, peer + '/' + roundId) || getHead.get('close', peer, servedRoot + '/' + roundId);
    return { roundId, role: body.role === 'init' ? 'accept' : 'init', closed: !!closed, first: !other };
  }

  function accept(lane, record, source, servedRoot, peer, pair) {
    const problem = friendRecordProblem(record);
    if (problem) return problem;
    const isClaim = record.kind === CLAIM_KIND;
    const { peer: counterparty, round } = factOf(record);
    if (lane === 'close' ? record.kind !== CLOSE_KIND : !isClaim || (lane === 'reserve' && round === null)) return 'bad_record';
    if (source !== 'replica' && lane === 'reserve') return 'bad_record';
    if (!served.has(record.author) && !served.has(counterparty)) return 'out_of_scope';
    if (!visible(servedRoot, peer, record.author, counterparty)) return 'out_of_scope';
    if (source === 'author' && record.author !== servedRoot) return 'out_of_scope';
    if (pair && (record.author !== peer || (round !== null && round !== pair.roundId)
      || (isClaim && (pair.closed || (round !== null && record.body.role !== pair.role))))) return 'out_of_scope';
    if (!friendSignatureOk(record)) return 'bad_signature';

    const { author } = record;
    if (lane === 'close') {
      const cur = getHead.get('close', author, record.id);
      if (cur && !higher(record, cur)) return 'known';
      if (pair) pair.closed = true;
      put('close', record.id, record, counterparty);
      dropHead.run('reserve', author, record.id);
      return 'stored';
    }
    const roundKey = round === null ? null : `${counterparty}/${round}`;
    const closed = roundKey !== null && getHead.get('close', author, roundKey) !== undefined;
    const reserve = roundKey === null || closed ? undefined : getHead.get('reserve', author, roundKey);
    const reserveWins = roundKey !== null && !closed && (!reserve || higher(record, reserve));
    if (lane === 'reserve') {
      if (!reserveWins) return 'known';
      put('reserve', roundKey, record, counterparty);
      return 'stored';
    }
    const claim = getHead.get('claim', author, counterparty);
    const claimWins = !claim || higher(record, claim);
    if (source !== 'replica') {
      if (!claimWins) return 'known';
      if (pair?.first && claim) return 'quota';
      const added = (claim ? 0 : 1) + (roundKey !== null && !closed && !reserve ? 1 : 0);
      if (added > 0 && (pair ? hostedCount.get(author).n : used(author)) + added > quota) return 'quota';
    } else if (!claimWins && !reserveWins) return 'known';
    if (claimWins) put('claim', counterparty, record, counterparty);
    if (reserveWins) put('reserve', roundKey, record, counterparty);
    return 'stored';
  }

  function write({ servedRoot, peer = null, items, source, roundId }) {
    checkServed(servedRoot);
    checkPeer(peer);
    if (!['author', 'hosted', 'replica'].includes(source)) throw refuse('invalid_input', 'source 须是 author、hosted 或 replica');
    if (!Array.isArray(items)) throw refuse('invalid_input', 'items 须是数组');
    pageSize(items.length, 'items 条数');
    const pair = source === 'hosted' ? hostedPair(servedRoot, peer, roundId) : null;
    const results = items.map(item => (item && LANES.includes(item.lane) ? accept(item.lane, item.record, source, servedRoot, peer, pair) : 'bad_record'));
    if (results.includes('stored')) bumpRev.run();
    return { results };
  }

  const seq = () => Number(db.prepare("SELECT value FROM meta WHERE key = 'seq'").get().value);
  function clearPending(input) {
    const deleted = db.prepare("DELETE FROM meta WHERE key = 'pending' AND value = ?").run(JSON.stringify(input));
    if (!deleted.changes) throw refuse('conflict', '好友事实交接已失效');
  }

  const cursorOf = (servedRoot, peer, rev, head) =>
    Buffer.from(JSON.stringify([epoch, rev, scopeTag(servedRoot, peer), head.lane, head.author, head.id])).toString('base64url');
  function position(cursor, servedRoot, peer, rev) {
    if (typeof cursor !== 'string' || !CURSOR.test(cursor)) return null;
    let parts;
    try { parts = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { return null; }
    if (!Array.isArray(parts) || parts.length !== 6 || parts.some(part => typeof part !== 'string')) return null;
    if (parts[0] !== epoch || parts[1] !== rev || parts[2] !== scopeTag(servedRoot, peer)) return null;
    return parts.slice(3);
  }
  const scope = 'CASE WHEN ? IS NULL THEN (author = ? OR peer = ?) ELSE ((author = ? AND peer = ?) OR (author = ? AND peer = ?)) END';
  const scanClosed = db.prepare("SELECT lane, author, id, version, sig FROM heads WHERE lane = 'close' AND ((author = ? AND id = ?) OR (author = ? AND id = ?)) AND (lane, author, id) > (?, ?, ?) ORDER BY lane, author, id");
  const scanFirst = db.prepare(`SELECT lane, author, id, version, sig FROM heads WHERE ${scope} ORDER BY lane, author, id LIMIT ?`);
  const scanAfter = db.prepare(`SELECT lane, author, id, version, sig FROM heads WHERE ${scope} AND (lane, author, id) > (?, ?, ?) ORDER BY lane, author, id LIMIT ?`);
  const scopeArgs = (servedRoot, peer) => [peer, servedRoot, servedRoot, servedRoot, peer, peer, servedRoot];

  return {
    epoch,
    used,
    hostedPair,

    /** 换成新的服务范围（本机当前锚定的个人根身份；没有就是空表，scan / fetch / push 一律 out_of_scope）。 */
    setServedRoots(roots) {
      served.clear();
      for (const root of roots) served.add(root);
    },

    /** 一对根身份按库中 claim 与 close 折叠（不读 reserve）。 */
    foldPair(authorA, authorB) {
      const rows = db.prepare("SELECT record FROM heads WHERE lane != 'reserve' AND ((author = ? AND peer = ?) OR (author = ? AND peer = ?))")
        .all(authorA, authorB, authorB, authorA);
      return foldFriendPair(rows.map(row => JSON.parse(row.record)), authorA, authorB);
    },

    /** { reset: false, epoch, heads, nextCursor } | { reset: true }；cursor 为 null 从头列，nextCursor 为 null 表示列完。 */
    scan({ servedRoot, peer = null, cursor = null, limit, closeOnly = null }) {
      checkServed(servedRoot);
      checkPeer(peer);
      pageSize(limit, 'limit');
      // 一个读事务：rev 与这一页出自同一个 WAL 快照，游标不会给旧页面盖上新 rev。
      db.exec('BEGIN');
      try {
        const rev = revOf.get().value;
        const at = cursor === null ? null : position(cursor, servedRoot, peer, rev);
        if (cursor !== null && !at) return { reset: true };
        let rows;
        if (closeOnly) rows = scanClosed.all(servedRoot, peer + '/' + closeOnly, peer, servedRoot + '/' + closeOnly, ...(at ?? ['', '', '']));
        else if (at) rows = scanAfter.all(...scopeArgs(servedRoot, peer), ...at, limit + 1);
        else rows = scanFirst.all(...scopeArgs(servedRoot, peer), limit + 1);
        const heads = rows.slice(0, limit).map(row => ({ lane: row.lane, author: row.author, id: row.id, version: row.version, sig: row.sig }));
        return { reset: false, epoch, heads, nextCursor: rows.length > limit ? cursorOf(servedRoot, peer, rev, heads.at(-1)) : null };
      } finally {
        db.exec('COMMIT');
      }
    },

    /** { reset: false, items: ({ lane, record } | null)[] } | { reset: true }：Head 不在范围内或与库中当前的不完全一致给 null。 */
    fetch({ servedRoot, peer = null, epoch: asked, heads }) {
      checkServed(servedRoot);
      checkPeer(peer);
      if (!Array.isArray(heads)) throw refuse('invalid_input', 'heads 须是数组');
      pageSize(heads.length, 'heads 条数');
      if (typeof asked !== 'string' || !EPOCH.test(asked) || asked !== epoch) return { reset: true };
      return {
        reset: false,
        items: heads.map(head => {
          if (!head || !LANES.includes(head.lane) || typeof head.author !== 'string' || typeof head.id !== 'string') return null;
          const row = getHead.get(head.lane, head.author, head.id);
          if (!row || row.version !== head.version || row.sig !== head.sig) return null;
          return visible(servedRoot, peer, row.author, row.peer) ? { lane: row.lane, record: JSON.parse(row.record) } : null;
        }),
      };
    },

    /** 单个事务里逐条接纳 { lane, record }：{ results: Outcome[] }；存储出错整批回滚并抛出。 */
    push: batch => tx(() => write(batch)),

    seq,
    pending,
    clearPending,

    // 在可回滚的保存点里复用整批接纳逻辑，已知、越权、超额或签名错误都不阻挡好友。
    prepare(batch) {
      return tx(() => {
        db.exec('SAVEPOINT preview');
        const result = write(batch);
        db.exec('ROLLBACK TO preview; RELEASE preview');
        const ownerRoot = batch.servedRoot, peers = new Set();
        for (const [i, outcome] of result.results.entries()) {
          if (outcome !== 'stored') continue;
          const { record } = batch.items[i];
          peers.add(record.author === ownerRoot ? factOf(record).peer : record.author);
        }
        if (!peers.size) return { result };
        const begin = { v: 1, ownerRoot, epoch, seq: seq() + 1, tx: randomUUID(), phase: 'begin', peerKeys: [...peers].sort() };
        db.prepare("INSERT INTO meta VALUES ('pending', ?)").run(JSON.stringify(begin));
        return { begin };
      });
    },

    // 仍是 begin 说明上次没有提交，恢复时只推进水位、交空批。任何时候都不跨 await 持有写事务。
    commit(begin, batch) {
      return tx(() => {
        checkServed(begin.ownerRoot);
        if (begin.seq !== seq() + 1 || pending()?.tx !== begin.tx) throw refuse('conflict', '好友事实交接次序不符');
        const result = batch ? write(batch) : { results: [] };
        const items = batch ? batch.items.filter((_, i) => result.results[i] === 'stored') : [];
        const { peerKeys, ...header } = begin;
        const apply = { ...header, phase: 'apply', items };
        db.prepare("UPDATE meta SET value = ? WHERE key = 'seq'").run(String(begin.seq));
        db.prepare("UPDATE meta SET value = ? WHERE key = 'pending'").run(JSON.stringify(apply));
        return { result, apply };
      });
    },

    close: () => { if (db.isOpen) db.close(); },
  };
}
