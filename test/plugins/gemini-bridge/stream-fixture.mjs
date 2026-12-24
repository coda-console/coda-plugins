import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

export const source = await readFile(new URL('../../../plugins/gemini-bridge/scripts/gemini-bridge.user.js', import.meta.url), 'utf8');

// 从用户脚本单独取出一个顶层函数，在只有所列全局对象的空环境里运行。函数引用了别的变量就会报错。
export function extract(name, globals) {
  const code = source.match(new RegExp('\\n  function ' + name + '\\([\\s\\S]*?\\n  }\\n'))[0];
  return runInNewContext('(' + code.trim() + ')', globals);
}

// 合成 StreamGenerate 帧。长度按 UTF-16 码元，从数字后的换行算起。
export function frame(...parts) {
  const text = '\n' + JSON.stringify(parts) + '\n';
  return text.length + text;
}
export function candidate(rcid, text, { done, thoughts, card } = {}) {
  const item = [rcid, [text]];
  if (done !== undefined) item[8] = [done ? 2 : 1];
  if (card) item[22] = [card];
  if (thoughts) item[37] = [[thoughts]];
  return item;
}
export const payload = (candidates, ids = ['c_1', 'r_1']) => ['wrb.fr', null, JSON.stringify([null, ids, null, null, candidates])];
export const failed = code => ['wrb.fr', null, null, null, null, [13, null, [['type.googleapis.com/error', [code]]]]];
export const prefix = ")]}'\n\n";
