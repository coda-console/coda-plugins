import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CARRY_KIND, createCarry } from '../../../plugins/friend-chat/lib/group-carry.mjs';

const ROOT = 'root', OTHER = 'other', FAILING = `grp:${'a'.repeat(32)}`, HEALTHY = `grp:${'b'.repeat(32)}`;
const event = (group, n, author = ROOT) => ({ author, kind: 'friend-chat/group-event', id: `${group}/${n}`, version: n, body: { group, type: 'text' }, sig: 'sig' });

// 本人的搬运目录：新写的排在前面，按作者筛，每页至多 limit 条，cursor 是下一页的起点；queries 记每次读的 cursor。
function directory() {
  const records = [], queries = [];
  const coda = {
    async query(_, operation, { kind, author, limit, cursor }) {
      assert.equal(operation, 'records');
      assert.equal(kind, CARRY_KIND);
      queries.push(cursor);
      const mine = records.filter(record => record.author === author), start = Number(cursor ?? 0), end = start + limit;
      return { records: structuredClone(mine.slice(start, end)), ...(end < mine.length ? { nextCursor: String(end) } : {}) };
    },
    async call(_, operation, { kind, id, body, expectAuthor }) {
      assert.equal(operation, 'publish');
      records.unshift({ author: expectAuthor, kind, id, body });
    },
  };
  return { coda, records, queries };
}

test('第二页的记录对账失败、同轮健康群写满首页：故障解除后下一次增量读翻到第二页处理它；没有待重试的照常读完首页就停', async () => {
  const { coda, records, queries } = directory(), carry = createCarry(coda);
  const failing = event(FAILING, 1);
  await coda.call(null, 'publish', { kind: CARRY_KIND, id: failing.id, body: { v: 1, record: failing }, expectAuthor: ROOT });
  let broken = true;
  const taken = [];
  const take = async (group, list) => {
    taken.push([group, list.map(({ id }) => id)]);
    if (group === FAILING && broken) throw new Error('邀请对账失败');
    return list.map(() => 'accepted');
  };
  await assert.rejects(carry.read(ROOT, take, { full: false }), /邀请对账失败/);

  // 同轮写侧照样搬出健康群的 200 条，排在前面占满首页。
  const healthy = Array.from({ length: 200 }, (_, n) => event(HEALTHY, n + 1));
  const exportEvents = async (_, { after, limit }) => {
    const start = Number(after ?? 0), end = start + limit;
    return { events: healthy.slice(start, end), nextCursor: String(end), generation: 0, more: end < healthy.length };
  };
  await carry.write(ROOT, HEALTHY, exportEvents, () => true);
  assert.equal(records.length, 201);
  assert.equal(records.at(-1).id, failing.id, '失败的记录落到第二页');

  broken = false;
  taken.length = 0;
  queries.length = 0;
  await carry.read(ROOT, take, { full: false });
  assert.deepEqual(queries, [undefined, '200'], '翻到了第二页');
  assert.deepEqual(taken, [[FAILING, [failing.id]]], '失败的记录再交一次，首页健康群的不再交');

  taken.length = 0;
  queries.length = 0;
  await carry.read(ROOT, take, { full: false });
  assert.deepEqual(queries, [undefined], '没有待重试的：首页都见过就停');
  assert.deepEqual(taken, []);
});

test('A 的 take 挂着时换绑并 reset，旧 take 随后抛错：B 的 401 条全量处理后，两次增量读都只查首页', async () => {
  const { coda, queries } = directory(), carry = createCarry(coda);
  const old = event(FAILING, 1);
  await coda.call(null, 'publish', { kind: CARRY_KIND, id: old.id, body: { v: 1, record: old }, expectAuthor: ROOT });
  for (let n = 1; n <= 401; n += 1) {
    const record = event(HEALTHY, n, OTHER);
    await coda.call(null, 'publish', { kind: CARRY_KIND, id: record.id, body: { v: 1, record }, expectAuthor: OTHER });
  }
  let fail, entered;
  const hung = new Promise(resolve => { entered = resolve; });
  const reading = carry.read(ROOT, () => { entered(); return new Promise((_, reject) => { fail = reject; }); }, { full: false });
  await hung;
  carry.reset();
  fail(new Error('A 的对账失败'));
  await assert.rejects(reading, /A 的对账失败/);

  const taken = [];
  const take = async (group, list) => { taken.push(...list.map(({ id }) => id)); return list.map(() => 'accepted'); };
  queries.length = 0;
  await carry.read(OTHER, take, { full: true });
  assert.deepEqual(queries, [undefined, '200', '400']);
  assert.equal(taken.length, 401);
  for (const round of [1, 2]) {
    taken.length = 0;
    queries.length = 0;
    await carry.read(OTHER, take, { full: false });
    assert.deepEqual(queries, [undefined], `第 ${round} 次增量读只查首页`);
    assert.deepEqual(taken, []);
  }
});
