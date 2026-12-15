// observe/inbox@1 的 report：认来历、校验报文自带的目录与样本、展开成引擎的导入行，交给账本判幂等与冲突。
// 报文格式与各条规则见 README「上报」。
import { createHash } from 'node:crypto';
import { realClock } from './clock.mjs';
import { BACKFILL_MS, ObserveError, sampleKey } from './journal.mjs';

export const INBOX = 'observe/inbox@1';

const NAME = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/, LABEL = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const RESERVED_LABELS = new Set(['producer', 'node', 'le']);
const LIMITS = { metrics: 500, labels: 16, values: 1000, valueChars: 128, buckets: 64, samples: 10_000, windowMs: 3_600_000, skewMs: 5 * 60_000, text: 512 };
const TYPES = new Set(['counter', 'gauge', 'histogram']);
const REJECTED_LISTED = 100;

const invalid = message => new ObserveError('invalid_input', message);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keysOnly = (value, allowed, where) => {
  const extra = Object.keys(value).filter(key => !allowed.includes(key));
  if (extra.length) throw invalid(`${where}有未定义的字段 ${extra.join('、')}`);
};
const text = (value, where, max = LIMITS.text) => {
  if (typeof value !== 'string' || value.length > max) throw invalid(`${where}须是不超过 ${max} 个字符的文本`);
  return value;
};
const integer = (value, where, min = 0) => {
  if (!Number.isSafeInteger(value) || value < min) throw invalid(`${where}须是不小于 ${min} 的整数`);
  return value;
};

