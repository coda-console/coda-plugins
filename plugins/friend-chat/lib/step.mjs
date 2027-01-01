// 流程步骤脚本共用：把输出写进 GITHUB_OUTPUT、调 coda 命令行。
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';

// 多行或带特殊字符的值用随机边界符的 heredoc 写，边界符不会出现在值里。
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

export const failureOf = ended => ended.stderr.trim() || ended.error?.message || `coda 退出码 ${ended.code}`;

// 对话标题是别人起的：压成一行，去掉能改排版的控制字符与反引号，放进确认卡的行内代码里就跳不出来，提示文字里也冒充不了别的行。
export const plainTitle = title => title.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').replaceAll('`', "'").trim() || '（没有名字）';

// 收件人在步骤之间传递、比对、记授权时的写法：全部 ID（已按 ID 排序）用逗号连接，没有其他成员时为空串。
export const recipientIdsOf = session => session.recipients.map(one => one.id).join(',');

// 经本插件的 `resolve-session` 精确解析一条好友对话：`{ session }` 或 `{ error }`。
export function resolveSession(input) {
  const ended = runCoda(['self', 'resolve-session', JSON.stringify(input)]);
  if (ended.code !== 0) return { error: failureOf(ended) };
  let session;
  try { session = JSON.parse(ended.stdout).session; } catch { /* 下面统一报回包异常 */ }
  if (typeof session?.recordId !== 'string' || typeof session.sender?.id !== 'string' || !Array.isArray(session.recipients)) return { error: '查询好友对话的回包不合规' };
  return { session };
}
