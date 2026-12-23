import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// 本机托管安装标识，独立于每次启动的模型入口。用户关闭托管时作废。
const file = root => join(root, 'auto-connect-id');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export async function installation(root) {
  try {
    const id = await readFile(file(root), 'utf8');
    if (uuid.test(id)) return id;
  } catch (error) {
    if (error.code !== 'ENOENT') return;
    const id = randomUUID();
    try {
      await writeFile(file(root), id, { flag: 'wx', mode: 0o600 });
      return id;
    } catch {} // 状态不可写时仅保留手动连接。
  }
}

export function forgetInstallation(root) {
  return rm(file(root), { force: true });
}

// 注册和取指令在同一个同步步骤内完成。原版 claim=1 会顶掉另一个空闲页。
// 自动重连先重新登记，不能借重连领取失联期间尚未确认的命令。
export function poll(bridge, params, site, epoch) {
  const id = params.get('tab'), href = params.get('href');
  const auto = params.get('coda') === '2', claim = params.get('claim') === '1';
  if (!uuid.test(id) || !/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app$/.test(href) ||
      params.get('top') !== '1' || params.get('models') !== '1' || params.get('reply') !== '2' ||
      params.get('context') !== '2' ||
      !['0', '1'].includes(params.get('claim')) || (!auto && params.get('coda') !== '1')) return;
  if (auto && (!site || !epoch || params.get('epoch') !== epoch)) return { reconnect: true };
  const page = bridge.tab();
  if (page && (page.id !== id || page.href !== href || page.auto !== auto)) return { replaced: true };
  if (!page && !claim) return auto ? { reconnect: true } : { replaced: true };
  if (claim && bridge.busy()) return auto ? { interrupted: true } : { replaced: true };
  // 同一自动连接的短暂离线不改变页面身份。过期或手动重新登记必须重建。
  const resume = page && auto && page.site === site && page.epoch === epoch;
  bridge.touch(!claim || resume ? page : { id, href, auto, site, epoch }, claim);
  if (auto && claim) return { connected: true, site };
  const commands = bridge.take();
  // diagnostics 声明本网关收得下回报里捎带的黑匣子记录。
  return commands.length ? { commands, diagnostics: true, ...(auto && { site }) } : {};
}
