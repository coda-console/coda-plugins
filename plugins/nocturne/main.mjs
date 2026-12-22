import { probe } from './scripts/probe.mjs';
import { resourceSpec } from './scripts/resource-lib.mjs';

const SANDBOX = 'coda/agent-sandbox@1', RESOURCE = 'coda/resource@1', key = 'nocturne';
const platform = `${process.platform}/${process.arch}`;

export async function activate(coda, options) {
  let queue = Promise.resolve(), owner;
  async function publish(result) {
    const { artifact, version, features = [], needsSetup, setupRequirements, reasonCode, message } = result;
    const spec = {
      implementation: key, interface: 'lend@1', workspace: 'native-fs', platform, features,
      isolation: ['process-sandbox', 'vm'].includes(version?.isolation) ? version.isolation
        : platform.startsWith('linux/') ? 'process-sandbox' : 'vm',
      ...(artifact && { artifact }),
    };
    const status = { state: 'ready', enabled: true, checkedAt: result.checkedAt };
    if (setupRequirements) status.setupRequirements = setupRequirements;
    if (reasonCode) Object.assign(status, { state: needsSetup ? 'needs-setup' : 'unavailable', reasonCode, message });

    await coda.put({ kind: SANDBOX, key }, { spec, status });
    const resource = await coda.put({ kind: RESOURCE, key }, { spec: resourceSpec(result, status) });
    owner = resource.owner;
    return status;
  }
  async function check() {
    return publish({ ...await probe(coda.plugin.path, platform, options), checkedAt: new Date().toISOString() });
  }
  function refresh() {
    queue = queue.then(check, check);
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
