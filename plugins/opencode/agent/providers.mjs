// The model services chosen in Coda (`opencode.modelProviders`) become native OpenCode providers, a separate one each, through
// the child process's inline config. OpenCode lists, selects and resumes their models itself; the machine's own providers and
// config files stay as they are.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse as parseJsonc, parseTree } from 'jsonc-parser';
import { lastListed } from './last-listed.mjs';

export const SETTING = 'opencode.modelProviders';
const packages = { 'openai-completions': '@ai-sdk/openai-compatible', 'openai-responses': '@ai-sdk/openai', 'anthropic-messages': '@ai-sdk/anthropic' };
const log = text => process.stderr.write(`[opencode-agent] ${text}\n`);
const parse = text => { try { return JSON.parse(text || '{}'); } catch { return {}; } };

// The resource reference (`coda://<接口种类>/<UUID>`) of the model service an address Coda injected is, from its
// `…/resources/<接口种类>/<UUID><路径>` (Coda's docs/plugins.md「模型服务」); null for an address of another shape.
export function serviceReference(url) {
  let path;
  try { path = new URL(url).pathname; } catch { return null; }
  const found = /^\/resources\/(openai-completions|openai-responses|anthropic-messages|openai-speech)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i.exec(path);
  return found ? `coda://${found[1]}/${found[2].toLowerCase()}` : null;
}

// The services chosen, in the order chosen. One not on this machine, speaking an API OpenCode is not given, or whose key
// cannot be read is left out.
export function chosenServices(env = process.env) {
  const refs = parse(env.CODA_PLUGIN_SETTINGS)?.[SETTING], provided = parse(env.CODA_MODEL_PROVIDERS);
  return (Array.isArray(refs) ? refs : []).flatMap(ref => {
    const service = provided?.[ref];
    if (!service?.url) { log(`模型服务 ${ref} 在这台机器上没有`); return []; }
    if (!Object.hasOwn(packages, service.api)) { log(`模型服务 ${ref} 的接口 ${service.api} 不受 OpenCode 插件支持`); return []; }
    let key;
    try { key = service.keyFile ? readFileSync(service.keyFile, 'utf8').trim() || undefined : undefined; }
    catch { log(`读不到模型服务 ${ref} 的 Key`); return []; }
    return [{ ref, title: service.title || ref, api: service.api, url: service.url, key }];
  });
}

// Provider IDs cannot contain '/', which OpenCode uses to split a provider from a model. Coda refs have two components
// made of letters, digits and hyphens, so '.' preserves their identity without colliding with a native provider name.
export const providerId = ref => `coda-${ref.replaceAll('/', '.')}`;

