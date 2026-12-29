import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CARRY_KIND, createCarry } from '../../../plugins/friend-chat/lib/group-carry.mjs';

const ROOT = 'root', OTHER = 'other', HEALTHY = `grp:${'b'.repeat(32)}`;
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

test('A 的 take 挂着时换绑并 reset，旧 take 随后成功、迟到记下同 ID：B 的 401 条（含同 ID）全量都处理，之后两次增量读都只查首页', async () => {
  const { coda, queries } = directory(), carry = createCarry(coda);
  // A 的那条与 B 的第 1 条记录 ID 相同。
  const old = event(HEALTHY, 1);
  await coda.call(null, 'publish', { kind: CARRY_KIND, id: old.id, body: { v: 1, record: old }, expectAuthor: ROOT });
  for (let n = 1; n <= 401; n += 1) {
    const record = event(HEALTHY, n, OTHER);
    await coda.call(null, 'publish', { kind: CARRY_KIND, id: record.id, body: { v: 1, record }, expectAuthor: OTHER });
  }
  let done, entered;
  const hung = new Promise(resolve => { entered = resolve; });
  const reading = carry.read(ROOT, () => { entered(); return new Promise(resolve => { done = resolve; }); }, { full: false });
  await hung;
  carry.reset();
  done(['accepted']);
  await reading;

  const taken = [];
  const take = async (group, list) => { taken.push(...list.map(({ id }) => id)); return list.map(() => 'accepted'); };
  queries.length = 0;
  await carry.read(OTHER, take, { full: true });
  assert.deepEqual(queries, [undefined, '200', '400']);
  assert.equal(taken.length, 401);
  assert.ok(taken.includes(old.id), '旧身份迟到记下的同 ID 照样交给新身份');
  for (const round of [1, 2]) {
    taken.length = 0;
    queries.length = 0;
    await carry.read(OTHER, take, { full: false });
    assert.deepEqual(queries, [undefined], `第 ${round} 次增量读只查首页`);
    assert.deepEqual(taken, []);
  }
});
