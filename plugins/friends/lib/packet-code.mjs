// 红包分享码（与客户端 QuotaPacketCode.swift 逐字节对齐）：
//   coda-packet-v1:<base64url_no_pad(UTF8(JCS(unsignedRecord)))>.<base64url_no_pad(rawSignature64)>
// unsignedRecord 是 coda/accord@1:sign 签出的记录去掉顶层 sig：{ author, kind, id, version, body, cert? }，不带 audience。
// 编码是唯一的：解码时 base64url 须是规范写法（无填充、尾位为零）、载荷须是规范 JCS（RFC 8785），否则拒绝。
// 签名本身（含可选 cert）交宿主 coda/accord@1:verify 验，这里只管格式。
import { createHash } from 'node:crypto';
import { isAuthor } from '@coda-console/protocol/accord';

export const PACKET_KIND = 'friends/quota-packet';
export const PACKET_PREFIX = 'coda-packet-v1:';
export const CENT_MICRO_USD = 10_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SIG = /^[0-9a-f]{128}$/;
const B64URL = /^[A-Za-z0-9_-]*$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const BODY_KEYS = ['v', 'issuerMachine', 'agentName', 'perShareMicroUsd', 'shares', 'issuedAt', 'expiresAt'];
// 客户端按 UTF-8 字节校验文本字段（1...256 字节；issuerMachine 是定长 72 字节的 ed25519 公钥，isAuthor 已管住）；
// agentName 还要进定向目录 label（至多 120 个码点），取两者的交集。
export const FIELD_BYTES = 256, NAME_MAX = 120;

const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isTime = value => Number.isSafeInteger(value) && value >= 0;
const textOk = (value, chars = Infinity) => typeof value === 'string' && value !== '' && value.isWellFormed() && !CONTROL.test(value)
  && Buffer.byteLength(value) <= FIELD_BYTES && [...value].length <= chars;
const invalid = message => Object.assign(new Error(message), { code: 'invalid_input', effects: 'none' });

