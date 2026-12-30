// 群引擎的「身份与签名」：本人是谁、此刻的 Accord 视图，据此判断拉黑、放行与在籍，并以本人签发。成员见 group-engine.mjs 的 startGroupEngine。
import { accordView, carriers, visitor } from './group-accord.mjs';
import { signerOf } from './group-events.mjs';

export const MACHINE = 'coda/machine@1';
export const isMember = (info, author) => info.members.some(one => one.author === author);

/** `accord`：group-accord.mjs 的 accordClient；`adopt(entry)`：引擎换上一份 Accord 快照。`root`、`view`、`inbox` 只由引擎切换身份时改。 */
export function createIdentity(coda, { accord, now, adopt }) {
  let machineId = null, lastStamp = 0;
  const identity = {
    root: null,
    view: accordView(null),
    inbox: null,
    get machine() { return identity.view.selfMachine; },
    adopt,
    blockedPeer: peer => identity.view.blocked.has(peer.author) || identity.view.blocked.has(peer.machine),
    // 邻居快照按作者与签名机器两头认拉黑。
    visibleNeighbors: info => info.neighbors.filter(record => !identity.view.blocked.has(record.author) && !identity.view.blocked.has(signerOf(record))),
    visitor: caller => (identity.root ? visitor(caller, identity.view.blocked) : null),
    standing: (info, peer) => ({ self: isMember(info, identity.root), peer: isMember(info, peer.author) }),
    canFollow: (info, peer) => isMember(info, identity.root) && isMember(info, peer.author) && !identity.blockedPeer(peer)
      && carriers(identity.view).some(one => one.author === peer.author && one.machine === peer.machine),
    async localMachineId() {
      if (!machineId) try { machineId = (await coda.list(MACHINE, { scope: 'local' })).find(entry => entry?.local)?.id ?? null; } catch {}
      return machineId;
    },
    // 只按本机时钟与本机上次签发单调递增，限制在本机证书有效期内，不跟随他人事件的时间。
    stamp() {
      const { certFrom, certUntil } = identity.view, next = Math.max(now(), lastStamp + 1);
      lastStamp = Math.max(certFrom ?? 0, Math.min(next, certUntil ?? Infinity));
      return lastStamp;
    },
    async signed(kind, id, body, version) {
      if (!identity.root) throw coda.error('invalid_state', '本机还没有绑定个人身份', { effects: 'none' });
      return accord.sign(identity.root, kind, id, body, version);
    },
  };
  return identity;
}
