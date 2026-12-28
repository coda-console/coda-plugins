// 一个开着的 Chrome：标签页、输入、弹窗、下拉框、下载，与画面的来源。`tell(事件)` 把变化告诉正在看的人。
import { allowed, web } from './address.mjs';
import { Failure } from './failure.mjs';
import { keyEvent } from './keys.mjs';
import { SCREEN } from './launch.mjs';
import { BINDING, SOURCE, WORLD } from './world.mjs';

const BLANK = 'about:blank';
// `at`：第几次把焦点放进能打字的地方，换个地方就换一个数。
const NO_FOCUS = { editable: false, input: null, mode: null, at: null };
const DESKTOP_WIDTH = 1280;
// 画面流被拒时：隔这么久补试一次（主要靠网页事件），这么久还开不了就告诉页面。
const RECAST = 200, CAST_WITHIN = 5000;
const quiet = () => {};
// 读剪贴板用的空白页：网页看不到它，也不用给网站任何剪贴板权限。粘贴进来的只留文字。
const DESK = `document.body.append(Object.assign(document.createElement('textarea'), { onpaste(event) { event.preventDefault(); globalThis.pasted = event.clipboardData.getData('text/plain'); } }))`;
// 复制出来的字最多这么长，再长的占线太久；同一次复制，几个框架会先后说，隔这么久没有再说的才读，毫秒。
const LONGEST = 100_000, COPIED = 30;
const short = text => text.length > LONGEST ? null : text;
// JPEG 的宽高，读不出是 null。
function sizeOf(data) {
  const jpeg = Buffer.from(data.slice(0, 4096), 'base64');
  for (let at = 2; at + 9 <= jpeg.length; at += 2 + jpeg.readUInt16BE(at + 2)) if (jpeg[at + 1] >= 0xC0 && jpeg[at + 1] <= 0xC2) return [jpeg.readUInt16BE(at + 7), jpeg.readUInt16BE(at + 5)];
  return null;
}
// 空白标签页对外写成空的网址与标题。
const shown = tab => ({ id: tab.id, url: tab.url === BLANK ? '' : tab.url, title: tab.url === BLANK || tab.title === BLANK ? '' : tab.title, loading: tab.loading });

export class Browser {
  #cdp; #scale; #sessions = new Map(); #active = null; #select = null; #serial = 0; #told = {}; #telling = false; #view = null; #cast = null; #stalled = null;
  #tabs = new Map(); #restoring = false; #closing = false; #desk = null; #copying = null; #sure = false; #clip = ''; #places = 0; #reading = Promise.resolve();
  desktop = false;
  tell = quiet; onFrame = (_data, done) => done(); onShown = quiet; onTurned = quiet; onLoaded = quiet;

  // `scale` 是 Chrome 启动时的设备像素比：模拟的须与它相同，不同时跨域 iframe 会按错的大小排版、触摸点也会偏。
  constructor(cdp, { scale }) {
    this.#cdp = cdp;
    this.#scale = scale;
    cdp.onEvent = (method, params, session) => this.#on[method]?.(params, this.#sessions.get(session), session);
  }