/** RFC 8785 JCS：对象键按 UTF-16 码元排序，数字按 ECMAScript 的最短写法，字符串只转义 JSON 必须转义的；孤立代理项与非有限数抛错。 */
export function canonicalize(value) {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('JCS 不接受非有限数');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    if (!value.isWellFormed()) throw new TypeError('JCS 不接受孤立的代理项');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (isPlain(value)) {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => `${canonicalize(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`JCS 不接受 ${typeof value}`);
}

/** 红包正文的问题：合格给 null，否则给原因。 */
export function packetBodyProblem(body) {
  if (!isPlain(body)) return '正文须是对象';
  const keys = Object.keys(body);
  if (BODY_KEYS.some(key => !keys.includes(key)) || keys.some(key => !BODY_KEYS.includes(key) && key !== 'entryHint')) return '正文的字段不对';
  if (body.v !== 1) return '不支持的红包版本';
  if (!isAuthor(body.issuerMachine)) return 'issuerMachine 须是 ed25519 机器公钥';
  if (!textOk(body.agentName, NAME_MAX)) return `agentName 须是非空、无控制字符、至多 ${NAME_MAX} 个字符且不超过 ${FIELD_BYTES} 个 UTF-8 字节的文本`;
  if (body.entryHint !== undefined && !textOk(body.entryHint)) return `entryHint 须是非空、无控制字符、不超过 ${FIELD_BYTES} 个 UTF-8 字节的文本`;
  if (!Number.isSafeInteger(body.perShareMicroUsd) || body.perShareMicroUsd <= 0 || body.perShareMicroUsd % CENT_MICRO_USD)
    return '每份金额须是正的整美分';
  if (!Number.isSafeInteger(body.shares) || body.shares < 1) return '份数须是正整数';
  if (!Number.isSafeInteger(body.perShareMicroUsd * body.shares)) return '总额超出可表示的范围';
  if (!isTime(body.issuedAt) || !isTime(body.expiresAt) || body.expiresAt <= body.issuedAt) return '过期时刻须晚于签发时刻';
  return null;
}

/** 签好的红包记录（含 sig）的格式问题：合格给 null。 */
export function packetRecordProblem(record) {
  if (!isPlain(record)) return '记录须是对象';
  const { sig, ...unsigned } = record;
  const keys = Object.keys(unsigned);
  if (['author', 'kind', 'id', 'version', 'body'].some(key => !keys.includes(key))
    || keys.some(key => !['author', 'kind', 'id', 'version', 'body', 'cert'].includes(key))) return '记录的字段不对';
  if (record.kind !== PACKET_KIND) return '不是红包记录';
  if (typeof record.id !== 'string' || !UUID.test(record.id)) return '红包号须是小写 UUID';
  if (!isAuthor(record.author)) return '签发者须是 ed25519 根身份';
  if (unsigned.cert !== undefined && !isPlain(unsigned.cert)) return 'cert 须是对象';
  if (typeof sig !== 'string' || !SIG.test(sig)) return '签名须是 128 位小写 hex';
  const problem = packetBodyProblem(record.body);
  if (problem) return problem;
  if (record.version !== record.body.issuedAt) return 'version 须等于 issuedAt';
  return null;
}

const toBase64Url = bytes => Buffer.from(bytes).toString('base64url');
// 规范的无填充 base64url：只有字母表里的字符、长度不是 4n+1、解码再编码原样回来（尾位为零）。
function fromBase64Url(text, what) {
  if (!B64URL.test(text) || text.length % 4 === 1) throw invalid(`${what}不是无填充的 base64url`);
  const bytes = Buffer.from(text, 'base64url');
  if (toBase64Url(bytes) !== text) throw invalid(`${what}的 base64url 不规范`);
  return bytes;
}

/** 签好的红包记录 → 单行分享码。 */
export function encodePacketCode(record) {
  const problem = packetRecordProblem(record);
  if (problem) throw invalid(problem);
  const { sig, ...unsigned } = record;
  return `${PACKET_PREFIX}${toBase64Url(Buffer.from(canonicalize(unsigned), 'utf8'))}.${toBase64Url(Buffer.from(sig, 'hex'))}`;
}

/** 分享码摘要：去掉前后空白后的 SHA-256 小写十六进制。领取方随领取请求带上，正本核对与自己存的分享码是同一个。 */
export const packetCodeDigest = code => createHash('sha256').update(code.trim()).digest('hex');

/** 分享码 → 签好的红包记录（格式核对过、签名未验）。前后空白容忍，其余不规范一律拒绝。 */
export function decodePacketCode(code) {
  if (typeof code !== 'string') throw invalid('分享码须是文本');
  const text = code.trim();
  if (!text.startsWith(PACKET_PREFIX)) throw invalid('这不是红包分享码');
  const parts = text.slice(PACKET_PREFIX.length).split('.');
  if (parts.length !== 2) throw invalid('分享码的格式不对');
  const payload = fromBase64Url(parts[0], '载荷'), raw = fromBase64Url(parts[1], '签名');
  if (raw.length !== 64) throw invalid('签名须是 64 字节');
  let json, unsigned;
  try {
    json = new TextDecoder('utf-8', { fatal: true }).decode(payload);
    unsigned = JSON.parse(json);
  } catch { throw invalid('载荷不是 UTF-8 JSON'); }
  let canonical;
  try { canonical = canonicalize(unsigned); } catch (e) { throw invalid(`载荷不是规范 JCS：${e.message}`); }
  // 按字节比：TextDecoder 会吞掉开头的 UTF-8 BOM，带 BOM 的载荷不是规范 JCS。
  if (!Buffer.from(canonical, 'utf8').equals(payload)) throw invalid('载荷不是规范 JCS');
  if (!isPlain(unsigned) || Object.hasOwn(unsigned, 'sig')) throw invalid('载荷不能带签名');
  const record = { ...unsigned, sig: raw.toString('hex') };
  const problem = packetRecordProblem(record);
  if (problem) throw invalid(problem);
  return record;
}

/** 宿主验签（含可选的代签证书）：通过且作者对得上、带证书时代签的机器就是 issuerMachine，给签名者；否则 null。 */
export async function verifyPacketRecord(coda, record) {
  const result = await coda.query({ kind: 'coda/accord@1', id: 'local' }, 'verify', { record, checkCertNow: false });
  if (result?.ok !== true || result.author !== record.author) return null;
  if (record.cert !== undefined && result.signer !== record.body.issuerMachine) return null;
  return result.signer ?? record.author;
}
