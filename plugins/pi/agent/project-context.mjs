// Kept identical in Codex and Pi by scripts/check-plugins.mjs.
const files = 'coda.workspace-files';

export async function projectContext(providers, initialize) {
  let facts;
  if (Array.isArray(providers) && providers.includes(files)) {
    // Only the provider handshake supplies facts. Never discover its tools.
    const result = await initialize(files, { protocolVersion: '2025-03-26', capabilities: {},
      clientInfo: { name: 'session', version: '1' } }).catch(() => undefined);
    facts = result?._meta?.coda?.projectEnvironment;
  }
  const { machineName, platform, osVersion, root, loginShell, timeZone } = facts ?? {};
  const system = [platform, osVersion].filter(Boolean).join(' ');
  const details = [system, loginShell && `shell：${loginShell}`].filter(Boolean).join('，');
  const workspace = root ? `，工作区：${root}` : '';
  const environment = machineName || details || workspace
    ? `本会话的文件操作和命令都在${machineName || '项目机'}上执行${details ? `（${details}）` : ''}${workspace}。\n` : '';
  const date = new Date();
  let today = date.toISOString().slice(0, 10);
  if (timeZone) {
    try { today = `${date.toLocaleDateString('sv-SE', { timeZone })}（${timeZone}）`; }
    catch { /* Unknown time zone. Keep the UTC date. */ }
  }
  return `${environment}当前日期：${today}。`;
}
