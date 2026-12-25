// 单聊的「正在输入」：几台真实的机器经 group-network-host.mjs 的隧道直连，从一头的草稿流走到另一头会话记录的 status.activity。
// 末尾几条只测拨号的取舍（typing.mjs 本身）：假时钟、假拨号，拨到什么时候、成不成由测试定。
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { test } from 'node:test';
import { convOf, groupOf, keyOf, messages, network } from './attachment-fixtures.mjs';
import { groupNetwork, keypair } from './group-network-host.mjs';
import { manualClock } from './host.mjs';
import { activity, calm, dials, draftOn, hides, pass, shows, snapshot, typed } from './typing-fixtures.mjs';
import { createTyping } from '../../../plugins/friend-chat/lib/typing.mjs';

const SHARE = 'friend-chat.shareTyping', PROVIDE = 'friend-chat.provideSessions';
const statusOf = async (node, other) => (await node.sessions())[keyOf(node, other)].status;
/** A 正在给 B 打字，B 已经显示。 */
async function typing(t, names = ['A', 'B'], options) {
  const [net, a, b, ...rest] = await network(t, names, options), draft = await draftOn(a, keyOf(a, b));
  draft.write(typed('你'));
  await shows(b, a);
  return { net, a, b, rest, draft };
}
const post = (from, to, text) => from.post(keyOf(from, to), { text });
/** 直接按 A 的身份问 `node` 的端点（宿主已认证过的对端），给这一头的流。 */
function ask(node, from, context = convOf(from, node)) {
  const [mine, theirs] = duplexPair(), peer = { author: from.root, machine: from.machine, endpoint: 'typing', context, tunnelId: 't' };
  mine.on('error', () => {}).resume();
  const served = node.tunnel.endpoints.typing.handle(peer, theirs, { signal: new AbortController().signal });
  return { mine, theirs, served };
}
const allowed = (node, from, context = convOf(from, node)) => node.tunnel.endpoints.typing.authorize({ author: from.root, machine: from.machine, endpoint: 'typing', context, tunnelId: 't' }, {});

test('开始、续上、停 5 秒：对方的记录写 activity，停了去掉；一次输入一条流，再打重新开', async t => {
  const { net, a, b, draft } = await typing(t);
  assert.deepEqual(await activity(b, a), { participant: a.root, text: '正在输入…' });
  assert.equal(await activity(a, b), undefined, '自己这边不显示');
  for (const text of ['你好', '你好呀', '你好呀 在', '你好呀 在吗']) { await pass(net, 4000, a, b); draft.write(typed(text)); await calm(a, b); assert.ok(await activity(b, a), text); }
  await pass(net, 4000, a, b);
  assert.ok(await activity(b, a), '还没到 5 秒');
  await pass(net, 1000, a, b);
  await hides(b, a);
  assert.deepEqual(dials(net, a), [['B', 'ok']]);
  draft.write(typed('你好呀 在吗？'));
  await shows(b, a);
  assert.deepEqual(dials(net, a), [['B', 'ok'], ['B', 'ok']]);
});

test('草稿的内容与长度都不出本机：线上只有一行问候与空行；不签名、不发布、不落盘、不进日志，head 不动', async t => {
  const logs = [];
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, name, (...args) => logs.push(args));
  const [net, a, b] = await network(t, ['A', 'B']), sent = [];
  net.wire = ({ from, chunk }) => { sent.push([from, chunk.toString()]); return chunk; };
  await post(a, b, '在吗');
  await b.service.settled();
  const before = [a, b].flatMap(node => [node.publishes.length, node.signs.length]), { head } = await statusOf(b, a), draft = await draftOn(a, keyOf(a, b));
  draft.write(typed('绝密计划'));
  await shows(b, a);
  await pass(net, 4000, a, b);
  draft.write('{"text":"绝密计划","version":"x"}');
  assert.equal((await draft.answer).status, 400);
  await hides(b, a);
  assert.deepEqual(sent, [['source', '{"v":1}\n'], ['source', '\n']]);
  assert.deepEqual([a, b].flatMap(node => [node.publishes.length, node.signs.length]), before);
  assert.equal((await statusOf(b, a)).head, head);
  assert.deepEqual(logs, []);
  for (const node of [a, b]) for (const one of await readdir(node.dir, { recursive: true, withFileTypes: true })) {
    if (one.isFile()) assert.ok(!(await readFile(join(one.parentPath, one.name), 'utf8')).includes('绝密'), one.name);
  }
});

