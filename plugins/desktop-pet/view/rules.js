import { pointerTracker as dragPointer, windowQueue } from './float.js';
export { pointerTracker as dragPointer, isRect, LAYOUT_RETRY, RETRY_MAX } from './float.js';

// What Coda 娘 does, frame by frame (60 a second), from nothing but the frame, what the user did and what Coda says (agents
// at work, sessions that wait for the user): no clock, no page. view/pet.js draws her and hands her the user's input.
// The desk is the part of her screen above the Dock: `{ x, y, width, height }` in the screens' points, y downward.
// Also here, for the page to draw and hand over: which frames each pose has, the one-request-at-a-time window placement, the
// drag from the pointer to her, the throw on letting go, which screen she is on, and how long the page may sleep between frames.

export const SIZE = 128, GRAVITY = 0.6, WALK = 0.7;
const SLEEPY = 60 * 180;                         // three minutes without anything happening
export const TUCK = 60 * 20;                     // twenty seconds without the user's hands, where she `tucks`
export const FRAME_MS = 1000 / 60;
export const W = 200, H = 196, FOOT = 8, BALL = 64, EDGE = 4, BALL_GAP = 8;

// Frames of each pose (view/sprites/<name>.png, 256×256, facing right), each shown for PERIOD frames.
export const FRAMES = {
  idle: ['idle-1'], blink: ['idle-2'], walk: ['walk-1', 'walk-2', 'walk-3', 'walk-4'], work: ['work-1', 'work-2'], call: ['call-1'],
  sleep: ['sleep-1'], held: ['held-1', 'held-2'], fall: ['fall-1'], happy: ['happy-1', 'happy-2'], sit: ['sit-1'],
};
export const PERIOD = { walk: 9, work: 10, held: 12, happy: 14 };

/** `tucks`: back into the ball once the user has left her alone a while, where she would stand over what the user uses (an
 *  iPhone's pages, not a Mac's Dock). */
export function createPet(desk, seed = 0x9e3779b9, { tucks = false } = {}) {
  return { x: desk.x + desk.width - SIZE - 40, foot: desk.y + desk.height, vx: 0, vy: 0, dir: -1, state: 'idle', since: 0, squash: 0,
           happy: 0, reminded: new Set(), held: false, wake: 0, touched: 0, tucks, ball: false, side: 1, ballY: 0, tick: 0, rng: seed >>> 0 };
}

const rand = pet => ((pet.rng = (Math.imul(pet.rng, 1103515245) + 12345) >>> 0) / 4294967296);
const set = (pet, state) => { if (pet.state !== state) { pet.state = state; pet.since = pet.tick; } };
export const ground = desk => desk.y + desk.height;

const HALF = SIZE / 2 - 20;
const bounds = desk => [desk.x + HALF, desk.x + desk.width - HALF];
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

/** One frame: `world` is `{ running, waiting }` (agents at work, sessions that wait for the user). With `reduced` motion she does not hop, wander or squash. */
export function step(pet, world, desk, reduced = false) {
  pet.tick += 1;
  if (reduced) pet.squash = 0;
  if (pet.ball || pet.held) return pet;
  const [left, right] = bounds(desk), floor = ground(desk);
  if (pet.foot < floor - 0.5 || pet.vy < 0) {
    pet.vy += GRAVITY; pet.foot += pet.vy; pet.x = clamp(pet.x + pet.vx, left, right); pet.vx *= 0.99;
    if (pet.foot < floor) return pet;
    pet.squash = reduced ? 0 : Math.min(1, Math.abs(pet.vy) / 14);
  }
  // On the Dock: just landed, or let go where she stood (and, as she was let go off the screen, back inside it).
  pet.x = clamp(pet.x, left, right); pet.foot = floor; pet.vx = 0; pet.vy = 0;
  if (pet.state === 'fall') set(pet, 'idle');
  if (pet.tucks && pet.tick - pet.touched > TUCK) { curl(pet, true, desk); return pet; }
  pet.squash = pet.squash < 0.005 ? 0 : pet.squash * 0.85;
  if (pet.happy > 0) pet.happy -= 1;
  const age = pet.tick - pet.since;
  if (world.waiting.length) {
    set(pet, 'call');
    // One hop for what is new; what still waits is for the bubble to say.
    const fresh = world.waiting.some(w => !pet.reminded.has(w.id));
    if (fresh || pet.reminded.size !== world.waiting.length) pet.reminded = new Set(world.waiting.map(w => w.id));
    if (fresh && !reduced) pet.vy = -4.5;
  } else {
    pet.reminded.clear();
    if (world.running) set(pet, 'work');
    else if (pet.state === 'call' || pet.state === 'work') { set(pet, 'idle'); pet.wake = pet.tick; }
  }
  switch (pet.state) {
    case 'idle':
      if (age > 180 + (pet.tick % 7) * 30) {
        const r = rand(pet);
        if (r < 0.55 && !reduced) { pet.dir = rand(pet) < 0.5 ? -1 : 1; set(pet, 'walk'); } else if (r < 0.75) set(pet, 'sit'); else pet.since = pet.tick;
      }
      if (pet.tick - pet.wake > SLEEPY) set(pet, 'sleep');
      break;
    case 'walk':
      if (reduced) { set(pet, 'idle'); break; }
      pet.x += pet.dir * WALK;
      if (pet.x <= left || pet.x >= right) { pet.dir = -pet.dir; pet.x = Math.max(left, Math.min(right, pet.x)); }
      if (age > 240 + (pet.tick % 5) * 50) set(pet, 'idle');
      break;
    case 'sit':
      if (age > 420) set(pet, 'idle');
      if (pet.tick - pet.wake > SLEEPY) set(pet, 'sleep');
      break;
  }
  return pet;
}

