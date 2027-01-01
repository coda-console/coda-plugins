import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accordView, personal, visitor } from '../../../plugins/friend-chat/lib/group-accord.mjs';
import { key } from './group-fixtures.mjs';

const ROOT = key(0x11), MACHINE = key(0x22), NO_IDENTITY = '请先在「设置 › 身份」绑定个人身份';
const entry = (certificate, author = ROOT) => ({ spec: { author }, status: { certificate } });

for (const [what, record, reason] of [
  ['个人证书有效、记录的作者就是个人根', entry({ root: ROOT, active: true }), null],
  ['还没有 Accord 记录', undefined, NO_IDENTITY],
  ['没绑个人身份', entry(null, MACHINE), NO_IDENTITY],
  ['证书过期或未生效', entry({ root: ROOT, active: false }), '本机签名证书已过期或未生效，打开客户端后自动续期'],
  ['当前以机器钥匙签名', entry({ root: ROOT, active: true }, MACHINE), '本机当前不是以个人身份签名，请先在「设置 › 身份」绑定个人身份'],
]) test(`能不能以个人身份签名：${what}`, () => {
  const { certified, reason: given } = accordView(record);
  assert.deepEqual([certified, given], [reason === null, reason]);
});

for (const [what, friend, expected] of [
  ['绑了个人身份的收', { author: ROOT, bindingAuthor: ROOT }, true],
  ['绑了个人身份、证书已过期的收', { author: null, bindingAuthor: ROOT }, true],
  ['只绑了机器钥匙的不收', { author: MACHINE, bindingAuthor: MACHINE }, false],
]) test(`谁的邀请可以收：${what}`, () => assert.equal(personal(visitor({ friend: { machine: MACHINE, ...friend } }, new Set())), expected));
