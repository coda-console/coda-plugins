// 桌面宠物和空间管家各自打包。两个 view/float.js 是同一份，scripts/check-plugins.mjs 校验。
/** 页面里的点 `p` 在屏幕上的位置：只用宿主确认过的实际窗口原点（`origin`）加页面内坐标，不读 WebKit 的屏幕坐标（它与宿主的 Y 基准不同）。 */
export const pointerOf = (origin, p) => ({ x: origin.x + p.x, y: origin.y + p.y });

/** 宿主回传的窗口矩形是否完整可用。 */
export const isRect = rect => Boolean(rect) && ['x', 'y', 'width', 'height'].every(k => Number.isFinite(rect[k]));

export const MAX_DRAG_STEP = 400;                 // 拖动里相邻两次事件的屏幕增量超过这么远就不信增量，回到窗口原点加页内坐标
/**
 * 拖动指针在宿主屏幕坐标里的位置，与窗口异步移动无关：按下时用宿主确认的窗口原点 `origin` 算出锚点（`pointerOf(origin, p)`），并记下 WebKit 的屏幕坐标；
 * 之后每次取「锚点 + 屏幕坐标增量」，窗口跟着角色挪、`place` 回包晚到都不影响。事件没有有效的 `screenX/screenY`、或单步增量超出 MAX_DRAG_STEP 时，
 * 退回 `pointerOf(origin, p)` 并以它重新定锚。
 */
export function pointerTracker() {
  let host = null, screen = null, last = null, axis = 0;
  const screenOf = p => Number.isFinite(p?.screenX) && Number.isFinite(p?.screenY) ? { x: p.screenX, y: p.screenY } : null;
  return {
    start(p, origin) { axis = 0; host = last = pointerOf(origin, p); screen = screenOf(p); return host; },
    move(p, origin) {
      const s = screenOf(p);
      if (host && screen && s) {
        // WebKit 的 screenY 可能向上增加。第一次纵移还没有带动窗口，按页内位移校准一次；
        // 后面即使浮窗回包滞后、跨屏或换向，都沿用这个方向，只取屏幕增量。
        const dy = s.y - screen.y;
        if (!axis && dy) {
          const local = origin.y + p.y - host.y;
          axis = local * dy < 0 && Math.abs(local + dy) <= 1 ? -1 : 1;
        }
        const next = { x: host.x + s.x - screen.x, y: host.y + axis * dy };
        if (!last || Math.hypot(next.x - last.x, next.y - last.y) <= MAX_DRAG_STEP) return last = next;
      }
      host = last = pointerOf(origin, p); screen = s;
      return host;
    },
    stop() { host = screen = last = null; },
  };
}

export const RETRY_FIRST = 1000, RETRY_MAX = 30000, LAYOUT_RETRY = 250;
/** 同一张帧图第 `failures` 次失败后要隔多久才重试：1 秒起、翻倍、至多 30 秒。 */
export const retryAfter = failures => Math.min(RETRY_MAX, RETRY_FIRST * 2 ** (failures - 1));

/**
 * 页面上那张 `<img>` 显示什么：只显示有效图。`load(path)` 预载一张帧图（返回 Promise，失败就拒绝），`show(src)` 把 `<img>` 的 src 换掉，`now()` 是毫秒时钟。
 * 每帧 `draw(character, path)`：路径已预载好就显示它；没好就继续显示上一张显示成功的帧，一张也没有就是占位；没在加载、也没到退避时间的才发起预载，
 * 角色还不知道（配置没到）时 `path` 是 null：只显示占位，什么都不预载；每次预载落定（成功或失败）调 `settled()`，还没有帧循环的启动期间靠它把刚就绪的图换上去，
 * 失败的隔 `retryAfter` 再试（重试成功后下一帧自然切回真实角色）。`<img>` 自己的 load 事件报 `shown(src)`（记住这张成功的帧），
 * error 事件报 `error(src)`（这条路径当作失败，退回上一张成功的帧或占位）。`src` 是此刻 `<img>` 显示的那张。
 */
