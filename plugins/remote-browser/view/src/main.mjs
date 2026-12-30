// Coda 在机器上打开的那一页：画面、连接状态、手机与 Mac 的输入，和盖在上面的浮层。打开就连，离开就断。
import { Keyboard, shortcut } from './keys.mjs';
import { Link } from './link.mjs';
import { Meter } from './meter.mjs';
import { Outbox } from './outbox.mjs';
import { el, hostOf, icon, ICONS, Panels, speedOf } from './panels.mjs';
import { Latest, scaleOf, toPage } from './picture.mjs';
import { EDGE, Mouse, Touch } from './pointer.mjs';
import { Receipts } from './receipts.mjs';
import { Teller } from './tell.mjs';
import { modeOf, Typing } from './typing.mjs';

const coda = window.coda, mac = coda.platform !== 'ios', machine = coda.machine?.name || '这台机器';
const $ = id => document.getElementById(id);
const app = $('app'), whole = $('page'), stage = $('stage'), picture = $('picture'), ime = $('ime'), url = $('url');
app.classList.add(mac ? 'mac' : 'ios');
const teller = new Teller(coda);

const NOWHERE = { id: null, url: '', title: '', loading: false, back: false, forward: false };
let view = null, page = NOWHERE, tabs = { tabs: [], active: null }, quality = 'auto', addressing = false;
// 这一次打开的页面：受控端据此认出自动重连的是不是它自己。
const me = String(crypto.getRandomValues(new Uint32Array(4)));

// —— 连接 ——
const area = () => ({ width: stage.clientWidth, height: stage.clientHeight, mobile: !mac });
const side = n => Math.min(4096, Math.max(100, Math.round(n)));
const viewport = () => ({ width: side(stage.clientWidth), height: side(stage.clientHeight), dpr: devicePixelRatio, mobile: !mac });
let asked = '', joined = 0;   // `joined`：连上过几次
const link = new Link({
  fetch: (...given) => fetch(...given), base: 'coda-view://service/page',
  hello: () => { const now = viewport(); asked = JSON.stringify(now); return { viewport: now, quality, page: me, zone: Intl.DateTimeFormat().resolvedOptions().timeZone }; },
  on: {
    open() { joined++; turning = 0; meter.reset(); receipts.start(); outbox.start(); outbox.push(...owed.splice(0)); latest.reset(); fit(); },
    state: render,
    event: event => heard[event.type]?.(event),
    // 视口的事件总在它的画面之前，到的时候是哪个视口，就是哪个的。
    frame(frame) {
      const at = performance.now();
      receipts.got(frame.number, at);
      meter.got(frame.size);
      if (frame.jpeg) latest.push({ ...frame, view, at }); else receipts.done(frame.number);
    },
  },
});
const meter = new Meter(), gone = () => link.gone();
const receipts = new Receipts({ send: receipt => link.ack(receipt), gone, trip: ms => meter.add('trip', ms) });
const outbox = new Outbox({ send: batch => link.input(batch), gone, sent: (seq, times) => meter.sent(seq, times), trip(ms) { meter.add('trip', ms); receipts.measured(ms); } });
// 断开时还按着的手指、鼠标与键，记下它们的放开，新的连接一开始就补上。
const owed = [];
// 挪一挪鼠标不算动手。
const send = event => {
  if (event.type !== 'mouse' || event.phase !== 'move') teller.act();
  return link.live ? outbox.push(event) : owed.push(event);
};
// 做一件事；没做成就说一声。跟着画面与焦点自己发的、关掉浏览器，不算用户动手。
const act = body => {
  if (!link.live) return null;
  if (!['viewport', 'reveal', 'close', 'clear'].includes(body.action)) teller.act();
  return link.act(body).catch(error => { if (typeof error.code === 'string' && !['session_gone', 'dialog_gone'].includes(error.code)) toast(error.message); return null; });
};

