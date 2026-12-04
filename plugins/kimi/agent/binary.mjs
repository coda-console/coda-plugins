// The Kimi CLI Coda found on this machine (the `kimi` tool of `contributes.tools`) and hands over as CODA_TOOLS: what the entry runs
// and what the「Kimi」resource type signs in and reads the quota with (scripts/). Null when it did not (no variable, not JSON, no such
// entry), which a record says as "not installed". Nothing here looks for one.
export function kimiTool(env = process.env) {
  let path;
  try { path = JSON.parse(env.CODA_TOOLS).kimi; } catch {}
  return typeof path === 'string' && path ? path : null;
}
