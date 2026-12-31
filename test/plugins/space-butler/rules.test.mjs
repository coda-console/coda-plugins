// 空间管家浮窗的纯规则（plugins/space-butler/view/rules.js）：脚底锚点的几何、选屏、探头与姿态、命中区域、轻点与草稿参数、目录引导、待签数、几何提交与页面摆位，
// 末尾是固定种子的随机事件序列（宿主异步改窗口、换屏、唤醒、重载、轻点、拖动、菜单收起、时间推进），用生产的 windowFor / geometryQueue / paint 判页面摆位的规矩。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { alphaOf, pixelsOf, placeholderAlpha } from '../../../scripts/space-butler-strips.mjs';
import { SIZE, PAD, REVEAL, TUCK_AT, SAFE, BUBBLE_W, CARET, CHAR_H, DOCK_BELOW, MAX_SURFACES, SETTINGS_HINT, CHARACTERS, STATES, FRAMES, PERIOD, PLACEHOLDER, MIN_REVEAL_FILL, STRIPS,
  RETRY_FIRST, RETRY_MAX, paint, firstPaint, configArrived, spriteFrame, spriteState, spriteLoader, placeholder, isPlaceholder, retryAfter, stripOf, createButler, settle, fit, carry, tuck, untuck,
  windowFor, panelWidth, prepareFlow, surfaces, hitSurfaces, tapAction, inputFocus, draftTarget, isSubmit, canRestore, isRestore, preparedOutcome, badgeOf, menuModel, geometryQueue,
  pickVisible, rereadsScreens, landing, hitOf, present, startup, FALLBACK_VISIBLE, dragTarget, firstScreen, anchorOf, standOf, pointerOf, isRect,
  dockWidth, dockOf, PEEKS, PLACEHOLDER_PEEK, peekOf, PEEK_ANGLE, DUCK_ANGLE, LEAN_ANGLE, LEAN_MS, DUCK_MS, MAX_PEEK_ANGLE, PEEK_SLACK, PEEK_NEAR, PEEK_HIT, MAX_DT,
  bump, fidgets, peekAngle, poseTarget, stepPose, rest, restOf, boxOf, peekHit, badgeAt,
  LAYOUT_RETRY, MAX_DRAG_STEP, SWAY_STEP, FRAME_MS, pointerTracker, createDrag, frameDelay, poseSettled } from '../../../plugins/space-butler/view/rules.js';

const visible = { x: 0, y: 25, width: 1440, height: 800 };
const at = (x, foot, tucked = null) => ({ x, foot, tucked });
const spriteOf = shown => ({ x: shown.pose.x - SIZE / 2, y: shown.pose.y - SIZE });     // 呈现里立直的角色框左上角
// 页面每帧交给 present / paint 的姿态输入（butler.js 的 draw）：上一帧的姿态、小动作时间表与探头深度，加上时间；`advance` 拿回下一帧的。
const motionOf = (now = 0, extra = {}) => ({ pose: null, schedule: null, depth: undefined, origin: null, now, dt: 0, reduced: false, holding: false, random: () => 0.5, ...extra });
const advance = (motion, out, ms = 16) => ({ ...motion, pose: out.pose, schedule: out.schedule, depth: out.depth, origin: out.origin, now: motion.now + ms, dt: ms / 1000 });

test('向上生长时脚底在屏幕上纹丝不动，窗口水平居中于脚底', () => {
  const foot = 600;
  for (const panel of [0, 44, 80, 132]) {
    const g = windowFor(at(700, foot), visible, panel);
    assert.equal(g.rect.y + g.rect.height, foot + PAD, `窗底固定（面板 ${panel}）`);
    assert.equal(g.rect.y + g.foot.y, foot, '脚底的屏幕位置不变');
    assert.equal(g.rect.x + g.foot.x, 700);
  }
  const g = windowFor(at(700, foot), visible, 80);
  assert.equal(g.rect.height, CHAR_H + CARET + 80);
  assert.equal(g.rect.x + g.rect.width / 2, 700);
  assert.deepEqual(g.bubble, { x: 0, y: 0, width: BUBBLE_W, height: 80 });
  assert.equal(g.caret, g.foot.x);
  assert.equal(g.flipped || g.limited, false);
});

test('窗口水平夹在可见区内，尖角偏向脚底', () => {
  const left = windowFor(at(SIZE / 2, 600), visible, 60), right = windowFor(at(1440 - SIZE / 2, 600), visible, 60);
  assert.equal(left.rect.x, 0);
  assert.equal(right.rect.x + right.rect.width, 1440);
  assert.equal(left.caret, SIZE / 2);                                     // 窗口靠左，脚底在窗口里偏左
  assert.equal(right.caret, BUBBLE_W - SIZE / 2);
  for (const width of [390, 300, 200]) {
    const narrow = { x: 20, y: 0, width, height: 800 }, w = panelWidth(narrow);
    assert.equal(w, Math.min(BUBBLE_W, width - 2 * PAD));
    for (const x of [narrow.x + SIZE / 2, narrow.x + width / 2, narrow.x + width - SIZE / 2]) {
      const g = windowFor(at(x, 600), narrow, 60);
      assert.equal(g.rect.width, w, '窗口、头顶那块、命中区域都用同一个宽度');
      assert.equal(g.bubble.width, w);
      assert.ok(g.rect.x >= narrow.x && g.rect.x + g.rect.width <= narrow.x + width, `窄屏 ${width} 里窗口不出可见区`);
      assert.ok(g.caret >= 16 && g.caret <= w - 16);
      assert.ok(hitSurfaces({ ...g, tucked: null }).every(h => h.x + h.width <= g.rect.width));
    }
  }
  assert.equal(panelWidth(visible), BUBBLE_W);
});

test('可见区变了（iPhone 横竖屏）：脚底与半藏的纵向位置夹回新范围，半藏不变', () => {
  const portrait = { x: 0, y: 47, width: 390, height: 797 }, landscape = { x: 0, y: 0, width: 844, height: 390 };
  const pet = createButler(portrait, { phone: true });
  pet.foot = 780;
  fit(pet, landscape);
  assert.equal(pet.tucked, 'right');
  assert.ok(pet.foot <= 390 - PAD && pet.foot >= SIZE);
  const g = windowFor(pet, landscape);
  assert.ok(g.rect.y >= 0 && g.rect.y + g.rect.height <= 390 + PAD);
  assert.equal(g.rect.x + g.rect.width, 844, '贴边窗口贴着新的右边');
  assert.deepEqual([g.edges.right, g.edges.left], [true, false], '探头靠的是窗口右边，它就是屏幕右边');
  const standing = at(1200, 800);
  fit(standing, { x: 0, y: 0, width: 844, height: 390 });
  assert.deepEqual([standing.x, standing.foot, standing.tucked], [844 - SIZE / 2, 390 - PAD, null]);
  fit(standing, portrait);
  assert.ok(standing.x <= 390 - SIZE / 2);
  const open = windowFor(standing, portrait, 80);
  assert.ok(open.rect.x + open.rect.width <= 390 && open.rect.x >= 0);
});

test('靠近屏幕顶边限高让输入框自己滚动，空间极小时翻到脚下，都不飞出可见区', () => {
  const room = windowFor(at(700, 300), visible, 400);                      // 脚在 300：头顶只剩约 160
  assert.equal(room.limited, true);
  assert.equal(room.rect.y, visible.y);
  assert.equal(room.rect.y + room.rect.height, 300 + PAD, '脚底仍不动');
  assert.ok(room.bubble.height < 400 && room.bubble.height >= 72);
  const tiny = windowFor(at(700, SIZE + visible.y + 10), visible, 90);     // 头顶几乎没有空间
  assert.equal(tiny.flipped, true);
  assert.equal(tiny.rect.y + tiny.foot.y, SIZE + visible.y + 10, '翻转后脚底也不动');
  assert.equal(tiny.bubble.y, CHAR_H + CARET);
  assert.ok(tiny.rect.y >= visible.y && tiny.rect.y + tiny.rect.height <= visible.y + visible.height);
  const flipLimited = windowFor(at(700, 790), { ...visible, height: 800 }, 900);
  assert.ok(flipLimited.rect.y >= visible.y && flipLimited.rect.y + flipLimited.rect.height <= visible.y + visible.height + PAD * 2);
});

test('拖到离左右边不到阈值就贴边探头；远处不藏；探头时只有贴边那一块能点', () => {
  const pet = at(500, 600);
  assert.equal(settle(pet, visible).tucked, null);
  assert.equal(settle(at(SIZE / 2 + TUCK_AT - 1, 600), visible).tucked, 'left');
  assert.equal(settle(at(SIZE / 2 + TUCK_AT + 1, 600), visible).tucked, null);
  assert.equal(settle(at(1440 - SIZE / 2 - TUCK_AT + 1, 600), visible).tucked, 'right');
  assert.equal(settle(at(5, 600), visible).x, SIZE / 2, '拖出屏外也夹回可见区');
  const clamped = carry(at(0, 0), { dx: 0, dy: 0 }, { x: 99999, y: -50 }, visible);
  assert.deepEqual([clamped.x, clamped.foot], [1440 - SIZE / 2, visible.y + SIZE]);
  const left = windowFor(at(SIZE / 2, 600, 'left'), visible), right = windowFor(at(1440 - SIZE / 2, 600, 'right'), visible), w = dockWidth(visible);
  assert.deepEqual(left.rect, { x: 0, y: visible.y, width: w, height: 600 + DOCK_BELOW - visible.y }, '贴边窗口一边贴住屏幕边，从可见区顶边到脚底下 DOCK_BELOW');
  assert.deepEqual(right.rect, { x: 1440 - w, y: visible.y, width: w, height: 600 + DOCK_BELOW - visible.y });
  assert.deepEqual([left.edges, right.edges], [{ left: true, right: false, top: true, bottom: false }, { left: false, right: true, top: true, bottom: false }]);
  assert.equal(windowFor(at(SIZE / 2, 600, 'left'), visible, 80).bubble, null, '探头时没有头顶那块');
  assert.deepEqual(hitSurfaces({ ...left, tucked: 'left' }), [{ id: 'butler', x: 0, y: 600 - visible.y - PEEK_HIT.up, width: PEEK_HIT.width, height: PEEK_HIT.height }], '只有贴边那一块可点，其余透明处穿过去');
  assert.deepEqual(hitSurfaces({ ...right, tucked: 'right' }), [{ id: 'butler', x: w - PEEK_HIT.width, y: 600 - visible.y - PEEK_HIT.up, width: PEEK_HIT.width, height: PEEK_HIT.height }]);
  assert.deepEqual([PEEK_HIT.width, PEEK_HIT.height], [44, 56], '探头时能点的区域约 44×56 点');
  const low = windowFor(at(1440 - SIZE / 2, visible.y + visible.height - PAD, 'right'), visible);
  assert.deepEqual([low.rect.y + low.rect.height, low.edges.bottom], [visible.y + visible.height, true], '脚底贴近屏幕底边：窗口到可见区底边为止，那条边也是屏幕边');
});

test('轻点露出部分探出到安全位置；菜单「收起到边缘」按所在半区贴边', () => {
  const left = untuck(at(10, 600, 'left'), visible), right = untuck(at(1430, 600, 'right'), visible);
  assert.deepEqual([left.tucked, left.x], [null, SAFE + SIZE / 2]);
  assert.deepEqual([right.tucked, right.x], [null, 1440 - SAFE - SIZE / 2]);
  assert.ok(SAFE > TUCK_AT, '探出后不会立刻又被当成靠边');
  assert.equal(settle({ ...left }, visible).tucked, null);
  assert.equal(untuck(at(500, 600), visible).x, 500, '站着时无事发生');
  assert.equal(tuck(at(300, 600), visible).tucked, 'left');
  assert.equal(tuck(at(900, 600), visible).tucked, 'right');
  assert.equal(tuck(at(500, 10), visible).foot, visible.y + SIZE, '纵向夹在可见区');
  const phone = createButler({ x: 0, y: 0, width: 390, height: 844 }, { phone: true });
  assert.equal(phone.tucked, 'right');
  assert.equal(createButler(visible).tucked, null);
});

test('surfaces 与窗口求交、剔除空矩形、总数不超过 8', () => {
  const size = { width: 100, height: 100 };
  assert.deepEqual(surfaces(size, [{ id: 'a', x: -10, y: -10, width: 30, height: 30 }, { id: 'b', x: 90, y: 90, width: 50, height: 50 }]),
    [{ id: 'a', x: 0, y: 0, width: 20, height: 20 }, { id: 'b', x: 90, y: 90, width: 10, height: 10 }]);
  assert.deepEqual(surfaces(size, [{ id: 'out', x: 200, y: 0, width: 10, height: 10 }, { id: 'zero', x: 5, y: 5, width: 0, height: 9 }, { id: 'edge', x: 100, y: 0, width: 5, height: 5 }]), []);
  const many = Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, x: 0, y: 0, width: 10, height: 10 }));
  assert.equal(surfaces(size, many).length, MAX_SURFACES);
  const g = windowFor(at(700, 600), visible, 80), hits = hitSurfaces({ ...g, tucked: null });
  assert.deepEqual(hits.map(h => h.id), ['butler', 'panel']);
  assert.equal(hitSurfaces({ ...windowFor(at(700, 600), visible), tucked: null }).length, 1, '平时只有角色');
  for (const h of hits) assert.ok(h.x >= 0 && h.y >= 0 && h.x + h.width <= g.rect.width && h.y + h.height <= g.rect.height);
});

test('Mac 与 iPhone 的草稿参数：未配 Agent 省略 agent，iPhone 不带 text', () => {
  const agent = { provider: 'claude', model: 'x' };
  assert.deepEqual(draftTarget({ phone: false, project: 'p1', text: '你好', agent }), { draft: { project: 'p1', text: '你好', agent } });
  assert.deepEqual(draftTarget({ phone: false, project: 'p1', text: '你好', agent: null }), { draft: { project: 'p1', text: '你好' } });
  assert.deepEqual(draftTarget({ phone: true, project: 'p1', text: '忽略', agent }), { draft: { project: 'p1', agent } });
  assert.deepEqual(draftTarget({ phone: true, project: 'p1', agent: null }), { draft: { project: 'p1' } });
  assert.equal('agent' in draftTarget({ phone: false, project: 'p1', text: 'x', agent: null }).draft, false);
});

test('回车提交，Shift+Enter、输入法选词与空内容不提交', () => {
  assert.equal(isSubmit({ key: 'Enter' }, '你好'), true);
  assert.equal(isSubmit({ key: 'Enter', shiftKey: true }, '你好'), false);
  assert.equal(isSubmit({ key: 'Enter', isComposing: true }, '你好'), false);
  assert.equal(isSubmit({ key: 'Enter', keyCode: 229 }, '你好'), false);
  assert.equal(isSubmit({ key: 'Enter' }, '  \n'), false);
  assert.equal(isSubmit({ key: 'a' }, '你好'), false);
});

test('提交后清空的输入框可以填回上次的原文：空输入框里按 ↑ 或点恢复图标，有内容或没提交过就不行', () => {
  assert.equal(canRestore('', '刚才那句'), true, '空输入框且有上次的原文：显示恢复图标');
  assert.equal(canRestore('  \n', '刚才那句'), true);
  assert.equal(canRestore('', ''), false, '没提交过：不显示');
  assert.equal(canRestore('新的', '刚才那句'), false, '已有内容：不显示');
  assert.equal(isRestore({ key: 'ArrowUp' }, '', '刚才那句'), true);
  assert.equal(isRestore({ key: 'ArrowUp' }, '新的', '刚才那句'), false, '有内容时 ↑ 照常移动光标');
  assert.equal(isRestore({ key: 'ArrowUp' }, '', ''), false);
  assert.equal(isRestore({ key: 'ArrowUp', isComposing: true }, '', '刚才那句'), false, '输入法选词中不抢 ↑');
  assert.equal(isRestore({ key: 'ArrowUp', keyCode: 229 }, '', '刚才那句'), false);
  assert.equal(isRestore({ key: 'ArrowDown' }, '', '刚才那句'), false);
});

test('轻点按目录状态分支：ready 在 Mac 开输入框、在 iPhone 直达草稿；missing 弹准备；ambiguous 弹候选', () => {
  const tapped = (project, extra = {}) => tapAction({ phone: false, tucked: null, panel: null, project, ...extra });
  assert.equal(tapped({ status: 'ready', id: 'p' }), 'input');
  assert.equal(tapped({ status: 'ready', id: 'p' }, { phone: true }), 'draft');
  assert.equal(tapped({ status: 'missing' }), 'prepare');
  assert.equal(tapped({ status: 'missing', staleProjectId: 'x' }, { phone: true }), 'prepare', '手配的目录失效了也照常一键准备');
  assert.equal(tapped({ status: 'ambiguous', candidates: [] }), 'candidates');
  assert.equal(tapped({ status: 'unknown', message: '忙' }), 'unknown');
  assert.equal(tapped(null), 'none');
  assert.equal(tapped({ status: 'ready' }, { panel: 'input' }), 'close', '再点收起');
  assert.equal(tapped({ status: 'ready' }, { tucked: 'left', panel: 'menu' }), 'untuck', '半藏的先探出');
});

test('准备管家目录的结果：新排上的与复用的都在信箱里批，复用的可强制重新发起；明确拒绝、没发起与结果不明分开，都不强制', () => {
  assert.deepEqual(preparedOutcome({ ok: true, status: 'pending', actionId: 'a' }), { kind: 'open' });
  assert.deepEqual(preparedOutcome({ ok: true, status: 'reused', actionId: 'a', canForce: true }), { kind: 'reused', force: true });
  assert.deepEqual(preparedOutcome({ ok: true, status: 'exists' }), { kind: 'done' });
  assert.deepEqual(preparedOutcome({ ok: false, status: 'error', error: { message: '读不到控制面的待签' } }), { kind: 'error', text: '读不到控制面的待签', force: false },
    '查不到待签就不知道排没排着，重试不强制');
  assert.deepEqual(preparedOutcome({ ok: false, status: 'rejected', error: { message: '没有权限' } }), { kind: 'rejected', text: '没有权限', force: false });
  assert.deepEqual(preparedOutcome({ ok: false, status: 'unknown', error: { message: '请看 Coda 的信箱确认' } }), { kind: 'unknown', text: '请看 Coda 的信箱确认', force: false },
    '不知道排没排上：再试只走不带 force 的安全重入');
  assert.equal(preparedOutcome({ ok: false, status: 'error' }).text, '准备没有成功，请重试');
});

test('待签数：0 不显示，正数显示数字，未知是问号而不是 0', () => {
  assert.deepEqual(badgeOf(0), { show: false, text: '', unknown: false });
  assert.deepEqual(badgeOf(3), { show: true, text: '3', unknown: false });
  assert.equal(badgeOf(150).text, '99+');
  assert.deepEqual(badgeOf(null), { show: true, text: '?', unknown: true });
  assert.equal(badgeOf(undefined).text, '?');
  assert.equal(menuModel({ pendingCount: 0 }).waiting, '');
  assert.equal(menuModel({ pendingCount: 2 }).waiting, '2 项操作等你批准：在发起它的会话里，或在信箱里');
  assert.equal(menuModel({ pendingCount: null }).waiting, '等你批准的操作数暂时读不到');
});

test('菜单：最近会话至多 5 条，设置项只是一行路径提示，目录问题收在提示行', () => {
  const threads = Array.from({ length: 7 }, (_, i) => ({ id: `t${i}`, title: `会话${i}`, running: false, needsAction: false }));
  const model = menuModel({ threads, pendingCount: 1, project: { status: 'ready', id: 'p', missingControl: true, staleProjectId: 'gone' } });
  assert.equal(model.threads.length, 5);
  assert.equal(model.settingsHint, SETTINGS_HINT);
  assert.equal(SETTINGS_HINT, '改 Agent 和角色：在「设置 › 环境」里打开这台电脑的页面，展开「空间管家」。浮窗开关「显示空间管家」：Mac 在「设置 › 通用」，iPhone 在「设置」首页。');
  assert.deepEqual(model.hints, ['这个目录没有开启「控制面」插件，去它的环境页打开', '设置里的管家目录已不存在']);
  assert.deepEqual(menuModel({ threads: [], pendingCount: 0, project: { status: 'ready', id: 'p', missingControl: false } }).hints, []);
  assert.deepEqual(menuModel({ project: { status: 'missing' } }).hints, []);
  for (const project of [{ status: 'ready', id: 'p', staleProjectId: 'gone' }, { status: 'missing', staleProjectId: 'gone' },
    { status: 'ambiguous', candidates: [], staleProjectId: 'gone' }]) {
    assert.deepEqual(menuModel({ project }).hints, ['设置里的管家目录已不存在'], `${project.status} 也提示手配目录已失效`);
  }
});

test('角色帧路径映射：四个角色与四种动作，未知值回退', () => {
  assert.equal(spriteFrame('miyu', 'idle'), 'sprites/miyu/idle-1.webp');
  assert.equal(spriteFrame('codi', 'working', 0), 'sprites/codi/working-1.webp');
  assert.equal(spriteFrame('codi', 'working', 12), 'sprites/codi/working-2.webp');
  assert.equal(spriteFrame('lumi', 'wave', 24), 'sprites/lumi/wave-1.webp');
  assert.equal(spriteFrame('pina', 'waiting', 12), 'sprites/pina/waiting-2.webp');
  assert.equal(spriteFrame('nobody', 'dance'), 'sprites/pina/idle-1.webp');
  assert.equal(spriteState({}), 'idle');
  assert.equal(spriteState({ working: true }), 'working');
  assert.equal(spriteState({ working: true, waiting: true }), 'waiting');
  assert.equal(spriteState({ working: true, waiting: true, waving: true }), 'wave');
});

test('选屏按二维：中心点落在哪块屏就选哪块，不在屏上选重叠最大的，都不重叠选最近的；上下排列的屏幕也选得对', () => {
  const frame = (x, y, width, height, main = false) => ({ main, visible: { x, y: y + 25, width, height: height - 25 } });
  const side = [frame(0, 0, 1440, 900, true), frame(1440, 0, 1920, 1080)], stack = [frame(0, 0, 1440, 900, true), frame(0, -1080, 1920, 1080)];
  assert.equal(pickVisible(side, at(1500, 600)), side[1].visible);
  assert.equal(pickVisible(side, at(700, 600)), side[0].visible);
  assert.equal(pickVisible(stack, at(700, -300)), stack[1].visible, '上方那块：X 范围相同，只能靠 Y 分辨');
  assert.equal(pickVisible(stack, at(700, 600)), stack[0].visible);
  assert.equal(pickVisible(side, at(1440 + 20, 600)).x, 1440, '跨在两块屏的缝上：中心点所在的那块');
  assert.equal(pickVisible(side, at(5000, 600)), side[1].visible, '不在任何屏上：最近的那块');
  assert.equal(pickVisible(stack, at(700, -5000)), stack[1].visible);
  const lone = [frame(0, 0, 800, 600)];
  assert.equal(pickVisible(lone, at(-200, -200)), lone[0].visible, '换屏后角色落在屏外：放回剩下那块');
  assert.equal(pickVisible(side, null), side[0].visible, '还没有角色：主屏');
  assert.equal(pickVisible([], at(1, 1)), FALLBACK_VISIBLE);
  const pet = at(1300, 600), onSecond = pickVisible(side, pet);
  fit(pet, onSecond);
  assert.ok(pet.x >= onSecond.x + SIZE / 2 && pet.x <= onSecond.x + onSecond.width - SIZE / 2, '放回可见区');
});

// 多屏配置：并排、上下叠放、顶边错位；`main` 与「键盘焦点所在的屏」是不同的两块。
const frameOf = (x, y, width, height, main = false) => ({ main, frame: { x, y, width, height }, visible: { x, y: y + 25, width, height: height - 25 } });
const LAYOUTS = {
  并排: [frameOf(0, 0, 1440, 900, true), frameOf(1440, 0, 1920, 1080)],
  上下叠放: [frameOf(0, 0, 1440, 900, true), frameOf(0, -1080, 1920, 1080)],
  顶边错位: [frameOf(0, 0, 1440, 900, true), frameOf(1440, -300, 1920, 1080), frameOf(-1280, 120, 1280, 720)],
  主屏在右: [frameOf(-1920, 0, 1920, 1080), frameOf(0, 0, 1440, 900, true)],
};

