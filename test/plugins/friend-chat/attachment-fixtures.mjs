// 附件收发测试共用：起几台互为好友、带会话投影的机器，读消息、按指针向附件服务取内容。
import { createHash } from 'node:crypto';
import { dmConversationId } from '../../../plugins/friend-chat/lib/identity.mjs';
import { groupNetwork, invite, until } from './group-network-host.mjs';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const convOf = (a, b) => dmConversationId(a.root, b.root), keyOf = (me, other) => `${me.root}:${other.root ?? other}`;

/** 第一端与其余各端互为好友，都起了会话投影。 */
export async function network(t, names, options = {}) {
  const net = groupNetwork(t), nodes = [];
  for (const name of names) nodes.push(await net.node(name, { sessions: true, ...options[name] }));
  for (const other of nodes.slice(1)) net.befriend(nodes[0], other);
  await Promise.all(nodes.map(async node => { await node.settled(); await node.service.settled(); }));
  return [net, ...nodes];
}
export async function groupOf(a, ...others) {
  const { group } = await a.engine.membership.createGroup({ title: '群' });
  for (const other of others) await invite(a, other, group);
  return group;
}
export const messages = async (node, other, input) => (await node.read(keyOf(node, other), input)).messages;
/** 按指针取内容，照 App 那样只凭 `blob` 的地址。 */
export function get(node, { path }, { headers, method, caller } = {}) {
  return node.host.serve('attachment', new Request(`http://service/${path.slice('plugins/friend-chat/services/attachment/'.length)}`, { headers, method }), { caller });
}
export const bytesOf = async response => Buffer.from(await response.arrayBuffer());
/** `[状态码, 未取到时给用户的话]`。 */
export async function answer(node, blob) {
  const response = await get(node, blob);
  if (response.ok) { await response.body.cancel(); return [response.status]; }
  const { error } = await response.json();
  return [response.status, ...(response.status === 409 ? [error.code, error.message] : [error.code])];
}
export const arrived = (node, blob, what = '取回来了') => until(async () => (await answer(node, blob))[0] === 200, what);
