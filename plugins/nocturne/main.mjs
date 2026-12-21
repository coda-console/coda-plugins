import { probe } from './scripts/probe.mjs';
import { resourceSpec } from './scripts/resource-lib.mjs';

const SANDBOX = 'coda/agent-sandbox@1', RESOURCE = 'coda/resource@1', key = 'nocturne';
const platform = `${process.platform}/${process.arch}`;

export async function activate(coda) {
  let queue = Promise.resolve(), owner;
  async function publish() {
    const result = await probe(coda.plugin.path, platform);
    const { artifact, version, features = [], needsSetup, setupRequirements, reasonCode, message } = result;
    const spec = {
      implementation: key, interface: 'lend@1', workspace: 'native-fs', platform, features,
      isolation: ['process-sandbox', 'vm'].includes(version?.isolation) ? version.isolation
        : platform.startsWith('linux/') ? 'process-sandbox' : 'vm',
      ...(artifact && { artifact }),
    };
    // 探测可能耗时，写回前再读本机放行位。
    const records = await coda.list(SANDBOX, { scope: 'local' });
    const previous = records.find(entry => entry.plugin === coda.plugin.id && entry.key === key)?.status.enabled;
    const enabled = typeof previous === 'boolean' ? previous : platform === 'darwin/arm64';
    const status = { state: 'unavailable', enabled, checkedAt: new Date().toISOString() };
    if (setupRequirements) status.setupRequirements = setupRequirements;
    if (reasonCode) Object.assign(status, { state: needsSetup ? 'needs-setup' : 'unavailable', reasonCode, message });
    else if (!enabled) Object.assign(status, { reasonCode: 'not-enabled', message: '本机尚未放行' });
    else status.state = 'ready';

    await coda.put({ kind: SANDBOX, key }, { spec, status });
    const resource = await coda.put({ kind: RESOURCE, key }, { spec: resourceSpec(result, status) });
    owner = resource.owner;
    return status;
  }
  function refresh() {
    queue = queue.then(publish, publish);
    return queue;
  }

  coda.handle(SANDBOX, 'recheck', refresh);
  coda.handle(RESOURCE, 'act', async (input, { record, caller }) => {
    if (record.key !== key || input?.action !== 'recheck') throw new Error('无效的 Nocturne 资源操作');
    if (caller?.local === false || caller?.device || caller?.delegatedFriend || (caller?.machine && caller.machine !== owner))
      throw new Error('仅可在本机重新检查');
    await refresh();
    return {};
  });
  await refresh();
}
