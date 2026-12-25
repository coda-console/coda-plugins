// 「正在输入」与旧版混用：旧版一端跑的是 0.8.0、0.9.0、0.10.0 的真实模块（old-modules.mjs）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startGroupEngine } from '../../../plugins/friend-chat/lib/group-engine.mjs';
import { startService } from '../../../plugins/friend-chat/lib/service.mjs';
import { keyOf, messages, network } from './attachment-fixtures.mjs';
import { ALL, byId, KINDS, react, recall, talk } from './interaction-fixtures.mjs';
import { BEFORE_TYPING, oldModules } from './old-modules.mjs';
import { activity, calm, dials, draftOn, pass, shows, typed } from './typing-fixtures.mjs';

for (const version of Object.keys(BEFORE_TYPING)) {
  const old = await oldModules(version);

  test(`对方是 ${version}：什么都不显示、不报错，收发照常；10 分钟内不再拨，它升上来后过了时限就显示`, async t => {
    const errors = t.mock.method(console, 'error', () => {});
    const [net, a, b] = await network(t, ['A', 'B'], { B: { lib: old } }), draft = await draftOn(a, keyOf(a, b));
    draft.write(typed('一'));
    await calm(a, b);
    assert.deepEqual(dials(net, a), [['B', 'endpoint_unavailable']]);
    await a.post(keyOf(a, b), { text: '你好' });
    await b.post(keyOf(b, a), { text: '收到' });
    await calm(a, b);
    for (const [me, other] of [[a, b], [b, a]]) assert.deepEqual((await messages(me, other)).map(({ text }) => text), ['你好', '收到']);
    assert.equal(await activity(b, a), undefined);

    await b.stop();
    b.lib = { startGroupEngine, startService };
    await b.start();
    await b.service.settled();
    net.clock.pass(590_000);
    draft.write(typed('二'));
    await calm(a, b);
    assert.equal(net.tunnels.length, 1, '还没到 10 分钟');
    await pass(net, 10_000, a, b);
    draft.write(typed('三'));
    await shows(b, a);
    assert.equal(errors.mock.callCount(), 0);
  });
}

for (const kind of KINDS) test(`对方是 0.10.0（${kind}）：引用、撤回、回应两边一样，它只少了回应行的 mentions`, async t => {
  const { a, b, read, say } = await talk(t, kind, { B: { lib: await oldModules('0.10.0') } });
  const first = await say(b, '一'), wrong = await say(a, '错的');
  await say(a, { text: '答', replyTo: first.id });
  const up = await say(a, react(first, '👍')), undone = await say(a, react(first, '👍', true));
  await say(a, recall(wrong));
  const mine = await read(a, ALL), theirs = await read(b, ALL), bare = list => list.map(({ cursor, mentions, ...message }) => message);
  assert.deepEqual(bare(mine), bare(theirs));
  assert.deepEqual([byId(mine, up).mentions, byId(theirs, up).mentions, byId(mine, undone).mentions], [[b.root], undefined, undefined]);
});
