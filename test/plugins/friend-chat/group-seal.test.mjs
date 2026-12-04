import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  INVITE_INFO, REQUEST_KIND, decodeBase64Url, deriveSealKey, encodeBase64Url, friendInviteEnvelopeProblem, generateX25519KeyPair, isX25519PublicKey,
  openFriendInviteEnvelope, openFriendRequest, publicKeyOf, sealFriendInviteEnvelope, sealFriendRequest, sealedRequestProblem, validateFriendInviteRequestRecord,
} from '../../../plugins/friend-chat/lib/group-seal.mjs';
import { GROUP, KA, KB, KC, MA } from './group-fixtures.mjs';

const b64 = hex => Buffer.from(hex, 'hex').toString('base64url');
// RFC 7748 §6.1：Alice 作临时密钥（epk），Bob 作收件方。
const ALICE = b64('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
const BOB = b64('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
const VECTOR_HEADER = {
  requestId: '00000000-0000-4000-8000-000000000001', expectedAuthor: `ed25519:${'11'.repeat(32)}`, issuerAuthor: `ed25519:${'22'.repeat(32)}`,
  issuerMachine: '00000000-0000-4000-8000-000000000002', scope: 'coda-tailnet/https://test.invalid', expires: 1_700_000_000_000, recipientPublicKey: publicKeyOf(BOB),
};
const FIXED = { ephemeralPrivateKey: ALICE, salt: Buffer.alloc(32), nonce: Buffer.alloc(12) };
const INVITE = { control: 'https://control.invalid', authKey: 'tskey-auth-xyz', scope: 'coda-tailnet/https://test.invalid', peerNode: 'node-1', bindingToken: 'tok' };
// 一个 32 字节的低阶点（RFC 7748 讨论过的 order-8 点之一），协商出全零。
const LOW_ORDER = b64('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800');
const ZERO = encodeBase64Url(Buffer.alloc(32));

test('RFC 7748 固定向量：与主仓 Swift 逐字节一致（派生密钥、ciphertext、tag）', () => {
  assert.equal(Buffer.from(decodeBase64Url(publicKeyOf(ALICE))).toString('hex'), '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a');
  assert.equal(Buffer.from(decodeBase64Url(publicKeyOf(BOB))).toString('hex'), 'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f');
  const salt = Buffer.alloc(32);
  assert.equal(deriveSealKey(BOB, publicKeyOf(ALICE), salt, INVITE_INFO).toString('hex'), '2ce6c3a614ebf562cc94bd41a4eec55e85f7a8fe153b979cf2bb7a204af4900b');
  assert.equal(deriveSealKey(ALICE, publicKeyOf(BOB), salt, INVITE_INFO).toString('hex'), '2ce6c3a614ebf562cc94bd41a4eec55e85f7a8fe153b979cf2bb7a204af4900b');
  const envelope = sealFriendInviteEnvelope({}, VECTOR_HEADER, FIXED);
  assert.equal(envelope.ciphertext, 't1M');
  assert.equal(envelope.tag, 'yhoFZn3rojp0RXirKddi0Q');
  assert.deepEqual(envelope.header, { v: 1, ...VECTOR_HEADER, epk: publicKeyOf(ALICE), salt: encodeBase64Url(salt), nonce: encodeBase64Url(Buffer.alloc(12)) });
  assert.equal(friendInviteEnvelopeProblem(envelope), null);
  // 明文 {} 不是 5 键邀请：tag 验过之后照样拒。
  assert.throws(() => openFriendInviteEnvelope(envelope, BOB), { code: 'invalid_input', message: /control/ });
});

test('base64url：只认无填充规范写法，拒填充、非法字符与末字节冗余尾比特', () => {
  assert.deepEqual([...decodeBase64Url('AQID')], [1, 2, 3]);
  assert.deepEqual([...decodeBase64Url('_-8')], [0xff, 0xef]);
  assert.equal(decodeBase64Url('').length, 0);
  for (const bad of ['AQ==', 'AQ=', 'AQ+/', 'A Q', 'AR', 'AQJ', 'A', 7, null]) assert.equal(decodeBase64Url(bad), null, String(bad));
  assert.equal(decodeBase64Url('AQ').length, 1);
});

test('X25519 公钥：32 字节规范写法且协商不全零才算；生成的密钥对互相对得上', () => {
  const pair = generateX25519KeyPair();
  assert.equal(publicKeyOf(pair.privateKey), pair.publicKey);
  assert.ok(isX25519PublicKey(pair.publicKey));
  for (const bad of [ZERO, LOW_ORDER, pair.publicKey.slice(0, -1), `${pair.publicKey}=`, encodeBase64Url(Buffer.alloc(31, 9)), 42]) assert.equal(isX25519PublicKey(bad), false);
});

test('好友邀请：完整 5 键明文加解密往返；篡改 header、ciphertext、tag、错私钥、低阶点、非规范写法、scope 不符一律拒', () => {
  const recipient = generateX25519KeyPair(), header = { ...VECTOR_HEADER, recipientPublicKey: recipient.publicKey };
  const envelope = sealFriendInviteEnvelope(INVITE, header);
  assert.deepEqual(openFriendInviteEnvelope(envelope, recipient.privateKey), INVITE);
  const reject = (value, key = recipient.privateKey) => assert.throws(() => openFriendInviteEnvelope(value, key), { code: 'invalid_input' });
  const flip = text => { const bytes = decodeBase64Url(text); bytes[0] ^= 1; return encodeBase64Url(bytes); };
  for (const [field, value] of [['expires', header.expires + 1], ['scope', 'coda-tailnet/https://other.invalid'], ['issuerMachine', 'x'], ['salt', flip(envelope.header.salt)],
    ['nonce', flip(envelope.header.nonce)], ['epk', generateX25519KeyPair().publicKey], ['expectedAuthor', KA]]) reject({ ...envelope, header: { ...envelope.header, [field]: value } });
  reject({ ...envelope, ciphertext: flip(envelope.ciphertext) });
  reject({ ...envelope, tag: flip(envelope.tag) });
  reject(envelope, generateX25519KeyPair().privateKey);
  // 收件公钥：全零或低阶点在结构校验就拒；私钥导出的公钥与 header.recipientPublicKey 不符，在解密之前就拒。
  for (const bad of [ZERO, LOW_ORDER]) {
    const forged = { ...envelope, header: { ...envelope.header, recipientPublicKey: bad } };
    assert.match(friendInviteEnvelopeProblem(forged), /recipientPublicKey/);
    assert.throws(() => openFriendInviteEnvelope(forged, recipient.privateKey), { code: 'invalid_input', message: /recipientPublicKey/ });
  }
  const other = generateX25519KeyPair();
  assert.throws(() => openFriendInviteEnvelope(envelope, other.privateKey), { code: 'invalid_input', message: /收件私钥与封套的 recipientPublicKey 不符/ });
  assert.throws(() => openFriendInviteEnvelope({ ...envelope, header: { ...envelope.header, recipientPublicKey: other.publicKey } }, recipient.privateKey),
    { code: 'invalid_input', message: /收件私钥与封套的 recipientPublicKey 不符/ });
  reject({ ...envelope, header: { ...envelope.header, epk: ZERO } });
  reject({ ...envelope, header: { ...envelope.header, epk: LOW_ORDER } });
  // 形状：多键、少键、非规范 base64url、长度不对、v 不对、requestId 大写。
  reject({ ...envelope, extra: 1 });
  reject({ header: envelope.header, ciphertext: envelope.ciphertext });
  reject({ ...envelope, header: { ...envelope.header, extra: 1 } });
  reject({ ...envelope, header: { ...envelope.header, v: 2 } });
  reject({ ...envelope, header: { ...envelope.header, requestId: 'AAAAAAAA-0000-4000-8000-000000000001' } });
  reject({ ...envelope, header: { ...envelope.header, expires: 0 } });
  reject({ ...envelope, tag: `${envelope.tag}=` });
  reject({ ...envelope, tag: envelope.tag.slice(0, -2) });
  reject({ ...envelope, header: { ...envelope.header, nonce: encodeBase64Url(Buffer.alloc(16)) } });
  // 明文的 scope 与 header 不符：用同一 header 封一份 scope 不同的明文。
  reject(sealFriendInviteEnvelope({ ...INVITE, scope: 'coda-space/other' }, header));
  // 明文缺键、多键、空串。
  reject(sealFriendInviteEnvelope({ ...INVITE, peerNode: '' }, header));
  reject(sealFriendInviteEnvelope({ ...INVITE, extra: 'x' }, header));
});

const CONTEXT = inbox => ({ group: GROUP, termHash: 'a'.repeat(64), requester: KA, target: KB, requestId: 'aaaaaaaa-2222-4333-8444-555555555555', inboxPublicKey: inbox.publicKey });
const requestRecord = (overrides = {}) => ({
  author: KA, kind: REQUEST_KIND, id: 'aaaaaaaa-2222-4333-8444-555555555555', version: 1_700_000_000_000, sig: 'sig', cert: { key: MA, from: 1_699_999_000_000, until: 1_700_086_400_000 },
  body: { v: 1, issuerAuthor: KB, issuerMachineKey: KC, recipientPublicKey: generateX25519KeyPair().publicKey, expires: 1_700_000_000_000 + 3_600_000 }, ...overrides,
});

test('群内申请：sealed-request/v1 往返；跨群、跨任期、跨目标、跨 requestId、换收件公钥的 AAD 移植都拒', () => {
  const inbox = generateX25519KeyPair(), context = CONTEXT(inbox), record = requestRecord();
  const sealed = sealFriendRequest(record, context);
  assert.deepEqual(Object.keys(sealed).sort(), ['ciphertext', 'epk', 'nonce', 'salt', 'tag', 'v']);
  assert.equal(sealed.v, 1);
  assert.equal(sealedRequestProblem(sealed), null);
  assert.deepEqual(openFriendRequest(sealed, context, inbox.privateKey), record);
  const other = generateX25519KeyPair();
  for (const changed of [{ group: 'grp:'.padEnd(36, '0') }, { termHash: 'b'.repeat(64) }, { target: KC }, { requestId: 'aaaaaaaa-2222-4333-8444-666666666666' },
    { requester: KC }, { inboxPublicKey: other.publicKey }]) {
    assert.throws(() => openFriendRequest(sealed, { ...context, ...changed }, inbox.privateKey), { code: 'invalid_input' }, JSON.stringify(changed));
  }
  assert.throws(() => openFriendRequest(sealed, context, other.privateKey), { code: 'invalid_input' });
  // 用途串隔离：同样的密钥材料，邀请的 info 解不开申请。
  assert.notEqual(deriveSealKey(inbox.privateKey, sealed.epk, decodeBase64Url(sealed.salt), INVITE_INFO).toString('hex'),
    deriveSealKey(inbox.privateKey, sealed.epk, decodeBase64Url(sealed.salt), 'friend-chat/sealed-request/v1').toString('hex'));
  // 原件的 id 或作者与 context 不符：AAD 对得上也拒。
  assert.throws(() => openFriendRequest(sealFriendRequest(requestRecord({ author: KC }), context), context, inbox.privateKey), { code: 'invalid_input' });
  for (const bad of [{ ...sealed, v: 2 }, { ...sealed, extra: 1 }, { ...sealed, salt: sealed.salt.slice(1) }, { ...sealed, tag: `${sealed.tag}=` }]) {
    assert.notEqual(sealedRequestProblem(bad), null);
    assert.throws(() => openFriendRequest(bad, context, inbox.privateKey), { code: 'invalid_input' });
  }
});

test('validateFriendInviteRequestRecord：对齐主仓 FriendInviteRequest 的形状与时效', () => {
  const record = requestRecord(), now = record.version + 1000;
  assert.deepEqual(validateFriendInviteRequestRecord(record, { now }), {
    requestId: record.id, expectedAuthor: KA, issuerAuthor: KB, issuerMachineKey: KC, recipientPublicKey: record.body.recipientPublicKey, version: record.version, expires: record.body.expires,
  });
  const { cert, ...uncertified } = record;
  assert.ok(validateFriendInviteRequestRecord(uncertified, { now }));
  const invalid = [
    { kind: 'friends/friend-invite-request' }, { id: record.id.toUpperCase() }, { id: 'aaaaaaaa-2222-1333-8444-555555555555' }, { author: 'ed25519:zz' }, { sig: '' },
    { body: { ...record.body, extra: 1 } }, { body: { ...record.body, v: 2 } }, { body: { ...record.body, issuerAuthor: 'x' } }, { body: { ...record.body, issuerMachineKey: 'x' } },
    { body: { ...record.body, recipientPublicKey: ZERO } }, { body: { ...record.body, expires: 1.5 } },
    { body: { ...record.body, expires: record.version + 86_400_001 } }, { version: now + 300_001 },
  ];
  for (const change of invalid) assert.throws(() => validateFriendInviteRequestRecord({ ...record, ...change }, { now }), { code: 'invalid_input' }, JSON.stringify(change));
  assert.ok(validateFriendInviteRequestRecord({ ...record, body: { ...record.body, expires: record.version + 86_400_000 } }, { now }));
  assert.ok(validateFriendInviteRequestRecord({ ...record, version: now + 300_000, body: { ...record.body, expires: now + 400_000 } }, { now }));
  assert.throws(() => validateFriendInviteRequestRecord(record, { now: record.body.expires }), { code: 'forbidden' });
  assert.throws(() => validateFriendInviteRequestRecord({ ...record, cert: { ...cert, until: now - 300_001 } }, { now }), { code: 'forbidden' });
  assert.throws(() => validateFriendInviteRequestRecord({ ...record, cert: { ...cert, from: now + 300_001 } }, { now }), { code: 'forbidden' });
});
