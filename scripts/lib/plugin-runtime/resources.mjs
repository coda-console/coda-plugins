import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RESOURCE_PROTOCOL } from '@coda-console/protocol/protocol';
import { resourceRecordsProblem } from '@coda-console/protocol/validate';
import { capture, lastLine, Processes } from './process.mjs';

const RESOURCE = RESOURCE_PROTOCOL.name;

export async function runResourceCommand(dir, command, env, processes = new Processes()) {
  const file = `./'${command.replaceAll("'", "'\\''")}'`;
  const ran = await capture(processes, '/bin/sh', ['-c', `exec ${file}`], {
    cwd: dir, env: { ...env, CODA_RECORD_KIND: RESOURCE }, input: '{}', timeoutMs: 30_000,
  });
  if (ran.problem) return { error: `记录命令${ran.problem}` };
  let result;
  try { result = JSON.parse(ran.stdout); } catch {}
  if (ran.code !== 0) {
    const message = result?.error?.message;
    return { error: typeof message === 'string' ? message
      : lastLine(ran.stderr) || lastLine(ran.stdout) || `记录命令没有完成（退出码 ${ran.code ?? '无'}）` };
  }
  return result === undefined ? { error: '记录命令的输出不是 JSON' } : { result };
}

export async function resourceRecords(dir, {
  env = { ...process.env, CODA_PLUGIN_PATH: dir, PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(':') },
  manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')),
  processes,
} = {}) {
  const found = manifest.contributes?.records?.find(one => one.kind === RESOURCE);
  if (!found) throw new Error(`清单的 contributes.records 里没有 ${RESOURCE}`);
  const { error, result } = await runResourceCommand(dir, found.command, env, processes);
  if (error !== undefined) throw new Error(error);
  const problem = resourceRecordsProblem(result);
  if (problem) throw new Error(problem);
  return result;
}
