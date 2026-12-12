// The resident part of the Codex plugin: what `codex.accountHosting` says this machine is. `host` keeps the managed accounts and
// serves them to the space (lib/hub.mjs); `remote` takes them from the space's centre (lib/remote.mjs); `local` (the default)
// only accepts quota refresh signals. The agent and the scripts reach it through the private socket of lib/ipc.mjs. A change of the settings
// stops what ran and starts what is now asked for, one after another. The handlers of the centre's protocol are registered at
// once and kept to the end (the manifest declares them in every mode); only a running centre answers through them.
import { accountHost, hostingMode } from './lib/config.mjs';
import { CodexHub, serveAccountPool } from './lib/hub.mjs';
import { AccountIpcServer } from './lib/ipc.mjs';
import { CodexRemote } from './lib/remote.mjs';
import { KIND } from './lib/wire.mjs';
import { discoverIsolatedCatalog, registerIsolated } from './lib/isolated-runtime.mjs';

let running = null;
// `options.hub`, `options.remote`: what the centre and the consumer are given beyond the host's (for the tests).
export async function activate(coda, options = {}) {
  let wanted = null, current = null, hub = null, queue = Promise.resolve(), closed = false, cold = true;
  let isolated;
  const changed = () => isolated?.refresh();
  const refreshLocalQuota = async () => {
    const kind = 'coda/resource@1';
    const record = (await coda.list(kind, { scope: 'local' })).find(entry => entry.plugin === coda.plugin.id && entry.key === 'login');
    // Ending this action asks the host to rerun the existing resource command.
    if (record) await coda.call({ kind, id: record.id }, 'act', { action: 'refresh-quota', args: {} });
    return null;
  };
  const asked = settings => {
    const env = { CODA_PLUGIN_SETTINGS: JSON.stringify(settings) }, mode = hostingMode(env);
    return { mode, host: mode === 'remote' ? accountHost(env) : '' };
  };
  async function apply(settings) {
    const next = asked(settings), key = `${next.mode}\n${next.host}`;
    if (key === wanted) return;
    // What ran stays until it is stopped whole: a stop that failed is tried again by the next change.
    if (current) { wanted = null; await current.stop(); current = null; hub = null; }
    // A centre's record left by a run that ended without stopping it is not the centre's any more, unless this run is one.
    if (cold && next.mode !== 'host') await coda.replace(KIND, []);
    cold = false;
    if (coda.plugin.state || next.mode !== 'local') {
      const service = next.mode === 'host' ? new CodexHub(coda, { ...options.hub, changed })
        : next.mode === 'remote' ? new CodexRemote(coda, { host: next.host, ...options.remote, changed }) : null;
      const refreshQuota = next.mode === 'remote' ? () => service.refreshQuota() : refreshLocalQuota;
      const ipc = new AccountIpcServer(coda.plugin.state, service ?? {}, { refreshQuota });
      try { await service?.start(); await ipc.start(); }
      catch (error) { await Promise.allSettled([ipc.stop(), service?.stop()]); throw error; }
      // Each is stopped whatever the other did; the first failure is thrown after both.
      if (next.mode === 'host') hub = service;
      current = { async stop() {
        const failed = [];
        for (const part of [ipc, service]) try { await part?.stop(); } catch (error) { failed.push(error); }
        if (failed.length) throw failed[0];
      } };
    }
    wanted = key;
  }
  const served = await serveAccountPool(coda, () => hub);
  const enqueue = settings => queue = queue.catch(() => {}).then(() => closed ? undefined : apply(settings));
  const subscription = coda.settings.onChange(settings => enqueue(settings).then(changed).catch(error => console.error(`codex：切换账号托管失败：${error.message}`)));
  running = { async stop() {
    closed = true; subscription.dispose();
    await queue.catch(() => {});
    // The handlers are withdrawn whatever the centre or the consumer did; the first failure is thrown after both.
    const failed = [];
    try { await isolated?.(); } catch (error) { failed.push(error); }
    try { await current?.stop(); } catch (error) { failed.push(error); }
    try { await served.dispose(); } catch (error) { failed.push(error); }
    if (failed.length) throw failed[0];
  } };
  try {
    await enqueue(await coda.settings.get());
    isolated = await registerIsolated(coda, { discoverCatalog: (signal, previous) => discoverIsolatedCatalog(coda, signal, previous) });
  } catch (error) { await deactivate(); throw error; }
}
export async function deactivate() {
  await running?.stop();
  running = null;
}
