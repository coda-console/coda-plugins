// 好友事实同步 friends/graph-sync@1：把好友事实库（lib/friend-facts-store.mjs）里的已验签 coda/friend-claim / coda/friend-close
// 按 claim / reserve / close 三层 Head 做集合对齐。服务范围是本机 coda/accord@1 local 记录锚定的个人根 selfRoot，未绑根时已登记的服务与协议操作答 unavailable。
// 三条通路，请求都是 scan / fetch / push（加只读的 legacy-candidates），事实库照样逐条重验签名：
// - 具名服务 `graph-sync`（Mac / iPhone 原生客户端，POST /v1 的 JSON 信封）：只认本机机主的人证（caller.principal.subject === selfRoot），
//   push 按本人提交（source = "author"，配额生效），只收 selfRoot 自己的 claim / close；
// - 协议操作（同空间的 friends ↔ friends）：只认本插件的调用，push 按副本（source = "replica"）收；本机按对方的记录自动双向对齐；
// - 好友隧道端点 `graph-sync`（跨空间的直连好友，单跳，不经中继）：只放行本机实际绑定的直连好友机器，范围钉死在 {selfRoot, 对方根身份} 这一对，
//   不给 legacy-candidates；本机证书有效时也主动拨这些好友对齐，一轮对齐只开一条隧道，在上面顺序一问一答多帧；
//   外拨隧道全局至多 MAX_TUNNEL_CONCURRENCY 条（宿主单作者外拨上限 4，给 friend-chat 留余量），每轮从递增的轮转起点排队，不让固定顺序饿死后面的好友。
// 任期：当前 selfRoot 与每条有效直连链路各有一个 AbortController，换根、解绑即 abort，在途的隧道与对齐立即中断，不再落库、不再外推。
// legacy-candidates 只从 Accord 的好友行投出历史 joinLink 好友，不写事实库、不签任何记录（补签只能由本人在客户端做）。
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { FRIEND_FACTS_DB, PAGE_MAX, openFriendFactsStore } from './friend-facts-store.mjs';
import { CLAIM_KIND, CLOSE_KIND, factOf, higher } from './friend-graph.mjs';
import { rootChannels } from './session-read.mjs';

export const GRAPH_SYNC = 'friends/graph-sync@1';
export const SERVICE = 'graph-sync';
export const TUNNEL_CONTEXT = 'friends-graph-sync-v1';
export const MAX_FRAME = 256 * 1024;
const PLUGIN = 'friends';
const OPS = ['scan', 'fetch', 'push', 'legacy-candidates'];
const TUNNEL_OPS = ['scan', 'fetch', 'push'];
const LANES = ['claim', 'reserve', 'close'];
const WIRE_CODES = ['invalid_input', 'forbidden', 'unavailable'];
const SHAPES = { scan: ['cursor', 'limit', 'peer'], fetch: ['epoch', 'heads', 'peer'], push: ['items', 'peer'], 'legacy-candidates': ['after', 'limit', 'peer'] };
const TUNNEL_TIMEOUT_MS = 30_000;
const MAX_TUNNEL_CONCURRENCY = 2;
const ADMIT_MS = 15_000;
const SCAN_RETRIES = 3;
const MAX_BUFFERED_PUSH = 1024;
const KEY = /^ed25519:[0-9a-f]{64}$/, EPOCH = /^[0-9a-f]{32}$/, SIG = /^[0-9a-f]{128}$/;