// —— 画面 ——
// 画着的那一张的视口：画布、布局与坐标都按它。`turning`：要求改、受控端还没说改好的有几次。
let drawn = null, turning = 0;
const steady = () => !turning && drawn !== null && drawn === view;
// 改视口：从这一刻到新视口的第一张画出来，画面上的点按与鼠标都不收。
async function turn(body) {
  touch.cancel();
  mouse.release();
  turning++;
  if (!await act(body)) turning = Math.max(0, turning - 1);
}
const latest = new Latest({
  decode: frame => createImageBitmap(frame.jpeg),
  draw(image, frame) {
    const { number, view } = frame;
    const pixels = Math.min(2, Math.max(1, devicePixelRatio)), width = Math.round(view.width * pixels), height = Math.round(view.height * pixels);
    // 画布的大小只在这里、与新的一张同时换，所以不会闪。
    if (picture.width !== width || picture.height !== height) Object.assign(picture, { width, height });
    picture.getContext('2d').drawImage(image, 0, 0, width, Math.round(image.height * width / image.width));
    drawn = view;
    place();
    receipts.shown(number, meter.drew(frame));
  },
  skip: ({ number }) => receipts.done(number),
});
function place() {
  if (!drawn) return;
  const scale = scaleOf(drawn, area());
  Object.assign(picture.style, { width: `${drawn.width * scale}px`, height: `${drawn.height * scale}px`, top: `${-lift}px` });
}
const at = (x, y) => toPage(drawn, scaleOf(drawn, area()), picture.getBoundingClientRect(), x, y);

// 手机键盘盖住了画面区底下多高的一截（`hidden`），画面为它上移了多少（`lift`）。网页的视口不变，点按照样落在看见的地方。
const KEYBOARD = 120, MARGIN = 12;   // 比这矮的是外接键盘那一小条
let hidden = 0, lift = 0, finger = null;
const covered = () => whole.clientHeight - app.clientHeight;
function lay() {
  const up = !addressing && covered() > KEYBOARD;
  // 键盘被人收走了，焦点还留着：当作不要了。
  if (typing.open && !up && app.classList.contains('typing')) typing.close();
  app.classList.toggle('typing', typing.open && up);
  hidden = Math.max(0, stage.getBoundingClientRect().bottom - $(typing.open && up ? 'keys' : 'dock').getBoundingClientRect().top);
  stage.style.setProperty('--hidden', `${hidden}px`);
  raise(lift);
  reveal();
}
function raise(to) {
  const was = lift;
  lift = Math.min(Math.max(to, 0), hidden);
  place();
  return lift !== was;
}
// 正在输入的框移到露着的那一截里；太高放不下、受控端算不出的，就看刚点的地方。
async function reveal() {
  if (!typing.open || !hidden) return;
  const { box } = await act({ action: 'reveal' }) ?? {}, seen = stage.clientHeight - hidden, scale = scaleOf(drawn, area());
  const { top, bottom } = box && (finger === null || (box.bottom - box.top) * scale < seen) ? box : { top: finger, bottom: finger };
  if (top !== null) raise(Math.min(Math.max(lift, bottom * scale + MARGIN - seen), top * scale - MARGIN));
}

// 画面区变了大小：停手一会儿再报；一直在变时也隔一阵报一次。手机上改网址时键盘盖住的不算。
const REST = 120, OFTEN = 400;
let resting = null, since = 0;
function fit() {
  place();
  if (!link.live || (addressing && !mac)) return;
  if (resting === null) since = performance.now();
  clearTimeout(resting);
  resting = setTimeout(() => {
    resting = null;
    const now = viewport(), text = JSON.stringify(now);
    if (text === asked) return;
    asked = text;
    turn({ action: 'viewport', viewport: now });
  }, Math.max(0, Math.min(REST, since + OFTEN - performance.now())));
}
new ResizeObserver(fit).observe(stage);
if (!mac) new ResizeObserver(lay).observe(app);

