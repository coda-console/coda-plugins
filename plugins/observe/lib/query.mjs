// observe/query@1 的实现：经本机引擎读观测数据。引擎地址与凭据只在这里用，不进结果。
// range 有两种：自由表达式经引擎的 /api/v1/query_range（PromQL 兼容、MetricsQL 求值）；预置查询（count、p95）与 top-growth 从
// /api/v1/export 取原始逐窗样本和完整性标记自己算：export 读的是存储本身，不走 query_range 的结果缓存，也没有尾点替换。
import { realClock } from './clock.mjs';
import { COMPLETE, ObserveError } from './journal.mjs';
import { REASONS, countPreset, excludedCount, growth, lastComplete, p95Preset, readExport } from './preset.mjs';

export const QUERY = 'observe/query@1';
const MINUTE = 60_000, DAY = 24 * 3_600_000;

// 引擎的 -search.latencyOffset 默认 30 秒（observe 起引擎不改它）：点离当前时间更近时，query_range 会把它换成更早的值。
export const LATENCY_OFFSET_MS = 30_000;
// 终点离当前时间再多留的余量，保证「至少超过」引擎的延迟偏移。
const MARGIN_MS = 1_000;

export const LIMITS = {
  maxWindowMs: 7 * DAY, minStepMs: MINUTE, maxStepMs: DAY,
  maxPoints: 1_500, maxSeries: 100, maxTotalPoints: 10_000,
  maxConcurrent: 4, timeoutMs: 20_000,
  maxResultBytes: 900 * 1024, maxExportBytes: 48 * 2 ** 20, maxExportSamples: 400_000,
  maxExprChars: 2_000, maxBy: 4,
  growth: { minWindowMinutes: 5, maxWindowMinutes: 360, defaultWindowMinutes: 60, maxLimit: 50, defaultLimit: 10 },
};

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/, LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const bad = message => new ObserveError('invalid_input', message);
const seconds = ms => (ms / 1000).toFixed(3);
const quote = text => JSON.stringify(text);
const selector = (name, filters, op = '=') => `{__name__${op}${quote(name)}${Object.entries(filters).map(([key, value]) => `,${key}=${quote(value)}`).join('')}}`;
const integer = (input, key, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const value = input[key];
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw bad(`${key} 须是 ${min} 到 ${max} 的整数`);
  return value;
};

