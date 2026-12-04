// 群内加好友的密封（纯 node:crypto）：X25519 协商 → HKDF-SHA256 → AES-256-GCM，二进制字段都是无填充规范 base64url。
// - 好友邀请（EnvelopeV1）：与主仓 FriendInviteSeal.swift 逐字节互通，info 为 `coda/seal-friend-invite/v1`，AAD 是 header 的 JCS；
// - 群内申请原件（sealedRequest）：同一套算法，info 为 `friend-chat/sealed-request/v1`，AAD 绑定群、任期、申请人、目标、requestId 与收件公钥。
// 私钥一律是 32 字节 X25519 标量的无填充规范 base64url，公钥是 32 字节 raw 公钥的同一写法。
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';
import { isAuthor } from '@coda-console/protocol/accord';
import { invalidInput } from './envelope.mjs';
import { canonicalJson } from './canonical-json.mjs';

export const REQUEST_KIND = 'friend-chat/friend-invite-request';
export const REQUEST_LIFETIME_MS = 86_400_000, CLOCK_SKEW_MS = 300_000;
export const INVITE_INFO = 'coda/seal-friend-invite/v1', REQUEST_INFO = 'friend-chat/sealed-request/v1';

const BASE64URL = /^[A-Za-z0-9_-]*$/, UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const HEADER_KEYS = ['v', 'requestId', 'expectedAuthor', 'issuerAuthor', 'issuerMachine', 'scope', 'expires', 'recipientPublicKey', 'epk', 'salt', 'nonce'];
const INVITE_KEYS = ['control', 'authKey', 'scope', 'peerNode', 'bindingToken'];
const SEALED_KEYS = ['v', 'epk', 'salt', 'nonce', 'ciphertext', 'tag'];
const REQUEST_BODY_KEYS = ['v', 'issuerAuthor', 'issuerMachineKey', 'recipientPublicKey', 'expires'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.length > 0;
/** 恰好有这些自有键，不多不少。 */
export const hasExactKeys = (value, keys) => isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
/** 小写规范的 UUIDv4。 */
export const isRequestId = value => typeof value === 'string' && UUID4.test(value);
/** 正的安全整数毫秒。 */
export const isExpiry = value => Number.isSafeInteger(value) && value > 0;

export const encodeBase64Url = bytes => Buffer.from(bytes).toString('base64url');
/** RFC 4648 §5 无填充规范 base64url 的字节：带 `=`、别的字符或末字节有多余尾比特的给 null（同主仓 Base64URL.decode）。 */
export function decodeBase64Url(text) {
  if (typeof text !== 'string' || !BASE64URL.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
}
const bytesOf = (text, length) => {
  const bytes = decodeBase64Url(text);
  return bytes?.length === length ? bytes : null;
};

function privateKeyObject(privateKey) {
  const raw = bytesOf(privateKey, 32);
  if (!raw) throw invalidInput('X25519 私钥须为无填充规范 base64url 的 32 字节');
  return createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: 'der', type: 'pkcs8' });
}

// 共享秘密；对方公钥不是 32 字节、协商失败（低阶点）或得到全零都抛错。
function agree(privateKey, publicKey) {
  const own = privateKeyObject(privateKey);
  if (!bytesOf(publicKey, 32)) throw invalidInput('X25519 公钥须为无填充规范 base64url 的 32 字节');
  let shared = null;
  try { shared = diffieHellman({ privateKey: own, publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: publicKey }, format: 'jwk' }) }); } catch {}
  if (!shared?.some(byte => byte !== 0)) throw invalidInput('与对方公钥协商出的密钥无效或全为零');
  return shared;
}

/** 新的 X25519 密钥对 `{ publicKey, privateKey }`。 */
export function generateX25519KeyPair() {
  const { x, d } = generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' });
  return { publicKey: x, privateKey: d };
}

/** 私钥对应的公钥。 */
export const publicKeyOf = privateKey => createPublicKey(privateKeyObject(privateKey)).export({ format: 'jwk' }).x;

/** 合规的 X25519 收件公钥：无填充规范 base64url 的 32 字节，且与随机私钥协商不得全零（低阶点不行）。 */
export function isX25519PublicKey(text) {
  if (!bytesOf(text, 32)) return false;
  try { agree(generateX25519KeyPair().privateKey, text); return true; } catch { return false; }
}

/** `HKDF-SHA256(IKM = X25519(privateKey, publicKey), salt, info, L = 32)`：AES-256-GCM 的密钥。 */
export const deriveSealKey = (privateKey, publicKey, salt, info) => Buffer.from(hkdfSync('sha256', agree(privateKey, publicKey), salt, Buffer.from(info, 'utf8'), 32));

