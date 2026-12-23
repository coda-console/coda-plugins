// 空间管家的浮窗：平时只有角色与一个极小的待签红点。轻点在 Mac 上开头顶的输入框、在 iPhone 上直达原生草稿页；长按或右键是菜单；
// 拖到左右边缘就贴边探头。几何、姿态与规矩在 view/rules.js，这里只画、量与把用户的操作交给它，并与 main.mjs 说话（hello、state、prepareProject、prepared、selectProject、refresh）。
// 点击只落在角色与头顶那块上（`layout({ surfaces })`），别处穿过去。
import { spriteView, greet, frameLoop, dragGestures } from './float.js';
import { listenGestures } from 'coda-view://lib/v1/gestures.js';
import { Bridge } from 'coda-view://lib/v1/bridge.js';
import { listNodes } from './list.js';
import { SIZE, badgeAt, spriteState, spriteFrame, placeholder, firstPaint, configArrived, startup, tuck, untuck, panelWidth, prepareFlow, rereadsScreens,
  tapAction, draftTarget, isSubmit, canRestore, isRestore, inputFocus, badgeOf, geometryQueue, paint, createDrag, poseTarget, poseSettled, frameDelay, FRAME_MS, isRect } from './rules.js';

const coda = window.coda, phone = coda.platform === 'ios';
const $ = id => document.getElementById(id);
const WAVE = 90, MAX_TEXT = 132;                  // 轻点后挥手的帧数；输入框自己滚动前的最大高度
const bridge = new Bridge();
const boot = startup({ phone });                  // 屏幕列表、角色与启动期间的决定都在 rules.js 的 startup；这里只照它的结果做

const wake = frameLoop(run);
const sprites = spriteView($('sprite'), {
  fallback: placeholder,
  standby: (who, path, failed) => {
    const idle = spriteFrame(who, 'idle');
    return failed && path === idle ? spriteFrame(who, 'wave') : idle;
  },
  settled() { if (boot.booting) paintFirst(); else wake(); },
});

let world = { agent: null, character: null, project: null, pendingCount: null, threads: [], working: false };
let tick = 0, waveUntil = 0, tickAt = null;   // 按实际经过的时间推进，保留未满一帧的余量
let pose = null, schedule = null, depth, origin = null, lastFrame = null;  // 姿态、小动作的时间表、探头深度与窗口原点：每帧交给 rules.js 的 paint，再拿回下一帧的
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const ui = { panel: null, text: '', busy: false, prepared: null, force: false, settingsOpen: false };
let natural = 0, measure = true, listKey = '', lastSubmitted = '';
let asked = 0, aiming = null;                     // 轻点请模块重新定位的序号；在等的那一次，开了别的面板或拖动了就不再等

const desk = () => boot.desk;
// 启动期间的那一张（配置到之前是占位）；按实际视口摆，宿主保留着半藏的窄窗口也露出角色的一截。
let firstRetry;
function paintFirst() {
  clearTimeout(firstRetry);
  const at = firstPaint({ sprites, character: world.character, view: { width: innerWidth, height: innerHeight } });
  if (sprites.retry < Infinity) firstRetry = setTimeout(paintFirst, sprites.retry);
  $('butler').style.transform = `translate(${at.x}px, ${at.y}px)`;
}
// 宿主窗口此刻的矩形：`place({})` 不改任何字段，只回传现在的窗口。第一次放置的屏与拖动时的指针原点都靠它；读不到就是 null。
const home = coda.place({}).then(rect => (isRect(rect) ? rect : null), () => null);
let homeRect = null;
// 空列表或失败沿用上一份；第一次拿到非空列表才有角色（站在窗口所在的屏），这时注册手势、开帧循环；之后可见区变了（横竖屏、换屏、唤醒）就把角色夹回当前屏。
async function readScreens() {
  homeRect ??= await home;
  let list = null;
  try { list = await coda.screens(); } catch { /* 失败：交给 boot 沿用上一份 */ }
  if (boot.read(list, homeRect, { holding: drag.holding }) === 'start') start();
  wake();
}
// 宿主的 screens 事件（只在浮窗里发）：屏幕变了或窗口被挪了发一次，载荷 `{ screens, frame }`，frame 是窗口现在的矩形（宿主夹过、挪过的也在里面）。
async function onScreens(report) {
  homeRect ??= (await home) ?? (isRect(report?.frame) ? report.frame : null);               // 首次放置的屏要按窗口一开始的位置选：事件先于 place({}) 的回包到时也等它
  if (isRect(report?.frame)) queue.absorb(report.frame);
  if (boot.read(report?.screens, homeRect, { holding: drag.holding }) === 'start') start();
  wake();
}

