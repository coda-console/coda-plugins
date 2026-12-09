// The Codex agent as Coda starts it (the plugin's `contributes.agents`). The host's agent policy (`CODA_AGENT_POLICY`) decides which:
// unset, an ordinary session (ordinary-entry.mjs); `packaged`, a packaged one (packaged-entry.mjs, README「封装会话」). Anything else
// is refused rather than read as no limit.
const policy = process.env.CODA_AGENT_POLICY;
if (policy === undefined) await import('./ordinary-entry.mjs');
else if (policy === 'packaged') await import('./packaged-entry.mjs');
else {
  process.stderr.write(`CODA_AGENT_POLICY 的值「${policy}」无法识别，只接受 packaged；为免被当成不受限制，拒绝启动\n`);
  process.exit(1);
}
