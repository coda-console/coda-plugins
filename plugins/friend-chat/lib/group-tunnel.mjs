// 好友隧道（coda/accord@1 的 friend-tunnels）：本插件既是群内多跳的中继放行策略的所有者，也开放点对点附件端点 `attachment`（群与单聊共用）与单聊的 `typing`。
// - 任期：本机在籍的每个群按本人当前任期（termHash）持有一个 AbortController；退群、任期变化、换身份或引擎停止即 abort，
//   宿主随之断开借道本机的该群中继，本机作为终点在服务的该群端点流也一并销毁；
// - 中继：票据的 policy 是本插件、context 是群 ID，本机与路由上的源、目标、前后跳都是在籍的人公布过的机器且没拉黑，
//   前后两条边在群的双向邻接图里（前后跳因此都是本机实际绑定的直连好友），才放行并交出任期信号；
// - 拨号：按双向图取确定性最短路，建链前可换路且 effects 明确为 none 的失败排除坏边（宿主没指明哪条边就排除试过的整条路）重选，
//   至多 maxAttempts（1 到 3）次；建链后不重放。本机在该群的任期信号与调用方的 signal 一并管住换路、开通与交出的流，任一触发即销毁流；
// - 附件端点：只认宿主端到端认证的 peer（不看中继身份），请求是一行 `{ v: 1, sha256, offset? }` 加写半边结束，回一行响应头
//   `{ ok: true, sha256, size, offset? }` 再流式写从 offset 起的正文；请求超过 1 KiB 或带多余内容的，读到写半边结束后回
//   invalid_request（超过 8 KiB 直接强拆）。旧版不认 offset，回的头里没有它，正文从 0 起；
// - 单聊：context 是单聊会话 ID，一跳直连，不经中继。每位此刻可对话的好友有一个 AbortController，不再可对话即 abort，进出两向的单聊流都立即断开；
//   放行判断只在 `directFile` 一处，不放行的一律答 not_found。旧版端点不认单聊，拨过去是 denied；
// - 正在输入（端点 `typing`，只在单聊）：直连与放行同单聊附件，不放行的在 `authorize` 就拒。一次输入一条流，开着就是在输入：先一行 `{ v: 1 }`，之后每个空行是一次心跳，
//   不带任何内容；这一行超过 1 KiB、写了别的、心跳太密，或 8 秒没有心跳，都断开。同一位好友只留最新打了招呼的一条，没打招呼就关的不影响已有的；
// - 撤回：每次应答之前先等 `reclaim(context, sha256)` 把已生效的撤回落到附件存储上，没做成就断开、不给；正在传的由 `cutFile` 按（对话, 摘要）断开。
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { isAuthor } from '@coda-console/protocol/accord';
import { MAX_ATTACHMENT_BYTES, isSha256 } from './envelope.mjs';
import { isGroupId, nodeKey } from './group-events.mjs';
import { buildGroupGraph, edgeKey, findShortestGroupRoute, isReroutableTunnelError, routeKey } from './group-routing.mjs';
import { isDmId } from './identity.mjs';

export const PLUGIN = 'friend-chat', ATTACHMENT = 'attachment', TYPING = 'typing';
const MAX_REQUEST = 1024, MAX_REQUEST_DRAIN = 8 * 1024, MAX_HEAD = 4096, MAX_ATTEMPTS = 3, IDLE_MS = 60_000, ERROR_CODE = /^[a-z_]{1,64}$/;
const ENDPOINT = { plugin: PLUGIN, name: ATTACHMENT }, TYPING_ENDPOINT = { plugin: PLUGIN, name: TYPING };
// 正在输入：多久没心跳就断；心跳平均每秒至多一次，另许攒着 8 次一起到。
const TYPING_IDLE_MS = 8000, TYPING_SLACK = 8, NEWLINE = 0x0a;

/**
 * `coda`：插件宿主；`snapshot(group)`：本机此刻对这个群的路由视图 `{ selfAuthor, selfMachine, friends, blocked, groupState }`
 * （见 group-routing.mjs 的 buildGroupGraph），本机还没绑个人身份给 null；`direct()`：现读的此刻可对话的好友（group-accord.mjs 的
 * directPeers）；`attachments`：attachments.mjs 的存储；`reclaim(context, sha256)`：收回这个对话里撤回了的附件，要给的这份还收不回就抛出；`now`、`setTimer`、`clearTimer`：时钟，管取件停滞与在输入的心跳。
 */
