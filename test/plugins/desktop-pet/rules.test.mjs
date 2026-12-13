// Coda 娘's rules (plugins/desktop-pet/view/rules.js) a frame at a time, as the page runs them: what she does follows from
// the frames, the user's input and what Coda says, the same every time.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SIZE, TUCK, FRAME_MS, FRAMES, PERIOD, STILL_MS, createPet, step, skip, pose, pat, grab, carry, drop, curl, ground, deskOf, geometryQueue, dragPointer,
  releaseVelocity, createDrag, frameDelay, ticker, hitCache } from '../../../plugins/desktop-pet/view/rules.js';

const desk = { x: 0, y: 25, width: 1440, height: 800 };
const idle = { running: 0, waiting: [] };
const run = (pet, frames, world = idle) => { for (let i = 0; i < frames; i++) step(pet, world, desk); return pet; };

test('left alone she stands on the Dock, wanders within the desk, and falls asleep after three minutes', () => {
  const pet = createPet(desk), seen = new Set();
  for (let i = 0; i < 60 * 170; i++) {
    step(pet, idle, desk); seen.add(pet.state);
    assert.equal(pet.foot, ground(desk));
    assert.ok(pet.x >= desk.x + SIZE / 2 - 20 && pet.x <= desk.x + desk.width - SIZE / 2 + 20);
  }
  assert.ok(seen.has('walk') && seen.has('idle'), [...seen].join());
  run(pet, 60 * 20);
  assert.equal(pet.state, 'sleep');
  pat(pet, desk);
  assert.notEqual(pet.state, 'sleep');
  assert.equal(pose(pet, desk), 'happy');
});

test('agents at work set her typing; a session that waits makes her call, and both end when Coda says so', () => {
  const pet = run(createPet(desk), 60);
  assert.equal(run(pet, 2, { running: 2, waiting: [] }).state, 'work');
  assert.equal(run(pet, 2, { running: 2, waiting: [{ id: 't', title: 'x' }] }).state, 'call');
  run(pet, 60, { running: 2, waiting: [{ id: 't', title: 'x' }] });
  // Calling, she stays put on the Dock: the hop was for the news, and the news is not new any more.
  for (let i = 0; i < 200; i++) { step(pet, { running: 0, waiting: [{ id: 't', title: 'x' }] }, desk); assert.equal(pet.foot, ground(desk)); }
  run(pet, 120, idle);
  assert.equal(pet.state, 'idle');
  assert.equal(pet.foot, ground(desk));
});

test('picked up she hangs from the pointer; let go she falls with its speed and lands squashed', () => {
  const pet = run(createPet(desk), 10), at = { x: pet.x + 5, y: pet.foot - 60 };
  const hold = grab(pet, at);
  carry(pet, hold, { x: 400, y: 300 }, desk);
  assert.deepEqual([pet.x, pet.foot, pose(pet, desk)], [395, 360, 'held']);
  run(pet, 30);
  assert.equal(pet.foot, 360, 'held, nothing moves her');
  drop(pet, { x: 6, y: -3 });
  assert.equal(pose(pet, desk), 'fall');
  run(pet, 5);
  assert.ok(pet.x > 395 && pet.foot < ground(desk));
  let frames = 0;
  while (pet.foot < ground(desk) && frames++ < 300) step(pet, idle, desk);
  assert.equal(pet.state, 'idle');
  assert.ok(pet.squash > 0.2, `landing squashes her: ${pet.squash}`);
  run(pet, 60);
  assert.ok(pet.squash < 0.01, 'and she comes back to shape');
});

test('picked up and let go where she stood, moved only sideways, she stands again', () => {
  const pet = run(createPet(desk), 10), hold = grab(pet, { x: pet.x, y: pet.foot - 60 });
  carry(pet, hold, { x: 600, y: ground(desk) - 60 }, desk);
  drop(pet, { x: 4, y: 0 });
  run(pet, 1);
  assert.deepEqual([pet.state, pose(pet, desk), pet.x, pet.foot], ['idle', 'idle', 600, ground(desk)]);
  pat(pet, desk);
  run(pet, 2);
  assert.equal(pet.x, 600, 'the throw is spent: a hop later does not carry her off');
  const seen = new Set();
  for (let i = 0; i < 60 * 20; i++) { step(pet, idle, desk); seen.add(pet.state); }
  assert.ok(seen.has('walk'), `she goes on wandering: ${[...seen]}`);
});

test('curled into a ball she keeps to the nearer edge and stays still; out of it she drops beside that edge', () => {
  const pet = run(createPet(desk), 10);
  curl(pet, true, desk);
  assert.equal(pet.side, 1);
  const { x, foot } = run(pet, 600, { running: 1, waiting: [{ id: 't', title: 'x' }] });
  assert.deepEqual([pet.x, pet.foot], [x, foot]);
  curl(pet, false, desk);
  assert.equal(pet.x, desk.x + desk.width - SIZE);
  run(pet, 200);
  assert.equal(pet.foot, ground(desk));
});

