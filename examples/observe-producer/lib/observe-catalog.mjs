// 指标目录的纯校验：observe 的收件（lib/inbox.mjs）与生产方辅助库（observe-producer.mjs）共用这一份，
// 辅助库在声明时拒绝的目录和收件拒收的目录因此完全一致。随辅助库一起复制到别的生产方，scripts/check-plugins.mjs 的 COPIES 逐字核对，改一份要同步全部副本。
// 目录：{ version, from, metrics: [{ name, type, unit, help, labels?: { 键: [枚举值] }, buckets? }] }。

export class CatalogError extends Error {}

const NAME = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/, LABEL = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const RESERVED_LABELS = new Set(['producer', 'node', 'le']);
const LIMITS = { metrics: 500, labels: 16, values: 1000, valueChars: 128, buckets: 64, text: 512 };
const TYPES = new Set(['counter', 'gauge', 'histogram']);

const invalid = message => new CatalogError(message);
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const keysOnly = (value, allowed, where) => {
  const extra = Object.keys(value).filter(key => !allowed.includes(key));
  if (extra.length) throw invalid(`${where}有未定义的字段 ${extra.join('、')}`);
};
export const integer = (value, where, min = 0) => {
  if (!Number.isSafeInteger(value) || value < min) throw invalid(`${where}须是不小于 ${min} 的整数`);
  return value;
};
const text = (value, where, max = LIMITS.text) => {
  if (typeof value !== 'string' || value.length > max) throw invalid(`${where}须是不超过 ${max} 个字符的文本`);
  return value;
};

// 一条样本或清单项的标签对照目录里的指标：键须恰好是声明的（只认自有键，constructor 这类原型链上的名字不算声明过），
// 值须是文本且在枚举里。不合规回 { reason, message }，合规回 null。
export function labelProblem(metric, given) {
  const undeclared = Object.keys(given).filter(key => !Object.hasOwn(metric.labels, key));
  if (undeclared.length) return { reason: 'label_key', message: `指标 ${metric.name} 没有声明标签 ${undeclared.join('、')}` };
  for (const key of Object.keys(metric.labels)) {
    if (!Object.hasOwn(given, key)) return { reason: 'label_missing', message: `缺标签 ${key}` };
    if (typeof given[key] !== 'string' || !metric.labels[key].includes(given[key])) return { reason: 'label_value', message: `标签 ${key} 的值不在声明的枚举里` };
  }
  return null;
}

// 校验并规范化：指标按名排序、枚举值排序。不合规抛 CatalogError。
export function normalizeCatalog(catalog) {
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
  return { version, from, metrics: sorted, byName: metrics };
}
