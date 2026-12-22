import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { downloads } from './download.mjs';
import { publishPackage, verifyPackage } from './package.mjs';

const kind = 'client-updates/target@1', channel = 'mac-preview';
const ref = { kind, key: channel };
const ownerClient = caller => caller.source === 'native' && !caller.plugin &&
  caller.principal?.subject && caller.principal.owner === true;
const ownStep = caller => caller.plugin === 'client-updates' && !caller.source && !caller.principal &&
  caller.parent?.kind === 'coda/workflow-run@1' && caller.parent.id;

export async function activate(coda, {
  cache = join(homedir(), 'Library/Caches/coda-preview-packages'), verify = verifyPackage, now = Date.now,
} = {}) {
  const dir = join(coda.plugin.state, 'packages'), download = downloads(dir, now);
  let record = (await coda.list(kind, { scope: 'local' })).find(row => row.key === channel)
    ?? await coda.put(ref, { spec: { channel, target: null }, status: { clients: [] } });
  const save = async (target, clients) => {
    record = await coda.put(ref, { spec: { channel, target }, status: { clients } });
  };
  // 两个写入口都替换整条记录，串行读改写，避免发布和回报互相抹掉。
  let writes = Promise.resolve();
  const write = fn => {
    const pending = writes.then(fn);
    writes = pending.catch(() => {});
    return pending;
  };
  const reject = (code, message) => { throw coda.error(code, message, { effects: 'none' }); };
  const guard = (allowed, fn) => (input, { caller }) => {
    if (caller?.machine !== record.owner || caller.friend || caller.delegatedFriend || !allowed(caller))
      reject('forbidden', '调用者无权操作本机更新目标');
    return fn(input);
  };

  function publish(input) {
    return publishPackage({ cache, dir, verify, now }, input, record.spec.target, target => {
      const waiting = record.status.clients.map(client => ({
        ...client, sequence: target.sequence, state: 'waiting', reason: '',
      }));
      return save(target, waiting);
    });
  }

  async function report({ action, clientId, sequence, name, version, build, reason }) {
    const { spec: { target }, status: { clients } } = record;
    if (sequence < (target?.sequence ?? 0)) return { accepted: false };
    if (sequence !== (target?.sequence ?? 0)) reject('conflict', '发布序号不符');
    const old = clients.find(row => row.clientId === clientId);
    if (action === 'stop') {
      if (old) await save(target, clients.filter(row => row !== old));
      return { accepted: true };
    }
    if (!name || !version || !build || (action === 'failed' && !reason?.trim()))
      reject('invalid_input', '需要名称、实际版本和构建号，失败时还须填写原因');
    if (action !== 'follow' && (!old || !target)) reject('invalid_state', '尚未跟随或没有目标');
    const current = target?.version === version && target.build === build;
    if (action === 'installed' && !current) reject('conflict', '实际版本或构建号不符');
    const state = action === 'failed' ? 'failed' : current ? 'installed' : 'waiting';
    const row = { clientId, name, sequence, version, build, state, reason: state === 'failed' ? reason : '', updatedAt: old?.updatedAt };
    if (!isDeepStrictEqual(old, row)) {
      row.updatedAt = now();
      await save(target, old ? clients.map(item => item === old ? row : item) : [...clients, row]);
    }
    return { accepted: true };
  }

  coda.self.handle('target', () => ({ id: record.id, target: record.spec.target, clients: record.status.clients }));
  coda.handle(kind, 'publish', guard(ownStep, input => write(() => publish(input))));
  coda.handle(kind, 'report-installed', guard(ownerClient, input => write(() => report(input))));
  coda.handle(kind, 'authorize-download', guard(ownerClient, ({ clientId, sequence }) => {
    const { target } = record.spec;
    if (target?.sequence !== sequence) reject('conflict', '没有目标或目标已更换');
    return download.issue(clientId, target);
  }));
  await coda.stream(kind, 'package', (request, ctx) => download.serve(request, ctx, record.spec.target));
}