// MARK: 头顶那块

// 头顶那块的内容变了才重建；变了就要重新量高度。
function renderPanel() {
  const { panel } = ui, list = panel && panel !== 'input';
  $('panel').hidden = !panel; $('caret').hidden = !panel;
  $('panel').classList.toggle('list', Boolean(list));
  $('text').hidden = $('send').hidden = $('restore').hidden = panel !== 'input';
  $('list').hidden = !list;
  if (list) {
    const nodes = listNodes(document, panel, world, ui), key = nodes.map(node => node.outerHTML).join('');
    if (key !== listKey) { listKey = key; $('list').replaceChildren(...nodes); }
  } else listKey = '';
  if (panel === 'input') fitText();
  measure = true; wake();
}

function fitText() {
  const ta = $('text');
  ta.style.maxHeight = ''; ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, MAX_TEXT)}px`;
  $('send').disabled = !ta.value.trim();
  $('restore').hidden = !canRestore(ta.value, lastSubmitted);
}

// 把上次提交的原文填回输入框，光标放到末尾。
function restore() {
  const ta = $('text');
  ta.value = lastSubmitted;
  fitText(); measure = true; wake();
  ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
}

const focusing = inputFocus();                     // 输入框在气泡第一次实际可见的那一帧才聚焦（打开时它还随 #panel 藏着）
// 准备管家目录在途时锁住准备面板：Esc（输入框与页面两条按键路径都走 close）、轻点关闭、长按或右键换菜单、拖动都不收，等回复或超时解锁。
const locked = () => ui.panel === 'prepare' && ui.busy;
const open = panel => { if (locked()) return; aiming = null; bridge.send({ type: 'refresh' }); ui.panel = panel; ui.prepared = null; ui.busy = false; ui.force = false; ui.settingsOpen = false; renderPanel(); focusing.open(panel); };
const close = () => { if (ui.panel && !locked()) { ui.panel = null; renderPanel(); } };

// MARK: 画与提交

const queue = geometryQueue({ place: rect => coda.place(rect), layout: layout => coda.layout(layout), view: () => ({ width: innerWidth, height: innerHeight }),
  onPlaced: () => { if (awaitingPlacement) wake(); }, onLayoutRetry: delay => setTimeout(wake, delay) });                   // 命中区域或 place 被拒绝时页面可能已睡着：按退避时间单次唤醒

let awaitingPlacement = false, rendered = null, localPose = null;
function draw() {
  const butler = boot.butler, d = desk(), panel = ui.panel && !butler.tucked ? ui.panel : null;
  if (!panel && ui.panel) close();
  if (panel && measure) {
    $('panel').style.width = `${panelWidth(d)}px`; $('panel').style.height = 'auto';
    if (ui.panel === 'input') fitText();
    natural = $('panel').offsetHeight; measure = false;
  }
  const character = world.character, state = spriteState({ waving: tick < waveUntil, waiting: world.threads.some(t => t.needsAction), working: world.working });
  const now = performance.now(), dt = lastFrame === null ? 0 : (now - lastFrame) / 1000;
  lastFrame = now;
  const drawn = paint({ sprites, queue, butler, visible: d, panelHeight: panel ? natural : 0, character, state, tick,
    motion: { pose, schedule, depth, origin, now, dt, reduced: calm.matches, holding: drag.holding, random: Math.random } });
  const { at } = drawn;
  localPose = at.pose;
  ({ pose, schedule, depth, origin } = drawn);
  awaitingPlacement = !at.posed || Boolean(panel && !at.bubble) || Boolean(butler.tucked);
  // 拖动中窗口平移，窗口内的角色、红点和命中区通常不动。换图由 paint 独立处理。
  const last = rendered;
  if (drag.holding && !panel && at.posed && !at.tucked && last && last.count === world.pendingCount &&
      at.pose.x === last.x && at.pose.y === last.y && at.pose.a === last.a && at.pose.m === last.m &&
      at.size.width === last.width && at.size.height === last.height) {
    queue.applied(at);
    return;
  }
  rendered = drag.holding && !panel && at.posed && !at.tucked ? { ...at.pose, ...at.size, count: world.pendingCount } : null;
  const me = $('butler'), badgeStyle = $('badge').style, badge = badgeOf(world.pendingCount);
  me.style.visibility = at.shown ? '' : 'hidden';                                          // 窗口还在挪、画不了探头时先藏着
  if (at.shown) {                                                                          // 只套用 transform：绕脚底转、先镜像
    me.style.transform = `translate(${at.pose.x - SIZE / 2}px, ${at.pose.y - SIZE}px) rotate(${at.pose.a}deg) scaleX(${at.pose.m})`;
    const spot = badgeAt(at);                                                              // 红点：探头时在露出的头旁，站着时在右上角
    badgeStyle.left = `${spot.x}px`; badgeStyle.top = `${spot.y}px`; badgeStyle.transform = spot.end ? 'translateX(-100%)' : '';
  }
  const badgeNode = $('badge'), hidden = !badge.show || !at.shown;
  if (badgeNode.hidden !== hidden) badgeNode.hidden = hidden;
  if (badgeNode.textContent !== badge.text) badgeNode.textContent = badge.text;
  badgeNode.classList.toggle('unknown', badge.unknown);
  const style = $('panel').style;                                          // 头顶那块与尖角只按呈现的那份画（at），与命中区域同源
  style.visibility = $('caret').style.visibility = at.bubble ? '' : 'hidden';     // 视口还放不下就先藏起来，生效后再出现
  if (at.bubble) {
    style.left = `${at.bubble.x}px`; style.top = `${at.bubble.y}px`; style.width = `${at.bubble.width}px`; style.height = `${at.bubble.height}px`;
    if (ui.panel === 'input') $('text').style.maxHeight = `${Math.max(30, at.bubble.height - 16)}px`;
    $('caret').style.left = `${at.caret.x - 5}px`; $('caret').style.top = `${at.caret.y - 5}px`;
  }
  queue.applied(at);                                                      // 画好了才提交：place 与命中区域都按这一份
  if (focusing.frame(panel, at.bubble)) $('text').focus();
}

// MARK: 用户的手

// 宿主按紧凑窗口里的抓取点移动；页面保留指针轨迹，用于旧宿主和没有接管的短拖。
const drag = createDrag({ boot, origin: () => queue.actual ?? homeRect ?? { x: 0, y: 0 } });
const wave = () => { sync(); waveUntil = tick + WAVE; wake(); };
const warn = error => console.warn(error?.message ?? error);

let fromPanel = false, pressedPose = null;
document.addEventListener('pointerdown', event => {
  if (event.isPrimary === false) return;
  fromPanel = Boolean(event.target.closest?.('#panel'));
  pressedPose = localPose;
}, true);

async function submit() {
  const sentText = $('text').value, project = world.project;
  if (project?.status !== 'ready' || !sentText.trim()) return;
  try {
    await coda.open(draftTarget({ phone, project: project.id, text: sentText, agent: world.agent }));
    lastSubmitted = sentText;                                                  // 目标目录已有原生草稿时不会预填，留一份能填回
    if ($('text').value === sentText) { $('text').value = ''; close(); }      // 等的时候用户又输入了，就不擦掉
  } catch (error) { warn(error); }
}

function tap() {
  if (fromPanel) return;
  const butler = boot.butler;
  const action = tapAction({ phone, tucked: butler.tucked, panel: ui.panel, project: world.project });
  if (action !== 'none') wave();
  if (action === 'untuck') untuck(butler, desk());
  else if (action === 'close') close();
  else locate();
}
// 改环境里的插件开关页面收不到，手里的定位可能是旧的：先让模块重新定位，拿到结果（state 带回这个 request）再开草稿或面板。
function locate() {
  aiming = ++asked;
  bridge.send({ type: 'refresh', request: aiming });
}
function act() {
  const action = tapAction({ phone, tucked: boot.butler.tucked, panel: ui.panel, project: world.project });
  if (action === 'draft') coda.open(draftTarget({ phone, project: world.project.id, agent: world.agent })).catch(warn);
  else if (action === 'input' || action === 'prepare' || action === 'candidates' || action === 'unknown') open(action);
}
const menu = () => {
  if (fromPanel) return;
  const butler = boot.butler;
  if (butler.tucked) untuck(butler, desk());
  if (ui.panel === 'menu') close(); else open('menu');
};

$('text').addEventListener('input', () => { fitText(); measure = true; wake(); });
$('text').addEventListener('keydown', event => {
  if (event.key === 'Escape') { close(); return; }
  if (isRestore(event, $('text').value, lastSubmitted)) { event.preventDefault(); restore(); return; }
  if (isSubmit(event, $('text').value)) { event.preventDefault(); submit(); }
});
$('send').addEventListener('click', submit);
$('restore').addEventListener('click', restore);
document.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });

// 准备管家目录：每个结果都解锁。排进待签（新排或复用）就打开控制面、面板留着说明要本人签署；拒绝、没发起与结果不明各自说明，可以重试。
// 只认这块面板上在途的那一次：面板已关（目录已就绪）、或之后重开过的，迟到的回复与超时一律不碰。
const preparing = prepareFlow({
  send: async message => { if (await coda.postMessage(message) === false) throw new Error('页面与插件的连接已断开'); },
  setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: id => clearTimeout(id),
  done(outcome) {
    if (!locked()) return;
    ui.busy = false; ui.force = outcome.force === true;
    if (outcome.kind === 'done') { close(); return; }
    ui.prepared = outcome;
    if (outcome.kind === 'open' || outcome.kind === 'reused') openControl({ manual: false });
    else renderPanel();
  },
});
function prepare() {
  if (ui.busy || ui.prepared?.opening) return;
  ui.busy = true; renderPanel();
  preparing.start(ui.force);
}

// 打开控制面只禁用本轮的按钮，不锁面板。退出或换面板后，旧回执不再生效。
async function openControl({ manual }) {
  const result = ui.prepared;
  if (result.opening) return;
  result.opening = true;
  result.openError = null;
  renderPanel();
  try {
    await coda.open({ plugin: 'control', view: 'page' });
  } catch (error) {
    result.openError = error?.message || (typeof error === 'string' && error) || '请稍后重试';
  }
  if (ui.panel !== 'prepare' || ui.prepared !== result) return;
  result.opening = false;
  if (manual && !result.openError) close();
  else renderPanel();
}

$('list').addEventListener('click', event => {
  const target = event.target.closest('button');
  if (!target) return;
  const { act, id } = target.dataset;
  if (act === 'prepare') prepare();
  else if (act === 'retry') { close(); locate(); }
  else if (act === 'select') { bridge.send({ type: 'selectProject', id }); close(); }
  else if (act === 'thread') { coda.open(`coda://threads/${id}`).catch(warn); close(); }
  else if (act === 'control' && ui.panel === 'prepare') openControl({ manual: true });
  else if (act === 'control') { coda.open({ plugin: 'control', view: 'page' }).catch(warn); close(); }
  else if (act === 'tuck') { close(); tuck(boot.butler, desk()); }
  else if (act === 'settings') { ui.settingsOpen = !ui.settingsOpen; renderPanel(); }
});

