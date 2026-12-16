// 拉一个物理叶子的型号名与窗口上限（管理页填成员型号、`/models` 透出组上限用）：以占位凭据 GET 它的模型列表，只取 `data[]` 里的 id 与窗口字段，不回传任何头或正文。
// 路径与块 1 的转发规则一致：OpenAI 两种是 `叶子地址/models`，Anthropic 是 `叶子地址/v1/models`（叶子地址已以 /v1 结尾则不重复，见 upstreamUrl；分页跟 has_more / last_id）。
import { LIMITS as POLICY_LIMITS } from './policy.mjs';
import { validModalities } from './protocols.mjs';
import { upstreamUrl } from './router.mjs';

export const LIMITS = { ms: 10_000, bytes: 4 * 1024 * 1024, pages: 3, pageSize: 1000, ids: 2000 };
const ANTHROPIC = 'anthropic-messages';
const HEADERS = {
  'openai-completions': { authorization: 'Bearer coda' },
  'openai-responses': { authorization: 'Bearer coda' },
  [ANTHROPIC]: { 'x-api-key': 'coda', 'anthropic-version': '2023-06-01' },
};

// 读响应体到上限为止；超过就放弃。
async function readText(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > limit) throw new Error(`响应超过 ${limit} 字节`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function getJson(url, headers, { fetch, timers, limits, signal }) {
  const controller = new AbortController();
  const timer = timers.set(() => controller.abort(), limits.ms);
  try {
    const response = await fetch(url, { headers, signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal, redirect: 'manual' });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
    const text = await readText(response, limits.bytes);
    try { return JSON.parse(text); } catch { throw new Error('响应不是 JSON'); }
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`超过 ${limits.ms} 毫秒没有回应`);
    throw new Error(String(error?.cause?.code ?? error?.message ?? error).slice(0, 200));
  } finally { timers.clear(timer); }
}

const CONTEXT = ['context_length', 'context_window', 'max_model_len', 'max_input_tokens'];
const OUTPUT = ['max_output_tokens', 'max_completion_tokens', 'max_tokens', 'max_output_length'];
// 按优先顺序取第一个正的安全整数；无效值往后回退。
const positive = (item, names) => names.map(name => item[name]).find(value => Number.isSafeInteger(value) && value > 0);

// `headers`：给了就整个替换占位头（Source 的真实鉴权头，持有机自己用）。
// 返回 `{ models, complete }`：models 是按 id 去重的 Map<id, { context_length?, max_output_tokens?, input_modalities? }>（input_modalities 只在条目自带合法值时有，否则未知），不截断个数（单页字节数与页数上限已界定内存）；
// complete 为 false 表示 Anthropic 分页没翻完（到页数上限仍 has_more，或 has_more 却没有合法 last_id：缺失、空串或与上一页相同）。失败抛 Error（消息里没有上游的头或正文）。
export async function fetchModels(leaf, { fetch = globalThis.fetch, timers = { set: setTimeout, clear: clearTimeout }, limits = {}, signal, headers } = {}) {
  const used = { fetch, timers, signal, limits: { ...LIMITS, ...limits } };
  const anthropic = leaf.kind === ANTHROPIC, base = upstreamUrl(leaf, anthropic ? '/v1/models' : '/models');
  const models = new Map();
  let after = null, complete = true;
  for (let page = 0; page < (anthropic ? used.limits.pages : 1); page++) {
    const url = anthropic ? `${base}?limit=${used.limits.pageSize}${after ? `&after_id=${encodeURIComponent(after)}` : ''}` : base;
    const body = await getJson(url, headers ?? HEADERS[leaf.kind], used);
    if (!Array.isArray(body?.data)) throw new Error('响应里没有 data 列表');
    for (const item of body.data) {
      if (typeof item?.id !== 'string' || !item.id || item.id.length > POLICY_LIMITS.text || models.has(item.id)) continue;
      const context = positive(item, CONTEXT), output = positive(item, OUTPUT), modalities = validModalities(item.input_modalities);
      models.set(item.id, { ...(context && { context_length: context }), ...(output && { max_output_tokens: output }), ...(modalities && { input_modalities: modalities }) });
    }
    if (!anthropic || body.has_more !== true) break;
    if (typeof body.last_id !== 'string' || !body.last_id || body.last_id === after || page + 1 === used.limits.pages) { complete = false; break; }
    after = body.last_id;
  }
  return { models, complete };
}

// fetchModels 的 models（按 id 去重的 Map）→ 排序、至多 `limits.ids` 个型号名。
export const modelIds = (models, options = {}) => [...models.keys()].sort().slice(0, options.limits?.ids ?? LIMITS.ids);

// 返回去重、排序、至多 `limits.ids` 个型号名；失败抛 Error。
export async function fetchModelIds(leaf, options = {}) {
  return modelIds((await fetchModels(leaf, options)).models, options);
}