test('拖动跨屏：指针减抓取偏移的候选落在哪块屏就用哪块屏摆；落在屏缝里取最近的；松手也按那块屏半藏', () => {
  const grab = { dx: 10, dy: -60 };                                          // 抓在角色身上：脚底在指针下方 60 点
  for (const [name, screens] of Object.entries(LAYOUTS)) {
    for (const target of screens) {
      const v = target.visible, mid = { x: v.x + v.width / 2, y: v.y + v.height / 2 };
      for (const start of screens) {
        const pet = createButler(start.visible), pointer = { x: mid.x + grab.dx, y: mid.y + grab.dy };
        assert.equal(dragTarget(pointer, grab, screens), v, `${name}：指针到了 ${JSON.stringify(v)}`);
        carry(pet, grab, pointer, dragTarget(pointer, grab, screens));
        assert.deepEqual([pet.x, pet.foot], [mid.x, mid.y], `${name}：从 ${JSON.stringify(start.visible)} 拖到 ${JSON.stringify(v)} 不被夹回原来的屏`);
        assert.equal(settle(pet, dragTarget(pointer, grab, screens)).tucked, null);
      }
    }
  }
  const side = LAYOUTS.并排, gap = { x: 1440 + 5000, y: 300 }, edge = { x: side[1].visible.x + SIZE / 2 + 5, y: 600 };
  assert.equal(dragTarget(gap, { dx: 0, dy: 0 }, side), side[1].visible, '候选在所有屏外：最近的那块');
  const pet = at(0, 0);
  carry(pet, { dx: 0, dy: 0 }, edge, dragTarget(edge, { dx: 0, dy: 0 }, side));
  assert.equal(settle(pet, dragTarget(edge, { dx: 0, dy: 0 }, side)).tucked, 'left', '贴边半藏以候选所在屏的左边为准（不是主屏的）');
  assert.ok(pet.x >= side[1].visible.x + SIZE / 2);
  const stacked = LAYOUTS.上下叠放, up = { x: 700, y: -500 };
  assert.deepEqual([carry(at(0, 0), { dx: 0, dy: 0 }, up, dragTarget(up, { dx: 0, dy: 0 }, stacked)).x, dragTarget(up, { dx: 0, dy: 0 }, stacked)], [700, stacked[1].visible], '上方那块屏');
});

test('首次放置留在宿主窗口所在的屏：窗口在非主屏就站在那块屏里、靠近窗口；读不到窗口退回主屏', () => {
  const window = { x: 1500, y: 700, width: SIZE + 2 * PAD, height: CHAR_H };
  for (const [name, screens] of Object.entries(LAYOUTS)) {
    for (const s of screens) {
      const v = s.visible, rect = { x: v.x + 200, y: v.y + 300, width: window.width, height: window.height }, boot = startup();
      assert.equal(firstScreen(rect, screens), v, `${name}：窗口所在的屏`);
      assert.equal(boot.read(structuredClone(screens), rect), 'start');
      assert.equal(boot.desk.x, v.x, `${name}：创建后仍在窗口所在的屏`);
      assert.equal(boot.desk.y, v.y);
      assert.deepEqual([boot.butler.x, boot.butler.foot, boot.butler.tucked], [rect.x + rect.width / 2, rect.y + rect.height - PAD, null], '靠近窗口当前的位置');
    }
    const fallback = startup();
    fallback.read(structuredClone(screens), null);
    assert.equal(fallback.desk.x, screens.find(s => s.main).visible.x, `${name}：读不到窗口：主屏`);
    assert.deepEqual([fallback.butler.x, fallback.butler.foot], [createButler(screens.find(s => s.main).visible).x, createButler(screens.find(s => s.main).visible).foot]);
  }
  const lone = LAYOUTS.并排, corner = startup();
  corner.read(structuredClone(lone), { x: lone[1].visible.x + lone[1].visible.width - 10, y: lone[1].visible.y, width: REVEAL, height: SIZE });
  assert.ok(corner.butler.x <= lone[1].visible.x + lone[1].visible.width - SIZE / 2 && corner.butler.foot >= lone[1].visible.y + SIZE, '窗口贴在屏边或屏顶：夹进可见区');
  assert.deepEqual(anchorOf({ x: 100, y: 200, width: 144, height: 136 }), { x: 172, foot: 328 });
});

// 重载：页面里的角色没了，只剩宿主窗口；由窗口还原出的角色再算窗口，脚底与所贴的边要和重载前一致，再重载一次也不动（windowFor 与 standOf 互为逆运算）。
// 贴边窗口一律还原成那一侧的探头（窗口分不出站着还是探头）；其余窗口还原成站着。
const reloaded = (rect, screens, phone) => { const boot = startup({ phone }); assert.equal(boot.read(structuredClone(screens), rect), 'start'); return boot.butler; };
const sideOf = (butler, v) => butler.tucked ?? dockOf(butler.x, v);

test('重载还原站位：Mac 的探头、站在贴边那一带、站在屏幕中间、开着气泡，左右两侧，连续重载两次脚底、所贴的边与是否探头都不变', () => {
  const screens = [{ main: true, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible }], w = dockWidth(visible), foot = 520;
  const states = { 探头: [dock => at(dock === 'left' ? SIZE / 2 : 1440 - SIZE / 2, foot, dock), 0], 站在贴边那一带: [dock => at(dock === 'left' ? visible.x + SAFE + SIZE / 2 : 1440 - SAFE - SIZE / 2, foot), 0],
    站在贴边那一带开着气泡: [dock => at(dock === 'left' ? visible.x + SAFE + SIZE / 2 : 1440 - SAFE - SIZE / 2, foot), 90], 站在屏幕中间: [dock => at(dock === 'left' ? 500 : 940, foot), 0], 站在屏幕中间开着气泡: [dock => at(dock === 'left' ? 500 : 940, foot), 90] };
  for (const [name, [make, panel]] of Object.entries(states)) {
    for (const dock of ['left', 'right']) {
      const before = make(dock), side = sideOf(before, visible), rect = windowFor(before, visible, panel).rect;
      const first = reloaded(rect, screens, false), second = reloaded(windowFor(first, visible).rect, screens, false);
      assert.equal(first.foot, foot, `${name}（${dock}）：脚底`);
      assert.equal(sideOf(first, visible), side, `${name}（${dock}）：所贴的边`);
      assert.equal(first.tucked, side, `${name}（${dock}）：贴边窗口还原成那一侧的探头，其余站着`);
      if (side) assert.deepEqual(windowFor(first, visible).rect, { x: dock === 'left' ? 0 : 1440 - w, y: visible.y, width: w, height: foot + DOCK_BELOW - visible.y }, `${name}（${dock}）：还是那个贴边窗口`);
      else assert.equal(first.x, before.x, `${name}（${dock}）：水平位置`);
      assert.deepEqual(second, first, `${name}（${dock}）：第二次重载不再变`);
    }
  }
});

test('重载还原站位：iPhone 重载总是回到右侧探头，贴边、站立、开着气泡的窗口连续重载两次都不变', () => {
  const v = { x: 0, y: 47, width: 390, height: 763 }, screens = [{ main: true, frame: { x: 0, y: 0, width: 390, height: 844 }, visible: v }];
  const start = reloaded(null, screens, true);
  assert.equal(start.tucked, 'right');
  for (const [name, butler, panel] of [['右侧探头', start, 0], ['左侧探头', at(SIZE / 2, 400, 'left'), 0], ['站立', at(195, 400), 0], ['开着气泡', at(195, 400), 90]]) {
    const first = reloaded(windowFor(butler, v, panel).rect, screens, true), second = reloaded(windowFor(first, v).rect, screens, true);
    assert.deepEqual(first, start, `${name}：重载回到默认的右侧探头`);
    assert.deepEqual(windowFor(second, v), windowFor(start, v), `${name}：第二次重载窗口不变`);
  }
  assert.deepEqual(standOf(windowFor(start, v).rect, v), { x: v.x + v.width - SIZE / 2, foot: start.foot, tucked: 'right' }, '右侧探头的窗口还原回右侧探头与脚底');
});

test('指针只用宿主坐标系：实际窗口原点加页面内坐标；窗口矩形要完整才可用', () => {
  assert.deepEqual(pointerOf({ x: 1440, y: -300 }, { x: 70, y: 90, screenX: 99999, screenY: -99999 }), { x: 1510, y: -210 });
  assert.equal(isRect({ x: 0, y: 0, width: 10, height: 10 }), true);
  for (const bad of [null, undefined, {}, { x: 0, y: 0, width: 10 }, { x: NaN, y: 0, width: 1, height: 1 }]) assert.equal(isRect(bad), false);
});

test('哪些时刻立刻重读屏幕：获得焦点、pageshow、回到可见；进入后台不读', () => {
  assert.equal(rereadsScreens('focus'), true);
  assert.equal(rereadsScreens('pageshow'), true);
  assert.equal(rereadsScreens('visibilitychange', 'visible'), true);
  assert.equal(rereadsScreens('visibilitychange', 'hidden'), false);
  assert.equal(rereadsScreens('blur'), false);
});

test('启动：screens() 没回、失败或返回 [] 都不创建角色、忽略手势；第一次非空才启动，iPhone 半藏在真实屏幕里；之后重读 [] 或失败沿用上一份', () => {
  const phoneVisible = { x: 0, y: 47, width: 390, height: 763 }, phoneScreens = [{ main: true, frame: { x: 0, y: 0, width: 390, height: 844 }, visible: phoneVisible }];
  const boot = startup({ phone: true }), calls = [];
  const hands = boot.gestures({ tap: () => calls.push(`tap ${boot.butler.tucked}`), drag: { start: () => calls.push(`drag ${boot.butler.x}`) } });
  assert.equal(boot.booting, true);
  assert.equal(boot.butler, null);
  assert.doesNotThrow(() => { hands.tap(); hands.drag.start({ x: 380, y: 560 }); }, 'screens() 还没回时来的手势不碰还没有的角色');
  for (const reply of [null, []]) {
    assert.equal(boot.read(reply), 'keep', `screens() ${reply ? '返回 []' : '失败'}：停在启动期间`);
    assert.equal(boot.butler, null, '没有屏幕列表不创建角色，也就没有帧循环、不提交几何');
  }
  hands.tap();
  assert.deepEqual(calls, [], '启动之前的手势一律忽略');

  assert.equal(boot.read(phoneScreens), 'start', '重读拿到非空列表：恢复、启动');
  assert.equal(boot.booting, false);
  assert.equal(boot.butler.tucked, 'right', 'iPhone 一开始半藏在右边');
  const { rect } = windowFor(boot.butler, boot.desk);
  assert.ok(rect.x >= phoneVisible.x && rect.y >= phoneVisible.y && rect.x + rect.width <= phoneVisible.x + phoneVisible.width && rect.y + rect.height <= phoneVisible.y + phoneVisible.height,
    `半藏的窗口 ${JSON.stringify(rect)} 在 iPhone 屏幕的可见区 ${JSON.stringify(phoneVisible)} 里`);
  for (const reply of [[], null]) {
    assert.equal(boot.read(reply), 'keep');
    assert.equal(boot.screens, phoneScreens, `重读${reply ? '返回 []' : '失败'}：沿用上一份屏幕列表`);
    assert.equal(boot.desk, phoneVisible);
  }
  hands.tap();
  assert.deepEqual(calls, ['tap right'], '启动之后手势照常处理');

  const landscape = { x: 0, y: 0, width: 844, height: 340 };
  assert.equal(boot.read([{ main: true, frame: { x: 0, y: 0, width: 844, height: 390 }, visible: landscape }]), 'fit', '之后的非空列表：把角色夹回当前屏');
  assert.ok(boot.butler.x <= landscape.width - SIZE / 2 && boot.butler.foot <= landscape.height - PAD, '横过来后脚底夹回新的可见区');
});

test('iPhone（宿主照单应用坐标）：screens() 先失败、再返回 []、最后回来，启动 → 半藏放置 → 轻点展开（不再发 place），提交的每个窗口都在真实屏幕的可见区内', async () => {
  const phoneVisible = { x: 0, y: 47, width: 390, height: 763 }, phoneScreens = [{ main: true, frame: { x: 0, y: 0, width: 390, height: 844 }, visible: phoneVisible }];
  let window = { x: 358, y: 500, width: REVEAL, height: SIZE };              // 宿主保留着上次半藏在右边的窄窗口，视口就是它
  const places = [];
  const queue = geometryQueue({ place: async rect => { places.push(rect); window = { ...rect }; return { ...rect }; }, layout: async () => {}, view: () => ({ width: window.width, height: window.height }) });
  const boot = startup({ phone: true }), project = { status: 'ready' };
  let started = false;
  const read = list => { if (boot.read(list) === 'start') started = true; };      // butler.js 的 readScreens：返回 start 才有帧循环
  let drawn = null, motion = motionOf();
  const frames = async n => {
    for (let i = 0; started && i < n; i++) {
      const out = present(queue, boot.butler, boot.desk, 0, spriteFrame('pina', 'idle'), motion);
      drawn = out.at; motion = advance(motion, out); queue.applied(drawn); await queue.idle;
    }
  };
  const tap = boot.gestures({ tap: () => {                                     // butler.js 的 tap：按 tapAction 的结果做（iPhone 没有气泡）
    if (tapAction({ phone: true, tucked: boot.butler.tucked, panel: null, project }) === 'untuck') untuck(boot.butler, boot.desk);
  } }).tap;
  const isOnVisible = rect => rect.x >= phoneVisible.x && rect.y >= phoneVisible.y && rect.x + rect.width <= phoneVisible.x + phoneVisible.width && rect.y + rect.height <= phoneVisible.y + phoneVisible.height;

  for (const reply of [null, []]) { read(reply); await frames(3); }
  assert.deepEqual(places, [], 'screens() 失败或返回 []：不按后备屏幕提交窗口');
  read(phoneScreens); await frames(3);
  assert.equal(places.length, 1, '启动：提交半藏的窗口');
  assert.deepEqual([places[0].x + places[0].width, places[0].width], [phoneVisible.width, dockWidth(phoneVisible)], '启动时探头在右边的贴边窗口');
  assert.equal(drawn.tucked, 'right');
  tap(); await frames(3);
  assert.equal(places.length, 1, `轻点展开只在页面里接着姿态走、换命中区域，不发 place（提交了 ${places.length} 次）`);
  assert.deepEqual([drawn.tucked, drawn.posed], [null, true], '展开：从探头的姿态接着走');
  await frames(90);
  assert.equal(places.length, 1);
  assert.deepEqual(drawn.pose, { x: dockWidth(phoneVisible) - SAFE - SIZE / 2, y: boot.butler.foot - phoneVisible.y, a: 0, m: 1 }, '站好在贴边窗口里离边 SAFE 的位置');
  for (const rect of places) assert.ok(isOnVisible(rect), `窗口 ${JSON.stringify(rect)} 出了 iPhone 屏幕的可见区 ${JSON.stringify(phoneVisible)}`);
});

const flush = () => new Promise(resolve => setImmediate(resolve));
const rectOf = (x, y, width, height) => ({ x, y, width, height });

const setup = (seen, { clamp } = {}) => {
  const gates = [], layouts = [], state = { seen, now: 0 };                   // state.now：队列的毫秒时钟（place 被拒绝后的退避按它）
  const queue = geometryQueue({ place: rect => new Promise((resolve, reject) => { gates.push({ rect, resolve, reject }); }),
    layout: async layout => { layouts.push(layout.surfaces); }, view: () => state.seen, now: () => state.now });
  return { gates, layouts, state, queue };
};
const sizeOf = rect => ({ width: rect.width, height: rect.height });
// 页面的一帧：show 决定怎么摆，写进 DOM 后 applied 交回队列，队列才提交。
const step = (queue, g) => { const at = queue.show(g); queue.applied(at); return at; };
const insideSize = (surfacesList, size) => surfacesList.every(h => h.x >= 0 && h.y >= 0 && h.x + h.width <= size.width && h.y + h.height <= size.height);

test('几何提交串行：在飞时只留最新，旧的不覆盖新的，相同的不重复，失败可重试', async () => {
  const { gates, state, queue } = setup({ width: 9999, height: 9999 });
  const g = n => ({ rect: rectOf(n, 0, 144, 136), sprite: 8, foot: { x: 72, y: 128 }, bubble: null, edges: { left: false, right: false, top: false, bottom: false } });
  step(queue, g(1));
  const first = queue.idle;
  for (const n of [2, 3, 4]) step(queue, g(n));
  await flush();
  assert.deepEqual(gates.map(x => x.rect.x), [1], '在飞时后来的不并发提交');
  gates[0].resolve(rectOf(1, 0, 144, 136));
  await flush();
  assert.deepEqual(gates.map(x => x.rect.x), [1, 4], '中间的 2、3 被合并掉');
  gates[1].resolve(rectOf(4, 0, 144, 136));
  await first;
  step(queue, g(4));
  await flush();
  assert.equal(gates.length, 2, '与已提交相同的不重复提交');
  step(queue, g(5));
  await flush();
  gates[2].reject(new Error('place 失败'));
  await flush();
  step(queue, g(5));                                                          // 失败后的下一帧：先恢复旧摆位，不重试
  await flush();
  assert.equal(gates.length, 3);
  step(queue, g(5));
  await flush();
  assert.equal(gates.length, 3, '退避期内不重试');
  state.now += LAYOUT_RETRY;
  step(queue, g(5));
  await flush();
  assert.equal(gates.length, 4, '失败的不算已提交，退避到点再试');
  gates[3].resolve(rectOf(5, 0, 144, 136));
});

test('扩窗先提交、视口生效后才挪页面；缩窗先挪好再提交；place 的回传是实际窗口', async () => {
  const { gates, layouts, state, queue } = setup({ width: 144, height: 136 });
  const standing = at(700, 600), visible = { x: 0, y: 25, width: 1440, height: 800 };
  const small = { ...windowFor(standing, visible, 0), tucked: null }, big = { ...windowFor(standing, visible, 80), tucked: null };
  step(queue, small); await flush(); gates[0].resolve(small.rect); await flush();
  assert.deepEqual(queue.actual, small.rect);
  const grow = step(queue, big);
  await flush();
  assert.deepEqual(gates[1].rect, big.rect, '先提交扩大的窗口');
  assert.deepEqual([grow.shown, grow.bubble], [null, null], '提交在飞、原点也要变：先藏着（画在旧窗口里会错位），头顶那块也不摆');
  gates[1].resolve(big.rect); await flush();
  assert.equal(step(queue, big).bubble, null, '回传到了但视口还没生效（innerWidth 还是旧的）：仍不摆');
  state.seen = sizeOf(big.rect);
  const done = step(queue, big);
  assert.deepEqual(done.bubble, big.bubble, '视口生效后才摆到最终位置');
  assert.deepEqual(spriteOf(done), { x: big.sprite, y: big.foot.y - SIZE });
  await flush();
  assert.ok(layouts.at(-1).some(h => h.id === 'panel'), '呈现变了，命中区域跟着换成同一份');
  // 收起（缩窗）：原点也变了，最终位置画在还没缩的旧窗口里会错位，窗口同步之前先藏着，同时提交
  const shrink = step(queue, small);
  assert.equal(shrink.shown, null, '缩窗且原点变了：窗口没同步前先藏着，不在旧的大窗口里错位');
  await flush();
  assert.deepEqual(gates[2].rect, small.rect);
  // place 回传被夹小的矩形：以它为准，页面与命中区域都按这个视口摆
  const clamped = rectOf(small.rect.x + 40, small.rect.y, 100, 136);
  gates[2].resolve(clamped); state.seen = sizeOf(clamped); await flush();
  assert.deepEqual(queue.actual, clamped);
  const squeezed = step(queue, small);
  assert.equal(squeezed.shown, null, '视口放不下整只小人：先藏着，不画半截');
  await flush();
  assert.ok(insideSize(layouts.at(-1), sizeOf(clamped)), '命中区域在实际视口内');
});

test('只按页面已应用的那份提交：show 不发任何东西，应用之后才发 place；place 回包后命中区域仍是已画的那份，画了新的才换', async () => {
  const { gates, layouts, state, queue } = setup({ width: 144, height: 136 });
  const small = { ...windowFor(at(700, 600), visible, 0), tucked: null }, big = { ...windowFor(at(700, 600), visible, 80), tucked: null };
  step(queue, small); await flush(); gates[0].resolve(small.rect); await flush();
  const grow = queue.show(big);
  await flush();
  assert.equal(gates.length, 1, '还没应用：不发 place');
  queue.applied(grow); await flush();
  assert.deepEqual(gates[1].rect, big.rect, '应用之后才发');
  state.seen = sizeOf(big.rect);                                              // 视口抢在回包前生效
  gates[1].resolve(big.rect); await flush();
  assert.deepEqual(layouts.at(-1), hitOf(grow), '回包后：命中区域仍是页面画着的那份（还没有气泡）');
  assert.ok(!layouts.at(-1).some(h => h.id === 'panel'));
  const open = step(queue, big); await flush();
  assert.ok(open.bubble, '下一帧画出气泡');
  assert.deepEqual(layouts.at(-1), hitOf(open), '画了之后命中区域才换成带气泡的那份');
  const shrink = queue.show(small);                                           // 缩窗：安全摆位先应用，再发 place
  await flush();
  assert.equal(gates.length, 2);
  queue.applied(shrink); await flush();
  assert.deepEqual(gates[2].rect, small.rect);
});

test('输入框在气泡第一次实际可见的那一帧聚焦一次：扩窗晚到也一样；可见之前关掉就不聚焦', async () => {
  const small = { ...windowFor(at(700, 600), visible, 0), tucked: null }, big = { ...windowFor(at(700, 600), visible, 44), tucked: null };
  const { gates, state, queue } = setup(sizeOf(small.rect));
  step(queue, small); await flush(); gates[0].resolve(small.rect); await flush();
  const focus = inputFocus(), focused = [];
  const frame = (panel, g) => focused.push(focus.frame(panel, step(queue, g).bubble));
  focus.open('input');
  frame('input', big); await flush();                                         // 扩窗在飞：气泡藏着
  gates[1].resolve(big.rect); await flush();
  frame('input', big);                                                        // 回包到了，视口还没生效
  state.seen = sizeOf(big.rect);
  frame('input', big); frame('input', big); frame('input', big);
  assert.deepEqual(focused, [false, false, true, false, false], '气泡可见的那一帧恰好聚焦一次');
  const closing = inputFocus(), seen = [];
  closing.open('input');
  seen.push(closing.frame('input', null));                                    // 还藏着
  seen.push(closing.frame(null, big.bubble));                                 // 用户先关掉了（place 失败恢复旧摆位时，呈现里可能仍有旧气泡）
  seen.push(closing.frame(null, null));
  closing.open('menu');
  seen.push(closing.frame('menu', big.bubble));
  assert.deepEqual(seen, [false, false, false, false], '可见之前关掉：不聚焦，之后开菜单也不聚焦');
  closing.open('input');
  assert.equal(closing.frame('input', big.bubble), true, '重新打开输入：可见的那一帧聚焦');
});