// MARK: start

bridge.on('state', message => {
  greeted();
  const before = world.character;
  world = { agent: message.agent ?? null, character: message.character ?? 'pina', project: message.project ?? null, pendingCount: message.pendingCount ?? null,
    threads: message.threads ?? [], working: Boolean(message.working) };
  configArrived(sprites, before, world.character);                           // 首次配置到了：马上预载这个角色 idle 的第一帧，屏幕列表回没回都一样
  if (boot.booting) paintFirst();
  if (world.project?.status === 'ready') preparing.stop();                    // 目录已就绪：不再等这一轮的回复
  const status = world.project?.status;
  if (ui.panel === 'prepare' && status === 'ready') { ui.busy = false; close(); }     // 这次准备有了结果，解锁收起
  else if (ui.panel === 'candidates' && status !== 'ambiguous') close();
  else if (ui.panel === 'unknown' && status !== 'unknown') close();
  // 目录不再可用：输入框提交不出去，换到对应的面板；打的字留在框里，下次打开还在。
  else if (ui.panel === 'input' && status !== 'ready') { const next = tapAction({ phone, project: world.project }); if (next === 'none') close(); else open(next); }
  else renderPanel();
  if (message.request !== undefined && message.request === aiming) { aiming = null; act(); }
  wake();
});
bridge.on('prepared', message => preparing.reply(message));
bridge.on('close', () => coda.close());
// 屏幕与窗口位置的变化靠宿主的 screens 事件；旧宿主没有 `on` 或不发事件时，3 秒轮询兜底。订阅了就放慢成 30 秒，页面隐藏时不读。focus、pageshow、visibilitychange 照旧立刻重读。
const subscribed = typeof coda.on === 'function';
coda.on?.('screens', onScreens);
setInterval(() => { if (!document.hidden) readScreens(); }, subscribed ? 30000 : 3000);
for (const name of ['focus', 'pageshow', 'visibilitychange']) {
  addEventListener(name, () => { if (rereadsScreens(name, document.visibilityState)) readScreens(); wake(); });
}
for (const name of ['pointerdown', 'keydown']) addEventListener(name, () => { queue.nudge(); wake(); }, true);   // 用户一动就唤醒重画；按下或按键时被拒绝的 place 不等退避
addEventListener('resize', () => wake());
calm.addEventListener?.('change', () => wake());
// 手势与帧循环：启动（第一次拿到非空屏幕列表）时才有。启动前按下的那一次还没有监听，不会到启动后才松手触发轻点或长按。
function start() {
  listenGestures(boot.gestures({
    tap, two: menu, long: menu,
    drag: dragGestures({
      queue, wake,
      start(p) {
        if (fromPanel) return;
        aiming = null;
        close();
        const spec = drag.start(p, pressedPose);
        wake();
        return spec;
      },
      move(p) { drag.move(p); wake.motion(); },
      end(p, frame) { drag.end(p, frame); if (locked()) untuck(boot.butler, desk()); wake(); },   // 准备在途：松手（含取消）落在边缘也不贴边藏起面板，开始提交之前按下的拖动也一样
    }),
  }), { longMs: 450 });
  clearTimeout(firstRetry);
  wake();
}

