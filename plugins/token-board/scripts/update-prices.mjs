#!/usr/bin/env node
// 重新生成内置价格快照 lib/prices-builtin.json：从 LiteLLM 下载价目表，按模块同一套规则筛出官方厂商的条目，再只留对话型号。
// 命令行运行时把同一份快照复制给好友插件（plugins/friends/lib/prices-builtin.json，红包计价自带一份，两份须一致）。
//   node plugins/token-board/scripts/update-prices.mjs
// 响应不是 2xx、正文解析不了或筛完是空的，就以非零退出，原来的快照不动。
import { copyFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PRICE_URL, officialTable } from '../lib/prices.mjs';

const MAX_BYTES = 100 * 1024;
const SNAPSHOT = fileURLToPath(new URL('../lib/prices-builtin.json', import.meta.url));
const FRIENDS_SNAPSHOT = fileURLToPath(new URL('../../friends/lib/prices-builtin.json', import.meta.url));

export async function updatePrices({ fetch = globalThis.fetch, file = SNAPSHOT } = {}) {
  const response = await fetch(PRICE_URL, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`下载价目表失败：HTTP ${response.status}`);
  const raw = await response.json();
  const chat = Object.fromEntries(Object.entries(raw).filter(([, entry]) => entry?.mode === 'chat' || entry?.mode === 'responses'));
  const table = officialTable(chat);
  if (!Object.keys(table).length) throw new Error('价目表里没有官方厂商的对话型号');
  const text = JSON.stringify(Object.fromEntries(Object.entries(table).sort(([a], [b]) => (a < b ? -1 : 1))));
  if (text.length > MAX_BYTES) throw new Error(`快照 ${text.length} 字节，超过 ${MAX_BYTES}`);
  writeFileSync(file, `${text}\n`);
  return { models: Object.keys(table).length, bytes: text.length };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const { models, bytes } = await updatePrices();
    copyFileSync(SNAPSHOT, FRIENDS_SNAPSHOT);
    console.log(`${models} 个型号，${bytes} 字节`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
