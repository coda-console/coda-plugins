// 规范化 JSON（底层叶子模块，不依赖插件里的其他模块）：群事件哈希与加好友密封的附加认证数据共用。

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** 规范化 JSON：对象键按码元序排列、递归，数组保序；同一值跨重启、跨端得到同一串。 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
