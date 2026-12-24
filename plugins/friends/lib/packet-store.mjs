// 红包正本：插件状态目录下的 packets.sqlite（Node 内置 node:sqlite，WAL 且 synchronous = FULL：领取应答、扣款与结算确认之前事务已落盘；写事务一律 BEGIN IMMEDIATE，PRAGMA user_version 迁移）。
// 与普通授权的 rpc/grants.json 分开存，不动它的结构。表：
//   packets              发出的红包（份数、剩余份数、过期时刻、状态、分享码）；收回时先是 revoking（停止新领，已领的授权还有撤权没落账），
//                        全部落账后才是 revoked；
//   claims               领取记录，(packet_id, verified_root_author) 唯一：同一根身份跨设备重复领只得同一份；
//   packet_grants        每份红包授权的正本：额度、已扣、Core 已结算版本 settled_revision、待核算笔数、状态；
//   packet_charges       每轮冻结扣款，(grant_id, provider_id, execution_id) 唯一；
//   pending_adjustments  迟到补账 / 人工核销 / 撤权待办，(grant_id, change_key) 唯一；先封 Core 旧版本再落账，落账后删除；
//                        补账与核销只对还待核算的轮次，入队与落账两处都核对，同一轮同时只有一笔；
//   packet_outbox        领取、撤权后要补的目录发布与清理，崩溃重启后接着做；
//   node_tag             本机随机不透明的节点标记（lineage 防环用，不含机器名、公钥或上游拓扑），只有一行；
//   packet_requests      发包带的请求号（lib/request-log.mjs）：与插入红包同一个事务里记下操作、参数指纹与结果（红包视图，含 packetId、分享码、到期），留 30 天。
// 转发借入目标的红包（source_kind 为 borrowed）：source_id 是本机借入的上游目标 UUID，transit_runtime_id 是本机发布的中转运行时，
// upstream_lineage_json 是发包时上游目录带的 lineage，三者随红包落盘、此后不变。
// 状态里的 expired 不落盘：按过期时刻现算，读的时候不写。
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { REQUEST_KEEP_MS, replayOf } from './request-log.mjs';

export const PACKET_DB = 'packets.sqlite';
export const PAUSE_UNRESOLVED = 2;

const MIGRATIONS = [`
CREATE TABLE packets (
  packet_id TEXT PRIMARY KEY,
  issuer_root TEXT NOT NULL,
  issuer_machine TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('native', 'borrowed')),
  source_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  friend_mcp INTEGER NOT NULL DEFAULT 0,
  per_share_micro_usd INTEGER NOT NULL CHECK (per_share_micro_usd > 0 AND per_share_micro_usd % 10000 = 0),
  shares INTEGER NOT NULL CHECK (shares >= 1),
  remaining_shares INTEGER NOT NULL CHECK (remaining_shares >= 0 AND remaining_shares <= shares),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoking', 'revoked', 'exhausted', 'expired')),
  revoked_at INTEGER,
  code TEXT NOT NULL
);
CREATE TABLE claims (
  claim_id TEXT PRIMARY KEY,
  packet_id TEXT NOT NULL REFERENCES packets (packet_id),
  verified_root_author TEXT NOT NULL,
  grantee_machine TEXT NOT NULL,
  grant_id TEXT NOT NULL UNIQUE,
  claimed_at INTEGER NOT NULL,
  UNIQUE (packet_id, verified_root_author)
);
CREATE TABLE packet_grants (
  grant_id TEXT PRIMARY KEY,
  packet_id TEXT NOT NULL REFERENCES packets (packet_id),
  provider_id TEXT NOT NULL,
  grantee_root TEXT NOT NULL,
  budget_micro_usd INTEGER NOT NULL CHECK (budget_micro_usd > 0),
  spent_micro_usd INTEGER NOT NULL DEFAULT 0 CHECK (spent_micro_usd >= 0),
  settled_revision INTEGER NOT NULL DEFAULT 0 CHECK (settled_revision >= 0),
  unresolved_count INTEGER NOT NULL DEFAULT 0 CHECK (unresolved_count >= 0),
  status TEXT NOT NULL CHECK (status IN ('active', 'exhausted', 'expired', 'revoked', 'paused_audit')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX packet_grants_packet ON packet_grants (packet_id);
CREATE TABLE packet_charges (
  grant_id TEXT NOT NULL REFERENCES packet_grants (grant_id),
  provider_id TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('settled', 'pending_recheck', 'unresolved', 'zero_not_started')),
  micro_usd INTEGER NOT NULL DEFAULT 0 CHECK (micro_usd >= 0),
  price_source TEXT,
  price_version TEXT,
  rates_json TEXT,
  unpriced_tokens INTEGER NOT NULL DEFAULT 0 CHECK (unpriced_tokens >= 0),
  usage_json TEXT,
  confirmed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE (grant_id, provider_id, execution_id)
);
CREATE TABLE pending_adjustments (
  grant_id TEXT NOT NULL REFERENCES packet_grants (grant_id),
  change_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('late_charge', 'write_off', 'revoke')),
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (grant_id, change_key)
);
CREATE TABLE packet_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('catalog', 'revoke')),
  grant_id TEXT NOT NULL,
  subject_root TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
`, `
ALTER TABLE packets ADD COLUMN transit_runtime_id TEXT;
ALTER TABLE packets ADD COLUMN upstream_lineage_json TEXT;
CREATE TABLE node_tag (id INTEGER PRIMARY KEY CHECK (id = 1), tag TEXT NOT NULL);
`, `
CREATE TABLE packet_requests (
  request_id TEXT PRIMARY KEY,
  operation TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  outcome_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`];