/** What she looks like now: the pose whose frames are drawn. */
export function pose(pet, desk) {
  if (pet.held) return 'held';
  if (pet.foot < ground(desk) - 1) return 'fall';
  if (pet.happy > 0) return 'happy';
  if (pet.state === 'idle' && pet.tick % 240 < 8) return 'blink';
  return pet.state;
}

// MARK: the user's hands

export function wake(pet) { pet.wake = pet.tick; if (pet.state === 'sleep') set(pet, 'idle'); }
/** The user's hands on her (as with each below): awake, and not left alone. */
export function touch(pet) { wake(pet); pet.touched = pet.tick; }
/** A tap on her: happy, with a hop when she stands (and motion is not reduced). */
export function pat(pet, desk, reduced = false) { touch(pet); pet.happy = 70; if (!reduced && pet.foot >= ground(desk) - 1) pet.vy = -5; }
/** The page slept for `frames` frames, in which nothing was to happen: time went by all the same. */
export function skip(pet, frames) { pet.tick += frames; }

export const STEPS = 5;                          // frames stepped one by one to catch up; the rest of a long sleep is skipped over
/**
 * The page's clock in frames. `frames(pet, now, force)`: how many frames to step now (a wake-up that `force`s it steps at least one, so what Coda said is
 * taken in even when the last frame was just now); `settle(pet, now)`: bring `pet.tick` up to `now` without stepping, to be called before the user's hands
 * (and what Coda says) write the tick into her, which would else be the tick she fell asleep at.
 */
export function ticker() {
  let at = null;
  return {
    frames(pet, now, force = false) {
      const due = at === null ? 1 : Math.floor((now - at) / FRAME_MS + 0.3);
      at = at === null || due > STEPS ? now : at + due * FRAME_MS;
      skip(pet, Math.max(0, due - STEPS));
      return Math.max(force ? 1 : 0, Math.min(due, STEPS));
    },
    settle(pet, now) {
      if (at === null) return;
      const due = Math.max(0, Math.floor((now - at) / FRAME_MS));
      skip(pet, due); at += due * FRAME_MS;
    },
  };
}

/** What the page measured (the bubble's and the menu's rectangles) is kept while its `key` (what they say, whether they show, the window's size) stays. */
export function hitCache(measure) {
  let last = null, kept = [];
  return Object.assign((key, ...args) => { if (key !== last) { last = key; kept = measure(...args); } return kept; }, { reset() { last = null; } });
}
/** Picked up at a point of the screens: she hangs from it. */
export function grab(pet, point) { pet.held = true; pet.since = pet.tick; touch(pet); return { dx: point.x - pet.x, dy: point.y - pet.foot }; }
/**
 * She hangs from the pointer, within the one box that holds the desks of all the `screens` (and `desk`, the one she is on): on one screen that is its
 * desk; on several, however they line up, she goes on across every seam and corner point for point with the pointer, held only at the box's edges.
 * Let go, she lands within the screen she is on.
 */
