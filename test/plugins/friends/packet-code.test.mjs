// 红包分享码（lib/packet-code.mjs）：JCS 对着协议包的测试向量；编码与客户端约定的写法逐字节一致；解码拒绝一切不规范的写法；
// 签名由宿主验（这里的替身用真 Ed25519 按 JCS(unsigned) 签与验，带代签证书时证书由根签、记录由机器签）。
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PACKET_KIND, canonicalize, decodePacketCode, encodePacketCode, packetBodyProblem, verifyPacketRecord } from '../../../plugins/friends/lib/packet-code.mjs';
import { publicAgentName } from '../../../plugins/friends/lib/packets.mjs';

const vectors = JSON.parse(await readFile(new URL('../../../node_modules/@coda-console/protocol/vectors/jcs.json', import.meta.url), 'utf8'));
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { privateKey, author: `ed25519:${publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')}` };
}
const publicOf = author => createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(author.slice(8), 'hex')]), format: 'der', type: 'spki' });
const ROOT = keyPair(), MACHINE = keyPair();
const PACKET = '0f1e2d3c-4b5a-4968-8776-655443322110';
const body = (more = {}) => ({ v: 1, issuerMachine: MACHINE.author, agentName: 'Claude 主力', perShareMicroUsd: 330_000, shares: 3,
  issuedAt: 1_800_000_000_000, expiresAt: 1_800_604_800_000, entryHint: '11111111-2222-4333-8444-555555555555', ...more });

// 宿主的 sign：带证书时根给机器签一张证书，记录由机器签；不带证书由根直接签。签的都是 JCS(去掉 sig 的记录)。
function signed({ withCert = true, ...more } = {}) {
  const cert = withCert && { key: MACHINE.author, root: ROOT.author, from: 1_700_000_000_000, until: 1_900_000_000_000 };
  const certSig = cert && sign(null, Buffer.from(canonicalize(cert)), ROOT.privateKey).toString('hex');
  const unsigned = { author: ROOT.author, kind: PACKET_KIND, id: PACKET, version: 1_800_000_000_000, body: body(), ...(cert ? { cert: { ...cert, sig: certSig } } : {}), ...more };
  return { ...unsigned, sig: sign(null, Buffer.from(canonicalize(unsigned)), withCert ? MACHINE.privateKey : ROOT.privateKey).toString('hex') };
}
// 宿主的 verify：签名者是证书里的机器（证书须由作者根签）或作者本人。
const host = { async query(ref, operation, { record }) {
  assert.deepEqual([ref.kind, operation], ['coda/accord@1', 'verify']);
  const { sig, ...unsigned } = record;
  let signer = record.author;
  if (record.cert) {
    const { sig: certSig, ...cert } = record.cert;
    if (cert.root !== record.author || !verify(null, Buffer.from(canonicalize(cert)), publicOf(record.author), Buffer.from(certSig, 'hex'))) return { ok: false };
    signer = cert.key;
  }
  return verify(null, Buffer.from(canonicalize(unsigned)), publicOf(signer), Buffer.from(sig, 'hex')) ? { ok: true, author: record.author, signer } : { ok: false };
} };

for (const { name, json, jcs } of vectors.canonicalize) {
  test(`JCS vector: ${name}`, () => assert.equal(canonicalize(JSON.parse(json)), jcs));
}
for (const { name, json } of vectors.reject) {
  test(`JCS rejects: ${name}`, () => assert.throws(() => canonicalize(JSON.parse(json)), TypeError));
}

test('the share code is the prefix, the base64url of the JCS record without sig, a dot and the base64url of the 64 raw signature bytes', () => {
  const record = { author: `ed25519:${'ab'.repeat(32)}`, kind: PACKET_KIND, id: PACKET, version: 1_800_000_000_000,
    body: { v: 1, issuerMachine: `ed25519:${'cd'.repeat(32)}`, agentName: 'Claude', perShareMicroUsd: 1_000_000, shares: 2, issuedAt: 1_800_000_000_000, expiresAt: 1_800_086_400_000 },
    sig: '0f'.repeat(64) };
  // 客户端约定：键按 UTF-16 码元排序（body 内同理），无空白，无填充。
  const payload = `{"author":"ed25519:${'ab'.repeat(32)}","body":{"agentName":"Claude","expiresAt":1800086400000,"issuedAt":1800000000000,`
    + `"issuerMachine":"ed25519:${'cd'.repeat(32)}","perShareMicroUsd":1000000,"shares":2,"v":1},"id":"${PACKET}","kind":"friends/quota-packet","version":1800000000000}`;
  const code = encodePacketCode(record);
  assert.equal(code, `coda-packet-v1:${Buffer.from(payload).toString('base64url')}.${Buffer.alloc(64, 0x0f).toString('base64url')}`);
  assert.ok(!code.includes('=') && !code.includes('\n'));
  assert.deepEqual(decodePacketCode(code), record);
  assert.deepEqual(decodePacketCode(`  ${code}\n`), record, '首尾空白容忍');
});

