// 合并后挂点（merged）的勾选：批准卡至多列 12 项。
export const PAGE = 12;
// 默认勾选当作答复：自动合并用它。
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