const refuse = (code, message) => Object.assign(new Error(message), { code, effects: 'none' });
const FINAL = new Set(['settled', 'unresolved', 'zero_not_started']);

/** `dir`：插件状态目录；`now` 供测试注入。返回的各方法都是同步的，写的都在一个 BEGIN IMMEDIATE 事务里。 */
export function openPacketStore(dir, { now = Date.now, newId = randomUUID } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, PACKET_DB));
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
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    tx(() => {
      const version = Number(db.prepare('PRAGMA user_version').get().user_version);
      if (version > MIGRATIONS.length) throw refuse('corrupt', `红包库的版本 ${version} 比本插件新，停止使用`);
      for (let at = version; at < MIGRATIONS.length; at++) db.exec(MIGRATIONS[at]);
      db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    });
  } catch (e) {
    // 没开成就不留连接；关连接再出错也抛原错误。
    try { db.close(); } catch {}
    throw e;
  }

  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  // ---- 读 ----

  // 撤着的、撤完的照旧；领完的到期同样算过期（份额已按过期算，列表别一直显示已领完）。
  const packetStatus = (row, at) => ((row.status === 'active' || row.status === 'exhausted') && at >= row.expires_at ? 'expired' : row.status);
  const packetView = row => row && {
    packetId: row.packet_id, issuerRoot: row.issuer_root, issuerMachine: row.issuer_machine, sourceKind: row.source_kind, sourceId: row.source_id,
    agentName: row.agent_name, perShareMicroUsd: row.per_share_micro_usd, shares: row.shares, remainingShares: row.remaining_shares,
    issuedAt: row.issued_at, expiresAt: row.expires_at, status: packetStatus(row, now()), code: row.code,
    ...(row.revoked_at === null ? {} : { revokedAt: row.revoked_at }),
    ...(row.source_kind === 'borrowed' ? { transitRuntimeId: row.transit_runtime_id, upstreamLineage: JSON.parse(row.upstream_lineage_json ?? '[]') } : {}),
  };
  // 授权的现时状态：撤权、待核算暂停、用尽落盘；过期按时刻现算（排在用尽、暂停之前也不改正本）。
  const grantStatus = (row, at) => (row.status === 'revoked' ? 'revoked' : at >= row.expires_at ? 'expired' : row.status);
  function grantView(row) {
    if (!row) return null;
    const { unpriced, recheck } = one(`SELECT COALESCE(SUM(unpriced_tokens), 0) AS unpriced, COALESCE(SUM(state = 'pending_recheck'), 0) AS recheck
      FROM packet_charges WHERE grant_id = ?`, row.grant_id);
    return {
      grantId: row.grant_id, packetId: row.packet_id, providerId: row.provider_id, granteeRoot: row.grantee_root,
      budgetMicroUsd: row.budget_micro_usd, spentMicroUsd: row.spent_micro_usd, remainingMicroUsd: Math.max(0, row.budget_micro_usd - row.spent_micro_usd),
      settledRevision: row.settled_revision, unresolvedCount: row.unresolved_count, status: grantStatus(row, now()),
      createdAt: row.created_at, expiresAt: row.expires_at, unpricedTokens: Number(unpriced), pendingRecheck: Number(recheck),
      ...(row.revoked_at === null ? {} : { revokedAt: row.revoked_at }),
    };
  }
  const getGrantRow = id => one('SELECT * FROM packet_grants WHERE grant_id = ?', id);

  // 红包授权当作一行 Agent 授权给借出流程（目录、路由、参与者绑定、清理）：kind 为 packet；撤了的、过期的带 revokedAt，目录与路由就不再给它。
  // 还有没落账的调整时 packet 带 adjusting（有撤权待办是 revoke，别的是 adjust），执行授权据此在落账前就拒开新轮。
  function agentRowOf(row) {
    if (!row) return null;
    const status = grantStatus(row, now());
    return {
      type: 'agent', kind: 'packet', id: row.grant_id, holder: { machine: row.issuer_machine },
      subject: { kind: 'rootAuthor', key: row.grantee_root }, label: row.agent_name, agent: row.source_id, createdAt: row.created_at,
      ...(row.friend_mcp ? { friendMcp: true } : {}),
      ...(row.source_kind === 'borrowed' ? { sourceKind: 'borrowed', transitRuntime: row.transit_runtime_id } : {}),
      ...(status === 'revoked' ? { revokedAt: row.revoked_at ?? row.expires_at } : status === 'expired' ? { revokedAt: row.expires_at } : {}),
      packet: { packetId: row.packet_id, providerId: row.provider_id, status, budgetMicroUsd: row.budget_micro_usd, spentMicroUsd: row.spent_micro_usd,
        settledRevision: row.settled_revision, unresolvedCount: row.unresolved_count, expiresAt: row.expires_at, ...(row.adjusting ? { adjusting: row.adjusting } : {}) },
    };
  }
  const AGENT_ROWS = `SELECT g.*, p.issuer_machine, p.source_kind, p.source_id, p.transit_runtime_id, p.agent_name, p.friend_mcp,
    (SELECT CASE WHEN MAX(a.kind = 'revoke') THEN 'revoke' WHEN COUNT(*) THEN 'adjust' END FROM pending_adjustments a WHERE a.grant_id = g.grant_id) AS adjusting
    FROM packet_grants g JOIN packets p USING (packet_id)`;

  // ---- 红包与领取 ----

  /**
   * 同一个 packetId 已发过的（发包幂等重试）：核心参数（来源、每份金额、份数、有效时长）一致就给回原来那个红包（含原分享码），不一致抛 conflict；
   * 没发过是 null。
   */
  function issued({ packetId, sourceKind = 'native', sourceId, perShareMicroUsd, shares, durationMs }) {
    const row = one('SELECT * FROM packets WHERE packet_id = ?', packetId);
    if (!row) return null;
    if (row.source_kind !== sourceKind || row.source_id !== sourceId || row.per_share_micro_usd !== perShareMicroUsd || row.shares !== shares
      || row.expires_at - row.issued_at !== durationMs) throw refuse('conflict', '这个红包号已经发过另一份不同的红包，没有再发');
    return packetView(row);
  }

  // ---- 请求号 ----

  const requestRow = requestId => {
    const row = one('SELECT * FROM packet_requests WHERE request_id = ?', requestId);
    return row ? { requestId: row.request_id, operation: row.operation, fingerprint: row.fingerprint, outcome: JSON.parse(row.outcome_json), createdAt: row.created_at } : null;
  };
  // 已记过的同号请求（同号不同参数抛 conflict，超窗抛 request_expired）；没有是 null。
  const findRequest = request => replayOf(requestRow(request.requestId), request, now());
  // 须在事务里：清掉过了保留期的，记下这一次。
  function rememberNow(request, outcome) {
    const at = now();
    run('DELETE FROM packet_requests WHERE created_at <= ?', at - REQUEST_KEEP_MS);
    run('INSERT INTO packet_requests (request_id, operation, fingerprint, outcome_json, created_at) VALUES (?, ?, ?, ?, ?)',
      request.requestId, request.operation, request.fingerprint, JSON.stringify(outcome), at);
    return outcome;
  }
  // 发包的回答：红包视图加实际总额（每份 × 份数），记下后不再变。
  const issueOutcome = packet => ({ ...packet, totalMicroUsd: packet.perShareMicroUsd * packet.shares });
  // 给回已有红包时补记请求号：给 `{ replayed, outcome }`，同号已记过的给回它记下的回答（`replayed: true`）。
  const remember = (request, packet) => tx(() => {
    const prior = findRequest(request);
    return prior ? { replayed: true, outcome: prior.outcome } : { replayed: false, outcome: rememberNow(request, issueOutcome(packet)) };
  });

  // `request`（可省）：请求号。带了它给 `{ replayed, outcome }`：同号已记过的给回记下的回答（`replayed: true`）；否则与插入红包同一个事务记下回答（红包视图加实际总额）。
  // 不带请求号照旧给红包视图。
  function createPacket({ packetId, issuerRoot, issuerMachine, sourceKind = 'native', sourceId, transitRuntimeId = null, upstreamLineage = [], agentName,
    friendMcp = false, perShareMicroUsd, shares, issuedAt, expiresAt, code, request = null }) {
    const borrowed = sourceKind === 'borrowed';
    if (borrowed && !transitRuntimeId) throw refuse('invalid_input', '转发借入目标的红包须绑定本机中转运行时');
    return tx(() => {
      const replayed = request && findRequest(request);
      if (replayed) return { replayed: true, outcome: replayed.outcome };
      // 并发的同号重试（前一次还在签、这一次也签出了）：落盘时再核一次，给回先落盘的那个。
      const prior = issued({ packetId, sourceKind, sourceId, perShareMicroUsd, shares, durationMs: expiresAt - issuedAt });
      if (prior) return request ? { replayed: false, outcome: rememberNow(request, issueOutcome(prior)) } : prior;
      run(`INSERT INTO packets (packet_id, issuer_root, issuer_machine, source_kind, source_id, transit_runtime_id, upstream_lineage_json, agent_name, friend_mcp,
        per_share_micro_usd, shares, remaining_shares, issued_at, expires_at, status, code) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      packetId, issuerRoot, issuerMachine, sourceKind, sourceId, borrowed ? transitRuntimeId : null, borrowed ? JSON.stringify(upstreamLineage) : null,
      agentName, friendMcp ? 1 : 0, perShareMicroUsd, shares, shares, issuedAt, expiresAt, code);
      const made = packetView(one('SELECT * FROM packets WHERE packet_id = ?', packetId));
      return request ? { replayed: false, outcome: rememberNow(request, issueOutcome(made)) } : made;
    });
  }

  /**
   * 领一份：同一 (红包, 认证过的根身份) 已领过就原样给回那份授权（不扣第二份）；否则核对未撤、未过期、还有剩，扣一份、记领取、建授权、
   * 排一条目录发布进 outbox，全在一个事务里。给 `{ created, grant }`；拒领抛 not_found / revoked / expired / exhausted。
   */
  function claim({ packetId, rootAuthor, granteeMachine, providerId }) {
    return tx(() => {
      const prior = one('SELECT grant_id FROM claims WHERE packet_id = ? AND verified_root_author = ?', packetId, rootAuthor);
      if (prior) return { created: false, grant: grantView(getGrantRow(prior.grant_id)) };
      const packet = one('SELECT * FROM packets WHERE packet_id = ?', packetId), at = now();
      if (!packet) throw refuse('not_found', '没有这个红包');
      if (packet.status === 'revoking' || packet.status === 'revoked') throw refuse('revoked', '红包已被收回');
      if (at >= packet.expires_at) throw refuse('expired', '红包已过期');
      if (packet.remaining_shares <= 0) throw refuse('exhausted', '红包已被领完');
      run(`UPDATE packets SET remaining_shares = remaining_shares - 1,
        status = CASE WHEN remaining_shares = 1 THEN 'exhausted' ELSE status END WHERE packet_id = ?`, packetId);
      const grantId = newId();
      run('INSERT INTO claims (claim_id, packet_id, verified_root_author, grantee_machine, grant_id, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
        newId(), packetId, rootAuthor, granteeMachine, grantId, at);
      run(`INSERT INTO packet_grants (grant_id, packet_id, provider_id, grantee_root, budget_micro_usd, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`, grantId, packetId, providerId, rootAuthor, packet.per_share_micro_usd, at, packet.expires_at);
      run('INSERT INTO packet_outbox (kind, grant_id, subject_root, created_at) VALUES (\'catalog\', ?, ?, ?)', grantId, rootAuthor, at);
      return { created: true, grant: grantView(getGrantRow(grantId)) };
    });
  }

  // 收回中的红包：已领的授权都撤权落账了，才算收回完。
  function finishRevoke(packetId) {
    run(`UPDATE packets SET status = 'revoked' WHERE packet_id = ? AND status = 'revoking'
      AND NOT EXISTS (SELECT 1 FROM packet_grants WHERE packet_id = ? AND status != 'revoked')`, packetId, packetId);
  }

  /**
   * 收回整个红包（重复调用就是重试）：先标为 revoking（之后拒领），每份还没撤的授权各排一条撤权待办（先封 Core 旧版本再落账）；
   * 没有要撤的直接是 revoked。给还没撤完的授权号。
   */
  function revokePacket(packetId) {
    return tx(() => {
      const packet = one('SELECT * FROM packets WHERE packet_id = ?', packetId), at = now();
      if (!packet) throw refuse('not_found', '没有这个红包');
      if (packet.status !== 'revoking' && packet.status !== 'revoked') run('UPDATE packets SET status = \'revoking\', revoked_at = ? WHERE packet_id = ?', at, packetId);
      const grants = all('SELECT grant_id FROM packet_grants WHERE packet_id = ? AND status != \'revoked\'', packetId).map(row => row.grant_id);
      for (const grantId of grants) {
        run(`INSERT OR IGNORE INTO pending_adjustments (grant_id, change_key, kind, payload_json, created_at) VALUES (?, ?, 'revoke', '{}', ?)`,
          grantId, `revoke:${packetId}`, at);
      }
      finishRevoke(packetId);
      return grants;
    });
  }

  // ---- 结算 ----

  const chargeOf = (grantId, providerId, executionId) => one('SELECT * FROM packet_charges WHERE grant_id = ? AND provider_id = ? AND execution_id = ?',
    grantId, providerId, executionId);
  const chargeView = row => row && { grantId: row.grant_id, providerId: row.provider_id, executionId: row.execution_id, state: row.state,
    microUsd: row.micro_usd, priceSource: row.price_source, priceVersion: row.price_version, rates: row.rates_json && JSON.parse(row.rates_json),
    unpricedTokens: row.unpriced_tokens, usage: row.usage_json && JSON.parse(row.usage_json), confirmed: row.confirmed === 1, updatedAt: row.updated_at };

  // 已扣的变了：用尽的标 exhausted；暂停与撤权不因扣款改。
  function settleSpent(grantId, delta) {
    run(`UPDATE packet_grants SET spent_micro_usd = spent_micro_usd + ?,
      status = CASE WHEN status IN ('active', 'exhausted') THEN CASE WHEN spent_micro_usd + ? >= budget_micro_usd THEN 'exhausted' ELSE 'active' END ELSE status END
      WHERE grant_id = ?`, delta, delta, grantId);
  }

  /**
   * 记一轮的冻结扣款。终态（settled、unresolved、zero_not_started）只记一次，再来原样给回；pending_recheck 可被终态覆盖。
   * settled 加到已扣上（够了就 exhausted）；unresolved 累加待核算笔数，到 PAUSE_UNRESOLVED 笔暂停开新轮。
   */
  function recordCharge({ grantId, providerId, executionId, state, microUsd = 0, priceSource = null, priceVersion = null, rates = null, unpricedTokens = 0, usage = null }) {
    return tx(() => {
      const prior = chargeOf(grantId, providerId, executionId);
      if (prior && FINAL.has(prior.state)) return chargeView(prior);
      if (prior && state === 'pending_recheck') return chargeView(prior);
      if (!getGrantRow(grantId)) throw refuse('not_found', `没有红包授权 ${grantId}`);
      const values = [state, microUsd, priceSource, priceVersion, rates && JSON.stringify(rates), unpricedTokens, usage && JSON.stringify(usage), now()];
      if (prior) run(`UPDATE packet_charges SET state = ?, micro_usd = ?, price_source = ?, price_version = ?, rates_json = ?, unpriced_tokens = ?, usage_json = ?, updated_at = ?
        WHERE grant_id = ? AND provider_id = ? AND execution_id = ?`, ...values, grantId, providerId, executionId);
      else run(`INSERT INTO packet_charges (state, micro_usd, price_source, price_version, rates_json, unpriced_tokens, usage_json, updated_at, grant_id, provider_id, execution_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, ...values, grantId, providerId, executionId);
      if (state === 'settled' && microUsd > 0) settleSpent(grantId, microUsd);
      if (state === 'unresolved') {
        run(`UPDATE packet_grants SET unresolved_count = unresolved_count + 1,
          status = CASE WHEN unresolved_count + 1 >= ? AND status != 'revoked' THEN 'paused_audit' ELSE status END WHERE grant_id = ?`, PAUSE_UNRESOLVED, grantId);
      }
      return chargeView(chargeOf(grantId, providerId, executionId));
    });
  }

  /** Core 确认了这一轮的结算：标已确认，本地版本单调取大。 */
  function confirmCharge({ grantId, providerId, executionId, revision }) {
    return tx(() => {
      run('UPDATE packet_charges SET confirmed = 1 WHERE grant_id = ? AND provider_id = ? AND execution_id = ?', grantId, providerId, executionId);
      run('UPDATE packet_grants SET settled_revision = MAX(settled_revision, ?) WHERE grant_id = ?', revision, grantId);
      return grantView(getGrantRow(grantId));
    });
  }

  // ---- 调整（迟到补账、人工核销、撤权） ----

  // 迟到补账与人工核销只了结还待核算（unresolved）的那一轮。
  const stillUnresolved = (grantId, { providerId, executionId }) => chargeOf(grantId, providerId, executionId)?.state === 'unresolved';

  /**
   * 排一笔待办，给是否排上。迟到补账与人工核销要这一轮此刻还待核算、且这一轮没有别的待办（同一 change_key 的重复入队照样算排上）；
   * 不满足的不排（比如已被人工核销结清，后到的自动复查不再覆写）。撤权不看这些。
   */
  function addAdjustment({ grantId, changeKey, kind, payload = {} }) {
    return tx(() => {
      if (!getGrantRow(grantId)) throw refuse('not_found', `没有红包授权 ${grantId}`);
      if (one('SELECT 1 FROM pending_adjustments WHERE grant_id = ? AND change_key = ?', grantId, changeKey)) return true;
      if (kind !== 'revoke' && (!stillUnresolved(grantId, payload) || one(`SELECT 1 FROM pending_adjustments WHERE grant_id = ? AND kind != 'revoke'
        AND json_extract(payload_json, '$.providerId') = ? AND json_extract(payload_json, '$.executionId') = ?`, grantId, payload.providerId, payload.executionId))) return false;
      run('INSERT INTO pending_adjustments (grant_id, change_key, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
        grantId, changeKey, kind, JSON.stringify(payload), now());
      return true;
    });
  }
  const adjustmentView = row => ({ grantId: row.grant_id, changeKey: row.change_key, kind: row.kind, payload: JSON.parse(row.payload_json), createdAt: row.created_at });
  const adjustments = grantId => (grantId === undefined ? all('SELECT * FROM pending_adjustments ORDER BY created_at, rowid')
    : all('SELECT * FROM pending_adjustments WHERE grant_id = ? ORDER BY created_at, rowid', grantId)).map(adjustmentView);

  // 一笔待核算的轮次了结了（补上真实扣款或人工核销）：待核算笔数减一，不再够暂停的解除暂停。
  function resolveUnresolved(grantId) {
    run(`UPDATE packet_grants SET unresolved_count = MAX(unresolved_count - 1, 0),
      status = CASE WHEN status = 'paused_audit' AND unresolved_count - 1 < ? THEN CASE WHEN spent_micro_usd >= budget_micro_usd THEN 'exhausted' ELSE 'active' END ELSE status END
      WHERE grant_id = ?`, PAUSE_UNRESOLVED, grantId);
  }

  /**
   * 落一笔调整（调用方已拿到 Core 推进后的 `revision`）：幂等应用、settled_revision 单调取大、删掉这条待办，同一事务。
   * 待办已不在（重放）只推进版本；迟到补账与人工核销落账时这一轮已不是待核算的（已被别的调整结清），不动扣款、只清掉待办。
   * 给 `{ grant, applied, kind }`。
   */
  function applyAdjustment({ grantId, changeKey, revision }) {
    return tx(() => {
      const row = one('SELECT * FROM pending_adjustments WHERE grant_id = ? AND change_key = ?', grantId, changeKey);
      const at = now();
      const payload = row && JSON.parse(row.payload_json);
      const applies = Boolean(row) && (row.kind === 'revoke' || stillUnresolved(grantId, payload));
      if (row) {
        if (row.kind === 'revoke') {
          const grant = getGrantRow(grantId);
          if (grant.status !== 'revoked') {
            run('UPDATE packet_grants SET status = \'revoked\', revoked_at = ? WHERE grant_id = ?', at, grantId);
            run('INSERT INTO packet_outbox (kind, grant_id, subject_root, created_at) VALUES (\'revoke\', ?, ?, ?)', grantId, grant.grantee_root, at);
          }
        } else if (applies) {
          // 迟到补账给这一轮记上真实扣款；人工核销把这一轮记成 0。都了结这笔待核算。
          const microUsd = row.kind === 'write_off' ? 0 : payload.microUsd;
          run(`UPDATE packet_charges SET state = 'settled', micro_usd = ?, price_source = ?, price_version = ?, rates_json = ?, unpriced_tokens = ?, usage_json = ?, updated_at = ?
            WHERE grant_id = ? AND provider_id = ? AND execution_id = ?`, microUsd, row.kind === 'write_off' ? 'write_off' : payload.priceSource ?? null,
          payload.priceVersion ?? null, payload.rates ? JSON.stringify(payload.rates) : null, payload.unpricedTokens ?? 0, payload.usage ? JSON.stringify(payload.usage) : null,
          at, grantId, payload.providerId, payload.executionId);
          if (microUsd > 0) settleSpent(grantId, microUsd);
          resolveUnresolved(grantId);
        }
        run('DELETE FROM pending_adjustments WHERE grant_id = ? AND change_key = ?', grantId, changeKey);
        if (row.kind === 'revoke') finishRevoke(getGrantRow(grantId).packet_id);
      }
      run('UPDATE packet_grants SET settled_revision = MAX(settled_revision, ?) WHERE grant_id = ?', revision, grantId);
      return { grant: grantView(getGrantRow(grantId)), applied: applies, kind: row?.kind ?? null };
    });
  }

  // ---- outbox ----

  const outbox = () => all('SELECT * FROM packet_outbox ORDER BY id').map(row => ({ id: row.id, kind: row.kind, grantId: row.grant_id,
    subjectRoot: row.subject_root, createdAt: row.created_at, attempts: row.attempts, ...(row.last_error === null ? {} : { lastError: row.last_error }) }));

  // 本机节点标记：第一次读时随机生成 16 字节并落盘，之后不变。
  function nodeTag() {
    return one('SELECT tag FROM node_tag WHERE id = 1')?.tag ?? tx(() => {
      run('INSERT OR IGNORE INTO node_tag (id, tag) VALUES (1, ?)', randomBytes(16).toString('hex'));
      return one('SELECT tag FROM node_tag WHERE id = 1').tag;
    });
  }

  /**
   * 转发借入目标的各个来源 `{ sourceId, transitRuntimeId, live }`。`live`：还有没过期、没收回完的红包，或已领的授权还没撤、没过期，
   * 或还有没确认的扣款、没落账的调整（中转运行时还要留着结算），或 outbox 里还有没做完的目录发布、撤权清理（清理要经它叫 Core 停流）；
   * 都没有了才撤掉中转运行时记录。
   */
  function transitSources() {
    const at = now();
    return all(`SELECT p.source_id, p.transit_runtime_id, MAX(
        (p.status IN ('active', 'revoking') AND p.expires_at > ?)
        OR EXISTS (SELECT 1 FROM packet_grants g WHERE g.packet_id = p.packet_id AND g.status != 'revoked' AND g.expires_at > ?)
        OR EXISTS (SELECT 1 FROM packet_grants g JOIN packet_charges c USING (grant_id) WHERE g.packet_id = p.packet_id AND c.confirmed = 0)
        OR EXISTS (SELECT 1 FROM packet_grants g JOIN pending_adjustments a USING (grant_id) WHERE g.packet_id = p.packet_id)
        OR EXISTS (SELECT 1 FROM packet_grants g JOIN packet_outbox o USING (grant_id) WHERE g.packet_id = p.packet_id)) AS live
      FROM packets p WHERE p.source_kind = 'borrowed' GROUP BY p.source_id, p.transit_runtime_id ORDER BY p.source_id`, at, at)
      .map(row => ({ sourceId: row.source_id, transitRuntimeId: row.transit_runtime_id, live: Boolean(row.live) }));
  }

  return {
    db,
    nodeTag,
    transitSources,
    issued,
    createPacket,
    findRequest,
    remember,
    // 只读查回：不看重试窗口。
    requestRecord: requestRow,
    packet: id => packetView(one('SELECT * FROM packets WHERE packet_id = ?', id)),
    packets: () => all('SELECT * FROM packets ORDER BY issued_at DESC, packet_id').map(packetView),
    claim,
    // 这个根身份已领到的那份；没领过是 null。
    claimOf: (packetId, rootAuthor) => grantView(one(`SELECT g.* FROM claims c JOIN packet_grants g USING (grant_id)
      WHERE c.packet_id = ? AND c.verified_root_author = ?`, packetId, rootAuthor)),
    claims: packetId => all('SELECT * FROM claims WHERE packet_id = ? ORDER BY claimed_at', packetId)
      .map(row => ({ claimId: row.claim_id, rootAuthor: row.verified_root_author, granteeMachine: row.grantee_machine, grantId: row.grant_id, claimedAt: row.claimed_at })),
    revokePacket,
    grant: id => grantView(getGrantRow(id)),
    grants: packetId => (packetId === undefined ? all('SELECT * FROM packet_grants ORDER BY created_at')
      : all('SELECT * FROM packet_grants WHERE packet_id = ? ORDER BY created_at', packetId)).map(grantView),
    agentRow: id => agentRowOf(one(`${AGENT_ROWS} WHERE g.grant_id = ?`, id)),
    agentRows: () => all(`${AGENT_ROWS} ORDER BY g.created_at`).map(agentRowOf),
    charge: (grantId, providerId, executionId) => chargeView(chargeOf(grantId, providerId, executionId)),
    charges: (grantId, state) => all(`SELECT * FROM packet_charges WHERE grant_id = ?${state ? ' AND state = ?' : ''} ORDER BY updated_at`, ...(state ? [grantId, state] : [grantId])).map(chargeView),
    unconfirmed: () => all('SELECT * FROM packet_charges WHERE confirmed = 0 AND state != \'pending_recheck\'').map(chargeView),
    unresolved: () => all('SELECT * FROM packet_charges WHERE state = \'unresolved\'').map(chargeView),
    recordCharge,
    confirmCharge,
    addAdjustment,
    adjustments,
    applyAdjustment,
    outbox,
    outboxDone: id => { run('DELETE FROM packet_outbox WHERE id = ?', id); },
    outboxFailed: (id, error) => { run('UPDATE packet_outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?', String(error?.message ?? error), id); },
    close: () => { if (db.isOpen) db.close(); },
  };
}