test('the same frames and input give the same pet', () => {
  const a = run(createPet(desk, 7), 60 * 60), b = run(createPet(desk, 7), 60 * 60);
  assert.deepEqual(a, b);
});

test('where she tucks, she goes back into the ball once left alone a while; the user\'s hands keep her out, Coda\'s news does not', () => {
  const pet = createPet(desk, undefined, { tucks: true });
  curl(pet, true, desk);
  curl(pet, false, desk);
  run(pet, TUCK - 60);
  assert.equal(pet.ball, false);
  pat(pet, desk);
  run(pet, TUCK - 60, { running: 1, waiting: [] });
  assert.equal(pet.ball, false, 'patted: the wait starts again');
  run(pet, 120, { running: 1, waiting: [] });
  assert.equal(pet.ball, true, 'at work all the while, she tucks all the same');
  const desktop = run(createPet(desk), TUCK * 2);
  assert.equal(desktop.ball, false, 'on a desktop she stays out');
});

// MARK: what waits, and what she does about it

const hops = (pet, frames, world, reduced = false) => {
  let count = 0, air = false;
  for (let i = 0; i < frames; i++) {
    step(pet, world, desk, reduced);
    const now = pet.foot < ground(desk) - 0.5 || pet.vy < 0;
    if (now && !air) count++;
    air = now;
  }
  return count;
};

test('what waits makes her hop once for each new thing, not every second and a half', () => {
  const pet = run(createPet(desk), 60), a = [{ id: 'a', title: 'A' }], ab = [...a, { id: 'b', title: 'B' }];
  assert.equal(hops(pet, 400, { running: 0, waiting: a }), 1, 'one hop for the news, none at frame 90, 180, 270…');
  assert.equal(pet.state, 'call');
  assert.equal(hops(pet, 300, { running: 0, waiting: ab }), 1, 'a new thing: again');
  assert.equal(hops(pet, 300, { running: 0, waiting: a }), 0, 'one of them settled: nothing new');
  assert.equal(hops(pet, 120, idle), 0);
  assert.equal(hops(pet, 120, { running: 0, waiting: a }), 1, 'after all were cleared a thing waits anew: she calls again');
});

test('with reduced motion she neither hops for news, nor on a tap, nor wanders, nor squashes', () => {
  const pet = run(createPet(desk), 10), x = pet.x;
  assert.equal(hops(pet, 300, { running: 0, waiting: [{ id: 'a', title: 'A' }] }, true), 0);
  assert.equal(pet.state, 'call');
  for (let i = 0; i < 60 * 190; i++) step(pet, idle, desk, true);
  assert.equal(pet.state, 'sleep');
  assert.equal(pet.x, x, 'never walked');
  pat(pet, desk, true);
  assert.equal(hops(pet, 5, idle, true), 0, 'a tap is happy, without the hop');
  const held = grab(pet, { x: pet.x, y: pet.foot - 60 });
  carry(pet, held, { x: 500, y: 300 }, desk);
  drop(pet, { x: 0, y: 0 });
  let frames = 0;
  while (pet.foot < ground(desk) && frames++ < 300) step(pet, idle, desk, true);
  assert.equal(pet.squash, 0, 'and lands without the squash');
  const walker = createPet(desk); walker.state = 'walk'; walker.since = walker.tick;
  step(walker, idle, desk, true);
  assert.equal(walker.state, 'idle', 'a walk under way stops');
});

// MARK: the pointer, the window, the screens

const screenAt = (visible, main = false) => ({ main, visible });
const side = [screenAt({ x: 0, y: 25, width: 1440, height: 800 }, true), screenAt({ x: 1440, y: 25, width: 1000, height: 600 })];
const stacked = [screenAt({ x: 0, y: 25, width: 1440, height: 800 }, true), screenAt({ x: 0, y: -875, width: 1440, height: 850 })];
const inside = (v, x, foot) => x >= v.x && x <= v.x + v.width && foot >= v.y && foot <= v.y + v.height;
const flush = () => new Promise(resolve => setImmediate(resolve));
const rectOf = pet => ({ x: Math.round(pet.x - 100), y: Math.round(pet.foot + 8 - 196), width: 200, height: 196 });

test('which screen she is on follows her in two dimensions: side by side, stacked, bottoms at other heights', () => {
  const at = (x, foot) => ({ x, foot });
  assert.deepEqual(deskOf(side, at(1000, 825)), side[0].visible);
  assert.deepEqual(deskOf(side, at(1800, 625)), side[1].visible, 'her feet at the bottom of a shorter screen');
  assert.deepEqual(deskOf(side, at(1445, 825)), side[0].visible, 'the x alone would say the right one: her body is on the left');
  assert.deepEqual(deskOf(stacked, at(700, 825)), side[0].visible);
  assert.deepEqual(deskOf(stacked, at(700, -25)), stacked[1].visible, 'on the screen above');
  assert.deepEqual(deskOf(stacked, at(700, -1500)), stacked[1].visible, 'off all of them: the nearest');
  assert.deepEqual(deskOf(side, null), side[0].visible, 'nobody yet: the main screen');
  assert.deepEqual(deskOf([], null), { x: 0, y: 0, width: 1440, height: 900 });
});