// 目录：{ version, from, metrics: [{ name, type, unit, help, labels?: { 键: [枚举值] }, buckets? }] }。
// 返回规范化后的目录（指标按名排序、枚举值排序）与它的摘要；同一 (producer, version) 只认同一份摘要。
export function parseCatalog(catalog) {
  if (!isObject(catalog)) throw invalid('catalog 须是对象');
  keysOnly(catalog, ['version', 'from', 'metrics'], 'catalog ');
  const version = integer(catalog.version, 'catalog.version ', 1), from = integer(catalog.from, 'catalog.from ');
  if (!Array.isArray(catalog.metrics) || !catalog.metrics.length || catalog.metrics.length > LIMITS.metrics)
    throw invalid(`catalog.metrics 须是 1–${LIMITS.metrics} 项的数组`);
  const metrics = new Map();
  for (const metric of catalog.metrics) {
    if (!isObject(metric)) throw invalid('catalog.metrics 的每项须是对象');
    keysOnly(metric, ['name', 'type', 'unit', 'help', 'labels', 'buckets'], `指标 ${metric.name} `);
    const { name, type } = metric;
    if (typeof name !== 'string' || !NAME.test(name) || name.length > 200) throw invalid(`指标名 ${name} 须是 snake_case`);
    if (name.startsWith('observe_window_')) throw invalid(`指标名前缀 observe_window_ 留给 observe 自己`);
    if (metrics.has(name)) throw invalid(`指标 ${name} 重复声明`);
    if (!TYPES.has(type)) throw invalid(`指标 ${name} 的类型须是 counter、gauge 或 histogram`);
    if (type === 'counter' && !name.endsWith('_total')) throw invalid(`计数器 ${name} 须以 _total 结尾`);
    if (type !== 'counter' && /_(total|bucket|count|sum)$/.test(name)) throw invalid(`${type === 'gauge' ? '读数' : '直方图'} ${name} 不能以 _total、_bucket、_count、_sum 结尾`);
    const labels = {};
    const declared = metric.labels ?? {};
    if (!isObject(declared) || Object.keys(declared).length > LIMITS.labels) throw invalid(`指标 ${name} 的 labels 须是至多 ${LIMITS.labels} 个键的对象`);
    for (const key of Object.keys(declared).sort()) {
      if (!LABEL.test(key) || RESERVED_LABELS.has(key)) throw invalid(`指标 ${name} 的标签名 ${key} 不合规或是保留名（producer、node、le）`);
      const values = declared[key];
      if (!Array.isArray(values) || !values.length || values.length > LIMITS.values || new Set(values).size !== values.length
        || values.some(value => typeof value !== 'string' || !value || value.length > LIMITS.valueChars))
        throw invalid(`指标 ${name} 的标签 ${key} 须列出 1–${LIMITS.values} 个不重复的非空枚举值`);
      labels[key] = [...values].sort();
    }
    let buckets;
    if (type === 'histogram') {
      buckets = metric.buckets;
      if (!Array.isArray(buckets) || !buckets.length || buckets.length > LIMITS.buckets || buckets.some(b => !Number.isFinite(b))
        || buckets.some((b, i) => i && b <= buckets[i - 1]))
        throw invalid(`直方图 ${name} 的 buckets 须是 1–${LIMITS.buckets} 个严格递增的有限数（+Inf 隐含）`);
    } else if (metric.buckets !== undefined) throw invalid(`只有直方图写 buckets（${name}）`);
    metrics.set(name, { name, type, unit: text(metric.unit, `指标 ${name} 的 unit `, 32), help: text(metric.help, `指标 ${name} 的 help `), labels, ...buckets ? { buckets: [...buckets] } : {} });
  }
  const sorted = [...metrics.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  const hash = createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
  return { version, from, metrics: sorted, hash, byName: metrics };
}

// 窗口 [start, end)：计数器与直方图桶记窗口增量，时间戳取 end；读数取 observedAt，须在 (start, end]。
export function parseWindow(window, catalog, now) {
  if (!isObject(window)) throw invalid('window 须是对象');
  keysOnly(window, ['start', 'end'], 'window ');
  const start = integer(window.start, 'window.start '), end = integer(window.end, 'window.end ');
  if (end <= start || end - start > LIMITS.windowMs) throw invalid(`窗口须满足 start < end 且不长于 ${LIMITS.windowMs / 60_000} 分钟`);
  if (end > now + LIMITS.skewMs) throw invalid(`窗口终点 ${end} 晚于现在超过 ${LIMITS.skewMs / 60_000} 分钟`);
  if (end < now - BACKFILL_MS) throw invalid(`窗口终点 ${end} 早于补报期限（${BACKFILL_MS / 3_600_000} 小时）`);
  if (start < catalog.from) throw invalid(`目录版本 ${catalog.version} 从 ${catalog.from} 起生效，窗口起点 ${start} 早于它`);
  return { start, end };
}

const reject = (index, reason, message) => ({ index, reason, message });
const line = (name, labels, value, ts, { producer, node }) => ({ metric: { __name__: name, ...labels, producer, node }, values: [value], timestamps: [ts] });

// 逐条样本对照目录，展开成导入行（带系统标签 producer、node）；不合的那条拒收、记原因，别的照收。
// 返回 groups：[{ index, lines }]，一条样本一组（直方图一条样本是各桶的几行），账本按组判幂等与冲突。
export function expand({ catalog, window: { start, end }, samples }, who) {
  const groups = [], rejected = [], seen = new Set();
  samples.forEach((sample, index) => {
    if (!isObject(sample)) return rejected.push(reject(index, 'shape', '样本须是对象'));
    const metric = catalog.byName.get(sample.metric);
    if (!metric) return rejected.push(reject(index, 'metric', `目录里没有指标 ${sample.metric}`));
    const allowed = { counter: ['value'], gauge: ['value', 'observedAt'], histogram: ['buckets', 'counts'] }[metric.type];
    const extra = Object.keys(sample).filter(key => key !== 'metric' && key !== 'labels' && !allowed.includes(key));
    if (extra.length) return rejected.push(reject(index, 'shape', `${metric.type} 样本不收 ${extra.join('、')}`));
    const given = sample.labels ?? {};
    if (!isObject(given)) return rejected.push(reject(index, 'shape', 'labels 须是对象'));
    const undeclared = Object.keys(given).filter(key => !(key in metric.labels));
    if (undeclared.length) return rejected.push(reject(index, 'label_key', `指标 ${metric.name} 没有声明标签 ${undeclared.join('、')}`));
    const labels = {};
    for (const key of Object.keys(metric.labels)) {
      if (!(key in given)) return rejected.push(reject(index, 'label_missing', `缺标签 ${key}`));
      if (!metric.labels[key].includes(given[key])) return rejected.push(reject(index, 'label_value', `标签 ${key} 的值不在声明的枚举里`));
      labels[key] = given[key];
    }
    let ts = end;
    if (metric.type === 'gauge') {
      ts = sample.observedAt;
      if (!Number.isSafeInteger(ts) || ts <= start || ts > end) return rejected.push(reject(index, 'timestamp', 'observedAt 须是窗口 (start, end] 里的毫秒整数'));
    }
    const identity = JSON.stringify([metric.name, labels, ts]);
    if (seen.has(identity)) return rejected.push(reject(index, 'duplicate', '同一窗口里同一序列重复'));
    if (metric.type === 'histogram') {
      const { buckets, counts } = sample;
      if (!Array.isArray(buckets) || buckets.length !== metric.buckets.length || buckets.some((b, i) => b !== metric.buckets[i]))
        return rejected.push(reject(index, 'buckets', `直方图 ${metric.name} 的桶界与目录不一致`));
      if (!Array.isArray(counts) || counts.length !== buckets.length + 1 || counts.some(c => !Number.isSafeInteger(c) || c < 0))
        return rejected.push(reject(index, 'value', `counts 须是 ${buckets.length + 1} 个非负整数（各桶的增量，末项是最高桶界以上）`));
      seen.add(identity);
      let total = 0;
      groups.push({ index, lines: counts.map((count, i) => {
        total += count;
        return line(`${metric.name}_bucket`, { ...labels, le: i < buckets.length ? String(buckets[i]) : '+Inf' }, total, ts, who);
      }) });
      return;
    }
    if (!Number.isFinite(sample.value) || (metric.type === 'counter' && sample.value < 0))
      return rejected.push(reject(index, 'value', metric.type === 'counter' ? '计数器的增量须是非负有限数' : '读数须是有限数'));
    seen.add(identity);
    groups.push({ index, lines: [line(metric.name, labels, sample.value, ts, who)] });
  });
  return { groups, rejected };
}

// 完整性清单：本窗口包含的每个序列（指标名加标签）各一项，附值——计数器与读数是 value（读数另带 observedAt），
// 直方图是 count（窗口内总数，即 le="+Inf" 那一桶）；显式的 0 也列进去。换成 [[样本键, 值]]，按键排序，账本据此逐项核对。
export function parseManifest(manifest, { catalog, window: { start, end } }, who) {
  if (!Array.isArray(manifest) || manifest.length > LIMITS.samples) throw invalid(`manifest 须是至多 ${LIMITS.samples} 项的数组`);
  const pairs = new Map();
  manifest.forEach((item, i) => {
    const where = `manifest 第 ${i} 项`;
    if (!isObject(item)) throw invalid(`${where}须是对象`);
    const metric = catalog.byName.get(item.metric);
    if (!metric) throw invalid(`${where}的指标 ${item.metric} 不在目录里`);
    const fields = { counter: ['value'], gauge: ['value', 'observedAt'], histogram: ['count'] }[metric.type];
    keysOnly(item, ['metric', 'labels', ...fields], where);
    const labels = item.labels ?? {};
    if (!isObject(labels) || Object.entries(labels).some(([key, value]) => !(key in metric.labels) || typeof value !== 'string'))
      throw invalid(`${where}的标签须是目录里声明过的键与文本值`);
    let entry;
    if (metric.type === 'histogram') {
      if (!Number.isSafeInteger(item.count) || item.count < 0) throw invalid(`${where}的 count 须是非负整数`);
      entry = line(`${metric.name}_bucket`, { ...labels, le: '+Inf' }, item.count, end, who);
    } else {
      if (!Number.isFinite(item.value)) throw invalid(`${where}的 value 须是有限数`);
      const ts = metric.type === 'gauge' ? item.observedAt : end;
      if (metric.type === 'gauge' && (!Number.isSafeInteger(ts) || ts <= start || ts > end)) throw invalid(`${where}的 observedAt 须在窗口 (start, end] 里`);
      entry = line(metric.name, labels, item.value, ts, who);
    }
    const key = sampleKey(entry);
    if (pairs.has(key)) throw invalid(`${where}与前面的项是同一序列`);
    pairs.set(key, entry.values[0]);
  });
  return [...pairs].sort(([a], [b]) => (a < b ? -1 : 1));
}

export class Inbox {
  // journal：账本（journal.mjs）。local：{ machine, node }，本机记录发布、短 ID 分配之后才有。
  constructor({ journal, clock = realClock }) {
    Object.assign(this, { journal, clock });
    this.local = null;
  }

  // 只收本机、宿主认出插件的调用；好友、访客、设备与别台来的一律拒。生产方就是宿主给的插件 ID。
  identify(caller) {
    if (!this.local) throw new ObserveError('service_unavailable', 'observe 还没认出本机，稍后再报', { retryAfterMs: 5_000 });
    if (caller?.friend || caller?.delegatedFriend) throw new ObserveError('forbidden', '好友不能向 observe 上报');
    if (caller?.principal && caller.principal.owner !== true) throw new ObserveError('forbidden', '访客引起的调用不能向 observe 上报');
    if (caller?.machine !== this.local.machine) throw new ObserveError('forbidden', 'observe 只收本机的上报');
    if (caller?.device) throw new ObserveError('forbidden', '设备上的页面不能向 observe 上报');
    if (typeof caller?.plugin !== 'string' || !caller.plugin) throw new ObserveError('forbidden', 'observe 只收插件的上报：宿主没有认出调用方插件');
    return caller.plugin;
  }

  async report(input, caller) {
    const { health } = this.journal;
    try {
      const producer = this.identify(caller), { node } = this.local;
      if (!isObject(input)) throw invalid('报文须是对象');
      keysOnly(input, ['catalog', 'window', 'samples', 'manifest'], '报文');
      const catalog = parseCatalog(input.catalog);
      const window = parseWindow(input.window, catalog, this.clock.now());
      if (!Array.isArray(input.samples) || input.samples.length > LIMITS.samples) throw invalid(`samples 须是至多 ${LIMITS.samples} 项的数组`);
      const who = { producer, node }, parsed = { catalog, window, samples: input.samples };
      const manifest = input.manifest === undefined ? null : parseManifest(input.manifest, parsed, who);
      const { groups, rejected } = expand(parsed, who);
      const result = await this.journal.accept({ producer, node, catalog, ...window, samples: groups, rejected: rejected.length, manifest });
      const conflicts = result.conflicts.map(index => reject(index, 'conflict', '同一样本键已收过不同的值，保留先收的'));
      const all = [...result.manifestConflict ? [reject(null, 'manifest_conflict', '完整性清单与先收的不同，保留先收的')] : [],
        ...[...rejected, ...conflicts].sort((a, b) => a.index - b.index)];
      for (const { reason } of all) health.reject(reason);
      const { written, complete } = await this.journal.writeNow(result.record);
      return {
        state: written ? 'written' : 'accepted', replay: result.accepted === 0 && result.duplicates > 0,
        producer, node, window, complete,
        samples: { received: input.samples.length, accepted: result.accepted, duplicates: result.duplicates },
        rejected: all.slice(0, REJECTED_LISTED),
      };
    } catch (error) {
      if (error instanceof ObserveError) health.reject(error.reason ?? error.code);
      throw error;
    }
  }
}
