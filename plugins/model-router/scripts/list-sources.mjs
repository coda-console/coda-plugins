#!/usr/bin/env node
// list-sources 的唯一一步：只读列出候选持有机与来源的非密摘要，供 Agent 在新建、修改来源之前核对目标与现状。
import { pathToFileURL } from 'node:url';
import { failureOf, runCoda, writeOutputs } from '../lib/step.mjs';

const PROTOCOL_NAMES = {
  'openai-completions': 'OpenAI Chat', 'openai-responses': 'OpenAI Responses', 'anthropic-messages': 'Anthropic Messages',
  'google-gemini': 'Google Gemini', decisions: 'OpenRouter Decisions', 'system-one': 'vLLM-SR System One',
};
const MAX_PAGES = 1000;
const stateOf = source => !source.enabled ? '已停用' : source.ready ? '已就绪' : '未就绪';
const sourceLabel = source => `${source.id}（${PROTOCOL_NAMES[source.protocol] ?? source.protocol}，${stateOf(source)}，v${source.configRevision}）`;

const HOW = '新建来源：在那台机器的 model-router/policy@1 记录（holders 的 recordId）上调 create-source；改已有的：在来源的 model-router/source@1 记录（sources 的 recordId）上调 update。都经控制面发起，apiKey 写 {"secret": true}，由用户在批准的卡片上填。';

// 回 { ok, holders, sources, message }：holders、sources 是 JSON 文本；失败时是 ok=false 与原因，不抛。
export async function listSources(payload, run = runCoda) {
  const fail = reason => ({ ok: false, holders: '[]', sources: '[]', message: `没有查到来源：${reason}` });
  try {
    const { holder = '' } = JSON.parse(payload);
    // source-list 按字节分页（nextCursor）：循环取齐，holders 取首页，来源按 recordId（没有则 holder:id）去重。
    let holders, cursor = '';
    const found = new Map();
    for (let pages = 1; ; pages++) {
      const ended = await run(['self', 'source-list', JSON.stringify({ ...(holder === '' ? {} : { holder }), ...(cursor ? { cursor } : {}) })]);
      if (ended.code !== 0) return fail(failureOf(ended));
      const page = JSON.parse(ended.stdout);
      if (!Array.isArray(page.holders) || !Array.isArray(page.sources)) return fail('回包不合规');
      if (!cursor) holders = page.holders;
      for (const source of page.sources) found.set(source.recordId || `${source.holder}:${source.id}`, source);
      if (page.nextCursor === undefined || page.nextCursor === null) break;
      if (typeof page.nextCursor !== 'string' || !page.nextCursor || page.nextCursor === cursor || pages >= MAX_PAGES) return fail('分页回包不合规');
      cursor = page.nextCursor;
    }
    const sources = [...found.values()];
    const lines = holders.map(one => {
      const mine = sources.filter(source => source.holder === one.machine);
      return `- ${one.name}（机器 ID ${one.machine}${one.local ? '，本机' : ''}${one.offline ? '，离线' : ''}）：${mine.length ? mine.map(sourceLabel).join('、') : '还没有来源'}`;
    });
    const message = `${holders.length} 台持有机、${sources.length} 条来源（只含非密摘要）：\n${lines.join('\n')}\n${HOW}`;
    return { ok: true, holders: JSON.stringify(holders), sources: JSON.stringify(sources), message };
  } catch (error) {
    return fail(String(error.message).slice(0, 200));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await listSources(process.env.PAYLOAD);
  writeOutputs(result);
  console.log(result.message);
}
