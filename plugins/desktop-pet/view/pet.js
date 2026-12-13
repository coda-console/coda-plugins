// Coda 娘 on the desktop: a floating window of Coda's (docs/plugins.md「浮窗」) that she stands in, moved along the top of
// the Dock as she walks. What she does is view/rules.js's, a frame at a time; this page
// draws her, places the window and hands her the user's input. Clicks reach the page only over her, her bubble and her
// menu (`layout({ surfaces })`); elsewhere they go to the windows below. On an iPhone she floats over Coda's pages: a ball at
// the edge until tapped, and back into it once left alone a while, not to stand over what the user is doing.
// The loop runs only while something moves: when she stands still it sleeps till the next change (rules.js's frameDelay), and
// the user, Coda's news, the screens or a refused request's retry wake it.
import { paw, spriteView, greet, frameLoop, dragGestures } from './float.js';
import { listenGestures } from 'coda-view://lib/v1/gestures.js';
import { Bridge } from 'coda-view://lib/v1/bridge.js';
import { SIZE, FRAMES, PERIOD, createPet, step, pose, wake, touch, pat, curl, deskOf, geometryQueue, createDrag, frameDelay, ticker, hitCache } from './rules.js';

const coda = window.coda, phone = coda.platform === 'ios';
const $ = id => document.getElementById(id);
const W = 200, H = 196, FOOT = 8, BALL = 64, EDGE = 4;   // the window, her box at its bottom (feet 8 points above it), the ball

// Load only the current pose. Keep the previous decoded frame until its replacement is ready.
const wakeFrame = frameLoop(run);
const mark = paw();
const options = { fallback: () => mark, standby: (_, path, failed) => failed && path === 'sprites/idle-1.png' ? 'sprites/placeholder.png' : 'sprites/idle-1.png', settled: () => kick() };
const sprites = spriteView($('sprite'), options);
const face = spriteView($('face'), options);
const frame = (name, age) => { const f = FRAMES[name] ?? FRAMES.idle; return calm.matches ? f[0] : f[Math.floor(age / (PERIOD[name] ?? 1)) % f.length]; };

const bridge = new Bridge();
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const world = { running: 0, waiting: [] };
let screens = [], pet = null, menu = false;
let forced = false;

// The part above the Dock and below the menu bar of the screen she is on.
const desk = () => deskOf(screens, pet);
async function readScreens() { try { const list = await coda.screens(); if (list?.length) screens = list; } catch {} kick(); }
// The host's window for her: one request at a time, refused ones tried again later (waking the loop, which may be asleep by then).
const queue = geometryQueue({ place: rect => coda.place(rect), layout: layout => coda.layout(layout), onLayoutRetry: delay => setTimeout(() => kick(), delay) });

const body = { id: 'pet', x: (W - SIZE) / 2 + SIZE * 0.2, y: H - SIZE + SIZE * 0.08, width: SIZE * 0.6, height: SIZE * 0.87 };
const plain = [body], sphere = [{ id: 'ball', x: 0, y: 0, width: BALL, height: BALL }];
let lastTransform = '', sleeping = false;
const hits = hitCache((asking, text, title) => {
  if (asking) $('bubble').replaceChildren(text, Object.assign(document.createElement('small'), { textContent: title }));
  return ['bubble', 'menu'].filter(id => !$(id).hidden).map(id => {
    const r = $(id).getBoundingClientRect();
    return { id, x: Math.max(0, r.left), y: Math.max(0, r.top), width: Math.min(W, r.width), height: Math.min(H, r.height) };
  });
});

