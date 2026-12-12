// 空间管家浮窗的纯规则：脚底锚点的几何、选屏、拖到边缘的探头、姿态与弹簧、命中区域、轻点与草稿参数、待签数的显示、角色帧路径与帧图的加载、串行的几何提交与页面摆位、启动期间的屏幕列表与手势。
// 零 DOM、零真实时钟：view/butler.js 画它、把用户的操作交给它。屏幕坐标 y 向下；`visible` 是当前屏幕的可见区 `{ x, y, width, height }`。

export const SIZE = 128, PAD = 8, REVEAL = 32, TUCK_AT = 40, SAFE = 48;
export const BUBBLE_W = 280, CARET = 8, MIN_BUBBLE = 72, MAX_SURFACES = 8;
export const CHAR_H = SIZE + PAD;                   // 角色所占窗口高度：角色框加脚下的 PAD
export const DOCK_BELOW = 64;                       // 贴边窗口在脚底以下留的高度：歪着的角色框下角也在窗口里（到屏幕底边为止）
export const SETTINGS_HINT = '前往 Coda → 设置 → 插件 → 空间管家';

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

// MARK: 角色帧

export const CHARACTERS = ['pina', 'miyu', 'codi', 'lumi'];
export const STATES = ['idle', 'working', 'waiting', 'wave'];
export const FRAMES = { idle: 1, working: 2, waiting: 2, wave: 2 };
export const PERIOD = 12;

/** 帧图的路径：view/sprites/<角色>/<状态>-<序号>.webp；`tick` 是第几帧（每 PERIOD 帧换一张）。 */
export function spriteFrame(character, state, tick = 0) {
  const who = CHARACTERS.includes(character) ? character : 'pina', what = STATES.includes(state) ? state : 'idle';
  return `sprites/${who}/${what}-${Math.floor(tick / PERIOD) % FRAMES[what] + 1}.webp`;
}

/** 此刻的动作：挥手（刚轻点过）最先，等你比在跑优先。 */
export const spriteState = ({ waving = false, waiting = false, working = false }) => waving ? 'wave' : waiting ? 'waiting' : working ? 'working' : 'idle';

// MARK: 帧图的加载

/** 占位图形（128×128 的圆角身体）：帧图没加载好、加载失败或显示出错时顶上，它在 viewBox 里的位置也决定首帧窄窗口露出哪一截。 */
export const PLACEHOLDER = { x: 26, y: 30, width: 76, height: 86, radius: 34 };
export const placeholder = character => {
  const { x, y, width, height, radius } = PLACEHOLDER, hue = 200 + CHARACTERS.indexOf(character) * 50;
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><ellipse cx="64" cy="118" rx="30" ry="6" fill="#000" opacity=".12"/><rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${radius}" fill="hsl(${hue} 70% 72%)"/><circle cx="50" cy="70" r="5" fill="#1d1d1f"/><circle cx="78" cy="70" r="5" fill="#1d1d1f"/><path d="M54 88q10 8 20 0" stroke="#1d1d1f" stroke-width="3" fill="none" stroke-linecap="round"/></svg>`)}`;
};
export const isPlaceholder = src => src.startsWith('data:');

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
export function spriteLoader({ load, show, now, settled = () => {} }) {
  const ready = new Set(), loading = new Set(), failures = new Map();
  let good = null, current = null, character = CHARACTERS[0];
  const set = src => { if (src !== current) { current = src; show(src); } };
  const fail = path => { loading.delete(path); ready.delete(path); failures.set(path, { count: (failures.get(path)?.count ?? 0) + 1, at: now() }); };
  return {
    get src() { return current; },
    get retry() { return Math.min(Infinity, ...[...failures.values()].map(f => f.at + retryAfter(f.count) - now()).filter(wait => wait > 0)); },   // 离最近一次还没到点的重试多久（毫秒，没有是 Infinity；到点的由那一帧的 draw 重试）
    draw(who, path) {
      character = who;
      const failed = failures.get(path);
      if (path && !ready.has(path) && !loading.has(path) && (!failed || now() >= failed.at + retryAfter(failed.count))) {
        loading.add(path);
        load(path).then(() => { loading.delete(path); failures.delete(path); ready.add(path); settled(); }, () => { fail(path); settled(); });
      }
      set(path && ready.has(path) ? path : good ?? placeholder(who));
    },
    shown(src) { if (src === current && !isPlaceholder(src)) good = src; },
    error(src) {
      if (src !== current || isPlaceholder(src)) return;
      fail(src);
      if (good === src) good = null;
      current = null;
      set(good ?? placeholder(character));
    },
  };
}

// MARK: 位置与贴边

const bounds = visible => ({ left: visible.x + SIZE / 2, right: visible.x + visible.width - SIZE / 2, top: visible.y + SIZE, bottom: visible.y + visible.height - PAD });

