// 好友关系的签名事实（AIP-01 记录，与客户端 CodaCore 逐字节共用同一份线级规格与 friend-graph-v1.json 测试向量）：
//   coda/friend-claim  id = 对方根身份；body = {"roundId": null}（清空），或 {"roundId", "role": "init"|"accept", "endpoints"?}
//   coda/friend-close  id = "<对方根身份>/<roundId>"；body = {"roundId"}，与 id 后缀相同；该轮从此永久关闭
// 签名字节 UTF8("accord:record:1\n" + JCS(去掉顶层 sig 的整条记录))，用 author 的 Ed25519 公钥直接验，不接受代签证书（cert）。
// 折叠是纯函数：每个 (author, kind, id) 取 (version, sig) 最大的一条，墓碑关闭的轮次不再参与。
import { createPublicKey, verify } from 'node:crypto';
import { canonicalize } from './jcs.mjs';

export const CLAIM_KIND = 'coda/friend-claim';
export const CLOSE_KIND = 'coda/friend-close';
export const MAX_RECORD_BYTES = 4096;
const SIGNING_PREFIX = 'accord:record:1\n';
const KEY = /^ed25519:[0-9a-f]{64}$/;
const ROUND = /^[0-9a-f]{32}$/;
const SIG = /^[0-9a-f]{128}$/;
const TOP_KEYS = ['author', 'body', 'id', 'kind', 'sig', 'version'];

const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value, keys) => {
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((key, i) => key === keys[i]);
};
const isKey = value => typeof value === 'string' && KEY.test(value);
const isRound = value => typeof value === 'string' && ROUND.test(value);

function claimBodyOk(body, author) {
  if (!isPlain(body)) return false;
  if (hasKeys(body, ['roundId'])) return body.roundId === null;
  const withEndpoints = hasKeys(body, ['endpoints', 'role', 'roundId']);
  if (!withEndpoints && !hasKeys(body, ['role', 'roundId'])) return false;
  if (!isRound(body.roundId) || (body.role !== 'init' && body.role !== 'accept')) return false;
  if (!withEndpoints) return true;
  const { endpoints } = body;
  if (!Array.isArray(endpoints) || endpoints.length < 1 || endpoints.length > 8) return false;
  return endpoints.every((one, i) => isPlain(one) && hasKeys(one, ['machine', 'root']) && one.root === author && isKey(one.machine)
    && (i === 0 || endpoints[i - 1].machine < one.machine));
}

/** 对方根身份与轮次：claim 的 round 可为 null。只对格式合格的记录调用。 */
export function factOf(record) {
  if (record.kind === CLAIM_KIND) return { peer: record.id, round: record.body.roundId };
  return { peer: record.id.slice(0, record.id.indexOf('/')), round: record.body.roundId };
}

/** 格式问题（不验签）：含 cert 给 "cert_forbidden"，其余不合格给 "bad_record"，合格给 null。 */
export function friendRecordProblem(record) {
  if (!isPlain(record)) return 'bad_record';
  if (Object.hasOwn(record, 'cert')) return 'cert_forbidden';
  if (!hasKeys(record, TOP_KEYS)) return 'bad_record';
  const { author, kind, id, version, body, sig } = record;
  if (!isKey(author) || typeof sig !== 'string' || !SIG.test(sig)) return 'bad_record';
  if (!Number.isSafeInteger(version) || version < 0) return 'bad_record';
  if (kind === CLAIM_KIND) {
    if (!isKey(id) || id === author || !claimBodyOk(body, author)) return 'bad_record';
  } else if (kind === CLOSE_KIND) {
    if (typeof id !== 'string') return 'bad_record';
    const [peer, round, ...rest] = id.split('/');
    if (rest.length || !isKey(peer) || peer === author || !isRound(round)) return 'bad_record';
    if (!isPlain(body) || !hasKeys(body, ['roundId']) || body.roundId !== round) return 'bad_record';
  } else return 'bad_record';
  let text;
  try { text = canonicalize(record); } catch { return 'bad_record'; }
  return Buffer.byteLength(text, 'utf8') <= MAX_RECORD_BYTES ? null : 'bad_record';
}

