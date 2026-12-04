import { accessSync, constants, mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('./session-shell-entry.mjs', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function sessionShell(env, project) {
  const executor = env.CODA_SESSION_SHELL_EXECUTOR;
  if (executor === undefined) return null;
  if (!isAbsolute(executor) || !statSync(executor).isFile()) throw new Error('会话 Shell 执行器必须是绝对路径指向的可执行文件');
  accessSync(executor, constants.X_OK);
  const scratch = realpathSync(env.CODA_SESSION_TMP ?? env.TMPDIR ?? tmpdir());
  const config = env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homedir(), '.claude');
  mkdirSync(config, { recursive: true });
  const shell = join(mkdtempSync(join(scratch, 'coda-shell-')), 'bash');
  const node = env.CODA_NODE ?? process.execPath;
  const interpreter = process.platform === 'darwin' ? '/bin/dash' : '/bin/sh';
  writeFileSync(shell, '#!' + interpreter + '\nexec ' +
    [node, launcher, executor, realpathSync(config), project, scratch].map(quote).join(' ') + ' "$@"\n',
    { mode: 0o700, flag: 'wx' });
  return shell;
}
