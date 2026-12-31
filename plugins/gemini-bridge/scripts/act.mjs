#!/usr/bin/env node
// 环境设置里的资源按钮（coda/resource@1 的 act 操作），标准输入为 { action, args }。
import { readFileSync } from 'node:fs';
import { clearBlackbox } from './blackbox.mjs';

try {
  const { action } = JSON.parse(readFileSync(0, 'utf8'));
  if (action !== 'clear-blackbox') throw new Error(`不认识的动作：${action}`);
  clearBlackbox(process.env.CODA_PLUGIN_STATE);
  console.log('{}');
} catch (error) { console.error(error.message); process.exitCode = 1; }
