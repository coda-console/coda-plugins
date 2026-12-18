// 网关登记与上一代进程留下的本机记录：只认本插件自己的，按进程号分出这一代与上一代。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import records from '@coda-console/protocol/schemas/friend-packaged-access/records-v1.json' with { type: 'json' };
import { start, stop } from '../../../plugins/friends/packaged.mjs';

const KIND = records.gateway.name;

// 宿主的本机记录：key 由插件给，UUID 由宿主派生；delete 后不再列出。
function host() {
  const rows = new Map(), deleted = [];
  const coda = {
    async list(kind, options) {
      assert.equal(kind, KIND);
      assert.deepEqual(options, { scope: 'local' });
      return [...rows.values()];
    },
    async delete({ kind, key }) {
      assert.equal(kind, KIND);
      deleted.push(key);
      rows.delete(key);
    },
    async put({ kind, key }) {
      const row = { kind, key, id: randomUUID(), owner: randomUUID(), plugin: 'friends', local: true, spec: {}, status: {} };
      rows.set(key, row);
      return row;
    },
    async stream() { return { dispose() {} }; },
    async watch(kind, notify) {
      for (const { id } of rows.values()) notify({ type: 'ADDED', id });
      return { dispose() {} };
    },
  };
  return { coda, rows, deleted };
}

test('a record the previous process left (exited abnormally, or could not withdraw it as it exited) is cleared before registering anew', async t => {
  const { coda, rows, deleted } = host();
  t.after(stop);
  const left = `${process.pid + 1}/${randomUUID()}`;
  rows.set(left, { kind: KIND, key: left, id: randomUUID(), plugin: 'friends', local: true });
  await start(coda);
  assert.deepEqual(deleted, [left]);
  const [row] = rows.values();
  assert.equal(rows.size, 1);
  assert.ok(row.key.startsWith(process.pid + '/'));
  assert.notEqual(row.key, left);
});

test('after a normal exit that withdrew its record, the next registration takes a new key and nothing is cleared', async t => {
  const { coda, rows, deleted } = host();
  t.after(stop);
  await start(coda);
  const [first] = rows.keys();
  await stop();
  assert.deepEqual(deleted, [first]);
  assert.equal(rows.size, 0);
  await start(coda);
  assert.equal(rows.size, 1);
  assert.notEqual([...rows.keys()][0], first);
  assert.deepEqual(deleted, [first]);
});

test('a registration this process still has, or a record that is not this plugin\'s own, is a conflict and nothing is cleared', async t => {
  t.after(stop);
  for (const row of [{ key: `${process.pid}/${randomUUID()}`, plugin: 'friends' }, { plugin: 'friends' }, { key: 'x', plugin: 'other' }]) {
    const { coda, rows, deleted } = host();
    rows.set('held', { kind: KIND, id: randomUUID(), local: true, ...row });
    await assert.rejects(start(coda), { code: 'conflict' });
    assert.deepEqual(deleted, []);
    assert.equal(rows.size, 1);
  }
});