test('立即算停，不等 5 秒：文字清空、消息发出、草稿流断了（关 App）、打过字的流正常结束', async t => {
  const { net, a, b, draft } = await typing(t), timers = net.clock.timers.size;
  draft.write(typed(''));
  await hides(b, a, '清空');
  draft.write(typed('好'));
  await shows(b, a);
  await post(a, b, '好');
  await hides(b, a, '发出');
  assert.equal((await messages(b, a)).at(-1).text, '好');
  draft.write(typed('好'));
  await shows(b, a, '发出后再打同样的字也算');
  assert.equal((await draft.cut()).status, 400);
  await hides(b, a, '流断');
  const again = await draftOn(a, keyOf(a, b));
  again.write(typed('一'));
  again.write(typed('一二'));
  await shows(b, a);
  assert.equal((await again.end()).status, 200);
  await hides(b, a, '流结束');
  assert.ok(net.clock.timers.size < timers, '停了不留定时器');
  assert.equal(net.active.size, 0, '停了不留隧道');
});

test('App 每帧单独开一条流：一帧写完就关不算停，连着打不闪也不重拨；停 5 秒或清空的一帧才停', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), key = keyOf(a, b);
  for (const text of ['一', '一二', '一二三']) {
    assert.equal((await snapshot(a, key, typed(text))).status, 200);
    await shows(b, a);
    await pass(net, 3000, a, b);
    assert.ok(await activity(b, a));
  }
  assert.deepEqual(dials(net, a), [['B', 'ok']]);
  await pass(net, 2000, a, b);
  await hides(b, a);
  await snapshot(a, key, typed('一二三四'));
  await shows(b, a);
  await snapshot(a, key, typed(''));
  await hides(b, a);
});

test('两台设备都开着这段对话：没在打字的那条流结束或写来没变的，不影响正在打的', async t => {
  const { a, b, draft } = await typing(t), idle = await draftOn(a, keyOf(a, b));
  await idle.end();
  await calm(a, b);
  assert.ok(await activity(b, a));
  await draft.cut();
  await hides(b, a);
});

test('打开时原有的草稿不算：不带 steps 的、与上一帧一样的、版本不比见过的大的，都不开始', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), draft = await draftOn(a, keyOf(a, b)), old = typed('更早的');
  draft.write(typed('原来就有', { steps: undefined }));
  draft.write(typed('原来就有'));
  draft.write(old);
  await calm(a, b);
  assert.deepEqual(dials(net, a), []);
  draft.write(typed('原来就有，接着打'));
  await shows(b, a);
});

test('对方消失、没有正常关闭：8 秒没心跳就去掉；期间有心跳就一直在', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), { mine, served } = ask(b, a);
  mine.write('{"v":1}\n');
  await shows(b, a);
  await pass(net, 6000, b);
  mine.write('\n');
  await calm(b);
  await pass(net, 7000, b);
  assert.ok(await activity(b, a), '离上次心跳 7 秒');
  await pass(net, 1000, b);
  await hides(b, a);
  await served;
});