test('the pointer is the window origin the host confirmed plus how far the screen coordinates moved, whatever the window does', () => {
  const tracker = dragPointer();
  assert.deepEqual(tracker.start({ x: 50, y: 60, screenX: 1050, screenY: 4000 }, { x: 1000, y: 100 }), { x: 1050, y: 160 });
  assert.deepEqual(tracker.move({ x: -90, y: 61, screenX: 1250, screenY: 4010 }, { x: 1000, y: 100 }), { x: 1250, y: 170 }, 'the window lags: page x is far off, the screen increment is true');
  assert.deepEqual(tracker.move({ x: 20, y: 20 }, { x: 1200, y: 150 }), { x: 1220, y: 170 }, 'no screen coordinates: the origin and the page point');
});

test('with place answering one to three frames late she stays under the pointer and one place is in flight at a time', async () => {
  const win = { ...rectOf(createPet(desk)) }, flying = [];
  let live = 0, most = 0, calls = 0;
  const queue = geometryQueue({
    place: rect => new Promise(resolve => { calls++; live++; most = Math.max(most, live); flying.push({ rect, left: 1 + (calls % 3), resolve }); }),
    layout: async () => {}, now: () => 0,
  });
  const pet = createPet(desk);
  let t = 0;
  const frame = async () => {
    t += 1000 / 60;
    for (const f of flying) if (--f.left <= 0) { Object.assign(win, f.rect); live--; f.resolve({ ...f.rect }); }
    flying.splice(0, flying.length, ...flying.filter(f => f.left > 0));
    await flush();
  };
  queue.show(rectOf(pet), []); await frame(); await frame(); await frame(); await frame();
  assert.deepEqual(queue.actual, rectOf(pet));
  const drag = createDrag({ pet, screens: () => side.slice(0, 1), origin: () => queue.actual, now: () => t });
  const from = { x: pet.x + 5, y: pet.foot - 60 }, page = (x, y) => ({ x: x - win.x, y: y - win.y, screenX: x, screenY: y + 37 });
  drag.start(page(from.x, from.y));
  let before = pet.x;
  for (let f = 1; f <= 40; f++) {
    const x = from.x - 20 * f, y = from.y - 3 * f;
    drag.move(page(x, y));
    assert.equal(pet.x, x - 5, `frame ${f}: under the pointer, whichever window the page last saw`);
    assert.equal(pet.foot, y + 60);
    assert.ok(Math.abs(pet.x - before) <= 20, 'no jump');
    before = pet.x;
    queue.show(rectOf(pet), []);
    await frame();
  }
  drag.end(page(from.x - 800, from.y - 120));
  for (let i = 0; i < 6; i++) await frame();
  assert.equal(most, 1, 'one place in flight');
  assert.ok(calls < 40, `only some of the frames' targets went out: ${calls}`);
  assert.deepEqual(win, rectOf(pet), 'and the last target is where the window ended');
  assert.equal(queue.pending, false);
});

test('place keeps only the newest target while one is in flight, takes the host\'s rect, and absorbs a correction', async () => {
  const sent = [], answers = [];
  const queue = geometryQueue({ place: rect => new Promise(resolve => { sent.push(rect); answers.push(resolve); }), layout: async () => {}, now: () => 0 });
  const r = x => ({ x, y: 10, width: 200, height: 196 });
  queue.show(r(1), []); queue.show(r(2), []); queue.show(r(3), []);
  assert.deepEqual(sent, [r(1)]);
  assert.equal(queue.pending, true);
  answers[0]({ ...r(5) });
  await flush();
  assert.deepEqual(sent, [r(1), r(3)], 'the one in the middle never goes out');
  answers[1](r(3)); await flush();
  assert.deepEqual(queue.actual, r(3));
  assert.equal(queue.pending, false);
  queue.absorb(r(40));
  assert.deepEqual(queue.actual, r(40), 'the host moved the window');
  assert.equal(queue.pending, true, 'and the target goes out again');
  queue.show(r(3), []);
  assert.deepEqual(sent.at(-1), r(3));
});

