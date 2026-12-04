// The resident part of the Feishu plugin, on every machine: the stream `lease` of `feishu/account@1`, which the manifest
// declares whatever the settings and which answers only while this machine is the host (`feishu.host`, lib/hub.mjs), and the
// private socket `feishu-cli` asks for leases (lib/ipc.mjs), routed to the account's host (lib/remote.mjs). A change of the
// settings drops every lease kept in memory and reads the App Secrets again; stopping drops them and the secrets, and closes
// the socket.
import { FeishuHub, serveLease } from './lib/hub.mjs';
import { AccountIpcServer } from './lib/ipc.mjs';
import { FeishuRouter } from './lib/remote.mjs';

let running = null;
// `options.hub`, `options.remote`: what the hub and the router are given beyond the host's (for the tests).
export async function activate(coda, options = {}) {
  const hub = new FeishuHub(coda, options.hub);
  const router = new FeishuRouter(coda, { hub, defaultAccount: () => String(hub.settings['feishu.account'] ?? ''), ...options.remote });
  const ipc = new AccountIpcServer(coda.plugin.state, router);
  const served = await serveLease(coda, () => hub);
  const subscription = coda.settings.onChange(settings => { router.clear(); hub.load(settings); });
  running = { async stop() {
    subscription.dispose();
    // Each is stopped whatever the others did; the first failure is thrown after all.
    const failed = [];
    for (const stop of [() => ipc.stop(), () => served.dispose()]) try { await stop(); } catch (error) { failed.push(error); }
    router.clear(); hub.stop();
    if (failed.length) throw failed[0];
  } };
  try { await hub.load(await coda.settings.get()); await ipc.start(); } catch (error) { await deactivate(); throw error; }
}
export async function deactivate() {
  const current = running;
  running = null;
  await current?.stop();
}