// —— 受控端说的 ——
let asking = null, answering = false;
// 答弹窗：一次答复在路上时不再发；没送到就还能再点。
async function answer(accept, text) {
  if (answering) return;
  answering = true;
  await act({ action: 'dialog', accept, ...(text === undefined ? {} : { text }) });
  answering = false;
}
const heard = {
  viewport(event) { view = event; turning = Math.max(0, turning - 1); if (panels.kind === 'more') more(); },
  tabs(event) { tabs = event; if (panels.kind === 'tabs') showTabs(); bars(); },
  page(event) { page = event; teller.see(event); picture.setAttribute('aria-label', page.title ? `网页画面：${page.title}` : '网页画面'); bars(); },
  focus(event) {
    spot = event.at;
    typing.focus(event.editable);
    if (!event.editable) return;
    mode = modeOf(event);
    if (typing.open) { ime.inputMode = mode; reveal(); }
  },
  tap() { if (!mac) { typing.tapped(); reveal(); } },
  dialog({ dialog }) {
    meter.forget();
    const text = JSON.stringify(dialog);
    answering = false;
    // 断线回来还是那个弹窗：留着已经打的字。
    if (dialog && !(panels.kind === 'dialog' && text === asking)) { typing.close(); panels.dialog(dialog, answer); }
    else if (!dialog && panels.kind === 'dialog') panels.close();
    asking = text;
    bars();
  },
  select({ select }) {
    if (select) { typing.close(); panels.select(select, indexes => act({ action: 'select', id: select.id, indexes })); }
    else if (panels.kind === 'select') panels.close();
  },
  copied({ text }) {
    if (performance.now() - touched > FRESH) return;
    keep(text);
  },
  // 长按选中了字，或按在输入框上：在手指旁边问要做什么。
  picked({ text, editable, at }) {
    const items = [text === '' ? null : ['复制', true, () => keep(text)], editable ? ['粘贴', true, () => actions.paste(at)] : null].filter(Boolean);
    if (items.length && !panels.kind) panels.menu(pressed.x, pressed.y, items, { above: true });
  },
  file: () => toast('暂不支持选择文件'),
  download: () => toast('暂不支持下载'),
  error: event => toast(event.code === 'navigation_failed' ? '打不开这个网页' : event.message),
  // 连接还好好的，画面流开不了；开成了 `reason` 是 null。
  stalled: ({ reason }) => cover(reason ? { name: 'stalled', reason } : link.state),
};

// —— 连接状态 ——
const spinner = () => el('div', { className: 'spin' });
const again = (label, className = '') => el('button', { className, onclick: () => link.start() }, label);
// 装浏览器：进度那几行只换字，不重画，转圈才不会一跳一跳。
const step = el('p'), bar = el('progress', { max: 100 });
const STEPS = { check: '正在检查这台机器…', download: '正在下载', install: '正在安装，要几分钟…', try: '正在试着打开…' };
function progress({ step: now, percent }) {
  step.textContent = `${STEPS[now]}${percent === undefined ? '' : ` ${percent}%`}`;
  bar.hidden = percent === undefined;
  bar.value = percent ?? 0;
}
// 能粘贴到那台机器上执行的命令。提示条在这一层下面，抄没抄上写在按钮上。
function command(text) {
  const copy = el('button', { className: 'plain', async onclick() {
    try { await coda.copy(text); copy.textContent = '已复制'; } catch { copy.textContent = '没有复制上，请选中命令自己复制'; }
  } }, '复制');
  return [el('pre', {}, text), copy];
}
// 没有浏览器时能做什么：能装的给按钮，装不了的给原因与命令；好友和别的原因只有「重试」。
function remedy({ reason, install }) {
  const begin = label => el('button', { onclick: () => link.install() }, label), [code, copy] = install?.command ? command(install.command) : [];
  const [says, ...buttons] = install?.state === 'ready' ? [`会装上 ${install.name}，没有中文字体的话也一起装，大约占用 ${install.size / 1000} GB 空间。`, begin('安装浏览器'), again('重试', 'plain')]
    : install?.state === 'failed' ? [reason, begin('重试安装'), copy] : [reason, again('重试'), copy];
  return [el('p', {}, says), code, el('div', { className: 'choices' }, ...buttons.filter(Boolean))].filter(Boolean);
}
const OVER = {
  opening: () => [spinner(), el('b', {}, '正在打开浏览器…'), el('p', {}, machine)],
  reconnecting: () => [el('div', { className: 'capsule' }, spinner(), '正在重新连接…')],
  failed: ({ code, reason }) => [icon(ICONS.warn, 'warn'), el('b', {}, { offline: `${machine} 离线`, service_unavailable: '远程浏览器暂时不能用' }[code] ?? `连不上 ${machine}`), el('p', {}, reason ?? '网络不通，或者它没有开机。恢复后会自动连上。'), again('重试')],
  refused: ({ reason }) => [icon(ICONS.warn, 'warn'), el('b', {}, '不能使用这个浏览器'), el('p', {}, reason)],
  unavailable: ({ reason, install }) => [icon(ICONS.warn, 'warn'), el('b', {}, `${machine} 上没有可用的浏览器`), ...remedy({ reason, install })],
  installing: () => [spinner(), el('b', {}, '正在安装浏览器'), step, bar, el('p', {}, '离开这个页面也会接着装，回来能看到进度。')],
  stalled: ({ reason }) => [icon(ICONS.warn, 'warn'), el('b', {}, '画面没出来'), el('p', {}, reason), again('重试')],
  taken: ({ by }) => [el('b', {}, `已被「${by}」接管`), el('p', {}, '网页还开着，那边正在用。'), again('重新连接')],
  busy: ({ by, owner }) => by ? [el('b', {}, `「${by}」正在使用`), el('p', {}, '重新连接会接过来，那边的浏览器会关闭。'), again('重新连接')]
    : [el('b', {}, owner ? '机主正在使用' : '有人正在用'), el('p', {}, '空出来以后再连接。'), again('再试一次')],
  ended: () => [el('b', {}, '对方已停止分享'), el('p', {}, '要接着用，请对方再分享一次。')],
  closed: ({ crashed, reason }) => [crashed ? icon(ICONS.warn, 'warn') : null, el('b', {}, crashed ? '浏览器意外退出了' : '浏览器已关闭'),
    el('p', {}, crashed ? '重新打开会回到原来的标签页。' : reason === '浏览器已关闭' ? '登录状态还在，重新打开会回到原来的标签页。' : reason), again('重新打开')].filter(Boolean),
};
let covering;
function cover(state) {
  const over = $('over'), content = OVER[state.name], same = covering === 'installing' && state.name === covering;
  covering = state.name;
  if (state.name === 'installing') progress(state);
  if (same) return;
  over.hidden = !content;
  over.classList.toggle('dim', state.name === 'reconnecting');
  over.replaceChildren(...content?.(state) ?? []);
}
function render(state) {
  cover(state);
  if (state.name !== 'live') {
    outbox.stop();
    receipts.stop();
    touch.cancel();
    mouse.release();
    keyboard.release();
    clearTimeout(resting);
    resting = null;
    if (panels.kind && !(panels.kind === 'dialog' && state.name === 'reconnecting')) panels.close();
    if (state.name !== 'reconnecting') typing.close();
    teller.quit();
  }
  bars();
}

