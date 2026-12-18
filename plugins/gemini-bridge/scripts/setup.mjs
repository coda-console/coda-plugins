import { prepare } from './source.mjs';

const settings = JSON.parse(process.env.CODA_PLUGIN_SETTINGS || '{}');
// 升级已有的外置桥不要求 GitHub 可用；切到托管时设置动作会重新执行。
if (settings['gemini-bridge.managed'] === true || settings['gemini-bridge.enabled'] !== true) {
  try { await prepare(process.env.CODA_PLUGIN_STATE); }
  catch (e) {
    console.error('准备本机网页桥失败，请检查 GitHub 连接后重试。' + e.message);
    process.exitCode = 1;
  }
}
