// 持有机的插件设置。只解析宿主给的值，不碰文件系统。
import { KNOBS, WAKE_LINES_MAX, WAKE_LINES_MIN } from './definitions.mjs';

/** @typedef {{wakeLines: number}} Settings  只由 readSettings 构造 */

/**
 * raw 是宿主给的扁平设置（键为 memory.xxx）。
 * wakeLines 不是 WAKE_LINES_MIN–WAKE_LINES_MAX 的整数时取 KNOBS.WAKE_LINES。
 * @param {Record<string, unknown>} [raw]
 * @returns {Settings}
 */
export function readSettings(raw = {}) {
  const lines = raw['memory.wakeLines'];
  return { wakeLines: Number.isInteger(lines) && lines >= WAKE_LINES_MIN && lines <= WAKE_LINES_MAX ? lines : KNOBS.WAKE_LINES };
}