let toasting;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toasting);
  toasting = setTimeout(() => { $('toast').hidden = true; }, 3500);
}
setInterval(() => {
  const ms = link.live ? meter.middle('operation') : null, badge = $('latency');
  if (panels.kind === 'more') gauge();
  badge.hidden = ms === null;
  if (ms === null) return;
  badge.className = ms > 400 ? 'slow' : ms > 150 ? 'fair' : '';
  $('delay').textContent = `${Math.max(1, Math.round(ms))} 毫秒`;
}, 1000);

// —— 剪贴板 ——
// 网页的焦点现在在哪一处，受控端给的编号；不在能打字的地方是 null。
let spot = null;
// 放进本机剪贴板；回答放没放成。太长的受控端不给，是 null。
async function keep(text) {
  if (text === null) { toast('复制的文字太长，没有放进这台设备的剪贴板'); return false; }
  try { await coda.copy(text); } catch (error) { toast(error.message); return false; }
  toast('已复制');
  return true;
}
// 上一次在这一页点按、按键是什么时候：不是人刚操作过引起的，不动本机剪贴板。
const FRESH = 15_000;
let touched = -Infinity, pressed = { x: 0, y: 0 };
addEventListener('pointerdown', event => { touched = performance.now(); pressed = { x: event.clientX, y: event.clientY }; }, true);
addEventListener('keydown', () => { touched = performance.now(); }, true);

