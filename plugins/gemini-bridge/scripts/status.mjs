#!/usr/bin/env node
import { get } from 'node:http';
import { revision } from './source.mjs';
import { summary } from './blackbox.mjs';
import manifest from '../package.json' with { type: 'json' };

export function scriptURL(settings) {
  if (settings['gemini-bridge.enabled'] === true && settings['gemini-bridge.managed'] !== true)
    return 'https://raw.githubusercontent.com/ChuTM/gemini-bridge/' + revision + '/public/gemini-bridge.userscript.user.js';
  return 'https://cdn.jsdelivr.net/npm/@coda-console/gemini-bridge@' + manifest.version + '/scripts/gemini-bridge.user.js';
}

function health(port) {
  return new Promise((resolve, reject) => {
    const req = get({ host: '127.0.0.1', port, path: '/health', agent: false,
      signal: AbortSignal.timeout(3000) }, res => {
      let text = '';
      res.on('error', reject);
      res.setEncoding('utf8');
      res.on('data', chunk => {
        text += chunk;
        if (text.length > 4096) res.destroy(new Error('响应过大'));
      });
      res.on('end', () => {
        try { resolve(res.statusCode === 200 ? JSON.parse(text) : null); }
        catch { resolve(null); }
      });
    });
    req.on('error', reject);
  });
}

export async function status(settings, query = health) {
  const managed = settings['gemini-bridge.managed'] === true;
  if (!managed && settings['gemini-bridge.enabled'] !== true)
    return '未启用，请在插件设置里开启托管或外置网页桥';
  const port = managed ? 3182 : settings['gemini-bridge.port'] ?? 3182;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return '请检查网页桥端口';
  const name = managed ? '托管' : '外置';
  let state;
  try { state = await query(port); }
  catch { return name + '网关未响应，请检查插件准备状态和端口 ' + port; }
  if (typeof state?.connected !== 'boolean' || typeof state.busy !== 'boolean' ||
      (managed && state.codaManaged !== true)) return '端口 ' + port + ' 的服务不匹配，请检查端口占用';
  if (!state.connected) return name + '网关运行中，' + (managed ? '请在空白临时聊天页点击连接，或为当前账号开启自动连接' : '请在 Gemini 临时聊天页点击连接按钮');
  return name + '网页已连接' + (state.busy ? '，正在生成' : '，空闲');
}

if (import.meta.main) {
  const settings = JSON.parse(process.env.CODA_PLUGIN_SETTINGS || '{}');
  const value = await status(settings);
  const buttons = [
    { label: '安装用户脚本', url: scriptURL(settings) },
    { label: '打开 Gemini', url: 'https://gemini.google.com/app' },
    { label: '接入说明', url: 'https://github.com/coda-console/coda-plugins/tree/main/plugins/gemini-bridge#首次安装' },
  ];
  const values = [{ label: '状态', value }];
  const { count, error } = summary(process.env.CODA_PLUGIN_STATE);
  if (count || error) {
    values.push({ label: '运行记录', value: count + ' 条' + (error ? '，写入失败：' + error : '') });
    buttons.push({ label: '清除运行记录', action: 'clear-blackbox', args: {},
      confirm: '清除本机保存的网页桥运行记录？\n记录含会话原文，清除后无法恢复。' });
  }
  console.log(JSON.stringify([{ key: 'bridge', spec: { type: 'bridge', title: 'Gemini Bridge',
    resources: [{ name: '本机网页桥', values, buttons }] } }]));
}
