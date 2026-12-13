// Shared by desktop-pet and space-butler. check-plugins verifies the independently packed copies match.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pointerTracker, dragGestures, frameLoop, greet, spriteView } from '../../../plugins/desktop-pet/view/float.js';
import { geometryQueue, createPet, createDrag, releaseVelocity, STILL_MS } from '../../../plugins/desktop-pet/view/rules.js';
import { startup, createDrag as butlerDrag } from '../../../plugins/space-butler/view/rules.js';

const desk = { x: 0, y: 20, width: 1440, height: 800 };
const screens = [{ main: true, visible: desk }];
const origin = () => ({ x: 600, y: 400 });
const point = x => ({ x, y: 50, screenX: 600 + x, screenY: 450, event: { pointerId: 1 } });

for (const kind of ['pet', 'butler']) {
  test(`${kind}: the threshold move, reversal and pointerup all use the original grab point`, () => {
    const boot = startup();
    boot.read(screens, { ...origin(), width: 144, height: 136 });
    const pet = kind === 'pet' ? createPet(desk) : boot.butler;
    pet.x = 672; pet.foot = 528;
    const drag = kind === 'pet' ? createDrag({ pet, screens: () => screens, origin }) : butlerDrag({ boot, origin });
    const listeners = {};
    const gestures = dragGestures(drag, { addEventListener(type, fn) { listeners[type] = fn; } });
    listeners.pointerdown({ pointerId: 1, button: 0, target: {}, clientX: 82, clientY: 50, screenX: 682, screenY: 450 });
    gestures.start(point(44)); // The gesture library starts after the threshold, not at the press.
    assert.equal(pet.x, 634);
    gestures.move({ ...point(30), x: 900 }); // Local coordinates no longer agree with the delayed host.
    assert.equal(pet.x, 620);
    gestures.end(point(38));
    assert.equal(pet.x, 628);
    assert.equal(drag.holding, false);
    if (kind === 'pet') assert.ok(pet.vx > 0, 'last move was right, not left');
    gestures.start(point(38));
    gestures.end({ ...point(90), cancelled: true });
    assert.equal(pet.x, 628);
    if (kind === 'pet') assert.equal(pet.vx, 0);
  });
}

test('a delayed pointerup at the same position cannot revive a throw', () => {
  const pet = createPet(desk);
  let t = 0;
  const drag = createDrag({ pet, screens: () => screens, origin, now: () => t });
  drag.start(point(82)); t += 12; drag.move(point(42));
  t += STILL_MS + 1; drag.end(point(42));
  assert.equal(pet.vx, 0);
  assert.ok(releaseVelocity([[0, 10, 0], [40, 10, 16], [34, 10, 24]], 25).x < 0);
});

function globals(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    globalThis[key] = value;
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else delete globalThis[key]; });
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
}