export function createGroupTunnels(coda, { snapshot, direct, attachments, reclaim, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  // terms：在籍的群 → 本人任期与它的控制器；directs：此刻可对话的好友的单聊会话 ID → 控制器。
  // serving：正在应答的 { context, sha256, ctrl }。
  // typers：单聊会话 ID → 对方在输入的那条流（打过招呼的）；typing：谁在收，见 receiveTyping。
  const terms = new Map(), directs = new Map(), serving = new Set(), typers = new Map();
  let typing = null;
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const known = (graph, node) => isAuthor(node?.author) && graph.nodes.has(nodeKey(node));

  // 本机在籍、任期控制器还在的群的图；不在籍给 null。
  async function graphOf(group) {
    const term = terms.get(group), view = term && await snapshot(group);
    if (!view || terms.get(group) !== term || term.ctrl.signal.aborted) return null;
    const graph = buildGroupGraph(view);
    return graph.self ? { graph, term } : null;
  }

  async function relay(opening) {
    const { policy, context: group, route, hopIndex, source, target, prevHop, nextHop } = opening;
    if (policy !== PLUGIN || !isGroupId(group) || !Array.isArray(route) || !Number.isInteger(hopIndex)) return false;
    const found = await graphOf(group);
    if (!found) return false;
    const { graph, term } = found, me = route[hopIndex];
    if (!me || nodeKey(me) !== nodeKey(graph.self)) return false;
    if (![source, target, prevHop, nextHop].every(node => known(graph, node))) return false;
    const edges = graph.adjacency.get(nodeKey(me));
    if (!edges.includes(nodeKey(prevHop)) || !edges.includes(nodeKey(nextHop))) return false;
    return { allow: true, signal: term.ctrl.signal };
  }

  // 单聊在这里不拒：拒了对方分不清是旧版还是没有，放不放行由 directFile 判、答在响应头里。
  async function authorize(peer) {
    if (isDmId(peer.context)) return true;
    if (!isGroupId(peer.context)) return false;
    const found = await graphOf(peer.context);
    return Boolean(found) && known(found.graph, peer);
  }

  // 单聊放行，缺一不可：对端就是这段单聊的那位好友、此刻仍可对话，且这个摘要是本机在这段单聊里发出过的；否则给 null。
  async function directFile({ author, context }, ctrl, one) {
    if ((await direct()).get(context)?.author !== author) return null;
    // 刚变得可对话、控制器还没装上：断开让对方稍后再来，不误答没有。
    if (!ctrl) throw new Error('这段单聊还没就绪');
    return share({ conv: context }, one);
  }
  // 先收回再登记、再打开：之后才生效的撤回，要么已经让它打不开，要么由 cutFile 断开它。
  async function share(where, one) {
    await reclaim(one.context, one.sha256);
    serving.add(one);
    return attachments.openShared({ ...where, sha256: one.sha256 });
  }

  async function handle(peer, stream, { signal }) {
    const dm = isDmId(peer.context), term = terms.get(peer.context), ctrl = dm ? directs.get(peer.context) : term?.ctrl;
    if (!dm && !term) { stream.destroy(); return; }
    const one = { context: peer.context, sha256: null, ctrl: new AbortController() };
    const cut = AbortSignal.any([...(ctrl ? [ctrl.signal] : []), signal, one.ctrl.signal]), destroy = () => stream.destroy();
    cut.addEventListener('abort', destroy, { once: true });
    if (cut.aborted) destroy();
    try {
      // 至多留 1 KiB：超了只数字节、丢弃内容，等源端结束写半边再回 invalid_request；超过 8 KiB 视为滥用直接强拆。
      const chunks = [];
      let size = 0;
      // 读到 EOF 后还要往同一个流写回应：Node 24.23 起默认迭代器读完会销毁 Duplex（即使 allowHalfOpen），须关掉。
      for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_REQUEST_DRAIN) throw new Error('请求太长');
        if (size <= MAX_REQUEST) chunks.push(chunk);
      }
      const text = size <= MAX_REQUEST ? Buffer.concat(chunks).toString('utf8') : '';
      let request = null;
      if (text.endsWith('\n') && text.indexOf('\n') === text.length - 1) try { request = JSON.parse(text); } catch {}
      const { offset = 0 } = request ?? {};
      if (request?.v !== 1 || !isSha256(request.sha256) || !Number.isSafeInteger(offset) || offset < 0) {
        stream.end(`${JSON.stringify({ ok: false, code: 'invalid_request', message: '请求不合法' })}\n`);
        return;
      }
      one.sha256 = request.sha256;
      const file = dm ? await directFile(peer, ctrl, one) : await share({ group: peer.context, termHash: term.termHash }, one);
      if (!file) {
        stream.end(`${JSON.stringify({ ok: false, code: 'not_found', message: dm ? '附件不存在' : '附件不存在或未授权给本群' })}\n`);
        return;
      }
      // 对方留下的比整份还长，对不上，从头给。
      const start = offset > file.size ? 0 : offset;
      stream.write(`${JSON.stringify({ ok: true, sha256: file.sha256, size: file.size, ...(start ? { offset: start } : {}) })}\n`);
      await pipeline(file.createReadStream({ start }), stream, { signal: cut });
    } catch { stream.destroy(); } finally { serving.delete(one); cut.removeEventListener('abort', destroy); }
  }

  async function authorizeTyping({ author, context }) {
    return isDmId(context) && Boolean(typing?.ready()) && (await direct()).get(context)?.author === author;
  }
  const isHello = line => { try { return JSON.parse(line.toString('utf8'))?.v === 1; } catch { return false; } };
  async function handleTyping({ context }, stream, { signal }) {
    const ctrl = directs.get(context);
    if (!ctrl) { stream.destroy(); return; }
    const cut = AbortSignal.any([ctrl.signal, signal]), destroy = () => stream.destroy(), openedAt = now();
    cut.addEventListener('abort', destroy, { once: true });
    if (cut.aborted) destroy();
    let idle = null, head = Buffer.alloc(0), greeted = false, beats = 0;
    const renew = () => { clearTimer(idle); idle = setTimer(destroy, TYPING_IDLE_MS); };
    try {
      renew();
      for await (const chunk of stream) {
        let data = chunk;
        if (!greeted) {
          head = Buffer.concat([head, chunk]);
          const at = head.indexOf(NEWLINE);
          if ((at < 0 ? head.length : at) > MAX_REQUEST) break;
          if (at < 0) continue;
          if (!isHello(head.subarray(0, at))) break;
          greeted = true;
          typers.get(context)?.destroy();
          typers.set(context, stream);
          data = head.subarray(at + 1);
        }
        beats += data.length;
        if (beats > TYPING_SLACK + (now() - openedAt) / 1000 || data.some(byte => byte !== NEWLINE) || !typing?.ready()) break;
        renew();
        if (typers.get(context) === stream) typing.set(context, true);
      }
    } catch {} finally {
      clearTimer(idle);
      cut.removeEventListener('abort', destroy);
      stream.destroy();
      if (typers.get(context) === stream) { typers.delete(context); typing?.set(context, false); }
    }
  }

  // 开好的流交出去之后仍归 `cut` 管：触发即销毁。
  function held(stream, cut, reason) {
    const destroy = () => stream.destroy(fail('interrupted', reason));
    if (cut.aborted) destroy();
    else {
      cut.addEventListener('abort', destroy, { once: true });
      stream.once('close', () => cut.removeEventListener('abort', destroy));
    }
    return stream;
  }

  /**
   * 拨群友 `targetAuthor`（给了 `targetMachine` 就只拨那一台，否则拨他最近的一台）的端点 `endpoint`：取双向图上的最短路，建链前可换路的失败排除坏边（`err.edge` 指的那条；没指明就排除试过的
   * 整条路，不误伤路上的健康边）后重选，至多 `maxAttempts`（1 到 3，默认 3）次；不可换路的失败原样抛出。换不出别的路时，有一条回过
   * busy 就抛它，否则抛 no_route；拨满次数时，有一条回过 busy 就抛它，否则原样抛最后一次的失败。
   * 本机在该群的任期结束（退群、换身份、停机）或 `signal` 中止，都立即停止换路、取消开通，并销毁已交出的流。给已建好的 `Duplex`。
   */
  async function openGroupTunnel({ group, targetAuthor, targetMachine, endpoint, signal, maxAttempts = MAX_ATTEMPTS }) {
    if (!isGroupId(group)) throw fail('invalid_input', '群 ID 不合法');
    if (!isAuthor(targetAuthor)) throw fail('invalid_input', '对方须为 ed25519:… 公钥');
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS) throw fail('invalid_input', `maxAttempts 须为 1 到 ${MAX_ATTEMPTS} 的整数`);
    const found = await graphOf(group);
    if (!found) throw fail('invalid_state', '本机不是这个群的成员');
    const { graph, term } = found;
    if (targetAuthor === graph.self.author) throw fail('invalid_input', '不能拨自己');
    if (![...graph.nodes.values()].some(node => node.author === targetAuthor && (targetMachine === undefined || node.machine === targetMachine))) throw fail('invalid_state', '对方不是这个群的成员、已被拉黑，或那台电脑还没有公布过');
    const cut = signal ? AbortSignal.any([term.ctrl.signal, signal]) : term.ctrl.signal;
    const excludedEdges = new Set(), excludedRoutes = new Set();
    // busy：有一条路只是一时太忙，换不出别的路或拨满次数时抛它，调用方才知道过一会儿就行。
    let last = null, busy = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (cut.aborted) throw fail('aborted', '已取消，或本机在这个群的任期已结束');
      const picked = findShortestGroupRoute({ graph, targetAuthor, targetMachine, excludedEdges, excludedRoutes });
      if (!picked) throw busy ?? fail('no_route', `群里没有到对方的可用路径${last ? `（最后一次失败：${last.message}）` : ''}`);
      const { route, fullRoute } = picked;
      let stream;
      try {
        stream = await coda.openTunnel({ route, endpoint, ...(route.length >= 2 ? { policy: PLUGIN } : {}), context: group, signal: cut });
      } catch (e) {
        if (!isReroutableTunnelError(e)) throw e;
        last = e;
        if (e.code === 'busy') busy = e;
        if (Number.isInteger(e.edge) && e.edge >= 0 && e.edge < route.length) excludedEdges.add(edgeKey(nodeKey(fullRoute[e.edge]), nodeKey(fullRoute[e.edge + 1])));
        else excludedRoutes.add(routeKey(fullRoute));
        continue;
      }
      return held(stream, cut, '隧道已中断：已取消，或本机在这个群的任期已结束');
    }
    throw busy ?? last ?? fail('no_route', '群里没有到对方的可用路径');
  }

  // 直连拨好友 `author` 的机器 `machine` 的端点 `endpoint`：须是此刻可对话的好友、且这台机器此刻绑定着，否则 invalid_state（稍后再来）。
  async function openDirectTunnel({ author, machine, endpoint, signal }) {
    const [conv, friend] = [...await direct()].find(([, one]) => one.author === author) ?? [], ctrl = directs.get(conv);
    if (!ctrl || !friend.machines.has(machine)) throw fail('invalid_state', '这台机器此刻不是可对话的好友绑定着的，稍后再来');
    const cut = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal;
    const stream = await coda.openTunnel({ route: [{ author, machine }], endpoint, context: conv, signal: cut });
    return held(stream, cut, '隧道已中断：已取消，或对方不再是可对话的好友');
  }

  /**
   * 在开好的端点流上取附件：从 `offset` 起要，先 `start(from)` 说对方从哪给起（`offset`，或 0：旧版不认 offset，也可能是对方认为对不上），
   * 再按到达顺序逐段 `write(chunk)`（可返回 Promise，等它再读下一段）。只核对长度，给 `{ sha256, size }`；整份的摘要由调用方核对。
   * 给了描述里写的 `size`，对方报的大小与它不符就是 integrity_error；对方一分钟没再给一个字节就断开，算 interrupted。
   */
  async function pull(stream, { sha256, size, offset = 0 }, { start, write }) {
    let head = null, buffered = Buffer.alloc(0), received = 0, idle = null;
    const renew = () => {
      clearTimer(idle);
      idle = setTimer(() => stream.destroy(fail('interrupted', '对方停住了，稍后再取')), IDLE_MS);
    };
    try {
      renew();
      stream.end(`${JSON.stringify({ v: 1, sha256, ...(offset ? { offset } : {}) })}\n`);
      for await (const chunk of stream) {
        renew();
        let data = chunk;
        if (!head) {
          buffered = Buffer.concat([buffered, chunk]);
          const at = buffered.indexOf(0x0a);
          if (at < 0 ? buffered.length > MAX_HEAD : at > MAX_HEAD) throw fail('integrity_error', '附件响应头太长');
          if (at < 0) continue;
          head = responseHead(buffered.subarray(0, at), sha256, offset);
          if (head.size !== (size ?? head.size)) throw fail('integrity_error', '附件大小与描述不符');
          received = head.offset ?? 0;
          await start(received);
          data = buffered.subarray(at + 1);
        }
        if (!data.length) continue;
        received += data.length;
        if (received > head.size) throw fail('integrity_error', '附件比声明的长');
        await write(data);
      }
    } catch (e) { stream.destroy(); throw e; } finally { clearTimer(idle); }
    if (!head) throw fail('integrity_error', '没收到附件响应头');
    if (received !== head.size) throw fail('integrity_error', '附件不完整');
    return { sha256, size: head.size };
  }
  function responseHead(line, sha256, offset) {
    let head = null;
    try { head = JSON.parse(line.toString('utf8')); } catch {}
    if (head?.ok === false) throw fail(ERROR_CODE.test(head.code) ? head.code : 'not_found', typeof head.message === 'string' ? head.message : '对方没有给出附件');
    if (head?.ok !== true || head.sha256 !== sha256 || !Number.isSafeInteger(head.size) || head.size < 1 || head.size > MAX_ATTACHMENT_BYTES
      || ![0, offset].includes(head.offset ?? 0)) {
      throw fail('integrity_error', '附件响应头不合法');
    }
    return head;
  }

  /** 经群内隧道向群友 `fromAuthor` 的机器 `fromMachine`（签发那条消息的那台；没给就取最近的一台）取授权给本群的附件：`{ group, fromAuthor, fromMachine?, sha256, size?, offset?, signal? }`，写进 `sink`（见 pull）。 */
  async function pullGroupAttachment({ group, fromAuthor, fromMachine, sha256, size, offset, signal }, sink) {
    if (!isSha256(sha256)) throw fail('invalid_input', 'sha256 须为 64 位小写十六进制');
    return pull(await openGroupTunnel({ group, targetAuthor: fromAuthor, targetMachine: fromMachine, endpoint: ENDPOINT, signal }), { sha256, size, offset }, sink);
  }

  /**
   * 直连向好友取单聊附件：`{ author, machine, sha256, size?, offset?, signal? }`，`machine` 是发出那条消息的机器（正文里写的），写进 `sink`（见 pull）。
   * 只有 not_found 是对方明确说没有；denied（旧版不认单聊）、invalid_state、对方不在线等都是还没取到，过后再来。
   */
  async function pullDirectAttachment({ author, machine, sha256, size, offset, signal }, sink) {
    return pull(await openDirectTunnel({ author, machine, endpoint: ENDPOINT, signal }), { sha256, size, offset }, sink);
  }

  /** 经群内隧道向群友 `fromAuthor` 取授权给本群的附件，长度与 sha256 都对上才给 `{ sha256, size, bytes }`。 */
  async function fetchGroupAttachment(options) {
    const chunks = [], { sha256, size } = await pullGroupAttachment(options, { start() {}, write(chunk) { chunks.push(chunk); } }), bytes = Buffer.concat(chunks);
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw fail('integrity_error', '附件摘要不符');
    return { sha256, size, bytes };
  }

  return {
    /** 向宿主登记中继策略与各端点，给 `{ dispose() }`。 */
    serve: () => coda.serveTunnel({ relay, endpoints: { [ATTACHMENT]: { authorize, handle }, [TYPING]: { authorize: authorizeTyping, handle: handleTyping } } }),
    /** 对齐本机在籍的群与本人任期：`active` 是 `Map<group, termHash>`；不在里面或任期变了的旧控制器 abort。 */
    setTerms(active) {
      for (const [group, term] of terms) if (active.get(group) !== term.termHash) { term.ctrl.abort(); terms.delete(group); }
      for (const [group, termHash] of active) if (!terms.has(group)) terms.set(group, { termHash, ctrl: new AbortController() });
    },
    endGroup(group) { terms.get(group)?.ctrl.abort(); terms.delete(group); },
    endAll() { for (const term of terms.values()) term.ctrl.abort(); terms.clear(); },
    /** 对齐此刻可对话的好友：`convs` 是他们的单聊会话 ID；不在里面的旧控制器 abort，进行中的单聊取件随即断开。 */
    setDirect(convs) {
      const wanted = new Set(convs);
      for (const [conv, ctrl] of directs) if (!wanted.has(conv)) { ctrl.abort(); directs.delete(conv); }
      for (const conv of wanted) if (!directs.has(conv)) directs.set(conv, new AbortController());
    },
    /** 断开正在对外给的附件 `sha256`，只断对话 `context` 里的。 */
    cutFile(context, sha256) { for (const one of serving) if (one.context === context && one.sha256 === sha256) one.ctrl.abort(); },
    openGroupTunnel,
    pullGroupAttachment,
    pullDirectAttachment,
    /** 直连向好友 `peer` 的机器 `machine` 开一条「在输入」的流，给 `Duplex`；怎么写见 typing.mjs。 */
    openTyping: ({ peer, machine, signal }) => openDirectTunnel({ author: peer, machine, endpoint: TYPING_ENDPOINT, signal }),
    /** 谁来收好友的「在输入」：`ready()` 是此刻收不收，`set(conv, on)` 每次心跳与断开时调；给 `{ dispose() }`，之后一律不收。 */
    receiveTyping(sink) { typing = sink; return { dispose() { typing = null; } }; },
    fetchGroupAttachment,
  };
}
