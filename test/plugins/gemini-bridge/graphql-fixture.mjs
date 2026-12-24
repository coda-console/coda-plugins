import { readFileSync } from 'node:fs';

export const operationName = 'graphqlSubscriptionChatTransportSubscription';

// WebChannel 帧：UTF-16 码元数、换行、JSON，帧之间没有分隔。
export const channelFrame = (...parts) => {
  const text = JSON.stringify(parts);
  return text.length + '\n' + text;
};
export const uplink = (...items) => new URLSearchParams([['count', items.length], ['ofs', 1],
  ...items.map((item, i) => [`req${i}___data__`, JSON.stringify(item)])]).toString();
export const start = ({ subscriptionId, clientTurnId }, fields) => ({ start: { subscriptionId, operationName,
  variablesJson: JSON.stringify({ input: { clientTurnId } }), ...fields } });

// 真实页面的两轮采样，脱敏后精简。response 是下行原文，chunks 是当时各次收到的 UTF-16 结束位置。
export function round(number) {
  const { chunks, ...sample } = JSON.parse(readFileSync(new URL(`graphql/round-${number}.json`, import.meta.url), 'utf8'));
  return { ...sample, pieces: chunks.map((end, i) => sample.response.slice(chunks[i - 1] ?? 0, end)) };
}

// 把下行原文拆开，改动本轮的事件后重新成帧，数组从 1 起连续编号。
// tail 是末尾另加的消息，状态帧没有订阅编号，其余默认属于本轮。edit 收到 GraphQL 结果和序号，返回 false 就去掉这个事件。
export function rework(response, edit, tail = [{ complete: {} }]) {
  const parts = [];
  for (let at = 0; at < response.length;) {
    const [digits] = /^\d+/.exec(response.slice(at, at + 9));
    const from = at + digits.length + 1;
    at = from + Number(digits);
    parts.push(...JSON.parse(response.slice(from, at)));
  }
  const events = parts.filter(([, [message]]) => message.event).flatMap(([, [message]], i) => {
    const payload = JSON.parse(message.event.payloadJson);
    return edit(payload, i) === false ? [] : [[{ ...message, event: { payloadJson: JSON.stringify(payload) } }]];
  });
  const last = tail.map(item => [item.__sm__ ? item : { subscriptionId: 'S', ...item }]);
  return [...parts.slice(0, 2).map(([, messages]) => messages), ...events, ...last].map((messages, i) => channelFrame([i + 1, messages])).join('');
}
