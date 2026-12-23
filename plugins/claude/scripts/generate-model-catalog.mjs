#!/usr/bin/env node
// Writes agent/catalog.json, the models sessions list beside Claude Code's own (README「模型名单」), from Claude Code's public
// model catalog: those for a first-party login that the Claude Code of the locked SDK can run. Run it after changing the
// SDK's version (test/plugins/claude/catalog.test.mjs fails until then). Nothing is written unless the catalog was had.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ADDRESS = 'https://downloads.claude.ai/model-catalog/v1/catalog.json';
const CATALOG = fileURLToPath(new URL('../agent/catalog.json', import.meta.url));
const ID = /^claude-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const json = url => JSON.parse(readFileSync(url, 'utf8'));

// The Claude Code version of the SDK as installed, which has to be the one the lock names.
function lockedClaudeCode() {
  const installed = json(new URL('./package.json', import.meta.resolve('@anthropic-ai/claude-agent-sdk')));
  const locked = json(new URL('../package-lock.json', import.meta.url)).packages['node_modules/@anthropic-ai/claude-agent-sdk'].version;
  if (installed.version !== locked) throw new Error(`装着的 Claude SDK 是 ${installed.version}，锁定的是 ${locked}：先在 plugins/claude 里 npm ci`);
  if (!installed.claudeCodeVersion) throw new Error('这版 Claude SDK 没有写 claudeCodeVersion');
  return installed.claudeCodeVersion;
}

export async function generate({ claudeCodeVersion, fetcher = fetch, path = CATALOG }) {
  const response = await fetcher(ADDRESS, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`模型目录回答 ${response.status}`);
  const rows = (await response.json())?.surfaces?.cc?.model_selector_config?.[0]?.models;
  const newer = version => typeof version === 'string' && version.localeCompare(claudeCodeVersion, undefined, { numeric: true }) > 0;
  const models = (Array.isArray(rows) ? rows : []).filter(row => row && !row.disabled && Array.isArray(row.offered_on) && row.offered_on.includes('first_party')
    && typeof row.id === 'string' && row.id.length <= 80 && ID.test(row.id) && typeof row.name === 'string' && /^[^\p{Cc}]{1,60}$/u.test(row.name)
    && typeof row.runtime?.family === 'string' && !newer(row.min_claude_code_version))
    .map(({ id, name, runtime: { family, effort_levels: efforts } }) => ({ id, name, family,
      efforts: (Array.isArray(efforts) ? efforts : []).filter(effort => typeof effort === 'string' && /^[a-z]{1,16}$/.test(effort)) }));
  if (!models.length) throw new Error('回答里没有可用的型号');
  writeFileSync(path, `{\n  "claudeCodeVersion": ${JSON.stringify(claudeCodeVersion)},\n  "models": [\n${
    models.map(model => `    ${JSON.stringify(model)}`).join(',\n')}\n  ]\n}\n`);
  return models;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const claudeCodeVersion = lockedClaudeCode();
  const models = await generate({ claudeCodeVersion });
  console.log(`agent/catalog.json：Claude Code ${claudeCodeVersion}，${models.length} 个型号`);
}
