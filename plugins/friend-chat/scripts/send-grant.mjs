// 用户在确认卡上勾选「本会话免确认」后，记下这一条授权；身份只取宿主注入的会话 ID 与预检固化的值。
import { saveSendGrant } from '../lib/grants.mjs';

const { CODA_THREAD_ID: threadId, EXPECTED_THREAD_ID: expectedThreadId, CODA_PLUGIN_STATE: stateDir, RECORD_ID: recordId, SENDER_ID: senderId, RECIPIENT_IDS: recipientIds = '' } = process.env;
if (!threadId) { console.error('不在会话里运行，不能记免确认授权'); process.exit(1); }
if (!expectedThreadId || threadId !== expectedThreadId) { console.error('当前会话与预检发起会话不一致，拒绝写入免确认授权，请在当前会话重新发起'); process.exit(1); }
if (!stateDir) { console.error('缺少插件状态目录（CODA_PLUGIN_STATE）'); process.exit(1); }
await saveSendGrant(stateDir, { threadId, recordId, senderId, recipientIds, now: Date.now() });
console.log('已记下：本会话对这个对话免确认');
