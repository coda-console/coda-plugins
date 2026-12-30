// 互动测试共用：A 邀请 B 入群的一段对话；读直接问处理函数，不经协议包的输入输出校验（照协议校验的用例在 interactions-protocol.test.mjs）。
import { randomUUID } from 'node:crypto';
import { groupNetwork, invite, until } from './group-network-host.mjs';

export const ALL = ['interactions'];

/** `{ net, a, b, group }` 加 `over` 给的读写；别的端按需自己起。 */
export async function talk(t) {
  const net = groupNetwork(t), [a, b] = await Promise.all(['A', 'B'].map(name => net.node(name, { sessions: true })));
  net.befriend(a, b);
  const { group } = await a.engine.membership.createGroup({ title: '群' });
  await invite(a, b, group);
  await Promise.all([a, b].map(async node => { await node.settled(); await node.service.settled(); }));
  const chat = over(group, [a, b], net.clock);
  await chat.joined();
  return { net, a, b, group, ...chat };
}

/** 一段对话的读写。 */
export function over(group, nodes, clock) {
  const key = node => `${node.root}:${group}`;
  const page = (node, input = {}) => node.handlers.get('read')(input, { record: { key: key(node) } });
  const read = async (node, accept = ALL) => (await page(node, { limit: 100, ...(accept ? { accept } : {}) })).messages;
  let speaker = null;
  const post = async (node, input, options) => {
    if (speaker && speaker !== node) clock?.pass(10);
    speaker = node;
    return (await node.post(key(node), input, options)).message;
  };
  const head = async node => (await node.sessions())[key(node)]?.status.head;
  /** 等各端的会话记录里正好是 `nodes` 这些人：成员变了、记录还没跟上时不收新消息。 */
  const joined = async () => {
    for (const node of nodes) {
      await until(async () => (await node.sessions())[key(node)]?.status.participants.length === nodes.length, `${node.name} 的会话记录跟上成员`);
      await node.service.settled();
    }
  };
  /** 等 `node` 读得到消息 `id`、会话 head 也推进到它。 */
  const seen = (node, { id }) => until(async () => {
    const messages = await read(node);
    return Boolean(byId(messages, { id })) && messages.at(-1).cursor === await head(node);
  }, `${node.name} 读到 ${id}`);
  /** `node` 发一条，等 `others` 都读到。 */
  const say = async (node, input, ...others) => {
    const sent = await post(node, typeof input === 'string' ? { text: input } : input);
    for (const other of others.length ? others : nodes.filter(one => one !== node)) await seen(other, sent);
    return sent;
  };
  return { key, page, read, post, joined, seen, say, head };
}

export const recall = ({ id }) => ({ text: '', about: { message: id, change: 'recall' } });
export const react = ({ id }, value, remove) => ({ text: '', about: { message: id, change: 'reaction', value, ...(remove ? { remove } : {}) } });
export const byId = (messages, { id }) => messages.find(message => message.id === id);
/** `[[表情, [谁]]]`。 */
export const faces = message => (message.reactions ?? message.about?.reactions)?.map(({ emoji, by }) => [emoji, by.map(({ id }) => id)]);
export const newCall = () => `call-${randomUUID()}`;
