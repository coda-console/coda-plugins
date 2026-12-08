// Coda 娘 on the desktop: a floating window of Coda's (docs/plugins.md「浮窗」) that she stands in, moved along the top of
// the Dock as she walks. What she does is view/rules.js's, a frame at a time (Coda's standard library loop.js); this page
// draws her, places the window and hands her the user's input. Clicks reach the page only over her, her bubble and her
// menu (`layout({ surfaces })`); elsewhere they go to the windows below. On an iPhone she floats over Coda's pages: a ball at
// the edge until tapped, and back into it once left alone a while, not to stand over what the user is doing.
// The loop runs only while something moves: when she stands still it sleeps till the next change (rules.js's frameDelay), and
// the user, Coda's news, the screens or a refused request's retry wake it.
import { listenGestures } from 'coda-view://lib/v1/gestures.js';
import { Bridge } from 'coda-view://lib/v1/bridge.js';
import { SIZE, FRAMES, PERIOD, createPet, step, pose, wake, touch, pat, curl, deskOf, geometryQueue, createDrag, frameDelay, ticker, hitCache } from './rules.js';

const coda = window.coda, phone = coda.platform === 'ios';
const $ = id => document.getElementById(id);
const W = 200, H = 196, FOOT = 8, BALL = 64, EDGE = 4;   // the window, her box at its bottom (feet 8 points above it), the ball

// Frames of each pose are in rules.js (view/sprites/<name>.png, 256×256, facing right); until a frame's file is there the
// placeholder stands in.
const loaded = new Map();
for (const name of [...Object.values(FRAMES).flat(), 'ball']) {
  const img = new Image();
  img.onload = () => { loaded.set(name, img.src); kick(); };
  img.src = `sprites/${name}.png`;
}
const src = name => loaded.get(name) ?? 'sprites/placeholder.png';
const frame = (name, age) => { const f = FRAMES[name] ?? FRAMES.idle; return calm.matches ? f[0] : f[Math.floor(age / (PERIOD[name] ?? 1)) % f.length]; };

const bridge = new Bridge();
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const world = { running: 0, waiting: [] };
let screens = [], pet = null, menu = false;
let raf = 0, timer = 0, forced = false;               // the loop's (below): set before anything can kick() it

// The part above the Dock and below the menu bar of the screen she is on.
const desk = () => deskOf(screens, pet);
async function readScreens() { try { screens = await coda.screens(); } catch {} kick(); }
// The host's window for her: one request at a time, refused ones tried again later (waking the loop, which may be asleep by then).
const queue = geometryQueue({ place: rect => coda.place(rect), layout: layout => coda.layout(layout), onLayoutRetry: delay => setTimeout(() => kick(), delay) });

const hits = hitCache((asking, text, title) => {
  if (asking) $('bubble').replaceChildren(text, Object.assign(document.createElement('small'), { textContent: title }));
  return ['bubble', 'menu'].filter(id => !$(id).hidden).map(id => {
    const r = $(id).getBoundingClientRect();
    return { id, x: Math.max(0, r.left), y: Math.max(0, r.top), width: Math.min(W, r.width), height: Math.min(H, r.height) };
  });
});