test('a place answered with no window (or half a one) is refused: the last confirmed window stays, it goes again after a backoff, and only a whole rect confirms it', async () => {
  const clock = { t: 1000 }, sent = [], answers = [], wakes = [];
  const queue = geometryQueue({ place: rect => new Promise(resolve => { sent.push(rect); answers.push(resolve); }), layout: async () => {}, now: () => clock.t, onLayoutRetry: delay => wakes.push(delay) });
  const r = x => ({ x, y: 10, width: 200, height: 196 });
  queue.show(r(1), []); answers[0](r(1)); await flush();
  assert.deepEqual(queue.actual, r(1));
  queue.show(r(2), []);
  answers[1](null); await flush();
  assert.deepEqual(queue.actual, r(1), 'no answer: still the window the host last confirmed, not the one asked for');
  assert.deepEqual([wakes, queue.pending, queue.retry], [[250], false, 250], 'refused: it waits out the backoff, the page may sleep');
  queue.show(r(2), []);
  assert.equal(sent.length, 2, 'not sent again inside the backoff');
  clock.t += 250;
  queue.show(r(2), []);
  assert.equal(sent.length, 3, 'sent again once the backoff is over');
  answers[2]({ x: 2, y: 10 }); await flush();
  assert.deepEqual([queue.actual, wakes], [r(1), [250, 500]], 'half a rect is no answer either: the backoff doubles');
  clock.t += 500;
  queue.show(r(2), []);
  answers[3](r(2)); await flush();
  assert.deepEqual([queue.actual, queue.pending, queue.retry], [r(2), false, Infinity], 'a whole rect: placed');
});

test('let go after the pointer stopped, or cancelled, she does not fly off; a quick fling still throws her', () => {
  const trail = [[100, 300, 0], [130, 290, 16], [160, 280, 33]];
  assert.ok(releaseVelocity(trail, 40).x > 1.5);
  assert.deepEqual(releaseVelocity(trail, 33 + STILL_MS + 1), { x: 0, y: 0 });
  assert.deepEqual(releaseVelocity(trail, 40, true), { x: 0, y: 0 });
  assert.deepEqual(releaseVelocity([[1, 2, 0]], 5), { x: 0, y: 0 });
  const make = () => ({ pet: run(createPet(desk), 10), t: 0 });
  const play = (wait, cancelled) => {
    const { pet } = make(); let t = 0;
    const drag = createDrag({ pet, screens: () => [screenAt(desk, true)], origin: () => ({ x: 0, y: 0 }), now: () => t });
    drag.start({ x: pet.x, y: pet.foot - 60 });
    for (let i = 1; i <= 4; i++) { t += 16; drag.move({ x: 700, y: 400 }); }
    for (let i = 1; i <= 4; i++) { t += 16; drag.move({ x: 700 + 40 * i, y: 400 }); }
    t += wait; drag.end({ cancelled });
    return pet;
  };
  assert.ok(play(5, false).vx > 2, 'thrown');
  assert.equal(play(STILL_MS + 20, false).vx, 0, 'the hand had stopped');
  const cancelled = play(5, true);
  assert.deepEqual([cancelled.vx, cancelled.vy, cancelled.held], [0, 0, false], 'pointercancel: set down');
});

test('dragged across side by side and stacked screens, and let go outside them all, she is on the chosen one, inside it', () => {
  for (const screens of [side, stacked]) {
    const all = screens.map(s => s.visible), hull = { x: Math.min(...all.map(v => v.x)), y: Math.min(...all.map(v => v.y)) };
    Object.assign(hull, { width: Math.max(...all.map(v => v.x + v.width)) - hull.x, height: Math.max(...all.map(v => v.y + v.height)) - hull.y });
    for (const [px, py] of [[1900, 300], [700, -300], [-500, 100], [3000, 5000], [700, -4000], [700, 900]]) {
      const pet = run(createPet(desk), 10);
      const drag = createDrag({ pet, screens: () => screens, origin: () => ({ x: 0, y: 0 }), now: () => 0 });
      drag.start({ x: pet.x, y: pet.foot - 60 });
      drag.move({ x: px, y: py });
      const chosen = deskOf(screens, { x: px - 0, foot: py + 60 });
      const onScreen = all.some(v => inside(v, px, py + 60 - SIZE / 2));
      assert.ok(inside(onScreen ? chosen : hull, pet.x, pet.foot), `held at ${px},${py}: ${pet.x},${pet.foot} in ${JSON.stringify(onScreen ? chosen : hull)} (off all the screens, in the box that holds them)`);
      drag.end({});
      assert.equal(deskOf(screens, pet), chosen, 'she stays on the screen she was put on');
      let frames = 0;
      while ((pet.foot < ground(chosen) || pet.vy) && frames++ < 400) step(pet, idle, chosen);
      assert.ok(pet.x >= chosen.x && pet.x <= chosen.x + chosen.width && pet.foot === ground(chosen), `landed at ${pet.x},${pet.foot}`);
    }
  }
  const pet = run(createPet(desk), 10);
  pet.x = 5000; pet.foot = ground(desk); pet.held = true;
  drop(pet, { x: 0, y: 0 });
  step(pet, idle, desk);
  assert.ok(pet.x <= desk.x + desk.width, 'let go with her feet down and her x out on the right: back in');
});