/** 签名字节：UTF8("accord:record:1\n" + JCS(去掉顶层 sig 的记录))。 */
export function signingBytes(record) {
  const { sig, ...unsigned } = record;
  return Buffer.from(SIGNING_PREFIX + canonicalize(unsigned), 'utf8');
}

/** 用 author 的 Ed25519 公钥验签；只对格式合格的记录调用。 */
export function friendSignatureOk(record) {
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(record.author.slice(8), 'hex').toString('base64url') }, format: 'jwk' });
  return verify(null, signingBytes(record), key, Buffer.from(record.sig, 'hex'));
}

/** 完整校验：合格给 null，否则 "cert_forbidden" | "bad_record" | "bad_signature"。 */
export function checkFriendRecord(record) {
  return friendRecordProblem(record) ?? (friendSignatureOk(record) ? null : 'bad_signature');
}

/** a 的 (version, sig) 是否高于 b：先比数值 version，相同再比小写 hex sig 的 ASCII 字典序。 */
export const higher = (a, b) => a.version > b.version || (a.version === b.version && a.sig > b.sig);

/** 每个 (author, kind, id) 取 (version, sig) 最大的一条。键是 "<author>\n<kind>\n<id>"。 */
export function latestRecords(records) {
  const latest = new Map();
  for (const record of records) {
    const key = `${record.author}\n${record.kind}\n${record.id}`;
    const cur = latest.get(key);
    if (!cur || higher(record, cur)) latest.set(key, record);
  }
  return latest;
}

function foldLatest(latest, a, b, withClaims) {
  const closed = new Set();
  for (const record of latest.values()) {
    if (record.kind !== CLOSE_KIND) continue;
    const { peer, round } = factOf(record);
    if ((record.author === a && peer === b) || (record.author === b && peer === a)) closed.add(round);
  }
  const claimA = latest.get(`${a}\n${CLAIM_KIND}\n${b}`), claimB = latest.get(`${b}\n${CLAIM_KIND}\n${a}`);
  const open = [claimA, claimB].filter(one => one && one.body.roundId !== null && !closed.has(one.body.roundId));
  const result = { closed: [...closed].sort() };
  if (open.length === 2 && open[0].body.roundId === open[1].body.roundId && open[0].body.role !== open[1].body.role)
    return { state: 'active', roundId: open[0].body.roundId, ...result, ...withClaims ? { claims: open } : {} };
  const inits = open.filter(one => one.body.role === 'init')
    .sort((x, y) => y.version - x.version || (y.author > x.author ? 1 : -1));
  if (!inits.length) return { state: 'none', ...result };
  return { state: 'pending', candidateRound: { roundId: inits[0].body.roundId, initiator: inits[0].author }, ...result };
}

/**
 * 一对根身份的好友状态。`state` 是已验过的 claim / close 记录（任意顺序、可重复）。
 * withClaims 仅在 active 时附上按传入根顺序排列的两条当前声明。
 * 结果 { state: "active", roundId } | { state: "pending", candidateRound: { roundId, initiator } } | { state: "none" }，都带 closed（已关轮次，升序）。
 */
export const foldFriendPair = (state, authorA, authorB, withClaims) => foldLatest(latestRecords(state), authorA, authorB, withClaims);

/** 记录里出现的每一对根身份的状态：[{ pair: [较小, 较大], ...foldFriendPair }]，按 pair 升序。 */
export function foldFriendGraph(state) {
  const latest = latestRecords(state);
  const pairs = new Map();
  for (const record of latest.values()) {
    const pair = [record.author, factOf(record).peer].sort();
    pairs.set(pair.join('\n'), pair);
  }
  return [...pairs.keys()].sort().map(key => {
    const pair = pairs.get(key);
    return { pair, ...foldLatest(latest, pair[0], pair[1]) };
  });
}