test('a lost hello is retried independently of its response, stopping at the first state', t => {
  globals(t, { document: { hidden: false } });
  const messages = [];
  const stop = greet({ post(msg) { messages.push(msg); return new Promise(() => {}); } });
  t.mock.timers.tick(999);
  assert.equal(messages.length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(messages, [{ type: 'hello' }, { type: 'hello' }]);
  stop();
  t.mock.timers.tick(30000);
  assert.equal(messages.length, 2);
});

test('pointer bursts coalesce and replace the sleeping frame timer', t => {
  const frames = [];
  globals(t, { document: { hidden: false }, requestAnimationFrame: fn => frames.push(fn) });
  let draws = 0;
  const wake = frameLoop(() => ++draws === 1 ? 200 : Infinity);
  wake(); wake(); frames.shift()();
  t.mock.timers.tick(100);
  for (let i = 0; i < 200; i++) wake();
  assert.equal(frames.length, 1);
  frames.shift()();
  t.mock.timers.tick(500);
  assert.deepEqual([draws, frames.length], [2, 0]);
});

test('only decoded images replace the visible frame; late and failed loads never blank it', async t => {
  const requests = [], shown = [];
  class Image {
    naturalWidth = 256;
    decode() { const gate = Promise.withResolvers(); requests.push({ img: this, ...gate }); return gate.promise; }
    setAttribute(key, value) { this[key] = value; }
    removeAttribute(key) { delete this[key]; }
    replaceWith(img) { shown.push(img); }
  }
  globals(t, { Image });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const first = new Image();
  const sprites = spriteView(first, { fallback: () => 'mark', standby: () => 'idle', settled() {} });
  sprites.draw(null, 'work');
  assert.equal(first.src, 'mark');
  assert.deepEqual(requests.map(r => r.img.src), ['work', 'idle']);
  requests[1].resolve(); await flush(); sprites.draw(null, 'work');
  assert.equal(shown[0], requests[1].img);
  sprites.draw(null, 'walk');
  requests[0].resolve(); requests[2].reject(new Error('decode failed')); await flush();
  sprites.draw(null, 'walk');
  assert.equal(shown.length, 1);
  sprites.draw(null, 'work');
  assert.equal(shown[1], requests[0].img);
  sprites.draw(null, 'held');
  t.mock.timers.tick(8000); await flush();
  assert.equal(sprites.src, 'work');
  assert.equal(requests[3].img.src, undefined);
  assert.ok(sprites.retry > 0 && sprites.retry <= 1000);
});

test('a second finger cannot move the grab point or throw the character', () => {
  const moves = [];
  const gestures = dragGestures({ start() {}, move(p) { moves.push(p.x); }, end(p) { moves.push(p.cancelled); } }, { addEventListener() {} });
  gestures.start(point(80));
  gestures.move(point(75));
  const other = { ...point(300), event: { pointerId: 2 } };
  gestures.move(other); gestures.end(other);
  assert.deepEqual(moves, [75, true]);
});

test('a slow first movement crossing the threshold is not an instant fling', () => {
  const pet = createPet(desk);
  const drag = createDrag({ pet, screens: () => screens, origin, now: () => 300 });
  drag.start({ ...point(82), event: { timeStamp: 20 } });
  drag.move({ ...point(70), event: { timeStamp: 300 } });
  drag.end({ ...point(70), event: { timeStamp: 301 } });
  assert.equal(pet.vx, 0);
});

test('screen Y can point either way: calibrate on first vertical travel, then ignore the moving window', () => {
  for (const sign of [1, -1]) {
    const tracker = pointerTracker();
    const down = { x: 100, y: 130, screenX: -9900, screenY: -9410 };
    tracker.start(down, origin());
    tracker.move({ ...down, x: 81, screenX: -9919 }, origin());
    const move = { x: 53, y: 100, screenX: -9947, screenY: down.screenY - sign * 30 };
    assert.deepEqual(tracker.move(move, origin()), { x: 653, y: 500 });
    assert.deepEqual(tracker.move({ ...move, y: 260, screenY: down.screenY - sign * 12 }, { x: 500, y: 80 }), { x: 653, y: 518 });
  }
});

test('continuous movement keeps one frame ready and stops after the final follow-up', t => {
  const frames = [];
  globals(t, { document: { hidden: false }, requestAnimationFrame: fn => frames.push(fn) });
  const wake = frameLoop(() => Infinity);
  for (let i = 0; i < 50; i++) {
    wake.motion(); wake.motion();
    assert.equal(frames.length, 1);
    frames.shift()();
    assert.equal(frames.length, 1);
  }
  frames.shift()();
  assert.equal(frames.length, 0);
});

test('native drag owns placement between threshold and release, even with an older place in flight', async () => {
  const requests = [], replies = [];
  const queue = geometryQueue({
    place: r => new Promise(resolve => { requests.push(r); replies.push(resolve); }),
    layout: async () => {},
  });
  const rect = { ...origin(), width: 200, height: 196 };
  const draw = x => queue.show({ ...rect, x }, []);
  draw(600);
  draw(601);
  const resumed = Promise.withResolvers();
  queue.follow({ x: 100, y: 50, width: 200, height: 196 }, resumed.resolve);
  draw(700);
  replies.shift()(rect);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2);
  const { id } = requests[1].drag;
  assert.ok(id);
  replies.shift()({ ...rect, x: 680, drag: id });
  await resumed.promise;
  for (const x of [720, 740, 650, 580]) draw(x);
  assert.equal(requests.length, 2, 'reversing must never post intermediate places');
  const done = Promise.withResolvers();
  queue.release(done.resolve);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests[2], { drag: { end: id } });
  draw(599);
  replies.shift()({ ...rect, x: 550, drag: id });
  assert.equal((await done.promise).x, 550);
  assert.equal(queue.actual.x, 550);
  draw(548);
  assert.equal(requests[3].x, 548);
  replies.shift()(requests[3]);
});

test('unsupported hosts and missed short drags continue with the current page target', async () => {
  for (const declined of [false, true]) {
    const rect = { ...origin(), width: 200, height: 196 };
    const requests = [];
    const queue = geometryQueue({
      async place(request) {
        requests.push(request);
        if (!request.drag) return request;
        if (declined) throw Error('unsupported');
        return rect;
      }, layout: async () => {},
    });
    const ready = Promise.withResolvers();
    queue.follow({ x: 50, y: 75, width: 200, height: 196 }, ready.resolve);
    await ready.promise;
    queue.show(rect, []);
    assert.deepEqual(requests[1], rect);
    queue.release(frame => assert.equal(frame, null));
  }
});

