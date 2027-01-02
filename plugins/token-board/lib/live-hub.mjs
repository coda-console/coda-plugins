// 实时榜单的读写：有人看时把各处的实时用量接进来，合成一份份来源（lib/live-source.mjs），再发给看的人。
// 来看的有三种（scope）：`machine` 是自己别的机器，只给这台的；`all` 是自己的页面，给自己各台加好友；`shared` 是好友，给自己各台、且在当前好友身份名下的。
// 接进来的也有三种：本机后端的 coda/usage@1 `live`、自己别的机器的 `live?scope=machine`、好友的 `shared`。
// 看得到的各处都给过第一份了（或者接不上），发一帧 `{ type: 'ready' }`，每个来看的人只发一次；等不等它、等多久由页面定（view/live.mjs），这里不设上限。
// 没人看时一条也不接、不查、不计时，最后一个人走了全部关掉。连接只由 run() 这个随模块启动的循环去开：宿主按发起的一方核对权限，
// 好友来访的处理函数里开不了本机的流，所以处理函数只登记「有人要看」、叫醒循环，再读它维护的来源。
import { LiveUsage } from './live-usage.mjs';
import { applyFrame, frameOf, friendSource, settle, sourceKey } from './live-source.mjs';
import { SLOT_MS, TODAY_CURVE_KIND, buildTodayBody, modelName, needsSame, ownBuckets, readTodayRecord, recoverBuckets } from './usage.mjs';

export const GAP_MS = { machine: 500, all: 1000, shared: 1000 };   // 给一个人发过的来源再变了，离上次发送至少隔这么久；没发过的来源和 `ready` 到了就发
export const LOCAL_GAP_MS = 200;        // 本机两次重算至少隔这么久
export const RETRY_FIRST_MS = 5_000, RETRY_MAX_MS = 60_000;
export const CHECK_MS = 60_000;         // 有人看时，每隔这么久重看一遍有哪些机器与好友
const HEARTBEAT_MS = 25_000;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024, MAX_FRAME_BYTES = 256 * 1024;
export const MAX_FRIEND_SOURCES = 32;    // 一位好友最多给这么多份来源（一台机器一份）
const WINDOW_MS = 48 * 3_600_000;
const USAGE = { kind: 'coda/usage@1', id: 'local' }, ACCORD = { kind: 'coda/accord@1', id: 'local' };
const CHECK = '看不了该接哪些实时用量', LABELS = '读不到同型号映射或补算文件，实时先用上一份', COMPUTE = '算不出本机的实时用量';   // failures 的键，也是日志里的话
const message = e => String(e?.message ?? e).slice(0, 200);

const sleep = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done);
  if (signal.aborted) done();
});

export class LiveHub {
  /** `board` 是模块（main.mjs 的 Board）：身份、好友、镜像来的记录、同型号映射与价格都从它取。 */
  constructor(coda, kind, board) {
    Object.assign(this, { coda, kind, board });
    this.viewers = new Set();
    this.links = new Map();      // 名字 → { name, ctrl, error, arrived }：此刻接着（或正在重试）的各条；`arrived` 是第一份到过了，或者接不上、断过
    this.sources = new Map();    // sourceKey → { link, source }
    this.local = null;           // 本机这条接着时：{ usage, same, recovery, rows }
    this.failures = new Map();   // 定时器与后台循环里的一件事 → 上次报的错
    this.stopped = false;
    this.known = null;           // 上次知道的机主，见 #who
  }

