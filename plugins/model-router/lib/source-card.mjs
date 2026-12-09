// save-source 确认卡的纯函数：入参解析、与持有机已有配置的局部合并、卡片字段构造、用户在卡片上微调后的回填。
// 不碰 Coda 与文件系统；校验不过一律抛 TypeError（消息不含 API Key）。
import { AUTH_MODES, ID, PROTOCOLS, authOf, normalizeSource } from './protocols.mjs';

export const PROTOCOL_NAMES = {
  'openai-completions': 'OpenAI Chat', 'openai-responses': 'OpenAI Responses', 'anthropic-messages': 'Anthropic Messages',
  'google-gemini': 'Google Gemini', decisions: 'OpenRouter Decisions', 'system-one': 'vLLM-SR System One',
};
// 卡片字段的上限（与 @coda-console/protocol 的 workflow/fields.json 对齐）。
const CARD = { reason: 200, baseUrl: 2000, models: 4000, extras: 16384, dir: 80 };
const BEYOND = '请在管理页配置';
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = text => { throw new TypeError(text); };

const str = (raw, key) => {
  const value = raw[key] ?? '';
  return typeof value === 'string' ? value.trim() : fail(`${key} 须为字符串`);
};
const flag = (raw, key) => {
  const value = raw[key] ?? false;
  return typeof value === 'boolean' ? value : fail(`${key} 须为布尔`);
};
// 空串是「没传」（undefined）；否则须是合法 JSON，且是数组或对象。
function jsonOf(raw, key, array) {
  const text = str(raw, key);
  if (!text) return undefined;
  let value;
  try { value = JSON.parse(text); } catch { fail(`${key} 须为合法的 JSON ${array ? '数组' : '对象'}`); }
  if (array ? !Array.isArray(value) : !isObject(value)) fail(`${key} 须为 JSON ${array ? '数组' : '对象'}`);
  return value;
}

// 型号文本：JSON 字符串数组，或逗号、换行分隔；空是 []。
export function parseModels(text) {
  const body = String(text ?? '').trim();
  if (!body) return [];
  if (!body.startsWith('[')) return body.split(/[,\r\n]+/).map(item => item.trim()).filter(Boolean);
  let list;
  try { list = JSON.parse(body); } catch { fail('models 以 [ 开头时须为合法的 JSON 字符串数组'); }
  if (!Array.isArray(list) || list.some(item => typeof item !== 'string')) fail('models 须为字符串数组');
  return list.map(item => item.trim()).filter(Boolean);
}

// 工作流入参（PAYLOAD）→ 规整后的输入；没传的可选项是 undefined（新建取默认，更新保留原值）。
export function parseInput(raw) {
  if (!isObject(raw)) fail('入参须为对象');
  const id = str(raw, 'id');
  if (!ID.test(id)) fail('id 须为 1–64 个字母、数字、- 或 _');
  const reason = str(raw, 'reason').replace(/\s+/g, ' ');
  if (!reason) fail('reason 不能为空：用一句话写明为什么要配置这个来源');
  if (reason.length > CARD.reason) fail(`reason 至多 ${CARD.reason} 个字符`);
  const text = key => str(raw, key) || undefined;
  const authMode = text('authMode');
  if (authMode !== undefined && !AUTH_MODES.includes(authMode)) fail(`authMode 须为 ${AUTH_MODES.join('、')} 之一`);
  const enabled = text('enabled')?.toLowerCase();
  if (enabled !== undefined && enabled !== 'true' && enabled !== 'false') fail('enabled 须为空、true 或 false');
  return {
    id, reason, holder: str(raw, 'holder'), name: text('name'), protocol: text('protocol'), baseUrl: text('baseUrl'), authMode, authHeader: text('authHeader'),
    models: text('models') === undefined ? undefined : parseModels(raw.models), capabilities: jsonOf(raw, 'capabilities', true),
    headers: jsonOf(raw, 'headers', false), extraBody: jsonOf(raw, 'extraBody', false), enabled: enabled === undefined ? undefined : enabled === 'true',
    clearApiKey: flag(raw, 'clearApiKey'), createOnly: flag(raw, 'createOnly'),
  };
}

