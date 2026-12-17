// 仅用于 packaged-cross-root.md 指定的临时归档。只改四机测试装配，不改宿主实现。
import { registerHooks } from 'node:module';

const fixture = new URL('./packaged-discovery.mjs', import.meta.url).href;
const providerModule = new URL('../../../plugins/friends/lib/packaged-provider.mjs', import.meta.url).href;
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (url === fixture)
    return { ...loaded, source: loaded.source.toString().split('async function setup(')[0] };
  // 只观察本次登记的原索引，不通过本人 locate 读它。
  if (url === providerModule)
    return { ...loaded, source: 'export let lookup;\n' + loaded.source.toString().replace(
      'const hints = directory(now, protocol);', 'const hints = directory(now, protocol); lookup = hints.lookup;') };
  if (!url.endsWith('/test/friend-four-machine.test.mjs')) return loaded;

  const source = loaded.source.toString();
  const begin = source.indexOf("for (const local of [false, true]) test.process('holder renews provider hints");
  const before = source.slice(0, begin);
  const run = source.slice(begin, source.indexOf('  const second = add(', begin))
    .replace('a: remote, b, p, r', 'a: remote, b, c, p, r, read, accept')
    .replace("const installed = 'discovery/1';", `$&
  const { host: pluginHost, pair: align, registerProvider } = await import('${fixture}');
  const main = await import('${new URL('../../../plugins/friends/main.mjs', import.meta.url)}');
  const { stop } = await import('${new URL('../../../plugins/friends/packaged.mjs', import.meta.url)}');
  const directory = await import('${providerModule}');
  accept(b, c, await read(b, c));
  const anchor = b.service.protocols.get(ACCORD, 'local');
  const api = pluginHost(t, p.author, b.cert.key, b.id, null, b.record.id);
  const watch = api.watch;
  api.watch = (kind, callback, options) => {
    if (kind === ACCORD && options.id === 'local') callback({ type: 'ADDED', entry: anchor });
    return watch(kind, callback, options);
  };
  t.mock.method(Date, 'now', clock.now);
  await main.activate(api);
  t.after(async () => { await stop(); main.deactivate(); });
  await api.ready;
  await align(t, api, receiver, provider, c.cert.key, null, anchor);
  const gatewayRounds = main.friendRounds('provider-hint');
  const idle = [t.mock.method(b.service.friends, 'openStream'), t.mock.method(b.service.protocolCalls, 'open'),
    t.mock.method(b.service.providers.pluginHost, 'streamRecord')];
  if (!local) for (const name of ['list', 'packagedStatus', 'preparePackaged'])
    idle.push(t.mock.method(b.service.accessGrants, name));
  const { send: dispatch, consumeLocate, signLocated } = await registerProvider(t, api, b.service.friends.identity.privateKey);
  const lookup = () => directory.lookup({ r: r.author, p: p.author, roundId, b: b.cert.key, space: b.space.scope }, a.cert.key);
  `)
    .replace('if (local) host.rounds = rounds;', 'if (local) host.rounds = gatewayRounds;')
    .replace('wire: codec, rounds,', 'wire: codec, rounds: gatewayRounds,')
    .replace(/const deliver = \(registration, raw, evidence\) => \{[^]*?\n  \};/, `
  let requestSignal, closeBeforeAck = false, lateAck;
  const deliver = async (registration, raw, evidence) => {
    assert.ok(registration.current());
    assert.deepEqual(Object.keys(evidence).sort(), ['leaseSignal', 'local', 'members', 'signal', 'source']);
    assert.equal(evidence.local.record.id, b.record.id);
    assert.equal(evidence.source.id, a.id);
    assert.equal(evidence.leaseSignal, lease.signal);
    requestSignal = evidence.signal;
    assert.notEqual(requestSignal, lease.signal);
    const hint = codec.decode('Hint', raw);
    assert.deepEqual(raw, Buffer.from(codec.canonical(hint)));
    hints.push(hint);
    const response = await dispatch('hint', hint, evidence, {}, raw);
    const bytes = Buffer.from(await response.bytes());
    assert.equal(codec.decode('HintAck', bytes).hintHash, codec.digest(hint));
    if (closeBeforeAck) {
      assert.deepEqual(lookup().hint, hint);
      await api.push(p.author, signRecord({ kind: 'coda/friend-close', author: p.author, id: r.author + '/' + roundId,
        version: 1, body: { roundId } }, p.privateKey));
      lateAck = bytes;
    }
    return { status: response.status, bytes };
  };`);
  return { ...loaded, source: before + run + `
  assert.ok(requestSignal.aborted);
  assert.deepEqual(lookup().hint, hints[0]);
  await next('offer', 30_000);
  assert.equal(hints[1].iat - hints[0].iat, 30_000);
  assert.ok(requestSignal.aborted);
  assert.deepEqual(lookup().hint, hints[1]);
  json(await send(false));
  await next('withdraw', 1);
  assert.deepEqual(states(), ['offer', 'offer', 'withdraw']);
  assert.equal(lookup(), undefined);
  assert.equal(lease.signal.aborted, false);
  clock.pass(30_000);
  assert.equal(attempts.length, 0);
  // 重开同一行，在 B 生成回执后、交还 receiveHint 前关轮。
  closeBeforeAck = true;
  json(await send(true));
  await assert.rejects(attempts.shift());
  assert.ok(requestSignal.aborted);
  assert.equal(codec.decode('HintAck', lateAck).hintHash, codec.digest(hints[3]));
  assert.equal(gatewayRounds.current(p.author, r.author), null);
  assert.equal(lookup(), undefined);
  for (const method of idle) assert.equal(method.mock.callCount(), 0);
  assert.equal(signLocated.mock.callCount(), 0);
  assert.equal(consumeLocate.mock.callCount(), 0);
  assert.deepEqual(a.asked.filter(path => /\\/streams\\/(select|hint)$/.test(path)).map(path => path.split('/').at(-1)),
    local ? [] : hints.flatMap(() => ['select', 'hint']));
});` };
} });