  // 机主 `{ author, person }`：好友网关这会儿读不到（board.identified 为假）就沿用上次知道的，一次也没知道过是 null。
  get #who() {
    if (this.board.identified) this.known = { author: this.board.currentAuthor, person: this.board.person };
    return this.known;
  }

  // 从定时器与后台循环里做的事没有人接它的错，漏出去整个插件宿主会退出：都记在这里，同样的错只记一次，做成了再出才重新记。
  #failed(what, e) {
    if (this.failures.get(what) === message(e)) return;
    this.failures.set(what, message(e));
    console.error(`Token 消耗榜${what}：`, message(e));
  }

  // ——— 来看的人 ———

  serve(scope, signal, open = () => true) {
    const ended = new AbortController(), viewer = { scope, open, ended, planned: false, fresh: true, wake: null };
    ended.signal.addEventListener('abort', () => { this.viewers.delete(viewer); viewer.wake?.(); this.kick(); });
    signal.addEventListener('abort', () => ended.abort());
    if (signal.aborted) ended.abort();
    else { this.viewers.add(viewer); this.kick(); }
    return new Response(this.coda.frames.write(this.#frames(viewer), { heartbeatMs: HEARTBEAT_MS }), { headers: { 'content-type': 'application/x-ndjson' } });
  }
  // 一帧一帧交出去：被取走一帧才算下一帧，算的是此刻和上次发过的差别，所以读得慢的人只会少收几次，不会攒下一队旧数。
  async *#frames(viewer) {
    const sent = new Map(), { signal } = viewer.ended;
    let told = false, due = 0;   // `ready` 发过没有；发过的来源最早什么时候能再发
    try {
      while (!signal.aborted && viewer.open()) {
        viewer.fresh = false;
        const ready = !told && this.#settled(viewer), early = performance.now() < due;   // 先看齐没齐再取来源：齐了，该排在 `ready` 前面的就都在手里了
        let any = false, held = false;
        for (const key of new Set([...sent.keys(), ...this.sources.keys()])) {
          const source = this.#shown(viewer.scope, this.sources.get(key)), frame = frameOf(sent.get(key), source);
          if (!frame) continue;
          if (early && sent.has(key)) { held = true; continue; }
          if (source) sent.set(key, source); else sent.delete(key);
          any = true;
          yield frame;
        }
        if (any) due = performance.now() + GAP_MS[viewer.scope];
        if (ready) { told = true; yield { type: 'ready' }; }
        if (!viewer.fresh && !signal.aborted) await new Promise(resolve => {
          const timer = held ? setTimeout(resolve, due - performance.now()) : null;
          viewer.wake = () => { clearTimeout(timer); resolve(); };
        });
      }
    } finally { viewer.ended.abort(); }
  }
  // 各处的第一份齐了没有：只看会给这个人看的那几条。两台机器互相看着时，各自等的都只是对方本机的，不会互相等死。
  #settled({ scope, planned }) {
    return planned && [...this.links.values()].every(({ name, arrived }) => arrived || (scope === 'machine' ? name !== 'local' : scope === 'shared' && name.startsWith('friend\n')));
  }
  #arrived(link) { if (!link.arrived) { link.arrived = true; this.#wake(); } }
  #shown(scope, held) {
    if (!held || (scope === 'machine' && held.link.name !== 'local')) return undefined;
    return scope === 'shared' && !(held.source.own && held.source.author && held.source.author === this.#who?.author) ? undefined : held.source;
  }
  #wake() { for (const viewer of this.viewers) { viewer.fresh = true; viewer.wake?.(); } }

  // ——— 有人看才接 ———

  kick() { this.kicked = true; this.next?.(); }
  /** 身份、好友或镜像来的记录变了：有人看就重看一遍该接哪些、该给谁看。 */
  refresh() { if (this.viewers.size) { this.#wake(); this.kick(); } }
  async run() {
    while (!this.stopped) {
      this.kicked = false;
      try { await this.#reconcile(); this.failures.delete(CHECK); } catch (e) { this.#failed(CHECK, e); }   // 这次没看成，下次再看
      if (this.kicked) continue;
      await new Promise(resolve => {
        const timer = this.viewers.size ? setTimeout(resolve, CHECK_MS) : null;
        this.next = () => { clearTimeout(timer); resolve(); };
      });
    }
  }
  stop() {
    this.stopped = true;
    for (const viewer of [...this.viewers]) viewer.ended.abort();
    for (const link of this.links.values()) link.ctrl.abort();
    this.kick();
  }
  async #reconcile() {
    const viewers = [...this.viewers], wanted = this.stopped ? new Map() : await this.#plan();
    for (const [name, link] of this.links) if (!wanted.has(name) || !this.viewers.size) { link.ctrl.abort(); this.links.delete(name); }
    if (!this.viewers.size) return;
    for (const [name, follow] of wanted) if (!this.links.has(name)) {
      const link = { name, ctrl: new AbortController(), error: null, arrived: false };
      this.links.set(name, link);
      this.#keep(link, follow).catch(e => this.#failed('接不上实时用量', e));
    }
    if (this.local) this.#relabel(this.local);
    for (const viewer of viewers) viewer.planned = true;   // 排的时候才来的人不算，等下一遍
    this.#wake();
  }
  async #plan() {
    const wanted = new Map(), scopes = new Set([...this.viewers].map(viewer => viewer.scope));
    if (!scopes.size || !this.#who) return wanted;   // 还不知道机主是谁，就分不清哪些行是自己的
    wanted.set('local', link => this.#followLocal(link));
    if (!scopes.has('all') && !scopes.has('shared')) return wanted;
    try {
      for (const { id, local, spec } of await this.coda.list(this.kind)) if (!local && spec?.record === 'state') wanted.set(`own\n${id}`, link => this.#followOwn(link, id));
    } catch { for (const name of this.links.keys()) if (name.startsWith('own\n')) wanted.set(name, null); }   // 这次没列出来，接着的先留着
    if (scopes.has('all')) for (const author of this.board.friends) if (this.#endpoints(author).length) wanted.set(`friend\n${author}`, link => this.#followFriend(link, author));
    return wanted;
  }
  // 一条接进来的流：断了、对方没有这条流（还没升级）或不在线，都慢慢重试；断开时它给的来源随之没了。
  async #keep(link, follow) {
    const { signal } = link.ctrl;
    link.delay = RETRY_FIRST_MS;
    while (!signal.aborted) {
      try { await follow(link); } catch (e) {
        if (!signal.aborted && link.error !== message(e)) console.error(`Token 消耗榜接不上实时用量（${link.name.split('\n')[0]}），过会儿再试：`, link.error = message(e));
      }
      this.#release(link, () => true);
      if (signal.aborted) return;
      this.#arrived(link);
      await sleep(link.delay, signal);
      link.delay = Math.min(link.delay * 2, RETRY_MAX_MS);
    }
  }
  async #read(link, response, maxBytes, take) {
    if (response.status !== 200) { await response.body?.cancel().catch(() => {}); throw new Error(`对方回了 ${response.status}`); }
    for await (const frame of this.coda.frames.read(response.body, { maxBytes })) {
      if (link.ctrl.signal.aborted) return;
      link.delay = RETRY_FIRST_MS;
      link.error = null;
      if (frame.type === 'ready') this.#arrived(link); else await take(frame);
    }
  }
  #release(link, test) {
    let any = false;
    for (const [key, held] of this.sources) if (held.link === link && test(key)) { this.sources.delete(key); any = true; }
    if (any) this.#wake();
  }
  #put(link, next) {
    if (link.ctrl.signal.aborted) return;
    const key = sourceKey(next), before = this.sources.get(key)?.source, source = settle(before, next);
    if (source === before) return;
    this.sources.set(key, { link, source });
    this.#wake();
    // 价格记录只放榜上出现过的型号：实时里先冒出来的新型号，补进去写一次。
    const slots = Object.fromEntries(Object.entries(source.body.slots).filter(([at, slot]) => slot !== before?.body.slots[at]));
    this.board.priceModels(new Set(readTodayRecord({ id: source.sourceId, body: { ...source.body, slots } })?.slots.flatMap(slot => slot.rows.map(modelName))));
  }
  /** 手里各来源的当天曲线，写法同目录里的记录。 */
  get records() { return [...this.sources.values()].map(({ source }) => ({ kind: TODAY_CURVE_KIND, id: source.sourceId, body: source.body })); }

  // ——— 本机 ———

  async #followLocal(link) {
    const { signal } = link.ctrl, local = { link, usage: new LiveUsage(), same: [], recovery: undefined, rows: new WeakMap(), due: null, at: 0, labeling: null };
    // 窗口的起点同 buildTodayBody 的 48 小时窗口。
    const from = (Math.floor(Date.now() / SLOT_MS) + 1) * SLOT_MS - WINDOW_MS;
    const response = await this.coda.openStream(USAGE, 'live', { search: `?from=${from}`, signal });
    try {
      await this.#read(link, response, MAX_SNAPSHOT_BYTES, async frame => {
        local.usage.take(frame);
        if (this.local !== local) { this.local = local; await this.#relabel(local); }
        this.#computeSoon(local);
      });
    } finally { clearTimeout(local.due); local.due = null; if (this.local === local) this.local = null; }
  }
  // 同型号映射、服务的接口与补算文件：接上时读一次（映射用目录那边最近查到的，见 main.mjs 的 liveLabels），之后每分钟在后台读一次；读的时候、读不成时照旧用上一份，一份也没读成过（`recovery` 还是 undefined）就先不算。
  #relabel(local) {
    return local.labeling ??= this.board.liveLabels([...local.usage.counted, ...local.usage.pending]).then(labels => {
      Object.assign(local, labels, { rows: new WeakMap() });
      this.failures.delete(LABELS);
      if (this.local === local) this.#computeSoon(local);
    }).catch(e => { this.#failed(LABELS, e); if (local.recovery === undefined) this.#arrived(local.link); }).finally(() => { local.labeling = null; });
  }
  // 算不出来（补算文件坏了）：这次不算，手里有的那份照旧；一次也没算成就是这台没有实时，页面用目录里的。
  #computeSoon(local) {
    if (local.recovery === undefined) return;
    local.due ??= setTimeout(() => {
      local.due = null;
      local.at = Date.now();
      try { this.#compute(local); this.failures.delete(COMPUTE); } catch (e) { this.#failed(COMPUTE, e); }
      this.#arrived(local.link);
    }, Math.max(0, local.at + LOCAL_GAP_MS - Date.now()));
  }
  #compute(local) {
    const { board } = this, who = this.#who, { usage, recovery, rows } = local, now = Date.now();
    usage.drop(now - WINDOW_MS);
    const own = list => {
      const mine = ownBuckets(list, who.person), unseen = mine.filter(row => !rows.has(row));
      if (!local.same.length && needsSame(unseen)) this.#relabel(local);
      board.labelled(unseen, local.same).forEach((row, i) => rows.set(unseen[i], row));
      return mine.map(row => rows.get(row));
    };
    const body = buildTodayBody([...recoverBuckets(own(usage.counted), board.sourceId, recovery), ...own(usage.pending)], { now }), running = {};
    for (const row of own(usage.running)) { const name = modelName(row); running[name] = (running[name] ?? 0) + 1; }
    const source = { own: true, author: who.author, sourceId: board.sourceId, body, running };
    this.#release(local.link, key => key !== sourceKey(source));   // 换了身份或来源 ID
    this.#put(local.link, source);
  }

  // ——— 自己别的机器与好友 ———

  async #followOwn(link, id) {
    await this.#read(link, await this.coda.openStream({ kind: this.kind, id }, 'live', { search: '?scope=machine', signal: link.ctrl.signal }), MAX_FRAME_BYTES, frame => {
      if (frame.type === 'gone') this.#release(link, key => key === sourceKey(frame));
      else if (frame.type === 'source') this.#put(link, { ...applyFrame(this.sources.get(sourceKey(frame))?.source, frame), own: true });
    });
  }
  // 好友写在 coda/token-today 里的可拨的机器；没有就是还没升级。
  #endpoints(author) {
    return (this.board.mirror.get(`${author}\0${TODAY_CURVE_KIND}`) ?? []).map(({ body }) => body.live).filter(live => typeof live?.id === 'string' && typeof live.machine === 'string');
  }
  // 每一台给的都是他各台合起来的，逐台试，连上一台就够。
  async #followFriend(link, author) {
    const { signal } = link.ctrl, friends = (await this.coda.get(ACCORD))?.status?.friends ?? [];
    let problem = new Error('没有通到这位好友的通道');
    for (const { id, machine } of this.#endpoints(author)) {
      const peer = friends.find(friend => friend.author === author && friend.machine === machine && !friend.conflict);
      if (!peer) continue;
      const suffix = `/${[peer.node, peer.scope, this.kind, id].map(encodeURIComponent).join('/')}/streams/shared`;
      try {
        await this.#read(link, await this.coda.openStream(ACCORD, 'friend', { suffix, signal }), MAX_FRAME_BYTES, frame => {
          const key = sourceKey({ author, sourceId: frame.sourceId });
          if (frame.type === 'gone') this.#release(link, held => held === key);
          else if (frame.type === 'source' && !this.sources.has(key) && [...this.sources.values()].filter(held => held.link === link).length >= MAX_FRIEND_SOURCES) throw new Error(`好友给的来源超过 ${MAX_FRIEND_SOURCES} 份`);
          else if (frame.type === 'source') this.#put(link, friendSource(this.sources.get(key)?.source, frame, { author, maxBytes: MAX_FRAME_BYTES }));
        });
        return;
      } catch (e) { problem = e; this.#release(link, () => true); if (signal.aborted) return; }
    }
    throw problem;
  }
}
