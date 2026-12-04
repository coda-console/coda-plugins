// Parse the pinned Claude SDK's shell argv and delegate only the command to the supplied session shell executor.
import { spawn } from 'node:child_process';
import { constants, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const quoteWord = /^'[^']*'(?:"'"'[^']*')*/s;

async function launchClaudeShell([executor, config, root, scratch, ...args]) {
  const [flag, body, loginScript] = args;
  if (args.length === 1 && flag === '--version') {
    console.log('GNU bash (Coda session shell)');
    return 0;
  }
  if (args.length === 2 && flag === '-c' && body === 'env') return run('/usr/bin/env', []);
  if (args.length === 3 && flag === '-c' && body === '-l') {
    const snapshot = /^SNAPSHOT_FILE=([^\s\n]+)/.exec(loginScript)?.[1];
    const folder = resolve(config, 'shell-snapshots');
    if (!snapshot || dirname(snapshot) !== folder || !/^snapshot-bash-[\w-]+\.sh$/.test(basename(snapshot)))
      throw new Error('不支持的 Claude Shell 初始化格式');
    mkdirSync(folder, { recursive: true });
    writeFileSync(snapshot, '# Coda session shell\n', { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode: 0o600 });
    return 0;
  }
  if (args.length !== 2 || flag !== '-c') throw new Error('不支持的 Claude Shell 启动参数');
  const at = body.indexOf(' && eval ');
  if (at < 0) throw new Error('找不到 Claude 原生命令');
  const tail = body.slice(at + ' && eval '.length);
  const word = quoteWord.exec(tail)?.[0];
  const location = word && /^ < \/dev\/null && pwd -P >\| (\/[^\s]+)$/.exec(tail.slice(word.length))?.[1];
  if (!location) throw new Error('不支持的 Claude 原生命令格式');
  if (realpathSync(dirname(location)) !== scratch || !/^claude-[a-f0-9]+-cwd$/.test(basename(location)))
    throw new Error('Claude Shell 工作目录回执路径不受支持');
  const command = word.slice(1, -1).split(`'"'"'`).join("'");
  return run(executor, ['-c', command], cwd => {
    if (cwd === undefined) return;
    const next = realpathSync(resolve(root, cwd));
    const rel = relative(root, next);
    if (isAbsolute(cwd) || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))
      throw new Error('Claude Shell 工作目录超出项目');
    writeFileSync(resolve(scratch, basename(location)), next + '\n',
      { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode: 0o600 });
  });
}

function run(command, args, cwdReceipt) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, cwdReceipt
      ? { stdio: ['inherit', 'inherit', 'inherit', 'pipe'], env: { ...process.env, CODA_SHELL_CWD_RESULT_FD: '3' } }
      : { stdio: 'inherit' });
    let result = '';
    child.stdio?.[3]?.setEncoding('utf8').on('data', data => {
      if (result.length <= 4096) result += data;
    });
    const signals = new Map(['SIGHUP', 'SIGINT', 'SIGTERM'].map(signal => [signal, () => child.kill(signal)]));
    for (const [signal, handler] of signals) process.on(signal, handler);
    child.on('error', reject);
    child.once('close', (code, signal) => {
      for (const [name, handler] of signals) process.off(name, handler);
      if (signal) process.kill(process.pid, signal);
      try {
        if (code === 0 && result) cwdReceipt(JSON.parse(result).cwd);
        resolve(code ?? 75);
      } catch (error) { reject(error); }
    });
  });
}

try { process.exitCode = await launchClaudeShell(process.argv.slice(2)); }
catch (error) { console.error(`Coda Claude Shell：${error.message}`); process.exitCode = 75; }