function draw() {
  const d = desk();
  $('pet').hidden = pet.ball; $('ball').style.display = pet.ball ? 'block' : 'none';
  let rect, surfaces;
  if (pet.ball) {
    pet.ballY = Math.max(d.y + 8, Math.min(d.y + d.height - BALL - 8, pet.ballY));
    rect = { x: pet.side > 0 ? d.x + d.width - BALL - EDGE : d.x + EDGE, y: pet.ballY, width: BALL, height: BALL };
    if ($('face').getAttribute('src') !== src('ball')) $('face').setAttribute('src', src('ball'));
    $('ball').querySelector('.ring').classList.toggle('spin', world.running > 0);
    const badge = $('ball').querySelector('.badge');
    badge.hidden = !world.waiting.length; badge.textContent = String(world.waiting.length);
    $('bubble').hidden = true; $('menu').hidden = true; menu = false; hits.reset();
    surfaces = [{ id: 'ball', x: 0, y: 0, width: BALL, height: BALL }];
  } else {
    const name = pose(pet, d), want = src(frame(name, pet.tick - pet.since));
    if ($('sprite').getAttribute('src') !== want) $('sprite').setAttribute('src', want);
    const sx = (1 + 0.14 * pet.squash) * (pet.dir < 0 ? -1 : 1), sy = 1 - 0.18 * pet.squash;
    $('pet').style.transform = `scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
    $('zzz').classList.toggle('on', name === 'sleep');
    const asking = world.waiting.length > 0 && !pet.held && !menu;
    const text = asking ? `有 ${world.waiting.length} 件事等你` : '', title = asking ? world.waiting[0].title : '';
    $('bubble').hidden = !asking; $('menu').hidden = !menu;
    // The bubble and the menu are measured when what they say, whether they show or the window's size changes, not each frame.
    const hit = hits(`${text}\n${title}\n${menu}\n${innerWidth}x${innerHeight}`, asking, text, title);
    rect = { x: Math.round(pet.x - W / 2), y: Math.round(pet.foot + FOOT - H), width: W, height: H };
    // Her outline in the frames: about a fifth in from each side, a tenth down from the top to the feet.
    surfaces = [{ id: 'pet', x: (W - SIZE) / 2 + SIZE * 0.2, y: H - SIZE + SIZE * 0.08, width: SIZE * 0.6, height: SIZE * 0.87 }];
    surfaces.push(...hit);
  }
  queue.show(rect, surfaces);
}

// MARK: the user's hands

const openWaiting = () => { const first = world.waiting[0]; if (first) coda.open(`coda://threads/${first.id}`).catch(e => console.warn(e.message)); };
let lastTap = 0;
const unfurl = () => curl(pet, false, desk(), { reduced: calm.matches });
const toggleMenu = () => {
  if (pet.ball) { unfurl(); menu = true; } else { menu = !menu; touch(pet); }
};

// MARK: start

const clock = ticker();
const settle = () => clock.settle(pet, performance.now());        // before she is written to, she has lived the time the page slept
// What Coda says is taken in by the next frame even when the last was just now: or the loop could sleep on the old news.
bridge.on('coda', d => { world.running = d.running ?? 0; world.waiting = d.waiting ?? []; if (pet) { settle(); wake(pet); } kick(true); });
bridge.on('close', () => coda.close());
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
    lastTap = double ? 0 : now;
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
  drag: { start: hands(p => { menu = false; drag.start(p); }), move: hands(p => drag.move(p)), end: p => { settle(); drag.end(p); kick(true); } },
});
$('bubble').addEventListener('click', openWaiting);
$('to-ball').addEventListener('click', hands(() => { menu = false; curl(pet, true, desk()); }));
$('put-away').addEventListener('click', () => coda.close());

// The screens and where the window is come from the host's `screens` event (older hosts have none: they are polled every 3 seconds);
// the page shown again or focused reads them at once, and a hidden page reads nothing.
coda.on?.('screens', report => { if (report?.screens?.length) screens = report.screens; queue.absorb(report?.frame); kick(); });
setInterval(() => { if (!document.hidden) readScreens(); }, typeof coda.on === 'function' ? 30000 : 3000);
for (const name of ['focus', 'pageshow', 'visibilitychange']) addEventListener(name, () => { if (!document.hidden) readScreens(); kick(); });
for (const name of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'keydown']) addEventListener(name, () => kick(), true);
calm.addEventListener?.('change', () => kick());
addEventListener('resize', () => kick());

// The loop: each frame is drawn, then rules.js's frameDelay says when the next is due: at once while she moves, after a while (one timer)
// while she stands still, never (till kick()) while she sleeps, is a ball, or the page is hidden. The frames asleep still count.
function kick(force = false) {
  forced ||= force;
  if (!pet || raf) return;
  clearTimeout(timer); timer = 0;
  raf = requestAnimationFrame(run);
}
function run() {
  raf = timer = 0;
  for (let i = clock.frames(pet, performance.now(), forced); i > 0; i--) step(pet, world, desk(), calm.matches);
  forced = false;
  draw();
  const wait = frameDelay(pet, world, desk(), { hidden: document.hidden, reduced: calm.matches, pending: queue.pending, retry: queue.retry });
  if (raf) return;
  if (wait === 0) raf = requestAnimationFrame(run); else if (wait < Infinity) timer = setTimeout(() => kick(), wait);
}
bridge.send({ type: 'hello' });
kick();
