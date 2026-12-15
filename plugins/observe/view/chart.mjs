// 纯 SVG 折线图：只用 DOM API 建节点。value 连成线，gap 画成浅色竖条（缺口不当 0），undefined 在底线上画空心圆。
const SVG = 'http://www.w3.org/2000/svg';
const W = 340, H = 170, LEFT = 40, RIGHT = 8, TOP = 8, BOTTOM = 22;
export const COLORS = ['#0a84ff', '#ff9f0a', '#30d158', '#bf5af2', '#ff453a', '#64d2ff'];

const s = (tag, attrs = {}, ...children) => {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  node.append(...children);
  return node;
};
export const number = v => (typeof v !== 'number' ? String(v) : Math.abs(v) >= 1e4 ? v.toExponential(1) : String(Number(v.toPrecision(3))));
export const clock = ms => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });

export function chart(result, reasons = {}) {
  const series = result.series.slice(0, COLORS.length), times = series[0]?.points.map(p => p.t) ?? [];
  const values = series.flatMap(x => x.points.filter(p => p.state === 'value' && typeof p.v === 'number').map(p => p.v));
  const max = Math.max(0, ...values), min = Math.min(0, ...values), span = max - min || 1;
  const x = i => LEFT + (times.length > 1 ? (i / (times.length - 1)) * (W - LEFT - RIGHT) : (W - LEFT - RIGHT) / 2);
  const y = v => TOP + (1 - (v - min) / span) * (H - TOP - BOTTOM);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', class: 'chart', 'aria-label': '时序图' });
  const label = (text, attrs) => s('text', { 'font-size': 10, fill: 'currentColor', opacity: 0.6, ...attrs }, text);
  svg.append(s('line', { x1: LEFT, x2: W - RIGHT, y1: y(0), y2: y(0), stroke: 'currentColor', opacity: 0.25 }),
    label(number(max), { x: LEFT - 4, y: TOP + 8, 'text-anchor': 'end' }), label(number(min), { x: LEFT - 4, y: H - BOTTOM, 'text-anchor': 'end' }));
  if (times.length) svg.append(label(clock(times[0]), { x: LEFT, y: H - 6 }), label(clock(times.at(-1)), { x: W - RIGHT, y: H - 6, 'text-anchor': 'end' }));
  const step = times.length > 1 ? (W - LEFT - RIGHT) / (times.length - 1) : 8;
  // 缺口：任一条序列在这个点上缺，就在那一格画一条浅色竖条。
  times.forEach((t, i) => {
    const gaps = series.filter(x => x.points[i].state === 'gap');
    if (!gaps.length) return;
    svg.append(s('rect', { x: x(i) - step / 2, y: TOP, width: step, height: H - TOP - BOTTOM, fill: 'currentColor', opacity: 0.1 },
      s('title', {}, `${clock(t)} 缺口：${[...new Set(gaps.map(g => reasons[g.points[i].reason] ?? g.points[i].reason))].join('；')}`)));
  });
  series.forEach(({ points }, n) => {
    const color = COLORS[n];
    let run = [];
    const flush = () => {
      if (run.length > 1) svg.append(s('polyline', { points: run.map(([i, v]) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' '), fill: 'none', stroke: color, 'stroke-width': 1.6 }));
      else if (run.length === 1) svg.append(s('circle', { cx: x(run[0][0]).toFixed(1), cy: y(run[0][1]).toFixed(1), r: 2.2, fill: color }));
      run = [];
    };
    points.forEach((p, i) => {
      if (p.state === 'value' && typeof p.v === 'number') return void run.push([i, p.v]);
      flush();
      if (p.state === 'undefined') svg.append(s('circle', { cx: x(i).toFixed(1), cy: y(0).toFixed(1), r: 3, fill: 'none', stroke: color, 'stroke-width': 1.4 },
        s('title', {}, `${clock(p.t)} 没有定义：${reasons[p.reason] ?? p.reason}`)));
    });
    flush();
  });
  return svg;
}
