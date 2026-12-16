// Preloaded into a process whose timers are to run 1000 times faster: a second of waiting is a thousand seconds to them.
const faster = schedule => (callback, ms, ...args) => schedule(callback, Math.ceil((ms ?? 0) / 1000), ...args);
globalThis.setTimeout = faster(globalThis.setTimeout);
globalThis.setInterval = faster(globalThis.setInterval);
