// 流程步骤脚本共用：把输出写进 GITHUB_OUTPUT、调 coda 命令行。
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';

// 值一律用随机边界符的 heredoc 写，边界符不会出现在值里，换行不会截断输出。
export function writeOutputs(values) {
  let text = '';
  for (const [name, value] of Object.entries(values)) {
    const body = String(value ?? '');
    let end;
    do end = `CODA_${randomUUID().replaceAll('-', '')}`; while (body.includes(end));
    text += `${name}<<${end}\n${body}\n${end}\n`;
  }
  appendFileSync(process.env.GITHUB_OUTPUT, text);
}

// 不经 shell；`coda self` 默认 30 秒内答复。
export function runCoda(args, timeout = 35_000) {
  const ended = spawnSync('coda', args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
  return { code: ended.status, stdout: ended.stdout ?? '', stderr: ended.stderr ?? '', error: ended.error };
}

export const failureOf = ended => ended.stderr.trim().replace(/[（(]effects: (?:none|unknown)[）)]\s*$/, '') || ended.error?.message || `coda 退出码 ${ended.code}`;
