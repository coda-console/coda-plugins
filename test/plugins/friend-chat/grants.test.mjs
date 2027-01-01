import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hasSendGrant, saveSendGrant } from '../../../plugins/friend-chat/lib/grants.mjs';

const base = { threadId: 't1', recordId: 'r1', senderId: 'ed25519:' + 'a'.repeat(64), recipientIds: ['b', 'c'].map(one => 'ed25519:' + one.repeat(64)).join(',') };

async function dir(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'friend-chat-grants-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  return stateDir;
}

test('授权：文件不存在为空；保存后同会话同记录同身份命中，换会话、换记录、换发件人、收件人多一人或少一人都不命中', async t => {
  const stateDir = await dir(t);
  assert.equal(await hasSendGrant(stateDir, base), false);
  await saveSendGrant(stateDir, { ...base, now: 1 });
  assert.equal(await hasSendGrant(stateDir, base), true);
  for (const patch of [{ threadId: 't2' }, { recordId: 'r2' }, { senderId: 'ed25519:' + 'c'.repeat(64) },
    { recipientIds: `${base.recipientIds},ed25519:${'d'.repeat(64)}` }, { recipientIds: base.recipientIds.split(',')[0] }, { recipientIds: '' }]) {
    assert.equal(await hasSendGrant(stateDir, { ...base, ...patch }), false, JSON.stringify(patch));
  }
  // 同键再授权是换新的，不重复；落盘不留临时文件。
  const other = { ...base, recipientIds: '' };
  await saveSendGrant(stateDir, { ...other, now: 2 });
  assert.equal(await hasSendGrant(stateDir, base), false);
  assert.equal(await hasSendGrant(stateDir, other), true);
  assert.equal(JSON.parse(await readFile(join(stateDir, 'agent-send-grants.json'), 'utf8')).grants.length, 1);
  assert.deepEqual(await readdir(stateDir), ['agent-send-grants.json']);
});

test('授权：文件损坏、形状不对或旧版按对端记的条目当作没有，且能重新写入', async t => {
  const stateDir = await dir(t);
  for (const content of ['{坏', '[]', '{"grants":5}', '{"grants":[null,{"threadId":"t1"}]}',
    JSON.stringify({ grants: [{ threadId: base.threadId, recordId: base.recordId, senderId: base.senderId, peerId: base.recipientIds, grantedAt: 1 }] })]) {
    await writeFile(join(stateDir, 'agent-send-grants.json'), content);
    assert.equal(await hasSendGrant(stateDir, base), false, content);
  }
  await saveSendGrant(stateDir, { ...base, now: 1 });
  assert.equal(await hasSendGrant(stateDir, base), true);
});

test('授权：只留最近 500 条（按 grantedAt）', async t => {
  const stateDir = await dir(t);
  for (let i = 0; i < 502; i++) await saveSendGrant(stateDir, { ...base, recordId: `r${i}`, now: i });
  const { grants } = JSON.parse(await readFile(join(stateDir, 'agent-send-grants.json'), 'utf8'));
  assert.equal(grants.length, 500);
  assert.equal(await hasSendGrant(stateDir, { ...base, recordId: 'r0' }), false);
  assert.equal(await hasSendGrant(stateDir, { ...base, recordId: 'r1' }), false);
  assert.equal(await hasSendGrant(stateDir, { ...base, recordId: 'r2' }), true);
  assert.equal(await hasSendGrant(stateDir, { ...base, recordId: 'r501' }), true);
});