test('对方乱写就断：首行太长、不是约定的写法、之后写了别的、心跳太密、一直不说话', async t => {
  const [net, a, b] = await network(t, ['A', 'B']);
  for (const [what, bytes] of [['太长', `{"v":1,"x":"${'x'.repeat(1024)}"}\n`], ['没有换行的太长', 'x'.repeat(2000)], ['不是 JSON', '你好\n'], ['版本不认得', '{"v":2}\n'],
    ['夹带内容', '{"v":1}\n绝密\n'], ['心跳太密', `{"v":1}\n${'\n'.repeat(20)}`]]) {
    const { mine, theirs, served } = ask(b, a);
    mine.write(bytes);
    await served;
    assert.ok(theirs.destroyed, what);
    await calm(b);
    assert.equal(await activity(b, a), undefined, what);
  }
  const silent = ask(b, a);
  await pass(net, 8000, b);
  await silent.served;
  assert.equal(await activity(b, a), undefined);
});

test('同一位好友只留最新的一条：旧的断开，它的结束不影响新的', async t => {
  const [, a, b] = await network(t, ['A', 'B']), first = ask(b, a);
  first.mine.write('{"v":1}\n');
  await shows(b, a);
  const second = ask(b, a);
  second.mine.write('{"v":1}\n');
  await first.served;
  await calm(b);
  assert.deepEqual([first.theirs.destroyed, second.theirs.destroyed, Boolean(await activity(b, a))], [true, false, true]);
  second.mine.end();
  await second.served;
  await hides(b, a);
});

test('好友两台电脑：一台迟到的流没打招呼就关，不动另一台正在显示的；打了招呼才顶掉它', async t => {
  const net = groupNetwork(t), a = await net.node('A', { sessions: true }), a2 = await net.node('A2', { sessions: true, sameRoot: a }), b = await net.node('B', { sessions: true });
  for (const one of [a, a2]) net.befriend(b, one);
  for (const node of [a, a2, b]) { await node.settled(); await node.service.settled(); }
  const showing = ask(b, a2);
  showing.mine.write('{"v":1}\n');
  await shows(b, a2);
  const late = ask(b, a);
  await calm(b);
  late.mine.end();
  await late.served;
  await calm(b);
  assert.deepEqual([showing.theirs.destroyed, Boolean(await activity(b, a2))], [false, true]);
  const silent = ask(b, a);
  await pass(net, 4000, b);
  showing.mine.write('\n');
  await pass(net, 4000, b);
  assert.deepEqual([silent.theirs.destroyed, showing.theirs.destroyed, Boolean(await activity(b, a2))], [true, false, true], '一直不打招呼的 8 秒断开');
  const next = ask(b, a);
  next.mine.write('{"v":1}\n');
  await calm(b);
  assert.deepEqual([showing.theirs.destroyed, next.theirs.destroyed, Boolean(await activity(b, a))], [true, false, true]);
});

test('放行同单聊附件：只认这段单聊的那位好友；别人、群、已解除的、关着显示的都不收', async t => {
  const [net, a, b, c] = await network(t, ['A', 'B', 'C']), group = await groupOf(a, b);
  assert.equal(await allowed(a, b), true);
  assert.equal(await allowed(a, c, convOf(a, b)), false, '冒用别人的会话 ID');
  assert.equal(await allowed(a, b, group), false, '群里不做');
  await a.host.setSettings({ [PROVIDE]: false });
  assert.equal(await allowed(a, b), false, '关着显示');
  await a.host.setSettings({});
  net.unfriend(a, b);
  await a.settled();
  assert.equal(await allowed(a, b), false, '已解除');
});

test('不再是好友、拉黑：正在显示的去掉，正在传的断开，之后不再拨', async t => {
  for (const end of [(net, a, b) => net.unfriend(a, b), (net, a, b) => b.engine.blockAuthor(a.root), (net, a, b) => a.engine.blockAuthor(b.root)]) {
    const { net, a, b, draft } = await typing(t);
    await post(a, b, '有历史');
    draft.write(typed('在打'));
    await shows(b, a);
    const count = net.tunnels.length;
    await end(net, a, b);
    for (const node of [a, b]) await node.settled();
    await hides(b, a);
    assert.equal(net.active.size, 0);
    draft.write(typed('又打'));
    await calm(a, b);
    assert.equal(net.tunnels.length, count);
  }
});

