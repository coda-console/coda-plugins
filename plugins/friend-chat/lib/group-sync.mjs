// 群同步的传输：本机那条 friend-chat/group-sync@1 记录（key `local`）上对相邻的直连好友开的三条窄流，与经好友通道拨对端同三条流的出站同步
// （半双工：POST 发完整请求体再读回答，GET 长读 ndjson）。这里只管入站解析与回答、出站开流、按对端机器记的游标、长读的订阅与唤醒、
// 连接的重试、中止与释放；放不放行、谁在籍、入账、邀请验收与入群证明都经 `host` 交回群引擎（group-engine.mjs）：
// - `POST invite`：直连好友投递首跳邀请 `{ group, events, admitHash }`，形状对了交给引擎验收，通过只记为待处理邀请；
// - `POST sync`：`pull` 按游标分页补齐（双方都须是活跃成员），`push` 推送事件；来访者还不是成员时整批交给引擎的自证入群窄通道；
// - `GET events`：长读 `after` 之后新入账的已过滤事件与最新邻居快照，定时写空行心跳；任一方退群、来访者被拉黑或流中止即结束。
// 游标 `after` / `nextCursor` / 帧的 `cursor` 都是本机这一代日志的 logSeq（0.12.0 也这样用），代次另作可选的 `generation`（见 group-store.mjs）：
// pull 请求带上来访者那份游标所属的代次，回答与每帧都带本机这一代；events 另收可选的 `generation`（旧版不收别的，只发给报过代次的对端），由来访者按帧的代次核对。
// 带了 after、没带代次的请求（0.12.0 来访）：本机没重建过（第 0 代）就按这一代算；重建过的，那个位置证明不了属于这一代日志，pull 与 events 都回 409、
// 提示升级，不给空页或长读；升级后带上代次（没记的按第 0 代）从头补齐。不带 after 的从这一代开头给，新旧版都照常。
// 出站：引擎对每个本人在籍的群、每台能搬运的直连好友机器调 ensureLink：先按 state.json 的 peerCursors 与 peerGenerations 分页 pull，再挂 events 长读，
// 断了退避重连。曾明确收到的代次（含 0）才记进 peerGenerations；对端的回答或帧里没有代次（0.12.0）就不记，与明确的第 0 代分开。
// 对端这次不报代次（0.12.0，或退回了它）时，上次连接存下的位置没有凭据（对端可能在那之后隔离重建过，又退回了旧版）：每一轮 pull 头一回收到
// 不报代次的回答、所用位置又不是本轮确认的，就不收这页、从头分页，收下原件后再记本轮的真实位置；本轮之后的分页与长读接着用刚确认的位置。
// 不凭回显、空页或位置大小推断对端的历史。所持位置有明确代次而对端改为不报，同样从头。
// 长读每帧的代次（没报即没有）须与所持位置的一致（对端隔离重建了、退回或升回了），否则这帧不推进游标，断开重新 pull。
// 本机签的新事件另向已连上的群友 push（pushOut）。拨号前经 group-endpoint.mjs 读好友的名片拿到同步记录 ID。
import { ACCORD } from './group-accord.mjs';
import { isGroupId } from './group-events.mjs';
import { runAll } from './teardown.mjs';

export const GROUP_SYNC = 'friend-chat/group-sync@1';
// 本机那条同步记录的 key，也是名片的记录 ID。
export const SYNC_KEY = 'local';
// 一次请求、一帧至多 MAX_EVENTS 条事件，分页 PAGE 条；断线、发不出名片按 RETRY_FIRST 起翻倍、封顶 RETRY_MAX 退避。
export const MAX_EVENTS = 1000, PAGE = 100, RETRY_FIRST = 1000, RETRY_MAX = 60_000;
// 长读一帧至多 PAGE 条事件，每条正文至多 group-events.mjs 的 MAX_BODY_BYTES，读帧的行上限按它放宽。
const MAX_REQUEST_BYTES = 4 * 1024 * 1024, MAX_FRAME_BYTES = 8 * 1024 * 1024, HEARTBEAT = 30_000, NO_ENDPOINT = 'no_endpoint';