for (const action of ['tap', 'panel gesture', 'drag']) {
  test(`a second ${action} during redraw stays behind the first native end`, async () => {
    const again = action === 'drag';
    const rect = { ...origin(), width: 144, height: 136 };
    const late = Promise.withResolvers(), ending = Promise.withResolvers(), next = Promise.withResolvers();
    const calls = [], landings = [], listeners = {};
    let panel = false;
    const queue = geometryQueue({
      async place({ drag }) {
        if (!drag) { calls.push('place'); return rect; }
        if (drag.end) {
          calls.push('end ' + drag.end);
          if (drag.end === '1') { ending.resolve(); return late.promise; }
          return { ...rect, drag: drag.end, x: 810 };
        }
        calls.push('start ' + drag.id);
        if (drag.id === '2') next.resolve();
        return { ...rect, drag: drag.id };
      },
      layout: async () => {},
    });
    const ready = Promise.withResolvers();
    const gestures = dragGestures({
      queue, wake: ready.resolve, start: () => panel ? null : rect, move() { assert.ok(!panel); },
      end(p, frame) { landings.push(frame?.x); },
    }, { addEventListener(type, fn) { listeners[type] = fn; } });
    const press = () => listeners.pointerdown({ pointerId: 1, button: 0, target: {}, clientX: 60, clientY: 50 });
    press(); gestures.start(point(80)); await ready.promise;
    gestures.end(point(99)); await ending.promise;
    queue.show(rect, []);
    press();
    queue.show({ ...rect, x: 710 }, []);
    if (again) gestures.start(point(83));
    else if (action === 'panel gesture') {
      panel = true;
      gestures.start(point(94)); gestures.move(point(95)); gestures.end(point(96));
    } else listeners.pointerup({ pointerId: 1 });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['start 1', 'end 1'], 'no redraw or new drag can pass the in-flight end');
    assert.deepEqual(landings, [], 'a press alone cannot settle at a guessed position');
    late.resolve({ ...rect, x: 735, drag: '1' });
    if (again) {
      await next.promise;
      gestures.end(point(92));
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(landings, [again ? 810 : 735]);
    assert.equal(queue.actual.x, landings[0]);
    queue.show(rect, []);
    assert.deepEqual(calls, ['start 1', 'end 1', ...(again ? ['start 2', 'end 2'] : []), 'place']);
  });
}

test('a butler drag from the tall panel keeps the local grip and settles on the native screen', () => {
  const boot = startup();
  const other = { x: -1200, y: -200, width: 1200, height: 1000 };
  const home = { x: 0, y: 20, width: 320, height: 600 };
  boot.read([...screens, { visible: other }], home);
  Object.assign(boot.butler, { x: 150, foot: 528, tucked: null });
  const drag = butlerDrag({ boot, origin: () => home });
  const spec = drag.start({ x: 166, y: 408 });
  assert.deepEqual([spec.x, spec.y, spec.width, spec.height], [88, 28, 144, 136]);
  drag.move({ x: 800, y: 60 });
  drag.end({ x: 640, y: 200 }, { x: -600, y: -120, width: 144, height: 136 });
  assert.deepEqual([boot.butler.x, boot.butler.foot, boot.butler.tucked], [-528, 8, null]);
  const again = drag.start({ x: 72, y: 100 }, { x: 72, y: 128 });
  assert.deepEqual([again.x, again.y], [72, 100], 'a stale reported origin cannot change the grip at the next press');
  drag.end({ cancelled: true }, { x: -1208, y: 30, width: 144, height: 136 });
  assert.equal(boot.butler.tucked, 'left');
});

test('native landing wins over a stale DOM endpoint, preserving throws but never throwing on cancel', () => {
  for (const cancelled of [false, true]) {
    const pet = createPet(desk);
    let t = 100;
    const drag = createDrag({ pet, screens: () => screens, origin, now: () => t });
    const spec = drag.start(point(100));
    assert.deepEqual([spec.x, spec.y, spec.width, spec.height], [100, 50, 200, 196]);
    t += 16;
    drag.move(point(130));
    t += 16;
    drag.end(point(140), { x: 420, y: 180, width: 200, height: 196, cancelled });
    assert.deepEqual([pet.x, pet.foot, pet.held], [520, 368, false]);
    assert.ok(cancelled ? pet.vx === 0 : pet.vx > 0);
    pet.ball = true;
    const edge = drag.start(point(32));
    assert.equal(edge.edge, true);
    drag.end(point(40), { x: 1372, y: 333, width: 64, height: 64 });
    assert.deepEqual([pet.ballY, pet.side], [333, 1]);
  }
});
