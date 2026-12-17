// 仅在 packaged-cross-root.md 的临时归档中装配四机测试。沿用宿主原受限消费、签答及校验。
import { registerHooks } from 'node:module';

const fixture = new URL('./packaged-discovery.mjs', import.meta.url).href;
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (url === fixture)
    return { ...loaded, source: loaded.source.toString().split('async function setup(')[0] };
  if (!url.endsWith('/test/friend-four-machine.test.mjs')) return loaded;

  const source = loaded.source.toString()
    // B 的测试工作进程按需启动，无 CLI 和页面。仍由 machine 写清单并经 readPlugin 加载。
    .replace('const trialProvider =', `
async function trialGateway(plugins) {
  const { packagedManifest } = await import(join(plugins, 'plugins/friends/packaged.mjs'));
  const trial = packagedManifest(JSON.parse(await readFile(join(plugins, 'plugins/friends/package.json'))));
  delete trial.contributes.records;
  delete trial.contributes.views;
  delete trial.contributes.directoryViews;
  delete trial.activationEvents;
  return { ...friendsPlugin, manifest: trial };
}
const trialProvider =`)
    .replace('plugins ? trialProvider : friendsPlugin', 'plugins ? await trialGateway(plugins) : friendsPlugin')
    .replace('false, trialProvider, trialReceiver', 'false, await trialGateway(plugins), trialReceiver')
    .replace('const prove = req => withPackagedBinding', 'const prove = (req, exp = req.exp) => withPackagedBinding')
    .replace('...req.exp ? { exp: req.exp } : {}', '...exp ? { exp } : {}')
    // C 用自己的订阅和本次登记。成员取夹具的 D 和 C，互认对照刚通过宿主校验的原件。
    .replace(/  const \{ createPackagedReceiver \} = .*\n  const receive = createPackagedReceiver.*;/, `
  const { registeredReceiver } = await import('${fixture}');
  const receiverPlugin = await registeredReceiver(t, c, b, c.service.protocols.get(ACCORD, 'local'), claims);`)
    .replace('const members = (source.id === local.id ? [local] : [source, local]).map(item => ({ ...item, profile, enabled: true }));', `
    const members = [d, c].map(at => ({ id: at.id, key: at.cert.key, cert: at.cert, root: r.author,
      space: at.space.scope, profile, enabled: true }));
    const { proof, query } = proofs.at(-1);
    assert.equal(proof.requestHash, codec.digest(query));
    assert.equal(query.requestHash, consumed.requestHash);
    assert.equal(proof.serviceID, consumed.serviceID);`)
    .replace(`    const response = await receive(stream, { source, local, members, peers, consumed, signal, accord: c.service.protocols.get(ACCORD, 'local') });`, `
    assert.equal(Object.hasOwn(evidence, 'accord'), false);
    const response = await receiverPlugin.send(stream.name, null, { ...evidence, members, peers }, { signal }, raw);`)
    // 原夹具通过加载钩子导出目录。改用本次六流登记的处理器和只读操作。
    .replace(/async function archivedProvider\([^]*?  const plugin = b.service.plugins.current/, `
async function archivedProvider(t, codec, b, c, receiverRecord, claims) {
  const { gatewayHost, registerGateway } = await import('${fixture}');
  const { providers, packagedAccess: host } = b.service;
  const api = await gatewayHost(t, b, c, b.service.protocols.get(ACCORD, 'local'), ...claims);
  const live = providers.pluginHost.runningStreams('friends', gateway, names);
  const calls = new AsyncLocalStorage();
  const { registration: { source: hints }, send } = await registerGateway(api, {
    consumeLocate: (...args) => calls.getStore().consumeLocate(...args),
    signLocated: (...args) => calls.getStore().signLocated(...args),
  });
  const abort = () => api.gatewayChanged({ type: 'DELETED', id: b.record.id });
  const release = live.watch(() => { if (!live.current()) abort(); }, abort);
  const plugin = b.service.plugins.current`)
    .replace(/    list: .*provider\.readHints[^]*?\};/, '    ...hints };')
    .replace(`    const accord = b.service.protocols.get(ACCORD, 'local');
    if (!peer) graph.onAccord({ entry: accord });`, "    if (peer) assert.equal(Object.hasOwn(evidence, 'accord'), false);")
    .replace(/    const stream = \{ kind: gateway, id: b.record.id, name: peer[^]*?await calls.run[^\n]*/, `
    const input = peer ? { ...evidence, openAccept: capabilities.openAccept }
      : { ...evidence, accord: b.service.protocols.get(ACCORD, 'local') };
    const response = await calls.run(capabilities, send, peer ? 'incoming-discovery' : 'hint', null, input, { signal }, raw);`)
    .replace('graph.stop(); abort(); release();', 'abort(); release();')
    .replace('archivedProvider(plugins, codec, b, c, receiverRecord, host.rounds)', 'archivedProvider(t, codec, b, c, receiverRecord, claims)')
    .replace('const check = async hints => {\n      const req = personal();\n      await prove(req);', `
    const check = async hints => {
      const req = personal();
      const deadline = req.exp - 10000;
      assert.ok(deadline < Math.min(b.cert.until, c.cert.until, ...hints.map(h => h.exp)));
      await prove(req, deadline);`)
    .replace('assert.deepEqual(reply.result.data.hints, hints);', `$&
      assert.equal(reply.exp, deadline);
      console.log({ hints: hints.length, request: req.exp, deadline, reply: reply.exp, status: response.status });`);
  if (!source.includes('await trialGateway(plugins)') || source.includes('readHints') || !source.includes('receiverPlugin.send('))
    throw Error('four-machine fixture did not switch to the registered gateway');
  return { ...loaded, source };
} });