// Same endpoint and authentication as Coda's model check. Keep slash-containing model IDs intact and follow Anthropic's
// pagination, bounded by a single timeout and ten pages. Nothing from the machine's own API credentials is sent here.
// With the plugin's state directory, one that cannot list now lists as it last did (last-listed.mjs).
export const serviceModels = (service, fetcher = fetch, state) => lastListed(service.ref, () => askModels(service, fetcher), state, log);
async function askModels({ api, url, key }, fetcher) {
  const at = `${url.replace(/\/+$/, '')}/models`, anthropic = api === 'anthropic-messages';
  const headers = anthropic ? { 'anthropic-version': '2023-06-01', ...(key ? { 'x-api-key': key } : {}) }
    : key ? { Authorization: `Bearer ${key}` } : {};
  const models = new Map(), signal = AbortSignal.timeout(8000);
  let after;
  for (let page = 0; page < 10; page++) {
    const query = anthropic ? `?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}` : '';
    const response = await fetcher(at + query, { headers, signal });
    if (!response.ok) throw new Error(`模型列表回答 ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body?.data)) throw new Error('回答不是模型列表');
    for (const model of body.data) if (typeof model?.id === 'string' && model.id) models.set(model.id, model);
    if (!anthropic || !body.has_more || typeof body.last_id !== 'string' || !body.last_id || body.last_id === after) break;
    after = body.last_id;
  }
  return [...models.values()];
}

const positive = value => Number.isSafeInteger(value) && value > 0;
const firstPositive = (...values) => values.find(positive);
function limits(model) {
  const context = firstPositive(model.context_length, model.context_window, model.max_model_len, model.max_input_tokens) ?? 128000;
  const output = firstPositive(model.max_output_tokens, model.max_completion_tokens, model.max_tokens, model.max_output_length)
    ?? Math.min(16384, Math.max(1, Math.floor(context / 2)));
  return { context, output };
}
export function serviceProvider(service, models) {
  const url = service.url.replace(/\/+$/, '');
  return {
    name: service.title, npm: packages[service.api], env: [],
    // The Anthropic SDK takes a /v1 base, whereas Coda's Anthropic service address may be the API root.
    // An explicit placeholder prevents the SDK falling back to OPENAI_API_KEY / ANTHROPIC_API_KEY for a keyless service.
    options: { baseURL: service.api === 'anthropic-messages' && !url.endsWith('/v1') ? `${url}/v1` : url, apiKey: service.key ?? 'none' },
    models: Object.fromEntries(models.map(model => [model.id, {
      name: model.id,
      // /models often omits limits. OpenCode's default of zero would compact immediately, and a context under 32000 or so
      // makes OpenCode reserve a fixed 16000 tokens (leaving ~16.7k at 32768, less than the prompt and tools take), so
      // fall back to 128000 / 16384, in line with current coding models. Any valid limit the service gives is kept as is;
      // a fallback output is never above half the context. Do not guess image support or reasoning from a model's name.
      limit: limits(model),
    }])),
  };
}

// OpenCode expands {env:...} and {file:...} on the config text BEFORE parsing JSON. Only the generated data is quoted this
// way: escaping '{' within JSON string tokens preserves their literal value without exposing an interpolation template.
export const literalJSON = value => JSON.stringify(value).replace(/"(?:\\.|[^"\\])*"/g, token => token.replaceAll('{', '\\u007b'));

function configTree(text, envExpanded = false) {
  // Same-length placeholders let JSONC parse unquoted templates; offsets still refer to the untouched source. OpenCode
  // expands env once, then files, so file paths can contain env templates. Keep that whole file token together; a value
  // supplied by env cannot introduce another unquoted env template.
  const syntax = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|\{env:[^}]+\}|\{file:(?:\{env:[^}]+\}|[^}])+\}/g,
    token => token.startsWith('{') && !(envExpanded && token.startsWith('{env:')) ? `"${' '.repeat(token.length - 2)}"` : token);
  const errors = [], root = parseTree(syntax, errors, { allowTrailingComma: true });
  if (errors.length) throw new SyntaxError(`OPENCODE_CONFIG_CONTENT 不是有效的 JSONC（位置 ${errors[0].offset}）`);
  return root;
}

export function configObject(text, envExpanded = false) {
  const root = configTree(text, envExpanded);
  if (root?.type !== 'object') throw new SyntaxError('OPENCODE_CONFIG_CONTENT 必须是 JSONC 对象');
  // Keep raw strings/templates, but normalize JSONC for older OpenCode. Parsing and re-stringifying values would turn
  // the user's deliberately escaped \u007b into an active template.
  const render = node => node.type === 'object' ? `{${node.children.map(render).join(',')}}`
    : node.type === 'array' ? `[${node.children.map(render).join(',')}]`
    : node.type === 'property' ? node.children.map(render).join(':') : text.slice(node.offset, node.offset + node.length);
  const named = (node, key) => node.children[0].value === key;
  return {
    get(key) { const node = root.children.findLast(node => named(node, key)); return node && render(node.children[1]); },
    set(key, value) { return `{${[...root.children.filter(node => !named(node, key)).map(render), `${literalJSON(key)}:${value}`].join(',')}}`; },
  };
}

// A whole config supplied by env has already used OpenCode's single env pass. Keep edited content behind a child-only
// root variable, so later edits (providers, then the observer) and the native CLI cannot expand its values a second time.
export function inlineConfig(env) {
  const text = env.OPENCODE_CONFIG_CONTENT || '{}', root = configTree(text);
  const variable = root && /^\{env:([^}]+)\}$/.exec(text.slice(root.offset, root.offset + root.length));
  const envExpanded = !!variable, config = configObject(variable ? env[variable[1]] || '' : text, envExpanded);
  return { config, envExpanded, set(key, value, variables = {}) {
    const updated = config.set(key, value);
    if (!envExpanded) return { ...env, ...variables, OPENCODE_CONFIG_CONTENT: updated };
    const name = `CODA_OPENCODE_CONFIG_${randomUUID().replaceAll('-', '_')}`;
    return { ...env, ...variables, [name]: updated, OPENCODE_CONFIG_CONTENT: `{env:${name}}` };
  } };
}

// A whole value of the inline config that is an `{env:…}` or `{file:…}` template, as the config's keys that Coda adds to
// are read: `value` is its text with the first pass of env done, `variable` the env template that gave it, `file` the
// `{file:…}` it is. Env in a file's path expands once, before the file is read; one supplied by an env value already has.
export function templateValue(inline, env, key, empty) {
  const source = inline.config.get(key) ?? empty, variable = /^\{env:([^}]+)\}$/.exec(source);
  const value = variable ? env[variable[1]] || '' : !inline.envExpanded && source.startsWith('{file:')
    ? source.replace(/\{env:([^}]+)\}/g, (_, name) => env[name] || '') : source;
  return { value, variable, file: /^\{file:([^}]+)\}$/.exec(value.trim()) };
}

// What OpenCode substitutes for a file reference: the file's trimmed contents, escaped as a JSON string's (not a JSON
// include), then parsed with the rest. The value, or undefined if that is not valid JSONC. A file that cannot be read
// substitutes empty. Templates in the file get no second pass.
export function fileValue(file, env, cwd) {
  const path = file.startsWith('~/') ? join(env.HOME || homedir(), file.slice(2)) : resolve(cwd, file);
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { text = ''; }
  const errors = [], value = parseJsonc(JSON.stringify(text.trim()).slice(1, -1), errors, { allowTrailingComma: true });
  return errors.length ? undefined : value;
}

function inlineProvider(env, id, provider) {
  const inline = inlineConfig(env), source = inline.config.get('provider') ?? '{}';
  const variable = /^\{env:([^}]+)\}$/.exec(source);
  const value = configObject(variable ? env[variable[1]] || '' : source, inline.envExpanded || !!variable).set(id, literalJSON(provider));
  if (!variable) return inline.set('provider', value);
  // Retain one env pass, followed by native file expansion. A child-only variable leaves the original variable and all
  // other config entry points unchanged, and does not recursively expand templates inside the provider object.
  const name = `CODA_OPENCODE_PROVIDER_${randomUUID().replaceAll('-', '_')}`;
  return inline.set('provider', `{env:${name}}`, { [name]: value });
}

// The chosen services' providers by ID, each named by its service's title (groups.mjs).
export const serviceNames = services => Object.fromEntries(services.map(service => [providerId(service.ref), service.title]));

// `given(id)`: told the provider ID of each service that is given to OpenCode.
export async function providerEnvironment(env = process.env, fetcher = fetch, services = chosenServices(env), given = () => {}) {
  const listed = await Promise.all(services.map(async service => {
    try { return [service, await serviceModels(service, fetcher, env.CODA_PLUGIN_STATE)]; }
    catch (error) { log(`模型服务 ${service.ref} 列不出模型：${error.message}`); return [service, []]; }
  }));
  // Invalid user configuration still fails clearly, without echoing config contents (which may include credentials).
  return listed.filter(([, models]) => models.length).reduce((at, [service, models]) => {
    const id = providerId(service.ref);
    given(id);
    return inlineProvider(at, id, serviceProvider(service, models));
  }, env);
}
