#!/usr/bin/env node
// 空间管家贴边时的两份素材数据，都按每张帧图的不透明像素算出来，assets.test.mjs 用同一份算法校验：
//  - rules.js 的 STRIPS：首帧遇到宿主保留着旧版窄窗口时露出素材的哪一截；
//  - rules.js 的 PEEKS / PLACEHOLDER_PEEK：探头时脚底（旋转轴）在屏幕外多远，才只露出头部。
//   node scripts/space-butler-strips.mjs     打印该贴进 rules.js 的 STRIPS、PEEKS 与 PLACEHOLDER_PEEK
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHARACTERS, MIN_REVEAL_FILL, REVEAL, SIZE, PLACEHOLDER, HEAD_SHARE, PEEK_LIMIT, PEEK_SLACK } from '../plugins/space-butler/view/rules.js';
import decode, { init } from '@jsquash/webp/decode.js';

const SPRITES = fileURLToPath(new URL('../plugins/space-butler/view/sprites/', import.meta.url));
export const OPAQUE = 128;

await init({ wasmBinary: readFileSync(fileURLToPath(import.meta.resolve('@jsquash/webp/codec/dec/webp_dec.wasm'))) });   // Node 里 wasm 要自己交给解码器

/** 一张 WebP 的透明通道：`{ width, height, alpha }`（alpha 每像素一字节）。 */
export async function alphaOf(file) {
  const { width, height, data } = await decode(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength));
  return { width, height, alpha: Uint8Array.from({ length: width * height }, (_, i) => data[i * 4 + 3]) };
}

/** 占位图形（rules.js 的 PLACEHOLDER 圆角矩形，按像素中心判）的透明通道，SIZE×SIZE。 */
export function placeholderAlpha() {
  const { x, y, width, height, radius } = PLACEHOLDER, alpha = new Uint8Array(SIZE * SIZE);
  for (let row = 0; row < SIZE; row++) for (let col = 0; col < SIZE; col++) {
    const dx = Math.max(Math.abs(col + 0.5 - x - width / 2) - (width / 2 - radius), 0), dy = Math.max(Math.abs(row + 0.5 - y - height / 2) - (height / 2 - radius), 0);
    if (dx * dx + dy * dy <= radius * radius && col >= x && col < x + width && row >= y && row < y + height) alpha[row * SIZE + col] = 255;
  }
  return { width: SIZE, height: SIZE, alpha };
}

/** 一个角色所有帧的透明通道。 */
export const framesOf = (character, dir = SPRITES) => Promise.all(readdirSync(join(dir, character)).sort().map(async file => ({ file, ...await alphaOf(readFileSync(join(dir, character, file))) })));

/** 素材里从 CSS 第 `from` 列起的 REVEAL 列（素材比 CSS 的 SIZE 大几倍就按几倍取像素），不透明像素占这一条的比例。 */
export function fillOf({ width, height, alpha }, from) {
  const scale = width / SIZE, start = Math.round(from * scale), end = Math.round((from + REVEAL) * scale);
  let opaque = 0;
  for (let y = 0; y < height; y++) for (let x = start; x < end; x++) if (alpha[y * width + x] >= OPAQUE) opaque++;
  return opaque / ((end - start) * height);
}

/** 每个角色的 { left, right }：贴右边缘时从角色可见边界的左端起往右找、贴左边缘时从右端起往左找，第一处所有帧的露出比例都不小于 MIN_REVEAL_FILL 的位置。 */
export async function stripsOf(dir = SPRITES) {
  const out = {};
  for (const character of CHARACTERS) {
    const frames = await framesOf(character, dir), enough = from => frames.every(frame => fillOf(frame, from) >= MIN_REVEAL_FILL);
    const edges = frames.map(({ width, height, alpha }) => {
      let low = width, high = 0;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (alpha[y * width + x] >= OPAQUE) { low = Math.min(low, x); high = Math.max(high, x + 1); }
      return [low * SIZE / width, high * SIZE / width];
    });
    const first = Math.floor(Math.min(...edges.map(e => e[0]))), last = Math.ceil(Math.max(...edges.map(e => e[1])));
    const right = Array.from({ length: SIZE - REVEAL + 1 }, (_, i) => first + i).find(enough), left = Array.from({ length: SIZE - REVEAL + 1 }, (_, i) => last - REVEAL - i).find(enough);
    if (right === undefined || left === undefined) throw new Error(`${character}：找不到露出比例达到 ${MIN_REVEAL_FILL} 的位置`);
    out[character] = { left, right };
  }
  return out;
}