function seal(recipientPublicKey, info, plaintext, aadOf, { ephemeralPrivateKey = generateX25519KeyPair().privateKey, salt = randomBytes(32), nonce = randomBytes(12) } = {}) {
  if (salt.length !== 32 || nonce.length !== 12) throw invalidInput('salt 须为 32 字节、nonce 须为 12 字节');
  const fields = { epk: publicKeyOf(ephemeralPrivateKey), salt: encodeBase64Url(salt), nonce: encodeBase64Url(nonce) };
  const cipher = createCipheriv('aes-256-gcm', deriveSealKey(ephemeralPrivateKey, recipientPublicKey, salt, info), nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(aadOf(fields), 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { ...fields, ciphertext: encodeBase64Url(ciphertext), tag: encodeBase64Url(cipher.getAuthTag()) };
}

// 验完 tag 才解析明文 JSON；认证失败或明文不是 JSON 都抛错。
function open(privateKey, info, { epk, salt, nonce, ciphertext, tag }, aad) {
  const decipher = createDecipheriv('aes-256-gcm', deriveSealKey(privateKey, epk, decodeBase64Url(salt), info), decodeBase64Url(nonce), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(decodeBase64Url(tag));
  let text;
  try { text = Buffer.concat([decipher.update(decodeBase64Url(ciphertext)), decipher.final()]).toString('utf8'); } catch { throw invalidInput('密封件认证失败'); }
  try { return JSON.parse(text); } catch { throw invalidInput('密封件的明文不是 JSON'); }
}

/** 主仓 EnvelopeV1 `{ header, ciphertext, tag }` 的形状：合规给 null，否则给原因。 */
export function friendInviteEnvelopeProblem(envelope) {
  if (!hasExactKeys(envelope, ['header', 'ciphertext', 'tag'])) return '邀请封套须恰为 header、ciphertext、tag';
  const { header } = envelope;
  if (!hasExactKeys(header, HEADER_KEYS) || header.v !== 1) return '邀请封套的 header 不合规';
  if (!isRequestId(header.requestId)) return 'requestId 须为小写规范的 UUIDv4';
  if (!isAuthor(header.expectedAuthor) || !isAuthor(header.issuerAuthor)) return 'expectedAuthor 或 issuerAuthor 不合法';
  if (!isText(header.issuerMachine) || !isText(header.scope)) return 'issuerMachine 或 scope 不合法';
  if (!isExpiry(header.expires)) return 'expires 须为正的安全整数毫秒';
  if (!isX25519PublicKey(header.recipientPublicKey)) return '邀请封套的 recipientPublicKey 不是有效的 X25519 公钥';
  if (!bytesOf(header.epk, 32) || !bytesOf(header.salt, 32) || !bytesOf(header.nonce, 12)) return '邀请封套的密钥字段不合规';
  return decodeBase64Url(envelope.ciphertext) && bytesOf(envelope.tag, 16) ? null : '邀请封套的 ciphertext 或 tag 不合规';
}

/** 群内申请密封件 `{ v: 1, epk, salt, nonce, ciphertext, tag }` 的形状：合规给 null，否则给原因。 */
export function sealedRequestProblem(sealed) {
  if (!hasExactKeys(sealed, SEALED_KEYS) || sealed.v !== 1) return '申请密封件须恰为 v、epk、salt、nonce、ciphertext、tag';
  return bytesOf(sealed.epk, 32) && bytesOf(sealed.salt, 32) && bytesOf(sealed.nonce, 12) && decodeBase64Url(sealed.ciphertext) && bytesOf(sealed.tag, 16)
    ? null : '申请密封件的字段不合规';
}

/**
 * 封好友邀请（EnvelopeV1）：只供测试与跨语言核对固定向量。`headerFields` 为
 * `{ requestId, expectedAuthor, issuerAuthor, issuerMachine, scope, expires, recipientPublicKey }`，选项可给定临时私钥、salt、nonce。
 */
export function sealFriendInviteEnvelope(plaintext, headerFields, options) {
  const { requestId, expectedAuthor, issuerAuthor, issuerMachine, scope, expires, recipientPublicKey } = headerFields;
  let header;
  const { ciphertext, tag } = seal(recipientPublicKey, INVITE_INFO, canonicalJson(plaintext),
    fields => canonicalJson(header = { v: 1, requestId, expectedAuthor, issuerAuthor, issuerMachine, scope, expires, recipientPublicKey, ...fields }), options);
  return { header, ciphertext, tag };
}

/** 用收件私钥解开好友邀请：私钥导出的公钥须正是 header.recipientPublicKey；明文须恰为 5 个非空字符串 `{ control, authKey, scope, peerNode, bindingToken }`，且 scope 与 header 一致。 */
export function openFriendInviteEnvelope(envelope, recipientPrivateKey) {
  const problem = friendInviteEnvelopeProblem(envelope);
  if (problem) throw invalidInput(problem);
  if (publicKeyOf(recipientPrivateKey) !== envelope.header.recipientPublicKey) throw invalidInput('收件私钥与封套的 recipientPublicKey 不符');
  const invite = open(recipientPrivateKey, INVITE_INFO, { ...envelope.header, ...envelope }, canonicalJson(envelope.header));
  if (!hasExactKeys(invite, INVITE_KEYS) || !INVITE_KEYS.every(key => isText(invite[key]))) throw invalidInput('邀请明文须恰为 control、authKey、scope、peerNode、bindingToken');
  if (invite.scope !== envelope.header.scope) throw invalidInput('邀请明文的 scope 与 header 不符');
  return invite;
}

const requestAad = ({ group, termHash, requester, target, requestId, inboxPublicKey }) => canonicalJson({ v: 1, group, termHash, requester, target, requestId, inboxPublicKey });

/**
 * 把申请人签好的 friend-invite-request 原件封给目标的收件公钥。`context` 为 `{ group, termHash, requester, target, requestId, inboxPublicKey }`，
 * 全部绑进 AAD；选项同 sealFriendInviteEnvelope。
 */
export function sealFriendRequest(record, context, options) {
  return { v: 1, ...seal(context.inboxPublicKey, REQUEST_INFO, canonicalJson(record), () => requestAad(context), options) };
}

/** 用收件私钥解开群内申请：AAD 由 `context` 重算，原件的 id 与作者须是 context 的 requestId 与 requester。原件本身另用 validateFriendInviteRequestRecord 核。 */
export function openFriendRequest(sealed, context, inboxPrivateKey) {
  const problem = sealedRequestProblem(sealed);
  if (problem) throw invalidInput(problem);
  const record = open(inboxPrivateKey, REQUEST_INFO, sealed, requestAad(context));
  if (!isObject(record) || record.id !== context.requestId || record.author !== context.requester) throw invalidInput('申请原件的 id 或作者与密封件不符');
  return record;
}

const refuse = (code, message) => Object.assign(new Error(message), { code, effects: 'none' });

/**
 * 按主仓 FriendInviteRequest 的规则核 friend-invite-request 原件的结构与时效（签名另由宿主验）：不合形状 `invalid_input`，
 * 证书不在有效期、已过期 `forbidden`。合规给 `{ requestId, expectedAuthor, issuerAuthor, issuerMachineKey, recipientPublicKey, version, expires }`。
 */
export function validateFriendInviteRequestRecord(record, { now = Date.now() } = {}) {
  if (!isObject(record) || record.kind !== REQUEST_KIND) throw invalidInput('不是 friend-chat/friend-invite-request 记录');
  if (!isRequestId(record.id)) throw invalidInput('好友申请的 id 须为小写规范的 UUIDv4');
  if (!isAuthor(record.author) || !isText(record.sig) || !Number.isSafeInteger(record.version) || record.version < 0) throw invalidInput('好友申请的 author、sig 或 version 不合法');
  const { body, cert } = record;
  if (!hasExactKeys(body, REQUEST_BODY_KEYS) || body.v !== 1) throw invalidInput('好友申请的 body 须恰为 v、issuerAuthor、issuerMachineKey、recipientPublicKey、expires');
  if (!isAuthor(body.issuerAuthor) || !isAuthor(body.issuerMachineKey)) throw invalidInput('好友申请的 issuerAuthor、issuerMachineKey 不合法');
  if (!isX25519PublicKey(body.recipientPublicKey)) throw invalidInput('好友申请的 recipientPublicKey 不合规');
  if (!isExpiry(body.expires)) throw invalidInput('好友申请的 expires 须为正的安全整数毫秒');
  if (cert !== undefined && !(now >= cert?.from - CLOCK_SKEW_MS && now <= cert?.until + CLOCK_SKEW_MS)) throw refuse('forbidden', '好友申请的代签证书不在有效期内');
  if (body.expires > record.version + REQUEST_LIFETIME_MS) throw invalidInput('好友申请的有效期超过 24 小时');
  if (record.version > now + CLOCK_SKEW_MS) throw invalidInput('好友申请的签发时间晚于现在');
  if (now >= body.expires) throw refuse('forbidden', '好友申请已过期');
  return { requestId: record.id, expectedAuthor: record.author, issuerAuthor: body.issuerAuthor, issuerMachineKey: body.issuerMachineKey,
    recipientPublicKey: body.recipientPublicKey, version: record.version, expires: body.expires };
}
