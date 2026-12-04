// 型号行上显示的短名：只改显示，分组、计价、展开状态仍按完整型号名；展开的明细里写完整型号名。
// 去掉厂商路径前缀（`anthropic/…`）和日期后缀（`-20261015`、`@20261015`、`-2026-10-15`），Claude 系列写成官方短名（`claude-opus-5-5` → `Opus 5.5`，
// 旧写法 `claude-3-5-sonnet` → `Sonnet 3.5`）；Kimi K3.1 Pro 保留品牌，其余型号去掉前缀和日期后原样显示。
import { KIMI_K31_PRO } from '../lib/usage.mjs';

const DATE_SUFFIX = /(?:[-@]\d{8}|-\d{4}-\d{2}-\d{2})$/;
const CLAUDE = /^claude-([a-z]+)-(\d+)(?:[-.](\d+))?$/;
const CLAUDE_LEGACY = /^claude-(\d+)(?:[-.](\d+))?-([a-z]+)$/;
const family = (name, major, minor) => `${name[0].toUpperCase()}${name.slice(1)} ${minor === undefined ? major : `${major}.${minor}`}`;

export function shortModel(model) {
  if (typeof model !== 'string' || model.includes('://')) return model;
  if (model === KIMI_K31_PRO) return 'Kimi K3.1 Pro';
  const bare = model.slice(model.lastIndexOf('/') + 1).replace(DATE_SUFFIX, '') || model;
  let m = CLAUDE.exec(bare);
  if (m) return family(m[1], m[2], m[3]);
  m = CLAUDE_LEGACY.exec(bare);
  if (m) return family(m[3], m[1], m[2]);
  return bare;
}
