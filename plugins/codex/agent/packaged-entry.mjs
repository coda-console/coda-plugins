import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { stdioTools } from './isolated-tools.mjs';
import { startSealed } from './sealed-entry.mjs';

const env = process.env, label = '封装 Codex';
const hint = 'This is a packaged Coda session: there is no shell, file, patch, web or other built-in tool here. Act only through the tools this session provides.';
let base;
if (env.CODA_SESSION_TMP && isAbsolute(env.CODA_SESSION_TMP)) base = join(env.CODA_SESSION_TMP, 'codex-packaged');
else if (env.CODA_THREAD_ID) {
  if (!env.CODA_PLUGIN_STATE) {
    process.stderr.write(`${label} 拒绝启动：Coda 没有提供插件状态目录\n`);
    process.exit(1);
  }
  base = join(env.CODA_PLUGIN_STATE, 'packaged', 'sessions', createHash('sha256').update(env.CODA_THREAD_ID).digest('hex'));
} else {
  base = mkdtempSync(join(tmpdir(), 'coda-codex-packaged-'));
  process.on('exit', () => rmSync(base, { recursive: true, force: true }));
}
await startSealed({ root: base, createTools: stdioTools, label, hint });