const UPGRADE = '这个群在本机重建过日志，没带代次的同步位置无法确认，请把好友对话插件升级到 0.12.1 或更新后再同步';
const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const refuse = (status, message) => json(status, { error: message });

// 请求体整个读完再解析 JSON；超过上限或不是 JSON 给 null。
async function readJson(request) {
  if (!request.body) return null;
  const reader = request.body.getReader(), chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_REQUEST_BYTES) { reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

// 等 promise，但 signal 一响就先拒绝：名片查询等不可中止的等待不拖住停止、退群、拉黑。
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * `endpoint`：group-endpoint.mjs 的名片发现；`stopped()`：引擎已停止；`track(task)`：登记后台任务，引擎停止时等它收尾；
 * `host`：引擎交回的判断与账本——`ledger()` 当前账本（概况从这里读；出站同步建立时取定它，游标只在那份账本上读写），`lock(group, run)` 群锁，`visitor(caller)` 放行的来访者，
 * `standing(info, peer)` 本机与来访者此刻在不在籍 `{ self, peer }`，`canFollow(info, peer)` 来访者此刻能不能长读，
 * `page(group, after, limit, generation)` 给来访者的导出页（带本机这一代的 `generation`），`visibleNeighbors(info)`，`receive(group, records)` 入账，
 * `admitInvite(group, events, admitHash, peer)` 验收邀请，`enter(group, records, peer)` 非成员自证入群（这两个给 `{ refusal: [status, message] }` 或结果），
 * `introduction(group)` 本人的入群证明 `{ events, neighbors }`（没入过群为 null）。
 */
export function createGroupSync(coda, { setTimer, clearTimer, heartbeatMs = HEARTBEAT, endpoint, stopped, track, host }) {
  // links：出站同步，按群与对端机器；subscribers：入站长读；inflight：不挂在常规同步上的出站 POST；handles：登记成功的三条流。
  const links = new Map(), subscribers = new Set(), inflight = new Set(), handles = [];
  const keyOf = (group, machine) => `${group}\n${machine}`;

  // ---- 出站 ------------------------------------------------------------------------------------------------------------
  // 准备、查名片、开流三步都受 signal 与停止约束：停止后不再开新流。
  // `ready`：查完名片、开流之前最后复核一次（抛出即不开流）。
  async function dial(peer, name, { search, body, signal, ready }) {
    if (stopped()) throw new Error('群引擎已停止');
    const id = await abortable(endpoint.of(peer), signal);
    if (ready) await abortable(ready(), signal);
    if (stopped() || signal.aborted) throw signal.reason ?? new Error('群引擎已停止');
    if (!id) throw Object.assign(new Error('好友还没有公布群同步名片'), { code: NO_ENDPOINT });
    const suffix = `/${[peer.channel, peer.scope, GROUP_SYNC, id].map(encodeURIComponent).join('/')}/streams/${name}`;
    return coda.openStream(ACCORD, 'friend', { suffix, ...(search ? { search } : {}), ...(signal ? { signal } : {}),
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
  }
  async function post(peer, name, body, signal, ready) {
    const response = await dial(peer, name, { body, signal, ready });
    return { status: response.status, value: await response.json().catch(() => null) };
  }
  // 不挂在常规同步上的出站 POST（投邀请、入群推 join、退群通知）：拉黑、停止时中止，退群时中止 `notice` 以外的；给了 `timeout` 就到点中止。
  async function send(group, peer, name, body, { timeout, notice = false, ready } = {}) {
    const one = { group, peer, notice, ctrl: new AbortController(), timer: null };
    inflight.add(one);
    if (timeout) one.timer = setTimer(() => one.ctrl.abort(), timeout);
    try { return await post(peer, name, body, one.ctrl.signal, ready); } finally {
      inflight.delete(one);
      if (one.timer !== null) clearTimer(one.timer);
    }
  }
  const abortSends = test => { for (const one of [...inflight]) if (test(one)) one.ctrl.abort(); };
  // 本机新签的事件向已连上的群友推一遍；对方不在就算了，它重连 pull 时补齐。
  function pushOut(group, events) {
    const task = Promise.allSettled([...links.values()].filter(link => link.group === group)
      .map(link => post(link.peer, 'sync', { op: 'push', group, events }, link.ctrl.signal)));
    track(task);
    return task;
  }

  // 一条出站同步：先 pull 补齐，再挂 events 长读；断了按 1 秒起翻倍、封顶 60 秒退避重连，`end()` 立即停下。给这条同步的键。
  function ensureLink(group, peer) {
    const key = keyOf(group, peer.machine), old = links.get(key);
    if (stopped()) return key;
    if (old && old.peer.author === peer.author && old.peer.channel === peer.channel && old.peer.scope === peer.scope) return key;
    old?.end();
    const link = { key, group, peer, from: host.ledger(), ctrl: new AbortController(), timer: null, attempts: 0, wake: null, missing: false, synced: false };
    // 退避中立即重试（名片刚到）；end 再加上中止。
    link.retry = () => {
      if (link.timer !== null) clearTimer(link.timer);
      link.timer = null;
      link.wake?.();
    };
    link.end = () => {
      link.ctrl.abort();
      link.retry();
      if (links.get(key) === link) links.delete(key);
    };
    links.set(key, link);
    track(run(link));
    return key;
  }
  async function run(link) {
    const { signal } = link.ctrl;
    while (!signal.aborted) {
      try {
        await pull(link);
        link.synced = true;
        link.attempts = 0;
        await follow(link);
        link.missing = false;
      } catch (e) { link.synced = false; link.missing = e?.code === NO_ENDPOINT; }
      if (signal.aborted) break;
      const delay = Math.min(RETRY_FIRST * 2 ** link.attempts++, RETRY_MAX);
      await new Promise(resolve => { link.wake = resolve; link.timer = setTimer(() => { link.timer = null; resolve(); }, delay); });
    }
  }
  // 游标连同它所属的代次按对端机器记：各台的日志次序不同。只在发起这条同步的账本上读写；排到群锁时、读完之后这条同步已结束或账本已换绑，就不写。
  const current = link => !link.ctrl.signal.aborted && host.ledger() === link.from;
  const cursorOf = async link => {
    const { peerCursors, peerGenerations } = await link.from.meta(link.group);
    return { after: peerCursors[link.peer.machine], generation: peerGenerations[link.peer.machine] };
  };
  // `generation` 为 undefined：对端没报代次，删掉这台的代次。
  const saveCursor = (link, cursor, generation) => host.lock(link.group, async () => {
    if (!current(link)) return;
    const { group, peer: { machine }, from } = link, { peerCursors, peerGenerations } = await from.meta(group);
    if (current(link) && (peerCursors[machine] !== cursor || peerGenerations[machine] !== generation)) {
      const { [machine]: _, ...others } = peerGenerations;
      await from.setMeta(group, { peerCursors: { ...peerCursors, [machine]: cursor }, peerGenerations: generation === undefined ? others : { ...others, [machine]: generation } });
    }
  });
  async function pull(link) {
    const { group, peer, ctrl: { signal } } = link;
    // confirmed：本轮已收下过一页，此后读到的位置是本轮确认的。
    let introduced = false, restart = false, confirmed = false;
    for (;;) {
      const { after, generation } = restart ? {} : await cursorOf(link);
      // 没记代次的位置按第 0 代问：本版对端这一代不是 0 就从头给。
      const { status, value } = await post(peer, 'sync', { op: 'pull', group, ...(after ? { after, generation: generation ?? 0 } : {}), limit: PAGE }, signal);
      // 对方还不认本机在籍（join 没送到）：把本人的入群证明推过去再拉一次。
      if (status === 403 && !introduced) { introduced = true; await introduce(link); continue; }
      if (status !== 200 || !Array.isArray(value?.events)) throw new Error(`pull 被拒：${status}`);
      // 对端不报代次，所持位置是上次连接存下的或带着明确代次：这页与它回显的位置都不收，从头分页确认。
      if (after && (!confirmed || generation !== undefined) && value.generation === undefined) { restart = true; continue; }
      restart = false;
      confirmed = true;
      await host.receive(group, [...value.events, ...Object.values(value.neighbors ?? {})]);
      if (typeof value.nextCursor === 'string') await saveCursor(link, value.nextCursor, value.generation);
      if (!value.hasMore) return;
    }
  }
  async function introduce(link) {
    const proof = await host.introduction(link.group);
    if (proof) await post(link.peer, 'sync', { op: 'push', group: link.group, ...proof }, link.ctrl.signal);
  }
  async function follow(link) {
    const { group, peer, ctrl: { signal } } = link;
    const { after, generation } = await cursorOf(link);
    const response = await dial(peer, 'events', { search: `?group=${encodeURIComponent(group)}${after ? `&after=${after}${generation === undefined ? '' : `&generation=${generation}`}` : ''}`, signal });
    if (response.status !== 200) { await response.body?.cancel().catch(() => {}); throw new Error(`events 被拒：${response.status}`); }
    for await (const frame of coda.frames.read(response.body, { maxBytes: MAX_FRAME_BYTES })) {
      // 对端按它这一代（或旧版不分代）解读了这台所持的位置：这一帧的位置没有凭据，不推进游标，断开重新 pull。
      if (after && frame.generation !== generation) throw new Error('对端的重建代次变了');
      await host.receive(group, [...(Array.isArray(frame.events) ? frame.events : []), ...Object.values(frame.neighbors ?? {})]);
      if (typeof frame.cursor === 'string') await saveCursor(link, frame.cursor, frame.generation);
    }
  }

  // ---- 入站 ------------------------------------------------------------------------------------------------------------
  // 来访者给的位置没带代次、本机这群又重建过：证明不了它属于这一代日志（见文件头）。
  const unproven = async (group, after, generation) => after !== undefined && generation === undefined && await host.ledger().rebuilt(group);
  async function onInvite(request, ctx) {
    const peer = host.visitor(ctx.caller);
    if (!peer) return refuse(403, '不接受这位好友的邀请');
    const { group, events, admitHash } = (await readJson(request)) ?? {};
    if (!isGroupId(group) || !Array.isArray(events) || events.length > MAX_EVENTS || typeof admitHash !== 'string') return refuse(400, '邀请不合法');
    const { refusal } = await host.admitInvite(group, events, admitHash, peer);
    return refusal ? refuse(...refusal) : json(200, { ok: true });
  }

  async function onSync(request, ctx) {
    const peer = host.visitor(ctx.caller);
    if (!peer) return refuse(403, '不与这位好友同步');
    const body = await readJson(request);
    if (!isGroupId(body?.group)) return refuse(400, '群 ID 不合法');
    const { group } = body, info = await host.ledger().info(group), standing = host.standing(info, peer);
    if (!standing.self) return refuse(403, '本机不是这个群的成员');
    if (body.op === 'pull') {
      if (!standing.peer) return refuse(403, '来访者不是这个群的成员');
      if (await unproven(group, body.after, body.generation)) return refuse(409, UPGRADE);
      let page;
      try { page = await host.page(group, body.after, body.limit ?? PAGE, body.generation); } catch (e) { return refuse(400, e.message); }
      return json(200, { events: page.events, nextCursor: page.nextCursor, generation: page.generation, hasMore: page.more, neighbors: host.visibleNeighbors(info) });
    }
    if (body.op !== 'push') return refuse(400, '未知的 op');
    if (!Array.isArray(body.events) || body.events.length > MAX_EVENTS || (body.neighbors !== undefined && !Array.isArray(body.neighbors))) return refuse(400, '推送不合法');
    const records = [...body.events, ...(body.neighbors ?? [])];
    if (standing.peer) return json(200, { results: (await host.receive(group, records)).map(result => result.status) });
    const { refusal, results } = await host.enter(group, records, peer);
    return refusal ? refuse(...refusal) : json(200, { results });
  }

  async function onEvents(request, ctx) {
    const peer = host.visitor(ctx.caller), { group, after, generation: held } = ctx.input;
    if (!peer) return refuse(403, '不与这位好友同步');
    if (!host.canFollow(await host.ledger().info(group), peer)) return refuse(403, '双方须都是这个群的成员');
    if (await unproven(group, after, held)) return refuse(409, UPGRADE);
    const encoder = new TextEncoder(), sub = { group, peer, ended: false, wake() {}, close() {} };
    const body = new ReadableStream({
      start(controller) {
        let timer = null;
        const write = text => { try { controller.enqueue(encoder.encode(text)); } catch {} };
        const beat = () => { timer = setTimer(() => { write('\n'); beat(); }, heartbeatMs); };
        sub.close = () => { sub.ended = true; sub.wake(); };
        ctx.signal?.addEventListener('abort', sub.close, { once: true });
        subscribers.add(sub);
        write('\n');
        beat();
        (async () => {
          // 首页按本机这一代解读 after；之后带上一页的代次，流里换了代就从新一代开头给。
          let cursor = after, generation, shown = null;
          try {
            while (!sub.ended) {
              const woke = new Promise(resolve => { sub.wake = resolve; });
              const page = await host.page(group, cursor, PAGE, generation);
              // 导出之后、写帧之前再看一次：流没关、双方仍在籍、来访者没被拉黑且仍是直连好友。
              const info = await host.ledger().info(group);
              if (sub.ended || !host.canFollow(info, peer)) break;
              const neighbors = host.visibleNeighbors(info), seen = JSON.stringify(neighbors);
              if (page.events.length || seen !== shown) write(`${JSON.stringify({ events: page.events, neighbors, cursor: page.nextCursor, generation: page.generation })}\n`);
              shown = seen;
              cursor = page.nextCursor ?? cursor;
              generation = page.generation;
              if (!page.more) await woke;
            }
          } catch {} finally {
            sub.ended = true;
            subscribers.delete(sub);
            clearTimer(timer);
            ctx.signal?.removeEventListener('abort', sub.close);
            try { controller.close(); } catch {}
          }
        })();
      },
      cancel() { sub.close(); },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
  }

  // 断开对端 `test(peer)` 为真的出站同步、入站长读与出站 POST。
  function cut(test) {
    for (const link of [...links.values()]) if (test(link.peer)) link.end();
    for (const sub of [...subscribers]) if (test(sub.peer)) sub.close();
    abortSends(one => test(one.peer));
  }

  return {
    /** 登记三条流；每登记成功一条就记下，后面哪一步失败，dispose() 都能撤回已登记的。 */
    async serve() {
      handles.push(await coda.stream(GROUP_SYNC, 'invite', onInvite));
      handles.push(await coda.stream(GROUP_SYNC, 'sync', onSync));
      handles.push(await coda.stream(GROUP_SYNC, 'events', onEvents));
    },
    /** 撤回已登记的流，每条都撤，最后抛第一个失败。 */
    dispose: () => runAll(handles.map(handle => () => handle.dispose())),
    ensureLink,
    /** 断开键不在 `wanted` 里的出站同步。 */
    prune(wanted) { for (const [key, link] of links) if (!wanted.has(key)) link.end(); },
    pushOut,
    send,
    /** 群里有新入账：叫醒这个群的长读。 */
    wake(group) { for (const sub of subscribers) if (sub.group === group) sub.wake(); },
    /** 本人退了群：停掉这个群的出站同步、入站长读与 notice 以外的出站 POST。 */
    endGroup(group) {
      for (const link of [...links.values()]) if (link.group === group) link.end();
      for (const sub of [...subscribers]) if (sub.group === group) sub.close();
      abortSends(one => one.group === group && !one.notice);
    },
    cut,
    closeAll: () => cut(() => true),
    /** 缺名片而在退避的同步立即补拨。 */
    redial() { for (const link of links.values()) if (link.missing) link.retry(); },
    /** 到对端机器 `machine` 的这个群的同步：名片已发现或同步已建立为 `ready`，名片读不到为 `no_card`，其余 `pending`。 */
    reach(group, machine) {
      const link = links.get(keyOf(group, machine));
      return endpoint.has(machine) || link?.synced ? 'ready' : link?.missing ? 'no_card' : 'pending';
    },
  };
}
