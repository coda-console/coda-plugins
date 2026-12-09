#!/usr/bin/env node
// save-source 的最后一步：把用户在卡片上核对过的名称、地址、型号回填，经本机 coda.self 的 source-save 写入持有机。
// API Key 只以临时文件路径交给 source-save（它读完即删）；没走到那一步时这里兜底销毁。路径与 Key 不进输出。
import { pathToFileURL } from 'node:url';
import { applyCard } from '../lib/source-card.mjs';
import { CHECK, discardApiKeyFile } from '../lib/source-ops.mjs';
import { failureOf, runCoda, writeOutputs } from '../lib/step.mjs';

const NONE = /[（(]effects: none[）)]/;
const readyText = source => !source.enabled ? '已停用' : source.ready ? '已就绪' : '未就绪（还没配置 API Key）';

// 回 { result: saved|failed|unknown, effects: applied|none|unknown, created, source, reason, message }，不抛。
export async function applySource({ plan, values, apiKeyFile = '' }, run = runCoda) {
  const result = await attempt({ plan, values, apiKeyFile }, run);
  // 兜底销毁没被 source-save 读走的临时密文；删不掉要告诉用户（结论不变，提示不含路径）。
  const left = apiKeyFile ? discardApiKeyFile(apiKeyFile).error : undefined;
  if (!left) return result;
  const add = text => !text ? left : text.includes('清理临时 API Key') ? text : `${text}；${left}`;
  return { ...result, reason: add(result.reason), message: add(result.message) };
}

async function attempt({ plan, values, apiKeyFile }, run) {
  const hide = text => String(text).split(apiKeyFile || '\0').join('…').slice(0, 300);
  const done = (result, effects, reason, message, extra = {}) => ({ result, effects, created: false, source: '', reason, message, ...extra });
  const failed = reason => done('failed', 'none', hide(reason), `没有保存：${hide(reason)}`);
  // source-ops 在末尾附了自己的核对提示（CHECK）：先剥掉，脱敏截断后再统一拼上本流程的指引，截断不会切掉它。
  let holder;   // 解析出 plan 之后才有；之前的失败都是 failed，用不到
  const unknown = reason => {
    const own = `；${CHECK}`, text = hide(String(reason).endsWith(own) ? String(reason).slice(0, -own.length) : reason);
    const guide = `请先用 list-sources${holder ? `（holder="${holder}"）` : ''}核对目标机状态；若刚落盘但发布滞后，请到持有机管理页核对实际配置，不要盲目重试`;
    return done('unknown', 'unknown', text, `保存结果未知：${text}。${guide}`);
  };
  try {
    const parsed = JSON.parse(plan);
    holder = typeof parsed.holder === 'string' && parsed.holder ? parsed.holder : undefined;
    const source = applyCard(parsed, JSON.parse(values || '{}'));
    const apiKeyAction = parsed.clearApiKey ? 'clear' : apiKeyFile ? 'set' : 'keep';
    const ended = await run(['self', 'source-save', JSON.stringify({
      holder: parsed.holder, source, apiKeyAction, ...(apiKeyAction === 'set' ? { apiKeyFile } : {}), createOnly: parsed.createOnly, exactHolder: true,
      ...(parsed.expectedRevision === undefined ? {} : { expectedRevision: parsed.expectedRevision }),
    })], 60_000);
    if (ended.code !== 0) return NONE.test(ended.stderr) || ['ENOENT', 'EACCES'].includes(ended.error?.code) ? failed(failureOf(ended)) : unknown(failureOf(ended));
    let saved;
    try { saved = JSON.parse(ended.stdout); } catch {}
    if (saved?.ok === true && typeof saved.created === 'boolean' && typeof saved.source?.id === 'string') {
      const { source: summary, created } = saved;
      return done('saved', 'applied', '', `已${created ? '新建' : '更新'}来源 ${summary.id}（${summary.name}）到 ${summary.holderName ?? parsed.holderName}：版本 v${summary.configRevision}，${readyText(summary)}。`, { created, source: JSON.stringify(summary) });
    }
    if (saved?.ok === false && ['none', 'unknown'].includes(saved.effects)) return saved.effects === 'none' ? failed(saved.message) : unknown(saved.message);
    return unknown('source-save 的回包不合规');
  } catch (error) {
    return failed(error.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { PLAN, CARD_VALUES, API_KEY_FILE } = process.env;
  const result = await applySource({ plan: PLAN, values: CARD_VALUES, apiKeyFile: API_KEY_FILE });
  writeOutputs(result);
  console.log(result.message);
}