export function carry(pet, hold, point, desk, screens = []) {
  const all = [desk, ...screens.map(s => s.visible)].map(v => { const [left, right] = bounds(v); return { left, right, top: v.y + SIZE, bottom: ground(v) }; });
  pet.x = clamp(point.x - hold.dx, Math.min(...all.map(b => b.left)), Math.max(...all.map(b => b.right)));
  pet.foot = clamp(point.y - hold.dy, Math.min(...all.map(b => b.top)), Math.max(...all.map(b => b.bottom)));
}
/** Let go, moving as the pointer last moved (`velocity` in points a frame): she falls from there. */
export function drop(pet, velocity) {
  pet.held = false;
  pet.vx = Math.max(-14, Math.min(14, velocity.x)); pet.vy = Math.max(-16, Math.min(6, velocity.y));
  set(pet, 'fall'); touch(pet);
}
/** Into the ball at the nearer edge of the desk, or out of it beside that edge (with a little hop, unless `reduced`). The ball's size is `option` or its `ball`. */
export function curl(pet, on, desk, option = 64) {
  const { ball = 64, reduced = false } = typeof option === 'number' ? { ball: option } : option;
  pet.ball = on;
  if (on) { pet.side = pet.x > desk.x + desk.width / 2 ? 1 : -1; pet.ballY = pet.foot - ball - 60; }
  else { pet.x = pet.side > 0 ? desk.x + desk.width - SIZE : desk.x + SIZE; pet.foot = pet.ballY + ball; pet.vy = reduced ? 0 : -2; set(pet, 'fall'); }
  touch(pet);
}

// MARK: screens

export const FALLBACK_DESK = { x: 0, y: 0, width: 1440, height: 900 };
const inside = (v, x, y) => x >= v.x && x < v.x + v.width && y >= v.y && y < v.y + v.height;
const away = (v, x, y) => Math.hypot(Math.max(v.x - x, 0, x - v.x - v.width), Math.max(v.y - y, 0, y - v.y - v.height));

/** The desk of the screen she is on, in two dimensions: the one holding the middle of her body (`at` is `{ x, foot }`; no one yet, the main screen), else the one nearest to it. */
export function deskOf(screens, at) {
  if (!screens.length) return FALLBACK_DESK;
  const all = screens.map(s => s.visible);
  if (!at) return (screens.find(s => s.main) ?? screens[0]).visible;
  const x = at.x, y = at.foot - SIZE / 2;
  return all.find(v => inside(v, x, y)) ?? all.reduce((a, b) => (away(b, x, y) < away(a, x, y) ? b : a));
}

// Fixed-size pet and ball windows need no intermediate pose while the host resizes.
export function geometryQueue(options) {
  const queue = windowQueue(options);
  let target = null;
  return {
    get actual() { return queue.actual ?? target; },
    get pending() { return queue.pending; },
    get retry() { return queue.retry; },
    absorb: queue.absorb, follow: queue.follow, release: queue.release, flush: queue.flush,
    show(rect, surfaces) {
      target = rect;
      queue.target({ rect });
      queue.apply(surfaces);
    },
  };
}

export const STILL_MS = 80;                      // a pointer that rested this long before she was let go throws nothing
/** The speed she is let go with (points a frame): from the pointer's last moves `trail` (`[x, y, ms]`); none when it had stopped by `now`, or the gesture was cancelled. */
export function releaseVelocity(trail, now, cancelled = false) {
  const b = trail[trail.length - 1];
  if (cancelled || trail.length < 2 || now - b[2] > STILL_MS) return { x: 0, y: 0 };
  // Keep only recent travel in the final direction. A reversal must not throw her back along the previous leg.
  let a = b;
  for (let i = trail.length - 2; i >= 0; i--) {
    const p = trail[i];
    if (b[2] - p[2] > STILL_MS || (a[0] - p[0]) * (b[0] - a[0]) + (a[1] - p[1]) * (b[1] - a[1]) < 0) break;
    a = p;
  }
  const frames = Math.max(1, (now - a[2]) / FRAME_MS);
  return { x: (b[0] - a[0]) / frames, y: (b[1] - a[1]) / frames };
}

/**
 * The drag: `screens()` the screens now, `origin()` the window as the host confirmed it, `now()` in milliseconds. She hangs from the pointer on the screen
 * her body would then be on (the ball keeps to the screen she was on); `end(p)` lets her go (`p.cancelled`: pointercancel).
 */