test('place 回传为空：沿用已确认的旧窗口，命中区域始终跟着画面，扩窗仍待提交、之后再试，宿主恢复后气泡出现', async () => {
  const { gates, layouts, state, queue } = setup({ width: 144, height: 136 });
  const visible = { x: 0, y: 25, width: 1440, height: 800 };
  const small = { ...windowFor(at(700, 600), visible, 0), tucked: null }, big = { ...windowFor(at(700, 600), visible, 80), tucked: null };
  step(queue, small); await flush(); gates[0].resolve(small.rect); await flush();
  assert.equal(layouts.length, 1);
  const grow = step(queue, big); await flush();
  gates[1].resolve(null); await flush();                                     // 宿主没改窗口，也没有回传
  assert.deepEqual(queue.actual, small.rect, '仍用已确认的旧窗口');
  assert.deepEqual(layouts.at(-1), hitOf(grow), '命中区域是页面画着的那份（留在旧视口里），不是扩窗后的');
  assert.ok(insideSize(layouts.at(-1), sizeOf(small.rect)), '命中区域留在旧视口内');
  const rest = step(queue, big);                                               // 失败后的下一帧：恢复旧摆位
  await flush();
  assert.equal(gates.length, 2);
  assert.deepEqual(spriteOf(rest), { x: small.sprite, y: small.foot.y - SIZE });
  state.now += LAYOUT_RETRY;
  const retry = step(queue, big);                                              // 退避到点的那一帧：目标仍待提交，不因为去重而不再提交
  await flush();
  assert.equal(gates.length, 3);
  assert.deepEqual(gates[2].rect, big.rect);
  assert.equal(retry.bubble, null);
  assert.deepEqual(layouts.at(-1), hitOf(retry));
  gates[2].resolve(big.rect); await flush();
  state.seen = sizeOf(big.rect);
  assert.deepEqual(step(queue, big).bubble, big.bubble, '宿主正常回传、视口生效：扩窗恢复，气泡显示');
  await flush();
  assert.ok(layouts.at(-1).some(h => h.id === 'panel'));
  const failing = setup({ width: 144, height: 136 });
  const first = step(failing.queue, small); await flush(); failing.gates[0].reject(new Error('place 失败')); await flush();
  assert.deepEqual(failing.layouts, [hitOf(first)], 'place 失败：命中区域仍是页面画着的那一份');
  assert.equal(failing.queue.actual, null);
});

test('向左探头的提交失败：窗口要挪时探头先藏着（身子不进屏幕），失败后页面恢复成与旧窗口、旧命中区域配套的那份，目标仍待提交，之后重试成功再探头', async () => {
  const { gates, layouts, state, queue } = setup({ width: 144, height: 136 });
  const standing = { ...windowFor(at(300, 600), visible, 0), tucked: null }, left = { ...windowFor(at(SIZE / 2, 600, 'left'), visible), tucked: 'left' };
  const home = { x: standing.sprite, y: standing.foot.y - SIZE };
  step(queue, standing); await flush(); gates[0].resolve(standing.rect); await flush();
  const oldHit = layouts.at(-1);
  const out = step(queue, left);                                              // 换到贴边窗口在飞：窗口原点还没到，探头画不得
  await flush();
  assert.deepEqual([out.shown, out.tucked], [null, null], '窗口原点还没挪到贴边处：探头先藏着，不画到屏幕中部，也不把身子画出来');
  assert.deepEqual(layouts.at(-1), [], '藏着时一处都不接');
  assert.deepEqual(gates[1].rect, left.rect);
  gates[1].resolve(null); await flush();                                      // 宿主保留旧窗口，没有回传
  const restored = step(queue, left);                                          // 失败后的下一帧
  await flush();
  assert.equal(restored.tucked, null, '探头的呈现撤回');
  assert.deepEqual(spriteOf(restored), home, '小人回到旧窗口里原来的位置');
  assert.deepEqual(queue.actual, standing.rect);
  assert.deepEqual(layouts.at(-1), oldHit, '命中区域换回旧的那份，与摆回去的小人配套');
  assert.equal(gates.length, 2, '这一帧不重试');
  state.now += LAYOUT_RETRY;
  const retry = step(queue, left);                                             // 退避到点的那一帧：目标仍待提交，重试
  await flush();
  assert.equal(gates.length, 3);
  assert.equal(retry.shown, null, '重试在飞：又先藏着');
  gates[2].resolve(left.rect); state.seen = sizeOf(left.rect); await flush();
  const done = step(queue, left);
  assert.deepEqual([done.tucked, done.pose], ['left', { x: -PLACEHOLDER_PEEK, y: 600 - visible.y, a: PEEK_ANGLE, m: -1 }], '到位后探头：脚底在屏幕左边外、镜像后往右歪');
  await flush();
  assert.deepEqual(layouts.at(-1), [{ id: 'butler', x: 0, y: 600 - visible.y - PEEK_HIT.up, width: PEEK_HIT.width, height: PEEK_HIT.height }], '命中区域换成贴边露出的头那一块');
});

test('收起已显示的气泡（宿主同步缩窗、回包延迟）：先画安全摆位、再交它的命中区域、最后才发 place，整个过程每一步命中区域都与画面一致', async () => {
  const open = { ...windowFor(at(700, 600), visible, 80), tucked: null }, closed = { ...windowFor(at(700, 600), visible, 0), tucked: null };
  const host = { hit: null, window: null, view: sizeOf(open.rect) }, replies = [], log = [];
  const queue = geometryQueue({
    place: rect => { log.push('place'); host.window = { ...rect }; host.view = sizeOf(rect); return new Promise(resolve => replies.push(() => resolve({ ...rect }))); },   // 当下就改窗口和视口，回包晚到
    layout: async ({ surfaces }) => { log.push('layout'); host.hit = surfaces; },
    view: () => host.view,
  });
  let drawn = null;
  const frame = g => { drawn = step(queue, g); };
  const same = label => { assert.deepEqual(host.hit, hitOf(drawn), `${label}：命中区域与画面不一致`); assert.ok(insideSize(host.hit, host.view), `${label}：命中区域出了视口`); };
  frame(open); same('第一帧'); replies.shift()(); await flush(); same('回包');
  frame(open); same('气泡已显示');
  assert.ok(drawn.bubble);
  log.length = 0;
  frame(closed); same('收起的那一帧');
  assert.deepEqual(log, ['layout', 'place'], '先交安全摆位的命中区域，再发 place');
  assert.deepEqual(host.window, closed.rect, '宿主当下就缩了窗口');
  await flush(); same('place 在飞');
  for (let i = 0; i < 3; i++) { frame(closed); await flush(); same(`回包之前的第 ${i + 1} 帧`); }
  replies.shift()(); await flush(); same('回包到了、还没画下一帧');
  frame(closed); await flush(); same('回包后的下一帧');
  assert.deepEqual([drawn.bubble, spriteOf(drawn)], [null, { x: closed.sprite, y: closed.foot.y - SIZE }], '收好了，小人在最终位置');
});

test('气泡从高缩到矮时 place 返回空：恢复旧摆位后画出的气泡、尖角与命中区域是同一份，仍是旧的高气泡', async () => {
  const tall = { ...windowFor(at(700, 600), visible, 300), tucked: null }, short = { ...windowFor(at(700, 600), visible, 80), tucked: null };
  const { gates, layouts, state, queue } = setup(sizeOf(tall.rect));
  step(queue, tall); await flush(); gates[0].resolve(tall.rect); await flush();
  assert.deepEqual(step(queue, tall).bubble, tall.bubble);
  const shrinking = step(queue, short);                                      // 缩窗在飞、原点也变了：窗口同步之前先藏着
  await flush();
  assert.deepEqual([shrinking.shown, shrinking.bubble, shrinking.caret], [null, null, null]);
  gates[1].resolve(null); await flush();                                     // 宿主保留旧窗口
  const restored = step(queue, short);                                        // 画的就是这一份
  await flush();
  assert.deepEqual(restored.bubble, tall.bubble, '气泡仍是旧窗口里的高气泡');
  assert.deepEqual(restored.caret, { x: tall.caret, y: tall.bubble.y + tall.bubble.height }, '尖角跟着旧气泡');
  const panel = layouts.at(-1).find(h => h.id === 'panel');
  assert.deepEqual(panel, { id: 'panel', ...restored.bubble }, '命中区域与画出的气泡一致');
  assert.deepEqual(hitOf(restored), layouts.at(-1));
  assert.equal(state.seen.height, tall.rect.height);
  // 翻转的气泡：尖角在气泡下沿以外一侧，也按呈现的那份
  const flipped = { ...windowFor(at(700, SIZE + visible.y + 10), visible, 90), tucked: null };
  assert.equal(flipped.flipped, true);
  assert.deepEqual(landing(flipped, [sizeOf(flipped.rect)]).caret, { x: flipped.caret, y: flipped.bubble.y });
});

const prepareSetup = () => {
  const timers = new Map(), sent = [], done = [], sends = [];
  let id = 0;
  const flow = prepareFlow({ send: message => { sent.push(message); const d = {}; sends.push(new Promise((resolve, reject) => Object.assign(d, { resolve, reject }))); sends.at(-1).d = d; return sends.at(-1); },
    setTimer: (fn, ms) => { timers.set(++id, { fn, ms }); return id; }, clearTimer: handle => timers.delete(handle), done: outcome => done.push(outcome) });
  return { flow, timers, sent, done, sends };
};

test('准备管家目录：发送被拒是没发起、等不到回复是结果不明，都可以再试；回复先到则不再超时', async () => {
  const { flow: f, timers, sent, done, sends } = prepareSetup();
  const first = f.start(false);
  sends[0].d.reject(new Error('页面已断开'));
  await first;
  assert.deepEqual(done.pop(), { kind: 'error', text: '没发出去：页面已断开', force: false });
  assert.equal(timers.size, 0, '发送失败后超时被撤掉');
  f.start(true);
  assert.deepEqual(sent.at(-1), { type: 'prepareProject', request: 2, force: true });
  assert.equal([...timers.values()][0].ms, 20000);
  [...timers.values()][0].fn();                                            // 一直没有回复
  assert.deepEqual(done.pop(), { kind: 'unknown', text: '等了很久没有回音', force: false });
  assert.equal(timers.size, 0);
  f.reply({ request: 2, ok: true, status: 'pending', actionId: 'a' });
  assert.equal(done.length, 0, '超时后迟到的回复不再处理');
  f.start(false);
  assert.deepEqual(sent.at(-1), { type: 'prepareProject', request: 3 });
  f.reply({ request: 3, ok: true, status: 'pending', actionId: 'a' });
  assert.deepEqual(done.pop(), { kind: 'open' });
  assert.equal(timers.size, 0);
  f.reply({ request: 3, ok: false, status: 'error' });
  assert.equal(done.length, 0, '没有在等的时候回复被忽略');
  f.start(false); f.start(false);                                          // 重复开始只留一个计时
  assert.equal(timers.size, 1);
});

test('准备管家目录的轮次：旧一轮的计时、发送失败与迟到回复都结束不了新一轮；只有回显当前 request 的回复算数；stop 后什么也不收', async () => {
  const { flow: f, timers, done, sends } = prepareSetup();
  f.start(false);                                                          // 第 1 轮：一直在发
  const [old] = [...timers.values()];
  f.start(false);                                                          // 第 2 轮开始，第 1 轮作废
  old.fn();                                                                // 第 1 轮的计时（宿主没撤掉也一样）
  sends[0].d.reject(new Error('断了'));                                    // 第 1 轮的发送失败
  await flush();
  f.reply({ request: 1, ok: true, status: 'pending', actionId: 'old' });  // 第 1 轮迟到的回复
  f.reply({ ok: true, status: 'pending', actionId: 'none' });             // 没带 request 的
  assert.equal(done.length, 0, 'round 2 is still waiting');
  assert.equal(timers.size, 1);
  f.reply({ request: 2, ok: false, status: 'unknown', error: { message: '不明' } });
  assert.deepEqual(done.pop(), { kind: 'unknown', text: '不明', force: false });
  f.start(false);                                                          // 第 3 轮：目录已就绪
  f.stop();
  assert.equal(timers.size, 0, 'the wait is over');
  sends[2].d.reject(new Error('断了'));
  await flush();
  f.reply({ request: 3, ok: true, status: 'pending', actionId: 'late' });
  assert.equal(done.length, 0, 'nothing after stop');
});

// MARK: 帧图加载、半藏露出的那一截、启动不卡屏幕列表

const loaderSetup = () => {
  const pending = [], shows = [], clock = { now: 0 };
  const loader = spriteLoader({ load: path => new Promise((resolve, reject) => { pending.push({ path, resolve, reject }); }), show: src => shows.push(src), now: () => clock.now });
  return { loader, pending, shows, clock };
};
const A = spriteFrame('pina', 'idle', 0), B = spriteFrame('pina', 'working', 0), C = spriteFrame('miyu', 'idle', 0);

test('帧图没加载好先显示占位，加载好才换成真实帧；换帧时新帧没好就继续显示上一张好帧', async () => {
  const { loader, pending, shows } = loaderSetup();
  loader.draw('pina', A);
  assert.equal(loader.src, placeholder('pina'), '第一次画就有图：占位');
  assert.equal(pending.length, 1);
  loader.draw('pina', A);
  assert.equal(pending.length, 1, '同一张在加载中不重复发起');
  pending[0].resolve(); await flush();
  loader.draw('pina', A); loader.shown(A);
  assert.equal(loader.src, A);
  loader.draw('pina', B);
  assert.equal(loader.src, A, '新帧还没好：继续显示上一张好帧，不回占位');
  pending[1].resolve(); await flush();
  loader.draw('pina', B);
  assert.equal(loader.src, B);
  assert.deepEqual(shows, [placeholder('pina'), A, B]);
});

test('预载失败：显示占位或上一张好帧，按退避重试，重试成功后切回真实角色', async () => {
  const { loader, pending, clock } = loaderSetup();
  loader.draw('pina', A); pending[0].reject(new Error('x')); await flush();
  assert.equal(loader.src, placeholder('pina'));
  for (const wait of [0, RETRY_FIRST - 1]) { clock.now = wait; loader.draw('pina', A); assert.equal(pending.length, 1, `退避期内（${wait} 毫秒）不重试`); }
  clock.now = RETRY_FIRST; loader.draw('pina', A);
  assert.equal(pending.length, 2, '到点重试');
  pending[1].reject(new Error('x')); await flush();
  clock.now = RETRY_FIRST + RETRY_FIRST * 2 - 1; loader.draw('pina', A);
  assert.equal(pending.length, 2, '第二次失败后退避翻倍');
  clock.now = RETRY_FIRST + RETRY_FIRST * 2; loader.draw('pina', A);
  assert.equal(pending.length, 3);
  pending[2].resolve(); await flush();
  loader.draw('pina', A);
  assert.equal(loader.src, A, '重试成功后切回真实角色');
  assert.deepEqual([1, 2, 3, 6, 7].map(retryAfter), [1000, 2000, 4000, 30000, 30000], '退避翻倍、封顶');
  assert.equal(RETRY_MAX, 30000);
});

test('显示端出错：退到上一张显示成功的帧，没有就用占位，这条路径当作失败、之后按退避重试', async () => {
  const { loader, pending, shows, clock } = loaderSetup();
  loader.draw('pina', A); pending[0].resolve(); await flush();
  loader.draw('pina', A); loader.shown(A);
  loader.draw('pina', B); pending[1].resolve(); await flush();
  loader.draw('pina', B);
  assert.equal(loader.src, B);
  loader.error(B);
  assert.equal(loader.src, A, '退到上一张好帧');
  loader.draw('pina', B);
  assert.equal(loader.src, A, '出错的帧不再当作已就绪');
  assert.equal(pending.length, 2, '退避期内不立刻重试');
  clock.now = RETRY_FIRST; loader.draw('pina', B);
  assert.equal(pending.length, 3);
  assert.equal(shows.at(-1), A);
  // 没有好帧：占位
  const second = loaderSetup();
  second.loader.draw('miyu', C); second.pending[0].resolve(); await flush();
  second.loader.draw('miyu', C);
  second.loader.error(C);
  assert.equal(second.loader.src, placeholder('miyu'));
  second.loader.error(placeholder('miyu'));
  assert.equal(second.loader.src, placeholder('miyu'), '占位出错不再退');
  loader.error(C);
  assert.equal(loader.src, A, '不是当前显示的那张的错误事件被忽略');
});

test('换角色时新角色的帧没好：继续显示上一张好帧；半藏露出的位置按显示的那张图走', async () => {
  const { loader, pending } = loaderSetup();
  loader.draw('pina', A); pending[0].resolve(); await flush();
  loader.draw('pina', A); loader.shown(A);
  loader.draw('miyu', C);
  assert.equal(loader.src, A);
  assert.deepEqual(stripOf(loader.src), STRIPS.pina);
  assert.deepEqual(stripOf(C), STRIPS.miyu);
  assert.deepEqual(stripOf(placeholder('codi')), { left: PLACEHOLDER.x + PLACEHOLDER.width - REVEAL, right: PLACEHOLDER.x });
  assert.ok(isPlaceholder(placeholder('lumi')) && !isPlaceholder(A));
});

test('配置还不知道时先摆占位、不摆 Pina；配置为 Miyu、Codi、Lumi 时启动期间只请求、只显示自己的素材，就绪后切过去', async () => {
  const view = { width: REVEAL, height: SIZE };                            // 宿主保留着半藏的窄窗口
  for (const who of ['miyu', 'codi', 'lumi']) {
    const loads = [], shows = [], settled = [];
    const sprites = spriteLoader({ load: path => new Promise(resolve => loads.push({ path, resolve })), show: src => shows.push(src), now: () => 0, settled: () => settled.push(1) });
    firstPaint({ sprites, character: null, view });
    assert.deepEqual(loads, [], `${who}：配置没到，什么都不请求`);
    assert.equal(sprites.src, placeholder(null), '先摆占位');
    firstPaint({ sprites, character: who, view });
    const idle = spriteFrame(who, 'idle', 0);
    assert.deepEqual(loads.map(load => load.path), [idle], '配置到了：立刻预载自己的 idle 第一帧');
    assert.equal(sprites.src, placeholder(who), '没就绪前仍是占位（换成这个角色的颜色）');
    loads[0].resolve(); await flush();
    assert.equal(settled.length, 1, '预载落定通知页面（启动期间没有帧循环）');
    const at = firstPaint({ sprites, character: who, view });
    assert.equal(sprites.src, idle, '就绪后切过去');
    assert.deepEqual(at, { x: -STRIPS[who].right, y: 0 }, '窄窗口里露出角色的一截');
    assert.ok(![...shows, ...loads.map(load => load.path)].some(src => src.includes('/pina/')), `${who}：从来不请求、不显示 Pina`);
  }
  assert.deepEqual(firstPaint({ sprites: spriteLoader({ load: () => new Promise(() => {}), show() {}, now: () => 0 }), character: null, view: { width: 144, height: 136 } }), { x: 0, y: 0 }, '窗口放得下整只小人：左上角');
});

test('首次配置到达：立刻预载该角色 idle 第一帧，之后再来的配置不重复做', () => {
  const loads = [], sprites = spriteLoader({ load: path => new Promise(() => loads.push(path)), show() {}, now: () => 0 });
  assert.equal(configArrived(sprites, null, null), false);
  assert.equal(configArrived(sprites, null, 'lumi'), true);
  assert.deepEqual(loads, [spriteFrame('lumi', 'idle', 0)]);
  assert.equal(configArrived(sprites, 'lumi', 'codi'), false, '换角色靠帧循环');
  assert.equal(loads.length, 1);
});

test('占位图半藏时露出的那一条也达标：贴左贴右各自按占位的位置取，且首帧的窄窗口里同样', () => {
  const src = placeholder('pina'), strip = stripOf(src);
  for (const side of ['left', 'right']) assert.ok(opaqueIn(src, { x: strip[side], y: 0, width: REVEAL, height: SIZE }) >= MIN_REVEAL_FILL, `占位贴${side === 'left' ? '左' : '右'}`);
});

// MARK: 探头与姿态

test('小动作的包络与时间表：缓入、停住、缓出且处处连续；时间表只用传入的随机源、到点才排下一次；摆动、多歪、躲回叠出的角度；减少动态效果时没有小动作', () => {
  assert.deepEqual([bump(0, 0, 1000), bump(1000, 0, 1000), bump(500, 0, 1000), bump(-5, 0, 1000)], [0, 0, 1, 0]);
  assert.ok(bump(150, 0, 1000) > 0 && bump(150, 0, 1000) < 1, '缓入');
  let steepest = 0;
  for (let t = -10; t < 1010; t++) steepest = Math.max(steepest, Math.abs(bump(t + 1, 0, 1000) - bump(t, 0, 1000)));
  assert.ok(steepest < 0.006, `包络每毫秒至多变 ${steepest}：开始与结束都是缓的，没有台阶`);
  const rolls = [0, 1, 0.5, 0.25], drawn = [], random = () => { drawn.push(rolls[drawn.length % rolls.length]); return drawn.at(-1); };
  const first = fidgets(null, 1000, random);
  assert.deepEqual(first, { lean: 1000 + 2500, duck: 1000 + 9000 + 12000 }, '第一次按传入的随机源排');
  assert.equal(fidgets(first, 1000 + 2500 + LEAN_MS - 1, random), first, '多歪还没做完：时间表原样');
  const next = fidgets(first, 1000 + 2500 + LEAN_MS, random);
  assert.deepEqual(next, { lean: 1000 + 2500 + LEAN_MS + 2500 + 0.5 * 5000, duck: first.duck }, '做完一次才排下一次');
  const plain = { lean: -1e9, duck: -1e9 };
  for (const now of [0, 450, 900, 2000, 5000]) {
    const sway = 1.6 * Math.sin(now / 900) + 0.8 * Math.sin(now / 1700 + 1);
    assert.ok(Math.abs(peekAngle(now, plain) - PEEK_ANGLE - sway) < 1e-9, '平时：两条慢正弦叠成摆动');
    assert.ok(Math.abs(peekAngle(now, { lean: now - LEAN_MS / 2, duck: -1e9 }) - PEEK_ANGLE - sway - LEAN_ANGLE) < 1e-9, '多歪的停住段：多歪 LEAN_ANGLE');
    assert.ok(Math.abs(peekAngle(now, { lean: -1e9, duck: now - DUCK_MS / 2 }) - DUCK_ANGLE - sway) < 1e-9, '躲回的停住段：歪 DUCK_ANGLE');
    assert.equal(peekAngle(now, { lean: now - LEAN_MS / 2, duck: now - DUCK_MS / 2 }, true), PEEK_ANGLE, '减少动态效果：没有小动作');
  }
  assert.ok(Math.abs(MAX_PEEK_ANGLE - (PEEK_ANGLE + 2.4 + LEAN_ANGLE)) < 1e-9);
});

test('目标姿态与弹簧：贴右脚底在屏幕右边外 depth、往左歪；贴左镜像、往右歪；站着立直、朝向不变；弹簧收敛到目标，拖着时位置跟手、只有角度弹；减少动态效果直接到位', () => {
  const quiet = { lean: -1e9, duck: -1e9 }, now = 0, angle = peekAngle(now, quiet);
  assert.deepEqual(poseTarget(at(1300, 600, 'right'), visible, { now, depth: 82, schedule: quiet }), { x: 1440 + 82, y: 600, a: -angle, m: 1 });
  assert.deepEqual(poseTarget(at(100, 600, 'left'), visible, { now, depth: 82, schedule: quiet }), { x: -82, y: 600, a: angle, m: -1 });
  assert.deepEqual(poseTarget(at(700, 500), visible, { now, depth: 82, schedule: quiet, mirror: -1 }), { x: 700, y: 500, a: 0, m: -1 }, '站着：朝向不变');
  assert.deepEqual(peekOf(spriteFrame('miyu', 'wave', 12)), PEEKS.miyu);
  assert.equal(peekOf(placeholder('codi')), PLACEHOLDER_PEEK);
  const target = { x: 300, y: 500, a: -60, m: 1 };
  let pose = rest({ x: 100, y: 520, a: 0, m: 1 }), frames = 0;
  while ((pose.x !== target.x || pose.a !== target.a) && frames < 200) { pose = stepPose(pose, target, 1 / 60); frames++; }
  assert.ok(frames < 120, `两秒之内停在目标上（用了 ${frames} 帧）`);
  assert.deepEqual(pose, rest(target));
  const held = stepPose({ ...rest({ x: 100, y: 520, a: -60, m: 1 }) }, { x: 400, y: 300, a: 0, m: 1 }, 1 / 60, { holding: true });
  assert.deepEqual([held.x, held.y], [400, 300], '拖着：位置跟手');
  assert.ok(held.a > -60 && held.a < -55, '拖着：角度用弹簧慢慢扶正');
  assert.deepEqual(stepPose(rest({ x: 100, y: 520, a: 0, m: 1 }), target, 1 / 60, { reduced: true }), rest(target), '减少动态效果：直接到位');
  const slow = stepPose(rest({ x: 0, y: 0, a: 0, m: 1 }), { x: 100, y: 0, a: 0, m: 1 }, 5);
  assert.deepEqual(slow, stepPose(rest({ x: 0, y: 0, a: 0, m: 1 }), { x: 100, y: 0, a: 0, m: 1 }, MAX_DT), '卡了很久的一帧也只走 MAX_DT');
});

