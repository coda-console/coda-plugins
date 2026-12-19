import { canonical, digest, id, resultOf, shape, site, validSeries } from './task-policy.mjs';
import { validateTablePage } from './table-workbook.mjs';

const text = (s, max) => typeof s === 'string' && s.length <= max && s.isWellFormed() &&
  !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(s);

function list(data, item) {
  return Array.isArray(data) && data.length > 0 && data.length <= 256 &&
    data.every(entry => id(entry?.ref) && text(entry.label, 256) && item(entry)) &&
    new Set(data.map(entry => entry.ref)).size === data.length;
}

function validData(action, result, state, data) {
  switch (result) {
    case 'text': case 'selection': return text(data, 32767) && data.length > 0;
    case 'links': return list(data, e => shape(e, 'ref', 'label', 'url') && site(e.url));
    case 'elements': case 'controls': return list(data, e => shape(e, 'ref', 'label', 'role', 'disabled') &&
      typeof e.disabled === 'boolean' && (['button', 'search', 'select', 'option', 'checkbox'].includes(e.role) ||
        (result === 'elements' && ['link', 'text', 'selection', 'table'].includes(e.role))));
    case 'table':
      try { validateTablePage(data); } catch { return false; }
      return data.tableId === action.ref && data.page === (action.page ?? 1) &&
        data.truncated === (state === 'truncated') && data.rows.length > 0;
    case 'preview': {
      if (state !== 'complete' || !shape(data, 'width', 'height', 'rgb')) return false;
      const { width, height, rgb } = data;
      return [width, height].every(n => Number.isInteger(n) && n > 0 && n <= 512) &&
        typeof rgb === 'string' && rgb.length === width * height * 4 && /^[A-Za-z0-9+/]+$/.test(rgb);
    }
  }
}

// The series is part of the signed content and its receipt digest.
export function accepts(action, receipt, content, workbook) {
  const result = resultOf(action);
  if (!result || receipt.outcome === 'failed') return content === undefined;
  const state = content?.state;
  const exporting = workbook && result === 'table';
  if (['redacted', 'empty', 'notGranted', 'stale'].includes(state)) {
    if (!shape(content, 'state')) return false;
  } else if (!['complete', 'truncated'].includes(state) || !shape(content, 'state', 'data', ...(exporting ? ['series'] : [])) ||
      (exporting && !validSeries(content.series)) ||
      !validData(action, result, state, content.data)) return false;
  return receipt.bytes <= 60 * 1024 && receipt.bytes === Buffer.byteLength(canonical(content)) &&
    receipt.sha256 === digest(content);
}