export const MIN_REVEAL_FILL = 0.3;               // 首帧窄窗口里露出的那一条，不透明像素（alpha ≥ 128）至少占这么多
/** 宿主保留着旧版半藏的窄窗口（REVEAL 宽）时，首帧露出素材（CSS 128×128）里的哪一截：从第 `left`（贴左）或 `right`（贴右）列起的 REVEAL 列。数据由 scripts/space-butler-strips.mjs 按素材算出，assets.test.mjs 校验。 */
export const STRIPS = {
  pina: { left: 71, right: 22 },
  miyu: { left: 77, right: 20 },
  codi: { left: 69, right: 27 },
  lumi: { left: 76, right: 20 },
};
const PLACEHOLDER_STRIP = { left: PLACEHOLDER.x + PLACEHOLDER.width - REVEAL, right: PLACEHOLDER.x };
/** 此刻显示的那张图（帧图路径或占位）对应的露出位置：按图里的角色，不按想要的角色（新帧没就绪时显示的可能是上一个角色的帧）。 */
export const stripOf = src => STRIPS[/^sprites\/(\w+)\//.exec(src)?.[1]] ?? PLACEHOLDER_STRIP;

// MARK: 探头与姿态

// 贴边时身子在屏幕外，以脚底（角色框底边中点）为轴往屏幕里歪 PEEK_ANGLE 度，贴边窗口那条贴着屏幕边的边把身子挡住，只露出半个脑袋。
// 平时两条很慢的正弦叠成轻微摆动；偶尔多歪 LEAN_ANGLE 再缩回；偶尔整个躲回 DUCK_ANGLE 再探出来，每个小动作都是缓入、停住、缓出的包络。
export const PEEK_ANGLE = 60, DUCK_ANGLE = 36, LEAN_ANGLE = 5;
export const SWAY = [{ amplitude: 1.6, period: 900, phase: 0 }, { amplitude: 0.8, period: 1700, phase: 1 }];
export const LEAN_MS = 1400, DUCK_MS = 1800;                                     // 一次多歪、一次躲回的时长
export const LEAN_GAP = 2500, LEAN_SPREAD = 5000, DUCK_GAP = 9000, DUCK_SPREAD = 12000;   // 上一次结束后隔多久再来：GAP 加 0…SPREAD 的随机
export const MAX_PEEK_ANGLE = PEEK_ANGLE + SWAY.reduce((sum, s) => sum + s.amplitude, 0) + LEAN_ANGLE;
export const PEEK_LIMIT = MAX_PEEK_ANGLE + 1;      // 探头深度按 0…这个角度算：盖住摆动、多歪与弹簧的一点过冲
export const HEAD_SHARE = 0.45;                    // 头部区域：每帧不透明外框自上而下这么多的行
export const PEEK_SLACK = 0.5;                     // 探头深度多留的点数：弹簧收尾时离目标差一点也只露出头部
export const MIN_PEEK_PIXELS = 900;                // 探头（不躲回时）屏幕里至少露出这么多平方点的角色像素，认得出脑袋和眼睛
export const PEEK_NEAR = 64;                       // 探头时屏幕里的角色像素离所贴的屏幕边不超过这么远
export const PEEK_HIT = { width: 44, height: 56, up: 76 };   // 探头时能点的区域：贴着屏幕边，从脚底往上 up 点起、高 height
/** 探头深度（CSS 点，角色框 SIZE）：脚底（旋转轴）在屏幕外多远才只露出头部。数据由 scripts/space-butler-strips.mjs 按素材算出，assets.test.mjs 校验。 */
export const PEEKS = { pina: 82, miyu: 86, codi: 79, lumi: 79 };
export const PLACEHOLDER_PEEK = 70;
/** 此刻显示的那张图对应的探头深度（同 stripOf：按图里的角色）。 */
export const peekOf = src => PEEKS[/^sprites\/(\w+)\//.exec(src)?.[1]] ?? PLACEHOLDER_PEEK;

/** 0→1→0 的平滑包络：从 `start` 起的 `duration` 毫秒里先缓入（前 30%）、停住、再缓出（后 30%）。 */
export function bump(now, start, duration) {
  const t = (now - start) / duration;
  if (!(t > 0 && t < 1)) return 0;
  const k = t < 0.3 ? t / 0.3 : t > 0.7 ? (1 - t) / 0.3 : 1;
  return k * k * (3 - 2 * k);
}

/**
 * 小动作的时间表 `{ lean, duck }`（下一次多歪、躲回的开始时刻，毫秒）：没有就按 `now` 排第一次；某个小动作结束了就排下一次。
 * `random()` 是调用方给的随机源（页面用 Math.random，测试可以固定）；没到要排的时候原样返回同一个对象。
 */
export function fidgets(schedule, now, random) {
  if (!schedule) return { lean: now + LEAN_GAP + random() * LEAN_SPREAD, duck: now + DUCK_GAP + random() * DUCK_SPREAD };
  let { lean, duck } = schedule;
  if (now >= lean + LEAN_MS) lean = now + LEAN_GAP + random() * LEAN_SPREAD;
  if (now >= duck + DUCK_MS) duck = now + DUCK_GAP + random() * DUCK_SPREAD;
  return lean === schedule.lean && duck === schedule.duck ? schedule : { lean, duck };
}

/** 探头此刻往屏幕里歪多少度：摆动加多歪减躲回；减少动态效果时就是 PEEK_ANGLE，没有小动作。 */
export function peekAngle(now, schedule, reduced = false) {
  if (reduced) return PEEK_ANGLE;
  const sway = SWAY.reduce((sum, { amplitude, period, phase }) => sum + amplitude * Math.sin(now / period + phase), 0);
  return PEEK_ANGLE + sway + LEAN_ANGLE * bump(now, schedule.lean, LEAN_MS) - (PEEK_ANGLE - DUCK_ANGLE) * bump(now, schedule.duck, DUCK_MS);
}

/**
 * 姿态（屏幕坐标）：`x`、`y` 是脚底中心，`a` 是 CSS rotate 的度数（绕脚底，顺时针为正），`m` 是水平镜像（1 原样，-1 镜像，先镜像再旋转），
 * `vx`、`vy`、`va` 是弹簧的速度。目标姿态：站着就是角色的脚底、立直、朝向不变（`mirror`）；
 * 贴右边是脚底在屏幕右边外 `depth`、往左歪；贴左边水平镜像、脚底在左边外 `depth`、往右歪。
 */
export function poseTarget(butler, visible, { now, depth, schedule, reduced = false, mirror = 1 }) {
  if (!butler.tucked) return { x: butler.x, y: butler.foot, a: 0, m: mirror };
  const right = butler.tucked === 'right', angle = peekAngle(now, schedule, reduced);
  return { x: right ? visible.x + visible.width + depth : visible.x - depth, y: butler.foot, a: right ? -angle : angle, m: right ? 1 : -1 };
}

/** 停在某个姿态上（速度为零）。 */
export const rest = pose => ({ x: pose.x, y: pose.y, a: pose.a, m: pose.m, vx: 0, vy: 0, va: 0 });

export const SPRING = 170, DAMPING = 0.82, MAX_DT = 1 / 30, SETTLED = 0.01;
/**
 * 弹簧积分一步：当前姿态 `pose` 往 `target` 追 `dt` 秒（至多 MAX_DT，卡顿之后不会一步飞过去）。镜像直接取目标的。
 * `holding`（正在拖）时位置跟手（直接取目标的位置），只有角度用弹簧扶正；`reduced`（减少动态效果）时直接到位、不弹；某一维离目标与静止都差不到 SETTLED 时那一维直接停在目标上。
 */
export function stepPose(pose, target, dt, { reduced = false, holding = false } = {}) {
  if (reduced) return rest(target);
  const t = Math.min(MAX_DT, Math.max(0, dt)), damping = 2 * Math.sqrt(SPRING) * DAMPING, next = { m: target.m };
  for (const [p, v] of [['x', 'vx'], ['y', 'vy'], ['a', 'va']]) {
    // 拖着时位置跟手；哪一维离目标与静止都差不到 SETTLED 就停在目标上（静止后摆位与命中区域不再变）
    if ((holding && p !== 'a') || (Math.abs(target[p] - pose[p]) < SETTLED && Math.abs(pose[v]) < SETTLED)) { next[p] = target[p]; next[v] = 0; continue; }
    next[v] = pose[v] + ((target[p] - pose[p]) * SPRING - pose[v] * damping) * t;
    next[p] = pose[p] + next[v] * t;
  }
  return next;
}

/** 姿态下角色框（SIZE×SIZE、绕脚底转过 `a` 度）在同一坐标系里的外接矩形 `{ left, right, top, bottom }`；镜像不改变它。 */
export function boxOf({ x, y, a }) {
  const t = a * Math.PI / 180, c = Math.cos(t), s = Math.sin(t), xs = [], ys = [];
  for (const u of [-SIZE / 2, SIZE / 2]) for (const h of [-SIZE, 0]) { xs.push(x + u * c - h * s); ys.push(y + u * s + h * c); }
  return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}

/**
 * 角色的位置：`x` 是脚底中心，`foot` 是脚底的 y，`tucked` 是贴边探头的那一边（null 为站着）。iPhone 一开始探头在右边。
 * `near`（窗口此刻的锚点，见 standOf）有就站在 `visible` 里离它最近的地方（它带 `tucked` 就是那一侧的探头），没有就站在右下。
 */
export function createButler(visible, { phone = false, near = null } = {}) {
  const at = bounds(visible);
  if (phone) return { x: at.right, foot: Math.round(visible.y + visible.height * 0.7), tucked: 'right' };
  return near ? { x: clamp(near.x, at.left, at.right), foot: clamp(near.foot, at.top, at.bottom), tucked: near.tucked ?? null } : { x: at.right - 24, foot: at.bottom, tucked: null };
}

/** 可见区变了（横竖屏、换屏）：脚底的位置夹回新的范围，探头与否不变。 */
export function fit(butler, visible) {
  const at = bounds(visible);
  butler.x = clamp(butler.x, at.left, at.right);
  butler.foot = clamp(butler.foot, at.top, at.bottom);
  return butler;
}

/** 松手：夹进可见区；箱子离左右边不到 TUCK_AT 就贴到那一边探头。 */
export function settle(butler, visible) {
  const at = bounds(visible);
  butler.x = clamp(butler.x, at.left, at.right);
  butler.foot = clamp(butler.foot, at.top, at.bottom);
  const gapLeft = butler.x - SIZE / 2 - visible.x, gapRight = visible.x + visible.width - butler.x - SIZE / 2;
  butler.tucked = gapLeft < TUCK_AT ? 'left' : gapRight < TUCK_AT ? 'right' : null;
  return butler;
}

/**
 * 拖着走：脚底跟着指针，夹在装得下所有 `screens`（与所在屏 `visible`）可见区的那一个外包盒里：单屏就是这块屏的可见区；多屏不论对齐、Dock 错位还是上下错开，
 * 角色都随指针一点一点跨过每条屏缝与拐角，只在外包盒的边上夹住；松手时 settle 再按落点那块屏整个收进屏内。
 */
export function carry(butler, hold, point, visible, screens = []) {
  const all = [visible, ...screens.map(s => s.visible)].map(bounds);
  butler.x = clamp(point.x - hold.dx, Math.min(...all.map(b => b.left)), Math.max(...all.map(b => b.right)));
  butler.foot = clamp(point.y - hold.dy, Math.min(...all.map(b => b.top)), Math.max(...all.map(b => b.bottom)));
  return butler;
}

/** 收起到边缘（菜单项）：贴当前所在半区的那一边。 */
export function tuck(butler, visible) {
  butler.tucked = butler.x > visible.x + visible.width / 2 ? 'right' : 'left';
  butler.foot = clamp(butler.foot, visible.y + SIZE, visible.y + visible.height - PAD);
  return butler;
}

/** 轻点露出的部分：探出来，回到离边 SAFE 的安全位置。 */
export function untuck(butler, visible) {
  if (!butler.tucked) return butler;
  butler.x = butler.tucked === 'left' ? visible.x + SAFE + SIZE / 2 : visible.x + visible.width - SAFE - SIZE / 2;
  butler.tucked = null;
  return butler;
}

// MARK: 选屏

export const FALLBACK_VISIBLE = { x: 0, y: 0, width: 1440, height: 900 };
const inside = (v, x, y) => x >= v.x && x < v.x + v.width && y >= v.y && y < v.y + v.height;
const overlap = (a, b) => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
const distance = (v, x, y) => Math.hypot(Math.max(v.x - x, 0, x - v.x - v.width), Math.max(v.y - y, 0, y - v.y - v.height));

/**
 * 角色所在的屏（二维）：角色框中心落在哪块屏的可见区就选哪块；不在任何屏上则选重叠面积最大的；一块也不重叠就选离得最近的。
 * 还没有角色（刚启动）时选主屏；没有屏幕列表用 FALLBACK_VISIBLE（只用于没有屏幕列表时的排版宽度，角色要等拿到非空屏幕列表才创建（见 startup），不按它提交窗口）。返回那块屏的可见区。
 */
export function pickVisible(screens, butler) {
  if (!screens.length) return FALLBACK_VISIBLE;
  if (!butler) return (screens.find(s => s.main) ?? screens[0]).visible;
  const all = screens.map(s => s.visible), cx = butler.x, cy = butler.foot - SIZE / 2, box = { x: butler.x - SIZE / 2, y: butler.foot - SIZE, width: SIZE, height: SIZE };
  const best = (list, score) => list.reduce((a, b) => (score(b) > score(a) ? b : a));
  return all.find(v => inside(v, cx, cy)) ?? (all.some(v => overlap(v, box) > 0) ? best(all, v => overlap(v, box)) : best(all, v => -distance(v, cx, cy)));
}

/** 宿主窗口的矩形粗略对应的角色锚点：水平中心，脚底在窗底往上 PAD。只用来选屏（两种窗口的这一点都在同一块屏里）；还原站位用 standOf。 */
export const anchorOf = rect => ({ x: rect.x + rect.width / 2, foot: rect.y + rect.height - PAD });

/** 首次放置的屏：宿主窗口（`rect`）此刻在哪块屏就选哪块（同 pickVisible 的二维规矩）；读不到窗口（null）就是主屏。 */
export const firstScreen = (rect, screens) => pickVisible(screens, rect && anchorOf(rect));

/** 拖动中与松手时角色所在的屏：先用指针减去抓取偏移 `grab`（`{ dx, dy }`）算出候选的脚底位置，再按它选屏，指针移到另一块屏上角色就跟着去。 */
export const dragTarget = (pointer, grab, screens) => pickVisible(screens, { x: pointer.x - grab.dx, foot: pointer.y - grab.dy });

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
  let host = null, screen = null, last = null;
  const screenOf = p => Number.isFinite(p?.screenX) && Number.isFinite(p?.screenY) ? { x: p.screenX, y: p.screenY } : null;
  return {
    start(p, origin) { host = last = pointerOf(origin, p); screen = screenOf(p); return host; },
    move(p, origin) {
      const s = screenOf(p);
      if (host && screen && s) {
        const next = { x: host.x + s.x - screen.x, y: host.y + s.y - screen.y };
        if (!last || Math.hypot(next.x - last.x, next.y - last.y) <= MAX_DRAG_STEP) return last = next;
      }
      host = last = pointerOf(origin, p); screen = s;
      return host;
    },
    stop() { host = screen = last = null; },
  };
}

/**
 * 拖动手势：`boot` 是 startup 的结果（角色与屏幕列表），`origin()` 是宿主确认过的窗口原点（还没有就是启动时读到的）。
 * `start(p)` 抓起角色（探头的先拉出来站着），`move(p)` 跟着指针走，`end(p)` 松手或取消（`p.cancelled`，pointercancel）：都按当前位置 settle 并清掉抓取，不残留拖动状态。
 * `holding` 为真时页面把它交给 present，窗口锁在紧凑形态。
 */
export function createDrag({ boot, origin }) {
  const tracker = pointerTracker();
  let hold = null, pointer = null;
  const target = () => dragTarget(pointer, hold, boot.screens);
  return {
    get holding() { return hold !== null; },
    start(p) {
      const butler = boot.butler, s = pointer = tracker.start(p, origin());
      if (butler.tucked) { butler.x = s.x; butler.tucked = null; hold = { dx: 0, dy: s.y - butler.foot }; } else hold = { dx: s.x - butler.x, dy: s.y - butler.foot };
    },
    move(p) { if (hold) { pointer = tracker.move(p, origin()); carry(boot.butler, hold, pointer, target(), boot.screens); } },
    end(p) {
      if (!hold) return;
      if (!p?.cancelled && Number.isFinite(p?.x) && Number.isFinite(p?.y)) pointer = tracker.move(p, origin());
      settle(boot.butler, target());
      hold = null; tracker.stop();
    },
  };
}

/** 哪些时刻要立刻重读屏幕列表（轮询之外）：窗口重新获得焦点、页面从后台或睡眠里恢复（pageshow、visibilitychange 回到可见）。 */
export const rereadsScreens = (event, visibilityState = 'visible') => event === 'focus' || event === 'pageshow' || (event === 'visibilitychange' && visibilityState === 'visible');

// MARK: 窗口几何

/** 头顶那块的宽度：不超过 BUBBLE_W，也不超过可见区（两边各留 PAD），窗口、排版与命中区域都用它。 */
export const panelWidth = visible => Math.max(SIZE, Math.min(BUBBLE_W, visible.width - 2 * PAD));

/** 贴边窗口的宽度：放得下头顶那块，也放得下离边 SAFE 站着的整只角色。 */
export const dockWidth = visible => Math.min(visible.width, Math.max(PAD + SIZE + SAFE, panelWidth(visible)));

/** 站在 `x`（脚底中心）的角色框（内侧留 PAD）整个落在哪一边的贴边窗口里：两边都行就按所在半区，都不行为 null。 */
export function dockOf(x, visible) {
  const width = dockWidth(visible), right = x - SIZE / 2 - PAD >= visible.x + visible.width - width, left = x + SIZE / 2 + PAD <= visible.x + width;
  return right && left ? (x > visible.x + visible.width / 2 ? 'right' : 'left') : right ? 'right' : left ? 'left' : null;
}

/**
 * 页面重载时由宿主窗口 `rect`（落在可见区 `visible` 里）还原角色锚点：windowFor 的逆，按窗口种类解码。
 * 贴边窗口（顶边贴可见区顶边、宽 dockWidth、一边贴屏边）还原成贴在那一侧的探头（`tucked`），脚底是窗底减 DOCK_BELOW；贴边窗口里站着的角色看窗口分不出来，也按探头还原。
 * 其余窗口站着：水平取窗口中心，脚底是窗底减 PAD。
 * 还原不了的：窗口被屏幕底边夹过、头顶那块翻到脚下撑高了窗口（矩形里没有脚底的信息），这两种脚底按窗底往上算。
 */
export function standOf(rect, visible) {
  const docked = rect.y === visible.y && rect.width === dockWidth(visible) && (rect.x === visible.x || rect.x + rect.width === visible.x + visible.width);
  if (!docked) return { x: rect.x + rect.width / 2, foot: rect.y + rect.height - PAD, tucked: null };
  const tucked = rect.x === visible.x ? 'left' : 'right';
  return { x: tucked === 'left' ? visible.x + SIZE / 2 : visible.x + visible.width - SIZE / 2, foot: rect.y + rect.height - DOCK_BELOW, tucked };
}

// 头顶那块（高 `panelHeight`）在屏幕上的排法：窗底为脚底加 PAD，往上长；靠近屏幕顶边就限高（limited），空间太小就翻到脚下（flipped）。
function stack(foot, visible, panelHeight) {
  const bottom = foot + PAD;
  let height = CHAR_H + CARET + panelHeight, top = bottom - height, flipped = false, limited = false;
  if (top < visible.y) {
    const room = bottom - visible.y - CHAR_H - CARET;
    if (room >= MIN_BUBBLE) { height = bottom - visible.y; top = visible.y; limited = true; } else flipped = true;
  }
  if (flipped) {
    top = bottom - CHAR_H;
    const room = Math.max(0, visible.y + visible.height - top - CHAR_H - CARET);
    limited = panelHeight > room;
    height = CHAR_H + CARET + Math.min(panelHeight, room);
  }
  return { top, height, flipped, limited, bubbleTop: flipped ? top + CHAR_H + CARET : top, bubbleHeight: height - CHAR_H - CARET };
}

/**
 * 窗口与里面各物的位置。`panelHeight` 是头顶那块（输入框、菜单……）想要的高度，不要时为 0。返回 `rect`（屏幕上的窗口）、`foot`（站着时脚底在窗口里的位置）、
 * `sprite`（站着时角色框在窗口里的左边）、`bubble`（头顶那块在窗口里的位置，没有则 null）、`caret`（尖角在窗口里的 x）、`flipped`（空间太小翻到了脚下）、
 * `limited`（高度被屏幕顶边限住，里面该自己滚动）、`edges`（窗口的哪几条边就是屏幕可见区的边：页面可以靠它们挡住屏幕外的部分）。
 * 贴边窗口：探头、角色框整个在贴边那一带里站着（含 untuck 的位置、拖到边上）、以及这时打开的头顶那块，共用同一个窗口：一边贴住屏幕边、宽 dockWidth，
 * 从可见区顶边一直到脚底下 DOCK_BELOW（到可见区底边为止；翻到脚下的头顶那块也包在里面），原点不随探头、展开、开关头顶那块而变，这些切换都在页面里接着姿态走、不发 place。
 * 探头时 `foot`、`sprite` 是 untuck 后的站位。其余地方站着：窗底恒为 `foot + PAD`（脚底在屏幕上不动），水平居中于脚底并夹在可见区里；
 * 拖着跨过屏缝、角色框伸出可见区时（见 carry），紧凑窗口跟着伸出去：夹的范围随伸出多少放宽（伸出 PAD 时正好居中于脚底），始终包住整个角色框，
 * 换所在屏的前后窗口也不跳（拖动时没有头顶那块）。
 * `holding`（正在拖）时锁定紧凑浮窗，不切进贴边窗口：窗口跟着角色走，松手（holding 为假）后才按落点换成贴边窗口或探头。
 */
export function windowFor(butler, visible, panelHeight = 0, holding = false) {
  const { x, foot, tucked } = butler, right = visible.x + visible.width, low = visible.y + visible.height;
  const dock = tucked ?? (holding ? null : dockOf(x, visible)), layout = panelHeight > 0 && !tucked ? stack(foot, visible, panelHeight) : null;
  const pw = panelWidth(visible);
  if (dock) {
    const left = dock === 'left', width = dockWidth(visible), rx = left ? visible.x : right - width;
    const stand = tucked ? (left ? visible.x + SAFE + SIZE / 2 : right - SAFE - SIZE / 2) : x;
    const bottom = Math.min(low, Math.max(foot + DOCK_BELOW, layout ? layout.top + layout.height : -Infinity));
    const feet = { x: stand - rx, y: foot - visible.y }, bubble = layout && { x: clamp(feet.x - pw / 2, 0, width - pw), y: layout.bubbleTop - visible.y, width: pw, height: layout.bubbleHeight };
    return { rect: { x: rx, y: visible.y, width, height: bottom - visible.y }, foot: feet, sprite: feet.x - SIZE / 2, bubble,
      caret: bubble && clamp(feet.x, bubble.x + 16, bubble.x + pw - 16), flipped: layout?.flipped ?? false, limited: layout?.limited ?? false,
      edges: { left, right: !left, top: true, bottom: bottom === low } };
  }
  const width = layout ? pw : SIZE + 2 * PAD, out = layout ? 0 : 2 * Math.max(0, visible.x - (x - SIZE / 2), x + SIZE / 2 - right);
  const left = clamp(x - width / 2, visible.x - out, Math.max(visible.x, right - width) + out);
  const top = layout ? layout.top : foot + PAD - CHAR_H, height = layout ? layout.height : CHAR_H;
  return { rect: { x: left, y: top, width, height }, foot: { x: x - left, y: foot - top }, sprite: x - left - SIZE / 2,
    bubble: layout && { x: 0, y: layout.bubbleTop - top, width, height: layout.bubbleHeight }, caret: layout && clamp(x - left, 16, width - 16),
    flipped: layout?.flipped ?? false, limited: layout?.limited ?? false,
    edges: { left: left === visible.x, right: left + width === right, top: top === visible.y, bottom: top + height === low } };
}

// MARK: 命中区域

/** 窗口 `[0, 0, width, height]` 与各个矩形求交，去掉空的，最多 MAX_SURFACES 个。 */
export function surfaces(size, rects) {
  const out = [];
  for (const { id, x, y, width, height } of rects) {
    const left = Math.max(0, x), top = Math.max(0, y), right = Math.min(size.width, x + width), bottom = Math.min(size.height, y + height);
    if (right > left && bottom > top) out.push({ id, x: left, y: top, width: right - left, height: bottom - top });
  }
  return out.slice(0, MAX_SURFACES);
}

/** 探头时能点的那一块（窗口坐标）：贴着 `tucked` 那一侧的窗口边（即屏幕边），从脚底往上 PEEK_HIT.up 点起，盖住露出的头。 */
export const peekHit = (size, foot, tucked) => ({ x: tucked === 'left' ? 0 : size.width - PEEK_HIT.width, y: foot.y - PEEK_HIT.up, width: PEEK_HIT.width, height: PEEK_HIT.height });

/** 此刻可点的地方：探头时是贴边的 PEEK_HIT 那一块，站着时是角色的轮廓（按脚底），加上头顶那块（有的话）；窗口里其余透明的地方都穿过去。 */
export function hitSurfaces(geometry) {
  const { rect, bubble, foot, tucked } = geometry, size = { width: rect.width, height: rect.height };
  const body = tucked ? { id: 'butler', ...peekHit(size, foot, tucked) }
    : { id: 'butler', x: foot.x - SIZE * 0.3, y: foot.y - SIZE * 0.92, width: SIZE * 0.6, height: SIZE * 0.87 };
  return surfaces(size, [body, ...(bubble ? [{ id: 'panel', ...bubble }] : [])]);
}

// MARK: 轻点、草稿与目录引导

/**
 * 轻点角色该做什么：'untuck'（探头的弹出来站好）、'close'（头顶的东西收起）、'input'（Mac 开输入框）、'draft'（iPhone 直达草稿页）、
 * 'prepare'（目录缺失，弹准备按钮）、'candidates'（多个候选，弹名称列表）、'none'（状态还没来）。
 */
export function tapAction({ phone, tucked, panel, project }) {
  if (tucked) return 'untuck';
  if (panel) return 'close';
  switch (project?.status) {
    case 'ready': return phone ? 'draft' : 'input';
    case 'missing': return 'prepare';
    case 'ambiguous': return 'candidates';
    default: return 'none';
  }
}

/**
 * 输入框什么时候聚焦：打开输入气泡（`open(panel)`）时视口往往还放不下，气泡藏着（visibility:hidden），那时聚焦落不上；
 * 要等它第一次实际画出来的那一帧（`frame(panel, bubble)`：这一帧画的头顶那块与呈现里的气泡）才聚焦，只聚焦一次。在那之前关掉或换成别的就作罢。
 * `frame` 返回这一帧要不要聚焦。
 */
export function inputFocus() {
  let pending = false;
  return {
    open(panel) { pending = panel === 'input'; },
    frame(panel, bubble) {
      if (panel !== 'input') pending = false;
      if (!pending || !bubble) return false;
      pending = false;
      return true;
    },
  };
}

/** `coda.open` 的参数：Mac 带着输入的话，iPhone 只带目录与 Agent（落在原生新会话草稿页）；没配 Agent 就不带 `agent`。 */
export function draftTarget({ phone, project, text, agent }) {
  return { draft: { project, ...(phone ? {} : { text }), ...(agent ? { agent } : {}) } };
}

/** 回车提交：不是 Shift+Enter、不在中文输入法选词中（isComposing 或 keyCode 229），且有内容。 */
export const isSubmit = (event, text) => event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && text.trim() !== '';

/** 上次提交的原文能不能填回：输入框空着且有上次提交的原文（`coda.open` 遇到已有的原生草稿会不预填，原文只剩浮窗里这一份）。 */
export const canRestore = (text, last) => text.trim() === '' && Boolean(last);

/** 空输入框里按 ↑（不在输入法选词中）填回上次提交的原文。 */
export const isRestore = (event, text, last) => event.key === 'ArrowUp' && !event.isComposing && event.keyCode !== 229 && canRestore(text, last);

/**
 * 管家目录准备的结果。排进控制面只是提议，要本人签署才会创建目录，绝不当成已批准：
 * `open` 新排了一条待签、去控制面签；`reused` 已有一条在排、去控制面签并留着「重新发起」（复用的那条可能已被拒，重发要带 force）；
 * `done` 目录已就绪无事可做；`rejected` 控制面明确拒绝、`error` 没有发起（读不到目录或待签、没发出去等），都展示 `text` 并可重试（`force` 为重试时要带 force）；
 * `unknown` 不知道有没有排上，展示 `text`，先去控制面核对，再试只走不带 force 的安全重入（先查待签、复用已有的那条）。
 */
export function preparedOutcome(message) {
  if (message?.ok === true) {
    if (message.status === 'pending') return { kind: 'open' };
    if (message.status === 'reused') return { kind: 'reused', force: message.canForce === true };
    if (message.status === 'exists') return { kind: 'done' };
  }
  const text = message?.error?.message || '准备没有成功，请重试';
  if (message?.status === 'unknown') return { kind: 'unknown', text, force: false };
  return { kind: message?.status === 'rejected' ? 'rejected' : 'error', text, force: message?.canForce === true };
}

export const PREPARE_WAIT = 20000;

/**
 * 准备管家目录的一次请求：`send(message)` 发出（被拒就抛），`setTimer`/`clearTimer` 是时钟，`done(outcome)` 收结果（同 preparedOutcome）。
 * 发送失败以 error 收场（没发出去）；等不到回复（wait 毫秒）是 unknown（不知道有没有排上）；force 都为 false，不强制重提。
 * 每一轮带自己的 `request` 序号，main.mjs 原样回显：只有当前这一轮还在等时，它的计时、发送失败与回复才收场；旧一轮的、收场后或 `stop()` 后到的一律不算。
 * `stop()`：目录已就绪，不再等这一轮。
 */
export function prepareFlow({ send, setTimer, clearTimer, done, wait = PREPARE_WAIT }) {
  let timer = null, round = 0;
  const waiting = request => timer !== null && request === round;
  const finish = outcome => { clearTimer(timer); timer = null; done(outcome); };
  return {
    async start(force) {
      if (timer !== null) clearTimer(timer);
      const request = ++round;
      timer = setTimer(() => { if (waiting(request)) finish({ kind: 'unknown', text: '等了很久没有回音', force: false }); }, wait);
      try { await send({ type: 'prepareProject', request, ...(force ? { force: true } : {}) }); } catch (error) {
        if (waiting(request)) finish({ kind: 'error', text: `没发出去：${error?.message ?? error}`, force: false });
      }
    },
    reply(message) { if (waiting(message?.request)) finish(preparedOutcome(message)); },
    stop() { clearTimer(timer); timer = null; },
  };
}

// MARK: 待签数与菜单

/** 角色旁的小红点：0 不显示；正数显示数字；未知（null）是小问号，绝不当成 0。 */
export function badgeOf(count) {
  if (count === null || count === undefined) return { show: true, text: '?', unknown: true };
  return count > 0 ? { show: true, text: count > 99 ? '99+' : String(count), unknown: false } : { show: false, text: '', unknown: false };
}

/** 菜单里要显示的：最近的管家会话（至多 5 条）、控制面（带待签数）、收起到边缘、设置，与目录的提示行。 */
export function menuModel(state) {
  const badge = badgeOf(state?.pendingCount ?? null), project = state?.project;
  const hints = [];
  if (project?.status === 'ready' && project.missingAdmin) hints.push('管家目录缺少 coda-admin 标签');
  if (project?.staleProjectId) hints.push('设置里的管家目录已不存在');
  return { threads: (state?.threads ?? []).slice(0, 5), control: badge.show ? badge.text : '', hints, settingsHint: SETTINGS_HINT };
}

// MARK: 几何提交与页面摆位

// 框在 room 里的位置：放得下就整个落在里面，放不下就至少让框盖住整个视口。
const lie = (at, length, room) => room >= length ? clamp(at, 0, room - length) : clamp(at, room - length, 0);

const NO_EDGES = { left: false, right: false, top: false, bottom: false };

/** 几何 `g` 的目标在静止时的姿态（屏幕坐标）：站着是 g 的脚底、立直；探头是贴边那一侧屏幕外 `depth`、歪 PEEK_ANGLE。 */
export function restOf(g, depth = PLACEHOLDER_PEEK) {
  const x = g.rect.x + g.foot.x, y = g.rect.y + g.foot.y;
  if (!g.tucked) return rest({ x, y, a: 0, m: 1 });
  const right = g.tucked === 'right';
  return rest({ x: right ? g.rect.x + g.rect.width + depth : g.rect.x - depth, y, a: right ? -PEEK_ANGLE : PEEK_ANGLE, m: right ? 1 : -1 });
}

/**
 * 几何 `g`（windowFor 的结果，带 `tucked`：目标是不是探头）与姿态 `pose`（屏幕坐标）此刻在页面里（相对窗口左上角）该怎么呈现，必须在 `windows` 里的每个窗口里都对。
 * `windows` 是窗口此刻可能的样子 `{ x, y, width, height }`：当前实际的（`x`、`y` 是宿主确认过的原点，不知道就没有；尺寸取实际视口）、可能已经生效的在飞提交、最终要的窗口。
 * 页面里的东西跟着窗口原点走，姿态按 g 的原点换成页面坐标：转过的角色框整个落在每个可能的视口里就照姿态画；
 * 只有每个可能的窗口原点都与目标相同（窗口不会再挪）时，才允许角色框伸出 g.edges 里那几条边（就是屏幕边，伸出去的部分本来就在屏幕外）——
 * 探头靠的就是这一条，所以窗口要挪、视口还没跟上时绝不把探头画到屏幕中部。照姿态画不了时：目标是探头、窗口还没定下来就先藏起来（`shown` 为 null，身子不进屏幕）；
 * 其余（目标站着，或 `final`：窗口已经定下来——宿主回过包、视口也跟上了——却被宿主夹小、放不下探头）立直画在目标站位（放不进视口时：定下来了就夹进去，还没定下来、夹进去会偏离站位就先藏着），连整只都放不下才藏起来；窗口换了形状且原点也变、还没定下来时整个先藏着。调用方在画不了姿态时把姿态落到目标上（见 present）。
 * 头顶那块（连尖角）放不下就先藏起来。返回 `{ pose, posed, origin, shown, tucked, size, bubble, caret }`：`pose` 是页面里画的姿态（脚底的页面坐标、角度、镜像），
 * `posed` 是不是照着传入的姿态画的，`origin` 是换算所用的窗口原点，`shown` 是画出的角色框的外接矩形（藏着为 null），`tucked` 是呈现的探头边，
 * `size` 是呈现所用的视口尺寸（命中区域也按它算），`bubble` 是 g.bubble 或 null（藏着），`caret` 是尖角在页面里的位置（随头顶那块，已含翻转）。
 * 页面画角色的变换、头顶那块和尖角只看这份，不看目标几何：恢复旧摆位时画出来的与命中区域是同一份。
 */
export function landing(g, windows, pose = restOf(g), final = false) {
  const width = Math.min(...windows.map(s => s.width)), height = Math.min(...windows.map(s => s.height)), b = g.bubble;
  const size = { width, height }, origin = { x: g.rect.x, y: g.rect.y };
  // 窗口换了形状（紧凑 ↔ 贴边高窗、开关头顶那块，扩窗缩窗都算）且原点不同、还没定下来：页面里的同一个位置在新旧窗口里落到屏幕上不是同一处
  // （目标窗口里的脚底画在还没换好的旧窗口里会错位，缩窗时闪到屏顶、扩窗时上跳气泡那么高），先整个藏着；纯平移（拖动跟随，尺寸不变）与原点不变的扩缩不算。
  if (!final && windows.some(w => Number.isFinite(w.x) && (w.width !== g.rect.width || w.height !== g.rect.height) && (w.x !== origin.x || w.y !== origin.y))) {
    return { origin, size, bubble: null, caret: null, pose: null, posed: false, tucked: null, shown: null };
  }
  const still = windows.every(w => w.x === origin.x && w.y === origin.y), edges = still ? g.edges : NO_EDGES;
  const bubble = b && b.x >= 0 && b.y >= 0 && b.x + b.width <= width && b.y + b.height <= height ? b : null;
  const caret = bubble && { x: g.caret, y: g.flipped ? b.y : b.y + b.height }, base = { origin, size, bubble, caret };
  const drawn = (local, posed, tucked) => { const box = boxOf(local); return { ...base, pose: local, posed, tucked, shown: { x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top } }; };
  const local = { x: pose.x - origin.x, y: pose.y - origin.y, a: pose.a, m: pose.m }, box = boxOf(local);
  if ((edges.left || box.left >= 0) && (edges.top || box.top >= 0) && ((edges.right && width >= g.rect.width) || box.right <= width) && ((edges.bottom && height >= g.rect.height) || box.bottom <= height)) {
    return drawn(local, true, g.tucked ?? null);
  }
  if ((g.tucked && !final) || width < SIZE || height < SIZE) return { ...base, pose: null, posed: false, tucked: null, shown: null };
  const stand = { x: lie(g.sprite, SIZE, width) + SIZE / 2, y: lie(g.foot.y - SIZE, SIZE, height) + SIZE };
  // 窗口已经挪到位、视口还没跟上：夹进视口的位置只要偏离目标站位，画出来就是错位（高窗的顶边就是屏顶，夹到视口底边就是画在屏顶；扩窗时上跳头顶那块那么高），窗口定下来之前先藏着。
  if (!final && Math.hypot(stand.x - (g.sprite + SIZE / 2), stand.y - g.foot.y) > 1) return { ...base, bubble: null, caret: null, pose: null, posed: false, tucked: null, shown: null };
  return drawn({ ...stand, a: 0, m: pose.m }, false, null);
}

/** 呈现 `at`（landing 的结果）对应的命中区域：与页面里摆的小人（探头时是贴边露出的头）和头顶那块同一份，且不出视口；藏着时一处都不接。 */
export const hitOf = at => at.shown ? hitSurfaces({ rect: at.size, foot: at.pose, bubble: at.bubble, tucked: at.tucked }) : [];

/** 待签红点在页面里的位置：探头时在贴边那一块里靠上（`end` 为真表示 x 是红点的右边），站着时在角色框右上角（不随角度转）。 */
export const badgeAt = at => at.tucked === 'left' ? { x: PEEK_HIT.width - 2, y: at.pose.y - PEEK_HIT.up + 2, end: true }
  : at.tucked ? { x: at.size.width - PEEK_HIT.width + 2, y: at.pose.y - PEEK_HIT.up + 2, end: false }
    : { x: at.pose.x + SIZE / 2 - 14, y: at.pose.y - SIZE + 10, end: true };

/**
 * 几何提交：一次只有一个 place 在飞；在飞的期间来的新几何只留最新一个，旧的不会盖过新的。
 * `place` 要回传宿主实际放好的矩形（可能被夹过，尺寸也可能不同）；回传为空或失败就是这一步没成功，宿主保留着旧窗口：
 * 目标仍待提交；失败后的 `show` 把页面恢复成与旧窗口、旧命中区域配套的那份（上一次确认的几何；重载后还没确认过就按当前视口放得下的样子）而不重试，
 * 同一目标连续失败按退避（LAYOUT_RETRY 起、翻倍、至多 RETRY_MAX）等到点再重试，退避期内不算待画（`pending` 为假，页面可以睡），`onLayoutRetry(delay)` 到点唤醒页面；
 * 目标几何变了、或用户动了手（`nudge()`）就不等退避立刻重试（重试在飞时页面照缩窗的规矩先摆到新旧视口都容得下的位置，不能一直停在那里）。
 * 命中区域（`layout({ surfaces })`）只按页面已经应用（写进 DOM）的那份呈现提交（hitOf），在应用的当下就提交、不排在 place 后面，所以宿主手上的命中区域始终是画面那一份；
 * 那份呈现在新旧视口里都放得下，place 生效前后都对。place 回包后先沿用已画的那份，下一帧画了新的再提交；提交失败的下次应用时再试。
 * `view()` 是页面此刻的视口尺寸（innerWidth、innerHeight）；`now()` 是毫秒时钟（默认 performance.now），`onLayoutRetry(delay)` 在命中区域或 place 被拒绝时调用，`delay` 毫秒后再画一帧就会重试。
 * 每帧两步：`show(g, pose)` 登记最新几何（与此刻的姿态，默认目标的静止姿态）并返回页面此刻该怎么摆（landing），不提交任何东西；
 * 页面把它写进 DOM 之后调 `applied(at)`，队列才按它提交：先命中区域，再 place。缩窗时安全摆位本来就在新旧视口里，先摆好（原点也变了就先藏着，见 landing）、提交它的命中区域，最后才发 place；
 * 扩窗时页面里的东西留在当前实际视口内（原点也变、或夹进旧视口会偏离站位就先藏着），同样先命中区域后 place，视口生效后（回传的矩形与视口尺寸都到位）才画到最终位置。
 */
export function geometryQueue({ place, layout, view, now: clock = () => performance.now(), onLayoutRetry = () => {} }) {
  let look = null, actual = null, maybe = null, latest = null, confirmed = null, placed = null, laid = null, laidFailures = 0, failedKey = null, retryAt = 0;
  let wanted = false, busy = false, failed = false, restoring = false, idle = Promise.resolve(), refused = null, refusals = 0, placeAt = 0;
  const backoff = () => latest !== null && refused === JSON.stringify(latest.rect) && clock() < placeAt;   // 最新目标刚被拒绝过、还在退避期内
  const now = () => {                                                         // 此刻的窗口：宿主确认过的原点（还没确认过就不知道）与实际视口
    const seen = view();
    return actual ? { x: actual.x, y: actual.y, width: Math.min(actual.width, seen.width), height: Math.min(actual.height, seen.height) } : seen;
  };
  // 恢复旧摆位时，旧窗口的屏幕边只在旧窗口与最新目标同位（原点、宽度相同，贴着的还是那几条边）时才算数，这时照最新目标探不探头；换了屏、边挪走了就不探头、不靠边，按整只摆在旧窗口里。
  const restore = () => {
    const same = confirmed && confirmed.rect.x === latest.rect.x && confirmed.rect.y === latest.rect.y && confirmed.rect.width === latest.rect.width;
    return same ? { ...confirmed, tucked: latest.tucked } : { ...(confirmed ?? latest), tucked: null, edges: NO_EDGES };
  };
  // 窗口定下来了：目标已经提交并回过包、没有在飞的、视口也跟上了宿主回传的尺寸（恢复旧摆位时旧窗口本来就是定下来的）。
  const final = () => { const seen = view(); return restoring || (!maybe && actual && placed === JSON.stringify(latest.rect) && seen.width >= actual.width && seen.height >= actual.height); };
  const current = () => restoring ? landing(restore(), [now()], look, true) : landing(latest, [now(), ...(maybe ? [maybe] : []), latest.rect], look, final());
  const drain = async () => {
    busy = true;
    while (wanted) {
      wanted = false;
      const g = latest, key = JSON.stringify(g.rect);
      try {
        if (key !== placed && !restoring) {
          maybe = g.rect;
          const got = await place(maybe);
          if (!isRect(got)) throw new Error('place 没有回传实际窗口');
          actual = got; maybe = null; placed = key; confirmed = g; refused = null; refusals = 0;
        }
      } catch {
        maybe = null; failed = JSON.stringify(latest.rect) === key; if (failed) wanted = false;
        refusals = refused === key ? refusals + 1 : 1; refused = key;
        const delay = Math.min(RETRY_MAX, LAYOUT_RETRY * 2 ** (refusals - 1));
        placeAt = clock() + delay; onLayoutRetry(delay);
      }
    }
    busy = false;
  };
  return {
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
    show(g, pose = restOf(g)) {
      latest = g; look = pose;
      restoring = backoff() || (failed && refused === JSON.stringify(g.rect)); failed = false;     // 目标变了就不恢复旧摆位，当帧提交新目标
      return current();
    },
    applied(at) {
      const surfaces = hitOf(at), key = JSON.stringify(surfaces);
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
      wanted = true;
      if (!busy) idle = drain();
    },
  };
}

/**
 * 一帧的摆位：角色与头顶那块的窗口几何 `g`，此刻的姿态，与页面里现在该摆的位置 `at`（几何登记给提交队列，页面写进 DOM 后再 `queue.applied(at)`）。
 * `motion` 是姿态的输入：`pose`（上一帧的姿态，第一帧没有就直接站在目标上）、`schedule`（小动作的时间表）、`now`（毫秒）、`dt`（离上一帧的秒数）、
 * `reduced`（减少动态效果）、`holding`（正在拖）、`random`（排小动作时用的随机源）；`src` 是此刻显示的那张图（探头深度按它）。
 * `depth`、`origin` 是上一帧的探头深度与窗口原点。返回 `{ g, at, pose, schedule, depth, origin }`：后四者交给下一帧。
 * 照姿态画不了（窗口还在挪、窗口里放不下）或窗口换了地方时，姿态直接落到目标上，窗口到位后从那里接着走。
 */
export function present(queue, butler, visible, panelHeight, src, motion) {
  const g = { ...windowFor(butler, visible, panelHeight, motion.holding), tucked: butler.tucked }, schedule = fidgets(motion.schedule, motion.now, motion.random), depth = peekOf(src);
  const target = poseTarget(butler, visible, { now: motion.now, depth, schedule, reduced: motion.reduced, mirror: motion.pose?.m ?? 1 });
  // 探头时换了图、新图要探得更深：姿态先往外挪同样多（再接着弹），不让新图的身子露出来几帧；变浅的照常弹进来，露得只会更少。
  // 窗口换了地方（换屏、换边）就不弹过去：姿态直接落到目标上。
  const deeper = butler.tucked && motion.pose && motion.depth < depth ? (butler.tucked === 'right' ? 1 : -1) * (depth - motion.depth) : 0, origin = { x: g.rect.x, y: g.rect.y };
  const moved = !motion.origin || motion.origin.x !== origin.x || motion.origin.y !== origin.y;
  const pose = motion.pose && !moved ? stepPose({ ...motion.pose, x: motion.pose.x + deeper }, target, motion.dt, motion) : rest(target), at = queue.show(g, pose);
  return { g, at, pose: at.posed ? pose : rest(target), schedule, depth, origin };
}

/** 一帧的绘制：先按想要的帧更新 `<img>`（加载、回退、重试都在 spriteLoader 里；角色还不知道就只有占位），再按此刻显示的那张图与姿态摆位（见 present）。 */
export function paint({ sprites, queue, butler, visible, panelHeight, character, state, tick, motion }) {
  sprites.draw(character, character && spriteFrame(character, state, tick));
  return present(queue, butler, visible, panelHeight, sprites.src, motion);
}

/**
 * 首次配置到达（角色从未知变为已知）：不管屏幕列表回没回、帧循环起没起，立刻预载这个角色 idle 的第一帧，就绪后由启动期间的 `settled` 或之后的帧循环换上去。
 * 之后换角色靠帧循环里的 draw；返回有没有做这件事。
 */
export function configArrived(sprites, before, after) {
  if (before || !after) return false;
  sprites.draw(after, spriteFrame(after, 'idle', 0));
  return true;
}

/**
 * 启动期间（还没有角色、没有帧循环）页面里的那一张：角色还不知道就是占位，知道了就是它 idle 的第一帧（没就绪先占位，就绪后再调一次）。
 * 返回精灵框在页面里的位置：窗口放得下整只小人就在左上角；宿主保留着半藏的窄窗口（`view` 是此刻的视口）时，直接露出这张图里角色的一截，不等第一轮 rAF。
 * 不知道半藏在哪一边，用贴右的那一截：它在素材里本身就是够用的 32 列，贴哪边的窗口都一样。
 */
export function firstPaint({ sprites, character, view }) {
  sprites.draw(character, character && spriteFrame(character, 'idle', 0));
  return { x: view.width >= SIZE && view.height >= SIZE ? 0 : 0 - stripOf(sprites.src).right, y: 0 };
}

// MARK: 帧循环按需休眠

export const FRAME_MS = 1000 / 60, SWAY_STEP = 100;   // 一帧的毫秒；探头时只有慢摆动在变，隔这么久画一轮就够

/** 姿态是不是已经停在目标上：站着要精确（弹簧自己收尾到 SETTLED 之内），探头的目标在慢摆动，容差放宽。 */
export function poseSettled(pose, target, loose = false) {
  const [dx, da, dv, dw] = loose ? [0.5, 1, 5, 10] : [SETTLED, SETTLED, SETTLED, SETTLED];
  return Math.abs(pose.x - target.x) < dx && Math.abs(pose.y - target.y) < dx && Math.abs(pose.a - target.a) < da
    && Math.abs(pose.vx) < dv && Math.abs(pose.vy) < dv && Math.abs(pose.va) < dw && pose.m === target.m;
}

/**
 * 画完这一帧之后，下一次画要等多久（毫秒）：0 是下一个 rAF（连续动画），有限的正数是一次 setTimeout，Infinity 是睡到被唤醒（用户的指针与键盘、头顶那块开关、
 * bridge state、screens、visibilitychange、图片就绪……调用方各自唤醒）。
 * 输入：`hidden` 页面不可见；`holding` 正在拖；`waving` 轻点后的挥手；`pending` 几何还在提交或视口没跟上（queue.pending）；`settled` 姿态已在目标上（poseSettled）；
 * `reduced` 减少动态效果；`tucked` 探头；`state` 此刻的动作（working、waiting 每 PERIOD 帧换一张图）；`tick`；`schedule`、`now` 小动作的时间表与毫秒时钟；`retry` 帧图重试还要多久。
 */
export function frameDelay({ hidden = false, holding = false, waving = false, pending = false, settled = true, reduced = false, tucked = false, state = 'idle', tick = 0, schedule = null, now = 0, retry = Infinity }) {
  if (hidden) return Infinity;
  if (holding || waving || pending || !settled) return 0;
  let wait = retry;
  if (FRAMES[state] > 1) wait = Math.min(wait, (PERIOD - tick % PERIOD) * FRAME_MS);                 // 下一次换图
  if (tucked && !reduced && schedule) {                                                              // 探头：小动作进行中连续画；否则只有慢摆动，按 SWAY_STEP 画一轮，小动作开始前不晚于它
    const active = (start, length) => now > start && now < start + length;
    if (active(schedule.lean, LEAN_MS) || active(schedule.duck, DUCK_MS)) return 0;
    wait = Math.min(wait, SWAY_STEP, Math.max(1, Math.min(...[schedule.lean, schedule.duck].filter(start => start > now)) - now));
  }
  return wait;
}

// MARK: 启动

/**
 * 页面启动与屏幕列表：角色、帧循环（也就是几何提交）与手势都等第一次拿到非空屏幕列表才有；在那之前宿主的窗口原样不动，不按 FALLBACK_VISIBLE 提交任何几何，页面里只有首帧那一张。
 * `read(list, home)` 是一次 screens() 回包：`list` 为屏幕列表（可能为空），失败为 null；`home` 是宿主窗口此刻的矩形（读不到为 null）。空列表或失败沿用上一份有效的，返回 'keep'；
 * `holding`（正在拖）时只更新列表，不做单屏 fit（角色此刻可能正压在屏缝上，单屏收拢会让它在指针没动时横跳），留给松手的 settle，拖动中的外包盒夹取由 carry 负责。
 * 第一次拿到非空列表就创建角色，返回 'start'（页面这时开帧循环）：Mac 上站在窗口所在的屏、靠近窗口的位置（没有 `home` 就是主屏右下），iPhone 一开始探头在右边；之后的把角色夹回当前屏的可见区，返回 'fit'。
 * screens() 迟迟不回就一直停在启动期间，不设超时，等轮询或唤醒重读。
 * `booting` 为还在启动期间（首帧那一张随配置、预载重画）；`screens`、`butler`、`desk` 是此刻沿用的屏幕列表、角色（启动前为 null）与角色所在屏的可见区。
 * `gestures(handlers)` 包好交给 listenGestures 的手势处理（可嵌套，如 drag 的 start/move/end）：启动之前来的手势没有角色可动，一律忽略。
 */
export function startup({ phone = false } = {}) {
  let screens = [], butler = null;
  const gate = handlers => Object.fromEntries(Object.entries(handlers).map(([key, value]) => [key, typeof value === 'function' ? (...args) => { if (butler) value(...args); } : gate(value)]));
  return {
    get booting() { return !butler; },
    get screens() { return screens; },
    get butler() { return butler; },
    get desk() { return pickVisible(screens, butler); },
    read(list, home = null, { holding = false } = {}) {
      if (!list?.length) return 'keep';
      screens = list;
      if (butler) { if (!holding) fit(butler, pickVisible(screens, butler)); return 'fit'; }
      const visible = firstScreen(home, screens);
      butler = createButler(visible, { phone, near: home && standOf(home, visible) });
      return 'start';
    },
    gestures: gate,
  };
}
