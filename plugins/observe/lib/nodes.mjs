// 系统标签 node 的取值：observe 给每个节点分配的短 ID（n1、n2…），对照表存在状态目录的 nodes.json（短 ID → 机器 ID 或客户端标识），
// 只增不改、不复用，同一节点永远是同一个短 ID。
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function nodeId(stateDir, identity) {
  const file = join(stateDir, 'nodes.json');
  let nodes = {};
  try { nodes = JSON.parse(await readFile(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const found = Object.entries(nodes).find(([, id]) => id === identity);
  if (found) return found[0];
  const id = `n${Object.keys(nodes).length + 1}`;
  await writeFile(file + '.tmp', JSON.stringify({ ...nodes, [id]: identity }));
  await rename(file + '.tmp', file);
  return id;
}