// 已有配置（更新）或空（新建）与入参合并成待校验的配置：没传的保留原值；authMode 离开 header 时旧 authHeader 一并清掉；协议变了而没传能力就取新协议的默认能力。
export function mergeSource(existing, input) {
  const pick = key => input[key] ?? existing?.[key];
  const authMode = input.authMode ?? existing?.authMode ?? 'default';
  const authHeader = authMode === 'header' ? input.authHeader ?? (existing?.authMode === 'header' ? existing.authHeader : undefined) : input.authHeader;
  const protocolChanged = existing && input.protocol !== undefined && input.protocol !== existing.protocol;
  return {
    id: input.id, name: pick('name'), protocol: pick('protocol'), baseUrl: pick('baseUrl'), authMode, authHeader, models: pick('models') ?? [],
    headers: pick('headers') ?? {}, extraBody: pick('extraBody') ?? {}, capabilities: input.capabilities ?? (protocolChanged ? undefined : existing?.capabilities),
    enabled: input.enabled ?? existing?.enabled ?? true,
  };
}

const inline = (value, max = 80) => `\`${String(value).replace(/[\r\n`]+/g, ' ').slice(0, max)}\``;
const change = (before, after) => before === after ? after : `${before} → ${after}`;
const authText = source => {
  const auth = authOf(source), by = source.authMode === 'default' ? '默认' : '指定';
  if (auth.kind === 'none') return '免鉴权（不带任何凭据）';
  return `${by}：${auth.kind === 'bearer' ? 'Authorization: Bearer' : `自定义头 ${inline(auth.header)}`}`;
};

// 确认卡的 summary：持有机、操作、标识、协议、鉴权、能力与启用状态；更新时有变化的标 旧 → 新。
function summaryOf({ merged, existing, holder, clearApiKey }) {
  const old = existing ?? merged, where = holder.local ? '本机' : '远端';
  const lines = [
    `- **持有机**：${inline(holder.name)}（${where}，机器 ID ${inline(holder.machine, 100)}）`,
    `- **操作**：${existing ? `更新来源（当前 v${existing.configRevision}，${existing.keySet ? '已配置' : '未配置'} API Key）` : '新建来源'}`,
    `- **标识 id**：${inline(merged.id)}`,
    `- **协议**：${change(`${PROTOCOL_NAMES[old.protocol]}（${old.protocol}）`, `${PROTOCOL_NAMES[merged.protocol]}（${merged.protocol}）`)}`,
    `- **鉴权**：${change(authText(old), authText(merged))}${clearApiKey ? '；**本次将清除现有 API Key**' : ''}`,
    `- **能力**：${change(old.capabilities.join('、'), merged.capabilities.join('、'))}`,
    `- **状态**：${change(old.enabled ? '启用' : '停用', merged.enabled ? '启用' : '停用')}`,
  ];
  return lines.join('\n');
}

const keyLabel = (existing, enabled) => !existing
  ? (enabled ? 'API Key' : 'API Key（可选，留空先存为未就绪）')
  : (existing.keySet ? 'API Key（留空保留现有 Key）' : 'API Key（当前未配，留空保持未就绪）');

