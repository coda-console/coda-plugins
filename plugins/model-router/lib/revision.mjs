// 一个接口下可见组名与各组窗口上限的摘要：只在组名集合或上限变化时变（登记给 Coda 的 revision）。
// `getLimits(name, api)` 给出 { context_length?, max_output_tokens? }；没有上限的组仍只哈希组名，与无上限时的旧值一致。
// Gemini 服务按可映射的型号名、它映射到的组与该组（openai-completions）的上限算。
import { createHash } from 'node:crypto';
import { GEMINI_API, geminiNames, groupNames } from './policy.mjs';

export const revisionOf = (snapshot, api, getLimits = null) => {
  const entries = api === GEMINI_API ? geminiNames(snapshot).map(([name, group]) => [`${name}\0${group}`, group, 'openai-completions']) : groupNames(snapshot, api).map(name => [name, name, api]);
  return createHash('sha256').update(entries.map(([label, group, kind]) => {
    const { context_length: context, max_output_tokens: output } = getLimits?.(group, kind) ?? {};
    return context === undefined && output === undefined ? label : `${label}\0${context ?? ''}\0${output ?? ''}`;
  }).join('\n')).digest('hex').slice(0, 16);
};