// 贴边窗口里走一串操作的小台子：宿主在 place 调用的当下改窗口（sync）或等回包时才改，视口与窗口同步；每帧按屏幕坐标判 R11（像素）与 R12（连续），
// `peeking` 是探好了头：目标是探头、脚底到过所贴屏幕边外 depth − PEEK_SLACK，之后直到目标不再是探头一直算；`whole` 是展开后站好（姿态停在目标上）。
function bench({ desk = visible, sync = true, src = spriteFrame('pina', 'idle'), reduced = false } = {}) {
  const places = [], layouts = [], host = { rect: null, view: null };
  const queue = geometryQueue({
    place: rect => { places.push(rect); if (sync) host.rect = { ...rect }; return flush().then(() => { host.rect = { ...rect }; return { ...rect }; }); },
    layout: async layout => { layouts.push(layout.surfaces); }, view: () => host.rect ? sizeOf(host.rect) : { width: 9999, height: 9999 },
  });
  const b = { places, layouts, host, queue, src, desk, panel: 0, motion: motionOf(0, { reduced }), drawn: null, before: null, peeking: false, frames: 0, hidden: 0, fallback: 0 };
  b.frame = async (butler, label, { holding = false } = {}) => {
    b.motion = { ...b.motion, holding };
    const out = present(queue, butler, desk, b.panel, b.src, b.motion);
    b.motion = advance(b.motion, out); b.drawn = out.at; b.frames++;
    queue.applied(out.at); await flush();
    const at = out.at, rect = host.rect, settledOrigin = rect && rect.x === at.origin.x && rect.y === at.origin.y;
    if (!at.shown) b.hidden++; else if (!at.posed) b.fallback++;
    b.peeking = Boolean(butler.tucked) && at.shown && (b.peeking || (settledOrigin && beyond(at, rect, desk) >= peekOf(b.src) - PEEK_SLACK));
    if (rect) {
      const whole = !butler.tucked && out.pose.vx === 0 && out.pose.va === 0 && out.pose.x === butler.x;
      const message = strayPeek({ at, host: rect, view: rect, desk, src: b.src, peeking: b.peeking, whole });
      assert.equal(message, null, `${label}（第 ${b.frames} 帧）：${message}`);
    }
    const now = at.shown && settledOrigin ? { x: rect.x + at.pose.x, y: rect.y + at.pose.y, a: at.pose.a, m: at.pose.m } : null;
    if (now && b.before && !holding && !reduced) { const message = leap(b.before, now, 0.016, butler.tucked); assert.equal(message, null, `${label}（第 ${b.frames} 帧）：${message}`); }
    b.before = now;
    return at;
  };
  b.run = async (butler, label, n, options) => { for (let i = 0; i < n; i++) await b.frame(butler, label, options); return b.drawn; };
  return b;
}

test('贴边窗口里：探头 → 轻点展开 → 开菜单 → 菜单「收起」→ 再探头，一路不发 place、每帧照姿态画、相邻两帧不跳，任何一帧都不把身体或局部画进屏幕（评审 #1）', async () => {
  for (const sync of [true, false]) for (const character of CHARACTERS) for (const side of ['left', 'right']) {
    const b = bench({ sync, src: spriteFrame(character, 'idle') }), butler = at(side === 'right' ? 1440 - SIZE / 2 : SIZE / 2, 600, side), name = `${character} 贴${side === 'left' ? '左' : '右'}（${sync ? '同步' : '回包时'}改窗口）`;
    await b.run(butler, `${name} 启动`, 40);
    assert.deepEqual([b.drawn.tucked, b.drawn.posed, b.peeking], [side, true, true], `${name}：探好头了`);
    const placed = b.places.length, hidden = b.hidden;
    untuck(butler, visible);
    await b.run(butler, `${name} 轻点展开`, 90);
    assert.deepEqual([b.drawn.tucked, spriteOf(b.drawn)], [null, { x: windowFor(butler, visible).sprite, y: 600 - visible.y - SIZE }], `${name}：站好在贴边窗口里`);
    b.panel = 120;                                                                  // 长按开菜单：头顶那块也在贴边窗口里
    await b.run(butler, `${name} 开菜单`, 3);
    assert.ok(b.drawn.bubble, `${name}：菜单画出来了`);
    const last = b.before;
    b.panel = 0; tuck(butler, visible);                                             // 菜单「收起」：butler.js 先 close() 再 tuck()
    const first = await b.frame(butler, `${name} 菜单收起的第一帧`);
    assert.ok(first.posed && Math.hypot(b.before.x - last.x, b.before.y - last.y) < 10, `${name}：菜单收起的第一帧从当前姿态接着走，不先画出别处的整只角色`);
    await b.run(butler, `${name} 菜单收起`, 90);
    assert.deepEqual([b.drawn.tucked, b.peeking], [side, true], `${name}：又探好头了`);
    assert.equal(b.places.length, placed, `${name}：展开、开菜单、收起都不发 place`);
    assert.deepEqual([b.hidden, b.fallback], [hidden, 0], `${name}：一路照姿态画，没有藏起来或立直跳位的帧`);
    assert.deepEqual(b.layouts.at(-1), hitOf(b.drawn));
  }
});

test('拖着探头的小人往里拉再松手贴边：拖动期间窗口锁在紧凑形态跟着角色走（发 place），位置跟手，松手后才按落点换回贴边窗口、探回去', async () => {
  for (const side of ['left', 'right']) for (const sync of [true, false]) {
    const b = bench({ src: spriteFrame('codi', 'wave', 12), sync }), butler = at(side === 'right' ? 1440 - SIZE / 2 : SIZE / 2, 500, side);
    await b.run(butler, '启动', 40);
    const placed = b.places.length, edge = side === 'right' ? 1440 : 0, inward = side === 'right' ? -1 : 1;
    butler.tucked = null; butler.x = edge + inward * (SIZE / 2 + 30);                // butler.js 的 drag.start：从探头里抓出来
    for (let i = 0; i < 20; i++) {                                                   // 往里拉 10 帧，再往边上送 10 帧，最后离边 20 点（仍在贴边那一带里）
      carry(butler, { dx: 0, dy: 0 }, { x: edge + inward * (SIZE / 2 + (i < 10 ? 30 + i : 40 - (i - 10) * 2)), y: 500 }, visible);
      await b.frame(butler, '拖着', { holding: true });
    }
    assert.ok(b.places.length > placed, '拖动期间窗口是紧凑形态：脱离贴边窗口，窗口跟着角色走');
    assert.equal(b.places.at(-1).height, CHAR_H, '拖动期间的窗口是紧凑浮窗，不是顶边贴屏顶的高窗');
    assert.ok(b.places.slice(placed).every(r => r.y > visible.y), '拖动期间没有提交过顶边贴屏幕顶边的窗口');
    assert.ok(b.drawn.posed && b.drawn.shown, '拖动里照姿态画，位置在手下');
    settle(butler, visible);
    assert.equal(butler.tucked, side);
    b.before = null;                                                                // 松手这一帧之前是拖动（位置跟手，不判连续）
    await b.run(butler, '松手贴边', 90);
    assert.deepEqual([b.drawn.tucked, b.peeking], [side, true], '松手后换回贴边窗口、探好头');
    assert.equal(b.host.rect.y, visible.y, '松手后才是顶边贴屏幕顶边的贴边窗口');
  }
});

test('探头时的小动作：摆动、多歪、躲回都从当前姿态接着走，开始与结束的那几帧也不跳；屏幕里始终只有头部；减少动态效果时停下不动', async () => {
  for (const character of CHARACTERS) for (const side of ['left', 'right']) {
    const b = bench({ src: spriteFrame(character, 'idle') }), butler = at(side === 'right' ? 1440 - SIZE / 2 : SIZE / 2, 400, side), seen = [];
    let roll = 0;
    b.motion = motionOf(0, { random: () => [0.1, 0.05, 0.4, 0.6][roll++ % 4] });          // 第 3 秒多歪、第 9.6 秒躲回
    for (let i = 0; i < 900; i++) {                                                  // 角度减去只有摆动时的那份：多歪与躲回各自露出来
      const drawn = await b.frame(butler, `${character} 小动作`), now = b.motion.now - 16;
      if (i >= 90) seen.push(Math.abs(drawn.pose.a) - peekAngle(now, { lean: -1e9, duck: -1e9 }));
    }
    assert.ok(Math.max(...seen) > LEAN_ANGLE - 0.5, `${character}：有过多歪（最多多歪 ${Math.max(...seen).toFixed(1)}°）`);
    assert.ok(Math.min(...seen) < DUCK_ANGLE - PEEK_ANGLE + 3, `${character}：有过躲回（最多少歪 ${Math.min(...seen).toFixed(1)}°）`);
    assert.ok(b.peeking, `${character}：一直探着头`);
  }
  const calm = bench({ reduced: true }), butler = at(1440 - SIZE / 2, 400, 'right');
  const first = await calm.run(butler, '减少动态效果', 400);
  assert.equal(first.pose.a, -PEEK_ANGLE, '减少动态效果：没有摆动和小动作');
  untuck(butler, visible);
  assert.deepEqual(spriteOf(await calm.frame(butler, '减少动态效果下展开')), { x: windowFor(butler, visible).sprite, y: 400 - visible.y - SIZE }, '减少动态效果：展开不弹，一帧到位');
});

test('探头时显示的图换成要探得更深的角色（占位就绪、换角色）：姿态先往外挪同样多，换图的那几帧也不露出身子', async () => {
  for (const character of CHARACTERS) for (const side of ['left', 'right']) {
    const b = bench({ src: placeholder(character) }), butler = at(side === 'right' ? 1440 - SIZE / 2 : SIZE / 2, 400, side);
    await b.run(butler, '占位探头', 40);
    assert.ok(b.peeking);
    b.src = spriteFrame(character, 'idle');
    await b.run(butler, `换成 ${character} 的帧图`, 40);
    assert.ok(b.peeking && Math.abs(beyond(b.drawn, b.host.rect, visible) - PEEKS[character]) < 0.5, `${character}：探在自己的深度上`);
  }
});

test('探头只在窗口原点与目标相同、视口够宽时才画；窗口要挪时先藏着，站着的整只照姿态或立直放进视口；命中区域贴边盖住露出的头', () => {
  const w = dockWidth(visible), right = { ...windowFor(at(1440 - SIZE / 2, 600, 'right'), visible), tucked: 'right' }, x = right.rect.x, y = right.rect.y, pose = restOf(right, PEEKS.codi);
  const steady = landing(right, [{ x, y, width: w, height: right.rect.height }, right.rect], pose);
  assert.deepEqual([steady.tucked, steady.posed, steady.pose], ['right', true, { x: w + PEEKS.codi, y: 600 - y, a: -PEEK_ANGLE, m: 1 }], '窗口就在贴边处：照探头姿态画，靠窗口右边（屏幕边）挡住身子');
  assert.deepEqual(hitOf(steady), [{ id: 'butler', ...peekHit(steady.size, steady.pose, 'right') }]);
  assert.deepEqual(badgeAt(steady), { x: w - PEEK_HIT.width + 2, y: 600 - y - PEEK_HIT.up + 2, end: false }, '红点在露出的头旁');
  for (const [now, why] of [[{ width: w, height: right.rect.height }, '还不知道窗口原点'], [{ x: x - 40, y, width: w, height: right.rect.height }, '窗口还在别处'],
    [{ x, y: y + 30, width: w, height: right.rect.height }, '窗口还在上下别处'], [{ x, y, width: w - 20, height: right.rect.height }, '视口还没宽到屏幕边']]) {
    assert.equal(landing(right, [now, right.rect], pose).shown, null, `${why}：探头先藏着，不画到屏幕中部、不画出身子`);
  }
  const left = { ...windowFor(at(SIZE / 2, 600, 'left'), visible), tucked: 'left' };
  assert.equal(landing(left, [{ x: 0, y, width: 100, height: left.rect.height }, left.rect], restOf(left, PEEKS.pina)).tucked, 'left', '贴左：原点就是屏幕边，视口还窄也照样探头');
  const stand = { ...windowFor(untuck(at(0, 600, 'right'), visible), visible), tucked: null };
  assert.deepEqual(stand.rect, right.rect, '探出的站位与探头共用贴边窗口');
  assert.deepEqual(landing(stand, [{ width: w, height: stand.rect.height }, stand.rect], pose).posed, false, '站着时窗口还不确定：姿态伸出屏幕边就不照画');
  const upright = landing(stand, [{ width: w, height: stand.rect.height }, stand.rect], pose);
  assert.deepEqual([upright.pose.a, spriteOf(upright)], [0, { x: stand.sprite, y: stand.foot.y - SIZE }], '立直画在目标站位');
  const menu = windowFor(at(1440 - 150, 600), visible, 120), middle = windowFor(at(700, 600), visible, 120);
  assert.deepEqual([menu.rect.x, menu.rect.y, menu.caret, dockOf(1440 - 150, visible)], [1440 - w, visible.y, 1440 - 150 - (1440 - w), 'right'], '贴边那一带里打开头顶那块：还是贴边窗口，尖角对着脚底');
  assert.equal(middle.rect.width, BUBBLE_W, '屏幕中部：居中于脚底的窗口');
  assert.equal(dockOf(700, visible), null);
});

// MARK: 随机事件序列
// 固定种子的随机序列：外部世界（宿主窗口、视口、屏幕、睡眠）与页面（rAF 帧、拖动、气泡、重载）的事件分开送达、顺序随机，
// 页面一侧直接用生产的 startup（屏幕列表、角色与启动期间的手势）/ settle / present（windowFor + hitSurfaces + geometryQueue），世界一侧是下面这个很小的假宿主，没有 DOM。
// 宿主有六种（HOSTS）：把窗口夹回屏幕（Mac）或照单应用请求的坐标（iOS 直接设 window.frame）；ios 是 iPhone：一块手机屏，角色一开始半藏在右边，宿主保留着上次半藏的窄窗口；place 由世界的事件异步应用，或在调用的当下同步应用、回包仍由事件延迟送达
// （同步时当场判 R1、R3）；exact+sync+view 连视口尺寸也在调用的当下生效。命中区域（layout）在发出的当下生效：页面写 DOM 与发 layout 在同一个任务里，宿主按消息顺序处理。
// 失败时打印种子、宿主、出错的步与到那一步为止的事件（即最短失败前缀：前面每一步都过了）。重放：BUTLER_SEED=2349 BUTLER_HOST=exact node --test test/plugins/space-butler/rules.test.mjs
// 依据与待证实（待真机证实的顺序两种都跑）：
//  - 有依据：place → layout 在页面里串行（geometryQueue 的 await 顺序）；screens() 只有轮询与 focus / pageshow / visibilitychange 才重读；页面重载后状态从头开始，宿主窗口留在原处。
//  - 待证实：宿主改好窗口之后，place 的回传、innerWidth/innerHeight（视口尺寸）谁先到；place 回传可以与请求不同（被夹进屏幕）、也可能为空或失败；
//    layout 与视口生效谁先；WebKit 睡眠唤醒后先恢复 rAF 还是先提交视口（睡眠期间页面一侧的事件全部积压，醒来后与 rAF 随机交错）；睡眠期间换屏。
//  - 帧图一侧：预载与显示是两个元素，load / error 都是异步事件；这里把预载的完成或失败、素材坏掉与恢复、时间流逝都当作随机送达的事件（显示端出错在设置 src 的同一步里处理，真实里是下一个任务）。
//  - 不判：重载后到启动完成之间页面里的默认摆位（那一段只有首帧的静态图，由 R2 判）。
// 规则：R1 页面里小人和头顶那块在视口内、半藏时页面裁出的正是露出的那一条且角色像素达标；R2 每一步显示的都是有效图，加载就绪后在有限步内从占位切回角色；
// R3 每一步宿主手上实际生效的命中区域都严格等于页面已应用（写进 DOM）的那份呈现算出来的（hitOf(page.at)）；静止后窗口在屏上、角色不藏着，命中区域按实际裁切对得上；
// R4 重读屏幕不把角色挪出它本来所在的屏；R7 拿到屏幕列表之前不提交窗口（不按后备屏幕摆），每次提交的窗口都在页面读到的某块屏的可见区内（拖着时只要求窗口去掉两侧透明的 PAD 在所有屏幕 frame 的外包盒内）；
// R8 启动之前来的手势被忽略、不抛错（screens() 迟迟不回、失败、返回 [] 时手势照样随机送达）；
// R9 拖动中（候选的中心在某块屏上时）与松手后，角色落在「指针减抓取偏移」的候选所在的那块屏上（候选在屏缝里就是最近的屏；拖动中候选在所有屏之外就只夹在外包盒里），贴边半藏按那块屏的左右边判，不被锁在原来的屏；
// R10 首次放置的屏就是宿主窗口此刻所在的屏（窗口在非主屏也一样），读不到窗口矩形（place({}) 失败）才是主屏；
// R11 按屏幕坐标逐步、逐像素看（strayPeek）：任何一步都不把角色的局部裁在屏幕中部（被窗口裁掉的像素必须本来就在屏幕外，宿主同步改窗口、回包与视口晚到时也一样）；
//   探好头之后（目标是探头、脚底到过所贴屏幕边外 depth − PEEK_SLACK，直到目标不再是探头）屏幕里只有头部、离所贴的屏幕边不超过 PEEK_NEAR；展开站好后整只完整；
// R12 连续：相邻两帧都照姿态画、画在宿主实际窗口原点上时，按屏幕坐标位置每帧至多挪 MAX_SPEED·dt、角度至多转 MAX_TURN·dt，镜像只在换边探头时翻；
//   拖动（位置跟手）、重读屏幕把角色夹到别处或所在屏变了、重载、减少动态效果开着时不判；窗口在换（画在别的原点上、或视口还没跟上而立直夹进旧视口）的那几帧把链条断开——
//   贴边窗口里的探头、展开、开菜单、菜单收起、松手贴边与小动作不换窗口，这几条路径另有确定性用例要求一帧都不断。
const STEPS = 80, SETTLE = 300, RECOVER = 100, SEEDS = process.env.BUTLER_SEED ? [Number(process.env.BUTLER_SEED)] : [2349, ...Array.from({ length: 99 }, (_, i) => 101 + i * 37)];
const ALL_HOSTS = [{ name: 'clamp', clamp: true, sync: false }, { name: 'exact', clamp: false, sync: false }, { name: 'clamp+sync', clamp: true, sync: true }, { name: 'exact+sync', clamp: false, sync: true },
  { name: 'exact+sync+view', clamp: false, sync: true, view: true }, { name: 'ios', clamp: false, sync: true, phone: true }];
const HOSTS = process.env.BUTLER_HOST ? ALL_HOSTS.filter(h => h.name === process.env.BUTLER_HOST) : ALL_HOSTS;
const MODES = [[1440, 900], [1920, 1080], [2560, 1440], [1280, 720], [1024, 768]], PHONES = [[390, 844], [844, 390], [430, 932], [932, 430]];
const PANELS = [0, 44, 80, 132, 300, 700];
const viewDir = fileURLToPath(new URL('../../../plugins/space-butler/view/', import.meta.url));
const ALL_PATHS = CHARACTERS.flatMap(character => STATES.flatMap(state => Array.from({ length: FRAMES[state] }, (_, frame) => spriteFrame(character, state, frame * PERIOD))));
const masks = new Map();
// 显示的那张图的不透明像素遮罩：帧图是素材的透明通道（先全部解好），占位是 PLACEHOLDER 的圆角矩形（按像素中心判）。
for (const path of ALL_PATHS) masks.set(path, await alphaOf(readFileSync(join(viewDir, path))));
const maskOf = src => {
  if (!masks.has(src)) {
    const { x, y, width, height, radius } = PLACEHOLDER, alpha = new Uint8Array(SIZE * SIZE);
    for (let row = 0; row < SIZE; row++) for (let col = 0; col < SIZE; col++) {
      const dx = Math.max(Math.abs(col + 0.5 - x - width / 2) - (width / 2 - radius), 0), dy = Math.max(Math.abs(row + 0.5 - y - height / 2) - (height / 2 - radius), 0);
      if (dx * dx + dy * dy <= radius * radius && col >= x && col < x + width && row >= y && row < y + height) alpha[row * SIZE + col] = 255;
    }
    masks.set(src, { width: SIZE, height: SIZE, alpha });
  }
  return masks.get(src);
};
/** 显示的图里，精灵框内这一块（CSS 点）有多大比例是不透明的。 */
const opaqueIn = (src, region) => {
  const { width, height, alpha } = maskOf(src), scale = width / SIZE;
  const x0 = Math.round(region.x * scale), x1 = Math.round((region.x + region.width) * scale), y0 = Math.round(region.y * scale), y1 = Math.round((region.y + region.height) * scale);
  let opaque = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (alpha[y * width + x] >= 128) opaque++;
  return opaque / ((x1 - x0) * (y1 - y0));
};
const label = src => isPlaceholder(src) ? '占位' : src;
// 探头的像素判据：显示的那张图的不透明像素（每 2 点取一个，头部区域同 scripts/space-butler-strips.mjs），按呈现的姿态（绕脚底转、先镜像）投到屏幕上。
const POINTS = new Map();
const pointsOf = src => {
  if (!POINTS.has(src)) POINTS.set(src, pixelsOf(isPlaceholder(src) ? placeholderAlpha() : maskOf(src), 2));
  return POINTS.get(src);
};
const project = (p, pose, origin) => {
  const t = pose.a * Math.PI / 180, ux = p.u * pose.m, uy = -p.v;
  return { x: origin.x + pose.x + ux * Math.cos(t) - uy * Math.sin(t), y: origin.y + pose.y + ux * Math.sin(t) + uy * Math.cos(t) };
};
/** 呈现 `at` 的脚底离所贴的屏幕边（`desk` 的那一侧）有多远，往屏幕外为正。 */
const beyond = (at, host, desk) => at.tucked === 'right' ? host.x + at.pose.x - desk.x - desk.width : desk.x - host.x - at.pose.x;
/**
 * R11 按屏幕坐标逐个像素看页面画出的角色（`host` 是宿主实际窗口的原点，`view` 是屏幕上实际可见的视口，`desk` 是页面画这一帧时角色所在屏的可见区）：
 * 任何一帧都不能把角色的局部裁在屏幕中部——被窗口裁掉的像素必须本来就在屏幕外；`peeking`（已经探好头）时屏幕里的像素只能是头部、离所贴的屏幕边不超过 PEEK_NEAR；
 * `whole`（展开站好）时整只角色都在视口里。违规返回说明，否则 null。
 */
function strayPeek({ at, host, view, desk, src, peeking = false, whole = false }) {
  if (!at.shown) return null;
  const box = boxOf({ ...at.pose, x: host.x + at.pose.x, y: host.y + at.pose.y });
  if (!peeking && box.left >= view.x && box.top >= view.y && box.right <= view.x + view.width && box.bottom <= view.y + view.height) return null;
  for (const p of pointsOf(src)) {
    const s = project(p, at.pose, host), shown = within(view, s.x, s.y), where = `(${s.x.toFixed(1)}, ${s.y.toFixed(1)})，素材里离脚底 (${p.u.toFixed(1)}, ${p.v.toFixed(1)})`;
    if (!shown && within(desk, s.x, s.y)) return `R11 角色的局部被裁在屏幕中部：像素 ${where} 在屏幕 ${JSON.stringify(desk)} 里，却在视口 ${JSON.stringify(view)} 外（姿态 ${JSON.stringify(at.pose)}）`;
    if (!shown && whole) return `R11 展开站好的角色不完整：像素 ${where} 不在视口 ${JSON.stringify(view)} 里`;
    if (shown && peeking && !p.head) return `R11 探头时把身体画进了屏幕：像素 ${where} 不在头部区域（${label(src)}，姿态 ${JSON.stringify(at.pose)}）`;
    if (shown && peeking && (at.tucked === 'right' ? desk.x + desk.width - s.x : s.x - desk.x) > PEEK_NEAR) return `R11 探头时屏幕里的像素 ${where} 离所贴的屏幕边超过 ${PEEK_NEAR} 点`;
  }
  return null;
}
// 连续性：相邻两帧（窗口都在页面以为的原点上）画出的姿态，按屏幕坐标每帧位置至多挪 MAX_SPEED·dt、角度至多转 MAX_TURN·dt（dt 不超过 MAX_DT）；镜像只在目标换到另一边探头时翻。
const MAX_SPEED = 2000, MAX_TURN = 450;
function leap(before, after, dt, tucked) {
  const t = Math.min(dt, MAX_DT), far = Math.hypot(after.x - before.x, after.y - before.y), turn = Math.abs(after.a - before.a);
  if (far > MAX_SPEED * t + 0.5) return `R12 相邻两帧角色在屏幕上跳了 ${far.toFixed(1)} 点（上限 ${(MAX_SPEED * t).toFixed(1)}）：${JSON.stringify(before)} → ${JSON.stringify(after)}`;
  if (turn > MAX_TURN * t + 0.01) return `R12 相邻两帧角色转了 ${turn.toFixed(1)}°（上限 ${(MAX_TURN * t).toFixed(1)}°）：${JSON.stringify(before)} → ${JSON.stringify(after)}`;
  if (after.m !== before.m && after.m !== (tucked === 'left' ? -1 : tucked === 'right' ? 1 : null)) return `R12 没换边探头却翻了镜像：${JSON.stringify(before)} → ${JSON.stringify(after)}`;
  return null;
}