test('对方不在线：这次算了、不重试，60 秒内不再拨；过后再打才拨', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), draft = await draftOn(a, keyOf(a, b));
  net.offline(b);
  draft.write(typed('一'));
  await calm(a);
  assert.deepEqual(dials(net, a), [['B', 'next_unavailable']]);
  net.online(b);
  for (let i = 0; i < 5; i++) { await pass(net, 10_000, a, b); draft.write(typed(`一${i}`)); await calm(a, b); }
  assert.equal(net.tunnels.length, 1);
  await pass(net, 10_000, a, b);
  draft.write(typed('二'));
  await shows(b, a);
  assert.equal(net.tunnels.length, 2);
});

test('传到一半被断开：不重拨，60 秒后再打才拨', async t => {
  const { net, a, b, draft } = await typing(t);
  net.offline(b);
  await hides(b, a);
  net.online(b);
  draft.write(typed('接着打'));
  await pass(net, 6000, a, b);
  draft.write(typed('又打'));
  await calm(a, b);
  assert.equal(net.tunnels.length, 1);
  await pass(net, 60_000, a, b);
  draft.write(typed('再打'));
  await shows(b, a);
});

test('对方两台电脑：都拨，记住收下的，下次只拨它；它断了，下次又都拨', async t => {
  const net = groupNetwork(t), a = await net.node('A', { sessions: true }), b = await net.node('B', { sessions: true }), b2 = await net.node('B2', { sessions: true, sameRoot: b });
  for (const one of [b, b2]) net.befriend(a, one);
  for (const node of [a, b, b2]) { await node.settled(); await node.service.settled(); }
  const draft = await draftOn(a, keyOf(a, b)), reached = from => dials(net, a).slice(from).toSorted();
  draft.write(typed('一'));
  await shows(b, a);
  await shows(b2, a);
  draft.write(typed(''));
  await hides(b, a);
  await hides(b2, a);
  assert.deepEqual(reached(0), [['B', 'ok'], ['B2', 'ok']]);

  net.offline(b2);
  draft.write(typed('二'));
  await shows(b, a);
  assert.deepEqual(reached(2), [['B', 'ok'], ['B2', 'next_unavailable']]);
  net.online(b2);
  await pass(net, 70_000, a, b, b2);
  draft.write(typed('三'));
  await shows(b, a);
  assert.deepEqual(reached(4), [['B', 'ok']], '只拨收下的');
  assert.equal(await activity(b2, a), undefined);

  net.offline(b);
  await pass(net, 70_000, a, b, b2);
  net.online(b);
  draft.write(typed('四'));
  await shows(b, a);
  await shows(b2, a);
  assert.deepEqual(reached(5), [['B', 'ok'], ['B2', 'ok']]);
});

test('设置关掉：正在传的立即停，之后不拨；自己仍看得到对方的；再打开照常。一开始就关着的也不传', async t => {
  const { net, a, b, draft } = await typing(t);
  await a.host.setSettings({ [SHARE]: false });
  await hides(b, a);
  draft.write(typed('接着打'));
  await calm(a, b);
  assert.equal(net.tunnels.length, 1);
  const back = await draftOn(b, keyOf(b, a));
  back.write(typed('我也打'));
  await shows(a, b);
  await a.host.setSettings({ [SHARE]: true });
  draft.write(typed('接着打字'));
  await shows(b, a);

  const [quiet, c, d] = await network(t, ['A', 'B'], { A: { settings: { [SHARE]: false } } });
  await snapshot(c, keyOf(c, d), typed('一'));
  await calm(c, d);
  assert.equal(quiet.tunnels.length, 0);
});

