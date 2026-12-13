import { createHash } from 'node:crypto';

export const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const integer = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
const shape = (obj, ...keys) => obj && Object.getPrototypeOf(obj) === Object.prototype &&
  Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key));

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item)).digest('hex');
}

const actions = ['navigate', 'observe', 'click', 'input', 'select', 'scroll', 'wait', 'extract', 'preview'];
const results = new Map([['observe', 'elements'], ['extract', 'text'], ['preview', 'preview']]);
const subset = (items, allowed) => Array.isArray(items) && items.length <= allowed.length &&
  new Set(items).size === items.length && items.every(item => allowed.includes(item));

function site(value) {
  if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
      url.href === value) return url.origin;
}

export function validScope(scope, now) {
  return shape(scope, 'device', 'browser', 'profile', 'page', 'sites', 'actions', 'returns', 'expiresAt') &&
    [scope.device, scope.browser, scope.profile, scope.page].every(id) &&
    Array.isArray(scope.sites) && scope.sites.length > 0 && scope.sites.length <= 8 &&
    scope.sites.every(s => typeof s === 'string' && s.length <= 256 && site(s + '/') === s) &&
    subset(scope.actions, actions) && scope.actions.length > 0 && subset(scope.returns, [...results.values()]) &&
    integer(scope.expiresAt, now + 3600000) && scope.expiresAt > now;
}

export function validStep(step, scope) {
  if (!shape(step, 'id', 'version', 'document', 'snapshot', 'action') ||
      !id(step.id) || !id(step.document) || !integer(step.version, Number.MAX_SAFE_INTEGER) ||
      !integer(step.snapshot, Number.MAX_SAFE_INTEGER)) return false;
  const a = step.action;
  if (!scope.actions.includes(a?.kind) || (results.has(a.kind) && !scope.returns.includes(results.get(a.kind)))) return false;
  switch (a.kind) {
    case 'navigate': return shape(a, 'kind', 'url') && scope.sites.includes(site(a.url));
    case 'observe': case 'preview': return shape(a, 'kind');
    case 'click': case 'extract': return shape(a, 'kind', 'ref') && id(a.ref);
    case 'input': return shape(a, 'kind', 'ref', 'text') && id(a.ref) &&
      typeof a.text === 'string' && a.text.length <= 256 && !/[\p{C}]/u.test(a.text);
    case 'select': return shape(a, 'kind', 'ref', 'option') && id(a.ref) && id(a.option);
    case 'scroll': return shape(a, 'kind', 'dy') && typeof a.dy === 'number' && integer(Math.abs(a.dy), 2000);
    case 'wait': return shape(a, 'kind', 'ms') && integer(a.ms, 10000);
  }
}

// Only acknowledge metadata. The provider never accepts a page payload through this path.
const byteLimits = { elements: 32768, text: 65536, preview: 262144 };
export function validReceipt(receipt, kind) {
  if (shape(receipt, 'outcome') && receipt.outcome === 'failed') return true;
  const result = results.get(kind);
  if (!result) return shape(receipt, 'outcome') && receipt.outcome === 'ok';
  return shape(receipt, 'outcome', 'result', 'bytes', 'sha256') && receipt.outcome === 'ok' &&
    receipt.result === result && integer(receipt.bytes, byteLimits[result]) &&
    typeof receipt.sha256 === 'string' && /^[a-f0-9]{64}$/.test(receipt.sha256);
}