const isOn = (rect, box) => rect.x >= box.x && rect.y >= box.y && rect.x + rect.width <= box.x + box.width && rect.y + rect.height <= box.y + box.height;
const crossing = (a, b) => {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y), right = Math.min(a.x + a.width, b.x + b.width), bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
};
const hullOf = boxes => { const x = Math.min(...boxes.map(b => b.x)), y = Math.min(...boxes.map(b => b.y)); return { x, y, width: Math.max(...boxes.map(b => b.x + b.width)) - x, height: Math.max(...boxes.map(b => b.y + b.height)) - y }; };
const sameRect = (a, b) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const within = (v, x, y) => x >= v.x && x < v.x + v.width && y >= v.y && y < v.y + v.height;
// 独立于 pickVisible 的预期：候选脚底 `anchor` 的框中心落在哪块屏的可见区就是哪块；中心不在任何屏上、框也不碰任何屏时取离中心最近的；框压着屏缝的不判（undefined）。
function expectedScreen(anchor, screens) {
  const cx = anchor.x, cy = anchor.foot - SIZE / 2, box = { x: anchor.x - SIZE / 2, y: anchor.foot - SIZE, width: SIZE, height: SIZE }, all = screens.map(s => s.visible);
  const hit = all.find(v => within(v, cx, cy));
  if (hit) return hit;
  if (all.some(v => crossing(box, v))) return undefined;
  const far = v => Math.hypot(Math.max(v.x - cx, 0, cx - v.x - v.width), Math.max(v.y - cy, 0, cy - v.y - v.height));
  return all.reduce((a, b) => far(b) < far(a) ? b : a);
}

function randomScreens(rand, phone = false) {
  if (phone) {                                                                   // iPhone：一块屏，可见区去掉刘海与底部横条
    const [width, height] = PHONES[Math.floor(rand() * PHONES.length)];
    return [{ main: true, frame: { x: 0, y: 0, width, height }, visible: { x: 0, y: 47, width, height: height - 47 - 34 } }];
  }
  const pick = list => list[Math.floor(rand() * list.length)], count = 1 + Math.floor(rand() * 3), stacked = rand() < 0.4, main = Math.floor(rand() * count);
  const frames = [];
  for (let i = 0; i < count; i++) {
    const [width, height] = pick(MODES), last = frames[frames.length - 1], first = frames[0];
    if (!last) { frames.push({ x: 0, y: 0, width, height }); continue; }
    const lo = Math.min(...frames.map(f => stacked ? f.y : f.x)), hi = Math.max(...frames.map(f => stacked ? f.y + f.height : f.x + f.width));
    const after = rand() < 0.5, shift = Math.round((rand() - 0.5) * 400);
    frames.push(stacked ? { x: first.x + shift, y: after ? hi : lo - height, width, height } : { x: after ? hi : lo - width, y: first.y + shift, width, height });
  }
  return frames.map((f, i) => ({ main: i === main, frame: f, visible: { x: f.x, y: f.y + 25, width: f.width, height: f.height - 25 - (i === main ? 70 : 0) } }));
}

// 宿主把窗口夹进最贴近它的那块屏（尺寸不变，放不下才缩）。
function clampToScreens(rect, screens) {
  const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2;
  const score = v => (crossing(rect, v)?.width ?? 0) * (crossing(rect, v)?.height ?? 0) || -Math.hypot(Math.max(v.x - cx, 0, cx - v.x - v.width), Math.max(v.y - cy, 0, cy - v.y - v.height));
  const v = screens.map(s => s.visible).reduce((a, b) => score(b) > score(a) ? b : a);
  const width = Math.min(rect.width, v.width), height = Math.min(rect.height, v.height);
  return { x: Math.max(v.x, Math.min(rect.x, v.x + v.width - width)), y: Math.max(v.y, Math.min(rect.y, v.y + v.height - height)), width, height };
}

function createWorld(seed, host) {
  let a = seed >>> 0;
  const rand = () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const world = { screens: randomScreens(rand, host.phone), host: null, view: null, hit: null, ops: [], viewports: 0, sleeping: false, staleSince: false, woke: false, page: null, trace: [],
    clock: 0, reduced: false, broken: new Set(), images: [], reads: [], flags: { waiting: false, working: false }, violation: null };
  const pick = list => list[Math.floor(rand() * list.length)];
  world.flaky = pick([0.1, 0.25, 0.5, 1]);                                    // 这条序列里宿主不理 place 的概率（收尾时置 0）
  world.character = pick(CHARACTERS);                                          // 设置里的角色（页面靠 state 消息知道）

  // 页面一侧：butler.js 的状态与生产函数的接线（没有 DOM）。
  const bootPage = () => {
    const page = { boot: startup({ phone: host.phone }), home: rand() < 0.2 ? null : { ...world.host }, grab: { dx: 0, dy: 0 }, last: null, panel: 0, at: null, g: null, dirty: true, live: true, placed: null, started: false,
      pose: null, schedule: null, depth: undefined, origin: null, lastClock: null, holding: false, peeking: false, whole: false, before: null, jolt: false,
      character: null, known: new Set(), requested: [], firstConfig: null, first: null, flags: { waiting: false, working: false }, tick: 0, waveUntil: 0, loaded: new Set(), displayed: null, displayOk: false };
    page.paintFirst = () => { page.first = firstPaint({ sprites: page.sprites, character: page.character, view: { ...world.view } }); };   // butler.js 的 paintFirst
    // 队列的回调里抛错会被当成 place / layout 失败吞掉：违规先记下，check() 再报。
    const violate = message => { world.violation ??= message; };
    page.queue = geometryQueue({
      place: rect => new Promise((resolve, reject) => {
        const basis = page.drawnOn ?? [];                                     // 提交的是最近画的那一帧的几何：按那一帧时页面读到的屏幕判
        if (!basis.length) violate(`R7 手上没有屏幕列表时提交了窗口 ${JSON.stringify(rect)}（按后备屏幕摆）`);
        else if (!basis.some(s => isOn(rect, s.visible)) && !(page.heldDrawn && isOn({ ...rect, x: rect.x + PAD, width: rect.width - 2 * PAD }, hullOf(basis.map(s => s.frame))))) {
          violate(`R7 提交的窗口 ${JSON.stringify(rect)} 伸出了页面读到的屏幕${page.heldDrawn ? '的外包盒' : '可见区'}：${JSON.stringify(basis.map(s => page.heldDrawn ? s.frame : s.visible))}`);
        }
        const op = { kind: 'place', rect, page, resolve, reject, applied: false };
        world.ops.push(op);
        if (host.sync) {                                                       // 宿主在调用的当下就改了窗口：此刻页面里已经画着的那份也得在新窗口里
          applyPlace(op);
          try { check(); } catch (error) { violate(`宿主同步应用 place ${JSON.stringify(rect)} 的当下：${error.message}`); }
        }
      }),
      layout: ({ surfaces }) => new Promise(resolve => { world.hit = surfaces; world.ops.push({ kind: 'layout', surfaces, page, resolve }); }),
      view: () => ({ ...world.view }), now: () => world.clock,
    });
    page.sprites = spriteLoader({                                              // 预载是一个元素，显示是另一个元素：预载的完成或失败由世界送达，显示端出错当场回退
      load: path => new Promise((resolve, reject) => { page.requested.push(path); world.images.push({ page, path, resolve: () => { page.loaded.add(path); resolve(); }, reject }); }),
      show: src => {
        page.displayed = src;
        if (!isPlaceholder(src) && world.broken.has(src)) { page.displayOk = false; page.sprites.error(src); } else { page.displayOk = true; page.sprites.shown(src); }
      },
      now: () => world.clock,
      settled: () => { if (page.boot.booting) page.paintFirst(); },
    });
    // butler.js 交给 listenGestures 的手势（经 boot.gestures）：启动之前来的不能碰还没有的角色。
    page.hands = page.boot.gestures({
      tap: () => { untuck(page.boot.butler, desk()); page.waveUntil = page.tick + 90; page.dirty = true; page.holding = false; },     // 轻点探出的头：弹出来站好（手势互斥：没松手的拖动已经结束）
      long: () => { tuck(page.boot.butler, desk()); page.dirty = true; page.holding = false; },             // 菜单：收起到边缘
      drag: {                                                                          // butler.js 的 move / end：按「指针减抓取偏移」选屏，再按这块屏 carry、settle
        move: point => {
          const b = page.boot.butler;
          if (b.tucked) { b.x = point.x; b.tucked = null; }
          page.last = point; carry(b, page.grab, point, dragTarget(point, page.grab, page.boot.screens), page.boot.screens); page.dirty = true; page.holding = true; page.jolt = true;
          const want = expectedScreen({ x: point.x - page.grab.dx, foot: point.y - page.grab.dy }, page.boot.screens), c = center(b);
          const onScreen = page.boot.screens.some(s => within(s.visible, point.x - page.grab.dx, point.y - page.grab.dy - SIZE / 2));     // 候选在所有屏之外（真机的指针到不了）：夹在外包盒里，松手再判
          if (want && onScreen) assert.ok(within(want, c.x, c.y), `R9 拖动中指针在 ${JSON.stringify(point)}（抓取偏移 ${JSON.stringify(page.grab)}），角色应在屏 ${JSON.stringify(want)} 上，实际在 ${JSON.stringify(c)}：被锁在原来的屏`);
        },
        end: () => {
          const b = page.boot.butler;
          settle(b, dragTarget(page.last, page.grab, page.boot.screens)); page.dirty = true; page.holding = false; page.jolt = true;
          const want = expectedScreen({ x: page.last.x - page.grab.dx, foot: page.last.y - page.grab.dy }, page.boot.screens), c = center(b);
          if (!want) return;
          assert.ok(within(want, c.x, c.y), `R9 松手后指针在 ${JSON.stringify(page.last)}，角色应在屏 ${JSON.stringify(want)} 上，实际在 ${JSON.stringify(c)}`);
          const left = b.x - SIZE / 2 - want.x, right = want.x + want.width - b.x - SIZE / 2;
          assert.equal(b.tucked, left < TUCK_AT ? 'left' : right < TUCK_AT ? 'right' : null, `R9 松手后的半藏要按角色所在屏 ${JSON.stringify(want)} 的左右边判`);
        },
      },
    });
    if (world.page) world.page.live = false;
    world.page = page;
    world.staleSince = true; world.woke = false;                              // 页面还没读过屏幕
    page.paintFirst();                                                         // butler.js 的启动：先摆首帧，再读屏幕列表
    world.reads.push({ page, fate: pick(['reply', 'reply', 'fail', 'stuck']) }); // screens() 回来、失败、或一直不回（一直不回就等轮询或唤醒重读）
    return page;
  };
  const desk = () => world.page.boot.desk;
  const center = b => ({ x: b.x, y: b.foot - SIZE / 2 });
  const readScreens = (list = world.screens) => {                              // butler.js 的 readScreens：list 为 null 是 screens() 失败
    const page = world.page, before = page.boot.butler && center(page.boot.butler), was = before && world.screens.map(s => s.visible).find(v => before.x >= v.x && before.x < v.x + v.width && before.y >= v.y && before.y < v.y + v.height);
    const deskBefore = page.boot.butler && JSON.stringify(page.boot.desk);
    const outcome = page.boot.read(list && structuredClone(list), page.home);   // butler.js 的 readScreens：home 是页面启动时 place({}) 读到的窗口（失败为 null）
    if (outcome === 'start') {
      page.started = true;                                                     // butler.js 在这时开帧循环
      const want = page.home ? expectedScreen({ x: page.home.x + page.home.width / 2, foot: page.home.y + page.home.height - PAD }, list) : list.find(s => s.main).visible, c = center(page.boot.butler);
      const restore = page.home && page.restore;
      if (restore && JSON.stringify(page.boot.desk) === JSON.stringify(restore.desk)) {
        const b = page.boot.butler, desk = page.boot.desk;
        assert.deepEqual([b.foot, b.tucked], [restore.foot, restore.side], `R13 重载还原站位：窗口 ${JSON.stringify(page.home)} 是重载前角色的窗口，还原出的角色 ${JSON.stringify(b)} 脚底或所贴的边与是否探头与重载前（脚底 ${restore.foot}、贴边探头在 ${restore.side}）不一致`);
      }
      if (want) assert.ok(within(want, c.x, c.y), `R10 首次放置：窗口 ${JSON.stringify(page.home)} 在屏 ${JSON.stringify(want)} 上，角色却创建在 ${JSON.stringify(c)}（${page.home ? '没有留在窗口所在的屏' : '读不到窗口应是主屏'}）`);
    }
    if (outcome === 'keep') return;
    world.staleSince = false;
    page.dirty = true;
    const after = page.boot.butler && center(page.boot.butler);
    if (before && (after.x !== before.x || after.y !== before.y || JSON.stringify(page.boot.desk) !== deskBefore)) page.jolt = true;   // 夹到了别处、屏变了：姿态落到新目标上，不判连续
    if (was && !(after.x >= was.x && after.x < was.x + was.width && after.y >= was.y && after.y < was.y + was.height)) {
      throw new Error(`R4 选屏：角色本来就在屏幕 ${JSON.stringify(was)} 上，重读屏幕后被挪到 ${JSON.stringify(after)}`);
    }
  };
  const stateOf = page => spriteState({ waving: page.tick < page.waveUntil, ...page.flags });
  const wanted = page => page.character && spriteFrame(page.character, stateOf(page), page.tick);
  const frame = () => {                                                        // butler.js 的 draw：姿态交给 paint、拿回下一帧的，再套用
    const page = world.page, panel = page.panel && !page.boot.butler.tucked ? page.panel : 0, butler = page.boot.butler;
    page.tick++; world.clock += 16;
    const dt = page.lastClock === null ? 0 : (world.clock - page.lastClock) / 1000, motion = { pose: page.pose, schedule: page.schedule, depth: page.depth, origin: page.origin, now: world.clock, dt,
      reduced: world.reduced, holding: page.holding, random: rand };
    page.lastClock = world.clock;
    const out = paint({ sprites: page.sprites, queue: page.queue, butler, visible: desk(), panelHeight: panel, character: page.character, state: stateOf(page), tick: page.tick, motion });
    ({ g: page.g, at: page.at, pose: page.pose, schedule: page.schedule, depth: page.depth, origin: page.origin } = out);
    page.drawnOn = page.boot.screens; page.deskDrawn = desk(); page.heldDrawn = page.holding;
    const target = poseTarget(butler, desk(), { now: world.clock, depth: out.depth, schedule: out.schedule, reduced: world.reduced, mirror: out.pose.m }), p = out.pose;
    page.dirty = !(Math.abs(p.x - target.x) < 0.5 && Math.abs(p.y - target.y) < 0.5 && Math.abs(p.a - target.a) < 1 && Math.abs(p.vx) < 5 && Math.abs(p.vy) < 5 && Math.abs(p.va) < 10);   // 姿态还在弹就还要画
    // R11 的状态：探好了头（见文件头）；展开站好（姿态停在目标上）。先按这一帧更新（同步宿主在 applied 里就会判），探好头要等窗口落定之后才算。
    const at = page.at;
    page.peeking &&= Boolean(butler.tucked) && at.tucked === butler.tucked;
    page.whole = !butler.tucked && p.vx === 0 && p.vy === 0 && p.va === 0 && p.x === butler.x && p.y === butler.foot && p.a === 0;
    page.queue.applied(page.at);
    const h = world.host, onOrigin = Boolean(at.shown) && h.x === at.origin.x && h.y === at.origin.y;
    page.peeking ||= Boolean(butler.tucked) && at.tucked === butler.tucked && onOrigin && beyond(at, h, page.deskDrawn) >= peekOf(page.displayed) - PEEK_SLACK;
    // R12：相邻两帧都照姿态画、画在宿主实际窗口原点上时，屏幕上的姿态不跳（窗口在换、视口还没跟上而立直夹进旧视口的那几帧把链条断开）。
    const now = onOrigin && at.posed ? { x: h.x + at.pose.x, y: h.y + at.pose.y, a: at.pose.a, m: at.pose.m } : null;
    if (now && page.before && !page.jolt && !world.reduced) { const message = leap(page.before, now, dt, butler.tucked); assert.equal(message, null, message); }
    page.before = now; page.jolt = false;
  };
  // 重载：旧页面还没生效的 place 随页面作废、已生效的留下；旧页面的图片、屏幕与计时随页面消失；新页面一创建视口就等于窗口，只有首帧的静态图，等启动完成才有角色（待真机证实：宿主是否真会丢掉旧页面未生效的 place，若不丢，
  // 重载后第一帧之前窗口可能被旧请求改掉，那一小段错位属于下一块的首帧）。
  const reload = () => {
    // R13：旧页面站定时（宿主窗口正是它按角色算出的那一个、头顶那块没有翻到脚下、窗口没被屏幕底边夹过）重载，新页面在同一块屏、同一个窗口里还原的角色：脚底、所贴的边与是否探头和重载前一致（贴边窗口里不管探头还是站着，都还原成那一侧的探头；其余站着）。
    const old = world.page, was = old?.started && !old.holding && !host.phone ? old.boot.butler : null, wasDesk = was && old.boot.desk;
    const g = was && windowFor(was, wasDesk, old.panel && !was.tucked ? old.panel : 0);
    const keep = g && sameRect(world.host, g.rect) && !g.flipped && !((was.tucked || dockOf(was.x, wasDesk)) && g.edges.bottom);
    world.ops = world.ops.filter(op => op.kind === 'place' ? op.applied : false);
    world.images = []; world.reads = [];
    world.view = { width: world.host.width, height: world.host.height }; world.viewports = 0;
    bootPage();
    if (keep) world.page.restore = { foot: was.foot, side: was.tucked ?? dockOf(was.x, wasDesk), desk: wasDesk };
  };

  // 宿主应用一次 place：可能不理（回传为空或失败）；夹回屏幕（clamp）或照单应用请求的坐标（iOS）。
  const applyPlace = op => {
    op.applied = true;
    const roll = rand();
    if (roll < world.flaky * 0.6) { op.fail = 'empty'; return; }                                                  // 宿主没改窗口，回传为空
    if (roll < world.flaky) { op.fail = 'reject'; return; }                                               // 宿主没改窗口，调用失败
    const before = world.host;
    world.host = host.clamp ? clampToScreens(op.rect, world.screens) : { ...op.rect };
    // 被夹小：夹在旧窗口与请求之间（夹到比两者都小，页面无从得知，不判）；照单应用的宿主不夹。
    if (host.clamp && roll < world.flaky + 0.25) world.host = { ...world.host, width: Math.max(Math.min(before.width, world.host.width), Math.round(world.host.width * (0.5 + rand() * 0.5))), height: Math.max(Math.min(before.height, world.host.height), Math.round(world.host.height * (0.5 + rand() * 0.5))) };
    op.result = { ...world.host }; world.viewports++;
    if (host.view) { world.viewports = 0; world.view = { width: world.host.width, height: world.host.height }; }
  };
  const viewport = () => ({ x: world.host.x, y: world.host.y, width: Math.min(world.host.width, world.view.width), height: Math.min(world.host.height, world.view.height) });
  const stateStale = page => page.character !== world.character || page.flags.waiting !== world.flags.waiting || page.flags.working !== world.flags.working;

  // 事件：[权重, 名字, 可否送达, 执行]
  const events = () => {
    const page = world.page, awake = !world.sleeping, list = [];
    const add = (weight, name, run, user = false) => list.push({ weight, name, run, user });
    for (const op of world.ops) {
      if (op.kind === 'place' && !op.applied) {
        add(3, `宿主改窗口 ${JSON.stringify(op.rect)}`, () => applyPlace(op));
      }
      if (op.kind === 'place' && op.applied && op.page.live && awake) {
        add(3, op.fail ? `place 回传（${op.fail === 'reject' ? '失败' : '为空'}，宿主保留旧窗口）` : 'place 回传', () => {
          world.ops.splice(world.ops.indexOf(op), 1);
          if (!op.fail) op.page.placed = op.rect;
          if (op.fail === 'reject') op.reject(new Error('place 失败')); else op.resolve(op.fail ? null : { ...op.result });
          op.page.dirty = true;
        });
      }
      if (op.kind === 'place' && op.applied && !op.page.live) add(1, '（旧页面的 place 回传，丢弃）', () => world.ops.splice(world.ops.indexOf(op), 1));
      if (op.kind === 'layout' && (op.page.live ? awake : true)) {
        add(3, 'layout 回包', () => { world.ops.splice(world.ops.indexOf(op), 1); if (op.page.live) { op.resolve(); op.page.dirty = true; } });
      }
    }
    if (world.viewports > 0 && awake) add(3, '视口尺寸生效', () => { world.viewports = 0; world.view = { width: world.host.width, height: world.host.height }; world.page.dirty = true; });
    if (awake) {
      for (const op of world.images) {
        add(3, world.broken.has(op.path) ? `帧图 ${op.path} 加载失败` : `帧图 ${op.path} 加载完成`, () => {
          world.images.splice(world.images.indexOf(op), 1);
          if (world.broken.has(op.path)) op.reject(new Error('加载失败')); else op.resolve();
          op.page.dirty = true;
        });
      }
      for (const op of world.reads) {
        if (op.fate === 'stuck') continue;                                      // screens() 一直不回：时间照样过去，页面只能等轮询或唤醒重读
        add(3, op.fate === 'fail' ? 'screens() 失败' : 'screens() 回复', () => { world.reads.splice(world.reads.indexOf(op), 1); readScreens(op.fate === 'reply' ? world.screens : null); });
      }
      add(2, '时间过去', () => { world.clock += pick([500, 2000, 10000, 40000]); world.page.dirty = true; });
      add(1, '3 秒轮询 screens', () => readScreens());
      add(1, '3 秒轮询 screens（返回 []）', () => readScreens([]));
      if (page.started) {
        add(8, 'rAF 帧', frame);
        add(2, '展开或收起头顶那块', () => { page.panel = pick(PANELS.filter(p => p !== page.panel)); page.dirty = true; }, true);
      }
      // 手势不等启动：screens() 还没回、失败或返回 [] 时来的也照样送达（R8）。
      const gesture = name => `${name}${page.started ? '' : '（启动之前）'}`;
      add(2, gesture('拖动'), () => {
        const all = world.screens.map(s => s.frame), left = Math.min(...all.map(f => f.x)) - 100, right = Math.max(...all.map(f => f.x + f.width)) + 100;
        const top = Math.min(...all.map(f => f.y)) - 100, bottom = Math.max(...all.map(f => f.y + f.height)) + 100;
        page.grab = { dx: page.boot.butler?.tucked ? 0 : Math.round((rand() - 0.5) * 80), dy: -Math.round(rand() * 100) };    // 抓在角色身上：指针在脚底上方、水平在身体上
        page.hands.drag.move({ x: Math.round(left + rand() * (right - left)), y: Math.round(top + rand() * (bottom - top)) });
        if (rand() < 0.7) page.hands.drag.end();
      }, true);
      add(2, gesture('轻点（半藏的探出）'), page.hands.tap, true);
      add(3, gesture('长按菜单：收起到边缘'), page.hands.long, true);
      if (stateStale(page)) {                                                  // hello 一启动就发，配置随时可能到（屏幕列表之前也一样）
        add(3, 'state 消息到达', () => {
          const before = page.character;                                       // butler.js 的 state 处理：hello 回包与 screens() 回包谁先到都随机
          page.character = world.character; page.known.add(page.character); page.flags = { ...world.flags }; page.dirty = true;
          if (configArrived(page.sprites, before, page.character)) page.firstConfig = page.character;
          if (page.boot.booting) page.paintFirst();
        });
      }
      add(2, '换角色（设置）', () => { world.character = pick(CHARACTERS.filter(c => c !== world.character)); }, true);
      add(2, '换姿态（待签或在跑）', () => { world.flags = { waiting: rand() < 0.4, working: rand() < 0.5 }; }, true);
      add(3, '一张帧图的素材坏了', () => { world.broken.add(pick(rand() < 0.6 ? ALL_PATHS.filter(path => path.startsWith(`sprites/${world.page.character}/`)) : ALL_PATHS)); }, true);
      if (world.broken.size) add(2, '坏掉的素材恢复', () => { world.broken.delete(pick([...world.broken])); }, true);
      add(1, '睡眠', () => { world.sleeping = true; }, true);
      add(1, '系统的「减少动态效果」开关', () => { world.reduced = !world.reduced; world.page.jolt = true; world.page.dirty = true; }, true);
      add(1, '页面重载', reload, true);
    } else {
      add(3, '唤醒', () => {
        world.sleeping = false;
        const trigger = pick(['focus', 'pageshow', 'visibilitychange']);
        world.woke = world.staleSince;
        if (rereadsScreens(trigger, 'visible')) readScreens();
        world.trace.push(`  （唤醒触发 ${trigger}）`);
      });
    }
    add(1, '屏幕变化', () => { world.screens = randomScreens(rand, host.phone); world.staleSince = true; world.woke = false; }, true);
    return list;
  };

  // idle：页面已启动、没有任何事件在路上（含帧图加载）、也画过最新的一帧；quiet：再加上目标不在等重试（place 失败后目标仍待提交、还没有成功送达）。
  const idle = () => world.page.started && !world.sleeping && !world.ops.length && !world.viewports && !world.images.length && !world.page.dirty;
  const waiting = () => !world.page.placed || !sameRect(world.page.g.rect, world.page.placed);
  const quiet = () => idle() && !waiting();
  // 角色的帧图都加载好了、素材也没坏：页面画的就该是想要的那一帧，不再是占位。
  const realFrame = () => world.page.started && wanted(world.page) !== null && world.page.sprites.src === wanted(world.page);
  const check = () => {
    const page = world.page, view = viewport();
    assert.ok(!world.violation, world.violation);
    // R3：页面画过一帧之后，每一步宿主手上实际生效的命中区域都严格等于页面此刻已应用的那份呈现算出来的。
    if (page.at) assert.deepEqual(world.hit, hitOf(page.at), `R3 宿主手上的命中区域与页面已应用的呈现 ${JSON.stringify(page.at)} 不一致`);
    // R11：按屏幕坐标逐像素，不把局部裁在屏幕中部；探好头后屏幕里只有头部、贴着屏幕边；展开站好后整只完整（见 strayPeek）。
    if (page.at) {
      const placed = world.host.x === page.at.origin.x && world.host.y === page.at.origin.y;            // 宿主的窗口就在页面以为的地方（没被夹到页面还不知道的屏上）
      const message = strayPeek({ at: page.at, host: world.host, view, desk: page.deskDrawn, src: page.displayed, peeking: page.peeking, whole: page.whole && placed });
      assert.equal(message, null, message);
    }
    // R2：每一步显示的都是有效图——有图、不是加载失败的图、真实帧必须是已经预载好的；首帧（页面一创建）起就是这样。
    assert.ok(page.displayed, 'R2 <img> 的 src 是空的：没有显示任何图');
    // R6：首次配置到达的那一步里（还没有任何一帧 rAF），就已经请求了该角色 idle 的第一帧；不管那时屏幕列表回了没有、页面启动了没有。
    if (page.firstConfig) assert.ok(page.requested.includes(spriteFrame(page.firstConfig, 'idle', 0)), `R6 首次配置（${page.firstConfig}）到达后没有立刻请求它 idle 的第一帧（页面${page.started ? '已启动，靠帧循环才会请求' : '还没启动'}）；已请求：${page.requested.join('、') || '无'}`);
    // R5：收到配置之前不请求、不显示任何角色的素材（只有占位）；之后只会请求、显示配置里出现过的角色。
    for (const path of [...page.requested, page.displayed].filter(src => !isPlaceholder(src))) {
      const who = /^sprites\/(\w+)\//.exec(path)[1];
      assert.ok(page.known.has(who), `R5 请求或显示了没配置过的角色素材 ${path}（页面收到过的配置：${[...page.known].join('、') || '一个也没有'}）`);
    }
    assert.ok(page.displayOk, `R2 显示的是加载失败的图 ${label(page.displayed)}（显示端出错后没有退回上一张好帧或占位）`);
    assert.ok(isPlaceholder(page.displayed) || page.loaded.has(page.displayed), `R2 显示了还没加载好的帧 ${page.displayed}（新帧没就绪前应继续显示上一张好帧或占位）`);
    // R1：头顶那块任何时刻都落在宿主当前实际视口内；藏着（过渡中 shown 为 null）什么都不画，静止后不许藏着由 R3 判。
    // 页面重载后到第一帧之前（page.at 还没有）只有首帧那一张图：宿主保留着窄窗口时，按实际显示的像素判，视口里该有的角色像素同样要达标。
    if (!page.at) {
      const sprite = { x: world.host.x + page.first.x, y: world.host.y + page.first.y, width: SIZE, height: SIZE }, seen = crossing(sprite, view);
      if (view.width < SIZE || view.height < SIZE) {
        const fill = seen ? opaqueIn(page.displayed, { x: seen.x - sprite.x, y: seen.y - sprite.y, width: seen.width, height: seen.height }) * seen.width * seen.height / (view.width * view.height) : 0;
        assert.ok(fill >= MIN_REVEAL_FILL, `R1 首帧（${label(page.displayed)}，小人在 ${JSON.stringify(sprite)}）在窄窗口 ${JSON.stringify(view)} 里露出的角色像素只占 ${(fill * 100).toFixed(0)}%，低于 ${MIN_REVEAL_FILL * 100}%`);
      }
    }
    // 呈现之后角色本身由 R11 逐像素判（探头靠屏幕边挡住身子，展开的弹出过程从屏幕边进来，都不再是「整个落在视口里」）；头顶那块照旧整个在视口里。
    if (page.at) {
      if (page.at.bubble) {
        const bubble = { ...page.at.bubble, x: world.host.x + page.at.bubble.x, y: world.host.y + page.at.bubble.y };
        assert.ok(isOn(bubble, view), `R1 头顶那块 ${JSON.stringify(bubble)} 出了视口 ${JSON.stringify(view)}`);
      }
    }
    // R3：静止下来（换屏、唤醒、重载之后）窗口在某块屏的可见区内；命中区域在实际视口内并覆盖小人的可点部分（宿主回传的尺寸与请求不同也一样，
    // place 失败、宿主保留旧窗口之后的每一步也一样：页面要恢复成与旧窗口、旧命中区域配套的那份）。
    // 还拿着没松手的（拖动只送了 move）也不判窗口在屏上：拖动中角色只夹在所有屏的外包盒里，松手才收进屏内。
    // 唯一的例外：place 刚失败、目标还待重试时，宿主保留的旧窗口可能本来就不在屏上（换屏后），窗口在屏上与摆到最终位置这两条等重试成功再判；
    // 序列收尾要等到重试真正送达（目标不再等重试）才算静止，宿主一直不理就把它恢复正常再收尾。
    if (idle() && !(world.staleSince && !world.woke)) {
      if (!waiting() && !page.holding) assert.ok(world.screens.some(s => isOn(world.host, s.visible)), `R3 窗口 ${JSON.stringify(world.host)} 不在任何一块屏的可见区内：${JSON.stringify(world.screens.map(s => s.visible))}`);
      const local = { x: 0, y: 0, width: view.width, height: view.height }, pose = page.at.pose;
      assert.ok(world.hit, 'R3 还没有提交过命中区域');
      // 按实际裁切与命中区域判：只有实际窗口放不下整只小人时才藏着；探头时角色那块命中区域贴着屏幕边、盖住屏幕里露出的头（贴边窗口里其余透明处都穿过去），展开时在角色框里。
      assert.ok(page.at.shown || view.width < SIZE || view.height < SIZE, `R3 静止后角色还藏着，实际窗口 ${JSON.stringify(view)} 放得下整只小人`);
      for (const h of world.hit) assert.ok(isOn(h, local), `R3 命中区域 ${JSON.stringify(h)} 出了视口 ${JSON.stringify(local)}`);
      const body = world.hit.find(h => h.id === 'butler');
      if (page.at.tucked) {
        const edge = page.at.tucked === 'right' ? local.width - body.width : 0, heads = pointsOf(page.displayed).map(p => project(p, pose, { x: 0, y: 0 })).filter(q => within(local, q.x, q.y));
        const covered = heads.filter(q => within(body, q.x, q.y)).length;
        assert.equal(body.x, edge, `R3 探头时角色的命中区域 ${JSON.stringify(body)} 没有贴着屏幕边`);
        assert.ok(heads.length * 4 < 300 || covered >= heads.length * 0.6, `R3 探头时命中区域 ${JSON.stringify(body)} 只盖住屏幕里露出的头的 ${(covered / heads.length * 100).toFixed(0)}%`);
      } else if (page.at.shown) assert.ok(body && isOn(body, page.at.shown), `R3 展开时角色的命中区域 ${JSON.stringify(body)} 不在角色框 ${JSON.stringify(page.at.shown)} 里`);
      const core = page.at.shown && !page.at.tucked && { x: pose.x - SIZE * 0.15, y: pose.y - SIZE * 0.8, width: SIZE * 0.3, height: SIZE * 0.6 }, seen = core && page.at.shown && crossing(core, local);
      assert.ok(!seen || world.hit.some(h => h.id === 'butler' && isOn(seen, h)), `R3 命中区域 ${JSON.stringify(world.hit)} 没有盖住小人的可点部分 ${JSON.stringify(seen)}`);
      assert.deepEqual(world.hit.find(h => h.id === 'panel') ?? null, page.at.bubble && { id: 'panel', ...page.at.bubble }, 'R3 头顶那块的命中区域与页面画出的不是同一份');
      if (!waiting() && sameRect(world.host, page.g.rect) && page.at.shown) {
        assert.equal(page.at.tucked, page.boot.butler.tucked, 'R3 静止后呈现的探头与目标不一致');
        const side = page.at.tucked, want = side === 'right' ? page.g.rect.width + peekOf(page.displayed) : side ? -peekOf(page.displayed) : page.g.foot.x, angle = Math.abs(pose.a);
        assert.ok(Math.abs(pose.x - want) < 0.5 && Math.abs(pose.y - page.g.foot.y) < 0.5 && (side ? angle >= DUCK_ANGLE - 3 && angle <= MAX_PEEK_ANGLE + 1 : angle < 1),
          `R3 静止后小人没有摆到最终位置：姿态 ${JSON.stringify(pose)}，应在 x=${want}、y=${page.g.foot.y}${side ? '、探头角度' : '、立直'}`);
        assert.deepEqual(page.at.bubble, page.g.bubble, 'R3 静止后头顶那块没有摆出来');
      }
    }
  };

  return { world, rand, events, check, quiet, realFrame, wanted, boot: () => {
    const v = world.screens[0].visible;                                        // iPhone 的宿主保留着上次半藏在右边的窄窗口
    const w = world.screens[Math.floor(rand() * world.screens.length)].visible;     // 宿主把浮窗放在键盘焦点所在的屏（不一定是主屏）
    world.host = host.phone ? { x: v.x + v.width - REVEAL, y: v.y + Math.round((v.height - SIZE) / 2), width: REVEAL, height: SIZE }
      : { x: w.x + Math.round(rand() * (w.width - SIZE - 2 * PAD)), y: w.y + Math.round(rand() * (w.height - CHAR_H)), width: SIZE + 2 * PAD, height: CHAR_H };
    world.view = { width: world.host.width, height: world.host.height };
    reload();
  } };
}

