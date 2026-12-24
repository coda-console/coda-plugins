// 测试与预览演示用的假页面库副本，不是真的 React。
export const hooks = { values: [], at: 0, render: () => {} };
export function useState(initial) {
  const at = hooks.at++;
  if (!(at in hooks.values)) hooks.values[at] = initial;
  return [hooks.values[at], value => { hooks.values[at] = value; hooks.render(); }];
}
