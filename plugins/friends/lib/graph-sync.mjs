// 好友事实同步 friends/graph-sync@1：把好友事实库（lib/friend-facts-store.mjs）里的已验签 coda/friend-claim / coda/friend-close
// 按 claim / reserve / close 三层 Head 做集合对齐。服务范围是本机 coda/accord@1 local 记录锚定的个人根 selfRoot，没有就一律 unavailable。
// 三条通路，请求都是 scan / fetch / push（加只读的 legacy-candidates），事实库照样逐条重验签名：
// - 具名服务 `graph-sync`（Mac / iPhone 原生客户端，POST /v1 的 JSON 信封）：只认本机机主的人证（caller.principal.subject === selfRoot），
//   push 按本人提交（source = "author"，配额生效），只收 selfRoot 自己的 claim / close；
// - 协议操作（同空间的 friends ↔ friends）：只认本插件的调用，push 按副本（source = "replica"）收；本机按对方的记录自动双向对齐；
// - 好友隧道端点 `graph-sync`（跨空间的直连好友，单跳，不经中继）：只放行本机实际绑定的直连好友机器，范围钉死在 {selfRoot, 对方根身份} 这一对，
//   不给 legacy-candidates；本机证书有效时也主动拨这些好友对齐，一轮对齐只开一条隧道，在上面顺序一问一答多帧。
// 任期：当前 selfRoot 与每条有效直连链路各有一个 AbortController，换根、解绑即 abort，在途的隧道与对齐立即中断，不再落库、不再外推。
// legacy-candidates 只从 Accord 的好友行投出历史 joinLink 好友，不写事实库、不签任何记录（补签只能由本人在客户端做）。
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { FRIEND_FACTS_DB, PAGE_MAX, openFriendFactsStore } from './friend-facts-store.mjs';
import { factOf, higher } from './friend-graph.mjs';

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
const ADMIT_MS = 15_000;
const SCAN_RETRIES = 3;
const KEY = /^ed25519:[0-9a-f]{64}$/, EPOCH = /^[0-9a-f]{32}$/, SIG = /^[0-9a-f]{128}$/;

