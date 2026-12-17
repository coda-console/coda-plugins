// 仅给宿主核过的本次快照用，不接受页面、social 或 Accord records 投影。
// current 包含当前锚、绑定、在线端点和独占核权，supported 要求两端校验能力。任一项、
// 证书时限或本机登记失效时宿主须同步中止 signal，接收时还要监视来源行。
import { checkCert, checkGatewayAddress, checkShape } from '@coda-console/protocol/friend-packaged-access-v1';
import { KIND_PACKAGED_ADDRESS as kind } from './outbox.mjs';
import { activeRound, KIND, requireThat } from './packaged-receiver.mjs';

function checkBinding({ local, peer, current, supported, signal }) {
  signal.throwIfAborted();
  requireThat(current === true && supported === true && /^(node|link):.+$/.test(peer.channel)
    && typeof peer.scope === 'string' && peer.scope && peer.scope !== '.' && peer.scope !== '..'
    && peer.author === peer.rootAuthor && peer.bindingAuthor === peer.rootAuthor
    && new Set([local.root, local.key, peer.rootAuthor, peer.machine]).size === 4);
  const now = Date.now();
  checkCert(local.cert, local.root, local.key, now);
  checkCert(peer.cert, peer.rootAuthor, peer.machine, now);
}

function addressRound({ local, peer, signal }, facts) {
  const round = activeRound(facts, local.root, peer.rootAuthor, peer.machine);
  return { roundId: round.roundId, signal: AbortSignal.any([signal, round.signal]) };
}

// 每次按当前目录行取值，不留上一次的 UUID。version 来自宿主重读，不能取自待验原件。
export function gatewayCandidate(row, evidence, facts) {
  if (!row || row.gone) return null;
  checkBinding(evidence);
  const round = addressRound(evidence, facts);
  const { local, peer, version, current } = evidence;
  requireThat(row.node === peer.channel);
  const id = checkGatewayAddress(row.record, { author: peer.machine, audience: local.key, version, current });
  return id && { id, ...round };
}

// 一对机器共用一个写序列。撤回只用已通过检查的原作者和目标，旧 signal 不能撤新号。
export function createAddressPublisher(coda, facts, key, machine) {
  let pending = Promise.resolve(), active;
  const serial = work => pending = pending.then(work, work);
  const send = (body, audience, signal) => coda.call({ kind: 'coda/accord@1', id: 'local' }, 'publish',
    { kind, id: machine, signer: 'machine', expectAuthor: key, body, audience }, { signal });
  function clear() {
    active?.signal.removeEventListener('abort', active.cancel);
    active = null;
  }
  async function withdraw() {
    if (!active) return;
    clear();
    return send({}, []);
  }
  return {
    withdraw: () => serial(withdraw),
    async publish(evidence) {
      const { signal } = addressRound(evidence, facts);
      return serial(() => publishCurrent(evidence, signal));
    },
  };
  async function publishCurrent(evidence, signal) {
    signal.throwIfAborted();
    checkBinding(evidence);
    const { local, peer, gateways } = evidence;
    requireThat(local.key === key && peer.machine === machine && gateways.length === 1);
    const [record] = gateways;
    checkShape('UUID', local.id);
    checkShape('UUID', record.id);
    requireThat(record.kind === KIND && record.provider === 'friends' && record.owner === local.id && record.id !== local.id);
    clear();
    const cancel = () => serial(() => active?.cancel === cancel && withdraw()).catch(() => {});
    active = { signal, cancel };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const result = await send({ id: record.id }, [machine], signal);
      signal.throwIfAborted();
      checkBinding(evidence);
      return result;
    } catch (error) {
      await withdraw().catch(() => {});
      throw error;
    }
  }
}
