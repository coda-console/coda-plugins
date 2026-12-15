#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export async function savePolicy({ groups, base = '', gemini = '', runId }, exec = execute) {
  const parsed = JSON.parse(groups);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('groups 须是 JSON 对象');
  if (!runId) throw new Error('缺少 GITHUB_RUN_ID，不能保证重复调用不重复保存');
  const input = { groups: parsed, ...(base === '' ? {} : { base: JSON.parse(base) }), ...(gemini === '' ? {} : { gemini: JSON.parse(gemini) }) };
  const options = { timeout: 35_000, maxBuffer: 1024 * 1024 };
  const { stdout: lookup } = await exec('coda', ['self', 'policy-record', '{}'], options);
  const { id } = JSON.parse(lookup);
  if (!id) throw new Error('本机策略记录还没有实际 ID');
  const args = ['call', 'model-router/policy@1', id, 'save', JSON.stringify(input), '--id', `${runId}:save`];
  const { stdout } = await exec('coda', args, options);
  const result = JSON.parse(stdout);
  if (!Number.isInteger(result?.version?.generation) || typeof result?.version?.editor !== 'string') throw new Error('save 没有返回有效的 version');
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await savePolicy({ groups: process.env.POLICY_GROUPS, base: process.env.POLICY_BASE ?? '', gemini: process.env.POLICY_GEMINI ?? '', runId: process.env.GITHUB_RUN_ID });
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${JSON.stringify(result.version)}\n`);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(`save-policy：${error.message}`);
    process.exit(2);
  }
}