// Two screens that meet (side by side; stacked, with the lower one's menu bar between their desks), the pointer moving 1 point at a time across
// the seam and back: she moves exactly that 1 point each time, with no jump at the seam; let go, she lands inside the screen she is on.
test('carried 1 point at a time across the seam between two screens side by side or stacked, she follows the pointer point for point; let go, she lands inside the screen she is on', () => {
  const screen = (x, y, width, height, main = false) => ({ main, frame: { x, y, width, height }, visible: { x, y: y + 25, width, height: height - 25 - (main ? 70 : 0) } });
  const layouts = {
    'side by side': { screens: [screen(0, 0, 1440, 900, true), screen(1440, 0, 1440, 900)], at: { x: 1300, foot: 600 }, axis: 'x' },
    stacked: { screens: [screen(0, 0, 1440, 900), screen(0, 900, 1440, 900, true)], at: { x: 700, foot: 800 }, axis: 'y' },
  };
  for (const [name, { screens, at, axis }] of Object.entries(layouts)) {
    const pet = run(createPet(desk), 10);
    pet.x = at.x; pet.foot = at.foot;
    let t = 0;
    const drag = createDrag({ pet, screens: () => screens, origin: () => ({ x: 0, y: 0 }), now: () => t });
    const pointer = { x: pet.x + 5, y: pet.foot - 60 }, desks = new Set();
    drag.start(pointer);
    for (const leg of [300, -150]) for (let i = 0; i < Math.abs(leg); i++) {
      const before = { x: pet.x, foot: pet.foot };
      pointer[axis] += Math.sign(leg); t += 16;
      drag.move({ ...pointer });
      const moved = { x: pet.x - before.x, foot: pet.foot - before.foot };
      assert.deepEqual(moved, axis === 'x' ? { x: Math.sign(leg), foot: 0 } : { x: 0, foot: Math.sign(leg) }, `${name}: the pointer moved 1 point, she went from ${JSON.stringify(before)} to ${JSON.stringify({ x: pet.x, foot: pet.foot })}`);
      desks.add(deskOf(screens, pet));
    }
    assert.equal(desks.size, 2, `${name}: she did cross the seam`);
    t += STILL_MS + 20; drag.end({});
    const chosen = deskOf(screens, pet);
    let frames = 0;
    while ((pet.foot < ground(chosen) || pet.vy) && frames++ < 400) step(pet, idle, chosen);
    step(pet, idle, chosen);
    assert.ok(pet.x >= chosen.x + SIZE / 2 - 20 && pet.x <= chosen.x + chosen.width - SIZE / 2 + 20 && pet.foot === ground(chosen), `${name}: let go, she stands at ${pet.x},${pet.foot} inside ${JSON.stringify(chosen)}`);
  }
});

// Two 1440×900 screens side by side, the left one the main one with the Dock (its desk ends at y=830), the right one's at y=900: the pointer moves
// 1 point at a time at the Dock's height (feet at y=880), left to right across the seam and back, and the other way round.
test('carried 1 point at a time across the seam at the Dock\'s height, where the desks end 70 points apart, she moves 1 point across and at most 1 up or down each time; let go, she lands inside', () => {
  const screens = [{ main: true, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 805 } },
    { main: false, frame: { x: 1440, y: 0, width: 1440, height: 900 }, visible: { x: 1440, y: 25, width: 1440, height: 875 } }];
  for (const [name, x, legs] of [['left to right', 1300, [300, -150]], ['right to left', 1600, [-300, 150]]]) {
    const pet = run(createPet(desk), 10);
    pet.x = x; pet.foot = 700;
    let t = 0;
    const drag = createDrag({ pet, screens: () => screens, origin: () => ({ x: 0, y: 0 }), now: () => t }), desks = new Set();
    const pointer = { x: pet.x + 5, y: pet.foot - 60 };
    drag.start({ ...pointer });
    pointer.y = 880 - 60; t += 16; drag.move({ ...pointer });
    for (const leg of legs) for (let i = 0; i < Math.abs(leg); i++) {
      const before = { x: pet.x, foot: pet.foot };
      pointer.x += Math.sign(leg); t += 16;
      drag.move({ ...pointer });
      assert.ok(pet.x - before.x === Math.sign(leg) && Math.abs(pet.foot - before.foot) <= 1, `${name}: the pointer moved 1 point, she went from ${JSON.stringify(before)} to ${JSON.stringify({ x: pet.x, foot: pet.foot })}`);
      desks.add(deskOf(screens, pet));
    }
    assert.equal(desks.size, 2, `${name}: she did cross the seam`);
    t += STILL_MS + 20; drag.end({});
    const chosen = deskOf(screens, pet);
    let frames = 0;
    while ((pet.foot < ground(chosen) || pet.vy) && frames++ < 400) step(pet, idle, chosen);
    step(pet, idle, chosen);
    assert.ok(pet.x >= chosen.x + SIZE / 2 - 20 && pet.x <= chosen.x + chosen.width - SIZE / 2 + 20 && pet.foot === ground(chosen), `${name}: let go, she stands at ${pet.x},${pet.foot} inside ${JSON.stringify(chosen)}`);
  }
});

