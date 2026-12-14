// RFC 8785 JCS 确定性序列化：红包分享码、好友签名事实等共用，不依赖任何业务模块。
const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** RFC 8785 JCS：对象键按 UTF-16 码元排序，数字按 ECMAScript 的最短写法，字符串只转义 JSON 必须转义的；孤立代理项与非有限数抛错。 */
export function canonicalize(value) {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('JCS 不接受非有限数');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    if (!value.isWellFormed()) throw new TypeError('JCS 不接受孤立的代理项');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (isPlain(value)) {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => `${canonicalize(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`JCS 不接受 ${typeof value}`);
}