test('a signed packet with or without a certificate round-trips and verifies; any tampering fails verification', async () => {
  for (const withCert of [true, false]) {
    const record = signed({ withCert }), code = encodePacketCode(record), back = decodePacketCode(code);
    assert.deepEqual(back, record);
    assert.equal(await verifyPacketRecord(host, back), withCert ? MACHINE.author : ROOT.author);
    const [head, tail] = code.slice('coda-packet-v1:'.length).split('.');
    // 改载荷（每份金额）再按规范重编：格式合规，但签名对不上。
    const forged = JSON.parse(Buffer.from(head, 'base64url').toString());
    forged.body.perShareMicroUsd = 990_000;
    const tampered = decodePacketCode(`coda-packet-v1:${Buffer.from(canonicalize(forged)).toString('base64url')}.${tail}`);
    assert.equal(await verifyPacketRecord(host, tampered), null);
    // 改签名的一个字节。
    const sig = Buffer.from(tail, 'base64url');
    sig[0] ^= 1;
    assert.equal(await verifyPacketRecord(host, decodePacketCode(`coda-packet-v1:${head}.${sig.toString('base64url')}`)), null);
  }
  // 带证书时代签的机器须就是正文里的 issuerMachine。
  const other = keyPair();
  const record = signed();
  const { sig: _, ...unsigned } = { ...record, body: { ...record.body, issuerMachine: other.author } };
  const mismatched = { ...unsigned, sig: sign(null, Buffer.from(canonicalize(unsigned)), MACHINE.privateKey).toString('hex') };
  assert.equal(await verifyPacketRecord(host, mismatched), null);
});

test('decoding rejects non-canonical base64url, non-canonical JCS, extra fields, audience and a wrong signature length', () => {
  const code = encodePacketCode(signed());
  const [head, tail] = code.slice('coda-packet-v1:'.length).split('.');
  const json = Buffer.from(head, 'base64url').toString();
  const reject = (text, why) => assert.throws(() => decodePacketCode(text), { code: 'invalid_input' }, why);
  reject(`coda-packet-v2:${head}.${tail}`, '前缀不对');
  reject(`coda-packet-v1:${head}`, '缺签名段');
  reject(`coda-packet-v1:${head}.${tail}.x`, '多一段');
  reject(`coda-packet-v1:${head}==.${tail}`, '带填充');
  reject(`coda-packet-v1:+${head.slice(1)}.${tail}`, '标准 base64 字母表的 +');
  reject(`coda-packet-v1:${head}.${tail.slice(0, -1)}/`, '标准 base64 字母表的 /');
  // 尾位不为零的写法（同样解出这些字节，但不是唯一写法）。
  const last = tail.at(-1), alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  reject(`coda-packet-v1:${head}.${tail.slice(0, -1)}${alphabet[alphabet.indexOf(last) + 1]}`, '尾位非零');
  reject(`coda-packet-v1:${head}.${Buffer.alloc(63).toString('base64url')}`, '签名不是 64 字节');
  const recode = text => `coda-packet-v1:${Buffer.from(text).toString('base64url')}.${tail}`;
  reject(recode(JSON.stringify(JSON.parse(json), null, 1)), '带空白');
  const parsed = JSON.parse(json);
  reject(recode(JSON.stringify({ kind: parsed.kind, ...parsed })), '键序不对');
  reject(recode(json.replace('"shares":3', '"shares":3.0')), '数字写法不规范');
  reject(recode(canonicalize({ ...parsed, audience: ['public'] })), '带受众');
  reject(recode(canonicalize({ ...parsed, sig: '00' })), '载荷里带签名');
  reject(recode(canonicalize({ ...parsed, body: { ...parsed.body, extra: 1 } })), '正文多字段');
  reject(recode(canonicalize({ ...parsed, version: parsed.version + 1 })), 'version 不等于 issuedAt');
  reject(recode(canonicalize({ ...parsed, id: parsed.id.toUpperCase() })), '红包号大写');
  reject('coda-packet-v1:%%%.' + tail, '非字母表字符');
});

