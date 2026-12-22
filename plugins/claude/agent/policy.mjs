// The host's agent policy (`CODA_AGENT_POLICY`): unset is an ordinary session, `packaged` a packaged one (README「封装会话」).
// Anything else is refused rather than read as no limit, and a packaged session is never a borrowed one.
export function agentPolicy(env = process.env, borrowed = false) {
  const policy = env.CODA_AGENT_POLICY;
  if (policy === undefined) return undefined;
  if (borrowed) throw new Error(`借用运行不能同时设置 CODA_AGENT_POLICY（现为「${policy}」）：封装会话不支持借用运行`);
  if (policy !== 'packaged') throw new Error(`CODA_AGENT_POLICY 的值「${policy}」无法识别，只接受 packaged；为免被当成不受限制，拒绝启动`);
  return policy;
}

// How this machine lends Claude (`claude.lendIsolation`, README「出借隔离方式」), of the plugin's settings: from Coda's settings, or
// as a process of the plugin is given them.
export const lendIsolation = settings => settings?.['claude.lendIsolation'] === 'nocturne' ? 'nocturne' : 'app-sealed';
export function givenIsolation(env = process.env) {
  try { return lendIsolation(JSON.parse(env.CODA_PLUGIN_SETTINGS)); } catch { return 'app-sealed'; }
}
