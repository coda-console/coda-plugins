import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identityTitles } from '@coda-console/protocol/accord';
import { SESSION_PROTOCOL } from '@coda-console/protocol/protocol';
import { groupTitle } from '../../../plugins/friend-chat/lib/group-title.mjs';
import { XS_A, XS_B, SAKURA, titleOf } from '../../helpers/accord-keys.mjs';
import { key } from './group-fixtures.mjs';

const ME = key(1), names = authors => identityTitles([ME, ...authors]);
const titled = (title, authors, self = ME) => groupTitle({ title, members: [ME, ...authors].map(author => ({ author })) }, self, names(authors));

for (const [what, title, authors, expected] of [
  ['有群名用群名', '小组', [SAKURA], '小组'],
  ['没有群名，用别的成员的展示名', null, [SAKURA], titleOf(SAKURA)],
  ['几位成员按个人公钥排序，名字撞号的加位', null, [XS_B, SAKURA, XS_A], `${titleOf(SAKURA)}、xs #04084、xs #14084`],
  ['没有其他成员', null, [], '群聊'],
]) test(`展示标题：${what}`, () => assert.equal(titled(title, authors), expected));

test('展示标题：超过协议上限时少列几位，写明还有几人', () => {
  const max = SESSION_PROTOCOL.spec.properties.title.maxLength, authors = Array.from({ length: 60 }, (_, i) => key(i + 2)), all = authors.map(author => names(authors).get(author));
  const [, listed, rest] = /^(.*)，还有 (\d+) 人$/.exec(titled(null, authors)), shown = listed.split('、');
  assert.deepEqual(shown, all.slice(0, shown.length));
  assert.equal(shown.length + Number(rest), authors.length);
  assert.ok(titled(null, authors).length <= max && `${[...shown, all[shown.length]].join('、')}，还有 ${rest - 1} 人`.length > max, '放得下几位就列几位');
});