async function readLimited(response, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new ObserveError('too_large', `引擎回的数据超过 ${maxBytes >> 20} MiB，请缩小范围`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class Query {
  // access()：引擎就绪时 { url, headers }，否则 null。unverified()：账本里待核对的窗口 [{ producer, node, end }]。
  constructor({ access, unverified = () => [], clock = realClock, fetch = globalThis.fetch, limits = LIMITS }) {
    Object.assign(this, { access, unverified, clock, fetch, limits });
    this.running = 0;
  }

  // 并发上限、引擎就绪、超时：每次查询都先过这三关。
  async #limited(outer, fn) {
    if (this.running >= this.limits.maxConcurrent)
      throw new ObserveError('service_unavailable', `同时进行的查询已到上限 ${this.limits.maxConcurrent}，稍后再试`, { retryAfterMs: 1_000 });
    const access = this.access();
    if (!access) throw new ObserveError('service_unavailable', '引擎不在就绪状态，暂时查不了；status 操作能看原因', { retryAfterMs: 5_000 });
    const timeout = AbortSignal.timeout(this.limits.timeoutMs);
    const signal = outer ? AbortSignal.any([timeout, outer]) : timeout;
    this.running++;
    try { return await fn(access, signal); }
    catch (error) {
      if (error instanceof ObserveError) throw error;
      if (timeout.aborted) throw new ObserveError('timeout', `查询超过 ${this.limits.timeoutMs / 1000} 秒，请缩小范围`);
      if (outer?.aborted) throw outer.reason;
      throw new ObserveError('engine_error', `读引擎失败：${error.message}`);
    } finally { this.running--; }
  }

  async #vm(access, path, { signal, body, params }) {
    const response = await this.fetch(`${access.url}${path}${params ? '?' + params : ''}`, {
      method: body ? 'POST' : 'GET', body, signal,
      headers: { ...access.headers, ...body ? { 'content-type': 'application/x-www-form-urlencoded' } : {} },
    });
    const text = await readLimited(response, this.limits.maxExportBytes);
    if (response.ok) return text;
    let message = text.slice(0, 300);
    try { message = JSON.parse(text).error ?? message; } catch {}
    if (response.status >= 400 && response.status < 500) throw bad(`引擎不接受这个查询：${message}`);
    throw new ObserveError('engine_error', `引擎回 ${response.status}：${message}`);
  }

  // 起点、终点、步长 → 对齐到步长整倍数的点格 [first, last]。终点最晚取当前时间前 LATENCY_OFFSET_MS + MARGIN_MS。
  #grid(input) {
    const now = this.clock.now(), { limits } = this;
    const from = integer(input, 'from'), to = integer(input, 'to') ?? now;
    if (from === undefined) throw bad('缺 from（起点，epoch 毫秒）');
    if (to <= from) throw bad('to 须晚于 from');
    if (to - from > limits.maxWindowMs) throw bad(`时间窗至多 ${limits.maxWindowMs / DAY} 天`);
    const step = integer(input, 'stepMs', { min: limits.minStepMs, max: limits.maxStepMs })
      ?? Math.max(limits.minStepMs, Math.ceil((to - from) / 300 / MINUTE) * MINUTE);
    const end = Math.min(to, now - LATENCY_OFFSET_MS - MARGIN_MS);
    const first = Math.ceil(from / step) * step, last = Math.floor(end / step) * step;
    if (last < first) throw bad(`from 到 to 里没有一个完整的步长格（终点最晚取当前时间前 ${(LATENCY_OFFSET_MS + MARGIN_MS) / 1000} 秒）`);
    if ((last - first) / step + 1 > limits.maxPoints) throw bad(`每条序列至多 ${limits.maxPoints} 个点，请加大 stepMs 或缩小时间窗`);
    return { first, last, step, to, requested: input.to === undefined ? last : Math.floor(to / step) * step };
  }

  #filters(input) {
    const filters = {};
    for (const [key, value] of Object.entries(input.match ?? {})) {
      if (!LABEL.test(key) || key.startsWith('__') || key === 'le' || key === 'producer' || key === 'node') throw bad(`match 里的标签 ${key} 不合规（producer、node 用同名参数，le 不能过滤）`);
      if (typeof value !== 'string') throw bad(`match 里 ${key} 的值须是文本`);
      filters[key] = value;
    }
    const system = {};
    for (const key of ['producer', 'node']) {
      if (input[key] === undefined) continue;
      if (typeof input[key] !== 'string' || !input[key]) throw bad(`${key} 须是非空文本`);
      system[key] = input[key];
    }
    return { filters: { ...filters, ...system }, system };
  }

  // 待核对的窗口一律当不完整：引擎里可能留着它以前的标记 1，样本却没核对成。名单在读引擎之前取：读的途中才核对成的，这次仍不算。
  async #export(access, selectors, start, end, signal) {
    const unverified = this.unverified();
    const params = new URLSearchParams();
    for (const match of selectors) params.append('match[]', match);
    params.set('start', seconds(start + 1));
    params.set('end', seconds(end));
    return readExport(await this.#vm(access, '/api/v1/export', { signal, params }), this.limits.maxExportSamples, unverified);
  }

  #finish(result) {
    if (Buffer.byteLength(JSON.stringify(result)) > this.limits.maxResultBytes) throw new ObserveError('too_large', '结果太大，请缩小时间窗、加大 stepMs，或用 by、match 收窄');
    return result;
  }

  async range(input, { signal } = {}) {
    const expr = input.expr !== undefined, preset = input.preset !== undefined;
    if (expr === preset) throw bad('expr 与 preset 须二选一');
    if (expr) {
      for (const key of ['metric', 'by', 'match', 'producer', 'node']) if (input[key] !== undefined) throw bad(`${key} 只用于 preset`);
      if (typeof input.expr !== 'string' || !input.expr.trim() || input.expr.length > this.limits.maxExprChars) throw bad(`expr 须是 1 到 ${this.limits.maxExprChars} 个字符的文本`);
    }
    const grid = this.#grid(input);
    return this.#limited(signal, (access, signal) => expr ? this.#expression(input.expr, grid, access, signal) : this.#preset(input, grid, access, signal));
  }

  // 自由表达式：nocache=1 绕开引擎的查询结果缓存（补报写进较早的区间后，缓存不一定重算）；终点已经截在延迟偏移之前，没有尾点替换。
  async #expression(expr, { first, last, step, to, requested }, access, signal) {
    const body = new URLSearchParams({ query: expr, start: seconds(first), end: seconds(last), step: seconds(step), nocache: '1' }).toString();
    const parsed = JSON.parse(await this.#vm(access, '/api/v1/query_range', { signal, body }));
    const matrix = parsed.data?.result;
    const base = { mode: 'expr', from: first, to: last, stepMs: step, requestedTo: to, clamped: last < requested };
    if (!matrix?.length) return this.#finish({ ...base, status: 'empty', reason: '引擎未返回任何序列（没有数据，或整段只算出 NaN 被去掉）', series: [], reasons: {} });
    if (matrix.length > this.limits.maxSeries) throw new ObserveError('too_large', `结果有 ${matrix.length} 条序列，超过上限 ${this.limits.maxSeries}，请用 sum by 等聚合收窄`);
    if (matrix.length * ((last - first) / step + 1) > this.limits.maxTotalPoints) throw new ObserveError('too_large', '序列数乘点数超过上限，请加大 stepMs 或收窄表达式');
    const series = matrix.map(({ metric, values }) => {
      const returned = new Map(values.map(([t, v]) => [Math.round(t * 1000), v]));
      const points = [];
      for (let t = first; t <= last; t += step) {
        const text = returned.get(t);
        if (text === undefined) points.push({ t, state: 'gap', reason: 'engine_unreturned' });
        else points.push({ t, state: 'value', v: Number.isFinite(Number(text)) ? Number(text) : text });
      }
      return { labels: metric, points };
    });
    return this.#finish({ ...base, status: 'ok', series, reasons: this.#reasons(series) });
  }

  #reasons(series) {
    const reasons = {};
    for (const s of series) for (const p of s.points) if (p.reason) reasons[p.reason] = REASONS[p.reason];
    return reasons;
  }

  async #preset(input, { first, last: gridLast, step, to, requested }, access, signal) {
    const { preset, metric } = input;
    if (!['count', 'p95'].includes(preset)) throw bad('preset 只有 count、p95');
    if (typeof metric !== 'string' || !NAME.test(metric)) throw bad('preset 须给合规的 metric（指标名）');
    if (preset === 'count' && !metric.endsWith('_total')) throw bad('count 只收计数器（指标名以 _total 结尾）；直方图用 p95');
    if (preset === 'p95' && /_(total|bucket|count|sum)$/.test(metric)) throw bad('p95 的 metric 是直方图的名字，不带 _bucket 等后缀');
    const by = input.by ?? [];
    if (!Array.isArray(by) || by.length > this.limits.maxBy || new Set(by).size !== by.length || by.some(key => typeof key !== 'string' || !LABEL.test(key) || key === 'le' || key.startsWith('__')))
      throw bad(`by 须是至多 ${this.limits.maxBy} 个不重复的标签名（可含 producer、node）`);
    const { filters, system } = this.#filters(input);
    const { samples, markers } = await this.#export(access,
      [selector(preset === 'p95' ? `${metric}_bucket` : metric, filters), selector(COMPLETE, system)], first - step, gridLast, signal);
    const done = lastComplete(markers);
    // 终点不晚于最后一个完整窗口：它之后的格子还没有完整的窗口可算，不画。
    const last = done === null ? null : Math.min(gridLast, Math.floor(done / step) * step);
    const base = { mode: preset, metric, from: first, to: last, stepMs: step, requestedTo: to, clamped: last === null || last < requested };
    if (last === null || last < first)
      return this.#finish({ ...base, to: gridLast, status: 'empty', reason: '这段时间里没有完整的窗口', series: [], reasons: {}, ...excludedCount({ markers, samples, first, last: gridLast, step, by, limits: this.limits }) });
    const { series, excludedWindows, unattributedIncompleteWindows, warnings } = (preset === 'p95' ? p95Preset : countPreset)({ samples, markers, first, last, step, by, limits: this.limits });
    return this.#finish({
      ...base, status: series.length ? 'ok' : 'empty', ...series.length ? {} : { reason: '没有符合条件的序列' },
      series, reasons: this.#reasons(series), excludedWindows, unattributedIncompleteWindows, ...warnings.length ? { warnings } : {},
    });
  }

  async topGrowth(input, { signal } = {}) {
    const { growth: g } = this.limits;
    const windowMinutes = integer(input, 'windowMinutes', { min: g.minWindowMinutes, max: g.maxWindowMinutes }) ?? g.defaultWindowMinutes;
    const limit = integer(input, 'limit', { min: 1, max: g.maxLimit }) ?? g.defaultLimit;
    const to = integer(input, 'to') ?? this.clock.now();
    const { system } = this.#filters({ producer: input.producer, node: input.node });
    const windowMs = windowMinutes * MINUTE, end = Math.min(to, this.clock.now() - LATENCY_OFFSET_MS - MARGIN_MS);
    return this.#limited(signal, async (access, signal) => {
      const { samples, markers } = await this.#export(access, [selector('.+_total', system, '=~'), selector('.+_bucket', { ...system, le: '+Inf' }, '=~'), selector(COMPLETE, system)], end - 2 * windowMs, end, signal);
      return this.#finish({ end, windowMs, requestedTo: to, clamped: input.to !== undefined && end < to, limit, ...growth({ samples, markers, end, windowMs, limit }) });
    });
  }
}
