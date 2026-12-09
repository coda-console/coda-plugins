#!/usr/bin/env node
// save-source 的第一步：校验入参、读目标持有机上已有的配置、构造确认卡；任何不通过都是 ok=false 与原因（退出码 0，由流程走 invalid），不弹卡。
import { pathToFileURL } from 'node:url';
import { parseInput, planCard } from '../lib/source-card.mjs';
import { failureOf, runCoda, writeOutputs } from '../lib/step.mjs';

const EMPTY = { ok: false, error: '', askKey: false, title: '', reason: '', fields: '', plan: '' };
const isFound = found => typeof found?.holder?.machine === 'string' && typeof found.holder.name === 'string' && (found.source === null || typeof found.source === 'object') && (found.clashId === null || typeof found.clashId === 'string');

export async function checkSource(payload, runId, run = runCoda) {
  try {
    if (!runId) throw new TypeError('缺少 GITHUB_RUN_ID，无法给密文临时目录命名');
    const input = parseInput(JSON.parse(payload));
    const ended = await run(['self', 'source-get', JSON.stringify({ holder: input.holder, id: input.id })]);
    if (ended.code !== 0) throw new TypeError(`读取目标持有机上的来源失败：${failureOf(ended)}`);
    let found;
    try { found = JSON.parse(ended.stdout); } catch {}
    if (!isFound(found)) throw new TypeError('读取目标持有机上的来源失败：回包不合规');
    const { title, reason, askKey, fields, plan } = planCard(input, found, runId);
    return { ...EMPTY, ok: true, askKey, title, reason, fields: JSON.stringify(fields), plan: JSON.stringify(plan) };
  } catch (error) {
    return { ...EMPTY, error: String(error.message).slice(0, 500) };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await checkSource(process.env.PAYLOAD, process.env.GITHUB_RUN_ID);
  writeOutputs(result);
  console.log(result.ok ? `已构造确认卡：${result.title}` : `没有弹卡：${result.error}`);
}