test('不留残影：重启、关了又打开会话投影、换个人身份', async t => {
  const { a, b, draft } = await typing(t);
  await b.stop();
  assert.ok(await activity(b, a), '进程没了，记录还停在那一刻');
  await b.start();
  await b.service.settled();
  assert.equal(await activity(b, a), undefined);

  const again = await typing(t);
  await again.b.host.setSettings({ [PROVIDE]: false });
  await again.b.service.settled();
  await again.b.host.setSettings({ [PROVIDE]: true });
  await again.b.service.settled();
  assert.equal(await activity(again.b, again.a), undefined);

  const other = await typing(t);
  await post(other.b, other.a, '有历史');
  other.draft.write(typed('在打'));
  await shows(other.b, other.a);
  const key = keyOf(other.b, other.a);
  other.b.rebind(keypair());
  other.net.touch(other.b);
  await other.b.settled();
  await other.b.service.settled();
  assert.deepEqual([(await other.b.sessions())[key].status.state, (await other.b.sessions())[key].status.activity], ['unreachable', undefined]);
  await draft.end();
});

test('来了他的新消息就去掉；流还开着、他还在打，下一次心跳又写上；回应不算新消息', async t => {
  const { net, a, b } = await typing(t), target = (await post(b, a, '看这个')).message;
  net.events.push({ kind: 'friend-chat/event', author: a.root, id: `${convOf(a, b)}/x1`, version: net.clock.now() + 9, audience: [b.root],
    body: { v: 1, conv: convOf(a, b), id: 'x1', type: 'message', sentAt: net.clock.now(), text: '另一台发的' } });
  net.touch(b);
  await hides(b, a);
  await pass(net, 3000, a, b);
  await shows(b, a);
  await a.post(keyOf(a, b), { text: '', about: { message: target.id, change: 'reaction', value: '👍' } });
  await calm(a, b);
  assert.equal((await messages(b, a)).at(-1).text, '回应了 👍');
  assert.ok(await activity(b, a));
});

test('隧道拨不通、卡住不回，收发消息照常；群里打字收下不理', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), group = await groupOf(a, b), count = net.tunnels.length;
  assert.equal((await snapshot(a, `${a.root}:${group}`, typed('群里打字'))).status, 200);
  await calm(a, b);
  assert.equal(net.tunnels.length, count);

  net.failEdge(a, b);
  const draft = await draftOn(a, keyOf(a, b));
  draft.write(typed('一'));
  await calm(a, b);
  await post(a, b, '拨不通也照发');
  await post(b, a, '收到');
  assert.deepEqual([(await messages(a, b)).map(({ text }) => text), (await messages(b, a)).map(({ text }) => text)], Array(2).fill(['拨不通也照发', '收到']));

  const [stuck, c, d] = await network(t, ['A', 'B']);
  let release;
  const { authorize } = d.tunnel.endpoints.typing;
  d.tunnel.endpoints.typing.authorize = async peer => { await new Promise(resolve => { release = resolve; }); return authorize(peer); };
  const held = await draftOn(c, keyOf(c, d));
  held.write(typed('卡住'));
  await calm(c, d);
  await post(c, d, '照发');
  assert.deepEqual((await messages(d, c)).map(({ text }) => text), ['照发']);
  release();
  await calm(c, d);
  assert.deepEqual([stuck.active.size, await activity(d, c)], [0, undefined], '发出后才接通的不算');
});

test('草稿流只给本机客户端；写法不对答 400，别的插件 forbidden', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), key = keyOf(a, b);
  for (const bad of ['不是 JSON', '{"version":1}', '{"text":"x"}', '{"text":1,"version":1}']) assert.equal((await snapshot(a, key, bad)).status, 400, bad);
  await assert.rejects((await draftOn(a, key, { caller: { plugin: 'other' } })).answer, { code: 'forbidden' });
  assert.equal(net.tunnels.length, 0);
});

