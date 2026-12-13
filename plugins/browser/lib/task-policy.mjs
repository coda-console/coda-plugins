import { createHash } from 'node:crypto';

export const grantTTL = 300_000;
export const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const integer = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
export const shape = (obj, ...keys) => obj && Object.getPrototypeOf(obj) === Object.prototype &&
  Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key));

export function canonical(value) {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item);
}

export function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

const actions = ['navigate', 'observe', 'click', 'input', 'select', 'scroll', 'wait', 'extract', 'preview'];
const formats = ['text', 'selection', 'links', 'controls', 'table'];
export function resultOf(action) {
  if (action.kind === 'observe') return 'elements';
  if (action.kind === 'extract') return action.format ?? 'text';
  if (action.kind === 'preview') return 'preview';
}
const subset = (items, allowed) => Array.isArray(items) && items.length <= allowed.length &&
  new Set(items).size === items.length && items.every(item => allowed.includes(item));

export function site(value) {
  if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol === 'https:' && !url.username && !url.password && !/[?#]/.test(value) &&
      url.href === value) return url.origin;
}

export const isDigest = value => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
export const validSeries = series => shape(series, 'dataset', 'query', 'revision', 'pageCount') &&
  [series.dataset, series.query, series.revision].every(isDigest) && integer(series.pageCount, 128);

export function validScope(scope, now) {
  const workbook = scope?.workbook;
  return shape(scope, 'device', 'browser', 'profile', 'page', 'sites', 'actions', 'returns', 'expiresAt', ...(workbook ? ['workbook'] : [])) &&
    [scope.device, scope.browser, scope.profile, scope.page].every(id) &&
    Array.isArray(scope.sites) && scope.sites.length > 0 && scope.sites.length <= 8 &&
    scope.sites.every(s => typeof s === 'string' && s.length <= 256 && site(s + '/') === s) &&
    subset(scope.actions, actions) && scope.actions.length > 0 && subset(scope.returns, ['elements', 'preview', ...formats]) &&
    (workbook === undefined || (validSeries(workbook) && scope.actions.includes('extract') && scope.returns.includes('table'))) &&
    integer(scope.expiresAt, now + grantTTL) && scope.expiresAt > now;
}

export function validStep(step, scope) {
  if (!shape(step, 'id', 'version', 'document', 'snapshot', 'action') ||
      !id(step.id) || !id(step.document) || !integer(step.version, Number.MAX_SAFE_INTEGER) ||
      !integer(step.snapshot, Number.MAX_SAFE_INTEGER)) return false;
  const a = step.action;
  if (!scope.actions.includes(a?.kind)) return false;
  const result = resultOf(a);
  if (result && !scope.returns.includes(result)) return false;
  switch (a.kind) {
    case 'navigate': return shape(a, 'kind', 'url') && scope.sites.includes(site(a.url));
    case 'observe': case 'preview': return shape(a, 'kind');
    case 'extract': return id(a.ref) && (shape(a, 'kind', 'ref') ||
      (shape(a, 'kind', 'ref', 'format') && formats.includes(a.format)) ||
      (shape(a, 'kind', 'ref', 'format', 'page') && a.format === 'table' && integer(a.page, 128)));
    case 'click': return shape(a, 'kind', 'ref') && id(a.ref);
    case 'input': return shape(a, 'kind', 'ref', 'text') && id(a.ref) &&
      typeof a.text === 'string' && a.text.length <= 256 && !/[\p{C}]/u.test(a.text);
    case 'select': return shape(a, 'kind', 'ref', 'option') && id(a.ref) && id(a.option);
    case 'scroll': return shape(a, 'kind', 'dy') && typeof a.dy === 'number' && integer(Math.abs(a.dy), 2000);
    case 'wait': return shape(a, 'kind', 'ms') && integer(a.ms, 10000);
  }
}

// Only acknowledge metadata. The provider never accepts a page payload through this path.
const byteLimits = { elements: 32768, text: 65536, selection: 65536, links: 65536, controls: 65536, table: 65536, preview: 262144 };
export function validReceipt(receipt, result) {
  if (shape(receipt, 'outcome') && receipt.outcome === 'failed') return true;
  if (!result) return shape(receipt, 'outcome') && receipt.outcome === 'ok';
  return shape(receipt, 'outcome', 'result', 'bytes', 'sha256') && receipt.outcome === 'ok' &&
    receipt.result === result && integer(receipt.bytes, byteLimits[result]) &&
    typeof receipt.sha256 === 'string' && /^[a-f0-9]{64}$/.test(receipt.sha256);
}
