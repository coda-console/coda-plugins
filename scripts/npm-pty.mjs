const quote = arg => `'${arg.replaceAll("'", "'\\''")}'`;

// npm's web 2FA requires both stdin and stdout to be terminals.
export function ptyCommand(cmd, args, platform = process.platform) {
  if (platform === 'darwin') return ['/usr/bin/script', ['-q', '/dev/null', cmd, ...args]];
  return ['script', ['-q', '-e', '-c', [cmd, ...args].map(quote).join(' '), '/dev/null']];
}
