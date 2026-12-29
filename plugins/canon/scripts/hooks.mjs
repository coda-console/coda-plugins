// 合并后挂点（merged）的勾选：单卡至多 12 项，超过时先分页配置再批准。单仓的 develop.mjs 与多仓的 deliver.mjs 共用。
export const PAGE = 12;
export const pagesOf = options => Array.from({ length: Math.ceil(options.length / PAGE) }, (_, k) => options.slice(k * PAGE, (k + 1) * PAGE));
// 默认勾选当作答复：自动签署用它。
export const defaults = options => ({ options: Object.fromEntries(options.map(option => [option.id, option.default === true])) });
// 答复里勾了的项 { id, inputs }，以及勾了却没写的文字 { option, input }。
export function ticked(options, answer) {
  const picked = [], missing = [];
  for (const option of options) {
    if (answer?.options?.[option.id] !== true) continue;
    const inputs = {};
    for (const input of option.inputs ?? []) {
      const text = String(answer.inputs?.[input.id] ?? '').trim();
      if (text) inputs[input.id] = text; else missing.push({ option, input });
    }
    picked.push({ id: option.id, inputs });
  }
  return { picked, missing };
}
export const missingText = missing => missing.map(({ option, input }) => `${option.name ?? option.id} 的「${input.label ?? input.id}」`).join('、');