export function spriteLoader({ load, show, now, settled = () => {}, fallback, standby }) {
  const ready = new Set(), loading = new Set(), failures = new Map();
  let good = null, current = null, character = null;
  const set = src => { if (src !== current) { current = src; show(src); } };
  const fail = path => { loading.delete(path); ready.delete(path); failures.set(path, { count: (failures.get(path)?.count ?? 0) + 1, at: now() }); };
  return {
    get src() { return current; },
    get retry() { return Math.min(Infinity, ...[...failures.values()].map(f => f.at + retryAfter(f.count) - now()).filter(wait => wait > 0)); },   // 离最近一次还没到点的重试多久（毫秒，没有是 Infinity；到点的由那一帧的 draw 重试）
    preload(path) {
      const failed = failures.get(path);
      if (path && !ready.has(path) && !loading.has(path) && (!failed || now() >= failed.at + retryAfter(failed.count))) {
        loading.add(path);
        load(path).then(() => { loading.delete(path); failures.delete(path); ready.add(path); settled(); }, () => { fail(path); settled(); });
      }
    },
    draw(who, path) {
      character = who;
      this.preload(path);
      const spare = !good && path && !ready.has(path) && standby?.(who, path, failures.has(path));
      if (spare) this.preload(spare);
      set(ready.has(path) ? path : good ?? (ready.has(spare) ? spare : fallback(who)));
    },
    shown(src) { if (src === current && ready.has(src)) good = src; },
    error(src) {
      if (src !== current || !ready.has(src)) return;
      fail(src);
      if (good === src) good = null;
      current = null;
      set(good ?? fallback(character));
    },
  };
}

