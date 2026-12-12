// Devices belong to the instance whose plugin state contains their devices.json registration.
// The plugin publishes ownership declarations to the space; callers missing a local id query group-owner.
// An unreadable registration must not revoke existing declarations; only a valid empty array does.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// An entry without `platform` is an iPhone or iPad, as every entry was before Android devices.
export const PLATFORMS = ['ios', 'mac'];
export function macHost(value) {
  if (typeof value !== 'string' || !/^(?:[\w][\w.-]*@)?[\w][\w.:-]*$/.test(value)) throw new Error('Mac 须登记有效的 sshHost');
  return value;
}
export const file = process.env.CODA_PLUGIN_STATE && join(process.env.CODA_PLUGIN_STATE, 'devices.json');
export function devices(path = file, { missingIsEmpty = true } = {}) {
  let list;
  try { list = JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
    if (missingIsEmpty && error.code === 'ENOENT') return [];
    throw new Error(`读不了设备登记 ${path}：${error.message}`);
  }
  if (!Array.isArray(list)) throw new Error(`设备登记 ${path} 须为设备数组`);
  for (const device of list) {
    if (!device?.id || /[@\r\n]/.test(device.id)) throw new Error('须登记设备名，不能用 SSH 地址');
    if (device.platform === 'mac') {
      macHost(device.sshHost);
      continue;
    }
    if (typeof device.udid !== 'string' || !device.udid)
      throw new Error(`设备登记 ${path} 须有非空 udid`);
    if (!PLATFORMS.includes(device.platform ?? 'ios'))
      throw new Error(`设备登记 ${path} 里 ${device.id} 的 platform 须为 ${PLATFORMS.join(' 或 ')}`);
  }
  // A device is held by the group of its name: one device under two names would be held twice, one name twice either device.
  for (const key of ['id', 'udid', 'sshHost']) {
    const values = list.map(d => d?.[key]).filter(Boolean);
    const twice = [...new Set(values.filter((value, i) => values.indexOf(value) !== i))];
    if (twice.length) throw new Error(`设备登记 ${path} 里 ${key} 重复：${twice.join('、')}`);
  }
  return list;
}
