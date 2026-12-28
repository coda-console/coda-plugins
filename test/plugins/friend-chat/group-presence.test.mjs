import assert from 'node:assert/strict';
import { test } from 'node:test';
import { electPublisher } from '../../../plugins/friend-chat/lib/group-presence.mjs';

for (const [rule, candidates, owner] of [
  ['无人在线时不发布', [], null],
  ['尚无人发布时选 ID 最小的', [['b', 0], ['a', 0]], 'a'],
  ['有在发布的取最晚开始的', [['a', 5], ['b', 9], ['c', 0]], 'b'],
  ['开始时间相同按 ID 决胜', [['b', 9], ['a', 9]], 'a'],
]) {
  test(`发布者：${rule}`, () => {
    assert.equal(electPublisher(candidates.map(([owner, since]) => ({ owner, since })))?.owner ?? null, owner);
  });
}
