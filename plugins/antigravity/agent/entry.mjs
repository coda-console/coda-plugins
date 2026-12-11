const policy = process.env.CODA_AGENT_POLICY;
if (policy === undefined) await import('./ordinary-entry.mjs');
else if (policy === 'packaged') await import('./packaged-entry.mjs');
else {
  process.stderr.write('无法识别 CODA_AGENT_POLICY，只接受 packaged。\n');
  process.exitCode = 1;
}
