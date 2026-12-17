// 仅在 packaged-cross-root.md 的临时归档中装配四机测试。沿用宿主原受限消费、签答及校验。
import { registerHooks } from 'node:module';

const fixture = new URL('./packaged-discovery.mjs', import.meta.url).href;
const main = new URL('../../../plugins/friends/main.mjs', import.meta.url).href;
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (url === fixture)
    return { ...loaded, source: loaded.source.toString().split('async function setup(')[0] };
  if (!url.endsWith('/test/friend-four-machine.test.mjs')) return loaded;

  const source = loaded.source.toString()
    // B 的测试工作进程按需启动，无 CLI 和页面。仍由 machine 写清单并经 readPlugin 加载。
    .replace(/const world = await gateways\(t, !!plugins, link,[^]*? : friendsPlugin\);/, `
  let plugin = friendsPlugin;
  if (plugins) {
    const { packagedManifest } = await import(join(plugins, 'plugins/friends/packaged.mjs'));
    const trial = packagedManifest(JSON.parse(await readFile(join(plugins, 'plugins/friends/package.json'))));
    delete trial.contributes.records;
    delete trial.contributes.views;
    delete trial.contributes.directoryViews;
    delete trial.activationEvents;
    plugin = { ...friendsPlugin, manifest: trial };
  }
  const world = await gateways(t, !!plugins, link, plugin);`)
    .replace('const prove = req => withPackagedBinding', 'const prove = (req, exp = req.exp) => withPackagedBinding')
    .replace('...req.exp ? { exp: req.exp } : {}', '...exp ? { exp } : {}')
    .replace(/const accord = \{ spec: \{ author: friends.adminRoot\(\) [^]*?certificate: friends.certInfo\(\) \} \};/,
      "const accord = b.service.protocols.get(ACCORD, 'local');")
    .replace('const provider = await archivedProvider(plugins, codec, b, c, receiverRecord, host.rounds);', `
    const { host: pluginHost, pair: align } = await import('${fixture}');
    const main = await import('${main}');
    const api = pluginHost(t, p.author, b.cert.key, b.id, null, b.record.id);
    await main.activate(api);
    t.after(() => main.deactivate());
    const anchor = b.service.protocols.get(ACCORD, 'local');
    main.graphSync.onAccord({ entry: anchor });
    await api.ready;
    await align(t, api, ...claims, c.cert.key, null, anchor);
    const provider = await archivedProvider(plugins, codec, b, c, receiverRecord, main.friendRounds());`)
    .replace('const check = async hints => {\n      const req = personal();\n      await prove(req);', `
    const check = async hints => {
      const req = personal();
      const deadline = req.exp - 10000;
      assert.ok(deadline < Math.min(b.cert.until, c.cert.until, ...hints.map(h => h.exp)));
      await prove(req, deadline);`)
    .replace('assert.deepEqual(reply.result.data.hints, hints);', `$&
      assert.equal(reply.exp, deadline);
      console.log({ hints: hints.length, request: req.exp, deadline, reply: reply.exp, status: response.status });`);
  if (!source.includes('manifest: trial')) throw Error('four-machine fixture did not load the isolated manifest');
  return { ...loaded, source };
} });
