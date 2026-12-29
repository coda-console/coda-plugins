// 流程步骤共用：写步骤的输出、调 coda 命令行。
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';

// 值可能有多行，用不会出现在值里的边界符写。
export function writeOutputs(values) {
  for (const [name, value] of Object.entries(values)) {
    const end = `CODA_${randomUUID()}`;
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<${end}\n${value ?? ''}\n${end}\n`);
  }
}

// `coda <子命令>：<码>: <原因>（effects: <none|some|unknown>）`
export function failureOf(text) {
  const [, code, rest] = /^coda \S+?[：:]\s*([a-z0-9_]+):\s*([\s\S]*)$/.exec(text.trim()) ?? [null, '', text.trim()];
  const effects = /[（(]effects: (none|some|unknown)[）)]\s*$/.exec(rest);
  return { ok: false, code, reason: (effects ? rest.slice(0, effects.index) : rest).trim(), effects: effects?.[1] ?? 'unknown' };
}

// 不经 shell。给 `{ ok: true, value }`，或 `{ ok: false, code, reason, effects }`；命令没跑完的效果按未知。
export function coda(args, timeout = 60_000) {
  const ended = spawnSync('coda', args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
  if (ended.status !== 0) return failureOf(ended.stderr || ended.error?.message || `coda 退出码 ${ended.status}`);
  try { return { ok: true, value: JSON.parse(ended.stdout) }; } catch { return { ok: false, code: 'bad_answer', reason: '回答不是合法的 JSON', effects: 'unknown' }; }
}