// Two screens side by side, one 400 points lower than the other: (0, 0) with the Dock, (1440, 400). Her feet go up and down 1 point at a time by the
// seam (x=1439 and x=1440), across the height where the lower screen's top edge is.
test('carried 1 point at a time up and down by the seam of two screens 400 points apart in height, she does not move sideways at all; let go, she lands inside', () => {
  const screens = [{ main: true, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 805 } },
    { main: false, frame: { x: 1440, y: 400, width: 1440, height: 900 }, visible: { x: 1440, y: 425, width: 1440, height: 875 } }];
  for (const x of [1439, 1440]) for (const legs of [[300, 200, -200], [500, -200, 200]]) {
    const pet = run(createPet(desk), 10);
    let t = 0;
    const drag = createDrag({ pet, screens: () => screens, origin: () => ({ x: 0, y: 0 }), now: () => t });
    const pointer = { x: pet.x + 5, y: pet.foot - 60 };
    drag.start({ ...pointer });
    Object.assign(pointer, { x: x + 5, y: legs[0] - 60 }); t += 16; drag.move({ ...pointer });
    for (const leg of legs.slice(1)) for (let i = 0; i < Math.abs(leg); i++) {
      const before = { x: pet.x, foot: pet.foot };
      pointer.y += Math.sign(leg); t += 16;
      drag.move({ ...pointer });
      assert.deepEqual([pet.x - before.x, pet.foot - before.foot], [0, Math.sign(leg)], `x=${x}: the pointer moved 1 point, she went from ${JSON.stringify(before)} to ${JSON.stringify({ x: pet.x, foot: pet.foot })}`);
    }
    t += STILL_MS + 20; drag.end({});
    const chosen = deskOf(screens, pet);
    let frames = 0;
    while ((pet.foot < ground(chosen) || pet.vy) && frames++ < 400) step(pet, idle, chosen);
    step(pet, idle, chosen);
    assert.ok(pet.x >= chosen.x + SIZE / 2 - 20 && pet.x <= chosen.x + chosen.width - SIZE / 2 + 20 && pet.foot === ground(chosen), `x=${x}: let go, she stands at ${pet.x},${pet.foot} inside ${JSON.stringify(chosen)}`);
  }
});

// MARK: the loop sleeps when nothing moves

const asleep = () => run(createPet(desk), 60 * 190);

test('how long the page waits for the next frame: never while it is hidden, not at all while she moves, till the next change when she is still', () => {
  const pet = asleep();
  assert.equal(pet.state, 'sleep');
  assert.equal(frameDelay(pet, idle, desk), Infinity, 'asleep: only a wake-up draws');
  assert.equal(frameDelay(pet, idle, desk, { retry: 250 }), 250);
  assert.equal(frameDelay(pet, idle, desk, { pending: true }), 0, 'a place in flight');
  assert.equal(frameDelay(pet, idle, desk, { hidden: true, pending: true }), Infinity, 'hidden');
  const walking = createPet(desk); walking.state = 'walk';
  assert.equal(frameDelay(walking, idle, desk), 0);
  const air = run(createPet(desk), 10); air.foot -= 40;
  assert.equal(frameDelay(air, idle, desk), 0, 'falling');
  const squashed = run(createPet(desk), 10); squashed.squash = 0.3;
  assert.equal(frameDelay(squashed, idle, desk), 0, 'squashed back to shape');
  const glad = run(createPet(desk), 10); pat(glad, desk);
  glad.vy = 0; glad.foot = ground(desk);
  assert.equal(frameDelay(glad, idle, desk), 0, 'happy counts down');
  const held = run(createPet(desk), 10); held.held = true;
  assert.equal(frameDelay(held, idle, desk), (PERIOD.held - held.tick % PERIOD.held) * FRAME_MS);
  assert.equal(frameDelay(held, idle, desk, { reduced: true }), Infinity);
  const ball = run(createPet(desk), 10); curl(ball, true, desk);
  assert.equal(frameDelay(ball, idle, desk), Infinity, 'in the ball nothing moves');
  assert.equal(frameDelay(ball, idle, desk, { hidden: true }), Infinity);
  const standing = run(createPet(desk), 10), seen = new Set();
  for (let i = 0; i < 600 && standing.state === 'idle'; i++) {
    const wait = frameDelay(standing, idle, desk);
    assert.ok(wait >= FRAME_MS && wait <= 240 * FRAME_MS, `idle: ${wait}`);
    step(standing, idle, desk); seen.add(standing.state);
  }
});