// 随机的 STEPS 步之后不再有用户操作和换屏，把还没送达的事件都送完、再轮询一次屏幕，系统静止下来就会判 R3。收尾的第 RECOVER 步宿主恢复正常，
// 之后被拒绝过的 place 还要等退避到点（至多 RETRY_MAX，靠「时间过去」）才重试，所以收尾留到 SETTLE 步。
async function runSequence(seed, host) {
  const { world, rand, events, check, boot, quiet, realFrame, wanted } = createWorld(seed, host);
  const fail = (step, message) => new Error(`种子 ${seed}（宿主 ${host.name}），${step ? `第 ${step} 步出错：` : ''}${message}\n到这一步为止的事件（最短失败前缀）：\n${world.trace.join('\n')}\n重放：BUTLER_SEED=${seed} BUTLER_HOST=${host.name} node --test test/plugins/space-butler/rules.test.mjs`);
  try { boot(); check(); } catch (error) { throw Object.assign(fail(0, `启动时：${error.message}`), { cause: error }); }
  for (let step = 1; step <= STEPS + SETTLE; step++) {
    const settling = step > STEPS;
    if (step === STEPS + RECOVER) { world.flaky = 0; world.broken.clear(); world.trace.push('  （收尾：宿主恢复正常，坏掉的素材恢复）'); }
    if (settling && quiet() && realFrame() && !world.staleSince) return;
    const list = events().filter(e => !(settling && e.user)), total = list.reduce((n, e) => n + e.weight, 0);
    let roll = rand() * total, chosen = list[0];
    for (const e of list) { roll -= e.weight; if (roll < 0) { chosen = e; break; } }
    world.trace.push(`${step}. ${chosen.name}`);
    try { chosen.run(); await flush(); check(); } catch (error) { throw Object.assign(fail(step, error.message), { cause: error }); }
  }
  const page = world.page;
  throw fail(0, !page.started ? 'R2 页面一直没有启动（screens() 不回时应靠轮询或唤醒重读后往下走）'
    : page.sprites.src !== wanted(page) && !world.images.length ? `R2 素材都恢复、帧图都加载完了，页面仍显示 ${label(page.sprites.src)}，没有切回 ${wanted(page)}`
      : '送完所有事件后系统一直没有静止下来');
}

// R11 的确定性用例（复现 iPhone 上展开时闪一下半截角色）：宿主在 place 调用的当下就改窗口（UIWindow.frame），回包与 WebKit 视口都晚到；
// 宿主保留着旧版半藏的窄窗口启动，换到贴边窗口、探好头后轻点展开，逐个事件按屏幕坐标逐像素判：从不把局部裁在屏幕中部，探好头后屏幕里只有头部，
// 展开站好后整只完整；窗口在页面以为的原点上的相邻两帧不跳；展开不发 place。
test('iPhone 右侧探头 → 轻点展开（宿主同步改窗口，回包与视口晚到）：每一步都不把局部画到屏幕中部，探头只露出头，展开从探头接着走、站好后完整，不发 place', async () => {
  const desk = { x: 0, y: 0, width: 382, height: 678 }, src = spriteFrame('codi', 'idle');
  let host = { x: desk.width - REVEAL, y: 347, width: REVEAL, height: SIZE }, view = sizeOf(host), drawn = null, out = null, motion = motionOf(), before = null, peeking = false;
  const replies = [], places = [], trace = [];
  const queue = geometryQueue({
    place: rect => { places.push(rect); host = { ...rect }; return new Promise(resolve => replies.push(() => resolve({ ...rect }))); },
    layout: async () => {}, view: () => view,
  });
  const boot = startup({ phone: true });
  boot.read([{ main: true, visible: desk }], host);
  const look = label => {
    trace.push(label);
    const seen = { x: host.x, y: host.y, width: Math.min(host.width, view.width), height: Math.min(host.height, view.height) }, settled = host.x === drawn.origin.x && host.y === drawn.origin.y;
    peeking = Boolean(boot.butler.tucked) && Boolean(drawn.shown) && (peeking || (settled && beyond(drawn, host, desk) >= PEEKS.codi - PEEK_SLACK));
    const whole = !boot.butler.tucked && out.pose.vx === 0 && out.pose.x === boot.butler.x;
    assert.equal(strayPeek({ at: drawn, host, view: seen, desk, src, peeking, whole }), null, `${trace.join(' → ')}`);
  };
  const frame = label => {
    out = present(queue, boot.butler, desk, 0, src, motion); motion = advance(motion, out); drawn = out.at; queue.applied(drawn); look(label);
    const settled = drawn.shown && host.x === drawn.origin.x && host.y === drawn.origin.y, now = settled ? { x: host.x + drawn.pose.x, y: host.y + drawn.pose.y, a: drawn.pose.a, m: drawn.pose.m } : null;
    if (now && before) assert.equal(leap(before, now, 0.016, boot.butler.tucked), null, `${trace.join(' → ')}`);
    before = now;
  };
  const reply = async label => { replies.shift()(); await flush(); look(label); };
  const resize = label => { view = sizeOf(host); look(label); };
  frame('探头的第一帧');
  while (replies.length || view.width !== host.width || view.height !== host.height) {
    if (replies.length) await reply('回包');
    if (view.width !== host.width || view.height !== host.height) resize('视口生效');
    frame('下一帧');
  }
  for (let i = 0; i < 40; i++) frame('探头静止');
  assert.deepEqual([drawn.tucked, peeking], ['right', true]);
  const placed = places.length;
  untuck(boot.butler, desk);
  frame('轻点后的第一帧');
  assert.ok(drawn.posed && drawn.pose.x > host.width, '轻点后的第一帧仍从探头的姿态接着走（脚底还在屏幕外）');
  for (let i = 0; i < 90; i++) frame('展开');
  assert.deepEqual([drawn.tucked, drawn.pose.a], [null, 0], '展开站好了');
  assert.equal(places.length, placed, `轻点展开不发 place（发了 ${JSON.stringify(places.slice(placed))}）`);
});

test(`随机事件序列（${SEEDS.length} 条 × ${STEPS} 步 × 宿主 ${HOSTS.map(h => h.name).join('、')}）：页面摆位始终在实际视口内，命中区域就是画出的那份，静止后窗口在屏上`, async () => {
  for (const host of HOSTS) for (const seed of SEEDS) await runSequence(seed, host);
});


// MARK: 拖动与窗口异步移动（动态几何不变量）

// 页面（butler.js 的 draw 与拖动手势）接上一个会延迟的宿主：place 在调用后 `apply` 帧改窗口、`reply` 帧回包，窗口改了之后视口再过 `lag` 帧才跟上；
// 指针事件的页内坐标（x、y）按事件当时宿主真实的窗口原点算，screenX/screenY 与宿主的 Y 基准差一个常量。每帧记下角色在屏幕上的位置：真实窗口原点加页面里画的姿态（place 调用前后各量一次）。
const LAGS = [{ apply: 0, reply: 1, lag: 0 }, { apply: 0, reply: 2, lag: 2 }, { apply: 1, reply: 2, lag: 1 }, { apply: 2, reply: 3, lag: 3 }];
function rig({ screens, butler = at(700, 600), apply = 0, reply = 2, lag = 1, reduced = false, panel = 0 }) {
  const list = structuredClone(screens), boot = startup(), host = { win: null, view: null }, ops = [], views = [], places = [];
  const home = windowFor(butler, pickVisible(list, butler), 0, true).rect;
  host.win = { ...home }; host.view = sizeOf(home);
  assert.equal(boot.read(structuredClone(list), home), 'start');
  const state = { frames: 0, pose: null, schedule: null, depth: undefined, origin: null, tick: 0, panel };
  const rect = r => ({ x: r.x, y: r.y, width: r.width, height: r.height });
  const queue = geometryQueue({
    place: r => new Promise(resolve => {
      places.push(rect(r));
      const op = { rect: rect(r), applyAt: state.frames + apply, replyAt: state.frames + reply, resolve, applied: false, replied: false };
      ops.push(op); if (apply === 0) { op.applied = true; host.win = rect(r); views.push({ at: state.frames + lag, size: sizeOf(r) }); }
    }),
    layout: async () => {}, view: () => host.view,
  });
  const sprites = { draw() {}, get src() { return spriteFrame('pina', 'idle'); } };
  const drag = createDrag({ boot, origin: () => queue.actual ?? home });
  const settleHost = () => {                                                         // 宿主这一帧到点的事：改窗口、视口跟上、回包
    for (const op of ops) if (!op.applied && state.frames >= op.applyAt) { op.applied = true; host.win = rect(op.rect); views.push({ at: state.frames + lag, size: sizeOf(op.rect) }); }
    for (const v of views.filter(v => v.at <= state.frames)) host.view = v.size;
    views.splice(0, views.length, ...views.filter(v => v.at > state.frames));
    for (const op of ops) if (op.applied && !op.replied && state.frames >= op.replyAt) { op.replied = true; op.resolve(rect(op.rect)); }
  };
  const screenOf = at => at.shown ? { x: host.win.x + at.pose.x, y: host.win.y + at.pose.y, box: at.shown, viewport: { ...host.view }, tucked: at.tucked } : null;
  const r = { boot, host, queue, drag, places, state, home,
    pointer: pos => ({ x: pos.x - host.win.x, y: pos.y - host.win.y, screenX: pos.x + 40, screenY: pos.y + 700 }),     // 指针事件：页内坐标按此刻真实窗口原点，屏幕坐标另一个基准
    async frame() {
      state.frames++; state.tick++; settleHost(); await flush();
      const butlerNow = boot.butler, motion = { pose: state.pose, schedule: state.schedule, depth: state.depth, origin: state.origin, now: state.frames * 16, dt: state.frames > 1 ? 0.016 : 0, reduced, holding: drag.holding, random: () => 0.5 };
      const out = paint({ sprites, queue, butler: butlerNow, visible: boot.desk, panelHeight: butlerNow.tucked ? 0 : state.panel, character: 'pina', state: 'idle', tick: state.tick, motion });
      ({ pose: state.pose, schedule: state.schedule, depth: state.depth, origin: state.origin } = out);
      const before = screenOf(out.at);
      queue.applied(out.at);
      const after = screenOf(out.at);
      await flush();
      return { at: out.at, before, after, butler: { ...butlerNow }, desk: boot.desk, win: { ...host.win }, pose: out.pose };
    },
  };
  return r;
}
const clampTo = (v, low, high) => Math.max(low, Math.min(high, v));

// 一帧里角色在屏幕上的位置（place 调用前后各一份）都得在真实视口里、离应在的位置不远（或整个藏着）；`truth` 是角色应在的脚底，`top` 是所在屏可见区的顶边。
function checkFrame(label, f, truth, { tolX, tolY, top }) {
  for (const seen of [f.before, f.after]) {
    if (!seen) continue;
    assert.ok(Math.abs(seen.y - truth.y) <= tolY && Math.abs(seen.x - truth.x) <= tolX, `${label}：屏幕位置 ${JSON.stringify([seen.x, seen.y])}，应在 ${JSON.stringify(truth)}`);
    assert.ok(seen.y - SIZE >= top - 1, `${label}：角色框顶 ${seen.y - SIZE} 越过了可见区顶边 ${top}，头部被裁`);
    const box = seen.box, view = seen.viewport;
    if (!seen.tucked) assert.ok(box.x >= -1 && box.y >= -1 && box.x + box.width <= view.width + 1 && box.y + box.height <= view.height + 1, `${label}：角色被视口裁切 ${JSON.stringify([box, view])}`);
  }
}

