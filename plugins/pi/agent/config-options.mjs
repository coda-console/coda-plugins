import { createHash } from 'node:crypto';

// Model value encoding and the config options Coda shows for a session. Each select carries a
// `_meta.coda.default` choice (docs/agent-protocol.md 设置): Coda strips it from the visible list and
// switches back to it when the user picks「Pi 默认」, meaning "leave it to Pi's own default".

// Keep the complete local service prefix. Coda uses it to remove owner-only choices from
// guest catalogs, defaults and invitations. Never expose this provider under a Pi row alias.
export const WEB_CHAT = 'models/l-model-router-webchat-f4f7b58ffa';
export const WEB_MODEL = WEB_CHAT + '/gemini-web';
export const WEB_IDS = ['gemini-web', 'gemini-web-hydrogen', 'gemini-web-neon', 'gemini-web-carbon'];
export const isWebModel = value => typeof value === 'string' && value.startsWith(WEB_CHAT + '/');
const webLevels = { low: '低', medium: '中', high: '高' };
export const WEB_LEVELS = Object.keys(webLevels);

// 插件模块在状态目录登记「取当前本机网页入口」的地址。
export const WEB_ENTRY_FILE = 'webchat-entry';
// 入口里的持有机与本机网页服务部分；后面的随机段会随模型路由换。
export const webResource = url => new URL(url).pathname.split('/webchat/')[0];

// 指纹认绑定：资源加模型路由给出的来源绑定。旧版路由不给绑定时只能认整个入口路径。
export function webChoiceDigest(sessionId, url, model, level, binding) {
  return createHash('sha256').update(JSON.stringify([
    sessionId, binding ? [webResource(url), binding] : new URL(url).pathname, model, model === WEB_MODEL ? null : level,
  ])).digest('hex');
}

export function modelValue(model) {
  return `${model.provider}/${model.id}`;
}

export function parseModelValue(value) {
  if (isWebModel(value)) return { provider: WEB_CHAT, modelId: value.slice(WEB_CHAT.length + 1) };
  const slash = value.indexOf('/');
  if (slash < 0) return { provider: value, modelId: value };
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

export const DEFAULT_OPTION = { value: 'default', name: 'Pi 默认', _meta: { coda: { default: true } } };
export const isDefaultSentinel = value => value === DEFAULT_OPTION.value;

// Pi has no approval modes, but Coda keeps a session's agent, model and effort as a shortcut for the next new session
// only when it has a mode; without one every new Pi session starts with its effort unchosen. One fixed mode gives it one.
export const PI_MODE = 'pi';
export const MODE_OPTION = { id: 'mode', name: '工作模式', type: 'select', category: 'mode', currentValue: PI_MODE,
  options: [{ value: PI_MODE, name: '默认' }] };

export function buildConfigOptions(session) {
  const opts = [{ ...MODE_OPTION, options: MODE_OPTION.options.map(o => ({ ...o })) }];
  // The host only submits a choice when it differs from currentValue. Neither
  // an unconfirmed web default nor Pi's ordinary fallback is a user selection.
  const web = isWebModel(session.currentModelValue);
  const unselected = session.webPending === 'unselected' || (session.webPending === 'invalid' && !web);
  // Model select
  if (session.models.length > 0 && session.currentModelValue) {
    const options = [
      ...(unselected || session.defaultModelValue ? [{ ...DEFAULT_OPTION }] : []),
      ...session.models.map(m => ({
        value: modelValue(m),
        name: m.name || m.id,
      })),
    ];
    // Coda matches currentValue against the options it knows; if Pi is on a model no longer listed,
    // append it under its own name rather than misreporting it as a listed choice.
    if (!options.some(o => o.value === session.currentModelValue)) {
      options.push({ value: session.currentModelValue, name: session.currentModelValue });
    }
    opts.push({
      id: 'model',
      name: '模型',
      type: 'select',
      category: 'model',
      currentValue: unselected ? DEFAULT_OPTION.value : session.currentModelValue,
      options,
    });
  }
  // Thinking level select (only if model supports reasoning)
  const levels = web ? WEB_LEVELS.filter(id => session.thinkingLevels.includes(id)) : session.thinkingLevels;
  // A stale RPC result must not invent a slider position or an extra strength.
  const showLevels = web ? session.currentModelValue !== WEB_MODEL && levels.includes(session.currentThinkingLevel)
    : levels.length > 1 || (levels.length === 1 && levels[0] !== 'off');
  if (!unselected && showLevels) {
    // The stored thinking level belongs to the baseline model; another model has its own default.
    const onBaselineModel = !session.defaultModelValue || session.currentModelValue === session.defaultModelValue;
    const options = [
      ...(!web && session.defaultThinkingLevel && onBaselineModel ? [{ ...DEFAULT_OPTION }] : []),
      ...levels.map(level => ({
        value: level,
        name: web ? webLevels[level] : level,
      })),
    ];
    const current = session.currentThinkingLevel ?? 'medium';
    if (!options.some(o => o.value === current)) {
      options.push({ value: current, name: current });
    }
    opts.push({
      id: 'thinking',
      name: '推理强度',
      type: 'select',
      category: 'thought_level',
      currentValue: current,
      options,
    });
  }
  session.configOptions = opts;
  return opts;
}
