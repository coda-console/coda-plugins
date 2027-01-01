// 群同步的寻址：本机那条 friend-chat/group-sync@1 记录（key `local`）的 ID 由宿主派生，好友猜不到。启动时登记这条记录拿到 ID，
// 再用机器钥匙向好友目录发公开名片 friend-chat/group-endpoint（id `local`，body `{ v: 1, syncRecordId, groups: 3 }`，groups 是群同步的版本，与群事件的 `v` 各算各的，
// 没有它或更低的是旧版插件（0.12.x 是 2，不认没有群名的 create）：不与它同步、不投邀请，页面提示对方升级；个人证书过期照常同步、受全局拉黑拦截）。
// 拨好友前按它的机器钥匙读名片拿到记录 ID，缓存到 Accord 变化。
import { ACCORD } from './group-accord.mjs';
import { GROUP_SYNC, RETRY_FIRST, RETRY_MAX, SYNC_KEY } from './group-constants.mjs';

export const ENDPOINT_KIND = 'friend-chat/group-endpoint';
const CARD_VERSION = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `self()`：本机机器钥匙；`stopped()`：引擎已停止。 */
export function createEndpoint(coda, { self, stopped, setTimer, clearTimer }) {
  // endpoints：好友机器钥匙 → 它的同步记录 ID（读名片得来，Accord 变了清空）；outdated：名片写明还是旧版插件的好友机器。
  const endpoints = new Map(), outdated = new Set();
  let syncRecordId = null, announced = false, announceTimer = null, announceAttempts = 0;

  // 本机名片：目录里已是这个记录 ID 就不重发。
  async function announce() {
    const read = await coda.query(ACCORD, 'records', { kind: ENDPOINT_KIND, author: self(), id: SYNC_KEY });
    if (!read?.records?.some(record => record.author === self() && record.body?.syncRecordId === syncRecordId && record.body.groups === CARD_VERSION)) {
      await coda.call(ACCORD, 'publish', { kind: ENDPOINT_KIND, id: SYNC_KEY, signer: 'machine', audience: ['public'], body: { v: 1, syncRecordId, groups: CARD_VERSION } });
    }
    announced = true;
  }
  // 发名片；发不出去就按 1 秒起翻倍、封顶 60 秒退避重发，直到发出去或停止（Accord 变化时也会再试一次）。
  async function announceOrRetry() {
    try {
      await announce();
      if (announceTimer !== null) clearTimer(announceTimer);
      announceTimer = null;
    } catch {
      if (stopped() || announceTimer !== null) return;
      announceTimer = setTimer(() => { announceTimer = null; if (!announced) announceOrRetry(); }, Math.min(RETRY_FIRST * 2 ** announceAttempts++, RETRY_MAX));
    }
  }
  // 好友这台机器的同步记录 ID，读它机器钥匙签的名片；还没读到或对方是旧版为 null，不记下、下次再读。
  async function endpointOf({ machine }) {
    if (endpoints.has(machine)) return endpoints.get(machine);
    const read = await coda.query(ACCORD, 'records', { kind: ENDPOINT_KIND, author: machine, id: SYNC_KEY });
    const { syncRecordId: id, groups } = read?.records?.find(record => record.author === machine)?.body ?? {};
    const known = typeof id === 'string' && UUID.test(id);
    if (known && !(groups >= CARD_VERSION)) outdated.add(machine); else outdated.delete(machine);
    if (!known || outdated.has(machine)) return null;
    endpoints.set(machine, id);
    return id;
  }

  return {
    /** 登记本机那条同步记录，记下宿主派生的 ID。 */
    async register() {
      ({ id: syncRecordId } = await coda.put({ kind: GROUP_SYNC, key: SYNC_KEY }, { spec: {} }));
    },
    /** 名片已经发出去了。 */
    get announced() { return announced; },
    announce: announceOrRetry,
    of: endpointOf,
    /** 已读到这台好友机器的名片。 */
    has: machine => endpoints.has(machine),
    /** 这几条通道通向的机器已知都是旧版（读得到名片，但 groups 比本机的低）。只看已经读到的，不等查询。 */
    allOutdated: peers => peers.length > 0 && peers.every(peer => outdated.has(peer.machine)),
    /** 把这些通道的名片都读一遍，读失败的不算旧版。启动与对齐时不等它，也不登记为后台任务，查询卡住不拖住停止。 */
    readCards: peers => Promise.all(peers.map(({ machine }) => endpointOf({ machine }).catch(() => { outdated.delete(machine); }))),
    /** Accord 变了：清掉读到的记录 ID，下次拨号重读。 */
    forget() { endpoints.clear(); },
    stop() {
      if (announceTimer !== null) clearTimer(announceTimer);
      announceTimer = null;
    },
  };
}
