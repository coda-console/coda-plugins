// 一台机器一个浏览器、同一时间一个人、一个连接。处理函数与传输无关：(Request, { caller, signal }) => Response。
import { createHash, randomBytes } from 'node:crypto';
import { identityTitle, isAuthor } from '@coda-console/protocol/accord';
import { address } from './address.mjs';
import { Batches } from './batches.mjs';
import { Browser } from './browser.mjs';
import { acked, checked, viewport, zone } from './events.mjs';
import { Failure, invalid, Missing, Stuck, unlessStuck, Unopened } from './failure.mjs';
import { MODES, Screen } from './screen.mjs';
import { event as eventMessage, frame, heartbeat } from './wire.mjs';

const BODY = 512 * 1024, HEARTBEAT_EVERY = 10_000;
const WHEEL = 12;          // 滚轮 Chrome 一收下就应答，网页要晚这么久才画上，毫秒（逐帧比对出来的）；别的输入应答时网页已经处理完
const OPENS = 15_000;      // 连上之后这么久还没来读画面，当作断开
const AWAY = 10 * 60_000;  // 连着但这么久没有任何操作，算空出来
const HOLD = 60_000;       // 断线后替 TA 留这么久，过了算空出来
const STOPPED = '对方已停止分享';
const CRASHED = { type: 'exit', reason: 'crashed', message: '浏览器意外退出了，可以重新打开' };

// 只有机主自己与同空间的客户端：本机，或配对、同空间的设备。访客经机主的客户端或自己的来，都带着 owner 不为真的人证；
// 好友、替好友来的、别的后端与插件不在其中。
export const admitted = caller => (caller?.local === true || caller?.role === 'client')
  && caller.principal?.owner !== false && !caller.friend && !caller.delegatedFriend && !caller.plugin;
// 来的是谁：`id` 认人，机主是空串，好友是个人身份的摘要，资料目录也按它分；`device` 认设备；`name` 是同一个人的别的设备看到的，
// `title` 是机主看到的。不认的回答 null。
export const owner = caller => {
  if (!admitted(caller)) return null;
  const name = caller.local ? '本机' : caller.name ?? '另一台设备';
  return { id: '', owner: true, device: caller.local ? 'local' : `device:${caller.device}`, name, title: name };
};
const idOf = author => createHash('sha256').update(author).digest('hex').slice(0, 32);
// 好友：直接来的是 `friend`，同空间另一台转来的是 `delegatedFriend`，都由宿主核过；个人证书无效的没有 `rootAuthor`。
export const friend = caller => {
  const { rootAuthor, machine } = caller?.friend ?? caller?.delegatedFriend ?? {};
  if (caller?.plugin || !isAuthor(rootAuthor)) return null;
  const id = idOf(rootAuthor);
  return { id, owner: false, device: `friend:${id}:${machine}`, name: '你的另一台设备', title: `好友 ${identityTitle(rootAuthor)}` };
};
const json = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });

async function bodyOf(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    if ((size += chunk.length) > BODY) throw new Failure(413, 'too_large', `请求体超过 ${BODY / 1024} KiB`);
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { throw invalid('请求体须是 JSON'); }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw invalid('请求体须是 JSON 对象');
  return body;
}

export class Remote {
  #launcher; #installer; #pages; #idleMinutes; #changed;
  // `#turn`：现在归谁用，{ who, leftAt }；断线后还留着，自己关闭或被停止才放手。`#browsing`：唯一的浏览器，
  // { who, opened, chrome, browser, closing }，从开始启动到完全退出都在；没退干净就一直占着。
  #turn = null; #browsing = null; #session = null; #timer = null;

  // `launcher`：{ open({ person, scale, zone }), wipe(person), stuck }；`installer`：{ running, failure, opened(), state(), start() }，见 install.mjs；
  // `pages`：{ load(person), save(person, value) } 上次关闭前的标签页，`person` 是 `who.id`；`idleMinutes()`：断开多久后关；`changed()`：谁在用、什么时候关变了。
  constructor({ launcher, installer = { running: false, failure: null, opened() {} }, pages, idleMinutes, changed = () => {} }) {
    this.#launcher = launcher;
    this.#installer = installer;
    this.#pages = pages;
    this.#idleMinutes = idleMinutes;
    this.#changed = changed;
  }

