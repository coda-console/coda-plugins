// 实时来源的帧：逐帧应用等于整份；好友发来的一律不可信。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyFrame, frameOf, friendSource, settle, sourceKey } from '../../../plugins/token-board/lib/live-source.mjs';
import { buildTodayBody } from '../../../plugins/token-board/lib/usage.mjs';
import { A, B, NOW, bucket } from './boards.mjs';

const MINUTE = 60_000;
const sourceOf = (buckets, { now = NOW, running = {}, ...over } = {}) => ({ own: true, author: A, sourceId: 'x', body: buildTodayBody(buckets, { now }), running, ...over });

test('随机的状态序列：逐帧应用等于整份；没变不发；平时只发变了的槽，窗口滚动才整份重发', () => {
  let seed = 7;
  const random = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let round = 0; round < 20; round++) {
    let now = NOW, buckets = [], state, sent, got, whole = 0, partial = 0;
    for (let step = 0; step < 60; step++) {
      const what = random(6);
      if (what < 3) buckets = [...buckets, { ...bucket(now - random(48 * 60) * MINUTE, 1 + random(1000)), model: `m${random(4)}` }];
      else if (what === 3) buckets = buckets.slice(random(3));
      else if (what === 4) now += random(20) * MINUTE;
      state = settle(state, sourceOf(buckets, { now, running: random(2) ? { m0: 1 + random(3) } : {} }));
      if (random(3) === 0) continue;   // 读得慢：隔几次才取一帧
      const frame = frameOf(sent, state);
      assert.equal(frame === null, sent === state);
      if (frame) { got = applyFrame(got, JSON.parse(JSON.stringify(frame))); if (frame.body) whole++; else partial++; }
      sent = state;
      assert.deepEqual(got, JSON.parse(JSON.stringify(state)));
    }
    assert.ok(partial > whole, `${partial} 次只发槽，${whole} 次整份`);
  }
});

test('内容没变给回同一个对象；来源没了发 gone；缺了整份的槽帧抛错', () => {
  const before = sourceOf([bucket(NOW, 5)], { running: { opus: 1 } });
  assert.equal(settle(before, sourceOf([bucket(NOW, 5)], { running: { opus: 1 } })), before);
  const next = settle(before, sourceOf([bucket(NOW, 5), bucket(NOW - 60 * MINUTE, 9)]));
  const [same] = Object.keys(before.body.slots);
  assert.equal(next.body.slots[same], before.body.slots[same], '没变的槽沿用同一个对象');
  assert.deepEqual(frameOf(before, undefined), { type: 'gone', author: A, sourceId: 'x' });
  assert.throws(() => applyFrame(undefined, { author: A, sourceId: 'x', slots: {}, running: {} }));
});

test('好友冒充别人：作者一律按通道的算；记录体、槽、型号名与个数照读记录的规则校验，超出大小就不收', () => {
  const frame = JSON.parse(JSON.stringify(frameOf(undefined, sourceOf([bucket(NOW, 5)], { running: { opus: 2, bad: -1, worse: 1.5, '': 3, ['x'.repeat(201)]: 1 } }))));
  const options = { author: B, maxBytes: 256 * 1024 }, source = friendSource(undefined, { ...frame, body: { ...frame.body, secret: 'x' } }, options);
  assert.deepEqual([source.own, source.author, sourceKey(source)], [false, B, JSON.stringify([B, 'x'])]);
  assert.deepEqual(source.running, { opus: 2 });
  assert.ok(!('secret' in source.body));
  const [at] = Object.keys(source.body.slots);
  assert.deepEqual(friendSource(source, { sourceId: 'x', slots: { [at]: null }, running: {} }, options).body.slots, {});
  for (const bad of [{ ...frame, sourceId: 'a/b' }, { ...frame, sourceId: undefined }, { ...frame, body: undefined }, { ...frame, body: { ...frame.body, v: 9 } }, { ...frame, body: { ...frame.body, windowStart: 1 } }, { ...frame, body: 'x' }])
    assert.throws(() => friendSource(undefined, bad, options));
  assert.throws(() => friendSource(source, { sourceId: 'x', slots: { 1: 'x'.repeat(300_000) }, running: {} }, options));
});