const isKey = value => typeof value === 'string' && KEY.test(value);
const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value, keys) => isPlain(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const nonEmpty = value => typeof value === 'string' && value.length > 0;
const pageOk = value => Number.isSafeInteger(value) && value >= 1 && value <= PAGE_MAX;
const headOk = head => hasKeys(head, ['author', 'id', 'lane', 'sig', 'version']) && LANES.includes(head.lane) && isKey(head.author)
  && typeof head.id === 'string' && Number.isSafeInteger(head.version) && head.version >= 0 && typeof head.sig === 'string' && SIG.test(head.sig);
const accepted = outcome => outcome === 'stored' || outcome === 'known';
const itemOk = item => hasKeys(item, ['lane', 'record']) && LANES.includes(item.lane) && isPlain(item.record);
// Head 的键：合法记录的 lane、author、id 都是可见 ASCII，键的字符串序就是事实库 scan 的 (lane, author, id) 序。
const headKey = head => `${head.lane}\n${head.author}\n${head.id}`;
// fetch 的一项正是所要的 Head：层、种类、作者、键（reserve 的键是 "<对方>/<roundId>"）、版本与签名逐项一致。
const fetchedAs = (item, head) => itemOk(item) && item.lane === head.lane && typeof item.record.id === 'string'
  && item.record.kind === (head.lane === 'close' ? CLOSE_KIND : CLAIM_KIND) && item.record.author === head.author
  && (head.lane === 'reserve' ? typeof item.record.body?.roundId === 'string' && `${item.record.id}/${item.record.body.roundId}` === head.id : item.record.id === head.id)
  && item.record.version === head.version && item.record.sig === head.sig;
const batches = list => Array.from({ length: Math.ceil(list.length / PAGE_MAX) }, (_, i) => list.slice(i * PAGE_MAX, (i + 1) * PAGE_MAX));
const ascii = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 本机 Accord 记录锚定的个人根：状态里有个人根证书（非空对象），证书的 root 是合法公钥且等于 spec.author，证书的 key（本机机器钥匙）不是 root；否则 null。
 * 本机没绑个人根时 spec.author 是机器公钥、certificate 为 null，不算。
 */
export function selfRootOf(accord) {
  const author = accord?.spec?.author, cert = accord?.status?.certificate;
  if (!isPlain(cert) || !isKey(cert.root) || cert.root !== author || (isKey(cert.key) && cert.key === cert.root)) return null;
  return author;
}

/**
 * 本机实际绑定、对方已用个人根证书认证的好友链路（邀请方的 node 与加入方的 link 都算）：已绑定、已认证、无冲突、node 非空，
 * 对方根身份（bindingAuthor ?? author）与机器都是合法公钥，根身份不是本人、也不是对方机器本身（排除裸机器绑定）。
 */
export function boundLinks(accord, selfRoot) {
  const friends = Array.isArray(accord?.status?.friends) ? accord.status.friends : [];
  return friends.flatMap(friend => {
    if (friend?.bound !== true || friend.certified !== true || friend.conflict === true || !nonEmpty(friend.node) || !isKey(friend.machine)) return [];
    const peerRoot = friend.bindingAuthor ?? friend.author;
    return isKey(peerRoot) && peerRoot !== selfRoot && peerRoot !== friend.machine ? [{ peerRoot, machine: friend.machine, node: friend.node, linkId: friend.linkId }] : [];
  });
}

/**
 * 存量 joinLink 好友的待补签候选（纯投影）：按对方根身份聚合各条机器链路（按 node、linkId、machine 排序去重；
 * 邀请方一侧的 node 通道没有 linkId，给空字符串），候选按 peerRoot ASCII 升序，`after` 之后取 `limit` 条，后面还有就给 nextAfter。
 */
export function legacyCandidates(accord, selfRoot, { after, limit }) {
  const byPeer = new Map();
  for (const { peerRoot, machine, node, linkId: raw } of boundLinks(accord, selfRoot)) {
    if (after !== null && peerRoot <= after) continue;
    const linkId = typeof raw === 'string' ? raw : '';
    if (!byPeer.has(peerRoot)) byPeer.set(peerRoot, new Map());
    byPeer.get(peerRoot).set(`${node}\n${linkId}\n${machine}`, { node, linkId, machine });
  }
  const peers = [...byPeer.keys()].sort(ascii), page = peers.slice(0, limit);
  return {
    candidates: page.map(peerRoot => ({ selfRoot, peerRoot,
      links: [...byPeer.get(peerRoot).values()].sort((a, b) => ascii(a.node, b.node) || ascii(a.linkId, b.linkId) || ascii(a.machine, b.machine)) })),
    nextAfter: peers.length > limit ? page.at(-1) : null,
  };
}

// 按 LF 逐帧读：每帧至多 MAX_FRAME 字节（超了抛错）；流结束时还剩不成帧的字节，给一次 null。
async function* frames(chunks) {
  let buffered = Buffer.alloc(0);
  for await (const chunk of chunks) {
    buffered = Buffer.concat([buffered, chunk]);
    for (let at; (at = buffered.indexOf(0x0a)) >= 0;) {
      if (at > MAX_FRAME) throw new Error('同步帧太长');
      yield buffered.subarray(0, at).toString('utf8');
      buffered = buffered.subarray(at + 1);
    }
    if (buffered.length > MAX_FRAME) throw new Error('同步帧太长');
  }
  if (buffered.length) yield null;
}

function writeFrame(stream, envelope) {
  const line = JSON.stringify(envelope) + '\n';
  if (Buffer.byteLength(line) > MAX_FRAME) throw new Error('同步帧太长');
  return stream.write(line);
}

// 写缓冲排空（drain）；流出错、关闭或 `signal` 中止就放弃。
function drained(stream, signal) {
  return new Promise((resolve, reject) => {
    const done = error => {
      stream.off('drain', drain).off('error', done).off('close', closed);
      signal.removeEventListener('abort', closed);
      if (error) reject(error); else resolve();
    };
    const drain = () => done(), closed = () => done(new Error('隧道在等写缓冲排空时断开'));
    stream.on('drain', drain).on('error', done).on('close', closed);
    signal.addEventListener('abort', closed, { once: true });
    if (signal.aborted || stream.destroyed) closed();
  });
}

// 请求体至多 MAX_FRAME 字节；超了给 null。
async function readBody(request) {
  const parts = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > MAX_FRAME) return null;
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString('utf8');
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const idOf = envelope => (isPlain(envelope) && nonEmpty(envelope.id) ? envelope.id : null);
const parse = text => { try { return JSON.parse(text); } catch { return null; } };

/**
 * `dir`：插件状态目录（没有就不开事实库、撤回 local 记录）；`debounceMs`：本机有新事实后多久再对齐一轮；`intervalMs`：后台对账周期；
 * `replicaTimeoutMs`：同空间副本单次 query / call 至多等多久（也作为 `timeout` 交给宿主）；`maxPositionPages`：一轮对齐至多扫对方多少页 Head，
 * 扫不完就记下续扫位置，下一轮接着扫；`maxResumePeers`：至多给多少个对方记续扫位置，记满了新来的不挤掉已记的。
 * 给 { onAccord, start, stop, sync, rounds, receiverRounds, providerRounds, providerHintRounds }：onAccord 接网关转来的本机 Accord 事件；sync 立即对齐一轮全部同空间副本与直连好友（等它们跑完）。
 */
export function createGraphSync(coda, { dir, debounceMs = 2_000, intervalMs = 10 * 60_000, replicaTimeoutMs = 15_000, maxPositionPages = 1024, maxResumePeers = 256 } = {}) {
  const fail = (code, message, effects = 'none') => coda.error(code, message, { effects });
  const invalid = () => fail('invalid_input', '同步请求不合法');
  const interrupted = () => fail('interrupted', '身份或好友绑定已变，这一轮同步中止', 'unknown');
  const halt = new AbortController(), handles = [], replicas = new Map(), flights = new Map(), kicked = new Set(), linkTerms = new Map(), admitted = new Map(), resumes = new Map();
  let accord = null, selfRoot = null, store = null, started = false, stopped = false, published, publishing = Promise.resolve(), linksSeen = '', debounce = null, interval = null;
  let rootTerm = new AbortController(), rotation = 0, tunnelsBusy = 0, linkGenerations = 0;
  const tunnelQueue = [];
  const active = () => started && !stopped && store !== null;
  const linkKey = (peerRoot, machine) => `${peerRoot}\n${machine}`;

  // 只记本任期已完整对齐过的生效轮次。事实仍以库为准，链路任期单独约束当次路径。
  const aligned = new Map();
  // 本机证书任期只约束主动直连对齐和网关操作。入站仍按根和链路收取关轮等事实。
  let certTerm = new AbortController(), certSeen = '';
  function invalidate(peer) {
    const round = aligned.get(peer);
    aligned.delete(peer);
    round?.end.abort();
    toldPairs();
  }
  // 封装助手登记转给宿主的当前生效事实：事实库里本机根的每一对生效轮次，附双方当前声明（本机根在前），由宿主重新验签折叠。
  // 持有机未必直连对方，这里不要求本任期对齐。aligned 是这一对在本任期已对齐，links 是对方各台机器当前的绑定代次
  // （解绑再绑即换代），宿主按实际来机核这两项。任一对增减、换轮、换声明、对齐或绑定代次变化时通知。
  const pairWatchers = new Set();
  function toldPairs() {
    for (const changed of [...pairWatchers]) changed();
  }
  function pairs() {
    const root = selfRoot, out = [];
    if (!active() || root === null || accord?.status?.certificate?.active !== true) return { root, pairs: out };
    const peers = new Set();
    for (let cursor = null, page; !page || cursor !== null; cursor = page.nextCursor) {
      page = store.scan({ servedRoot: root, peer: null, cursor, limit: PAGE_MAX });
      if (page.reset) return { root, pairs: out };
      for (const head of page.heads) if (head.lane === 'claim' && head.author === root) peers.add(head.id);
    }
    for (const peer of peers) {
      const pair = store.foldPair(root, peer, true);
      const round = aligned.get(peer), links = [];
      for (const [key, term] of linkTerms) {
        const at = key.indexOf('\n');
        if (key.slice(0, at) === peer && !term.signal.aborted) links.push({ machine: key.slice(at + 1), generation: term.generation });
      }
      if (pair.state === 'active' && pair.claims) out.push({ claims: pair.claims,
        aligned: round?.roundId === pair.roundId && !round.signal.aborted, links });
    }
    return { root, pairs: out };
  }
  function watchPairs(changed) {
    pairWatchers.add(changed);
    return () => pairWatchers.delete(changed);
  }
  function folded(peer) {
    const pair = store.foldPair(selfRoot, peer);
    return pair.state === 'active' ? pair.roundId : null;
  }
  const roundsFor = role => ({
    get signal() { return certTerm.signal; },
    current(root, peer, machine) {
      const round = aligned.get(peer);
      if (!round || !active() || root !== selfRoot || accord.status.certificate.active !== true) return null;
      const hint = role === 'provider-hint';
      if (hint && machine !== undefined) return null;
      if (role === 'provider' && !isKey(machine)) return null;
      let signal = round.signal;
      if (machine !== undefined) {
        const link = linkTerms.get(linkKey(peer, machine));
        if (!link) return null;
        // 宿主复核时比较信号身份。解绑后同机重绑也会取得新信号。
        if (!round.byLink.has(link)) round.byLink.set(link, AbortSignal.any([round.signal, link.signal]));
        signal = round.byLink.get(link);
      }
      const withClaims = hint || role === 'provider' || (role === 'receiver' && machine !== undefined);
      const pair = store.foldPair(root, peer, withClaims);
      if (pair.roundId !== round.roundId) return null;
      const current = { roundId: round.roundId, signal };
      if (!pair.claims) return current;
      // active 对按本机根在前折叠。B 核提示和互认时都由 P 签本机声明，与邀请方向无关。
      const [local, remote] = pair.claims;
      return role === 'receiver'
        ? { ...current, closed: false, receiver: local, provider: remote }
        : { ...current, closed: false, provider: local, receiver: remote };
    },
  });

  function malformed(key) {
    resumes.delete(key);
    return fail('unavailable', '对方的同步应答不合法', 'unknown');
  }
  const ready = () => {
    if (!active() || selfRoot === null) throw fail('unavailable', '这台还没有绑定个人身份，或没有插件状态目录，好友事实不同步');
    return selfRoot;
  };
  function checkInput(op, input) {
    const ok = hasKeys(input, SHAPES[op]) && (input.peer === null || isKey(input.peer)) && (
      op === 'scan' ? (input.cursor === null || typeof input.cursor === 'string') && pageOk(input.limit)
        : op === 'fetch' ? typeof input.epoch === 'string' && EPOCH.test(input.epoch) && Array.isArray(input.heads) && pageOk(input.heads.length) && input.heads.every(headOk)
          : op === 'push' ? Array.isArray(input.items) && pageOk(input.items.length) && input.items.every(itemOk)
            : input.peer === null && (input.after === null || isKey(input.after)) && pageOk(input.limit));
    if (!ok) throw invalid();
  }

  // 在本机事实库上做一个操作：`peer` 是事实库的范围（null 为本人的全部），`source` 是 push 的来源。
  function perform(op, input, { peer, source }) {
    const servedRoot = ready();
    if (op === 'scan') return store.scan({ servedRoot, peer, cursor: input.cursor, limit: input.limit });
    if (op === 'fetch') return store.fetch({ servedRoot, peer, epoch: input.epoch, heads: input.heads });
    if (op === 'push') return pushLocal(input.items, peer, source);
    return legacyCandidates(accord, servedRoot, input);
  }
  function pushLocal(items, peer, source) {
    const result = store.push({ servedRoot: ready(), peer, items, source });
    const touched = new Set();
    result.results.forEach((outcome, i) => {
      if (outcome !== 'stored') return;
      touched.add(items[i].record.author);
      touched.add(factOf(items[i].record).peer);
    });
    for (const other of touched) {
      const round = aligned.get(other);
      if (round && folded(other) !== round.roundId) invalidate(other);
    }
    if (touched.size) {
      toldPairs();
      kick(touched);
    }
    return result;
  }

  // 信封：顶层只收 { v: 1, id, op, input }；业务拒绝只给线上约定的三个 code，effects 只有 none 与 unknown。
  function answer(envelope, ops, run) {
    try {
      if (!hasKeys(envelope, ['id', 'input', 'op', 'v']) || envelope.v !== 1 || !ops.includes(envelope.op) || !isPlain(envelope.input)) throw invalid();
      return { ok: true, result: run(envelope.op, envelope.input) };
    } catch (e) {
      return { ok: false, error: { code: WIRE_CODES.includes(e?.code) ? e.code : 'unavailable', effects: e?.effects === 'none' ? 'none' : 'unknown' } };
    }
  }

  // ---- 通路一：原生客户端的具名服务 ----
  async function service(request, { caller } = {}) {
    if (new URL(request.url).pathname !== '/v1') return new Response(null, { status: 404 });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
    const text = await readBody(request);
    if (text === null) return new Response(null, { status: 413 });
    const envelope = parse(text), id = idOf(envelope);
    if (id === null) return new Response(null, { status: 400 });
    return json(200, { v: 1, id, ...answer(envelope, OPS, (op, input) => {
      const root = ready();
      if (caller?.plugin || caller?.friend || caller?.principal?.owner !== true || caller.principal.subject !== root) throw fail('forbidden', '只有本机机主本人能同步好友事实');
      checkInput(op, input);
      if (input.peer !== null) throw invalid();
      return perform(op, input, { peer: null, source: 'author' });
    }) });
  }

  // ---- 通路二：同空间的协议操作 ----
  function protocolHandler(op) {
    return (input, { caller } = {}) => {
      if (caller?.plugin !== PLUGIN || caller.friend) throw fail('forbidden', '好友事实只同步给同空间的好友插件');
      const root = ready();
      // 旧版同空间请求没有 expectedRoot。新版逐次核对，目录滞后时也不能跨根读写。
      if (isPlain(input) && Object.hasOwn(input, 'expectedRoot')) {
        const { expectedRoot, ...fields } = input;
        if (expectedRoot !== root) throw fail('forbidden', '目标当前服务的个人根已变');
        input = fields;
      }
      checkInput(op, input);
      return perform(op, input, { peer: input.peer, source: 'replica' });
    };
  }

  // ---- 通路三：直连好友的单跳隧道 ----
  // 多跳中继隧道宿主必带 policy，一律不放行。放行时按 tunnelId 记下此刻的任期，交付（handleTunnel）只认这一份：
  // 期间换根、解绑或 15 秒没交付就作废。tunnelId 只在来源机器内唯一，凭据按 (根身份, 机器, tunnelId) 记，同号已在等交付的拒绝。
  const admitKey = peer => `${peer.author}\n${peer.machine}\n${peer.tunnelId}`;
  function authorize(peer) {
    const term = linkTerms.get(linkKey(peer.author, peer.machine));
    if (store === null || selfRoot === null || peer.context !== TUNNEL_CONTEXT || peer.policy !== undefined || (peer.hops !== undefined && peer.hops !== 1)
      || !isKey(peer.author) || peer.author === selfRoot || !term) return false;
    if (peer.tunnelId !== undefined) {
      const key = admitKey(peer), entry = { root: selfRoot, rootSignal: rootTerm.signal, linkSignal: term.signal };
      if (admitted.has(key)) return false;
      AbortSignal.any([entry.rootSignal, entry.linkSignal, AbortSignal.timeout(ADMIT_MS)]).addEventListener('abort', () => {
        if (admitted.get(key) === entry) admitted.delete(key);
      }, { once: true });
      admitted.set(key, entry);
    }
    return true;
  }
  // 一条连接顺序一问一答：每收到一行请求就回一行；对端结束写半边时结束本端。每帧 30 秒内要到，
  // 本机换根、这条链路解绑或停用即断开，此后不再处理任何请求。
  async function handleTunnel(peer, stream, { signal }) {
    let admit;
    if (peer.tunnelId !== undefined) {
      admit = isKey(peer.machine) ? admitted.get(admitKey(peer)) : undefined;
      admitted.delete(admitKey(peer));
    } else {
      const term = linkTerms.get(linkKey(peer.author, peer.machine));
      admit = term && { root: selfRoot, rootSignal: rootTerm.signal, linkSignal: term.signal };
    }
    if (!admit || admit.rootSignal.aborted || admit.linkSignal.aborted || selfRoot !== admit.root) return void stream.destroy();
    const cut = AbortSignal.any([signal, halt.signal, admit.rootSignal, admit.linkSignal]), destroy = () => stream.destroy();
    let timer = null;
    const arm = () => { clearTimeout(timer); timer = setTimeout(destroy, TUNNEL_TIMEOUT_MS); timer.unref?.(); };
    cut.addEventListener('abort', destroy, { once: true });
    if (cut.aborted) destroy();
    arm();
    try {
      // 读到写半边结束后还要往同一个流写：Node 24.23 起默认迭代器读完会销毁 Duplex，须关掉。
      for await (const line of frames(stream.iterator({ destroyOnReturn: false }))) {
        if (cut.aborted || selfRoot !== admit.root) throw interrupted();
        const envelope = line === null ? null : parse(line), id = idOf(envelope);
        const reply = id === null ? { ok: false, error: { code: 'invalid_input', effects: 'none' } } : answer(envelope, OPS, (op, input) => {
          if (!TUNNEL_OPS.includes(op)) throw fail('forbidden', '好友隧道不给待补签候选');
          const root = ready();
          checkInput(op, input);
          if (input.peer !== null && input.peer !== root && input.peer !== peer.author) throw invalid();
          return perform(op, input, { peer: peer.author, source: 'replica' });
        });
        // 写缓冲满了先等排空，再读下一帧请求；等的时候仍受这一帧的超时与 cut 管。
        const flowing = writeFrame(stream, { v: 1, id, ...reply });
        arm();
        if (!flowing) await drained(stream, cut);
      }
      stream.end();
    } catch { stream.destroy(); } finally {
      clearTimeout(timer);
      cut.removeEventListener('abort', destroy);
    }
  }
  // 一轮对齐用的一条隧道：ask 顺序写一行请求、读一行应答，每帧 30 秒；`signal` 中止即断开。
  async function openSession(link, signal, key) {
    const stream = await coda.openTunnel({ route: [{ author: link.peerRoot, machine: link.machine }], endpoint: { plugin: PLUGIN, name: SERVICE },
      context: TUNNEL_CONTEXT, signal });
    const replies = frames(stream), closed = new Promise(resolve => stream.once('close', resolve));
    return {
      async ask(op, input) {
        const id = randomUUID(), timer = setTimeout(() => stream.destroy(), TUNNEL_TIMEOUT_MS);
        timer.unref?.();
        try {
          if (!writeFrame(stream, { v: 1, id, op, input })) await drained(stream, signal);
          const { value } = await replies.next(), reply = typeof value === 'string' ? parse(value) : null;
          if (reply?.v !== 1 || reply.id !== id) throw malformed(key);
          if (reply.ok === true && hasKeys(reply, ['v', 'id', 'ok', 'result'])) return reply.result;
          if (reply.ok !== false || !hasKeys(reply, ['v', 'id', 'ok', 'error']) || !hasKeys(reply.error, ['code', 'effects'])
            || !WIRE_CODES.includes(reply.error.code) || !['none', 'unknown'].includes(reply.error.effects)) throw malformed(key);
          throw fail(reply.error.code, '好友拒绝了同步请求', reply.error.effects);
        } finally { clearTimeout(timer); }
      },
      // 等流的 close 事件发出再返回，外拨名额随后才让给下一条，不和宿主的并发计数打架。
      async close() {
        stream.end();
        stream.destroy();
        await closed;
      },
    };
  }

  // ---- 双向对齐 ----
  function localHeads(peer) {
    const servedRoot = ready(), heads = new Map();
    let cursor = null;
    do {
      const page = store.scan({ servedRoot, peer, cursor, limit: PAGE_MAX });
      for (const head of page.heads) heads.set(headKey(head), head);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return heads;
  }
  // 一轮：边分页扫对方边拉回这一页里本机没有或较旧的 Head，同时按同一顺序走本机这一轮开始时的 Head，
  // 把落在这一页区间（上一页末尾, 这一页末尾]（末页到本机末尾）里、对方缺的或较旧的本机键记进待推。
  // `key` 是对方（同空间副本或直连链路）的单飞键，`remotePeer` 是发给对方的 input.peer，`peer` 是本机事实库的范围；
  // `signal` 是起始时的任期（selfRoot 与链路），`valid` 核对目标仍可同步：每次问对方之前、拿回应答之后都核一遍，失效就中止，不落库、不外推。
  // 读库、落库之前紧挨着再同步核一次（ask 返回到这里之间还隔着微任务）。
  // 每页校验结构、本轮游标不重复、Head 的键严格递增（续扫时首条须大于上次的末尾），不对就抛错结束这一轮（续扫位置一并作废）。
  // 结束条件：扫完（末页）就把待推连同本机尾部推过去；非末页待推攒到 MAX_BUFFERED_PUSH 就先推这批、从头再来；
  // 一轮扫满 maxPositionPages 页还没完就只记 { epoch, cursor, lastKey, pendingPushKeys }，先不外推（推过去会让对方的游标作废），下一轮续扫；
  // 写回前同步再核一遍任期与目标，失效就丢掉；已记着的对方原地更新，没记着的只在还有空位时记（不挤掉别人没走完的续扫）。
  // 中途对方 reset、epoch 变了或 fetch 给了 null（对方刚更新了这个键）就从头再扫（至多重试 SCAN_RETRIES 次，用完抛错）；
  // fetch 的条数与所要的不符、或某项不是所要的那个 Head，抛错结束这一轮。
  async function reconcile(remoteAsk, { key, remotePeer, peer, signal, valid = () => true }) {
    const expectedRoot = ready();
    const alive = () => !stopped && !signal.aborted && valid() && selfRoot === expectedRoot;
    const live = () => { if (!alive()) throw interrupted(); };
    const ask = async (op, input) => {
      live();
      const result = await remoteAsk(op, input);
      live();
      return result;
    };
    const before = localHeads(peer), mine = [...before.keys()];
    // 推本机现有的这些键（这一轮的快照里已经没有、或取的时候已被更新的跳过）。
    const pushKeys = async keys => {
      for (const heads of batches(keys.map(one => before.get(one)).filter(Boolean))) {
        live();
        const items = store.fetch({ servedRoot: ready(), peer, epoch: store.epoch, heads }).items.filter(Boolean);
        if (!items.length) continue;
        const reply = await ask('push', { peer: remotePeer, items });
        if (!hasKeys(reply, ['results']) || !Array.isArray(reply.results) || reply.results.length !== items.length
          || !reply.results.every(accepted)) throw malformed(key);
      }
    };
    let resume = resumes.get(key), pages = 0;
    for (let attempt = 0; attempt <= SCAN_RETRIES; attempt++) {
      let { epoch = null, cursor = null, lastKey = null } = resume ?? {};
      const pending = resume?.pendingPushKeys.slice() ?? [];
      resume = undefined;
      const seen = new Set(cursor === null ? [] : [cursor]);
      let at = lastKey === null ? 0 : mine.findIndex(one => one > lastKey);
      if (at < 0) at = mine.length;
      for (;;) {
        const page = await ask('scan', { peer: remotePeer, cursor, limit: PAGE_MAX });
        if (hasKeys(page, ['reset']) && page.reset === true) break;
        if (!hasKeys(page, ['reset', 'epoch', 'heads', 'nextCursor']) || page.reset !== false || typeof page.epoch !== 'string' || !EPOCH.test(page.epoch)
          || !Array.isArray(page.heads) || page.heads.length > PAGE_MAX || !page.heads.every(headOk)
          || (page.nextCursor !== null && (!page.heads.length || typeof page.nextCursor !== 'string'
            || !/^[A-Za-z0-9_-]{1,512}$/.test(page.nextCursor) || seen.has(page.nextCursor)))) throw malformed(key);
        if (epoch !== null && page.epoch !== epoch) break;
        const theirs = new Map();
        for (const head of page.heads) {
          const one = headKey(head);
          if (lastKey !== null && one <= lastKey) throw malformed(key);
          lastKey = one;
          theirs.set(one, head);
        }
        seen.add(page.nextCursor);
        epoch = page.epoch;
        cursor = page.nextCursor;
        const wanted = page.heads.filter(head => { const local = before.get(headKey(head)); return !local || higher(head, local); });
        if (wanted.length) {
          const got = await ask('fetch', { peer: remotePeer, epoch, heads: wanted });
          const reset = hasKeys(got, ['reset']) && got.reset === true;
          if (!reset && (!hasKeys(got, ['reset', 'items']) || got.reset !== false || !Array.isArray(got.items) || got.items.length !== wanted.length
            || got.items.some((one, i) => one !== null && !fetchedAs(one, wanted[i])))) throw malformed(key);
          // 对方在 scan 与 fetch 之间更新了这些键（给 null）：从头重扫拿最新的 Head，不按过期的视图结束这一轮。
          if (reset || got.items.includes(null)) {
            resumes.delete(key);
            break;
          }
          live();
          if (!pushLocal(got.items, peer, 'replica').results.every(accepted)) throw malformed(key);
        }
        for (; at < mine.length && (cursor === null || (mine[at] <= lastKey && pending.length < MAX_BUFFERED_PUSH)); at++) {
          const head = theirs.get(mine[at]);
          if (!head || higher(before.get(mine[at]), head)) pending.push(mine[at]);
        }
        if (cursor === null || pending.length >= MAX_BUFFERED_PUSH) {
          resumes.delete(key);
          // 只认直连末页。推送成功前不能用，晚到的确认也不能给其间换上的新轮次放行。
          const roundId = peer !== null && cursor === null && !aligned.has(peer) && folded(peer);
          await pushKeys(pending);
          if (roundId) {
            live();
            if (!aligned.has(peer) && folded(peer) === roundId) {
              const end = new AbortController();
              aligned.set(peer, { roundId, end, signal: AbortSignal.any([certTerm.signal, end.signal]), byLink: new WeakMap() });
              toldPairs();
            }
          }
          return;
        }
        if (++pages >= maxPositionPages) {
          if (!alive()) return void resumes.delete(key);
          if (resumes.has(key) || resumes.size < maxResumePeers) resumes.set(key, { epoch, cursor, lastKey, pendingPushKeys: pending });
          return;
        }
      }
    }
    resumes.delete(key);
    throw fail('unavailable', '对方的事实在对齐途中一直在变，重扫次数用完', 'unknown');
  }

  // 单飞：同一个对象同时只有一轮，期间又被要求的，跑完再来一轮。失败静默跳过（对方没升级、离线、没证书都不影响别的功能）。
  function flight(key, work) {
    const running = flights.get(key);
    if (running) { running.again = true; return running.done; }
    const one = { again: true };
    one.done = (async () => {
      while (one.again && !stopped) {
        one.again = false;
        try { await work(); } catch { /* 下一次触发或后台对账再来 */ }
      }
      flights.delete(key);
    })();
    flights.set(key, one);
    return one.done;
  }
  // 同空间副本的一次 query / call：任期 signal 与 timeout 交给宿主；另在本地竞速，超时或任期中止就失败，不让无应答的副本一直占着单飞。
  async function bounded(request, { signal, timeout }) {
    let timer, abort;
    try {
      return await Promise.race([request(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(fail('unavailable', '好友事实同步没有及时应答', 'unknown')), timeout);
        abort = () => reject(interrupted());
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      })]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }
  const eligible = entry => entry.local !== true && entry.plugin === PLUGIN && entry.spec?.wire === 1 && (entry.spec.author == null || entry.spec.author === selfRoot);
  function syncReplica(entry) {
    if (!active()) return Promise.resolve();
    const target = { kind: GRAPH_SYNC, id: entry.id }, key = `replica\n${entry.id}`;
    return flight(key, () => {
      const signal = AbortSignal.any([halt.signal, rootTerm.signal]), options = { signal, timeout: replicaTimeoutMs };
      const expectedRoot = selfRoot;
      return reconcile((op, input) => bounded(() => {
        const request = { ...input, expectedRoot };
        return op === 'push' ? coda.call(target, op, request, options) : coda.query(target, op, request, options);
      }, options),
        { key, remotePeer: null, peer: null, signal, valid: () => replicas.has(entry.id) && eligible(replicas.get(entry.id)) });
    });
  }
  // 记着续扫位置的对方排在前面（稳定排序，其余保持原顺序）：先走完它们、腾出续扫空位。
  const resumedFirst = (list, keyOf) => list.sort((a, b) => resumes.has(keyOf(b)) - resumes.has(keyOf(a)));
  const syncReplicas = () => Promise.all(resumedFirst([...replicas.values()].filter(eligible), entry => `replica\n${entry.id}`).map(syncReplica));
  // 外拨隧道名额：同时至多 MAX_TUNNEL_CONCURRENCY 条，其余按先来后到排队；释放时直接交给排在最前的。
  async function withTunnelSlot(work) {
    if (tunnelsBusy < MAX_TUNNEL_CONCURRENCY) tunnelsBusy++;
    else await new Promise(resolve => tunnelQueue.push(resolve));
    try { return await work(); } finally {
      const next = tunnelQueue.shift();
      if (next) next(); else tunnelsBusy--;
    }
  }
  // 每轮从递增的轮转起点把全部待同步链路依次排进名额队列。
  function syncLinks(roots = null) {
    if (!active() || selfRoot === null || accord?.status?.certificate?.active !== true) return Promise.resolve();
    const links = [...new Map(boundLinks(accord, selfRoot).filter(link => !roots || roots.has(link.peerRoot)).map(link => [linkKey(link.peerRoot, link.machine), link]))];
    const start = links.length ? rotation++ % links.length : 0;
    const queue = resumedFirst([...links.slice(start), ...links.slice(0, start)], ([key]) => `tunnel\n${key}`);
    return Promise.all(queue.map(([key, link]) => flight(`tunnel\n${key}`, () => withTunnelSlot(async () => {
      const term = linkTerms.get(key);
      if (!term || accord.status.certificate.active !== true) return;
      const signal = AbortSignal.any([halt.signal, certTerm.signal, term.signal]), session = await openSession(link, signal, `tunnel\n${key}`);
      try {
        await reconcile(session.ask, { key: `tunnel\n${key}`, remotePeer: selfRoot, peer: link.peerRoot, signal, valid: () => linkTerms.get(key) === term });
      } finally { await session.close(); }
    }))));
  }
  // 本机有了新事实：短防抖后和同空间副本、与这些根身份相关的直连好友各对齐一轮。
  function kick(roots) {
    for (const root of roots) kicked.add(root);
    if (debounce || stopped) return;
    debounce = setTimeout(() => {
      debounce = null;
      const roots = new Set(kicked);
      kicked.clear();
      syncReplicas();
      syncLinks(roots);
    }, debounceMs);
    debounce.unref?.();
  }

  // 宿主跨重启保留上次发布的 local 记录：这次不可服务（没有状态目录、开库或登记失败）就撤回它，别让客户端与同空间副本还把这台当持有机。
  let retryRetraction;
  async function retract() {
    try { await coda.delete({ kind: GRAPH_SYNC, key: 'local' }); } catch (e) {
      if (e?.code === 'not_found' || stopped) return;
      retryRetraction = setTimeout(retract, intervalMs);
      retryRetraction.unref?.();
    }
  }

  // 本机的 friends/graph-sync@1 记录：spec.author 跟着 selfRoot，没变不重写；写失败等下次变化或后台对账再写。
  function publish() {
    if (!active()) return;
    publishing = publishing.then(async () => {
      const author = selfRoot;
      if (stopped || published === author) return;
      try {
        await coda.put({ kind: GRAPH_SYNC, key: 'local' }, { spec: { wire: 1, author } });
        published = author;
      } catch { /* 下次再写 */ }
    });
  }

  function disposeSync() {
    resumes.clear();
    halt.abort();
    rootTerm.abort();
    certTerm.abort();
    aligned.clear();
    toldPairs();
    clearTimeout(debounce);
    clearInterval(interval);
    for (const handle of handles.splice(0)) handle?.dispose?.();
    store?.close();
    store = null;
  }

  // 只核本次提示或发现涉及的身份。完整机证另由处理器验签，额外交接的投影不能覆盖本机状态。
  function allowsHint({ root, key, cert }, receiver, machine, supplied) {
    const matches = entry => {
      const { certificate, blocked } = entry?.status ?? {};
      return entry?.spec?.author === root && certificate?.active === true
        && certificate.root === root && certificate.key === key
        && certificate.from === cert.from && certificate.until === cert.until
        && Array.isArray(blocked) && !blocked.some(row => [root, key, receiver, machine].includes(row.author));
    };
    return active() && selfRoot === root && matches(accord) && (supplied === undefined || matches(supplied));
  }

  // 只核本次认证对端的这条绑定，不交出 Accord、好友表或可变的原行。
  function allowsIncoming(local, receiver, machine, supplied, { node, check, sender }) {
    function matches({ status: { friends, blocked } }) {
      if (!Array.isArray(friends) || (sender && blocked.some(row => row.author === sender))) return false;
      const channels = rootChannels(friends, receiver).filter(row => row.node === node);
      if (channels.length !== 1 || channels[0].machine !== machine) return false;
      const { author, bindingAuthor, mode, linkId, scope, peerNode, bound, until } = channels[0];
      return (bindingAuthor ?? author) === receiver && check({ author, machine, node, mode, linkId, scope, peerNode, bound, until });
    }
    return allowsHint(local, receiver, machine, supplied) && matches(accord) && (supplied === undefined || matches(supplied));
  }

  return {
    rounds: Object.assign(roundsFor(), { allowsHint, allowsIncoming, pairs, watch: watchPairs }),
    receiverRounds: roundsFor('receiver'),
    providerRounds: roundsFor('provider'),
    providerHintRounds: roundsFor('provider-hint'),
    onAccord({ type, entry } = {}) {
      accord = type === 'DELETED' ? null : entry ?? null;
      const root = selfRootOf(accord), rootChanged = root !== selfRoot;
      const cert = accord?.status?.certificate;
      const identity = JSON.stringify([root, cert?.active === true, cert?.key, cert?.from, cert?.until]);
      const certChanged = identity !== certSeen;
      if (certChanged) {
        certSeen = identity;
        aligned.clear();
        certTerm.abort();
        certTerm = new AbortController();
      }
      if (rootChanged) {
        rootTerm.abort();
        rootTerm = new AbortController();
        for (const term of linkTerms.values()) term.abort();
        linkTerms.clear();
        selfRoot = root;
        store?.setServedRoots(root === null ? [] : [root]);
        resumes.clear();
      }
      const bound = boundLinks(accord, selfRoot);
      const links = new Set(bound.map(link => linkKey(link.peerRoot, link.machine)));
      const peers = new Set(bound.map(link => link.peerRoot));
      for (const peer of aligned.keys()) if (!peers.has(peer)) invalidate(peer);
      for (const [key, term] of linkTerms) if (!links.has(key)) { term.abort(); linkTerms.delete(key); }
      for (const key of links) if (!linkTerms.has(key)) linkTerms.set(key, Object.assign(new AbortController(), { generation: ++linkGenerations }));
      for (const key of resumes.keys()) if (key.startsWith('tunnel\n') && (certChanged || !links.has(key.slice('tunnel\n'.length)))) resumes.delete(key);
      if (rootChanged) {
        publish();
        syncReplicas();
      }
      const seen = JSON.stringify([...links].sort());
      if (certChanged || seen !== linksSeen) {
        linksSeen = seen;
        syncLinks();
      }
      toldPairs();
    },
    // 事实库与各个登记全部就绪才算启动、才发布记录；中途出错全部收起、撤回上次的记录再抛出。没有状态目录也撤回上次的记录。
    async start() {
      try {
        if (dir) store = openFriendFactsStore(join(dir, FRIEND_FACTS_DB), { servedRoots: selfRoot === null ? [] : [selfRoot] });
        for (const op of OPS) handles.push(coda.handle(GRAPH_SYNC, op, protocolHandler(op)));
        handles.push(await coda.serve(SERVICE, service));
        handles.push(await coda.serveTunnel({ endpoints: { [SERVICE]: { authorize, handle: handleTunnel } } }));
        handles.push(await coda.watch(GRAPH_SYNC, ({ type, id, entry } = {}) => {
          if (type === 'DELETED') {
            replicas.delete(id ?? entry?.id);
            return void resumes.delete(`replica\n${id ?? entry?.id}`);
          }
          if (!entry?.id || entry.local === true) return;
          replicas.set(entry.id, entry);
          if (eligible(entry)) syncReplica(entry); else resumes.delete(`replica\n${entry.id}`);
        }, { scope: 'available' }));
        if (!store) return retract();
        interval = setInterval(() => { publish(); syncReplicas(); syncLinks(); }, intervalMs);
        interval.unref?.();
        started = true;
        publish();
        syncReplicas();
        syncLinks();
      } catch (e) {
        disposeSync();
        await retract();
        throw e;
      }
    },
    /** 立即和全部同空间副本、直连好友各对齐一轮，等它们跑完。 */
    sync: () => Promise.all([syncReplicas(), syncLinks()]),
    /** 诊断用：各对方（单飞键）当前记着的续扫位置。 */
    resumeStates: () => new Map(resumes),
    stop() {
      stopped = true;
      clearTimeout(retryRetraction);
      disposeSync();
    },
  };
}
