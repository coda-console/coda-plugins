import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_ATTACHMENT_BYTES, attachmentContent, attachmentParts, changeOf, cleanAttachments, outgoingParts } from '../../../plugins/friend-chat/lib/envelope.mjs';

const attachment = extra => ({ type: 'image', name: 'IMG_0412.jpg', size: 3145728, sha256: 'a'.repeat(64), ...extra });
const invalid = { code: 'invalid_input', effects: 'none' };

test('要发的片段：默认一段文字；不合规的整条拒绝，给出的是去掉多余键的副本', () => {
  assert.deepEqual(outgoingParts('你好'), [{ type: 'text', text: '你好' }]);
  const dirty = [{ type: 'text', text: 'a', evil: { deep: 1 } }];
  assert.deepEqual(outgoingParts('a', dirty), [{ type: 'text', text: 'a' }]);
  assert.notEqual(outgoingParts('a', dirty)[0], dirty[0]);
  for (const parts of ['x', [{ type: 'bogus' }], [null], [{ type: 'text', text: 5 }], [{ type: 'text', text: 'a\ud800' }]]) assert.throws(() => outgoingParts('x', parts), invalid, JSON.stringify(parts));
});

test('变更：只认撤回与六个表情的回应，去掉多余键；目标、取消的写法不对的为 null', () => {
  assert.deepEqual(changeOf({ message: 'm', change: 'recall', value: 'x', extra: 1 }), { message: 'm', change: 'recall' });
  assert.deepEqual(changeOf({ message: 'm', change: 'reaction', value: '👍', remove: true }), { message: 'm', change: 'reaction', value: '👍', remove: true });
  assert.ok(changeOf({ message: '😀'.repeat(2048), change: 'recall' }), '按 Unicode 码点计');
  for (const about of [null, 'x', { change: 'recall' }, { message: '', change: 'recall' }, { message: 5, change: 'recall' }, { message: '😀'.repeat(2049), change: 'recall' }, { message: 'a\ud800', change: 'recall' },
    { message: 'm', change: 'edit', value: '改后' }, { message: 'm', change: 'pin' }, { message: 'm', change: 'reaction', value: '🎉' }, { message: 'm', change: 'reaction', value: '👍', remove: false }]) {
    assert.equal(changeOf(about), null, JSON.stringify(about)?.slice(0, 80));
  }
});

test('附件描述：正文原样带 App 写的代写文字，另带附言片段与描述；写法不对的整条拒绝', () => {
  const said = '[图片] IMG_0412.jpg\n[语音] 12″\n  App 怎么写就怎么签\n给你\n看';
  const list = [attachment({ mime: 'image/jpeg', width: 4032, height: 3024, thumb: 'AAAA', preview: { sha256: 'b'.repeat(64), size: 1000, mime: 'image/jpeg' } }),
    attachment({ type: 'audio', name: 'voice.m4a', duration: 12.4 }), attachment({ type: 'audio', name: 'v' }), attachment({ type: 'video', name: '一\n二.mp4', duration: 3 }), attachment({ type: 'file', name: 'a.pdf' })];
  assert.deepEqual(attachmentContent({ text: said, caption: '给你\n看', attachments: list }), { text: said, parts: [{ type: 'text', text: '给你\n看' }], attachments: list });
  // 没有附言就不写 parts。
  assert.deepEqual(attachmentContent({ text: '[图片] a.jpg', attachments: [attachment()] }), { text: '[图片] a.jpg', attachments: [attachment()] });
  for (const patch of [{ attachments: [] }, { attachments: Array(10).fill(attachment()) }, { attachments: [attachment({ size: MAX_ATTACHMENT_BYTES + 1 })] },
    { text: undefined }, { text: '' }, { text: 'a\ud800' }, { caption: '' }, { caption: 'a\ud800' }]) {
    assert.throws(() => attachmentContent({ text: '[图片] a.jpg', attachments: [attachment()], ...patch }), invalid, JSON.stringify(patch).slice(0, 80));
  }
});

test('附件描述：收到的逐项校验，不合规的那个丢掉；至多取 9 个；长度按 Unicode 码点计', () => {
  const good = attachment({ size: MAX_ATTACHMENT_BYTES }), emoji = n => '😀'.repeat(n);
  const bad = [null, 'x', attachment({ type: 'text' }), attachment({ name: '' }), attachment({ name: 'x'.repeat(1025) }), attachment({ name: 'a\ud800' }), attachment({ size: 0 }), attachment({ size: 1.5 }),
    attachment({ size: MAX_ATTACHMENT_BYTES + 1 }), attachment({ sha256: 'A'.repeat(64) }), attachment({ sha256: undefined }), attachment({ sha256: ['a'.repeat(64)] }), attachment({ width: 0 }), attachment({ height: '3' }),
    attachment({ duration: -1 }), attachment({ duration: null }), attachment({ thumb: 'x'.repeat(8193) }), attachment({ mime: 5 }), attachment({ mime: emoji(256) }), attachment({ name: emoji(1025) }),
    attachment({ preview: null }), attachment({ preview: { sha256: 'b'.repeat(64), size: 2 * 1024 * 1024 + 1 } }), attachment({ preview: { size: 5 } })];
  for (const one of bad) assert.deepEqual(cleanAttachments([one, good]), [good], JSON.stringify(one)?.slice(0, 80));
  assert.deepEqual(cleanAttachments([{ ...good, path: '/etc/passwd' }]), [good]);
  assert.equal(cleanAttachments(Array(12).fill(good)).length, 9);
  assert.equal(cleanAttachments([attachment({ name: emoji(1024) }), attachment({ mime: emoji(255) }), attachment({ thumb: emoji(8192) })]).length, 3);
  for (const attachments of ['x', {}, null, undefined]) assert.deepEqual(cleanAttachments(attachments), []);
});

test('读给 App 的片段：附言在前，媒体带指针；附言以外的片段不给', () => {
  const pointer = ({ sha256, size, mime }) => ({ path: sha256[0], size, ...(mime ? { mime } : {}) }), preview = { sha256: 'b'.repeat(64), size: 5, mime: 'image/jpeg' };
  assert.deepEqual(attachmentParts([{ type: 'text', text: '看' }, { type: 'text', text: '' }, { type: 'sticker' }, null], [attachment({ size: 9, width: 4, preview })], pointer),
    [{ type: 'text', text: '看' }, { type: 'image', name: 'IMG_0412.jpg', size: 9, width: 4, blob: { path: 'a', size: 9 }, preview: { path: 'b', size: 5, mime: 'image/jpeg' } }]);
});

test('附件描述：缩略图合计超过 36 KiB 时从大的开始去掉，描述本身不丢', () => {
  const sizes = [8192, 1000, 8000, 7000, 8100, 6000, 5000], list = sizes.map(n => attachment({ thumb: 'x'.repeat(n) }));
  const { attachments } = attachmentContent({ text: '[图片] a.jpg', attachments: list });
  assert.deepEqual(attachments.map(one => one.thumb?.length), [undefined, 1000, 8000, 7000, 8100, 6000, 5000]);
  assert.equal(list[0].thumb.length, 8192);
  // 文字很长、正文放不下时同样让出缩略图。
  const tight = attachmentContent({ text: 'x'.repeat(40000), attachments: list });
  assert.equal(tight.attachments.length, 7);
  assert.ok(Buffer.byteLength(JSON.stringify(tight)) <= 59 * 1024);
});
