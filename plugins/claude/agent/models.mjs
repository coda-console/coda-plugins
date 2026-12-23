// Claude's settings as ACP config options. A model is named by the concrete ID it runs as, never by an alias: each row the
// SDK lists is its resolved wire ID with the context variant it selects (`[1m]`), or its own value when it resolves to
// none, and rows that come to the same ID are one model. What the row is called is kept, the ID beside it when the name
// does not say it.
// The models the plugin comes with, made for the Claude Code of its SDK (scripts/generate-model-catalog.mjs).
import catalog from './catalog.json' with { type: 'json' };

export const MODES = [['default', '人工审批', '审批'], ['acceptEdits', '自动接受编辑', '接受编辑'], ['plan', '规划', '规划'],
  ['dontAsk', '未预先允许则拒绝', '拒绝未授权'], ['auto', '自动审批', '自动审批'], ['bypassPermissions', '跳过所有审批', '跳过审批']]
  .map(([id, name, shortName]) => ({ id, name, shortName }));

export function claudeModels(rows = []) {
  const models = new Map();
  for (const row of rows) {
    if (typeof row?.value !== 'string' || !row.value) continue;
    const variant = row.value.match(/\[[^\]]+\]$/)?.[0] ?? '', resolved = row.resolvedModel?.trim();
    const id = resolved ? resolved + (resolved.endsWith(variant) ? '' : variant) : row.value;
    const label = row.displayName || row.value, name = label.includes(id) ? label : `${label} (${id})`;
    const short = label.replace(/^Claude\s+/i, '').replace(/\s*\(1m context\)/i, ' [1m]');
    const shortName = variant && !short.toLowerCase().includes(variant.toLowerCase()) ? `${short} ${variant}` : short;
    const known = models.get(id);
    // The SDK's `default` row is the model it would pick: the row naming that model says what it is.
    if (!known) models.set(id, { id, name, shortName, efforts: row.supportedEffortLevels ?? [], from: row.value });
    else if (known.from === 'default') Object.assign(known, { name, shortName, from: row.value });
  }
  const result = [...models.values()];
  const counts = new Map();
  for (const model of result) counts.set(model.shortName, (counts.get(model.shortName) ?? 0) + 1);
  for (const model of result) if (counts.get(model.shortName) > 1) model.shortName = model.name;
  return result;
}

const known = new Map(catalog.models.map(model => [model.id, model]));
const baseModel = id => id.replace(/\[[^\]]+\]$/, '');
export const inCatalog = id => known.has(baseModel(id));
// Whether this environment has Claude Code ask an API other than Anthropic's.
export const otherApi = (env = {}) => !!env.ANTHROPIC_BASE_URL && URL.parse(env.ANTHROPIC_BASE_URL)?.hostname !== 'api.anthropic.com';

// Claude Code's `rows` (SDK ModelInfo), and after them the catalog's models of the families they are of (README「模型名单」);
// the rows themselves are named with their version (the default's row is left to claudeModels, which names it by the row of
// its model). Null where Claude Code's list stands as it is: none of its models is in the catalog, or it is the account's own,
// whole already (the default's model is then labelled with its version, as Claude Code's default list does not).
export function catalogRows(rows) {
  const resolved = row => baseModel(row.resolvedModel ?? row.value ?? '');
  const long = row => row.displayName?.match(/\s*\(1m context\)/i)?.[0] ?? '';
  const preferred = rows.find(row => row.value === 'default')?.resolvedModel;
  if (preferred && rows.some(row => row.value !== 'default' && resolved(row) === baseModel(preferred)
    && /\d/.test(row.displayName?.replace(long(row), '')))) return null;
  const families = new Set(rows.map(row => known.get(resolved(row))?.family).filter(Boolean));
  if (!families.size) return null;
  return [...rows.map(row => {
    const model = row.value !== 'default' && known.get(resolved(row));
    return model ? { ...row, displayName: model.name + long(row) } : row;
  }), ...catalog.models.filter(({ family }) => families.has(family))
    .map(({ id, name, efforts }) => ({ value: id, resolvedModel: id, displayName: name, supportedEffortLevels: efforts }))];
}

// The model a native init reports: one of the list, keeping the context variant chosen when its base is the one reported.
export function reportedModel(models, current, model) {
  if (typeof model !== 'string' || !model) return current;
  if (current === model || current?.replace(/\[[^\]]+\]$/, '') === model) return current;
  return models.find(m => m.id === model)?.id ?? model;
}

const choice = c => ({ value: c.id, name: c.name,
  ...(c._meta || c.shortName ? { _meta: { ...c._meta, coda: { ...c._meta?.coda, ...(c.shortName ? { shortName: c.shortName } : {}) } } } : {}) });
const select = (id, name, category, currentValue, choices) => ({ id, name, category, type: 'select', currentValue, options: choices.map(choice) });
// The models, grouped by where they come from once a model service's are among them (ACP's select groups, Coda's
// docs/agent-protocol.md「模型的分组」): Claude's own, then each service's, under its title. Claude's alone are one plain list.
function modelSelect(currentValue, models) {
  if (!models.some(model => model.service)) return select('model', '模型', 'model', currentValue, models);
  const groups = [{ group: 'claude', name: 'Claude', options: [] }];
  for (const model of models) {
    const id = model.service ?? 'claude';
    let group = groups.find(g => g.group === id);
    if (!group) groups.push(group = { group: id, name: model.group || id, options: [] });
    group.options.push(choice(model));
  }
  return { id: 'model', name: '模型', category: 'model', type: 'select', currentValue, options: groups.filter(g => g.options.length) };
}
// The effort that leaves it to the model, marked as the agent's own default (docs/agent-protocol.md): what Coda goes back to
// when the session's effort is taken off.
export const MODEL_EFFORT = 'default';
// `current`: { mode, model, effort, ultracode }. An effort not chosen is null: the model's own default. Ultracode is null
// where the model cannot run it. `modes`: those the session can take.
export function configOptions(models, current, modes = MODES) {
  const efforts = models.find(m => m.id === current.model)?.efforts ?? [];
  return [select('mode', '审批模式', 'mode', current.mode, modes), modelSelect(current.model, models),
    ...(efforts.length ? [select('effort', '推理强度', 'thought_level', efforts.includes(current.effort) ? current.effort : MODEL_EFFORT,
      [{ id: MODEL_EFFORT, name: '模型默认', _meta: { coda: { default: true } } }, ...efforts.map(id => ({ id, name: id }))])] : []),
    ...(current.ultracode !== null ? [{ id: 'ultracode', name: 'Ultracode', description: '每个任务都用工作流派多个子 Agent 完成，用量明显更大',
      category: 'model_config', type: 'boolean', currentValue: current.ultracode }] : [])];
}