// —— 地址栏与工具 ——
const panels = new Panels({ root: app, mac, closed: () => { if (mac && !addressing) ime.focus({ preventScroll: true }); } });
const actions = {
  back: () => act({ action: 'back' }),
  forward: () => act({ action: 'forward' }),
  reload: () => act({ action: page.loading ? 'stop' : 'reload' }),
  tabs: () => panels.kind === 'tabs' ? panels.close() : showTabs(),
  more: () => panels.kind === 'more' ? panels.close() : more(),
  address: () => address(true),
  'new-tab': () => address(true, '', act({ action: 'new-tab' })),
  'close-tab': () => act({ action: 'close-tab', tab: tabs.active }),
  async copy() {
    const text = (await act({ action: 'selection' }))?.text;
    return !!text && keep(text);
  },
  // 只能在用户点按里调用。读剪贴板要等，贴进点的时候焦点在的那一处；等的时候断过线的不贴，编号只在那一次连接里认。
  paste(at = spot) {
    const began = joined;
    return coda.paste().then(text => {
      if (!text) toast('剪贴板里没有文字'); else if (!link.live || began !== joined) toast('连接断过，没有粘贴，请再试一次'); else insert(text, at);
    }, error => toast(error.message));
  },
  // 字确实到了本机剪贴板才剪。
  async cut() { if (await actions.copy() && link.live) keyboard.press('x', 2); },
};
function showTabs() {
  panels.tabs(tabs, { go: tab => act({ action: 'switch-tab', tab }), shut: tab => act({ action: 'close-tab', tab }), open: actions['new-tab'] });
}
const speed = el('div', { className: 'list speed' });
function gauge() { speed.replaceChildren(...speedOf(meter.numbers).map(([name, value]) => el('div', {}, name, el('small', {}, value)))); }
function more() {
  gauge();
  panels.more({ machine, quality, desktop: view.desktop, speed }, {
    setQuality(mode) { quality = mode; act({ action: 'quality', mode }); more(); },
    setDesktop: on => turn({ action: 'desktop', on }),
    clear: () => act({ action: 'clear' }),
    quit: () => act({ action: 'close' }),
  });
}
let declared = '';
function bars() {
  const live = link.live, free = live && panels.kind !== 'dialog', host = hostOf(page.url), safe = page.url.startsWith('https:');
  const where = $('where');
  where.className = host ? safe ? '' : 'open' : 'empty';
  where.replaceChildren(...host ? [icon(safe ? ICONS.lock : ICONS.open)] : [], el('span', {}, host || '输入网址或搜索'));
  where.setAttribute('aria-label', host ? `网址，${host}，${safe ? '连接安全' : '连接不安全'}` : '输入网址或搜索');
  $('reload').replaceChildren(icon(page.loading ? ICONS.cross : ICONS.reload));
  $('reload').setAttribute('aria-label', page.loading ? '停止载入' : '重新载入');
  $('loading').hidden = !live || !page.loading;
  $('count').textContent = tabs.tabs.length || '';
  $('tabs').setAttribute('aria-label', `标签页，${tabs.tabs.length} 个`);
  for (const id of ['where', 'reload', 'keyboard']) $(id).disabled = !live;
  $('tabs').disabled = $('more').disabled = !free;
  $('back').disabled = !live || !page.back;
  $('forward').disabled = !live || !page.forward;
  if (!mac) return;
  const items = [
    { id: 'back', label: '后退', icon: 'chevron.left', kind: 'button', enabled: live && page.back },
    { id: 'forward', label: '前进', icon: 'chevron.right', kind: 'button', enabled: live && page.forward },
    { id: 'reload', label: page.loading ? '停止载入' : '重新载入', icon: page.loading ? 'xmark' : 'arrow.clockwise', kind: 'button', enabled: live },
    { id: 'tabs', label: `标签页（${tabs.tabs.length}）`, icon: 'square.on.square', kind: 'button', enabled: free },
    { id: 'more', label: '更多', icon: 'ellipsis.circle', kind: 'button', enabled: free },
  ], text = JSON.stringify(items);
  if (text === declared) return;
  declared = text;
  coda.toolbar(items).catch(() => {});
}
coda.on('toolbar', ({ id }) => { if (link.live && !(panels.kind === 'dialog' && ['tabs', 'more'].includes(id))) actions[id]?.(); });

