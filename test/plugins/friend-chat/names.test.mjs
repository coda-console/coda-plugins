import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accordView } from '../../../plugins/friend-chat/lib/group-accord.mjs';
import { displayNames } from '../../../plugins/friend-chat/lib/names.mjs';
import { NO_NAME, SAKURA, XS_A, XS_B, ZYV } from '../../helpers/accord-keys.mjs';
import { key } from './group-fixtures.mjs';

const ME = key(1);
const group = more => ({ active: true, history: false, members: [], speakers: [], neighbors: {}, ...more });
const named = ({ self = ME, friends = [], blocked = [], groups = [], invites = [] }) =>
  displayNames({ view: accordView({ status: { certificate: { root: self }, friends, blocked } }), groups, invites });

// XS_A 总是好友；XS_B 与他同昵称、末 4 位尾号相同，只从一处来。
for (const [from, source] of Object.entries({
  本人: { self: XS_B },
  好友: { friends: [{ author: XS_B }] },
  拉黑名单: { blocked: [{ author: XS_B, since: 1 }] },
  待处理邀请的邀请人: { invites: [{ from: { author: XS_B } }] },
  群成员: { groups: [group({ members: [{ author: XS_B }] })] },
  历史发言者: { groups: [group({ speakers: [XS_B] })] },
  邻居里出现的人: { groups: [group({ neighbors: { [ME]: [XS_B] } })] },
  已退出但有历史的群: { groups: [group({ active: false, history: true, members: [{ author: XS_B }] })] },
})) test(`展示名：${from}也在名单里，撞号的两人都向左加位`, () => {
  const names = named({ ...source, friends: [{ author: XS_A }, ...source.friends ?? []] });
  assert.deepEqual([names.get(XS_A), names.get(XS_B)], ['xs #04084', 'xs #14084']);
});

test('展示名：已退出又没有历史的群不算', () => {
  const names = named({ friends: [{ author: XS_A }], groups: [group({ active: false, members: [{ author: XS_B }], speakers: [XS_B] })] });
  assert.deepEqual([names.get(XS_A), names.has(XS_B)], ['xs #4084', false]);
});

test('展示名：`昵称 #尾号`，解不出昵称给 8 位短码；同一个人多条通道只算一位，没有绑定作者的通道不算', () => {
  const names = named({ friends: [SAKURA, ZYV, SAKURA, NO_NAME, null].map(author => ({ author })) });
  assert.deepEqual([SAKURA, ZYV, NO_NAME].map(author => names.get(author)), ['sakura #8283', 'zyv #4103', 'ffffffff']);
  assert.equal(names.size, 4);
});