test('while at work or calling she waits for the next picture (and none under reduced motion); a tucking phone wakes when she tucks', () => {
  const work = run(createPet(desk), 70, { running: 1, waiting: [] }), age = work.tick - work.since;
  assert.equal(pose(work, desk), 'work');
  assert.ok(FRAMES.work.length > 1);
  assert.equal(frameDelay(work, { running: 1, waiting: [] }, desk), (PERIOD.work - age % PERIOD.work) * FRAME_MS);
  assert.equal(frameDelay(work, { running: 1, waiting: [] }, desk, { reduced: true }), Infinity);
  const call = run(createPet(desk), 200, { running: 0, waiting: [{ id: 'a', title: 'A' }] });
  assert.equal(call.foot, ground(desk));
  assert.equal(FRAMES.call.length, 1);
  assert.equal(frameDelay(call, { running: 0, waiting: [{ id: 'a' }] }, desk), Infinity, 'calling goes on without a timer: one picture, the bubble speaks');
  assert.equal(frameDelay(call, { running: 0, waiting: [{ id: 'a' }] }, desk, { reduced: true }), Infinity);
  const phone = createPet(desk, undefined, { tucks: true });
  curl(phone, true, desk); curl(phone, false, desk); run(phone, 300);
  phone.state = 'sleep';
  const wait = frameDelay(phone, idle, desk, { reduced: true }), frames = Math.round(wait / FRAME_MS);
  assert.equal(frames, TUCK + 1 - phone.tick + phone.touched, 'asleep, the one thing to wait for is tucking away');
  skip(phone, frames - 1);
  step(phone, idle, desk);
  assert.equal(phone.ball, true);
});

test('the frame loop sleeps, a refused layout wakes it after the backoff and is not sent again inside it, then it sleeps again', async () => {
  const pet = asleep(), clock = { t: 1000 }, calls = [], wakes = [];
  const queue = geometryQueue({
    place: async rect => rect,
    layout: surfaces => new Promise((resolve, reject) => calls.push({ surfaces, resolve, reject })),
    now: () => clock.t, onLayoutRetry: delay => wakes.push(delay),
  });
  const surfaces = [{ id: 'pet', x: 40, y: 20, width: 80, height: 100 }];
  const frame = () => { queue.show(rectOf(pet), surfaces); return frameDelay(pet, idle, desk, { pending: queue.pending, retry: queue.retry }); };
  assert.equal(frame(), 0, 'the first frame is placing');
  await flush();
  assert.equal(frame(), Infinity, 'placed: she sleeps');
  assert.equal(calls.length, 1);
  calls[0].reject(new Error('host busy'));
  await flush();
  assert.deepEqual(wakes, [250], 'it wakes the page itself, it need not be running');
  assert.equal(queue.retry, 250);
  assert.equal(frame(), 250, 'it sleeps till the retry');
  clock.t += 100;
  assert.equal(frame(), 150);
  assert.equal(calls.length, 1, 'inside the backoff the same surfaces are not sent again');
  clock.t += 150;
  assert.equal(frame(), Infinity, 'the sleep ended, the surfaces go again, nothing else to wait for');
  assert.equal(calls.length, 2);
  calls[1].resolve();
  await flush();
  assert.equal(queue.retry, Infinity);
  assert.equal(frame(), Infinity);
  assert.equal(calls.length, 2);
  queue.show(rectOf(pet), [{ id: 'bubble', x: 0, y: 0, width: 50, height: 20 }]);
  assert.equal(calls.length, 3, 'other surfaces go at once');
});

test('on a 120 Hz screen, set down on the ground at no speed (let go or pointercancel), she does not sleep in the fall pose: the next frame lands her idle, even under reduced motion', () => {
  for (const cancelled of [false, true]) for (const reduced of [false, true]) {
    const pet = run(createPet(desk), 10), clock = ticker();
    for (let i = clock.frames(pet, 0); i > 0; i--) step(pet, idle, desk, reduced);          // the frame at 0 ms
    const drag = createDrag({ pet, screens: () => [screenAt(desk, true)], origin: () => ({ x: 0, y: 0 }), now: () => 3 });
    drag.start({ x: pet.x, y: pet.foot - 60 });
    drag.end({ cancelled });                                                                // 3 ms: set down where she stood
    assert.equal(pet.state, 'fall');
    let wait = frameDelay(pet, idle, desk, { reduced });
    assert.notEqual(wait, Infinity, `${cancelled ? 'cancelled' : 'let go'}, reduced ${reduced}: the fall pose is not slept on`);
    for (let t = 8; t <= 40 && wait !== Infinity; t += 8) {                                 // 8 ms a frame: the first is not a whole 16.6 ms step yet
      for (let i = clock.frames(pet, t); i > 0; i--) step(pet, idle, desk, reduced);
      wait = frameDelay(pet, idle, desk, { reduced });
    }
    assert.equal(pet.state, 'idle', 'landed');
  }
});

// MARK: what the review found

