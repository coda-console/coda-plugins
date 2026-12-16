// 路由策略快照：形状、校验与全序比较。纯函数，不碰 Coda，也不用 node:*（管理页在 WebView 里直接 import 它）。
//   { version: { generation, editor }, groups: { <组名>: { canonicalModel?, paidFallback, apis: { <api>: { tiers: [{ name, cost, preferLocal?, members: [{ leafId, model, pool?, enabled }] }] } } } },
//     gemini?: { defaultGroup: <组名> | null, models: { <Gemini 型号名>: <组名> } } }

export const POLICY = 'model-router/policy@1';
export const MODELS = 'model-router/models@1';
export const APIS = ['openai-completions', 'openai-responses', 'anthropic-messages'];
// Gemini 格式服务的接口名：请求按型号名映射到逻辑组，经组的 openai-completions 路由。
export const GEMINI_API = 'gemini-generate';
// Gemini 服务的输入模态：生成入口拒绝 inlineData（见 gemini.mjs 的 sortParts），固定只收文字，不跟随映射组的视觉能力（型号条目与 revision 共用）。
export const GEMINI_INPUT_MODALITIES = Object.freeze(['text']);
// 策略里没写 gemini 时的映射：agy 常用的两个型号名与其余所有名字都到 DeepSeek 组。
export const DEFAULT_GEMINI = { defaultGroup: 'deepseek-v4.1-flash', models: { 'gemini-3.1-pro-preview': 'deepseek-v4.1-flash', 'gemini-3.1-flash-lite-preview': 'deepseek-v4.1-flash' } };
// 单条记录须小于 Coda 的 64 KiB（含状态与外壳）：快照序列化后留出余量。
export const LIMITS = { groups: 100, tiers: 8, members: 64, geminiModels: 100, text: 200, bytes: 56 * 1024 };
const GROUP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 已删除的一期好友分享叶子的 ID 格式（16 位十六进制）：仍按合法格式收下，让还含这类旧成员的策略快照照样合法、能同步；这类叶子不再出现，成员一律按叶子缺席跳过。
const FRIEND_LEAF = /^[0-9a-f]{16}$/;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// 字符串须是良构的 UTF-16：孤立的代理码元在 JSON 里合法，却编不进 URL 与 HTTP 头。
const text = (value, max = LIMITS.text) => typeof value === 'string' && value.length > 0 && value.length <= max && value.isWellFormed();
const unknownKey = (object, allowed) => Object.keys(object).find(key => !allowed.includes(key));

export function validateVersion(version) {
  if (!isObject(version)) return 'version 须为对象';
  const stray = unknownKey(version, ['generation', 'editor']);
  if (stray) return `version 不认识 ${stray}`;
  if (!Number.isSafeInteger(version.generation) || version.generation < 1) return 'version.generation 须为正整数';
  if (!text(version.editor, 256)) return 'version.editor 须为非空字符串';
  return null;
}

function validateMember(member, where) {
  if (!isObject(member)) return `${where} 须为对象`;
  const stray = unknownKey(member, ['leafId', 'model', 'pool', 'enabled']);
  if (stray) return `${where} 不认识 ${stray}`;
  if (typeof member.leafId !== 'string' || !(UUID.test(member.leafId) || FRIEND_LEAF.test(member.leafId))) return `${where}.leafId 须为 UUID 或旧的好友分享叶子 ID`;
  // 旧好友成员的型号是 `<叶子 ID>/<上游原 ID>`：沿用旧版为这 17 个字符前缀另留的长度，含这类成员的快照才照样合法、能同步（路由时按叶子缺席跳过）。
  if (!text(member.model, LIMITS.text + (FRIEND_LEAF.test(member.leafId) ? member.leafId.length + 1 : 0))) return `${where}.model 须为非空字符串`;
  if (member.pool !== undefined && !text(member.pool)) return `${where}.pool 须为非空字符串`;
  if (typeof member.enabled !== 'boolean') return `${where}.enabled 须为布尔`;
  return null;
}

function validateTier(tier, where) {
  if (!isObject(tier)) return `${where} 须为对象`;
  const stray = unknownKey(tier, ['name', 'cost', 'preferLocal', 'members']);
  if (stray) return `${where} 不认识 ${stray}`;
  if (!text(tier.name)) return `${where}.name 须为非空字符串`;
  if (tier.cost !== 'free' && tier.cost !== 'paid') return `${where}.cost 须为 free 或 paid`;
  if (tier.preferLocal !== undefined && typeof tier.preferLocal !== 'boolean') return `${where}.preferLocal 须为布尔`;
  if (!Array.isArray(tier.members) || tier.members.length > LIMITS.members) return `${where}.members 须为至多 ${LIMITS.members} 项的数组`;
  for (const [index, member] of tier.members.entries()) {
    const problem = validateMember(member, `${where}.members[${index}]`);
    if (problem) return problem;
  }
  return null;
}

function validateGroup(group, where) {
  if (!isObject(group)) return `${where} 须为对象`;
  const stray = unknownKey(group, ['canonicalModel', 'paidFallback', 'apis']);
  if (stray) return `${where} 不认识 ${stray}`;
  if (group.canonicalModel !== undefined && !text(group.canonicalModel)) return `${where}.canonicalModel 须为非空字符串`;
  if (typeof group.paidFallback !== 'boolean') return `${where}.paidFallback 须为布尔`;
  if (!isObject(group.apis)) return `${where}.apis 须为对象`;
  for (const [api, config] of Object.entries(group.apis)) {
    if (!APIS.includes(api)) return `${where}.apis 不认识接口 ${api}`;
    if (!isObject(config) || unknownKey(config, ['tiers'])) return `${where}.apis.${api} 只能有 tiers`;
    if (!Array.isArray(config.tiers) || config.tiers.length > LIMITS.tiers) return `${where}.apis.${api}.tiers 须为至多 ${LIMITS.tiers} 项的数组`;
    for (const [index, tier] of config.tiers.entries()) {
      const problem = validateTier(tier, `${where}.apis.${api}.tiers[${index}]`);
      if (problem) return problem;
    }
  }
  return null;
}

