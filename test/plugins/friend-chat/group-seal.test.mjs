import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  REQUEST_KIND, decodeBase64Url, encodeBase64Url, generateX25519KeyPair,
  openFriendInviteEnvelope, openFriendRequest, publicKeyOf, sealFriendInviteEnvelope, sealFriendRequest, validateFriendInviteRequestRecord,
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

const CONTEXT = inbox => ({ group: GROUP, termHash: 'a'.repeat(64), requester: KA, target: KB, requestId: 'aaaaaaaa-2222-4333-8444-555555555555', inboxPublicKey: inbox.publicKey });
const requestRecord = (overrides = {}) => ({
  author: KA, kind: REQUEST_KIND, id: 'aaaaaaaa-2222-4333-8444-555555555555', version: 1_700_000_000_000, sig: 'sig', cert: { key: MA, from: 1_699_999_000_000, until: 1_700_086_400_000 },
  body: { v: 1, issuerAuthor: KB, issuerMachineKey: KC, recipientPublicKey: generateX25519KeyPair().publicKey, expires: 1_700_000_000_000 + 3_600_000 }, ...overrides,
});

test('好友邀请封套与 Swift 使用相同的密文和认证标签', () => {
  const envelope = sealFriendInviteEnvelope({}, VECTOR_HEADER, FIXED);
  assert.deepEqual([envelope.ciphertext, envelope.tag], ['t1M', 'yhoFZn3rojp0RXirKddi0Q']);
});

const flip = text => {
  const bytes = decodeBase64Url(text);
  bytes[0] ^= 1;
  return encodeBase64Url(bytes);
};

const recipient = generateX25519KeyPair();
const header = { ...VECTOR_HEADER, recipientPublicKey: recipient.publicKey };
const envelope = sealFriendInviteEnvelope(INVITE, header);
for (const [name, input, privateKey, expected] of [
  ['往返', envelope, recipient.privateKey, INVITE],
  ['篡改签发机', { ...envelope, header: { ...envelope.header, issuerMachine: 'other' } }, recipient.privateKey],
  ['篡改密文', { ...envelope, ciphertext: flip(envelope.ciphertext) }, recipient.privateKey],
  ['篡改标签', { ...envelope, tag: flip(envelope.tag) }, recipient.privateKey],
  ['收件私钥不符', envelope, BOB],
  ['跨空间的明文', sealFriendInviteEnvelope({ ...INVITE, scope: 'coda-space/other' }, header), recipient.privateKey],
  ['非规范 base64url', { ...envelope, tag: `${envelope.tag}=` }, recipient.privateKey],
]) {
  test(`好友邀请：${name}`, () => {
    const open = () => openFriendInviteEnvelope(input, privateKey);
    if (expected) assert.deepEqual(open(), expected);
    else assert.throws(open, { code: 'invalid_input' });
  });
}

const inbox = generateX25519KeyPair(), context = CONTEXT(inbox), record = requestRecord();
const sealed = sealFriendRequest(record, context);
for (const [name, changes] of [
  ['往返', null],
  ['跨群', { group: 'grp:'.padEnd(36, '0') }],
  ['跨任期', { termHash: 'b'.repeat(64) }],
  ['换申请人', { requester: KC }],
  ['换目标', { target: KC }],
  ['换申请 ID', { requestId: 'aaaaaaaa-2222-4333-8444-666666666666' }],
  ['换收件公钥', { inboxPublicKey: recipient.publicKey }],
]) {
  test(`密封好友申请：${name}`, () => {
    if (changes) assert.throws(() => openFriendRequest(sealed, { ...context, ...changes }, inbox.privateKey), { code: 'invalid_input' });
    else assert.deepEqual(openFriendRequest(sealed, context, inbox.privateKey), record);
  });
}

test('好友申请原件在有效期内可用，到期拒收', () => {
  assert.equal(validateFriendInviteRequestRecord(record, { now: record.version + 1000 }).requestId, record.id);
  assert.throws(() => validateFriendInviteRequestRecord(record, { now: record.body.expires }), { code: 'forbidden' });
});

const skew = 5 * 60_000, now = record.version + skew + 1;
for (const [reason, changes, code] of [
  ['代签证书已过期', { cert: { ...record.cert, until: now - skew - 1 } }, 'forbidden'],
  ['代签证书未生效', { cert: { ...record.cert, from: now + skew + 1 } }, 'forbidden'],
  ['有效期超过一天', { body: { ...record.body, expires: record.version + 86_400_001 } }, 'invalid_input'],
  ['签名超前超过五分钟', { version: now + skew + 1 }, 'invalid_input'],
]) {
  test(`好友申请原件拒收：${reason}`, () => {
    assert.throws(() => validateFriendInviteRequestRecord({ ...record, ...changes }, { now }), { code });
  });
}