/**
 * 一帧的不透明像素（CSS 点，按像素中心；`every` 给了就每隔这么多点取一个）：`u` 是离脚底中心的横向距离（向右为正），`v` 是离脚底的高度（向上为正），`head` 是否在头部区域。
 * 头部区域：这一帧不透明外框自上而下 HEAD_SHARE 的那些行（Q 版角色头约占身高的四成多；落在这一带里的道具，如 Codi 的扫帚柄、Lumi 的星星棒，也算在里面）。
 */
export function pixelsOf({ width, height, alpha }, every = 0) {
  const k = SIZE / width, step = Math.max(1, Math.round(every / k)), out = [];
  let top = Infinity, bottom = -Infinity;
  for (let py = 0; py < height; py++) for (let px = 0; px < width; px++) if (alpha[py * width + px] >= OPAQUE) { top = Math.min(top, py * k); bottom = Math.max(bottom, (py + 1) * k); }
  const line = top + HEAD_SHARE * (bottom - top);
  for (let py = 0; py < height; py += step) for (let px = 0; px < width; px += step) {
    if (alpha[py * width + px] < OPAQUE) continue;
    const cy = (py + 0.5) * k;
    out.push({ u: (px + 0.5) * k - SIZE / 2, v: SIZE - cy, head: cy < line });
  }
  return out;
}

/** 脚底在屏幕外 `depth`、往屏幕里歪 `angle` 度（贴右边；贴左边是它的镜像）时，这个像素在不在屏幕里：屏幕边在脚底往里 depth 处。 */
export const onScreen = ({ u, v }, depth, angle) => { const t = angle * Math.PI / 180; return u * Math.cos(t) - v * Math.sin(t) < -depth; };

/** 歪 0…PEEK_LIMIT 度之间，这个像素往屏幕里伸出脚底多远（取最远的那个角度；v·sin − u·cos 是正弦曲线，最大值在两端或峰顶）。 */
function reachOf({ u, v }) {
  const at = a => v * Math.sin(a) - u * Math.cos(a), limit = PEEK_LIMIT * Math.PI / 180, peak = Math.atan2(u, v) + Math.PI / 2;
  return Math.max(at(0), at(limit), peak >= 0 && peak <= limit ? Math.hypot(u, v) : -Infinity);
}

/** 一组帧的探头深度：所有帧里头部以外的像素在 0…PEEK_LIMIT 度之间往屏幕里伸得最远的那个，再留 PEEK_SLACK，向上取整。 */
export function depthOf(frames) {
  let reach = 0;
  for (const frame of frames) for (const pixel of pixelsOf(frame)) if (!pixel.head) reach = Math.max(reach, reachOf(pixel));
  return Math.ceil(reach + PEEK_SLACK);
}

/** 每个角色（与占位图形）的探头深度。 */
export async function peeksOf(dir = SPRITES) {
  const out = {};
  for (const character of CHARACTERS) out[character] = depthOf(await framesOf(character, dir));
  return { peeks: out, placeholder: depthOf([placeholderAlpha()]) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const strips = await stripsOf(), { peeks, placeholder } = await peeksOf();
  console.log(`export const STRIPS = {\n${Object.entries(strips).map(([name, { left, right }]) => `  ${name}: { left: ${left}, right: ${right} },`).join('\n')}\n};`);
  console.log(`export const PEEKS = { ${Object.entries(peeks).map(([name, depth]) => `${name}: ${depth}`).join(', ')} };`);
  console.log(`export const PLACEHOLDER_PEEK = ${placeholder};`);
}
