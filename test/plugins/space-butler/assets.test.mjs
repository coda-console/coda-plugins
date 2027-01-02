// 空间管家的素材与打包：角色帧齐全且是合法 WebP、体积在预算内、首帧露出的那一截与探头深度与素材一致、Skill 与署名文件到位并在 npm 白名单里。
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fillOf, framesOf, stripsOf, peeksOf, pixelsOf, onScreen, placeholderAlpha } from '../../../scripts/space-butler-strips.mjs';
import { CHARACTERS, STATES, FRAMES, PERIOD, REVEAL, SIZE, MIN_REVEAL_FILL, STRIPS, PEEKS, PLACEHOLDER_PEEK, PEEK_ANGLE, PEEK_LIMIT, PEEK_SLACK, MAX_PEEK_ANGLE, SWAY,
  MIN_PEEK_PIXELS, PEEK_NEAR, spriteFrame } from '../../../plugins/space-butler/view/rules.js';

const root = fileURLToPath(new URL('../../../plugins/space-butler/', import.meta.url));
const read = path => readFileSync(join(root, path), 'utf8');
const manifest = JSON.parse(read('package.json'));
const sizeOf = dir => readdirSync(join(root, dir), { withFileTypes: true }).reduce((sum, entry) => {
  const path = join(dir, entry.name);
  return sum + (entry.isDirectory() ? sizeOf(path) : statSync(join(root, path)).size);
}, 0);

test('rules.js 覆盖的每个角色、状态与帧都有合法的 WebP 文件', () => {
  for (const character of CHARACTERS) for (const state of STATES) for (let frame = 0; frame < FRAMES[state]; frame++) {
    const path = join('view', spriteFrame(character, state, frame * PERIOD)), bytes = readFileSync(join(root, path));
    assert.ok(bytes.length > 0 && bytes.length < 1024 * 1024, `${path} 非空且远小于单文件上限`);
    assert.equal(bytes.subarray(0, 4).toString('latin1'), 'RIFF', `${path} 的 RIFF 头`);
    assert.equal(bytes.subarray(8, 12).toString('latin1'), 'WEBP', `${path} 的 WEBP 头`);
  }
});

test('同一状态的各帧路径互不相同，且没有多余的帧图', () => {
  const expected = new Set();
  for (const character of CHARACTERS) for (const state of STATES) {
    const paths = Array.from({ length: FRAMES[state] }, (_, frame) => spriteFrame(character, state, frame * PERIOD));
    assert.equal(new Set(paths).size, FRAMES[state]);
    paths.forEach(path => expected.add(`view/${path}`));
  }
  const found = readdirSync(join(root, 'view/sprites'), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => `view/sprites/${join(entry.parentPath.slice(join(root, 'view/sprites').length + 1), entry.name)}`);
  assert.deepEqual(found.sort(), [...expected].sort());
});

test('STRIPS 与实际素材一致：重新按素材算出来的就是 rules.js 里写的（不一致时跑 node scripts/space-butler-strips.mjs 重贴）', async () => {
  assert.deepEqual(await stripsOf(), STRIPS);
});

test('半藏露出的那一条：4 个角色、每种姿态的每一帧，贴左贴右两边露出的 32 点里不透明像素都不少于 MIN_REVEAL_FILL', async () => {
  let checked = 0;
  for (const character of CHARACTERS) {
    const frames = new Map((await framesOf(character)).map(frame => [`sprites/${character}/${frame.file}`, frame]));
    for (const state of STATES) for (let index = 0; index < FRAMES[state]; index++) {
      const path = spriteFrame(character, state, index * PERIOD), frame = frames.get(path);
      assert.ok(frame, `${path} 能解出透明通道`);
      for (const side of ['left', 'right']) {
        const from = STRIPS[character][side];
        assert.ok(from >= 0 && from + REVEAL <= SIZE, `${character} 贴${side === 'left' ? '左' : '右'}露出的那一条在素材里`);
        const fill = fillOf(frame, from);
        assert.ok(fill >= MIN_REVEAL_FILL, `${path} 贴${side === 'left' ? '左' : '右'}（第 ${from} 列起）露出的那一条里角色像素只占 ${(fill * 100).toFixed(1)}%，低于 ${MIN_REVEAL_FILL * 100}%`);
      }
      checked++;
    }
  }
  assert.equal(checked, CHARACTERS.length * STATES.reduce((sum, state) => sum + FRAMES[state], 0));
});

test('PEEKS 与实际素材一致：重新按素材算出来的探头深度就是 rules.js 里写的（不一致时跑 node scripts/space-butler-strips.mjs 重贴）', async () => {
  assert.deepEqual(await peeksOf(), { peeks: PEEKS, placeholder: PLACEHOLDER_PEEK });
});