export function validateGroups(groups) {
  if (!isObject(groups)) return 'groups 须为对象';
  const names = Object.keys(groups);
  if (names.length > LIMITS.groups) return `组至多 ${LIMITS.groups} 个`;
  for (const name of names) {
    if (!GROUP_NAME.test(name)) return `组名 ${JSON.stringify(name)} 不合规则（字母数字开头，只含字母数字与 . _ -，至多 128 个字符）`;
    if (name in Object.prototype || name === 'prototype') return `组名 ${name} 与对象原型上的名字重名，不能用`;
    const problem = validateGroup(groups[name], `groups.${name}`);
    if (problem) return problem;
  }
  return null;
}

// Gemini 型号名映射：只校验形状，指向的组不在或没配 openai-completions 时请求回 404。
export function validateGemini(gemini) {
  if (!isObject(gemini)) return 'gemini 须为对象';
  const stray = unknownKey(gemini, ['defaultGroup', 'models']);
  if (stray) return `gemini 不认识 ${stray}`;
  if (gemini.defaultGroup !== null && !(typeof gemini.defaultGroup === 'string' && GROUP_NAME.test(gemini.defaultGroup))) return 'gemini.defaultGroup 须为组名或 null';
  if (!isObject(gemini.models)) return 'gemini.models 须为对象';
  const names = Object.keys(gemini.models);
  if (names.length > LIMITS.geminiModels) return `gemini.models 至多 ${LIMITS.geminiModels} 项`;
  for (const name of names) {
    if (!GROUP_NAME.test(name)) return `gemini.models 的型号名 ${JSON.stringify(name)} 不合规则（字母数字开头，只含字母数字与 . _ -，至多 128 个字符）`;
    if (typeof gemini.models[name] !== 'string' || !GROUP_NAME.test(gemini.models[name])) return `gemini.models.${name} 须为组名`;
  }
  return null;
}

// 完整快照（含 version）；null 为合法。
export function validateSnapshot(snapshot) {
  if (!isObject(snapshot)) return '快照须为对象';
  const stray = unknownKey(snapshot, ['version', 'groups', 'gemini']);
  if (stray) return `快照不认识 ${stray}`;
  const problem = validateVersion(snapshot.version) ?? validateGroups(snapshot.groups) ?? (snapshot.gemini === undefined ? null : validateGemini(snapshot.gemini));
  if (problem) return problem;
  if (new TextEncoder().encode(JSON.stringify(snapshot)).length > LIMITS.bytes) return `快照序列化后超过 ${LIMITS.bytes} 字节`;
  return null;
}

// 全序：generation 大者胜，相同按 editor 字典序（大者胜）；null（还没有策略）最小。返回 -1、0、1。
export function compare(a, b) {
  if (!a || !b) return (a ? 1 : 0) - (b ? 1 : 0);
  if (a.generation !== b.generation) return a.generation > b.generation ? 1 : -1;
  return a.editor === b.editor ? 0 : a.editor > b.editor ? 1 : -1;
}

export const hasGroup = (snapshot, name) => Boolean(snapshot) && Object.hasOwn(snapshot.groups, name);
// 配了这个接口的组才对该接口可见。
export const hasApi = (snapshot, name, api) => hasGroup(snapshot, name) && Object.hasOwn(snapshot.groups[name].apis, api);
export const groupNames = (snapshot, api) => snapshot ? Object.keys(snapshot.groups).filter(name => hasApi(snapshot, name, api)).sort() : [];

export const isGeminiName = name => typeof name === 'string' && GROUP_NAME.test(name);
// Gemini 型号名 → 逻辑组名：单独配的优先，其余走 defaultGroup；映射到的组须配了 openai-completions，否则为 null。
export function geminiGroup(snapshot, name) {
  const { defaultGroup, models } = snapshot?.gemini ?? DEFAULT_GEMINI;
  const group = Object.hasOwn(models, name) ? models[name] : defaultGroup;
  return group !== null && hasApi(snapshot, group, 'openai-completions') ? group : null;
}
// 可映射的 Gemini 型号名（单独配了且组可用的），排序后连同目标组：[[型号名, 组名]]。
export const geminiNames = snapshot => Object.keys((snapshot?.gemini ?? DEFAULT_GEMINI).models).sort()
  .map(name => [name, geminiGroup(snapshot, name)]).filter(([, group]) => group !== null);

// 静态候选资格：该接口下可进入的 tier（付费 tier 只在 paidFallback 时进）里，未停用、叶子存在（`leafById`：id → 叶子）且接口匹配的成员，按 tier 顺序逐 tier 给出。
// 不含运行时状态（离线、冷却）与去重，由调用方自己处理。
export function* eligibleTiers(snapshot, name, api, leafById) {
  if (!hasApi(snapshot, name, api)) return;
  const group = snapshot.groups[name];
  for (const tier of group.apis[api].tiers) {
    if (tier.cost === 'paid' && group.paidFallback !== true) continue;
    const members = [];
    for (const member of tier.members) {
      const leaf = leafById.get(member.leafId);
      if (member.enabled !== false && leaf?.kind === api) members.push({ member, leaf });
    }
    yield { tier, members };
  }
}