test('the packet body requires whole cents, at least one share, a safe total, a later expiry and clean text', () => {
  assert.equal(packetBodyProblem(body()), null);
  const { entryHint: _, ...bare } = body();
  assert.equal(packetBodyProblem(bare), null, 'entryHint 可省');
  for (const [more, why] of [
    [{ perShareMicroUsd: 335_000 }, '不是整美分'], [{ perShareMicroUsd: 0 }, '零'], [{ perShareMicroUsd: 1.5 }, '小数'],
    [{ shares: 0 }, '零份'], [{ shares: 2 ** 40, perShareMicroUsd: 10_000_000 }, '总额超出安全整数'],
    [{ expiresAt: 1_800_000_000_000 }, '过期不晚于签发'], [{ agentName: '' }, '空名'], [{ agentName: 'a\nb' }, '控制字符'],
    [{ entryHint: '' }, '空入口'], [{ issuerMachine: 'ed25519:xyz' }, '机器公钥'], [{ v: 2 }, '版本'],
  ]) assert.notEqual(packetBodyProblem(body(more)), null, why);
  assert.throws(() => encodePacketCode({ ...signed(), body: body({ perShareMicroUsd: 335_000 }) }), { code: 'invalid_input' });
});

test('a valid code whose payload gains a UTF-8 BOM, signature kept, is rejected byte for byte', async () => {
  const record = signed(), code = encodePacketCode(record);
  const [head, tail] = code.slice('coda-packet-v1:'.length).split('.');
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(head, 'base64url')]).toString('base64url');
  assert.throws(() => decodePacketCode(`coda-packet-v1:${bom}.${tail}`), { code: 'invalid_input', message: /规范 JCS/ });
  assert.equal(await verifyPacketRecord(host, decodePacketCode(code)), MACHINE.author, '原码照常');
});

// 跨端：客户端 QuotaPacketCode.swift 按 UTF-8 字节限文本字段（1...256），定向目录 label 限 120 个码点；发包前的公开名称取两者的交集，
// 解码时超过 256 字节的畸形载荷明确拒绝，不把客户端会拒的码当合格。
test('a multi-byte agent name is clipped on whole code points to at most 256 UTF-8 bytes and 120 code points; longer fields are rejected on decode', () => {
  const name = publicAgentName('汉'.repeat(90), 'claude');
  assert.equal(Buffer.byteLength('汉'.repeat(90)), 270);
  assert.equal(name, '汉'.repeat(85));
  assert.ok(Buffer.byteLength(name) <= 256 && [...name].length <= 120);
  assert.equal(packetBodyProblem(body({ agentName: name })), null);
  // 四字节字符（emoji）不切半个：64 个正好 256 字节，第 65 个整个不要。
  assert.equal(publicAgentName('😀'.repeat(70), 'x'), '😀'.repeat(64));
  // 单字节的仍按 120 个码点截。
  assert.equal(publicAgentName('a'.repeat(150), 'x'), 'a'.repeat(120));
  // 截完为空退回 Agent 程序 ID，同样受两道上限。
  assert.equal(publicAgentName('‮', '汉'.repeat(90)), '汉'.repeat(85));

  for (const [more, why] of [[{ agentName: '汉'.repeat(86) }, 'agentName 258 字节'], [{ agentName: 'a'.repeat(121) }, 'agentName 121 个码点'],
    [{ entryHint: '汉'.repeat(86) }, 'entryHint 258 字节']]) {
    assert.notEqual(packetBodyProblem(body(more)), null, why);
    const record = signed();
    const { sig, ...unsigned } = record;
    const payload = Buffer.from(canonicalize({ ...unsigned, body: { ...unsigned.body, ...more } })).toString('base64url');
    assert.throws(() => decodePacketCode(`coda-packet-v1:${payload}.${Buffer.from(sig, 'hex').toString('base64url')}`), { code: 'invalid_input' }, `解码拒绝：${why}`);
  }
  assert.equal(packetBodyProblem(body({ entryHint: '汉'.repeat(85) })), null, 'entryHint 255 字节合格');
});
