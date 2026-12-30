// 测试共用的时刻、公钥与可控时钟：时钟由测试推进，不睡眠。
export const SESSION = 'coda/session@1';
export const START = 1_800_000_000_000;
export const author = digit => `ed25519:${digit.repeat(64)}`;

export function manualClock(start = START) {
  let now = start, next = 0;
  const timers = new Map();
  const clock = {
    timers,
    // `script`：接下来几次读时钟依次给出的时刻（读一次走到那里），读完照常。
    script: [],
    now() { if (clock.script.length) now = clock.script.shift(); return now; },
    setTimer(fn, ms) { const id = ++next; timers.set(id, { fn, ms, at: now + ms }); return id; },
    clearTimer(id) { timers.delete(id); },
    // 推进时间，到点的定时器依次跑完（它们是 async 的）。
    // 只走时间，不跑定时器（模拟异步写挂起期间时间流逝）。
    pass(ms) { now += ms; },
    async advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now && timers.delete(id)) await timer.fn();
    },
  };
  return clock;
}
