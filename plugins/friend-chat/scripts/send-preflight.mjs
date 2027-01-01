// friend-chat-send 的预检：来源会话只认宿主注入的 CODA_THREAD_ID；核实目标仍可发、纯文本合规、查本会话是否已对这个对话免确认。
import { hasSendGrant } from '../lib/grants.mjs';
import { checkPlainText } from '../lib/group-events.mjs';
import { plainTitle, recipientIdsOf, resolveSession, writeOutputs } from '../lib/step.mjs';

const { CODA_THREAD_ID: threadId, CODA_PLUGIN_STATE: stateDir } = process.env;
// 输入经 FEEL 对象的 JSON 传入，正文里的控制字符（如 \u0000）不会破坏环境变量。
const payload = JSON.parse(process.env.PAYLOAD), record = payload.record ?? '', text = payload.text ?? '';
// 确认卡的 code 字段只收 1–16384 个字、不能全是空白；正文至多 16 KiB，长度上总放得下。
const CARD_LIMIT = 16384;
const empty = { threadId: '', recordId: '', title: '', machine: '', senderId: '', senderName: '', recipientIds: '', recipients: '' };

function refuse(reason) {
  writeOutputs({ ok: false, allowed: false, ...empty, reason });
  console.log(`不发送：${reason}`);
}

async function main() {
  if (!threadId) return refuse('不在会话里运行：只有会话里的 Agent 能代发消息');
  if (!stateDir) return refuse('缺少插件状态目录（CODA_PLUGIN_STATE）');
  const { session, error } = resolveSession({ record, requireActive: true });
  if (error) return refuse(error);
  if (session.state !== 'active') return refuse(session.reason ?? '这段对话当前不可用');
  try { checkPlainText(text); } catch (e) { return refuse(e.message); }
  const title = plainTitle(session.title), recipientIds = recipientIdsOf(session);
  const recipients = session.recipients.map(({ id, name }) => `${name}（${id}）`).join('\n') || '暂时没有其他成员';
  const allowed = await hasSendGrant(stateDir, { threadId, recordId: session.recordId, senderId: session.sender.id, recipientIds });
  if (!allowed && !text.trim()) return refuse('消息全是空白，确认卡无法完整展示');
  if (!allowed && recipients.length > CARD_LIMIT) return refuse(`这个对话有 ${session.recipients.length} 位收件人，名单超过 ${CARD_LIMIT} 个字，确认卡无法完整展示`);
  writeOutputs({
    ok: true, allowed, threadId, recordId: session.recordId, title, machine: session.machineName,
    senderId: session.sender.id, senderName: session.sender.name, recipientIds, recipients, reason: '',
  });
  console.log(`${title}（${session.machineName}）：${allowed ? '本会话已免确认' : '需要确认'}`);
}

await main();