export function createDrag({ pet, screens, origin, now = () => performance.now() }) {
  const tracker = dragPointer();
  // The threshold move and press reach us together, but they need not have happened together.
  const time = p => Number.isFinite(p?.event?.timeStamp) ? p.event.timeStamp : now();
  let hold = null, trail = [];
  return {
    get holding() { return hold !== null; },
    start(p) {
      const s = tracker.start(p, origin());
      hold = pet.ball ? { dy: s.y - pet.ballY } : grab(pet, s);
      trail = [[s.x, s.y, time(p)]];
      // Her local grip stays fixed even if she walked between the press and the gesture threshold.
      if (pet.ball) return { x: p.x, y: p.y, width: BALL, height: BALL, edge: true,
        insets: { left: -EDGE, right: -EDGE, top: -BALL_GAP, bottom: -BALL_GAP } };
      const margin = W / 2 - HALF;
      return { x: p.x, y: p.y, width: W, height: H,
        insets: { left: margin, right: margin, top: H - FOOT - SIZE, bottom: FOOT } };
    },
    move(p) {
      if (!hold) return;
      const s = tracker.move(p, origin());
      if (pet.ball) { const d = deskOf(screens(), pet); pet.ballY = s.y - hold.dy; pet.side = s.x > d.x + d.width / 2 ? 1 : -1; return; }
      const all = screens();
      carry(pet, hold, s, deskOf(all, { x: s.x - hold.dx, foot: s.y - hold.dy }), all);
      const last = trail.at(-1);
      if (last[0] === s.x && last[1] === s.y) return;
      trail.push([s.x, s.y, time(p)]); if (trail.length > 6) trail.shift();
    },
    end(p, frame) {
      if (!hold) return;
      const cancelled = p?.cancelled || frame?.cancelled;
      if (!cancelled && Number.isFinite(p?.x) && Number.isFinite(p?.y)) this.move(p);
      if (frame && pet.ball) {
        const d = deskOf(screens(), pet);
        pet.ballY = frame.y;
        pet.side = frame.x + frame.width / 2 > d.x + d.width / 2 ? 1 : -1;
      } else if (frame) {
        pet.x = frame.x + frame.width / 2;
        pet.foot = frame.y + frame.height - FOOT;
      }
      if (!pet.ball && pet.held) drop(pet, releaseVelocity(trail, time(p), cancelled));
      hold = null; trail = []; tracker.stop();
    },
  };
}

// MARK: the loop sleeps

/**
 * After a frame, how long till the next one (milliseconds): 0 is the next animation frame, Infinity is until something wakes the page (the user, Coda's news,
 * the screens, a refused request's retry, the page shown again). `pending` is a `place` in flight, `retry` how long a refused request waits.
 * Moving, falling (also the fall pose on the ground, which the next step ends), squashed back to shape, happy, or placing is drawn all the time; standing still, it is the next change in what is drawn:
 * her blink, the next picture of a pose (none under `reduced` motion), what she does next, falling asleep, tucking away.
 */
export function frameDelay(pet, world, desk, { hidden = false, reduced = false, pending = false, retry = Infinity } = {}) {
  if (hidden) return Infinity;
  if (pending) return 0;
  if (pet.held) return reduced ? retry : Math.min(retry, (PERIOD.held - (pet.tick - pet.since) % PERIOD.held) * FRAME_MS);
  if (pet.ball) return retry;
  if (pet.foot < ground(desk) - 0.5 || pet.vy < 0 || pet.squash > 0 || pet.happy > 0 || pet.state === 'walk' || pet.state === 'fall') return 0;
  let ahead = Infinity;
  const at = tick => { ahead = Math.min(ahead, Math.max(1, tick - pet.tick)); };
  const age = pet.tick - pet.since, name = pose(pet, desk);
  if (pet.tucks) at(pet.touched + TUCK + 1);
  if (pet.state === 'idle') { const m = pet.tick % 240; at(pet.tick - m + (m < 8 ? 8 : 240)); at(pet.since + 181); at(pet.wake + SLEEPY + 1); }
  if (pet.state === 'sit') { at(pet.since + 421); at(pet.wake + SLEEPY + 1); }
  if (!reduced && FRAMES[name].length > 1) at(pet.since + (Math.floor(age / PERIOD[name]) + 1) * PERIOD[name]);
  return Math.min(retry, ahead * FRAME_MS);
}
