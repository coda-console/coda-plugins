#!/usr/bin/env node
// list-sources 的唯一一步：只读列出候选持有机与来源的非密摘要，供 Agent 在 save-source 之前核对目标与现状。
import { pathToFileURL } from 'node:url';
import { PROTOCOL_NAMES } from '../lib/source-card.mjs';
import { failureOf, runCoda, writeOutputs } from '../lib/step.mjs';

const stateOf = source => !source.enabled ? '已停用' : source.ready ? '已就绪' : '未就绪';
const sourceLabel = source => `${source.id}（${PROTOCOL_NAMES[source.protocol] ?? source.protocol}，${stateOf(source)}，v${source.configRevision}）`;

// 回 { ok, holders, sources, message }：holders、sources 是 JSON 文本；失败时是 ok=false 与原因，不抛。
export async function listSources(payload, run = runCoda) {
  const fail = reason => ({ ok: false, holders: '[]', sources: '[]', message: `没有查到来源：${reason}` });
  try {
    const { holder = '' } = JSON.parse(payload);
    const ended = await run(['self', 'source-list', JSON.stringify(holder === '' ? {} : { holder })]);
    if (ended.code !== 0) return fail(failureOf(ended));
    const { holders, sources } = JSON.parse(ended.stdout);
    if (!Array.isArray(holders) || !Array.isArray(sources)) return fail('回包不合规');
    const lines = holders.map(one => {
      const mine = sources.filter(source => source.holder === one.machine);
      return `- ${one.name}（机器 ID ${one.machine}${one.local ? '，本机' : ''}${one.offline ? '，离线' : ''}）：${mine.length ? mine.map(sourceLabel).join('、') : '还没有来源'}`;
    });
    const message = `${holders.length} 台持有机、${sources.length} 条来源（只含非密摘要，完整配置在 save-source 的确认卡上核对）：\n${lines.join('\n')}`;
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
