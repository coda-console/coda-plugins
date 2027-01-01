import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPlainText, eventHash, eventId, groupEventProblem, MAX_TEXT_BYTES, neighborsProblem, qualification } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { generateX25519KeyPair, sealFriendInviteEnvelope, sealFriendRequest } from '../../../plugins/friend-chat/lib/group-seal.mjs';
import { GROUP, KA, KB, KC, MA, MB, NONCE, T0, actor, chain } from './group-fixtures.mjs';

const a = actor(KA, MA), b = actor(KB, MB);
const created = a.sign('create', { nonce: NONCE, title: '小组' });
const admit = a.sign('admit', { invitee: KB });
b.sign('join', { admitHash: eventHash(admit) });
const text = a.draft('text', { text: '正文' });
const changeBody = (event, fields) => {
  const record = { ...event, body: { ...event.body, ...fields } };
  return { ...record, id: eventId(record) };
};

test('同一份事件换证书或字段顺序仍指向同一记录，改正文或签名时间则不行', () => {
  const reordered = Object.fromEntries(Object.entries(text.body).reverse());
  assert.equal(eventId({ ...text, body: reordered, sig: '另签', cert: { key: MB } }), text.id);
  assert.notEqual(eventId({ ...text, version: text.version + 1 }), text.id);
  assert.notEqual(eventId(changeBody(text, { text: '改了正文' })), text.id);
});

test('checkPlainText 与群消息正文同一条规则：非空、合法 UTF-8、至多 16 KiB（按字节）', () => {
  const most = '字'.repeat(Math.floor(MAX_TEXT_BYTES / 3)) + 'a'.repeat(MAX_TEXT_BYTES % 3);
  for (const [value, ok] of [['你好', true], [most, true], [most + 'a', false], ['', false], [undefined, false], [5, false], ['a\ud800', false]]) {
    assert.equal(groupEventProblem(changeBody(text, { text: value }), GROUP), ok ? null : '正文不合法');
    if (ok) checkPlainText(value);
    else assert.throws(() => checkPlainText(value), { code: 'invalid_input', effects: 'none' });
  }
});

const requestId = 'aaaaaaaa-2222-4333-8444-555555555555';
const inbox = generateX25519KeyPair();
const expires = T0 + 86_400_000;
const scope = 'coda-tailnet/https://test.invalid';
const sealedRequest = sealFriendRequest({ id: requestId, author: b.author }, {
  group: GROUP, termHash: b.term, requester: KB, target: KA, requestId, inboxPublicKey: inbox.publicKey,
});
const request = b.draft('friend-request', { to: KA, toMachineKey: MA, requestId, expires, sealedRequest });
const envelope = sealFriendInviteEnvelope({ control: 'https://control.invalid', authKey: 'k', scope, peerNode: 'n', bindingToken: 't' }, {
  requestId, expectedAuthor: KB, issuerAuthor: KA, issuerMachine: 'machine-1', scope, expires, recipientPublicKey: inbox.publicKey,
});
const invite = a.draft('friend-invite', { to: KB, requestId, expires, envelope });

for (const [name, record, reason] of [
  ['建群', created, null],
  ['建群不写群名', a.draft('create', { nonce: NONCE }), null],
  ['发言', text, null],
  ['好友申请', request, null],
  ['好友邀请', invite, null],
  ['旧版事件', changeBody(text, { v: 1 }), '不支持的事件版本'],
  ['跨群重放', changeBody(text, { group: `grp:${'0'.repeat(32)}` }), '事件不属于本群'],
  ['未知类型', changeBody(text, { type: 'nope' }), '未知的事件类型'],
  ['非整数签名时间', { ...text, version: 1.5 }, '签名时间不合法'],
  ['正文与 ID 不符', { ...text, body: { ...text.body, text: '被改过' } }, '记录 ID 与内容哈希不符'],
  ['未指明任期', changeBody(text, { termHash: '' }), 'termHash 不合法'],
  ['正文超长', changeBody(text, { text: 'a'.repeat(16 * 1024 + 1) }), '正文不合法'],
  ['非法群名', changeBody(created, { title: '' }), '群名不合法'],
  ['改名不写群名', a.draft('profile'), '群名不合法'],
  ['自邀', changeBody(admit, { invitee: KA }), '不能邀请自己'],
  ['入群缺引用', b.draft('join', { admitHash: '' }), 'admitHash 不合法'],
  ['退群缺引用', b.draft('leave', { entryHash: '' }), 'entryHash 不合法'],
  ['好友申请夹带字段', changeBody(request, { text: '不应出现' }), 'friend-request 的字段不合规'],
  ['好友申请指向自己', changeBody(request, { to: KB }), 'friend-request 的 to 或 toMachineKey 不合法'],
  ['非规范申请 ID', changeBody(request, { requestId: requestId.toUpperCase() }), 'requestId 须为小写规范的 UUIDv4'],
  ['好友申请超过有效期', changeBody(request, { expires: expires + 86_400_000 }), 'friend-request 的 expires 不合法或超过 24 小时'],
  ['邀请封套与事件不符', changeBody(invite, { to: KC }), '邀请封套的 header 与事件不符'],
]) {
  test(`事件格式：${name}`, () => assert.equal(groupEventProblem(record, GROUP), reason));
}

for (const [name, record, valid] of [
  ['本机快照', b.neighbors([{ author: KA, machine: MA }]), true],
  ['记录 ID 指向别机', { ...b.neighbors([]), cert: { key: MA } }, false],
  ['重复邻居', b.neighbors([{ author: KA, machine: MA }, { author: KA, machine: MA }]), false],
  ['错误收件公钥', b.neighbors([], { inboxPublicKey: 'AAAA' }), false],
]) {
  test(`邻居格式：${name}`, () => assert.equal(neighborsProblem(record, GROUP) === null, valid));
}

test('群籍证明只带证明本人所需资格事件，发邀请时附上指定的 admit', () => {
  const { records, admitD } = chain();
  assert.deepEqual(qualification(records, KC), records.slice(0, 5));
  assert.deepEqual(qualification(records, KC, [eventHash(admitD)]), [...records.slice(0, 5), admitD]);
});
