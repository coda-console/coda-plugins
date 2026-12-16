// 一个接口下可见组名、各组窗口上限与输入模态的摘要：只在组名集合、上限或模态变化时变（登记给 Coda 的 revision）。
// `getLimits(name, api)` 给出 { context_length?, max_output_tokens?, input_modalities? }；上限与模态都没有的组仍只哈希组名，与旧值一致。
// Gemini 服务按可映射的型号名、它映射到的组与该组（openai-completions）的上限算；它的输入模态固定是 GEMINI_INPUT_MODALITIES，不取组的模态。
import { createHash } from 'node:crypto';
import { GEMINI_API, GEMINI_INPUT_MODALITIES, geminiNames, groupNames } from './policy.mjs';

export const revisionOf = (snapshot, api, getLimits = null) => {
  const entries = api === GEMINI_API ? geminiNames(snapshot).map(([name, group]) => [`${name}\0${group}`, group, 'openai-completions']) : groupNames(snapshot, api).map(name => [name, name, api]);
  return createHash('sha256').update(entries.map(([label, group, kind]) => {
    const { context_length: context, max_output_tokens: output, input_modalities: input } = { ...getLimits?.(group, kind), ...(api === GEMINI_API && { input_modalities: GEMINI_INPUT_MODALITIES }) };
    if (context === undefined && output === undefined && input === undefined) return label;
    return `${label}\0${context ?? ''}\0${output ?? ''}${input ? `\0${input.join(',')}` : ''}`;
  }).join('\n')).digest('hex').slice(0, 16);
};
