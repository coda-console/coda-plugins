// friend-chat-list 的唯一一步：只读空间里好友对话的元数据（不读消息正文），给 Agent 找代发的目标。
import { failureOf, plainTitle, runCoda, writeOutputs } from '../lib/step.mjs';

// 输入经 FEEL 对象的 JSON 传入，正文里的控制字符不会破坏环境变量。
const query = (JSON.parse(process.env.PAYLOAD).query ?? '').trim();
const ended = runCoda(['self', 'list-sessions', JSON.stringify(query ? { query } : {})]);
if (ended.code !== 0) { console.error(`查询好友对话失败：${failureOf(ended)}`); process.exit(1); }
let sessions;
try { sessions = JSON.parse(ended.stdout).sessions; } catch { /* 下面统一报回包异常 */ }
if (!Array.isArray(sessions)) { console.error('查询好友对话的回包不合规'); process.exit(1); }

const label = one => `${plainTitle(one.title)}（机器 ${one.machineName}，记录 ${one.recordId}${one.state === 'active' ? '' : `，不可用：${one.reason ?? one.state}`}）`;
// 收件人写出名字供核对，超过 10 位只写人数。
const people = ({ recipients }) => recipients.length > 10 ? `共 ${recipients.length} 人，完整名单见 sessions 输出` : recipients.map(one => one.name).join('、') || '暂时没有其他成员';
let message;
if (sessions.length === 0) message = '没有匹配的好友对话：先问用户要找哪段对话，不要猜。';
else if (sessions.length === 1) {
  const [one] = sessions;
  message = one.state === 'active'
    ? `只有 1 条候选：${label(one)}，收件人：${people(one)}。确认这是用户要找的对话、并核对全部收件人后，再用它的 recordId 调 friend-chat-send。`
    : `只有 1 条候选且当前不能发：${label(one)}。如实告诉用户，不要代发。`;
} else message = `有 ${sessions.length} 条候选（可能同名，或同一段对话在多台机器上）：${sessions.map(label).join('；')}。先问用户要发给哪一条，不要猜。`;
writeOutputs({ sessions: JSON.stringify(sessions), count: sessions.length, message });
console.log(message);