function draw() {
  const d = desk();
  if ($('pet').hidden !== pet.ball) {
    $('pet').hidden = pet.ball; $('ball').style.display = pet.ball ? 'block' : 'none';
  }
  let rect, surfaces;
  if (pet.ball) {
    pet.ballY = Math.max(d.y + 8, Math.min(d.y + d.height - BALL - 8, pet.ballY));
    rect = { x: pet.side > 0 ? d.x + d.width - BALL - EDGE : d.x + EDGE, y: pet.ballY, width: BALL, height: BALL };
    face.draw(null, 'sprites/ball.png');
    $('ball').querySelector('.ring').classList.toggle('spin', world.running > 0);
    const badge = $('ball').querySelector('.badge');
    if (badge.hidden !== !world.waiting.length) badge.hidden = !world.waiting.length;
    if (badge.textContent !== String(world.waiting.length)) badge.textContent = String(world.waiting.length);
    if (!$('bubble').hidden) $('bubble').hidden = true;
    if (!$('menu').hidden) $('menu').hidden = true;
    menu = false; hits.reset();
    surfaces = sphere;
  } else {
    const name = pose(pet, d);
    sprites.draw(null, `sprites/${frame(name, pet.tick - pet.since)}.png`);
    const sx = (1 + 0.14 * pet.squash) * (pet.dir < 0 ? -1 : 1), sy = 1 - 0.18 * pet.squash;
    const transform = `scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
    if (lastTransform !== transform) $('pet').style.transform = lastTransform = transform;
    if (sleeping !== (name === 'sleep')) $('zzz').classList.toggle('on', sleeping = name === 'sleep');
    const asking = world.waiting.length > 0 && !pet.held && !menu;
    const text = asking ? `有 ${world.waiting.length} 件事等你` : '', title = asking ? world.waiting[0].title : '';
    if ($('bubble').hidden === asking) $('bubble').hidden = !asking;
    if ($('menu').hidden === menu) $('menu').hidden = !menu;
    // The bubble and the menu are measured when what they say, whether they show or the window's size changes, not each frame.
    const hit = asking || menu ? hits(`${text}\n${title}\n${menu}\n${innerWidth}x${innerHeight}`, asking, text, title) : null;
    rect = { x: Math.round(pet.x - W / 2), y: Math.round(pet.foot + FOOT - H), width: W, height: H };
    surfaces = hit ? [body, ...hit] : plain;
  }
  queue.show(rect, surfaces);
}

// MARK: the user's hands

const openWaiting = () => { const first = world.waiting[0]; if (first) coda.open(`coda://threads/${first.id}`).catch(e => console.warn(e.message)); };
let lastTap = -Infinity;
const unfurl = () => curl(pet, false, desk(), { reduced: calm.matches });
const toggleMenu = () => {
  if (pet.ball) { unfurl(); menu = true; } else { menu = !menu; touch(pet); }
};

// MARK: start

const clock = ticker();
const settle = () => clock.settle(pet, performance.now());        // before she is written to, she has lived the time the page slept
// What Coda says is taken in by the next frame even when the last was just now: or the loop could sleep on the old news.
bridge.on('coda', d => { greeted(); world.running = d.running ?? 0; world.waiting = d.waiting ?? []; if (pet) { settle(); wake(pet); } kick(true); });
bridge.on('close', () => coda.close());
const greeted = greet(bridge);
if (!phone) sprites.draw(null, 'sprites/idle-1.png');
await readScreens();
pet = createPet(desk(), undefined, { tucks: phone });
if (phone) curl(pet, true, desk());

// The drag is rules.js's: from the pointer to her, through the window the host last confirmed, and the throw on letting go.
const drag = createDrag({ pet, screens: () => screens, origin: () => queue.actual ?? { x: 0, y: 0 } });
const hands = fn => (...args) => { settle(); const result = fn(...args); kick(); return result; };
listenGestures({
  tap: hands(() => {
    if (menu) { menu = false; return; }
    const now = performance.now(), double = now - lastTap < 320;
    lastTap = double ? -Infinity : now;
    if (pet.ball) {
      if (double) return unfurl();
      // A single tap waits to be no double one: then it goes to what waits, or out of the ball.
      return setTimeout(() => { if (lastTap === now) { settle(); if (world.waiting.length) openWaiting(); else unfurl(); kick(); } }, 330);
    }
    if (double) { menu = false; return curl(pet, true, desk()); }
    pat(pet, desk(), calm.matches);
  }),
  // The menu: a right click or two fingers, or (with no right click on a phone) a long press. On the ball she comes out to it.
  two: hands(toggleMenu),
  long: hands(toggleMenu),
  drag: dragGestures({
    start: hands(p => { lastTap = -Infinity; menu = false; drag.start(p); }),
    move(p) { drag.move(p); wakeFrame.motion(); },
    end(p) { settle(); drag.end(p); kick(true); },
  }),
});
$('bubble').addEventListener('click', openWaiting);
$('to-ball').addEventListener('click', hands(() => { menu = false; curl(pet, true, desk()); }));
$('put-away').addEventListener('click', () => coda.close());

// The screens and where the window is come from the host's `screens` event (older hosts have none: they are polled every 3 seconds);
// the page shown again or focused reads them at once, and a hidden page reads nothing.
coda.on?.('screens', report => { if (report?.screens?.length) screens = report.screens; queue.absorb(report?.frame); kick(); });
setInterval(() => { if (!document.hidden) readScreens(); }, typeof coda.on === 'function' ? 30000 : 3000);
for (const name of ['focus', 'pageshow', 'visibilitychange']) addEventListener(name, () => { if (!document.hidden) readScreens(); kick(); });
calm.addEventListener?.('change', () => kick());
addEventListener('resize', () => kick());

// The loop: each frame is drawn, then rules.js's frameDelay says when the next is due: at once while she moves, after a while (one timer)
// while she stands still, never (till kick()) while she sleeps, is a ball, or the page is hidden. The frames asleep still count.
function kick(force = false) {
  forced ||= force;
  if (pet) wakeFrame();
}
function run() {
  for (let i = clock.frames(pet, performance.now(), forced); i > 0; i--) step(pet, world, desk(), calm.matches);
  forced = false;
  draw();
  return frameDelay(pet, world, desk(), { hidden: document.hidden, reduced: calm.matches, retry: Math.min(queue.retry, pet.ball ? face.retry : sprites.retry) });
}
kick();
