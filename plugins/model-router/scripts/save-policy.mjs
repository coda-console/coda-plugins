#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export async function savePolicy({ groups, base = '', runId }, exec = execute) {
  const parsed = JSON.parse(groups);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('groups 须是 JSON 对象');
  if (!runId) throw new Error('缺少 GITHUB_RUN_ID，不能保证重复调用不重复保存');
  const input = { groups: parsed, ...(base === '' ? {} : { base: JSON.parse(base) }) };
  const args = ['call', 'model-router/policy@1', 'node', 'save', JSON.stringify(input), '--id', `${runId}:save`];
  const { stdout } = await exec('coda', args, { timeout: 35_000, maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout);
  if (!Number.isInteger(result?.version?.generation) || typeof result?.version?.editor !== 'string') throw new Error('save 没有返回有效的 version');
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await savePolicy({ groups: process.env.POLICY_GROUPS, base: process.env.POLICY_BASE ?? '', runId: process.env.GITHUB_RUN_ID });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(`save-policy：${error.message}`);
    process.exit(2);
  }
}