/** 只有 typing.mjs：好友有 `machines` 这几台；`calls` 按先后记每次拨号 `{ machine, signal, ok(), fail(code), got, stream }`（毁掉 `stream` 就是被对方关掉），`got` 是对方收到的。 */
function dialer(machines) {
  const clock = manualClock(), calls = [], me = { clock, calls, peer: { author: 'P', machines: new Set(machines) } };
  const open = ({ machine, signal }) => new Promise((resolve, reject) => {
    const [mine, theirs] = duplexPair(), call = { machine, signal, got: '', stream: mine, ok: () => resolve(mine), fail: code => reject(Object.assign(new Error(code), { code })) };
    mine.on('error', () => {});
    theirs.on('error', () => {}).on('data', chunk => { call.got += chunk; });
    signal.addEventListener('abort', () => { mine.destroy(new Error('已取消')); reject(signal.reason); });
    calls.push(call);
  });
  me.typing = createTyping({ peerOf: () => me.peer, open, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  me.type = text => me.typing.frame('c', { frames: 1 }, typed(text));
  /** 打一两个字就清空。 */
  me.brief = () => { me.type('一'); me.type(''); };
  me.machines = (from = 0) => calls.slice(from).map(call => call.machine);
  return me;
}

test('离线时一分钟里几十次短输入：每台只拨一次，没拨通从那时起 60 秒后才再拨', async () => {
  const { clock, calls, brief, machines } = dialer(['B', 'B2']);
  for (let i = 0; i < 34; i++) {
    brief();
    if (i === 1) for (const call of calls) call.fail('next_unavailable');
    await calm();
    await clock.advance(1800);
  }
  assert.deepEqual(machines(), ['B', 'B2']);
  await clock.advance(600);
  brief();
  assert.deepEqual(machines(2), ['B', 'B2']);
});

test('拨通前已经停了：不取消，拨通了对方一个字节都收不到就关；算收下过，不记冷却', async () => {
  const { calls, brief, machines, type } = dialer(['B', 'B2']);
  brief();
  assert.equal(calls[0].signal.aborted, false);
  calls[0].ok();
  await calm();
  assert.deepEqual([calls[0].got, calls[0].stream.destroyed], ['', true]);
  type('二');
  assert.deepEqual(machines(2), ['B'], '马上再打就能拨');
});

test('拨通前停了又开始：不另拨，用在正在进行的这次输入上，心跳与停下照常', async () => {
  const { clock, calls, brief, type, machines } = dialer(['B']);
  brief();
  type('二');
  calls[0].ok();
  await calm();
  assert.equal(calls[0].got, '{"v":1}\n');
  await clock.advance(3000);
  await calm();
  assert.equal(calls[0].got, '{"v":1}\n\n');
  type('');
  await calm();
  assert.equal(calls[0].stream.destroyed, true);
  type('三');
  assert.deepEqual(machines(), ['B', 'B'], '自己关的不记冷却');
});

test('拨号途中他不再可对话：还在打也不送出去', async () => {
  const me = dialer(['B']);
  me.type('一');
  me.peer = null;
  me.calls[0].ok();
  await calm();
  assert.deepEqual([me.calls[0].got, me.calls[0].stream.destroyed], ['', true]);
});

test('拨号中全部停下：立即取消，不记冷却，马上再打就能拨', async () => {
  for (const begin of ['type', 'brief']) {
    const me = dialer(['B']);
    me[begin]('一');
    me.typing.stopAll();
    assert.equal(me.calls[0].signal.aborted, true);
    me.type('二');
    assert.deepEqual(me.machines(), ['B', 'B'], '取消的还没收尾也不挡');
    await calm();
    me.type('');
    me.type('二二');
    assert.equal(me.calls.length, 2, '取消的收尾不算这一次拨完');
    me.typing.stopAll();
    await calm();
    me.type('三');
    assert.deepEqual(me.machines(), ['B', 'B', 'B'], '取消的不记冷却');
  }
});

test('对方两台、一通一不通：各记各的', async () => {
  const { clock, calls, brief, type, machines } = dialer(['B', 'B2']);
  brief();
  calls[1].fail('next_unavailable');
  await calm();
  calls[0].ok();
  await calm();
  await clock.advance(60_000);
  type('二');
  assert.deepEqual(machines(2), ['B'], 'B2 的冷却过了也只拨收下的');
  calls[2].ok();
  await calm();
  calls[2].stream.destroy();
  await calm();
  type('');
  brief();
  assert.deepEqual(machines(3), ['B2'], 'B 刚被关掉，B2 的早过了');
});
