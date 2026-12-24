// 一台机器一个浏览器、同一时间一个连接。处理函数与传输无关：(Request, { caller, signal }) => Response。
import { randomBytes } from 'node:crypto';
import { address } from './address.mjs';
import { Batches } from './batches.mjs';
import { Browser } from './browser.mjs';
import { acked, checked, viewport, zone } from './events.mjs';
import { Failure, invalid } from './failure.mjs';
import { MODES, Screen } from './screen.mjs';
import { event as eventMessage, frame, heartbeat } from './wire.mjs';

const BODY = 512 * 1024, HEARTBEAT_EVERY = 10_000;
const WHEEL = 12;          // 滚轮 Chrome 一收下就应答，网页要晚这么久才画上，毫秒（逐帧比对出来的）；别的输入应答时网页已经处理完
const OPENS = 15_000;      // 连上之后这么久还没来读画面，当作断开

// 只有机主自己与同空间的客户端：本机，或配对、同空间的设备。访客经机主的客户端或自己的来，都带着 owner 不为真的人证；
// 好友、替好友来的、别的后端与插件不在其中。
export const admitted = caller => (caller?.local === true || caller?.role === 'client')
  && caller.principal?.owner !== false && !caller.friend && !caller.delegatedFriend && !caller.plugin;
const identity = caller => caller.local ? 'local' : `device:${caller.device}`;
const nameOf = caller => caller.local ? '本机' : caller.name ?? '另一台设备';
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
  #launcher; #pages; #idleMinutes; #changed;
  #session = null; #running = null; #starting = null; #timer = null; #detached = null;

  // `launcher`：{ open({ scale, zone }), wipe() }；`pages`：{ load(), save(value) } 上次关闭前的标签页；
  // `idleMinutes()`：断开多久后关；`changed()`：谁在用、什么时候关变了。
  constructor({ launcher, pages, idleMinutes, changed = () => {} }) {
    this.#launcher = launcher;
    this.#pages = pages;
    this.#idleMinutes = idleMinutes;
    this.#changed = changed;
  }

  // 现在怎样：used（谁、从什么时候起）、detached（什么时候关）、free；`problem` 是上次没开成或中途退出的原因。
  problem = null;
  get status() {
    if (this.#session) return { state: 'used', name: this.#session.name, since: this.#session.since };
    if (this.#detached) return { state: 'detached', closesAt: this.#detached.at + this.#idleMinutes() * 60_000 };
    return { state: 'free' };
  }

  async handle(request, { caller, signal }) {
    try {
      if (!admitted(caller)) throw new Failure(403, 'forbidden', '远程浏览器只给机主自己的设备用');
      const url = new URL(request.url), route = `${request.method} ${url.pathname}`;
      if (route === 'POST /connect') return json(await this.#connect(await bodyOf(request), caller, signal));
      if (!['GET /view', 'POST /input', 'POST /ack', 'POST /act'].includes(route)) throw new Failure(404, 'not_found', '没有这个接口');
      const session = this.#held(url.searchParams.get('session'), caller);
      if (route === 'GET /view') return this.#view(session, signal);
      const body = await bodyOf(request);
      if (session !== this.#session) throw this.#gone();
      if (route === 'POST /act') return json(await this.#act(session, body) ?? {});
      if (route === 'POST /input') this.#input(session, body); else this.#ack(session, body);
      return new Response(null, { status: 204 });
    } catch (error) {
      if (error instanceof Failure) return json({ error: { code: error.code, message: error.message }, ...error.more }, error.status);
      console.error('远程浏览器：', error);
      return json({ error: { code: 'browser_error', message: `浏览器没有做成：${error.message}` } }, 502);
    }
  }

  #gone() { return new Failure(410, 'session_gone', '这次连接已经结束，请重新连接'); }
  #held(id, caller) {
    if (!id || id !== this.#session?.id) throw this.#gone();
    if (this.#session.owner !== identity(caller)) throw new Failure(403, 'forbidden', '这次连接不是这台设备发起的');
    return this.#session;
  }

  // —— 连接 ——
  async #connect(body, caller, signal) {
    const view = viewport(body.viewport), quality = body.quality ?? 'auto';
    if (!MODES.includes(quality)) throw invalid(`quality 只能是 ${MODES.join('、')}`);
    const browser = await this.#browser(view.dpr, zone(body.zone));
    if (signal?.aborted) {
      if (!this.#session) this.#detach();
      throw this.#gone();
    }
    // 自动重连不抢别人正在用的；自己上一次的连接（同一个页面）不算别人。
    if (body.auto === true && this.#session && !(body.page && body.page === this.#session.page)) throw new Failure(409, 'taken', `「${this.#session.name}」正在用`, { by: this.#session.name });
    if (this.#session) this.#end(this.#session, 'taken', { type: 'taken', by: nameOf(caller) });
    clearTimeout(this.#timer);
    this.#detached = null;
    const session = this.#session = { id: randomBytes(24).toString('base64url'), owner: identity(caller), name: nameOf(caller), since: Date.now(), page: body.page, browser, view, stream: null };
    session.screen = new Screen({ start: options => browser.startCast(options), stop: () => browser.stopCast(), shot: level => browser.shot(level) },
      image => session.stream?.enqueue(frame(image)));
    session.screen.mode = quality;
    session.batches = new Batches({ run: (seq, events) => this.#perform(session, seq, events), lost: () => this.#left(session, 'lost') });
    session.timer = setTimeout(() => this.#left(session), OPENS);
    this.#changed();
    const { tabs, active } = browser.state, { url = '', title = '' } = tabs.find(tab => tab.id === active) ?? {};
    return { session: session.id, tabs, active, url, title };
  }

  // 开着的，或开一个：上次关闭前的标签页放回来。几个人同时要的，等同一个。
  async #browser(dpr, zone) {
    await this.#running?.closing;
    if (this.#running) return this.#running.browser;
    return this.#starting ??= this.#start({ scale: dpr >= 1.5 ? 2 : 1, zone }).finally(() => { this.#starting = null; });
  }
  async #start({ scale, zone }) {
    let chrome;
    try { chrome = await this.#launcher.open({ scale, zone }); }
    catch (error) { this.problem = error.message; this.#changed(); throw error; }
    const browser = new Browser(chrome.cdp, { scale }), running = { chrome, browser, closing: null };
    const gone = chrome.exited.then(() => { throw new Failure(503, 'browser_unavailable', '浏览器一打开就退出了'); });
    try { await Promise.race([browser.start(this.#pages.load()), gone]); }
    catch (error) { await chrome.close(); throw error; }
    this.problem = null;
    this.#running = running;
    chrome.exited.then(() => { if (this.#running === running && !running.closing) this.#crashed(running); });
    return browser;
  }
  // 记不下标签页不耽误关闭与复位。
  #save(running) {
    try { this.#pages.save(running.browser.pages); } catch (error) { console.error(`远程浏览器：标签页没有记下来：${error.message}`); }
  }
  #crashed(running) {
    this.#save(running);
    this.#running = null;
    this.#detached = null;
    clearTimeout(this.#timer);
    this.problem = '浏览器意外退出了，连接会重新打开';
    if (this.#session) this.#end(this.#session, 'crashed', { type: 'exit', reason: 'crashed', message: '浏览器意外退出了，可以重新打开' });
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

  // 一次连接到头：被接管、浏览器没了，或对面走了。`why` 写进日志。
  #end(session, why, last = null) {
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
    this.#end(session, why);
    this.#detach();
  }
  // 没有人连着了：开始计时，到点关。
  #detach() {
    this.#detached = { at: Date.now() };
    this.rearm();
  }
  // 设置改了，按新的时长重算。
  rearm() {
    if (!this.#detached) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.close(), Math.max(0, this.status.closesAt - Date.now()));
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
      case 'clear': return this.clear();
      default: throw new Failure(400, 'unknown_action', `不认识的操作：${String(body.action).slice(0, 40)}`);
    }
  }

  // 正常关掉浏览器，记下各标签页。`message` 告诉正连着的人。
  async close(message = '浏览器已关闭') {
    await this.#starting?.catch(() => {});
    const running = this.#running;
    if (!running) return;
    return running.closing ??= (async () => {
      clearTimeout(this.#timer);
      this.#detached = null;
      this.#save(running);
      if (this.#session) this.#end(this.#session, 'closed', { type: 'exit', reason: 'closed', message });
      this.#changed();
      await running.chrome.close(() => running.browser.close());
      this.#running = null;
    })();
  }
  async clear() {
    await this.close('浏览数据已清除，浏览器已关闭');
    this.#launcher.wipe();
    this.#pages.save({ urls: [], active: 0 });
  }
}
