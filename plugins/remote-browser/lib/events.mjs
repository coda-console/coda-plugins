// POST /input 的一批事件：每个字段都核对，有一个不对整批不做。
import { Failure, invalid } from './failure.mjs';

const number = (value, name) => { if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e6) throw invalid(`${name} 须是数字`); return value; };
const one = (value, among, name) => { if (!among.includes(value)) throw invalid(`${name} 只能是 ${among.join('、')}`); return value; };
const text = (value, name, most) => { if (typeof value !== 'string' || value.length > most) throw invalid(`${name} 须是不超过 ${most} 字的文字`); return value; };
const whole = (value, name, most) => { if (!Number.isInteger(value) || value < 0 || value > most) throw invalid(`${name} 须是 0 到 ${most} 的整数`); return value; };
const modifiers = event => whole(event.modifiers ?? 0, 'modifiers', 15);
const at = event => ({ x: number(event.x, 'x'), y: number(event.y, 'y') });

const KINDS = {
  touch(event) {
    const phase = one(event.phase, ['start', 'move', 'end', 'cancel'], 'phase');
    if (!Array.isArray(event.points) || event.points.length > 10 || (!event.points.length && ['start', 'move'].includes(phase))) throw invalid('points 须是还在屏幕上的手指');
    return { phase, points: event.points.map(point => ({ ...at(point ?? {}), id: whole(point.id, 'id', 1e9) })), modifiers: modifiers(event) };
  },
  mouse: event => ({ phase: one(event.phase, ['move', 'down', 'up'], 'phase'), ...at(event), button: one(event.button ?? 'none', ['none', 'left', 'middle', 'right'], 'button'),
    buttons: whole(event.buttons ?? 0, 'buttons', 31), clicks: whole(event.clicks ?? 0, 'clicks', 3), modifiers: modifiers(event) }),
  wheel: event => ({ ...at(event), dx: number(event.dx, 'dx'), dy: number(event.dy, 'dy'), modifiers: modifiers(event) }),
  key: event => ({ phase: one(event.phase, ['down', 'up'], 'phase'), key: text(event.key, 'key', 32), code: event.code === undefined ? undefined : text(event.code, 'code', 32),
    keyCode: event.keyCode === undefined ? undefined : whole(event.keyCode, 'keyCode', 255), repeat: event.repeat === true, modifiers: modifiers(event) }),
  text: event => ({ text: text(event.text, 'text', 100_000), ...(event.at === undefined ? {} : { at: event.at === null ? null : whole(event.at, 'at', 1e9) }) }),
};

export function checked(events) {
  if (!Array.isArray(events) || events.length > 500) throw invalid('events 须是至多 500 项的数组');
  return events.map(event => {
    if (!Object.hasOwn(KINDS, event?.type)) throw new Failure(400, 'unknown_event', `不认识的输入事件：${String(event?.type).slice(0, 40)}`);
    return { type: event.type, ...KINDS[event.type](event) };
  });
}

// POST /ack：画到第几帧（`sent` 是发出过的最后一帧），和页面量到的各项毫秒数。
export function acked({ frame, got, trip, operations, local }, sent) {
  const frameOf = value => { if (!Number.isInteger(value) || value < 0 || value > sent) throw invalid('帧号须是发出过的'); return value; };
  const span = (value, name) => { if (number(value, name) < 0) throw invalid(`${name} 不能是负的`); return value; };
  const list = (value, name) => { if (!Array.isArray(value) || value.length > 500) throw invalid(`${name} 须是至多 500 项的数组`); return value; };
  // 样本只写进日志，超限或不对就不要，不耽误前面几项。
  const samples = value => Array.isArray(value) && value.length <= 500 && value.every(ms => Number.isFinite(ms) && ms >= 0) ? value : [];
  return { frame: frameOf(frame), got: list(got, 'got').map(each => [frameOf(each?.[0]), span(each[1], 'got')]), trip: trip === undefined ? undefined : span(trip, 'trip'),
    operations: samples(operations), local: samples(local) };
}

export function viewport(value) {
  const size = (side, name) => { if (!Number.isInteger(side) || side < 100 || side > 4096) throw invalid(`viewport.${name} 须是 100 到 4096 的整数`); return side; };
  const dpr = number(value?.dpr, 'viewport.dpr');
  if (dpr <= 0 || dpr > 10) throw invalid('viewport.dpr 不对');
  return { width: size(value.width, 'width'), height: size(value.height, 'height'), dpr, mobile: value.mobile === true };
}

// 设备的时区（IANA 名）；没带或不认识的当作没说。`+08:00` 这种 Intl 也认，但放进 TZ 里方向是反的，不要。
export function zone(value) {
  if (typeof value !== 'string' || !/^[a-z]/i.test(value)) return undefined;
  try { return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone; } catch { return undefined; }
}