// 帧循环：画完一帧按 rules.js 的 frameDelay 决定下一次——连续动画用 rAF，只有慢变化用一次 setTimeout，静止、收起已稳态、页面隐藏就睡着，等 wake() 叫醒。
function sync() {
  const at = performance.now();
  tickAt ??= at;
  const elapsed = Math.floor((at - tickAt) / FRAME_MS);
  tick += elapsed;
  tickAt += elapsed * FRAME_MS;
}
function run() {
  if (boot.booting) return Infinity;
  sync(); draw();
  const butler = boot.butler, d = desk(), target = poseTarget(butler, d, { now: performance.now(), depth, schedule, reduced: calm.matches, mirror: pose.m });
  const wait = frameDelay({ hidden: document.hidden, settled: poseSettled(pose, target, Boolean(butler.tucked)),
    reduced: calm.matches, tucked: Boolean(butler.tucked), state: spriteState({ waving: tick < waveUntil, waiting: world.threads.some(t => t.needsAction), working: world.working }), tick, schedule, now: performance.now(), retry: Math.min(sprites.retry, queue.retry) });
  return tick < waveUntil ? Math.min(wait, (waveUntil - tick) * FRAME_MS) : wait;
}

// hello 先发，不等屏幕列表；首帧也不等屏幕列表与第一轮 rAF，先摆一张有效的静态图。屏幕列表失败或迟迟不回就一直停在首帧，等轮询或唤醒重读。
const greeted = greet(bridge);
paintFirst();
readScreens();
