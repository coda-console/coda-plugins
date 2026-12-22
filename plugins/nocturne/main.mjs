import { probe } from './scripts/probe.mjs';
import { resourceSpec } from './scripts/resource-lib.mjs';

const SANDBOX = 'coda/agent-sandbox@1', RESOURCE = 'coda/resource@1', key = 'nocturne';
const platform = `${process.platform}/${process.arch}`;

let subscription;

export async function activate(coda, options) {
  deactivate();
  let queue = Promise.resolve(), writes = Promise.resolve(), lastResult, owner;
  async function readEnabled() {
    // Linux 只认本机设置，机主随时能开能关；其他平台沿用沙箱记录里的放行位。
    if (platform.startsWith('linux/')) return (await coda.settings?.get())?.['nocturne.linuxEnabled'] === true;
    const records = await coda.list(SANDBOX, { scope: 'local' });
    const previous = records.find(entry => entry.plugin === coda.plugin.id && entry.key === key)?.status.enabled;
    return typeof previous === 'boolean' ? previous : platform === 'darwin/arm64';
  }
  async function publish() {
    const result = lastResult;
    const { artifact, version, features = [], needsSetup, setupRequirements, reasonCode, message } = result;
    const spec = {
      implementation: key, interface: 'lend@1', workspace: 'native-fs', platform, features,
      isolation: ['process-sandbox', 'vm'].includes(version?.isolation) ? version.isolation
        : platform.startsWith('linux/') ? 'process-sandbox' : 'vm',
      ...(artifact && { artifact }),
    };
    const enabled = await readEnabled();
    const status = { state: 'unavailable', enabled, checkedAt: result.checkedAt };
    if (setupRequirements) status.setupRequirements = setupRequirements;
    if (reasonCode) Object.assign(status, { state: needsSetup ? 'needs-setup' : 'unavailable', reasonCode, message });
    else if (!enabled) Object.assign(status, { reasonCode: 'not-enabled', message: '本机尚未放行' });
    else status.state = 'ready';

    await coda.put({ kind: SANDBOX, key }, { spec, status });
    const resource = await coda.put({ kind: RESOURCE, key }, { spec: resourceSpec(result, status) });
    owner = resource.owner;
    return status;
  }
  // 写回单独串行，轮到时才读放行位：慢探测写回时不会用旧值盖掉刚改的设置。
  function write() {
    writes = writes.then(publish, publish);
    return writes;
  }
  async function check() {
    lastResult = { ...await probe(coda.plugin.path, platform, options), checkedAt: new Date().toISOString() };
    return write();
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
  // 先订阅再首次探测，激活期间的变化不会漏掉。已有探测结果时先按它写回新放行位，不等重新探测；首轮未完则由首轮写回时读到。
  subscription = coda.settings?.onChange(() => Promise.all([lastResult && write(), refresh()])
    .catch(error => console.error(`nocturne：设置变更后刷新失败：${error.message}`)));
  await refresh();
}

export function deactivate() {
  subscription?.dispose();
  subscription = undefined;
}
