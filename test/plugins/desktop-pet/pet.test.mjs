// Coda 娘's page (plugins/desktop-pet/view/pet.js) started as the host starts it, on a small stand-in of the host kept in memory: the first read of the
// screens (answered or failed, and what Coda says arriving while it is out) gets her made, the user's hands listened to, `hello` sent and the first
// frame drawn. The page's own modules from Coda (gestures, bridge) are stood in for by ones that only record what the page hands them.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const STAND_INS = new Map([
  ['coda-view://lib/v1/gestures.js', 'export function listenGestures(handlers) { globalThis.petHost.gestures.push(handlers); }'],
  ['coda-view://lib/v1/bridge.js', 'export class Bridge { constructor() { this.handlers = {}; globalThis.petHost.bridge = this; } on(type, fn) { this.handlers[type] = fn; } post(message) { globalThis.petHost.sent.push(message); } }'],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = STAND_INS.get(specifier);
    return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true } : nextResolve(specifier, context);
  },
});

const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
const element = () => ({
  hidden: false, style: {}, attrs: {}, listeners: {}, classList: { toggle() {} },
  getAttribute(key) { return this.attrs[key] ?? null; }, setAttribute(key, value) { this.attrs[key] = String(value); },
  querySelector() { return element(); }, replaceChildren() {}, addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }),
});
let loaded = 0;

// The host in memory: `screens()` answers what the test says when it says so; every place and layout is kept.
function host(t) {
  const elements = new Map(['bubble', 'menu'].map(id => [id, Object.assign(element(), { hidden: true })]));
  const frames = [], log = { gestures: [], sent: [], bridge: null, places: [], layouts: [], frames };
  let answer;
  const screens = new Promise((resolve, reject) => { answer = { resolve, reject }; });
  const coda = {
    platform: 'macos', screens: () => screens, on() {}, close() {}, open: async () => {},
    place: async rect => { log.places.push(rect); return { ...rect }; }, layout: async layout => { log.layouts.push(layout); },
  };
  const globals = {
    petHost: log, window: { coda }, innerWidth: 200, innerHeight: 196, addEventListener() {},
    document: { hidden: false, addEventListener() {}, getElementById: id => elements.get(id) ?? elements.set(id, element()).get(id), createElement: () => element() },
    Image: class { decode() { return new Promise(() => {}); } set src(value) { this.path = value; } },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: fn => frames.push(fn),
  };
  const saved = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  t.after(() => { for (const [key, d] of Object.entries(saved)) if (d) Object.defineProperty(globalThis, key, d); else delete globalThis[key]; });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  return { log, answer, element: id => globals.document.getElementById(id), start: () => import(`../../../plugins/desktop-pet/view/pet.js?boot=${++loaded}`) };
}

for (const [name, reply] of [['answered', a => a.resolve([{ main: true, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 805 } }])],
  ['failed', a => a.reject(new Error('no screens'))]]) {
  test(`the first read of the screens ${name}, with what Coda says arriving while it is out: she is made, the hands are listened to, hello goes and the first frame is drawn`, async t => {
    const { log, answer, element, start } = host(t);
    const page = start();
    await flush();
    log.bridge.handlers.coda({ running: 1, waiting: [] });                       // Coda's news before the screens are known: the loop is woken before it is there
    reply(answer);
    await page;
    assert.equal(log.gestures.length, 1, 'the user\'s hands are listened to');
    assert.deepEqual(Object.keys(log.gestures[0]).sort(), ['drag', 'long', 'tap', 'two']);
    assert.deepEqual(log.sent, [{ type: 'hello' }]);
    assert.equal(log.frames.length, 1, 'the first frame is asked for');
    log.frames.shift()(performance.now());
    await flush();
    assert.equal(log.places.length, 1, 'the first frame places the window');
    const desk = name === 'answered' ? { x: 0, y: 25, width: 1440, height: 805 } : { x: 0, y: 0, width: 1440, height: 900 };
    assert.equal(log.places[0].y + log.places[0].height - 8, desk.y + desk.height, 'she stands on the desk of the screen read (or the fallback one)');
    assert.ok(log.layouts.at(-1).surfaces.some(s => s.id === 'pet'), 'where the page takes clicks: over her');
    assert.match(element('sprite').getAttribute('src'), /^data:image\/svg/, 'the loading mark needs no external image');
  });
}