// 一个在飞的窗口请求，只保留最新目标。命中区域按已画的画面独立去重；失败退避，完成后按需唤醒。
export function windowQueue({ place, layout, fits = () => true, onPlaced = () => {}, now: clock = () => performance.now(), onLayoutRetry = () => {} }) {
  let keyOfLatest = null, actual = null, maybe = null, latest = null, confirmed = null, placed = null, laid = null, laidFailures = 0, failedKey = null, retryAt = 0;
  let previousSurfaces, previousKey;
  let following = null, serial = 0;
  // 与普通 place 串行。等已经发出的那一次，丢掉它后面排队的旧目标；接管期间只提交命中区域。
  // 旧宿主把只有 drag 的请求当作读窗口，回包不带 id 时恢复页面跟随。
  const command = async drag => {
    try { return await place({ drag }); } catch { return null; }
  };
  function follow(spec, wake) {
    wanted = false;
    const session = following = { id: String(++serial) };
    idle = idle.then(async () => {
      if (following !== session || session.finish) return;
      const got = await command({ ...spec, id: session.id });
      session.accepted = isRect(got) && got.drag === session.id;
      if (following !== session) return;
      if (session.accepted) actual = got;
      else if (!session.finish) following = null;
      placed = confirmed = null;
      wake();
    });
  }
  function release(finish) {
    const session = following;
    if (!session) return finish(null);
    session.finish = finish;
    idle = idle.then(async () => {
      const got = session.accepted ? await command({ end: session.id }) : null;
      if (following !== session) return;
      following = placed = confirmed = null;
      const valid = isRect(got) && got.drag === session.id;
      if (valid) actual = got;
      finish(valid ? got : null);
    });
  }
  // 又按下时不能让上一手迟到的回包改写新手势。
  function flush() {
    const finish = following?.finish;
    if (!finish) return;
    following = placed = confirmed = null;
    finish(null);
  }
  let wanted = false, busy = false, restoring = false, idle = Promise.resolve(), refused = null, refusals = 0, placeAt = 0;
  const backoff = () => latest !== null && refused === keyOfLatest && clock() < placeAt;   // 最新目标刚被拒绝过、还在退避期内
  const final = () => !maybe && actual && placed === keyOfLatest && fits(actual);
  const drain = async () => {
    busy = true;
    while (wanted) {
      wanted = false;
      const g = latest, key = keyOfLatest;
      try {
        if (key !== placed && !restoring) {
          maybe = g.rect;
          const got = await place(maybe);
          if (!isRect(got)) throw new Error('place 没有回传实际窗口');
          actual = got; maybe = null; placed = key; confirmed = g; refused = null; refusals = 0;
        }
      } catch {
        maybe = null; if (keyOfLatest === key) wanted = false;
        refusals = refused === key ? refusals + 1 : 1; refused = key;
        const delay = Math.min(RETRY_MAX, LAYOUT_RETRY * 2 ** (refusals - 1));
        placeAt = clock() + delay; onLayoutRetry(delay);
      }
    }
    busy = false;
    onPlaced();
  };
  return {
    follow, release, flush,
    get actual() { return actual; },
    get idle() { return idle; },
    // 命中区域没交上去（宿主拒绝）后，离可以重试还有多久（毫秒，没有失败是 Infinity）：退避期内同内容的 applied 不再提交，到点的下一帧 applied 重新提交。
    get layoutRetry() { return laid === null && failedKey !== null ? Math.max(0, retryAt - clock()) : Infinity; },
    // 离下一次可以重试（命中区域或被拒绝的 place）还有多久（毫秒，没有是 Infinity）。
    get retry() { return Math.min(this.layoutRetry, backoff() ? placeAt - clock() : Infinity); },
    // 还有提交在飞、要重试，或视口还没跟上：页面还要画；place 被拒绝后的退避期内不算（等 onLayoutRetry 或 retry 到点再画）。
    get pending() { return wanted || busy || (!backoff() && (restoring || (latest !== null && !final()))); },
    /** 用户动了手：被拒绝的 place 不等退避，下一帧就重试。 */
    nudge() { placeAt = 0; },
    // 宿主上报了窗口此刻的位置（screens 事件的 frame）：没有提交在飞时，与已知的实际窗口不同就以它为准，并让下一帧按它重新提交目标（宿主纠正过、或窗口被挪了）。
    absorb(rect) {
      if (!isRect(rect) || busy || maybe) return;
      if (!actual || ['x', 'y', 'width', 'height'].some(k => actual[k] !== rect[k])) { actual = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }; placed = null; }
    },
    target(g) {
      latest = g; keyOfLatest = JSON.stringify(g.rect);
      restoring = backoff();     // 目标变了就不恢复旧摆位，当帧提交新目标
      return { actual, maybe, confirmed, restoring, final: final() };
    },
    apply(surfaces) {
      // 页面可复用未变的命中区数组，已提交的数组与矩形保持只读。
      if (surfaces !== previousSurfaces) {
        previousSurfaces = surfaces;
        previousKey = JSON.stringify(surfaces);
      }
      const key = previousKey;
      if (key !== laid && !(key === failedKey && clock() < retryAt)) {              // 同一份命中区域刚被拒绝过：退避期内不再提交（内容变了照常提交）
        laid = key;
        layout({ surfaces }).then(() => { if (laid === key) laidFailures = 0; if (key === failedKey) failedKey = null; }, () => {
          if (laid !== key) return;
          laid = null; failedKey = key; laidFailures++;
          const delay = Math.min(RETRY_MAX, LAYOUT_RETRY * 2 ** (laidFailures - 1));
          retryAt = clock() + delay;
          onLayoutRetry(delay);                                                    // 页面可能已经睡着：由它按 delay 单次唤醒
        });
      }
      if (following || restoring || (!busy && placed === keyOfLatest)) return;
      wanted = true;
      if (!busy) idle = drain();
    },
  };
}

