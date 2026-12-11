// 插件设置（contributes.configuration 里的两项 memory.*）。只解析宿主给的值，不碰文件系统。
import { KNOBS, WAKE_LINES_MAX, WAKE_LINES_MIN, isName } from './definitions.mjs';

/** @typedef {{wakeLines: number, disabledNames: string[]}} Settings  只由 readSettings 构造 */

/**
 * raw 是宿主给的扁平设置（键为 memory.xxx）。
 * wakeLines 不是 WAKE_LINES_MIN–WAKE_LINES_MAX 的整数时取 KNOBS.WAKE_LINES。
 * disabledNames 是一行一个 { name } 的表：只留规范名（isName），去重；不是数组时为空。
 * @param {Record<string, unknown>} [raw]
 * @returns {Settings}
 */
export function readSettings(raw = {}) {
  const lines = raw['memory.wakeLines'], names = raw['memory.disabledNames'];
  return {
    wakeLines: Number.isInteger(lines) && lines >= WAKE_LINES_MIN && lines <= WAKE_LINES_MAX ? lines : KNOBS.WAKE_LINES,
    disabledNames: Array.isArray(names) ? [...new Set(names.map(row => row?.name).filter(isName))] : [],
  };
}
