// The Codex agent as Coda starts it (the plugin's `contributes.agents`). The host's agent policy (policy.mjs) picks the
// session: an ordinary one runs codex-acp in this process (native-entry.mjs); a packaged one runs it in the isolated runtime
// of a sealed native CLI, whose only tools are the MCP servers the host gives (packaged-entry.mjs, README「封装会话」).
import { agentPolicy } from './policy.mjs';

let policy;
try { policy = agentPolicy(process.env); }
catch (error) { process.stderr.write(`${error.message}\n`); process.exit(1); }
await import(policy === 'packaged' ? './packaged-entry.mjs' : './native-entry.mjs');