// 手势：指针按 `path(t)`（相对起点的位移）走 `frames` 帧，抓在角色身上（脚底在指针下 `-dy`、右 `-dx`）；每帧先送一次 move 再画一帧，逐帧判：
// 抓取点与指针一一对应（脚底就是指针减抓取偏移，不因窗口异步移动错配）、角色屏幕坐标不飞到屏顶、不被裁、相邻两帧的跳变不超过 maxStep（手势在宿主延迟里走过的路程）、拖动期间窗口是紧凑浮窗。
async function dragRun({ rig: r, path, frames, label, tolY = 40, maxStep, dx = 12, dy = -50, top = null }) {
  const b = r.boot.butler, desk = r.boot.desk, home = { x: b.x, y: b.foot };
  r.drag.start(r.pointer({ x: home.x + dx, y: home.y + dy }));
  let previous = null, shown = 0, hidden = 0;
  const docks = new Set();
  for (let t = 0; t <= frames; t++) {
    const d = path(t), pointer = { x: home.x + dx + d.x, y: home.y + dy + d.y };
    r.drag.move(r.pointer(pointer));
    const at = r.boot.butler, v = r.boot.desk, free = pointer.x - dx >= v.x + SIZE / 2 && pointer.x - dx <= v.x + v.width - SIZE / 2;
    if (free && v === desk) assert.ok(Math.abs(at.x - (pointer.x - dx)) < 1e-6, `${label} 第 ${t} 帧：脚底 x ${at.x} 与指针 ${pointer.x - dx} 错配`);
    const f = await r.frame(), truth = { x: f.butler.x, y: f.butler.foot };
    docks.add(dockOf(truth.x, f.desk));
    checkFrame(`${label} 第 ${t} 帧`, f, truth, { tolX: maxStep, tolY, top: top ?? f.desk.y });
    const seen = f.after;
    if (seen && previous) assert.ok(Math.hypot(seen.x - previous.x, seen.y - previous.y) <= maxStep, `${label} 第 ${t} 帧：相邻两帧跳了 ${Math.hypot(seen.x - previous.x, seen.y - previous.y).toFixed(1)}（上限 ${maxStep}）`);
    previous = seen; if (seen) shown++; else hidden++;
    assert.equal(f.win.height, CHAR_H, `${label} 第 ${t} 帧：拖动期间窗口是紧凑浮窗`);
  }
  return { shown, hidden, docks };
}

test('拖动从屏幕中部横向跨过左右贴边带、往返，宿主延迟 1–3 帧：窗口始终是紧凑浮窗，角色不飞到屏顶、不被裁、不抖，抓取点与指针一一对应', async () => {
  const screens = [frameOf(0, 0, 1440, 825, true)];
  for (const [i, lag] of LAGS.entries()) {
    const r = rig({ screens, ...lag }), speed = 17;
    await r.frame(); await r.frame();
    const path = t => ({ x: 640 * Math.sin(2 * Math.PI * t / 240), y: 20 * Math.sin(2 * Math.PI * t / 120) });   // 700 → 1340 → 60 → 700：右、左贴边带都跨过去
    const out = await dragRun({ rig: r, path, frames: 240, label: `延迟 ${JSON.stringify(lag)}`, maxStep: speed * (lag.reply + lag.lag + 3) });
    assert.ok(out.hidden <= 4, `延迟 ${i}：几乎每帧都画着（藏着的 ${out.hidden} 帧）`);
    assert.ok(r.places.every(rect => rect.height === CHAR_H && rect.y > 25 + 100), '提交过的窗口都是紧凑浮窗，没有顶边贴屏顶的高窗');
    assert.deepEqual([...out.docks].map(String).sort(), ['left', 'null', 'right'], '确实拖进过左右两个贴边带（那里本来会换成顶边贴屏顶的高窗）');
    r.drag.end({});
    assert.equal(r.boot.butler.tucked, null, '松手时离边很远：站在中间');
  }
});

test('松手落进贴边带（站着或探头）：紧凑窗换成顶边贴屏顶的高窗，place 在飞与回包前后、视口晚到的每一帧，角色都不向屏顶跃迁（要么藏着，要么在原处），最终站好在落点', async () => {
  const screens = [frameOf(0, 0, 1440, 825, true)];
  const cases = [
    { x: 1300, foot: 600, tucked: null }, { x: 1395, foot: 600, tucked: 'right' }, { x: 150, foot: 600, tucked: null }, { x: 70, foot: 600, tucked: 'left' }, { x: 1300, foot: 420, tucked: null }, { x: 140, foot: 700, tucked: null },
  ];
  for (const lag of LAGS) for (const c of cases) {
    const label = `延迟 ${JSON.stringify(lag)} 落在 ${JSON.stringify(c)}`, r = rig({ screens, ...lag, butler: at(700, c.foot) });
    await r.frame(); await r.frame();
    await dragRun({ rig: r, path: t => ({ x: (c.x - 700) * Math.min(1, t / 24), y: 0 }), frames: 30, label, maxStep: 26 * (lag.reply + lag.lag + 3) });
    r.drag.end({});
    assert.equal(r.boot.butler.tucked, c.tucked, `${label}：松手按落点探头或站着`);
    let hidden = 0, last = null;
    for (let i = 0; i < 80; i++) {
      const f = await r.frame();
      checkFrame(`${label} 松手后第 ${i} 帧`, f, { x: f.butler.x, y: f.butler.foot }, { tolX: Infinity, tolY: 12, top: f.desk.y });
      if (!f.after) hidden++;
      last = f;
    }
    assert.ok(hidden > 0, `${label}：窗口形状变了，先藏着（有 ${hidden} 帧藏着）`);
    assert.ok(last.at.shown && last.at.posed, `${label}：最后画出来了，照姿态画`);
    assert.deepEqual([last.win.y, last.win.height > CHAR_H], [25, true], `${label}：最后是顶边贴屏顶的贴边窗口`);
    assert.equal(last.at.tucked, c.tucked);
    assert.ok(Math.abs(last.after.y - c.foot) <= 1, `${label}：站好在落点的脚底`);
    assert.equal(r.queue.pending, false, `${label}：提交完了，不再需要帧`);
  }
});

test('多屏拖动：左右并排（底边不齐）与上下排列（顶边、宽度不齐）里来回跨屏，角色一直跟着指针所在的屏，不飞到屏顶、不被裁，松手站进那块屏', async () => {
  const layouts = {
    并排: { screens: [frameOf(0, 0, 1440, 900, true), frameOf(1440, 100, 1280, 720)], start: at(700, 600), path: t => ({ x: 1400 * Math.sin(Math.PI * t / 120) ** 2, y: -120 * Math.sin(Math.PI * t / 120) }), step: 24, tolY: 150 },
    上下排列: { screens: [frameOf(0, 0, 1440, 900, true), frameOf(200, 900, 1000, 700)], start: at(700, 600), path: t => ({ x: 0, y: 600 * Math.sin(Math.PI * t / 120) ** 2 }), step: 20, tolY: 220 },
  };
  for (const [name, { screens, start, path, step, tolY }] of Object.entries(layouts)) for (const lag of LAGS) {
    const label = `${name} 延迟 ${JSON.stringify(lag)}`, r = rig({ screens, ...lag, butler: start });
    await r.frame(); await r.frame();
    const top = Math.min(...screens.map(s => s.visible.y)), visited = new Set();
    const out = await dragRun({ rig: r, path, frames: 120, label, tolY, top, maxStep: step * (lag.reply + lag.lag + 3) });
    r.drag.end({});
    for (let i = 0; i < 40; i++) { const f = await r.frame(); visited.add(f.desk); checkFrame(`${label} 松手后第 ${i} 帧`, f, { x: f.butler.x, y: f.butler.foot }, { tolX: 80, tolY: 12, top: f.desk.y }); }
    const f = await r.frame(), want = screens[0].visible, v = f.desk;
    assert.deepEqual(v, want, `${label}：拖回原来的屏，松手站在那里`);
    assert.ok(f.after && f.at.posed && Math.abs(f.after.y - f.butler.foot) <= 1, `${label}：最后站好、画在应在的位置`);
    assert.ok(out.shown > 100, `${label}：多数帧都画着`);
  }
});

test('多屏拖动的中途松手：落在另一块屏上，按那块屏站住或探头，窗口换成那块屏里的形状，不闪到任何一块屏的顶边', async () => {
  const screens = [frameOf(0, 0, 1440, 900, true), frameOf(1440, -300, 1920, 1080)];
  for (const lag of LAGS) {
    const label = `延迟 ${JSON.stringify(lag)}`, r = rig({ screens, ...lag, butler: at(700, 600) });
    await r.frame(); await r.frame();
    await dragRun({ rig: r, path: t => ({ x: 1000 * Math.min(1, t / 40), y: -100 * Math.min(1, t / 40) }), frames: 50, label, tolY: 120, top: -300 + 25, maxStep: 20 * (lag.reply + lag.lag + 3) });
    r.drag.end({});
    assert.deepEqual([r.boot.desk, r.boot.butler.tucked], [screens[1].visible, null], `${label}：落在第二块屏上站着`);
    for (let i = 0; i < 60; i++) { const f = await r.frame(); checkFrame(`${label} 松手后第 ${i} 帧`, f, { x: f.butler.x, y: f.butler.foot }, { tolX: 80, tolY: 12, top: f.desk.y }); }
  }
});

test('pointercancel 取消拖动与正常松手一样：清掉抓取、按当前位置 settle（靠边就探头），之后的 move 不再动角色，窗口回到静止形态', async () => {
  const screens = [frameOf(0, 0, 1440, 825, true)];
  for (const [name, x, expected] of [['中间取消', 760, null], ['贴边取消', 1400, 'right'], ['贴左取消', 80, 'left']]) for (const lag of LAGS) {
    const label = `${name} 延迟 ${JSON.stringify(lag)}`, r = rig({ screens, ...lag });
    await r.frame(); await r.frame();
    r.drag.end({ cancelled: true });                                                       // 没在拖：什么都不做
    assert.equal(r.drag.holding, false);
    await dragRun({ rig: r, path: t => ({ x: (x - 700) * Math.min(1, t / 20), y: 0 }), frames: 24, label, maxStep: 26 * (lag.reply + lag.lag + 3) });
    assert.equal(r.drag.holding, true);
    const at = { ...r.boot.butler };
    r.drag.end({ cancelled: true });
    assert.equal(r.drag.holding, false, `${label}：抓取清掉了`);
    assert.equal(r.boot.butler.tucked, expected, `${label}：按当前位置 settle`);
    r.drag.move(r.pointer({ x: 300, y: 300 })); r.drag.move(r.pointer({ x: 1000, y: 200 }));
    assert.deepEqual([r.boot.butler.x, r.boot.butler.foot], [clampTo(at.x, SIZE / 2, 1440 - SIZE / 2), at.foot].map((v, i) => i ? v : r.boot.butler.x), `${label}：取消之后的 move 不再动角色`);
    assert.equal(r.boot.butler.foot, at.foot);
    for (let i = 0; i < 80; i++) { const f = await r.frame(); checkFrame(`${label} 取消后第 ${i} 帧`, f, { x: f.butler.x, y: f.butler.foot }, { tolX: Infinity, tolY: 12, top: f.desk.y }); }
    assert.equal(r.queue.pending, false, `${label}：窗口静止了`);
    assert.deepEqual(r.places.at(-1), windowFor(r.boot.butler, r.boot.desk, 0).rect, `${label}：最后提交的是 settle 之后的窗口`);
  }
});

test('拖动指针：用宿主确认的原点锚定，之后只用屏幕坐标增量，窗口异步移动、页内坐标怎么变都不影响；缺屏幕坐标或单步过大退回窗口原点加页内坐标', () => {
  const t = pointerTracker(), origin = { x: 100, y: 200 };
  assert.deepEqual(t.start({ x: 30, y: 40, screenX: 500, screenY: 900 }, origin), { x: 130, y: 240 }, '锚点 = pointerOf(原点, 页内坐标)');
  assert.deepEqual(t.move({ x: -9999, y: 7, screenX: 512, screenY: 897 }, { x: -5, y: -5 }), { x: 142, y: 237 }, '窗口已移走、页内坐标面目全非：只看屏幕增量');
  assert.deepEqual(t.move({ x: 1, y: 1, screenX: 600, screenY: 900 }, origin), { x: 230, y: 240 });
  assert.deepEqual(t.move({ x: 15, y: 20, screenX: undefined, screenY: NaN }, origin), pointerOf(origin, { x: 15, y: 20 }), '缺屏幕坐标：退回窗口原点加页内坐标');
  assert.deepEqual(t.move({ x: 50, y: 60, screenX: 650, screenY: 920 }, origin), pointerOf(origin, { x: 50, y: 60 }), '重新定锚后没有屏幕坐标可比：继续用窗口原点');
  assert.deepEqual(t.move({ x: 51, y: 60, screenX: 651, screenY: 920 }, origin), { x: 151, y: 260 }, '后面又有屏幕坐标：以退回那一刻为锚继续走增量');
  const jump = t.move({ x: 70, y: 70, screenX: 651 + MAX_DRAG_STEP + 1, screenY: 920 }, origin);
  assert.deepEqual(jump, pointerOf(origin, { x: 70, y: 70 }), '单步增量超出上限：不信增量，回到窗口原点加页内坐标');
  t.stop();
  assert.deepEqual(t.move({ x: 5, y: 6, screenX: 1, screenY: 2 }, origin), pointerOf(origin, { x: 5, y: 6 }), '没有锚点（没开始或已结束）：用窗口原点');
});

test('拖动手势：拖在屏缝上时重读屏幕列表（holding）不做单屏 fit，角色不横跳；松手 settle 才收进目标屏', () => {
  const screens = LAYOUTS.并排, boot = startup();
  boot.read(structuredClone(screens), { x: 628, y: 472, width: 144, height: 136 });
  const drag = createDrag({ boot, origin: () => ({ x: 0, y: 0 }) });
  drag.start({ x: boot.butler.x, y: boot.butler.foot, screenX: boot.butler.x, screenY: boot.butler.foot });
  drag.move({ x: 1440, y: 500, screenX: 1440, screenY: 500 });
  assert.equal(boot.butler.x, 1440, '拖到屏缝');
  assert.equal(boot.read(structuredClone(screens), null, { holding: drag.holding }), 'fit');
  assert.equal(boot.butler.x, 1440, '拖着重读屏幕列表：指针没动，角色不横跳');
  drag.move({ x: 1440, y: 500, screenX: 1440, screenY: 500 });
  assert.equal(boot.butler.x, 1440);
  drag.end({ x: 1440, y: 500, screenX: 1440, screenY: 500 });
  const right = screens[1].visible;
  assert.ok(boot.butler.x >= right.x + SIZE / 2 && boot.butler.x <= right.x + right.width - SIZE / 2, '松手后收进目标屏');
  assert.equal(boot.read(structuredClone(screens)), 'fit');
});

test('拖动手势：宿主窗口异步移动时指针不错配；旧做法（页内坐标加没回包的旧窗口原点）会错配', () => {
  const screens = [frameOf(0, 0, 1440, 825, true)], boot = startup(), win = { x: 628, y: 472 };
  boot.read(structuredClone(screens), { x: 628, y: 472, width: 144, height: 136 });
  const drag = createDrag({ boot, origin: () => ({ x: 628, y: 472 }) });                 // 宿主确认的原点停在旧窗口上（place 还没回包）
  const event = (x, y) => ({ x: x - win.x, y: y - win.y, screenX: x + 3, screenY: y + 9 });
  drag.start(event(710, 550));
  const dx = 710 - boot.butler.x;
  win.x = 760; win.y = 470;                                                              // 窗口已经跟着挪走了，页内坐标变了
  drag.move(event(800, 552));
  assert.equal(boot.butler.x, 800 - dx, '脚底按指针的真实屏幕位置走');
  assert.notEqual(pointerOf({ x: 628, y: 472 }, event(800, 552)).x, 800, '旧做法：页内坐标加旧原点，已经偏了');
});

test('windowFor 的 holding：拖着时在贴边带里也是紧凑窗口，松手（holding 为假）后才是顶边贴屏顶的高窗；探头不受影响', () => {
  const dockX = 1300;
  const free = windowFor(at(dockX, 600), visible), held = windowFor(at(dockX, 600), visible, 0, true);
  assert.equal(free.rect.y, visible.y, '松手后：站在贴边带里用高窗');
  assert.deepEqual(held.rect, { x: dockX - (SIZE + 2 * PAD) / 2, y: 600 + PAD - CHAR_H, width: SIZE + 2 * PAD, height: CHAR_H }, '拖着：紧凑窗，窗底恒为脚底加 PAD');
  assert.equal(held.edges.top, false);
  assert.deepEqual(windowFor(at(1440 - SIZE / 2, 600, 'right'), visible, 0, true).rect, windowFor(at(1440 - SIZE / 2, 600, 'right'), visible).rect, '探头的窗口与 holding 无关');
  const out = present(setup({ width: 9999, height: 9999 }).queue, at(dockX, 600), visible, 0, spriteFrame('pina', 'idle'), motionOf(0, { holding: true }));
  assert.deepEqual(out.g.rect, held.rect, 'present 把 motion.holding 交给 windowFor');
});

test('窗口换形状、原点相差很远且还没定下来：整个藏着（连头顶那块），定下来再画；纯平移（拖动跟随）不藏', () => {
  const compact = windowFor(at(700, 600), visible, 0, true), dock = { ...windowFor(at(1300, 600), visible), tucked: null }, stay = { ...compact, tucked: null };
  const old = { ...compact.rect }, view = sizeOf(old);
  const hidden = landing(dock, [old, dock.rect].map(r => ({ ...r, ...(r === old ? view : {}) })), restOf(dock), false);
  assert.deepEqual([hidden.shown, hidden.pose, hidden.bubble, hidden.caret], [null, null, null, null], '紧凑窗 → 贴边高窗，没回包：藏着');
  const back = landing(stay, [dock.rect, stay.rect], restOf(stay), false);
  assert.equal(back.shown, null, '贴边高窗 → 紧凑窗：藏着');
  const lagging = landing(dock, [{ x: dock.rect.x, y: dock.rect.y, width: 144, height: 136 }, dock.rect], restOf(dock), false);
  assert.equal(lagging.shown, null, '窗口到位、视口没跟上：夹进视口会画到屏顶，藏着');
  assert.ok(landing(dock, [dock.rect], restOf(dock), true).shown, '窗口与视口都定下来了：画出来');
  const moved = { ...stay, rect: { ...stay.rect, x: stay.rect.x + 90 } };                  // 拖动跟随：窗口只是平移
  assert.ok(landing(moved, [{ ...stay.rect }, moved.rect], restOf(moved), false).shown, '纯平移不藏');
});

test('geometryQueue.pending 与 absorb：提交在飞、重试、视口没跟上都算还要画；宿主上报的窗口矩形（screens 事件 frame）与已知不同就纠正并重新提交，在飞时不吸收', async () => {
  const { gates, state, queue } = setup({ width: 144, height: 136 });
  const small = { ...windowFor(at(700, 600), visible, 0), tucked: null }, big = { ...windowFor(at(700, 600), visible, 80), tucked: null };
  assert.equal(queue.pending, false, '还没画过');
  step(queue, small); await flush();
  assert.equal(queue.pending, true, 'place 在飞');
  queue.absorb(rectOf(5, 5, 144, 136));
  assert.equal(queue.actual, null, '提交在飞：不吸收');
  gates[0].resolve(small.rect); await flush();
  assert.equal(queue.pending, false, '提交完、视口也跟上：静止，不再要帧');
  step(queue, big); await flush(); gates[1].resolve(big.rect); await flush();
  assert.equal(queue.pending, true, '回包了、视口（innerWidth）还是旧的：还要画');
  state.seen = sizeOf(big.rect);
  assert.equal(queue.pending, false);
  queue.absorb({ ...big.rect });
  step(queue, big); await flush();
  assert.equal(gates.length, 2, '上报的与已知相同：不重新提交');
  const corrected = rectOf(big.rect.x + 30, big.rect.y - 12, big.rect.width, big.rect.height);
  queue.absorb(corrected);
  assert.deepEqual(queue.actual, corrected, '宿主把窗口挪了：以上报的为准');
  step(queue, big); await flush();
  assert.deepEqual(gates.at(-1).rect, big.rect, '再按目标提交一次');
  queue.absorb({ x: NaN }); queue.absorb(null);
  assert.deepEqual(queue.actual, corrected, '不完整的上报不吸收');
  const failing = setup({ width: 144, height: 136 });
  step(failing.queue, small); await flush(); failing.gates[0].reject(new Error('x')); await flush();
  assert.deepEqual([failing.queue.pending, failing.queue.retry], [false, LAYOUT_RETRY], '提交失败：退避期内不要帧，按退避时间等一次唤醒');
  failing.state.now += LAYOUT_RETRY;
  assert.equal(failing.queue.pending, true, '退避到点：要恢复并重试，还要画');
});

test('帧图重试：离最近一次还没到点的重试多久，没有失败是 Infinity；到点的由那一帧的 draw 重试', async () => {
  const { loader, clock, requests } = (() => {
    const clock = { now: 0 }, requests = [];
    const loader = spriteLoader({ load: path => new Promise((resolve, reject) => { requests.push({ path, resolve, reject }); }), show() {}, now: () => clock.now });
    return { loader, clock, requests };
  })();
  assert.equal(loader.retry, Infinity);
  loader.draw('pina', 'sprites/pina/idle-1.webp');
  requests[0].reject(new Error('x')); await flush();
  assert.equal(loader.retry, RETRY_FIRST);
  clock.now = 400;
  assert.equal(loader.retry, RETRY_FIRST - 400);
  clock.now = RETRY_FIRST + 1;
  assert.equal(loader.retry, Infinity, '到点了：不再等，下一帧的 draw 重试');
});

// MARK: 帧循环按需休眠

const calmInput = { hidden: false, holding: false, waving: false, pending: false, settled: true, reduced: false, tucked: false, state: 'idle', tick: 0, schedule: { lean: 5000, duck: 20000 }, now: 100, retry: Infinity };

test('帧循环休眠：站着静止、页面隐藏、减少动态效果下的探头都不再要帧；按住不动时睡眠，挥手等到换图，几何在提交、姿态还在弹时连续画', () => {
  assert.equal(frameDelay(calmInput), Infinity, '站着、姿态收敛、没有动画：睡着');
  assert.equal(frameDelay({ ...calmInput, hidden: true, holding: true, pending: true, state: 'working' }), Infinity, '页面隐藏：一概不画');
  assert.equal(frameDelay({ ...calmInput, tucked: true, reduced: true }), Infinity, '减少动态效果下收起稳态：没有小动作也没有摆动，睡着');
  assert.equal(frameDelay({ ...calmInput, holding: true }), Infinity);
  assert.equal(frameDelay({ ...calmInput, state: 'wave' }), PERIOD * FRAME_MS);
  for (const busy of [{ pending: true }, { settled: false }]) assert.equal(frameDelay({ ...calmInput, ...busy }), 0, `${JSON.stringify(busy)}：连续画`);
  assert.equal(frameDelay({ ...calmInput, hidden: false, tucked: true, settled: false }), 0, '收起时姿态还在弹：连续画');
});

test('帧循环休眠：working、waiting 只在下一次换图时醒一轮；探头的慢摆动按 SWAY_STEP 醒，小动作开始前不晚于它、进行中连续画；帧图重试只等到点', () => {
  for (const state of ['working', 'waiting']) {
    for (const tick of [0, 5, 11, 12, 30]) {
      const wait = frameDelay({ ...calmInput, state, tick });
      assert.ok(wait > 0 && wait <= PERIOD * FRAME_MS && wait < Infinity, `${state} 第 ${tick} 帧：下一次换图`);
      assert.equal(Math.round(wait / FRAME_MS), PERIOD - tick % PERIOD, `${state} 第 ${tick} 帧：正好等到下一个 PERIOD 边界`);
    }
  }
  assert.equal(frameDelay({ ...calmInput, state: 'idle', tick: 7 }), Infinity, 'idle 只有一张图：不用醒');
  const peeking = { ...calmInput, tucked: true, settled: true, schedule: { lean: 5000, duck: 20000 }, now: 100 };
  assert.equal(frameDelay(peeking), SWAY_STEP, '探头：慢摆动每 SWAY_STEP 画一轮，不是 60Hz');
  assert.equal(frameDelay({ ...peeking, now: 4950 }), 50, '多歪开始前不晚于它');
  assert.equal(frameDelay({ ...peeking, now: 5000 + LEAN_MS / 2 }), 0, '多歪进行中：连续画');
  assert.equal(frameDelay({ ...peeking, now: 20000 + DUCK_MS / 2 }), 0, '躲回进行中：连续画');
  assert.equal(frameDelay({ ...peeking, now: 5000 + LEAN_MS + 10 }), SWAY_STEP, '多歪结束：又回到慢摆动');
  assert.equal(frameDelay({ ...calmInput, retry: 700 }), 700, '帧图失败了：只等到重试那一刻');
  assert.equal(frameDelay({ ...calmInput, state: 'working', tick: 11, retry: 5 }), 5);
});

