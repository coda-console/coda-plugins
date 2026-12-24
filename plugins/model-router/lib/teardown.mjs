// 停止与回收：每一步都做完，不管前面的成败；最后抛第一个失败。
export async function runAll(steps) {
  const failed = [];
  for (const step of steps) try { await step(); } catch (error) { failed.push(error); }
  if (failed.length) throw failed[0];
}