// 逐角度直接数像素（不走 peeksOf 的解析式）：探头角度 0…PEEK_LIMIT（含摆动、多歪与弹簧过冲），脚底在屏幕外 depth − PEEK_SLACK（弹簧收尾差的那一点）时，
// 屏幕里的不透明像素全是头部区域里的、离屏幕边不超过 PEEK_NEAR；不躲回时（PEEK_ANGLE − 摆动 … MAX_PEEK_ANGLE）停在 depth 上至少露出 MIN_PEEK_PIXELS 平方点；
// 再浅 1 点就会露出头部以外的像素（深度是刚好的那个）。贴左边是水平镜像再反向旋转，屏幕里露出的是同一批像素。
const ANGLES = Array.from({ length: Math.round(PEEK_LIMIT * 2) + 1 }, (_, i) => Math.min(i / 2, PEEK_LIMIT)).concat(PEEK_LIMIT);
const RESTING = ANGLES.filter(a => a >= PEEK_ANGLE - SWAY.reduce((sum, s) => sum + s.amplitude, 0) && a <= MAX_PEEK_ANGLE);
function judgePeek(name, frames, depth) {
  const sets = frames.map(frame => ({ file: frame.file ?? '占位', area: (SIZE / frame.width) ** 2, pixels: pixelsOf(frame) }));
  let shallower = false;
  for (const { file, area, pixels } of sets) for (const angle of ANGLES) {
    const seen = pixels.filter(p => onScreen(p, depth - PEEK_SLACK, angle)), t = angle * Math.PI / 180;
    const body = seen.find(p => !p.head), far = seen.find(p => -(p.u * Math.cos(t) - p.v * Math.sin(t)) - (depth - PEEK_SLACK) > PEEK_NEAR);
    assert.equal(body, undefined, `${name}/${file} 歪 ${angle}° 时屏幕里露出了头部以外的像素 ${JSON.stringify(body)}`);
    assert.equal(far, undefined, `${name}/${file} 歪 ${angle}° 时屏幕里的像素离屏幕边超过 ${PEEK_NEAR} 点`);
    if (RESTING.includes(angle)) {
      const count = pixels.filter(p => onScreen(p, depth, angle)).length * area;
      assert.ok(count >= MIN_PEEK_PIXELS, `${name}/${file} 歪 ${angle}° 时屏幕里只露出 ${count.toFixed(0)} 平方点，少于 ${MIN_PEEK_PIXELS}`);
    }
    shallower ||= pixels.some(p => !p.head && onScreen(p, depth - 1 - PEEK_SLACK, angle));
  }
  assert.ok(shallower, `${name} 的深度 ${depth} 不是刚好的：再浅 1 点也只露出头部`);
}

test('探头：4 个角色每种姿态的每一帧（与占位图形），在探头角度下屏幕里只露出头部、离屏幕边不远、露出的够认出脑袋', async () => {
  for (const character of CHARACTERS) judgePeek(character, await framesOf(character), PEEKS[character]);
  judgePeek('占位', [placeholderAlpha()], PLACEHOLDER_PEEK);
});

test('插件内素材总大小在 2 MiB 以内', () => {
  assert.ok(sizeOf('view/sprites') < 2 * 1024 * 1024);
});

test('管家 Skill 有合法的 frontmatter，并写明现场硬查、控制面审批与独立根会话移交', () => {
  const text = read('skills/space-butler/SKILL.md'), match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(match, '有 frontmatter');
  assert.match(match[1], /^name: space-butler$/m);
  assert.match(match[1], /^description: .+/m);
  for (const needle of ['control_console_machines', 'control_console_protocols', 'control_console_list', 'control_console_get', 'control_console_query', '不信记忆']) assert.ok(text.includes(needle), needle);
  for (const needle of ['control_console_invoke', 'pending', '用户本人']) assert.ok(text.includes(needle), needle);
  assert.ok(!/mode/.test(text), 'invoke 没有 mode：有授权就直接做，没有就等用户批准');
  for (const needle of ['有盖住它的限时授权就立刻做', '没有就等用户批准']) assert.ok(text.includes(needle), needle);
  const pending = text.split('\n').filter(line => line.includes('返回 `pending`'));
  assert.equal(pending.length, 2);
  for (const line of pending) for (const needle of ['runId', '卡片', '信箱']) assert.ok(line.includes(needle), `${needle}：${line}`);
  for (const needle of ['coda/project@1', 'create-thread', '[title](reference)', '独立根会话']) assert.ok(text.includes(needle), needle);
});

test('署名、说明与许可文件都在，含原作者与 CC BY 4.0，且全在 npm 白名单里', () => {
  for (const file of ['THIRD_PARTY_NOTICES.md', 'README.md', 'LICENSE']) {
    const text = read(file);
    assert.ok(text.includes('Ryu JaeHyun'), `${file} 有原作者`);
    assert.ok(text.includes('CC BY 4.0'), `${file} 有许可名`);
    assert.ok(manifest.files.includes(file), `${file} 在 files 里`);
  }
  for (const character of ['Pina', 'Miyu', 'Codi', 'Lumi']) assert.ok(read('THIRD_PARTY_NOTICES.md').includes(character));
  assert.ok(read('THIRD_PARTY_NOTICES.md').includes('https://creativecommons.org/licenses/by/4.0/'));
  assert.ok(read('THIRD_PARTY_NOTICES.md').includes('https://github.com/springtiger07/codex-chibi-girl-pets'));
  for (const file of ['main.mjs', 'view', 'skills']) assert.ok(manifest.files.includes(file), `${file} 在 files 里`);
  assert.equal(manifest.version, '0.4.0');
});