// `into`：网址要开在哪里，是还没答的 `new-tab`；没有就是当前标签页。
let target = null;
function address(on, text = page.url, into = null) {
  if (on && !link.live) return;
  if (on) target = into;
  addressing = on;
  app.classList.toggle('addressing', on);
  $('where').hidden = $('reload').hidden = on;
  url.hidden = $('cancel').hidden = !on;
  if (on) { url.value = text; url.focus({ preventScroll: true }); url.select(); }
  else { url.blur(); fit(); if (mac) ime.focus({ preventScroll: true }); }
}
$('where').addEventListener('click', () => address(true));
url.addEventListener('blur', () => { if (addressing && document.hasFocus()) address(false); });
url.addEventListener('keydown', event => { if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); address(false); } });
$('cancel').addEventListener('click', () => address(false));
$('address').addEventListener('submit', event => {
  event.preventDefault();
  const text = url.value.trim(), into = target;
  address(false);
  if (text) goto(text, into);
});
const OPENS = 10_000;
async function goto(url, into) {
  if (!into) return act({ action: 'goto', url });
  const made = await Promise.race([into, new Promise(resolve => setTimeout(resolve, OPENS))]);
  if (made) act({ action: 'goto', tab: made.tab, url }); else toast('新标签页没有打开，请再试一次');
}
for (const id of ['back', 'forward', 'reload', 'tabs', 'more']) $(id).addEventListener('click', actions[id]);

// —— 手指、鼠标 ——
const touch = new Touch(send, at, dy => raise(lift - dy)), mouse = new Mouse(send, at);
const ours = event => link.live && steady() && (event.target === picture || event.target === stage);
if (!mac) {
  stage.addEventListener('pointerdown', event => {
    if (!ours(event)) return;
    touch.down(event);
    const box = stage.getBoundingClientRect(), ring = el('i', { className: 'pulse' });
    Object.assign(ring.style, { left: `${event.clientX - box.left}px`, top: `${event.clientY - box.top}px` });
    stage.append(ring);
    setTimeout(() => ring.remove(), 450);
  });
  addEventListener('pointermove', event => touch.move(event));
  addEventListener('pointerup', event => { if (touch.up(event)) finger = at(event.clientX, event.clientY).y; });
  addEventListener('pointercancel', () => touch.cancel());
  // iOS 只在点按当中聚焦才给键盘，而点没点到输入框要等受控端说：点了先聚焦，写着不要键盘，等它说了再要。
  // 点画面不让焦点离开，键盘才不会先收再弹。
  stage.addEventListener('mousedown', event => event.preventDefault());
  stage.addEventListener('click', event => { if (ours(event)) ime.focus({ preventScroll: true }); });
  // 拦下拖动，系统才不会把横着滑当成返回。拦按下的话，就没有上面的点按了，所以不拦。
  let edge = false;
  stage.addEventListener('touchstart', event => { if (event.touches.length === 1) edge = event.touches[0].clientX < EDGE; }, { passive: true });
  stage.addEventListener('touchmove', event => { if (!edge && !event.target.closest('#over')) event.preventDefault(); }, { passive: false });
  coda.scroll?.(false);
} else {
  stage.addEventListener('mousedown', event => {
    if (!ours(event)) return;
    event.preventDefault();
    if (addressing) address(false);
    const box = stage.getBoundingClientRect();
    // 输入法的候选窗跟着点的地方走。
    for (const node of [ime, $('composing')]) Object.assign(node.style, { left: `${event.clientX - box.left}px`, top: `${event.clientY - box.top}px` });
    ime.focus({ preventScroll: true });
    if (event.button <= 1 && !event.ctrlKey) mouse.down(event);
  });
  addEventListener('mouseup', event => mouse.up(event));
  addEventListener('mousemove', event => { if (link.live && (mouse.holding || ours(event))) mouse.move(event); });
  stage.addEventListener('wheel', event => { event.preventDefault(); if (ours(event)) mouse.wheel(event, stage.clientHeight); }, { passive: false });
  stage.addEventListener('contextmenu', event => {
    event.preventDefault();
    if (!ours(event)) return;
    const asking = act({ action: 'selection' });
    const [, , copy] = panels.menu(event.clientX, event.clientY, [
      ['返回', page.back, actions.back], ['重新载入', true, () => act({ action: 'reload' })], null,
      ['复制所选文字', false, async () => keep((await asking).text)],
      ['粘贴', true, () => actions.paste()],
    ]);
    asking.then(answer => { copy.disabled = !answer?.text; });
  });
}