const isKey = value => typeof value === 'string' && KEY.test(value);
const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value, keys) => isPlain(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const nonEmpty = value => typeof value === 'string' && value.length > 0;
const pageOk = value => Number.isSafeInteger(value) && value >= 1 && value <= PAGE_MAX;
const headOk = head => hasKeys(head, ['author', 'id', 'lane', 'sig', 'version']) && LANES.includes(head.lane) && isKey(head.author)
  && typeof head.id === 'string' && Number.isSafeInteger(head.version) && head.version >= 0 && typeof head.sig === 'string' && SIG.test(head.sig);
const itemOk = item => hasKeys(item, ['lane', 'record']) && LANES.includes(item.lane) && isPlain(item.record);
const headKey = head => `${head.lane}\n${head.author}\n${head.id}`;
const batches = list => Array.from({ length: Math.ceil(list.length / PAGE_MAX) }, (_, i) => list.slice(i * PAGE_MAX, (i + 1) * PAGE_MAX));
const ascii = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** 本机 Accord 记录锚定的个人根：spec.author 合法，且状态里有 certificate 键时证书在、root 与它相同；否则 null。 */
export function selfRootOf(accord) {
  const author = accord?.spec?.author, status = accord?.status ?? {};
  if (!isKey(author)) return null;
  if (Object.hasOwn(status, 'certificate') && (status.certificate === null || status.certificate?.root !== author)) return null;
  return author;
}

/** 本机实际绑定的直连好友链路：mode 为 link、已绑定、无冲突，对方根身份（bindingAuthor ?? author）与机器都是合法公钥且不是本人。 */
export function boundLinks(accord, selfRoot) {
  const friends = Array.isArray(accord?.status?.friends) ? accord.status.friends : [];
  return friends.flatMap(friend => {
    if (friend?.mode !== 'link' || friend.bound !== true || friend.conflict === true || !isKey(friend.machine)) return [];
    const peerRoot = friend.bindingAuthor ?? friend.author;
    return isKey(peerRoot) && peerRoot !== selfRoot ? [{ peerRoot, machine: friend.machine, node: friend.node, linkId: friend.linkId }] : [];
  });
}

/**
 * 存量 joinLink 好友的待补签候选（纯投影）：按对方根身份聚合各条机器链路（按 node、linkId、machine 排序去重），
 * 候选按 peerRoot ASCII 升序，`after` 之后取 `limit` 条，后面还有就给 nextAfter。
 */
export function legacyCandidates(accord, selfRoot, { after, limit }) {
  const byPeer = new Map();
  for (const { peerRoot, machine, node, linkId } of boundLinks(accord, selfRoot)) {
    if (!nonEmpty(node) || !nonEmpty(linkId) || (after !== null && peerRoot <= after)) continue;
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
 * `dir`：插件状态目录（没有就不开事实库，三条通路都答 unavailable）；`debounceMs`：本机有新事实后多久再对齐一轮；`intervalMs`：后台对账周期。
 * 给 { onAccord, start, stop, sync }：onAccord 接网关转来的本机 Accord 事件；sync 立即对齐一轮全部同空间副本与直连好友（等它们跑完）。
 */
export function createGraphSync(coda, { dir, debounceMs = 2_000, intervalMs = 10 * 60_000 } = {}) {
  const fail = (code, message, effects = 'none') => coda.error(code, message, { effects });
  const invalid = () => fail('invalid_input', '同步请求不合法');
  const interrupted = () => fail('interrupted', '身份或好友绑定已变，这一轮同步中止', 'unknown');
  const halt = new AbortController(), handles = [], replicas = new Map(), flights = new Map(), kicked = new Set(), linkTerms = new Map(), admitted = new Map();
  let accord = null, selfRoot = null, store = null, started = false, stopped = false, published, publishing = Promise.resolve(), linksSeen = '', debounce = null, interval = null;
  let rootTerm = new AbortController();
  const active = () => started && !stopped && store !== null;
  const linkKey = (peerRoot, machine) => `${peerRoot}\n${machine}`;

  const ready = () => {
    if (!store || selfRoot === null) throw fail('unavailable', '这台还没有绑定个人身份，或没有插件状态目录，好友事实不同步');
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
    if (touched.size) kick(touched);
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
      ready();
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
        const flowing = stream.write(`${JSON.stringify({ v: 1, id, ...reply })}\n`);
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
  async function openSession(link, signal) {
    const stream = await coda.openTunnel({ route: [{ author: link.peerRoot, machine: link.machine }], endpoint: { plugin: PLUGIN, name: SERVICE },
      context: TUNNEL_CONTEXT, signal });
    const replies = frames(stream);
    return {
      async ask(op, input) {
        const id = randomUUID(), timer = setTimeout(() => stream.destroy(), TUNNEL_TIMEOUT_MS);
        timer.unref?.();
        try {
          if (!stream.write(`${JSON.stringify({ v: 1, id, op, input })}\n`)) await drained(stream, signal);
          const { value } = await replies.next(), reply = typeof value === 'string' ? parse(value) : null;
          if (reply?.v !== 1 || reply.id !== id || (reply.ok !== true && !isPlain(reply.error))) throw fail('unavailable', '好友的同步应答不合法', 'unknown');
          if (reply.ok !== true) throw fail(String(reply.error.code), '好友拒绝了同步请求', reply.error.effects === 'none' ? 'none' : 'unknown');
          return reply.result;
        } finally { clearTimeout(timer); }
      },
      close() { stream.end(); stream.destroy(); },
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
  // 对方的全部 Head；中途 reset 就从头重扫，至多重试 SCAN_RETRIES 次，还不行给 null。
  async function remoteHeads(ask, remotePeer) {
    for (let attempt = 0; attempt <= SCAN_RETRIES; attempt++) {
      const heads = new Map();
      let cursor = null, epoch = null, reset = false;
      do {
        const page = await ask('scan', { peer: remotePeer, cursor, limit: PAGE_MAX });
        if (page.reset) { reset = true; break; }
        epoch = page.epoch;
        for (const head of page.heads) heads.set(headKey(head), head);
        cursor = page.nextCursor;
      } while (cursor !== null);
      if (!reset) return { epoch, heads };
    }
    return null;
  }
  // 一轮：先拉对方有而本机没有或较旧的，再把本机有而对方（这一轮的扫描快照里）没有或较旧的推过去。
  // `remotePeer` 是发给对方的 input.peer，`peer` 是本机事实库的范围；`signal` 是起始时的任期（selfRoot 与链路），
  // `valid` 核对目标仍可同步：每次问对方之前、拿回应答之后都核一遍，失效就中止，不落库、不外推。
  // 读库、落库之前紧挨着再同步核一次（ask 返回到这里之间还隔着微任务）。
  async function reconcile(remoteAsk, { remotePeer, peer, signal, valid = () => true }) {
    const expectedRoot = ready();
    const live = () => { if (signal.aborted || !valid() || selfRoot !== expectedRoot) throw interrupted(); };
    const ask = async (op, input) => {
      live();
      const result = await remoteAsk(op, input);
      live();
      return result;
    };
    const remote = await remoteHeads(ask, remotePeer);
    if (!remote) return;
    live();
    const before = localHeads(peer);
    const wanted = [...remote.heads.values()].filter(head => { const mine = before.get(headKey(head)); return !mine || higher(head, mine); });
    for (const heads of batches(wanted)) {
      const got = await ask('fetch', { peer: remotePeer, epoch: remote.epoch, heads });
      if (got.reset) return;
      const items = got.items.filter(Boolean);
      live();
      if (items.length) pushLocal(items, peer, 'replica');
    }
    live();
    const missing = [...localHeads(peer).values()].filter(head => { const theirs = remote.heads.get(headKey(head)); return !theirs || higher(head, theirs); });
    for (const heads of batches(missing)) {
      live();
      const items = store.fetch({ servedRoot: ready(), peer, epoch: store.epoch, heads }).items.filter(Boolean);
      if (items.length) await ask('push', { peer: remotePeer, items });
    }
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
  const eligible = entry => entry.local !== true && entry.plugin === PLUGIN && entry.spec?.wire === 1 && (entry.spec.author == null || entry.spec.author === selfRoot);
  function syncReplica(entry) {
    if (!active()) return Promise.resolve();
    const target = { kind: GRAPH_SYNC, id: entry.id };
    return flight(`replica\n${entry.id}`, () => {
      const signal = AbortSignal.any([halt.signal, rootTerm.signal]);
      return reconcile((op, input) => (op === 'push' ? coda.call(target, op, input) : coda.query(target, op, input)),
        { remotePeer: null, peer: null, signal, valid: () => replicas.has(entry.id) && eligible(replicas.get(entry.id)) });
    });
  }
  const syncReplicas = () => Promise.all([...replicas.values()].filter(eligible).map(syncReplica));
  function syncLinks(roots = null) {
    if (!active() || selfRoot === null || accord?.status?.certificate?.active !== true) return Promise.resolve();
    const links = new Map(boundLinks(accord, selfRoot).filter(link => !roots || roots.has(link.peerRoot)).map(link => [linkKey(link.peerRoot, link.machine), link]));
    return Promise.all([...links].map(([key, link]) => flight(`tunnel\n${key}`, async () => {
      const term = linkTerms.get(key);
      if (!term) return;
      const signal = AbortSignal.any([halt.signal, rootTerm.signal, term.signal]), session = await openSession(link, signal);
      try { await reconcile(session.ask, { remotePeer: selfRoot, peer: link.peerRoot, signal }); } finally { session.close(); }
    })));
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

  function stop() {
    stopped = true;
    halt.abort();
    clearTimeout(debounce);
    clearInterval(interval);
    for (const handle of handles.splice(0)) handle?.dispose?.();
    store?.close();
    store = null;
  }

  return {
    onAccord({ type, entry } = {}) {
      accord = type === 'DELETED' ? null : entry ?? null;
      const root = selfRootOf(accord), rootChanged = root !== selfRoot;
      if (rootChanged) {
        rootTerm.abort();
        rootTerm = new AbortController();
        for (const term of linkTerms.values()) term.abort();
        linkTerms.clear();
        selfRoot = root;
        store?.setServedRoots(root === null ? [] : [root]);
      }
      const links = new Set(boundLinks(accord, selfRoot).map(link => linkKey(link.peerRoot, link.machine)));
      for (const [key, term] of linkTerms) if (!links.has(key)) { term.abort(); linkTerms.delete(key); }
      for (const key of links) if (!linkTerms.has(key)) linkTerms.set(key, new AbortController());
      if (rootChanged) {
        publish();
        syncReplicas();
      }
      const seen = JSON.stringify([accord?.status?.certificate?.active === true, [...links].sort()]);
      if (rootChanged || seen !== linksSeen) {
        linksSeen = seen;
        syncLinks();
      }
    },
    // 事实库与各个登记全部就绪才算启动、才发布记录；中途出错全部收起再抛出。
    async start() {
      try {
        if (dir) store = openFriendFactsStore(join(dir, FRIEND_FACTS_DB), { servedRoots: selfRoot === null ? [] : [selfRoot] });
        for (const op of OPS) handles.push(coda.handle(GRAPH_SYNC, op, protocolHandler(op)));
        handles.push(await coda.serve(SERVICE, service));
        handles.push(await coda.serveTunnel({ endpoints: { [SERVICE]: { authorize, handle: handleTunnel } } }));
        handles.push(await coda.watch(GRAPH_SYNC, ({ type, id, entry } = {}) => {
          if (type === 'DELETED') return void replicas.delete(id ?? entry?.id);
          if (!entry?.id || entry.local === true) return;
          replicas.set(entry.id, entry);
          if (eligible(entry)) syncReplica(entry);
        }, { scope: 'available' }));
        interval = setInterval(() => { publish(); syncReplicas(); syncLinks(); }, intervalMs);
        interval.unref?.();
        started = true;
        publish();
        syncReplicas();
        syncLinks();
      } catch (e) {
        stop();
        throw e;
      }
    },
    /** 立即和全部同空间副本、直连好友各对齐一轮，等它们跑完。 */
    sync: () => Promise.all([syncReplicas(), syncLinks()]),
    stop,
  };
}