test('帧循环休眠与唤醒（按真实姿态）：弹到目标上后睡着，几何或姿态一变（拖动、轻点展开、探头）就要连续画，收敛后又睡；探头稳态不是 60Hz', async () => {
  for (const reduced of [false, true]) {
    const b = bench({ reduced }), butler = at(700, 600);
    const needs = () => {
      const m = b.motion, target = poseTarget(butler, visible, { now: m.now, depth: m.depth, schedule: m.schedule, reduced, mirror: m.pose.m });
      return frameDelay({ reduced, tucked: Boolean(butler.tucked), settled: poseSettled(m.pose, target, Boolean(butler.tucked)), pending: b.queue.pending, holding: m.holding, schedule: m.schedule, now: m.now, tick: 0 });
    };
    await b.run(butler, '站着', 3);
    butler.x = 900; b.before = null;                                                  // 角色被挪了（状态变化唤醒后的第一帧）
    const woken = [];
    for (let i = 0; i < 400; i++) { await b.frame(butler, '挪动'); woken.push(needs()); }
    assert.equal(woken.at(-1), Infinity, `${reduced ? '减少动态效果' : '弹簧'}：收敛、place 回包后睡着`);
    const busy = woken.lastIndexOf(0);
    assert.ok(busy < woken.length - 1 && woken.slice(busy + 1).every(w => w === Infinity), '最后一次要帧之后一直睡着，不再要帧');
    tuck(butler, visible);                                                            // 菜单「收起」
    const peek = [];
    for (let i = 0; i < 400; i++) { await b.frame(butler, '收起'); peek.push(needs()); }
    if (reduced) assert.equal(peek.at(-1), Infinity, '减少动态效果：收起稳态睡着');
    else assert.ok(peek.at(-1) > 0 && peek.at(-1) <= SWAY_STEP, '探头稳态：只剩低频摆动，不是每帧');
    assert.equal(b.queue.pending, false);
  }
});

test('poseSettled：站着要精确停在目标上，探头目标在摆动、容差放宽；镜像不同不算', () => {
  const target = { x: 100, y: 200, a: 0, m: 1 };
  assert.equal(poseSettled(rest(target), target), true);
  assert.equal(poseSettled({ ...rest(target), x: 100.2 }, target), false, '站着：差 0.2 点还在弹');
  assert.equal(poseSettled({ ...rest(target), x: 100.2 }, target, true), true, '探头：放宽');
  assert.equal(poseSettled({ ...rest(target), a: 3 }, target, true), false);
  assert.equal(poseSettled({ ...rest(target), vx: 20 }, target, true), false);
  assert.equal(poseSettled({ ...rest(target), m: -1 }, target, true), false);
});

test('较短的高窗过渡（可见区 y=25、落点 (110, 208)）：宿主先扩窗、视口滞后的每一帧，角色都不画到屏顶附近，要么藏着要么在原处', async () => {
  const screens = [frameOf(0, 0, 1440, 825, true)];
  for (const lag of LAGS) for (const c of [{ x: 110, foot: 208 }, { x: 1330, foot: 208 }]) {
    const label = `延迟 ${JSON.stringify(lag)} 落在 ${JSON.stringify(c)}`, r = rig({ screens, ...lag, butler: at(700, c.foot) });
    await r.frame(); await r.frame();
    await dragRun({ rig: r, path: t => ({ x: (c.x - 700) * Math.min(1, t / 24), y: 0 }), frames: 30, label, maxStep: 26 * (lag.reply + lag.lag + 3) });
    r.drag.end({});
    assert.equal(r.boot.butler.tucked, null, `${label}：站在贴边带里，不探头`);
    let hidden = 0, last = null;
    for (let i = 0; i < 60; i++) {
      const f = await r.frame();
      checkFrame(`${label} 松手后第 ${i} 帧`, f, { x: f.butler.x, y: f.butler.foot }, { tolX: Infinity, tolY: 2, top: f.desk.y });
      if (!f.after) hidden++;
      last = f;
    }
    assert.ok(hidden > 0, `${label}：窗口扩了而视口没跟上时先藏着`);
    assert.ok(last.at.posed && Math.abs(last.after.y - c.foot) <= 1, `${label}：最后站在落点`);
  }
});

test('命中区域提交失败发生在页面睡着之后：异步拒绝主动唤醒，退避窗口内同内容不重复提交、内容变了照常提交，越过退避后重试成功并恢复休眠', async () => {
  const calls = [], wakes = [], clock = { now: 1000 };
  const deferred = () => { const d = {}; d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; }); return d; };
  const big = { ...windowFor(at(700, 600), visible, 80), tucked: null }, small = { ...windowFor(at(700, 600), visible, 0), tucked: null };
  const queue = geometryQueue({
    place: async rect => ({ ...rect }), view: () => sizeOf(big.rect), now: () => clock.now, onLayoutRetry: delay => wakes.push(delay),
    layout: ({ surfaces }) => { const d = deferred(); calls.push({ surfaces, ...d }); return d.promise; },
  });
  const sleeps = () => frameDelay({ ...calmInput, pending: queue.pending, retry: queue.layoutRetry });
  step(queue, big); await flush(); await flush();                       // 静止的那一帧：同步发出 layout，place 回了包
  step(queue, big); await flush();                                       // 下一帧画出气泡，命中区域换成带气泡的那份
  const first = calls.at(-1), count = calls.length;
  assert.ok(first.surfaces.some(h => h.id === 'panel'));
  assert.equal(sleeps(), Infinity, '提交在飞、姿态与几何都静止：睡着了');
  assert.deepEqual(wakes, []);
  first.reject(new Error('宿主拒绝')); await flush();                    // 睡着之后才被拒绝
  assert.deepEqual(wakes, [LAYOUT_RETRY], '拒绝当下就通知页面按退避时间唤醒');
  assert.equal(queue.layoutRetry, LAYOUT_RETRY);
  assert.equal(sleeps(), LAYOUT_RETRY, '不睡死、也不连续画：等一次定时唤醒');
  clock.now += 100;
  step(queue, big); await flush();                                       // 退避期内还在画：同内容不重复提交
  assert.equal(calls.length, count, '退避窗口内同一份命中区域不再提交');
  assert.equal(queue.layoutRetry, LAYOUT_RETRY - 100, '离重试还剩的时间');
  step(queue, small); await flush(); await flush();                      // 内容变了（收起气泡）：照常立即提交
  assert.equal(calls.length, count + 1, '命中区域变了照常提交');
  calls.at(-1).resolve(); await flush();
  clock.now += LAYOUT_RETRY;                                             // 越过退避
  for (let i = 0; i < 6 && !calls.at(-1).surfaces.some(h => h.id === 'panel'); i++) { step(queue, big); await flush(); await flush(); }   // 回到带气泡的那份（窗口扩好、视口到位后才画出气泡）
  assert.ok(calls.length > count + 1, '到点后的帧重试被拒绝过的那份');
  assert.deepEqual(calls.at(-1).surfaces, first.surfaces);
  calls.at(-1).resolve(); await flush();
  const sent = calls.length;
  assert.equal(queue.layoutRetry, Infinity, '重试成功：不再需要唤醒');
  assert.equal(sleeps(), Infinity, '恢复休眠');
  assert.deepEqual(wakes, [LAYOUT_RETRY], '成功后没有多余的唤醒');
  step(queue, big); await flush();
  assert.equal(calls.length, sent, '已经交上去的不重复提交');
  clock.now += 10; calls.length = 0;                                     // 又失败：连续失败的退避翻倍、有上限
  step(queue, small); await flush(); calls.at(-1).reject(new Error('x')); await flush();
  assert.equal(wakes.at(-1), LAYOUT_RETRY);
  for (let n = 1; n <= 9; n++) {
    clock.now += wakes.at(-1);
    step(queue, small); await flush(); calls.at(-1).reject(new Error('x')); await flush();
    assert.equal(wakes.at(-1), Math.min(RETRY_MAX, LAYOUT_RETRY * 2 ** n), `第 ${n + 1} 次连续失败的退避`);
  }
  assert.equal(wakes.at(-1), RETRY_MAX, '退避有上限');
});

test('从已停靠的贴边高窗起拖（可见区 y=25、站位 (110, 308)，宿主延迟缩窗）：高窗换成紧凑窗的第一帧与过渡的每一帧，角色都不闪到屏顶，要么藏着要么在原处', async () => {
  const screens = [frameOf(0, 0, 1440, 825, true)], stand = at(110, 308);
  for (const lag of LAGS) {
    const label = `延迟 ${JSON.stringify(lag)}`, r = rig({ screens, ...lag, butler: stand });
    for (let i = 0; i < 30; i++) await r.frame();
    const docked = windowFor(stand, r.boot.desk).rect;
    assert.deepEqual([r.host.win, docked.y, docked.height > CHAR_H], [docked, 25, true], `${label}：起拖前停在顶边贴屏顶的贴边高窗里`);
    assert.equal(r.queue.pending, false);
    const press = { x: stand.x + 12, y: stand.foot - 50 };
    r.drag.start(r.pointer(press));
    const compact = windowFor(stand, r.boot.desk, 0, true).rect;
    assert.deepEqual([compact.x, compact.y, compact.height], [38, 180, CHAR_H], '起拖后的目标是 (38, 180) 的紧凑窗');
    let hidden = 0;
    for (let t = 0; t <= 20; t++) {
      r.drag.move(r.pointer({ x: press.x + t, y: press.y }));
      const f = await r.frame(), truth = { x: f.butler.x, y: f.butler.foot };
      for (const seen of [f.before, f.after]) {
        if (!seen) continue;
        assert.ok(Math.abs(seen.x - truth.x) <= lag.apply + lag.reply + lag.lag + 3 && Math.abs(seen.y - truth.y) <= 2, `${label} 第 ${t} 帧：画在 ${JSON.stringify([seen.x, seen.y])}，应在 ${JSON.stringify(truth)}（不许在还没缩的高窗里闪到屏顶）`);
      }
      if (!f.after) hidden++;
    }
    assert.ok(hidden > 0 && hidden <= 2 * (lag.apply + lag.lag + 2), `${label}：只在高窗换紧凑窗、窗口没同步的那几帧藏着（藏了 ${hidden} 帧）`);
    r.drag.end({});
  }
});

// 两块紧邻的屏（左右并排、上下排列：上下之间隔着下面那块屏的菜单栏），指针每帧挪 1 点跨过屏缝再折回来：角色（屏幕坐标）每帧正好跟着挪 1 点，
// 屏缝处不跳；宿主立刻改窗口（回包晚一帧）时画出来的位置也一帧至多差 1 点；松手后整个落在那块屏的可见区里。
test('拖动 1 点步长跨过左右并排、上下排列两屏之间的屏缝：角色每帧紧跟 1 点、屏缝处不跳，画面也不跳；松手后完整落在目标屏内', async () => {
  const layouts = {
    左右并排: { screens: [frameOf(0, 0, 1440, 900, true), frameOf(1440, 0, 1440, 900)], start: at(1300, 600), axis: 'x', path: [300, -150] },
    上下排列: { screens: [frameOf(0, 0, 1440, 900, true), frameOf(0, 900, 1440, 900)], start: at(700, 800), axis: 'y', path: [300, -150] },
  };
  for (const [name, { screens, start, axis, path }] of Object.entries(layouts)) {
    const r = rig({ screens, apply: 0, reply: 1, lag: 0, butler: start });
    await r.frame(); await r.frame();
    const press = { x: start.x + 12, y: start.foot - 50 }, pointer = { ...press }, b = r.boot.butler;
    r.drag.start(r.pointer(pointer));
    let model = { x: b.x, y: b.foot }, drawn = null, crossed = new Set();
    for (const leg of path) for (let i = 0; i < Math.abs(leg); i++) {
      pointer[axis] += Math.sign(leg);
      r.drag.move(r.pointer(pointer));
      const now = { x: b.x, y: b.foot }, moved = { x: now.x - model.x, y: now.y - model.y };
      assert.deepEqual(moved, axis === 'x' ? { x: Math.sign(leg), y: 0 } : { x: 0, y: Math.sign(leg) }, `${name}：指针挪 1 点，角色从 ${JSON.stringify(model)} 挪到了 ${JSON.stringify(now)}`);
      model = now;
      const f = await r.frame();
      crossed.add(JSON.stringify(f.desk));
      if (f.after && drawn) assert.ok(Math.hypot(f.after.x - drawn.x, f.after.y - drawn.y) <= 1 + 1e-9, `${name}：画面一帧跳了 ${JSON.stringify([f.after.x - drawn.x, f.after.y - drawn.y])}`);
      if (f.after) assert.ok(Math.abs(f.after.x - now.x) <= 1 && Math.abs(f.after.y - now.y) <= 1, `${name}：画在 ${JSON.stringify([f.after.x, f.after.y])}，角色在 ${JSON.stringify(now)}`);
      drawn = f.after ?? drawn;
    }
    assert.equal(crossed.size, 2, `${name}：确实跨过了屏缝`);
    r.drag.end({});
    const v = r.boot.desk, box = { left: b.x - SIZE / 2, right: b.x + SIZE / 2, top: b.foot - SIZE, bottom: b.foot + PAD };
    assert.ok(box.left >= v.x && box.right <= v.x + v.width && box.top >= v.y && box.bottom <= v.y + v.height, `${name}：松手后角色框 ${JSON.stringify(box)} 完整落在 ${JSON.stringify(v)} 里`);
    for (let i = 0; i < 40; i++) await r.frame();
    assert.equal(r.queue.pending, false, `${name}：落地后提交完了`);
  }
});

test('静止时 place 一直回传为空或被拒绝：恢复旧摆位后按退避重试，60 帧里只发几次；退避期内帧循环可以睡，到点唤醒再试，宿主恢复后提交成功并恢复休眠', async () => {
  const refusals = { 回传为空: async () => null, 被拒绝: async () => { throw new Error('宿主拒绝'); } };
  for (const [name, refuse] of Object.entries(refusals)) {
    const clock = { now: 1000 }, wakes = [], places = [], standing = { ...windowFor(at(700, 600), visible, 0), tucked: null };
    let host = refuse;
    const queue = geometryQueue({ place: rect => { places.push(rect); return host(rect); }, layout: async () => {}, view: () => sizeOf(standing.rect), now: () => clock.now,
      onLayoutRetry: delay => wakes.push(delay) });
    const sleeps = () => frameDelay({ ...calmInput, pending: queue.pending, retry: queue.retry });
    const first = step(queue, standing); await flush();
    assert.deepEqual([places.length, wakes], [1, [LAYOUT_RETRY]], `${name}：第一次失败，按退避时间约一次唤醒`);
    const restored = step(queue, standing); await flush();
    assert.deepEqual(hitOf(restored), hitOf(first), `${name}：失败后的那一帧恢复旧摆位（窗口没动过，就是原来那份）`);
    assert.equal(sleeps(), LAYOUT_RETRY, `${name}：退避期内不连续画，只等到点的那次唤醒`);
    for (let i = 0; i < 60; i++) { clock.now += FRAME_MS; step(queue, standing); await flush(); }      // 页面就算一直在画（别的原因醒着），60 帧也只发几次
    assert.ok(places.length <= 3, `${name}：60 帧（约 1 秒）只按退避发了 ${places.length} 次 place，不是每两帧一次`);
    assert.deepEqual(wakes, [LAYOUT_RETRY, 2 * LAYOUT_RETRY, 4 * LAYOUT_RETRY].slice(0, places.length), `${name}：连续失败的退避翻倍`);
    assert.ok(sleeps() > 0, `${name}：退避期内可以睡`);
    const sent = places.length;
    queue.nudge();                                                                    // 用户按下或按键：不等退避
    assert.equal(queue.pending, true, `${name}：用户动了手，下一帧就重试`);
    step(queue, standing); await flush();
    assert.deepEqual([places.length, wakes.length], [sent + 1, sent + 1], `${name}：立刻重试了一次（又被拒绝，接着退避）`);
    const geometryChanged = { ...windowFor(at(720, 600), visible, 0), tucked: null };
    step(queue, geometryChanged); await flush();
    assert.deepEqual(places.at(-1), geometryChanged.rect, `${name}：目标几何变了不等退避，立刻提交新目标`);
    host = async rect => ({ ...rect });                                               // 宿主恢复
    clock.now += wakes.at(-1);                                                        // 到点唤醒
    assert.equal(queue.pending, true, `${name}：退避到点，要画、要重试`);
    for (let i = 0; i < 3; i++) { step(queue, geometryChanged); await flush(); }
    assert.deepEqual([queue.actual, queue.pending, queue.retry, sleeps()], [geometryChanged.rect, false, Infinity, Infinity], `${name}：提交成功，不再要帧，恢复休眠`);
  }
});

// 左右两块 1440×900 的屏，左边是带 Dock 的主屏（可见区底边 y=830），右边底边 y=900：指针在 y=880（Dock 那一段的高度）每帧横挪 1 点，左→右跨过屏缝再右→左回来。
test('底边不齐（一块屏有 Dock、差 70 点）时 1 点步长来回跨屏缝：横向每帧正好 1 点、纵向至多 1 点，画面也不跳；松手后完整落在目标屏内', async () => {
  const screens = [{ main: true, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 805 } },
    { main: false, frame: { x: 1440, y: 0, width: 1440, height: 900 }, visible: { x: 1440, y: 25, width: 1440, height: 875 } }];
  for (const [name, start, legs] of [['左→右', at(1300, 700), [300, -150]], ['右→左', at(1600, 700), [-300, 150]]]) {
    const r = rig({ screens, apply: 0, reply: 1, lag: 0, butler: start });
    await r.frame(); await r.frame();
    const b = r.boot.butler, pointer = { x: start.x + 12, y: start.foot - 50 };
    r.drag.start(r.pointer(pointer));
    pointer.y = 880 - 50;                                                           // 脚底的候选在 y=880：左屏 Dock 那一段的高度
    r.drag.move(r.pointer(pointer));
    let model = { x: b.x, y: b.foot }, drawn = null;
    const crossed = new Set();
    for (const leg of legs) for (let i = 0; i < Math.abs(leg); i++) {
      pointer.x += Math.sign(leg);
      r.drag.move(r.pointer(pointer));
      const now = { x: b.x, y: b.foot };
      assert.ok(now.x - model.x === Math.sign(leg) && Math.abs(now.y - model.y) <= 1, `${name}：指针挪 1 点，角色从 ${JSON.stringify(model)} 跳到了 ${JSON.stringify(now)}`);
      model = now;
      const f = await r.frame();
      crossed.add(JSON.stringify(f.desk));
      if (f.after && drawn) assert.ok(Math.hypot(f.after.x - drawn.x, f.after.y - drawn.y) <= 2, `${name}：画面一帧跳了 ${JSON.stringify([f.after.x - drawn.x, f.after.y - drawn.y])}`);
      drawn = f.after ?? drawn;
    }
    assert.equal(crossed.size, 2, `${name}：确实跨过了屏缝`);
    r.drag.end({});
    const v = r.boot.desk, box = { left: b.x - SIZE / 2, right: b.x + SIZE / 2, top: b.foot - SIZE, bottom: b.foot + PAD };
    assert.ok(box.left >= v.x && box.right <= v.x + v.width && box.top >= v.y && box.bottom <= v.y + v.height, `${name}：松手后角色框 ${JSON.stringify(box)} 完整落在 ${JSON.stringify(v)} 里`);
  }
});

test('站位 (700, 600) 打开 80 点的气泡（窗口原点也变）：宿主先挪窗口、回包与视口晚到的每一帧，角色都不错位（要么藏着要么在原处），到位后气泡出现', async () => {
  const screens = [frameOf(0, 0, 1440, 825, true)], stand = at(700, 600);
  const small = windowFor(stand, screens[0].visible).rect, big = windowFor(stand, screens[0].visible, 80).rect;
  assert.deepEqual([small, big], [{ x: 628, y: 472, width: 144, height: 136 }, { x: 560, y: 384, width: 280, height: 224 }]);
  for (const lag of LAGS) {
    const label = `延迟 ${JSON.stringify(lag)}`, r = rig({ screens, ...lag, butler: stand });
    for (let i = 0; i < 10; i++) await r.frame();
    assert.deepEqual(r.host.win, small, `${label}：先站在紧凑窗里`);
    r.state.panel = 80;
    let hidden = 0, last = null;
    for (let i = 0; i < 20; i++) {
      const f = await r.frame();
      for (const seen of [f.before, f.after]) if (seen) assert.ok(Math.abs(seen.x - stand.x) <= 1 && Math.abs(seen.y - stand.foot) <= 1, `${label} 第 ${i} 帧：画在 ${JSON.stringify([seen.x, seen.y])}，应在 ${JSON.stringify([stand.x, stand.foot])}`);
      if (!f.after) hidden++;
      last = f;
    }
    assert.ok(hidden > 0, `${label}：窗口换形、原点也变，没同步前先藏着`);
    assert.deepEqual([last.win, Boolean(last.at.shown), Boolean(last.at.bubble)], [big, true, true], `${label}：到位后站在原处，气泡出现`);
  }
});

// 左右两块屏上下错开：左边 (0, 0) 带 Dock，右边 (1440, 400)。脚底的候选在屏缝两侧（x=1439、x=1440）上下来回每帧挪 1 点，跨过右屏顶边 y=400 那一带。
test('左右两块屏上下错开（(0,0) 与 (1440,400)）时沿屏缝 1 点步长上下来回：角色横向一点不动、纵向每帧正好 1 点，画面（换所在屏时的紧凑窗）也不横跳；松手后完整落在目标屏内', async () => {
  const screens = [{ main: true, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 805 } },
    { main: false, frame: { x: 1440, y: 400, width: 1440, height: 900 }, visible: { x: 1440, y: 425, width: 1440, height: 875 } }];
  for (const x of [1439, 1440]) for (const legs of [[300, 200, -200], [500, -200, 200]]) for (const lag of LAGS) {
    const label = `x=${x} 脚底从 ${legs[0]} 起 ${JSON.stringify(legs.slice(1))} 延迟 ${JSON.stringify(lag)}`, r = rig({ screens, ...lag, butler: at(1300, 500) });
    await r.frame(); await r.frame();
    const b = r.boot.butler, grab = { dx: 12, dy: -50 }, pointer = { x: b.x + grab.dx, y: b.foot + grab.dy };
    r.drag.start(r.pointer(pointer));
    Object.assign(pointer, { x: x + grab.dx, y: legs[0] + grab.dy });
    r.drag.move(r.pointer(pointer));
    for (let i = 0; i < 8; i++) await r.frame();                                    // 先跟上这一点，再开始逐点挪
    let model = { x: b.x, y: b.foot }, drawn = null;
    const desks = new Set();
    for (const leg of legs.slice(1)) for (let i = 0; i < Math.abs(leg); i++) {
      pointer.y += Math.sign(leg);
      r.drag.move(r.pointer(pointer));
      const now = { x: b.x, y: b.foot };
      assert.deepEqual([now.x - model.x, now.y - model.y], [0, Math.sign(leg)], `${label}：指针挪 1 点，角色从 ${JSON.stringify(model)} 挪到了 ${JSON.stringify(now)}`);
      model = now;
      const f = await r.frame();
      desks.add(JSON.stringify(f.desk));
      if (f.after && drawn) assert.equal(f.after.x, drawn.x, `${label}：画面横跳了 ${f.after.x - drawn.x}`);
      drawn = f.after ?? drawn;
    }
    if (x === 1440) assert.equal(desks.size, 2, `${label}：所在屏换过（紧凑窗按两块屏各算一次）`);
    r.drag.end({});
    const v = r.boot.desk, box = { left: b.x - SIZE / 2, right: b.x + SIZE / 2, top: b.foot - SIZE, bottom: b.foot + PAD };
    assert.ok(box.left >= v.x && box.right <= v.x + v.width && box.top >= v.y && box.bottom <= v.y + v.height, `${label}：松手后角色框 ${JSON.stringify(box)} 完整落在 ${JSON.stringify(v)} 里`);
  }
});