  // 打开 `urls`（上次关闭前的标签页），没有就留着空白页。
  async start({ urls = [], active = 0 } = {}) {
    const first = new Promise(resolve => { this.onShown = resolve; });
    await this.#cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
    await this.#cdp.send('Target.setDiscoverTargets', { discover: true });
    await first;
    this.onShown = quiet;
    if (!urls.length) return;
    this.navigate(urls[0]);
    const ids = [this.#active.id];
    this.#restoring = true;
    for (const url of urls.slice(1)) ids.push((await this.#cdp.send('Target.createTarget', { url, background: true })).targetId);
    this.#restoring = false;
    if (active > 0 && ids[active]) {
      // 接上了才算打开：一连上就能让它打开网页。等的时候它关了，就留在第一页。
      await this.#tabs.get(ids[active])?.attached;
      if (this.#tabs.get(ids[active])?.session) this.switchTab(ids[active]);
    }
  }

  // 关闭前各标签页的网址，下次打开用。
  get pages() {
    const tabs = [...this.#tabs.values()].filter(tab => web(tab.url));
    return { urls: tabs.map(tab => tab.url), active: Math.max(0, tabs.indexOf(this.#active)) };
  }
  get state() {
    return { tabs: [...this.#tabs.values()].map(shown), active: this.#active?.id ?? null };
  }

  // —— 告诉正在看的人 ——
  #snapshot() {
    const tab = this.#active;
    return [
      { type: 'viewport', ...this.#metrics(), desktop: this.desktop },
      { type: 'tabs', ...this.state },
      { type: 'page', ...(tab ? shown(tab) : { id: null, url: '', title: '', loading: false }), back: !!tab?.back, forward: !!tab?.forward },
      { type: 'focus', ...(tab?.focus ?? NO_FOCUS) },
      { type: 'dialog', dialog: tab?.dialog ?? null },
      { type: 'select', select: this.#select?.shown ?? null },
    ];
  }
  // 同一刻的几处变化合成一次，没变的不说。
  #changed() {
    if (this.#telling) return;
    this.#telling = true;
    queueMicrotask(() => {
      this.#telling = false;
      if (!this.#view) return;
      for (const event of this.#snapshot()) {
        const text = JSON.stringify(event);
        if (this.#told[event.type] === text) continue;
        this.#told[event.type] = text;
        this.tell(event);
      }
    });
  }

  // —— 画面 ——
  // 有人来看：视口、画面与事件都给他。
  watch(viewport, { tell, onFrame, onShown, onTurned, onLoaded }) {
    Object.assign(this, { tell, onFrame, onShown, onTurned, onLoaded });
    this.#told = {};
    this.#stalled = null;
    this.resize(viewport);
  }
  unwatch() {
    this.stopCast();
    Object.assign(this, { tell: quiet, onFrame: (_data, done) => done(), onShown: quiet, onTurned: quiet, onLoaded: quiet });
    this.#view = null;
  }
  resize(viewport) {
    this.#view = viewport;
    this.#emulate(this.#active);
    // 改一次说一次，没变也说：页面等着它，才知道后面的画面是新视口的。
    const event = { type: 'viewport', ...this.#metrics(), desktop: this.desktop };
    this.#told.viewport = JSON.stringify(event);
    this.tell(event);
    this.#changed();
    this.onShown();
  }
  // 正在输入的框滚进视口，回答它在视口里的上下边；不在输入，或在框架里算不出，都是 null。
  async reveal() {
    const tab = this.#active;
    if (!tab?.focus.editable || tab.dialog) return { box: null };
    const [session, context] = tab.focusFrom.split(' ');
    const { result } = await this.#send(tab, 'Runtime.evaluate', { contextId: Number(context), expression: 'codaReveal()', returnByValue: true }, session).catch(() => ({ result: {} }));
    return { box: result.value ?? null };
  }
  setDesktop(on) {
    this.desktop = on;
    this.resize(this.#view);
  }
  // 页面排版用的视口，坐标都按它算。「电脑版」按至少 1280 宽排，高度照比例。
  #metrics() {
    const { width, height, mobile } = this.#view;
    if (!this.desktop || !mobile || width >= DESKTOP_WIDTH) return { width, height, dpr: this.#scale, mobile: mobile && !this.desktop };
    return { width: DESKTOP_WIDTH, height: Math.round(height * DESKTOP_WIDTH / width), dpr: this.#scale, mobile: false };
  }
  #emulate(tab) {
    if (!tab?.session || !this.#view) return;
    const { width, height, dpr, mobile } = this.#metrics();
    this.#send(tab, 'Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile,
      // 手机的屏幕就是视口；电脑的窗口比屏幕还大时，屏幕跟着变大。
      ...(mobile ? {} : { screenWidth: Math.max(SCREEN[0], width), screenHeight: Math.max(SCREEN[1], height) }) });
    this.#send(tab, 'Emulation.setTouchEmulationEnabled', { enabled: this.#view.mobile, ...(this.#view.mobile ? { maxTouchPoints: 5 } : {}) });
  }
  startCast({ quality, scale }) {
    this.stopCast();
    const tab = this.#active, { width, height, dpr } = this.#metrics(), times = scale === 'full' ? dpr : scale;
    if (!tab?.session) return;
    this.#cast = { tab, params: { format: 'jpeg', quality, maxWidth: Math.round(width * times), maxHeight: Math.round(height * times) }, since: Date.now(), timer: null, busy: false, turned: false };
    this.#openCast(this.#cast);
  }
  stopCast() {
    clearTimeout(this.#cast?.timer);
    if (this.#cast?.tab.session) this.#send(this.#cast.tab, 'Page.stopScreencast');
    this.#cast = null;
  }
  // 正赶上网页切换时 Chrome 会拒绝：这一路还要就接着试。`busy`：正等应答，或已经开了；`turned`：等应答的时候网页换好了。
  async #openCast(cast) {
    clearTimeout(cast.timer);
    cast.busy = true;
    cast.turned = false;
    try {
      await this.#send(cast.tab, 'Page.startScreencast', cast.params);
      if (cast === this.#cast) this.#stall(null);
    } catch (error) {
      if (cast !== this.#cast) return;
      cast.busy = false;
      if (cast.turned) this.#openCast(cast);
      else if (Date.now() - cast.since < CAST_WITHIN) cast.timer = setTimeout(() => this.#openCast(cast), RECAST);
      else this.#stall(`浏览器一直没开始传画面（${error.message}）`);
    }
  }
  // 网页换好了：没开成的画面流马上再试，过了时限的也是。这条事件可能比拒绝先到。
  #recast(tab) {
    const cast = this.#cast;
    if (cast?.tab !== tab) return;
    if (cast.busy) cast.turned = true; else this.#openCast(cast);
  }
  #stall(reason) {
    if (reason === this.#stalled) return;
    this.#stalled = reason;
    this.tell({ type: 'stalled', reason });
  }
  async shot(quality) {
    const tab = this.#active;
    // 弹窗开着时网页不画，截图等不到。
    if (!tab?.session || tab.dialog) return null;
    const { data } = await this.#cdp.send('Page.captureScreenshot', { format: 'jpeg', quality, optimizeForSpeed: true }, tab.session, { timeout: 5000 });
    return tab === this.#active ? Buffer.from(data, 'base64') : null;
  }

  // —— 标签页 ——
  #send(tab, method, params = {}, session = tab.session) {
    const sent = this.#cdp.send(method, params, session);
    sent.catch(quiet);
    return sent;
  }
  // 装上隔离环境的脚本；`session` 是标签页自己的，或它里面一个跨域 iframe 的。
  #install(tab, session) {
    this.#sessions.set(session, tab);
    this.#send(tab, 'Page.enable', {}, session);
    this.#send(tab, 'Runtime.enable', {}, session);
    // 绑定生效前就有的隔离环境，脚本在那里什么也没装：各补跑一次。之后才有的，一生出来就带着绑定。
    this.#send(tab, 'Runtime.addBinding', { name: BINDING, executionContextName: WORLD }, session).then(() => {
      for (const world of tab.worlds.values()) if (world.session === session) this.#send(tab, 'Runtime.evaluate', { contextId: world.context, expression: SOURCE }, session);
    }, quiet);
    this.#send(tab, 'Page.addScriptToEvaluateOnNewDocument', { source: SOURCE, worldName: WORLD, runImmediately: true }, session);
    this.#send(tab, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }] }, session);
  }
  // 沿用初始空白页全局对象的新文档（同源的新窗口与 iframe），Chrome 不一定再跑登记的脚本：换了文档就补跑一次，跑过的不会重来。
  async #reach(tab, session, frameId) {
    try {
      const { executionContextId } = await this.#send(tab, 'Page.createIsolatedWorld', { frameId, worldName: WORLD }, session);
      await this.#send(tab, 'Runtime.evaluate', { contextId: executionContextId, expression: SOURCE }, session);
    } catch { /* 这会儿又换了文档，它自己的那次会补 */ }
  }
  async #attach({ targetId, url, title }) {
    const quietly = this.#restoring, tab = { id: targetId, url, title, opener: this.#active?.id, session: null, loading: false, back: false, forward: false, dialog: null, focus: NO_FOCUS, zoom: 1, pinch: false, pinched: false, held: null, worlds: new Map() };
    this.#tabs.set(targetId, tab);
    let session;
    try { ({ sessionId: session } = await this.#cdp.send('Target.attachToTarget', { targetId, flatten: true })); } catch { return; }
    tab.session = session;
    this.#install(tab, session);
    this.#send(tab, 'Page.setInterceptFileChooserDialog', { enabled: true });
    this.#emulate(tab);
    // 网页开的窗口、要的新标签直接看；恢复上次的那些留在后面。
    if (!quietly || tab === this.#active) this.#activate(tab);
    this.#changed();
  }
  #activate(tab) {
    this.stopCast();
    this.#active = tab;
    this.#select = null;
    if (tab.session) {
      this.#cdp.send('Target.activateTarget', { targetId: tab.id }).catch(quiet);
      this.#send(tab, 'Page.bringToFront');
      this.#emulate(tab);
      this.#history(tab);
    }
    this.#changed();
    this.onShown();
  }
  #tab(id) {
    const tab = this.#tabs.get(id);
    if (!tab) throw new Failure(404, 'tab_gone', '这个标签页已经关了');
    return tab;
  }
  switchTab(id) { this.#activate(this.#tab(id)); }
  // 接上了才回答：拿着编号就能让它打开网页。
  async newTab(url = BLANK) {
    const { targetId } = await this.#cdp.send('Target.createTarget', { url });
    await this.#tabs.get(targetId)?.attached;
    return { tab: targetId };
  }
  async closeTab(id) {
    this.#tab(id);
    await this.#cdp.send('Target.closeTarget', { targetId: id });
  }

  // —— 导航 ——
  get #page() {
    if (!this.#active?.session) throw new Failure(409, 'page_opening', '网页正在打开，请稍后再试');
    return this.#active;
  }
  async #history(tab) {
    const { currentIndex, entries } = await this.#send(tab, 'Page.getNavigationHistory').catch(() => ({ entries: [] }));
    tab.back = currentIndex > 0;
    tab.forward = currentIndex < entries.length - 1;
    this.#changed();
  }
  // `id` 是哪个标签页，不写就是当前的。不等它加载：结果都在事件里。下载与被下一次导航顶掉的（ERR_ABORTED）不算出错。
  navigate(url, id) {
    const tab = id === undefined ? this.#page : this.#tab(id);
    if (!tab.session) throw new Failure(409, 'page_opening', '网页正在打开，请稍后再试');
    this.#send(tab, 'Page.navigate', { url }).then(({ errorText }) => {
      if (errorText && errorText !== 'net::ERR_ABORTED') this.tell({ type: 'error', code: 'navigation_failed', message: `打不开这个网页（${errorText}）` });
    }, quiet);
  }
  async go(step) {
    const tab = this.#page, { currentIndex, entries } = await this.#send(tab, 'Page.getNavigationHistory'), entry = entries[currentIndex + step];
    if (entry) this.#send(tab, 'Page.navigateToHistoryEntry', { entryId: entry.id });
  }
  reload() { this.#send(this.#page, 'Page.reload'); }
  stop() { this.#send(this.#page, 'Page.stopLoading'); }

  // —— 弹窗与下拉框 ——
  async answer({ accept, text }) {
    const tab = this.#page;
    if (!tab.dialog) throw new Failure(409, 'dialog_gone', '这个弹窗已经不在了');
    await this.#send(tab, 'Page.handleJavaScriptDialog', { accept, ...(text === undefined ? {} : { promptText: text }) });
  }
  async pick(id, indexes) {
    const select = this.#select;
    if (select?.shown.id !== id) throw new Failure(409, 'select_gone', '这个下拉框已经不在了');
    this.#select = null;
    this.#changed();
    if (indexes === null) return;
    const { result } = await this.#send(select.tab, 'Runtime.evaluate', { contextId: select.context, returnByValue: true, userGesture: true,
      expression: `codaPick(${select.serial}, ${JSON.stringify(indexes)})` }, select.session).catch(() => ({ result: {} }));
    if (result.value !== true) throw new Failure(409, 'select_gone', '这个下拉框已经不在了');
  }
  // 选中的文字：焦点在哪个框架，就是哪个框架的。
  async selection() {
    const tab = this.#page, asked = [...tab.worlds.values()].map(({ session, context }) =>
      this.#send(tab, 'Runtime.evaluate', { contextId: context, expression: 'codaSelected()', returnByValue: true }, session).then(({ result }) => result.value, () => null));
    return { text: tab.dialog ? '' : (await Promise.all(asked)).find(text => typeof text === 'string') ?? '' };
  }
  // 开一张标签页里没有的空白页，头一次要读时才开，一直用到浏览器关闭。
  async #open() {
    const { targetId } = await this.#cdp.send('Target.createTarget', { url: BLANK, hidden: true, background: true });
    const { sessionId } = await this.#cdp.send('Target.attachToTarget', { targetId, flatten: true });
    // 让它以为自己有焦点，才收得到粘贴；正在看的网页的焦点不动。
    await this.#cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
    await this.#cdp.send('Runtime.evaluate', { expression: DESK }, sessionId);
    return sessionId;
  }
  // 剪贴板里的文字，没有文字是空串。那张空白页出了事，下次另开。
  async #clipboard() {
    this.#desk ??= this.#open();
    try {
      const session = await this.#desk, ask = expression => this.#cdp.send('Runtime.evaluate', { expression, returnByValue: true }, session, { timeout: 5000 });
      await ask(`globalThis.pasted = ''; document.querySelector('textarea').focus()`);
      await this.#cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'v', commands: ['paste'] }, session);
      return (await ask(`(text => (globalThis.pasted = '', text))(globalThis.pasted)`)).result.value;
    } catch (error) { this.#desk = null; throw error; }
  }
  // 网页复制了：把字交给那时正在看的人（`tell`），读的时候换了人就不给。一次一次地读。`sure`：肯定写了；不肯定的，与上次读到的（`#clip`）
  // 不同才算，不然是网页取消了复制，剪贴板里还是旧的。
  #copied(tab, sure, tell = this.tell) {
    if (tab !== this.#active) return;
    clearTimeout(this.#copying);
    this.#sure ||= sure;
    this.#copying = setTimeout(() => {
      const certain = this.#sure;
      this.#sure = false;
      this.#reading = this.#reading.then(async () => {
        const before = this.#clip, text = this.#clip = await this.#clipboard();
        if (text && (certain || text !== before) && tell === this.tell) tell({ type: 'copied', text: short(text) });
      }).catch(quiet);
    }, COPIED);
  }
  async #offer(tab, session, context, { serial, multiple, options, rect: [left, top, width, height], at }) {
    const { cssVisualViewport: view } = await this.#send(tab, 'Page.getLayoutMetrics');
    // 点开的：框架里的点对上刚才点按的位置，哪一层 iframe 都一样；按键打开的只在顶层框架里算得出。
    const x = at && tab.point ? tab.point.x + (left - at[0]) * view.scale : session === tab.session ? (left - view.offsetX) * view.scale : null;
    const y = at && tab.point ? tab.point.y + (top - at[1]) * view.scale : session === tab.session ? (top - view.offsetY) * view.scale : null;
    if (tab !== this.#active) return;
    const id = String(++this.#serial);
    this.#select = { tab, session, context, serial, shown: { id, multiple, options, rect: x === null ? null : { x, y, width: width * view.scale, height: height * view.scale } } };
    this.#changed();
  }

  // —— 输入 ——（除了双指，都不等应答：点出弹窗的那一下，要等弹窗答完 Chrome 才应答。）回答 Chrome 的应答，没有发出去的不回答。
  input(event, tab = this.#active) {
    if (!tab?.session || tab.dialog) return;
    if (tab.held) {
      const last = tab.held.at(-1);
      if (last?.type === 'touch' && last.phase === 'move' && event.type === 'touch' && event.phase === 'move' && event.points.length > 1) tab.held.pop();
      return void tab.held.push(event);
    }
    const { type, phase, modifiers } = event;
    // Chrome 会把收到的坐标再乘上网页的缩放：没有手机视口声明的网页一打开就是缩着的，双指放大也算。先除掉，才落在看见的地方。
    const at = point => ({ ...point, x: point.x / tab.zoom, y: point.y / tab.zoom }), { x, y } = at(event);
    if (type === 'touch') {
      // Chrome 按前后两次的触点差判断哪根手指抬起：还有手指在屏幕上时，抬起也写成移动。
      if (phase === 'start') tab.point = event.points.at(-1);
      const name = phase === 'cancel' ? 'touchCancel' : !event.points.length ? 'touchEnd' : phase === 'start' ? 'touchStart' : 'touchMove';
      const sent = this.#send(tab, 'Input.dispatchTouchEvent', { type: name, touchPoints: name === 'touchCancel' ? [] : event.points.map(at), modifiers });
      // `pinched`：从放上第二根手指，到全部抬起。手指是一根一根抬的，每一次抬起都等。
      const lifted = tab.pinched && (phase === 'end' || phase === 'cancel');
      tab.pinch = event.points.length > 1;
      tab.pinched = tab.pinch || tab.pinched && event.points.length > 0;
      if (lifted || tab.pinch && name === 'touchMove') this.#pinched(tab, sent);
      return sent;
    }
    if (type === 'mouse') {
      if (phase === 'down') tab.point = { x: event.x, y: event.y };
      const { button, buttons, clicks } = event;
      return this.#send(tab, 'Input.dispatchMouseEvent', { type: { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased' }[phase], x, y, button, buttons, clickCount: clicks, modifiers });
    }
    if (type === 'wheel') {
      return this.#send(tab, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: event.dx, deltaY: event.dy, modifiers });
    }
    if (type === 'key') return this.#send(tab, 'Input.dispatchKeyEvent', keyEvent(event));
    // 粘贴要读剪贴板，等的时候网页可能把焦点挪走了：不贴到别处。
    if (event.at !== undefined && event.at !== tab.focus.at) return void this.tell({ type: 'error', code: 'focus_moved', message: '输入的地方变了，没有粘贴，请再试一次' });
    return this.#send(tab, 'Input.insertText', { text: event.text });
  }

  // 双指每挪一步，网页的缩放就可能变，画面带来的缩放又晚到：等这一步做完、缩放问着不变了，再给后面的，不然越缩越偏。
  // 抬手也等：最后一步的缩放常在抬手的应答前后才生效，紧跟着到的点按还用上一步的就点偏。
  async #pinched(tab, sent) {
    const held = tab.held = [];
    try {
      await sent;
      for (let was; was !== tab.zoom;) {
        was = tab.zoom;
        tab.zoom = (await this.#send(tab, 'Page.getLayoutMetrics')).cssVisualViewport.scale;
      }
    } catch { /* 标签页没了 */ }
    tab.held = null;
    for (const event of held) this.input(event, tab);
  }

  // —— Chrome 说的 ——
  #on = {
    'Target.targetCreated': ({ targetInfo }) => {
      if (targetInfo.type !== 'page') return;
      const attached = this.#attach(targetInfo);
      this.#tabs.get(targetInfo.targetId).attached = attached;
    },
    'Target.targetInfoChanged': ({ targetInfo: { targetId, url, title } }) => {
      const tab = this.#tabs.get(targetId);
      if (!tab) return;
      Object.assign(tab, { url, title });
      this.#changed();
    },
    'Target.targetDestroyed': ({ targetId }) => {
      const tab = this.#tabs.get(targetId);
      if (!tab || this.#closing) return;
      this.#tabs.delete(targetId);
      if (tab === this.#active) {
        tab.session = null;
        const next = this.#tabs.get(tab.opener) ?? [...this.#tabs.values()].at(-1);
        // 最后一页关了，开一张空白的。
        if (next) this.#activate(next); else { this.#active = null; this.newTab().catch(quiet); }
      }
      this.#changed();
    },
    'Target.targetCrashed': ({ targetId }) => {
      if (targetId === this.#active?.id) this.tell({ type: 'error', code: 'page_crashed', message: '这个网页崩溃了，重新载入可以再打开' });
    },
    'Target.attachedToTarget': ({ sessionId, targetInfo }, tab) => { if (tab && targetInfo.type === 'iframe') this.#install(tab, sessionId); },
    'Target.detachedFromTarget': ({ sessionId }, tab) => {
      for (const [key, world] of tab?.worlds ?? []) if (world.session === sessionId) tab.worlds.delete(key);
      this.#sessions.delete(sessionId);
    },
    'Runtime.executionContextCreated': ({ context: { id, name } }, tab, session) => { if (name === WORLD) tab?.worlds.set(`${session} ${id}`, { session, context: id }); },
    'Runtime.executionContextDestroyed': ({ executionContextId }, tab, session) => { tab?.worlds.delete(`${session} ${executionContextId}`); },
    'Runtime.executionContextsCleared': (_, tab, session) => { for (const [key, world] of tab?.worlds ?? []) if (world.session === session) tab.worlds.delete(key); },
    'Page.screencastFrame': ({ data, sessionId, metadata }, tab) => {
      const done = () => this.#send(tab, 'Page.screencastFrameAck', { sessionId });
      if (!tab.pinch) tab.zoom = metadata.pageScaleFactor;
      if (tab !== this.#cast?.tab) return done();
      // 刚改视口时还会来一两张旧视口的，不要。
      const { width, height } = this.#metrics(), { maxWidth } = this.#cast.params;
      // 刚接上、刚改时还有只画了上面一截的，刚换小时还有原来那么大的，也不要。缩小的图边长取整，差的几个像素要按倍数放宽。
      const [wide, high] = sizeOf(data) ?? [maxWidth, height * maxWidth / width];
      if (wide <= maxWidth && metadata.deviceWidth === width && metadata.deviceHeight === height && Math.abs(high * width / wide - height) <= 4 * Math.max(1, width / wide)) this.onFrame(data, done, metadata.timestamp * 1000); else done();
    },
    'Page.frameStartedLoading': ({ frameId }, tab) => this.#loading(tab, frameId, true),
    'Page.frameStoppedLoading': ({ frameId }, tab) => this.#loading(tab, frameId, false),
    'Page.navigatedWithinDocument': ({ frameId }, tab) => { if (frameId === tab.id) this.#history(tab); },
    'Page.frameNavigated': ({ frame }, tab, session) => {
      this.#reach(tab, session, frame.id);
      if (frame.parentId || session !== tab.session) return;
      tab.focus = NO_FOCUS;
      this.#recast(tab);
      if (tab === this.#active) {
        // 导航途中改的视口，换进程后的新页面收不到。
        this.#emulate(tab);
        this.onTurned();
      }
      if (this.#select?.tab === tab) this.#select = null;
      if (!allowed(frame.url)) {
        this.#send(tab, 'Page.navigate', { url: BLANK });
        this.tell({ type: 'error', code: 'blocked_scheme', message: '只能打开 http 和 https 网页' });
      }
      this.#history(tab);
    },
    'Page.javascriptDialogOpening': ({ type, message, defaultPrompt, url }, tab) => {
      tab.dialog = { kind: type, message, default: defaultPrompt ?? '', url };
      tab.asked = this.tell;
      this.#changed();
    },
    'Page.javascriptDialogClosed': (_, tab) => {
      tab.dialog = null;
      this.#changed();
      // 复制完马上弹窗的，Chrome 有时不再说剪贴板变了：弹窗没了，自己看一眼，给弹窗时正在看的人。
      this.#copied(tab, false, tab.asked);
      if (tab === this.#active) this.onShown();
    },
    'Page.fileChooserOpened': ({ mode }) => this.tell({ type: 'file', multiple: mode === 'selectMultiple', message: '远程浏览器里还不能选文件上传' }),
    'Browser.downloadWillBegin': ({ url, suggestedFilename }) => this.tell({ type: 'download', url, name: suggestedFilename, message: `没有下载「${suggestedFilename}」：远程浏览器不保存文件` }),
    'Runtime.bindingCalled': ({ name, payload, executionContextId }, tab, session) => {
      if (name !== BINDING) return;
      const { kind, ...told } = JSON.parse(payload), from = `${session} ${executionContextId}`;
      if (kind === 'select') return void this.#offer(tab, session, executionContextId, told).catch(quiet);
      // 排在它引起的焦点变化后面说。
      if (kind === 'tap') return queueMicrotask(() => { if (tab === this.#active) this.tell({ type: 'tap' }); });
      if (kind === 'copied') return this.#copied(tab, told.sure);
      if (kind === 'picked') { if (tab === this.#active) this.tell({ type: 'picked', text: short(told.text), editable: told.editable, at: tab.focus.at }); return; }
      if (kind === 'title') { tab.title = told.title; return this.#changed(); }
      // 焦点从一个框架移到另一个，两边各报一次：离开的只能清掉自己报的。
      if (!told.editable && tab.focusFrom !== from) return;
      tab.focus = { ...told, at: told.editable ? ++this.#places : null };
      tab.focusFrom = from;
      this.#changed();
    },
  };
  #loading(tab, frameId, loading) {
    if (frameId !== tab.id) return;
    if (loading) tab.loadingAt ??= Date.now();
    else {
      if (tab.loadingAt && tab === this.#active) this.onLoaded(Date.now() - tab.loadingAt);
      tab.loadingAt = null;
    }
    tab.loading = loading;
    if (!loading) { this.#history(tab); this.#recast(tab); }
    this.#changed();
  }

  // 正常关闭：网页的数据写完再退。
  close() {
    this.#closing = true;
    return this.#cdp.send('Browser.close');
  }
}
