// The host's agent policy (`CODA_AGENT_POLICY`): unset or empty is an ordinary session, `packaged` a packaged one (README「封装会话」).
// Anything else is refused rather than read as no limit, and a packaged session is never a borrowed one.
export function agentPolicy(env = process.env, borrowed = false) {
  const policy = env.CODA_AGENT_POLICY;
  if (!policy) return undefined;
  if (borrowed) throw new Error(`好友借用的隔离运行不能同时设置 CODA_AGENT_POLICY（现为「${policy}」）：封装会话不支持借用运行`);
  if (policy !== 'packaged') throw new Error(`CODA_AGENT_POLICY 的值「${policy}」无法识别，只接受 packaged；为免被当成不受限制，拒绝启动`);
  return policy;
}
