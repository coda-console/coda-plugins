// 往托管引擎写一个窗口并核对：引擎的 /api/v1/import 按行流式解析，坏行只记日志、整批照样回 204（实测 1.158.0），
// 所以 HTTP 成功不算数。写前逐行自检，写后强制刷成可查、按（producer、node、窗口）读回，逐条对上才算写入。

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/, LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const TIMEOUT_MS = 10_000;

// 一行导入数据只许是 { metric: { __name__, 标签… }, values: [有限数], timestamps: [整数毫秒] }，标签值都是字符串。
export function lineProblem(line) {
  const { metric, values, timestamps, ...rest } = line ?? {};
  if (Object.keys(rest).length) return `多余的键 ${Object.keys(rest).join('、')}`;
  if (!metric || typeof metric !== 'object' || !NAME.test(metric.__name__ ?? '')) return '指标名不合规';
  for (const [key, value] of Object.entries(metric)) {
    if (key !== '__name__' && (!LABEL.test(key) || key.startsWith('__'))) return `标签名 ${key} 不合规`;
    if (typeof value !== 'string' || !value) return `标签 ${key} 的值不是非空文本`;
  }
  if (!Array.isArray(values) || values.length !== 1 || !Number.isFinite(values[0])) return '值不是一个有限数';
  if (!Array.isArray(timestamps) || timestamps.length !== 1 || !Number.isSafeInteger(timestamps[0]) || timestamps[0] < 0) return '时间戳不是一个毫秒整数';
  return null;
}

const seriesKey = metric => JSON.stringify(Object.entries(metric).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
// 日志里的样本键：name{标签="值"}@时间戳。
export const sampleText = ({ __name__, ...labels }, ts) => `${__name__}{${Object.entries(labels).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(',')}}@${ts}`;
const seconds = ms => (ms / 1000).toFixed(3);
const same = (a, b) => a === b || Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(a), Math.abs(b));

export class VmWriter {
  constructor({ fetch = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
    Object.assign(this, { fetch, timeoutMs });
  }

  async #request(access, path, init = {}) {
    const response = await this.fetch(access.url + path, { ...init, headers: { ...access.headers, ...init.headers }, signal: AbortSignal.timeout(this.timeoutMs) });
    const text = await response.text();
    if (!response.ok) throw new Error(`引擎 ${path.split('?')[0]} 回 ${response.status}${text ? '：' + text.slice(0, 200) : ''}`);
    return text;
  }

  // 一个窗口的全部行：同属 (producer, node)，时间戳都在 (start, end] 里。失败就抛错，由账本留着待重写。
  // access：调用方取定的那一个引擎进程（engine.access()，每次起进程端口与凭据都换），导入与读回都打到它上面。
  async write(lines, { producer, node, start, end }, access) {
    const expected = new Map();
    for (const line of lines) {
      const problem = lineProblem(line);
      if (problem) throw new Error(`导入行自检不过：${problem}`);
      const ts = line.timestamps[0];
      if (line.metric.producer !== producer || line.metric.node !== node || ts <= start || ts > end) throw new Error('导入行不属于这个窗口');
      expected.set(`${seriesKey(line.metric)}@${ts}`, line.values[0]);
    }
    const body = lines.map(line => JSON.stringify(line)).join('\n') + '\n';
    await this.#request(access, '/api/v1/import', { method: 'POST', body, headers: { 'content-type': 'application/json' } });
    // 引擎先在内存里攒约一秒才可查，强制刷成可查的部分再读回。
    await this.#request(access, '/internal/force_flush', { method: 'POST' });
    const match = `{producer=${JSON.stringify(producer)},node=${JSON.stringify(node)}}`;
    const exported = await this.#request(access, `/api/v1/export?match[]=${encodeURIComponent(match)}&start=${seconds(start + 1)}&end=${seconds(end)}`);
    const got = new Map(); // 读回的值，只用来在对不上时说明是哪一条
    let found = 0;
    for (const text of exported.split('\n')) {
      if (!text.trim()) continue;
      const { metric, values, timestamps } = JSON.parse(text);
      const key = seriesKey(metric);
      timestamps.forEach((ts, i) => {
        const want = expected.get(`${key}@${ts}`);
        if (want === undefined) return;
        got.set(`${key}@${ts}`, values[i]);
        if (same(want, values[i])) found++;
      });
    }
    if (found === expected.size) return;
    let detail = '';
    for (const { metric, values: [want], timestamps: [ts] } of lines) {
      const value = got.get(`${seriesKey(metric)}@${ts}`);
      if (value !== undefined && same(want, value)) continue;
      detail = `，第一个对不上的是 ${sampleText(metric, ts)}：写入 ${want}、${value === undefined ? '没有读回' : `读回 ${value}`}`;
      break;
    }
    throw new Error(`读回核对不符：写入 ${expected.size} 条，查回对上 ${found} 条${detail}`);
  }
}