  // 现在怎样：used（谁、从什么时候起）、detached（什么时候关）、free；`problem` 是上次没开成或中途退出的原因。
  problem = null;
  get status() {
    if (this.#session) return { state: 'used', name: this.#session.who.title, since: this.#session.since };
    if (this.#turn?.leftAt && this.#browsing) return { state: 'detached', closesAt: this.#turn.leftAt + this.#idleMinutes() * 60_000 };
    return { state: 'free' };
  }

  // `from` 从宿主给的 caller 认人：`owner` 或 `friend`，各管一个入口。
  async handle(request, { caller, signal }, from = owner) {
    const who = from(caller);
    try {
      if (!who) throw new Failure(403, 'forbidden', from === owner ? '远程浏览器只给机主自己的设备用' : '没有收到有效的好友身份');
      const url = new URL(request.url), route = `${request.method} ${url.pathname}`;
      if (route === 'POST /connect') return json(await this.#connect(await bodyOf(request), who, signal));
      // 装浏览器只归机主，不看请求体。
      if (['GET /install', 'POST /install'].includes(route)) {
        if (!who.owner) throw new Failure(403, 'forbidden', '只有机主能安装浏览器');
        // 上次没装成、正有人在开：开成没成就是结论，不排在它后面再试一次。
        if (this.#installer.failure) await this.#browsing?.opened.catch(() => {});
        return json(await (request.method === 'POST' ? this.#installer.start() : this.#installer.state()));
      }
      if (!['GET /view', 'POST /input', 'POST /ack', 'POST /act'].includes(route)) throw new Failure(404, 'not_found', '没有这个接口');
      const session = this.#held(url.searchParams.get('session'), who);
      if (route === 'GET /view') return this.#view(session, signal);
      const body = await bodyOf(request);
      if (session !== this.#session) throw this.#gone();
      if (route === 'POST /act') return json(await this.#act(session, body) ?? {});
      if (route === 'POST /input') this.#input(session, body); else this.#ack(session, body);
      return new Response(null, { status: 204 });
    } catch (error) {
      // 没有浏览器，或上次没装成、留下的打不开。
      const failure = error instanceof Unopened ? this.#installer.failure : null;
      if (error instanceof Missing || failure) return json({ error: { code: error.code, message: who.owner ? error.message : '请对方先安装浏览器' }, ...who.owner && { install: failure ?? await this.#installer.state() } }, error.status);
      if (error instanceof Failure) return json({ error: { code: error.code, message: error.message }, ...error.more }, error.status);
      console.error('远程浏览器：', error);
      return json({ error: { code: 'browser_error', message: `浏览器没有做成：${error.message}` } }, 502);
    }
  }

  #gone() { return new Failure(410, 'session_gone', '这次连接已经结束，请重新连接'); }
  #held(id, who) {
    if (!id || id !== this.#session?.id) throw this.#gone();
    if (this.#session.who.device !== who.device) throw new Failure(403, 'forbidden', '这次连接不是这台设备发起的');
    return this.#session;
  }

  // —— 归谁用 ——
  #vacant() {
    if (this.#session) return Date.now() - this.#session.touched >= AWAY;
    return this.#turn.leftAt !== null && Date.now() - this.#turn.leftAt >= HOLD;
  }
  // 别人在用，说给 `who` 听：好友只在被机主接过去时（`taken`）知道是机主，别的都不说是谁。
  #used(who, taken) {
    const { title, owner } = this.#turn.who;
    return who.owner ? { by: title, owner: false } : { by: null, owner: taken && owner };
  }
  #busy(who, taken = false) {
    const used = this.#used(who, taken);
    return new Failure(409, 'busy', used.by ? `「${used.by}」正在使用` : used.owner ? '机主正在使用' : '有人正在用，空出来以后再连接', used);
  }
  // 轮到 `who`：机主自己要的随时能接；好友和自动重连的要等空出来，自动重连连空着的也不断开正连着的人。
  // 换人就从这一刻起关上一个人的浏览器。
  #take(who, auto) {
    const turn = this.#turn;
    if (turn?.who.id === who.id) {
      turn.leftAt = null;
      return turn;
    }
    if (turn && (auto || !who.owner) && (auto && this.#session || !this.#vacant())) throw this.#busy(who);
    this.#turn = { who, leftAt: null };
    this.#shut(turn && { type: 'busy', ...this.#used(turn.who, true) });
    return this.#turn;
  }
  // 等的时候换了人、停止了或关掉了，就不再往下做。
  #still(turn) {
    if (turn === this.#turn) return;
    if (turn.stopped) throw new Failure(403, 'forbidden', STOPPED);
    throw this.#turn && this.#turn.who.id !== turn.who.id ? this.#busy(turn.who, true) : this.#gone();
  }

  // —— 连接 ——
  async #connect(body, who, signal) {
    const view = viewport(body.viewport), quality = body.quality ?? 'auto', auto = body.auto === true;
    if (!MODES.includes(quality)) throw invalid(`quality 只能是 ${MODES.join('、')}`);
    // 停止分享时，宿主先断开在途的再叫收尾：断开了的不能再占上。
    if (signal?.aborted) throw this.#gone();
    if (this.#launcher.stuck) throw this.#launcher.stuck;
    // 正在装：程序可能已经在了，还不能开。
    if (this.#installer.running) throw new Missing();
    const turn = this.#take(who, auto);
    let browsing;
    try {
      do {
        browsing = await this.#browser(turn, { scale: view.dpr >= 1.5 ? 2 : 1, zone: zone(body.zone) });
        this.#still(turn);
      } while (browsing !== this.#browsing || browsing.closing);
    } catch (error) {
      if (turn === this.#turn) this.#turn = null;
      throw error;
    }
    if (signal?.aborted) {
      if (!this.#session) this.#detach();
      throw this.#gone();
    }
    // 自动重连不抢自己别的设备正在用的；上一次的连接（同一个页面）不算。
    if (auto && this.#session && !(body.page && body.page === this.#session.page)) throw new Failure(409, 'taken', `「${this.#session.who.name}」正在用`, { by: this.#session.who.name });
    if (this.#session) this.#end(this.#session, { type: 'taken', by: who.name });
    clearTimeout(this.#timer);
    turn.leftAt = null;
    const now = Date.now(), { browser } = browsing;
    const session = this.#session = { id: randomBytes(24).toString('base64url'), who, since: now, touched: now, page: body.page, browser, view, stream: null };
    session.screen = new Screen({ start: options => browser.startCast(options), stop: () => browser.stopCast(), shot: level => browser.shot(level) },
      image => session.stream?.enqueue(frame(image)));
    session.screen.mode = quality;
    session.batches = new Batches({ run: (seq, events) => this.#perform(session, seq, events), lost: () => this.#left(session, 'lost') });
    session.timer = setTimeout(() => this.#left(session), OPENS);
    this.#changed();
    const { tabs, active } = browser.state, { url = '', title = '' } = tabs.find(tab => tab.id === active) ?? {};
    return { session: session.id, tabs, active, url, title };
  }

  // 开着的，或等上一个退干净后开一个：上次关闭前的标签页放回来。几台设备同时要的，等同一个。
  async #browser(turn, options) {
    while (this.#browsing?.closing) await this.#browsing.closing.catch(unlessStuck);
    this.#still(turn);
    const browsing = this.#browsing ?? this.#start(turn.who, options);
    await browsing.opened;
    return browsing;
  }
  #start(who, options) {
    const browsing = this.#browsing = { who, chrome: null, browser: null, closing: null };
    browsing.opened = this.#open(browsing, options).catch(error => {
      if (error instanceof Stuck) this.#stick(error);
      else if (!browsing.closing) this.#browsing = null;
      throw error;
    });
    return browsing;
  }
  async #open(browsing, { scale, zone }) {
    const person = browsing.who.id;
    let chrome;
    try { chrome = await this.#launcher.open({ person, scale, zone }); }
    catch (error) { this.problem = error.message; this.#changed(); throw error; }
    const browser = new Browser(chrome.cdp, { scale });
    const gone = chrome.exited.then(() => { throw new Unopened('浏览器一打开就退出了'); });
    try { await Promise.race([browser.start(this.#pages.load(person)), gone]); }
    catch (error) { await chrome.close(); throw error; }
    this.problem = null;
    Object.assign(browsing, { chrome, browser });
    this.#installer.opened();
    chrome.exited.then(() => { if (!browsing.closing) this.#crashed(browsing); }, () => { this.#shut(CRASHED); });
  }
  // 没退干净：谁来都一样开不了，不再归谁用。
  #stick(error) {
    this.#turn = null;
    this.problem = error.message;
    this.#changed();
  }
  // 记不下标签页不耽误关闭与复位。
  #save({ who, browser }) {
    try { this.#pages.save(who.id, browser.pages); } catch (error) { console.error(`远程浏览器：标签页没有记下来：${error.message}`); }
  }
  #crashed(browsing) {
    this.#save(browsing);
    this.#browsing = null;
    clearTimeout(this.#timer);
    this.#turn.leftAt ??= Date.now();
    this.problem = '浏览器意外退出了，连接会重新打开';
    if (this.#session) this.#end(this.#session, CRASHED);
    this.#changed();
  }

  // —— 看 ——
  #view(session, signal) {
    if (session.stream) throw new Failure(409, 'view_open', '这次连接的画面已经在读了');
    clearTimeout(session.timer);
    const left = () => this.#left(session);
    const stream = new ReadableStream({
      start: controller => {
        session.stream = controller;
        controller.enqueue(heartbeat());
        session.timer = setInterval(() => controller.enqueue(heartbeat()), HEARTBEAT_EVERY);
      },
      cancel: () => { session.stream = null; left(); },
    }, { highWaterMark: Infinity });
    signal?.addEventListener('abort', left, { once: true });
    const { browser, screen, view } = session;
    browser.watch(view, { tell: told => session.stream?.enqueue(eventMessage(told)), onFrame: (data, done, taken) => screen.frame(data, done, taken), onShown: () => screen.show(), onTurned: () => screen.turn(), onLoaded: ms => screen.tally.add('load', ms) });
    return new Response(stream, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
  }

  // 一次连接到头：被接管、浏览器没了，或对面走了。`last` 是告诉页面的最后一句，`why` 写进日志。
  #end(session, last, why = last.reason ?? last.type) {
    this.#session = null;
    clearInterval(session.timer);
    session.batches.stop();
    session.screen.hide();
    session.browser.unwatch();
    const { stream } = session;
    session.stream = null;
    if (last) stream?.enqueue(eventMessage(last));
    stream?.close();
    // 给定位快慢用的一行，只有数字与档位。
    const { width, height, dpr, mobile } = session.view, now = Date.now();
    console.error(JSON.stringify({ event: 'remote-browser.session', end: why, seconds: Math.round((now - session.since) / 1000), width, height, dpr, device: mobile ? 'ios' : 'mac', quality: session.screen.mode, ...session.screen.tally.summary(now) }));
  }
  #left(session, why = 'left') {
    if (session !== this.#session) return;
    this.#end(session, null, why);
    this.#detach();
  }
  // 没有人连着了：开始计时，到点关。
  #detach() {
    this.#turn.leftAt = Date.now();
    this.rearm();
  }
  // 设置改了，按新的时长重算。
  rearm() {
    const { state, closesAt } = this.status;
    if (state !== 'detached') return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#shut(), Math.max(0, closesAt - Date.now()));
    this.#changed();
  }

  // —— 操作 ——
  #input(session, { seq, events }) {
    if (!Number.isInteger(seq) || seq < 1) throw invalid('seq 须是从 1 起的整数');
    // 不对的那批整批不做，也不跳过它去做后面的。
    if (!session.batches.take(seq, checked(events))) throw new Failure(409, 'seq_ahead', '前面还有没到的，这一批先不收');
  }
  #perform(session, seq, events) {
    if (!events.length) return;
    session.touched = Date.now();
    const done = session.screen.input(seq);
    Promise.allSettled(events.map(each => session.browser.input(each))).then(() => done(Date.now() + (events.some(each => each.type === 'wheel') ? WHEEL : 0)));
  }
  #ack({ screen }, body) {
    const { operations, trip, local, ...shown } = acked(body, screen.sent);
    for (const ms of operations) screen.tally.add('operation', ms);
    for (const ms of local) screen.tally.add('local', ms);
    if (trip !== undefined) screen.tally.add('trip', trip);
    screen.ack({ ...shown, trip });
  }

  async #act(session, body) {
    const { browser, screen } = session, flag = name => { if (typeof body[name] !== 'boolean') throw invalid(`${name} 须是 true 或 false`); return body[name]; };
    const url = () => address(body.url);
    // `reveal` 是页面跟着网页的焦点自己问的，不是人的操作。
    if (body.action !== 'reveal') session.touched = Date.now();
    switch (body.action) {
      case 'goto': { const to = url(); browser.navigate(to, body.tab); return { url: to }; }
      case 'back': return browser.go(-1);
      case 'forward': return browser.go(1);
      case 'reload': return browser.reload();
      case 'stop': return browser.stop();
      case 'new-tab': return browser.newTab(body.url === undefined ? undefined : url());
      case 'switch-tab': return browser.switchTab(body.tab);
      case 'close-tab': return browser.closeTab(body.tab);
      case 'dialog':
        if (body.text !== undefined && typeof body.text !== 'string') throw invalid('text 须是文字');
        return browser.answer({ accept: flag('accept'), text: body.text });
      case 'select':
        if (body.indexes !== null && !(Array.isArray(body.indexes) && body.indexes.every(Number.isInteger))) throw invalid('indexes 须是选中项的序号，或 null（不选）');
        return browser.pick(body.id, body.indexes);
      case 'selection': return browser.selection();
      case 'reveal': return browser.reveal();
      case 'viewport': session.view = viewport(body.viewport); return browser.resize(session.view);
      case 'desktop': return browser.setDesktop(flag('on'));
      case 'quality':
        if (!MODES.includes(body.mode)) throw invalid(`mode 只能是 ${MODES.join('、')}`);
        return screen.quality(body.mode);
      case 'close': return this.close();
      case 'clear': return this.close('浏览数据已清除，浏览器已关闭', { wipe: true });
      default: throw new Failure(400, 'unknown_action', `不认识的操作：${String(body.action).slice(0, 40)}`);
    }
  }

  // 关掉浏览器，位置也让出来。`message` 告诉正连着的人；`wipe`：这个人的资料与标签页也删掉。
  async close(message = '浏览器已关闭', options) {
    this.#turn = null;
    await this.#shut({ type: 'exit', reason: 'closed', message }, options);
  }
  // 停止分享给这个人：TA 的浏览器完全退出了才回答，没退干净就失败。资料留着。
  async ended({ rootAuthor }) {
    const id = idOf(rootAuthor);
    if (this.#turn?.who.id === id) {
      this.#turn.stopped = true;
      this.#turn = null;
    }
    if (this.#browsing?.who.id === id) await this.#shut({ type: 'exit', reason: 'stopped', message: STOPPED });
  }
  // 正连着的马上断开（`last` 是最后一句话），再正常关掉浏览器、记下各标签页。还在启动的，等它启动完直接关。
  #shut(last, { wipe = false } = {}) {
    const browsing = this.#browsing;
    if (!browsing || browsing.closing) return browsing?.closing;
    browsing.closing = this.#quit(browsing, last, wipe);
    browsing.closing.catch(error => { if (error instanceof Stuck) this.#stick(error); });
    return browsing.closing;
  }
  async #quit(browsing, last, wipe) {
    clearTimeout(this.#timer);
    if (this.#session) this.#end(this.#session, last);
    if (await browsing.opened.then(() => true, unlessStuck)) {
      this.#save(browsing);
      await browsing.chrome.close(() => browsing.browser.close());
    }
    try {
      if (wipe) {
        this.#launcher.wipe(browsing.who.id);
        this.#pages.save(browsing.who.id, { urls: [], active: 0 });
      }
    } finally {
      this.#browsing = null;
      this.#changed();
    }
  }
}
