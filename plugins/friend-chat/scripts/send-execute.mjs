// 真正发出：先复核目标没变，再用稳定的调用 ID 调跨机 post。只有明确未发出才报 failed，其余不确定一律 unknown。
import { createHash } from 'node:crypto';
import { failureOf, recipientIdsOf, resolveSession, runCoda, writeOutputs } from '../lib/step.mjs';

const { CODA_THREAD_ID: threadId, EXPECTED_THREAD_ID: expectedThreadId, RECORD_ID: recordId = '', SENDER_ID: senderId, RECIPIENT_IDS: recipientIds = '', TITLE: title = '', MACHINE: machine = '', GITHUB_RUN_ID: runId } = process.env;
// 正文经 FEEL 对象的 JSON 传入，不被环境变量截断。
const text = JSON.parse(process.env.PAYLOAD).text ?? '';
const base = { recordId, title, machine, messageId: '', cursor: '' };
const NONE = /[（(]effects: none[）)]/;

function finish(result, reason, message = reason) {
  writeOutputs({ ...base, ...result, effects: result.result === 'sent' ? 'sent' : result.result === 'failed' ? 'none' : 'unknown', reason, message });
  console.log(message);
}
const failed = reason => finish({ result: 'failed' }, reason, `没有发送：${reason}`);

// 同一次运行（含 resume）总是同一个调用 ID，跨机 post 只会发出一条。
function callId() {
  const h = createHash('sha256').update(`friend-chat-send/call\n${runId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function main() {
  if (!threadId || !expectedThreadId || threadId !== expectedThreadId) return failed('当前会话与预检发起会话不一致，未发送，请在当前会话重新发起并确认');
  if (!runId) return failed('缺少运行 ID（GITHUB_RUN_ID），无法保证不重复发送');
  const { session, error } = resolveSession({ record: recordId, requireActive: true });
  if (error) return failed(`发送前复核失败：${error}`);
  if (session.state !== 'active' || session.sender.id !== senderId || recipientIdsOf(session) !== recipientIds) return failed('发送前复核失败：这段对话已不可用，或发件身份、收件人已变化，请重新查找并确认');

  const ended = runCoda(['call', 'coda/session@1', recordId, 'post', JSON.stringify({ text }), '--id', callId()], 120_000);
  if (ended.code === 0) {
    let message;
    try { message = JSON.parse(ended.stdout).message; } catch { /* 下面按回包异常处理 */ }
    if (typeof message?.id === 'string' && (typeof message.cursor === 'string' || typeof message.cursor === 'number'))
      return finish({ result: 'sent', messageId: message.id, cursor: message.cursor }, '', `已发送给 ${title}（${machine}）`);
    return finish({ result: 'unknown' }, '发送命令已退出但回包不合规', '发送结果未知：回包异常。请先打开这段对话核对消息有没有出现，不要换新请求盲目重发。');
  }
  const reason = failureOf(ended);
  if (NONE.test(ended.stderr)) return failed(reason);
  return finish({ result: 'unknown' }, reason, `发送结果未知：${reason}。请先打开这段对话核对消息有没有出现，不要换新请求盲目重发。`);
}

main();