test('after sleeping past the tuck time, a tap unfurls her and she stays out: the time slept is lived before the tap is written into her', () => {
  const phone = createPet(desk, undefined, { tucks: true }), clock = ticker();
  curl(phone, true, desk);
  clock.frames(phone, 0);
  const frames = (now, force) => { for (let i = clock.frames(phone, now, force); i > 0; i--) step(phone, idle, desk); };
  const slept = (TUCK + 600) * FRAME_MS;
  clock.settle(phone, slept);
  curl(phone, false, desk);
  for (let t = slept + 16; t < slept + 16 * 400; t += 16) frames(t);
  assert.equal(phone.ball, false, 'out, and landed');
  assert.equal(phone.foot, ground(desk));
  // The other way round (what the page did): she is written to at the tick she fell asleep at, and is tucked once she lands.
  const wrong = createPet(desk, undefined, { tucks: true }), late = ticker();
  curl(wrong, true, desk); late.frames(wrong, 0);
  curl(wrong, false, desk);
  late.frames(wrong, slept); run(wrong, 400);
  assert.equal(wrong.ball, true);
});

test('a wake-up of what Coda says steps at least one frame, so the news is taken in even when the last frame was just now', () => {
  const pet = run(createPet(desk), 70, { running: 0, waiting: [{ id: 'a', title: 'A' }] }), clock = ticker();
  clock.frames(pet, 1000);
  assert.equal(pet.state, 'call');
  const news = { running: 1, waiting: [] }, now = 1000 + 5;
  assert.equal(clock.frames(pet, now), 0, 'not a frame yet');
  assert.equal(frameDelay(pet, news, desk, { reduced: true }), Infinity, 'it would sleep on the old picture');
  for (let i = clock.frames(pet, now + 1, true); i > 0; i--) step(pet, news, desk, true);
  assert.equal(pet.state, 'work', 'forced: the news is in');
  assert.equal(pose(pet, desk), 'work');
  assert.equal(frameDelay(pet, news, desk, { reduced: true }), Infinity, 'and then it sleeps');
  const sooner = ticker();
  sooner.frames(pet, 2000);
  assert.equal(sooner.frames(pet, 2002), 0);
  assert.equal(sooner.frames(pet, 2002, true), 1);
});

test('what was measured of the bubble and the menu holds while what they say and the window\'s size hold, and is measured again when either changes', () => {
  let calls = 0;
  const hits = hitCache((width) => { calls++; return [{ id: 'menu', x: 0, y: 0, width, height: 30 }]; });
  assert.equal(hits('menu|64x64', 64)[0].width, 64);
  assert.equal(hits('menu|64x64', 64)[0].width, 64);
  assert.equal(calls, 1, 'not every frame');
  assert.equal(hits('menu|200x196', 188)[0].width, 188, 'the window grew: measured again, not the rectangle of the ball\'s viewport');
  assert.equal(hits('|200x196', 0).length, 1);
  assert.equal(calls, 3);
  hits.reset();
  hits('|200x196', 0);
  assert.equal(calls, 4);
});

test('with reduced motion she unfurls from the ball without the hop, and an old squash is gone at once', () => {
  const calm = createPet(desk), lively = createPet(desk);
  curl(calm, true, desk); curl(lively, true, desk);
  curl(calm, false, desk, { reduced: true }); curl(lively, false, desk);
  assert.deepEqual([calm.vy, lively.vy], [0, -2]);
  const squashed = run(createPet(desk), 10);
  squashed.squash = 0.8;
  step(squashed, idle, desk, true);
  assert.equal(squashed.squash, 0);
  const normal = run(createPet(desk), 10);
  normal.squash = 0.8;
  step(normal, idle, desk);
  assert.ok(normal.squash > 0.6 && normal.squash < 0.8, 'otherwise it fades by degrees');
});

test('what keeps waiting is one still picture of her calling: no picture to swap every 16 frames and no timer for it', () => {
  const world = { running: 0, waiting: [{ id: 'a', title: 'A' }] }, pet = run(createPet(desk), 200, world);
  const seen = new Set();
  for (let i = 0; i < 300; i++) { step(pet, world, desk); assert.equal(pet.foot, ground(desk)); seen.add(FRAMES[pose(pet, desk)][Math.floor((pet.tick - pet.since) / (PERIOD[pose(pet, desk)] ?? 1)) % FRAMES[pose(pet, desk)].length]); }
  assert.deepEqual([...seen], ['call-1']);
  assert.equal(frameDelay(pet, world, desk), Infinity);
});

test('reduced motion switched on while she is in the air or held drops the squash at once; curl still takes the ball\'s size as a number', () => {
  const air = run(createPet(desk), 10);
  air.squash = 0.7; air.foot -= 100;
  step(air, idle, desk, true);
  assert.ok(air.foot < ground(desk) && air.squash === 0, 'in the air');
  const held = run(createPet(desk), 10);
  held.squash = 0.7; grab(held, { x: held.x, y: held.foot - 60 });
  step(held, idle, desk, true);
  assert.equal(held.squash, 0, 'held');
  const pet = run(createPet(desk), 10), foot = pet.foot;
  curl(pet, true, desk, 80);
  assert.equal(pet.ballY, foot - 80 - 60);
  curl(pet, false, desk, 80);
  assert.deepEqual([pet.foot, pet.vy, pet.state], [foot - 60, -2, 'fall'], 'out of it: the ball\'s size 80, the usual hop');
});