// —— 键盘 ——
const keyboard = new Keyboard(send);
// 手机上的输入框一直留着焦点，要不要键盘只改 `inputmode`；收起时等键盘真的落下再换回底栏。
let mode = 'text';
const typing = new Typing({ show(on) {
  ime.inputMode = on ? mode : 'none';
  if (!on) return;
  ime.focus({ preventScroll: true });
  lay();
} });
if (!mac) ime.inputMode = 'none';
function compose(text) {
  $('composing').textContent = text;
  $('composing').hidden = !text;
}
function latches() { for (const button of document.querySelectorAll('[data-latch]')) button.setAttribute('aria-pressed', keyboard.latched.has(button.dataset.latch)); }
function type(text) { if (link.live) keyboard.type(text); latches(); }
function insert(text, at) { if (link.live) keyboard.paste(text, at); latches(); }
function tap(key) { if (link.live) keyboard.tap(key); latches(); }

addEventListener('keydown', event => {
  if (panels.kind || event.isComposing || event.keyCode === 229) return;
  const own = event.target === url, name = shortcut(event);
  if (name && link.live && !(own && ['copy', 'cut'].includes(name))) { event.preventDefault(); actions[name](); return; }
  // ⌘V 留给系统：文字从 paste 事件来。
  if (own || !link.live || (event.metaKey && event.key.toLowerCase() === 'v')) return;
  if (!event.code) {
    // iPhone 的屏幕键盘：字从 beforeinput 来，输入框空着时删除与换行只有这里说。
    if (['Backspace', 'Enter'].includes(event.key)) { event.preventDefault(); tap(event.key); }
    return;
  }
  if (event.target === ime && keyboard.down(event)) event.preventDefault();
}, true);
addEventListener('keyup', event => { if (keyboard.up(event)) event.preventDefault(); }, true);
addEventListener('blur', () => { keyboard.release(); mouse.release(); });
ime.addEventListener('beforeinput', event => {
  if (event.isComposing || event.inputType === 'insertCompositionText') return;
  event.preventDefault();
  if (['insertText', 'insertReplacementText'].includes(event.inputType)) type(event.data ?? event.dataTransfer?.getData('text/plain') ?? '');
  else if (['insertLineBreak', 'insertParagraph'].includes(event.inputType)) tap('Enter');
  else if (event.inputType === 'deleteContentBackward') tap('Backspace');
});
ime.addEventListener('paste', event => { event.preventDefault(); insert(event.clipboardData.getData('text/plain')); });
ime.addEventListener('compositionupdate', event => compose(event.data));
ime.addEventListener('compositionend', event => { compose(''); type(event.data); ime.value = ''; });
ime.addEventListener('blur', () => { typing.close(); compose(''); keyboard.latched.clear(); latches(); });
$('keyboard').addEventListener('click', () => {
  // 要过但没给的，重新聚焦才会再给。
  if (typing.open) ime.blur();
  typing.ask();
});
// 这一排按下就算，焦点不离开输入框，键盘就不会收起。
for (const button of document.querySelectorAll('#keys button:not(#paste)')) {
  button.addEventListener('touchstart', event => event.preventDefault(), { passive: false });
  button.addEventListener('pointerdown', event => {
    event.preventDefault();
    if (button.dataset.latch) { keyboard.latch(button.dataset.latch); latches(); } else tap(button.dataset.key);
  });
}

// 读剪贴板要一次真的点按，所以只拦焦点，不拦按下。
$('paste').addEventListener('mousedown', event => event.preventDefault());
$('paste').addEventListener('click', () => actions.paste());

// —— 看与不看 ——
const leave = () => { if (['opening', 'live', 'reconnecting', 'failed', 'installing'].includes(link.state.name)) link.stop(); };
// 头一次看得见是用户打开（推入之前页面可能一直是隐藏的），以后才是自动重连。
let begun = false;
const seen = shown => {
  if (!shown) return leave();
  if (link.state.name !== 'stopped') return;
  if (begun) link.resume(); else link.start();
  begun = true;
};
coda.on('visibility', seen);
addEventListener('pagehide', leave);
document.addEventListener('visibilitychange', () => seen(!document.hidden));
addEventListener('online', () => link.hurry());
if (mac) { window.focus(); ime.focus({ preventScroll: true }); }
if (!document.hidden) seen(true);