// 一次校验并构造确认卡。found 是 source-get 的回答 { holder, source, clashId }；runId 用来给密文临时目录命名（save-source-<runId>，与 takeApiKey 的校验对齐）。
// 返回 { title, reason, askKey, fields, plan }。
export function planCard(input, found, runId) {
  const { holder, source: existing, clashId } = found;
  if (clashId !== null) fail(`id 与持有机上已有的 ${clashId} 只差大小写，请改用 ${clashId} 或换一个 id`);
  if (input.createOnly && existing !== null) fail(`持有机 ${holder.name} 上已有来源 ${input.id}，而 createOnly 要求只新建`);
  if (input.clearApiKey && existing === null) fail('clearApiKey 仅用于更新已有来源；新建来源还没有 Key 可清');
  const isNew = existing === null;
  if (isNew) {
    const missing = ['name', 'protocol', 'baseUrl'].filter(key => input[key] === undefined);
    if (missing.length) fail(`新建来源须提供 ${missing.join('、')}`);
  }
  const { source: merged, problem } = normalizeSource(mergeSource(existing, input));
  if (problem) fail(problem);
  if (/[\r\n]/.test(merged.name)) fail(`名称含换行，确认卡无法展示，${BEYOND}`);
  if (merged.baseUrl.length > CARD.baseUrl || /[\r\n]/.test(merged.baseUrl)) fail(`baseUrl 超过 ${CARD.baseUrl} 个字符或含换行，确认卡无法展示，${BEYOND}`);
  // 型号名含逗号、换行或首项以 [ 开头时，逗号换行的文本回不来：用 JSON 数组回显（parseModels 认 [ 开头的 JSON）。
  const modelsText = !merged.models.length ? '' : merged.models.some(model => /[,\r\n]/.test(model)) || merged.models[0].startsWith('[') ? JSON.stringify(merged.models) : merged.models.join('\n');
  if (modelsText.length > CARD.models) fail(`静态型号超过 ${CARD.models} 个字符，确认卡无法展示，${BEYOND}`);
  const extras = { ...(Object.keys(merged.headers).length ? { headers: merged.headers } : {}), ...(Object.keys(merged.extraBody).length ? { extraBody: merged.extraBody } : {}) };
  let extrasText = Object.keys(extras).length ? JSON.stringify(extras, null, 2) : '';
  if (extrasText.length > CARD.extras) extrasText = JSON.stringify(extras);
  if (extrasText.length > CARD.extras) fail(`额外请求头与请求体超过 ${CARD.extras} 个字符，确认卡无法完整展示，${BEYOND}`);

  const askKey = merged.authMode !== 'none' && !input.clearApiKey;
  const dir = `save-source-${runId.replace(/[^A-Za-z0-9._-]/g, '-')}`.slice(0, CARD.dir);
  const fields = [
    { type: 'markdown', id: 'summary', text: summaryOf({ merged, existing, holder, clearApiKey: input.clearApiKey }) },
    ...(extrasText ? [{ type: 'code', id: 'extras', label: '额外请求头与请求体', text: extrasText }] : []),
    { type: 'text', id: 'name', label: '名称', required: true, maxLength: 100, default: merged.name },
    { type: 'text', id: 'baseUrl', label: '接口地址 baseUrl', required: true, maxLength: CARD.baseUrl, default: merged.baseUrl },
    { type: 'text', id: 'models', label: '静态型号（逗号或换行分隔，留空自动发现）', required: false, multiline: true, maxLength: CARD.models, ...(modelsText ? { default: modelsText } : {}) },
    ...(askKey ? [{ type: 'secret', id: 'apiKey', label: keyLabel(existing, merged.enabled), required: isNew && merged.enabled, masked: true, autofill: 'password', keep: 'session', maxLength: 4096, dir }] : []),
    { type: 'text', id: 'note', label: '拒绝理由', required: false, maxLength: 2000 },
  ];
  return {
    title: `${isNew ? '新建' : '更新'}模型来源 ${input.id}`, reason: input.reason, askKey, fields,
    plan: { holder: holder.machine, holderName: holder.name, isNew, createOnly: isNew, ...(isNew ? {} : { expectedRevision: existing.configRevision }), clearApiKey: input.clearApiKey, source: merged },
  };
}

// 用户在卡片上微调的 name、baseUrl、models 回填到 plan.source 并重新完整校验，返回规整后的配置。
export function applyCard(plan, values) {
  if (!isObject(plan) || !isObject(plan.source)) fail('plan 不合规');
  const card = isObject(values) ? values : {};
  const { source, problem } = normalizeSource({ ...plan.source, name: card.name ?? '', baseUrl: card.baseUrl ?? '', models: parseModels(card.models) });
  if (problem) fail(problem);
  return source;
}