// 首张图还没到或资源不可用时的本地爪印，不依赖第二次资源加载。轮廓也用于计算探头深度。
export const PLACEHOLDER = { x: 26, y: 30, width: 76, height: 86, radius: 34 };
export function paw(hue = 210) {
  const { x, y, width, height, radius } = PLACEHOLDER;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
    <ellipse cx="64" cy="118" rx="30" ry="6" fill="#000" opacity=".12"/>
    <rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${radius}" fill="hsl(${hue} 56% 58%)"/>
    <g fill="white"><ellipse cx="44" cy="68" rx="5" ry="7"/><ellipse cx="56" cy="58" rx="6" ry="8"/>
    <ellipse cx="72" cy="58" rx="6" ry="8"/><ellipse cx="84" cy="68" rx="5" ry="7"/>
    <path d="M64 70C54 70 41 90 54 92Q64 89 74 92C87 90 74 70 64 70"/></g></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

// 直接展示解码好的那一个元素。换 src 会让 WebKit 再走一遍资源请求，慢加载时会闪空帧。
export function spriteView(element, { fallback, standby, settled }) {
  const images = new Map();
  let visible = element;
  const frames = spriteLoader({
    now: () => performance.now(), fallback, standby, settled,
    load: path => new Promise((resolve, reject) => {
      const img = new Image();
      const timeout = setTimeout(() => {
        img.removeAttribute('src');
        reject(new Error(path));
      }, 8000);
      img.src = path;
      img.decode().then(() => {
        clearTimeout(timeout);
        if (!img.naturalWidth) return reject(new Error(path));
        images.set(path, img);
        resolve();
      }, error => { clearTimeout(timeout); reject(error); });
    }),
    show(path) {
      const img = images.get(path);
      if (!img) { visible.onerror = null; visible.setAttribute('src', path); return; }
      img.id = visible.id;
      img.alt = '';
      img.onerror = () => {
        if (visible !== img) return;
        images.delete(path);
        frames.error(path);
        settled();
      };
      visible.replaceWith(img);
      visible = img;
      frames.shown(path);
    },
  });
  return frames;
}

// 首次状态可能在浮窗重开、插件还没准备好时丢失。只重发幂等的 hello，收到状态立刻停。
export function greet(bridge) {
  let timer, attempts = 0;
  function send() {
    timer = setTimeout(send, retryAfter(++attempts));
    if (attempts === 1 || !document.hidden) bridge.post({ type: 'hello' });
  }
  send();
  return () => clearTimeout(timer);
}

// 标准库跨过阈值才回调 start。保留按下的点，第一段移动也要算，并让窗口移出指针后仍能收到松手。
export function dragGestures(drag, target = document) {
  let press = null, active = null;
  target.addEventListener('pointerdown', e => {
    if (e.button === 0 && e.isPrimary !== false) drag.queue?.flush();
    if (active !== null || e.button !== 0 || e.isPrimary === false || e.target.closest?.('button, textarea, input')) return;
    press = { x: e.clientX, y: e.clientY, screenX: e.screenX, screenY: e.screenY, event: e };
    if (e.isTrusted && e.pointerType === 'mouse') {
      try { e.target.setPointerCapture(e.pointerId); } catch { /* 松手可能已经到达宿主 */ }
    }
  }, true);
  const clear = e => {
    if (e.pointerId !== press?.event.pointerId) return;
    press = null;
  };
  target.addEventListener('pointerup', clear);
  target.addEventListener('pointercancel', clear);
  return {
    start(p) {
      active = p.event?.pointerId;
      const down = press && press.event.pointerId === active ? press : p;
      const spec = drag.start(down);
      if (spec && drag.queue) drag.queue.follow(spec, drag.wake);
      if (down !== p) drag.move(p);
    },
    // 标准库在最后一指抬起时才结束。第二指不能改变第一指的抓取点或把它抛出去。
    move(p) { if (p.event?.pointerId === active) drag.move(p); },
    end(p) {
      const same = p.event?.pointerId === active;
      active = press = null;
      const up = same ? p : { cancelled: true };
      const finish = frame => drag.end(up, frame);
      if (drag.queue) drag.queue.release(finish);
      else finish(null);
    },
  };
}

// 每个浮窗最多一个动画回调或一个定时器；没有变化时等输入、资源、宿主回包唤醒。
export function frameLoop(draw) {
  let raf = 0, timer = 0, moving = false;
  function wake() {
    if (raf) return;
    clearTimeout(timer);
    raf = requestAnimationFrame(run);
  }
  function run() {
    raf = 0;
    const follow = moving;
    moving = false;
    const wait = draw();
    if (raf || document.hidden) return;
    if (follow || wait === 0) wake();
    else if (wait < Infinity) timer = setTimeout(wake, wait);
  }
  // 连续拖动时提前排下一帧，避免每次 move 都拆掉休眠计时再等一次屏幕刷新。停下后只多画一帧。
  wake.motion = () => { moving = true; wake(); };
  return wake;
}
