#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { bindTools, runtime } from './lib/plugin-runtime/environment.mjs';
import { formatReport, report } from './lib/plugin-runtime/report.mjs';

const USAGE = `用法：node scripts/check-plugin-runtime.mjs [目录] [--module] [--resources] [--agent] [--live] [--sealed]
      [--agent-id <ID>] [--prompt <文字>] [--json]
  目录缺省为当前目录；在本仓根目录单独运行 --sealed 时检查三家封装插件。
  --live 含 --agent，会发送实际提示词，与 --sealed 互斥。
  -h, --help  显示用法
退出码：0 通过，1 失败或未验证，2 用法错误`;

const FLAGS = ['module', 'resources', 'agent', 'live', 'sealed'];
function argumentsOf(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      ...Object.fromEntries([...FLAGS, 'json'].map(name => [name, { type: 'boolean' }])),
      help: { type: 'boolean', short: 'h' }, 'agent-id': { type: 'string' }, prompt: { type: 'string' },
    },
  });
  if (values.help) return { help: true };
  if (positionals.length > 1 || positionals[0] === '') throw new Error('只能指定一个非空目录');
  if (!FLAGS.some(flag => values[flag])) throw new Error('至少选择一个试跑选项');
  if (values.sealed && values.live) throw new Error('--sealed 与 --live 互斥');
  const agentId = values['agent-id'], prompt = values.prompt;
  if (agentId !== undefined && (!/^[a-z][a-z0-9-]{0,39}$/.test(agentId) || !(values.agent || values.live || values.sealed))) {
    throw new Error('--agent-id 须为合法的 Agent ID，且与 --agent、--live 或 --sealed 同用');
  }
  if (prompt !== undefined && (!prompt.trim() || !values.live)) throw new Error('--prompt 须为非空文字，且与 --live 同用');
  const dir = resolve(positionals[0] ?? '.');
  const suite = !positionals.length && dir === resolve(import.meta.dirname, '..') && !agentId
    && values.sealed && FLAGS.filter(flag => values[flag]).length === 1;
  return { ...values, dir, suite, agentId, prompt: prompt ?? '请只回复 ok，不要使用工具。' };
}

async function run(options) {
  const { dir } = options, out = report(dir);
  if (options.suite) {
    for (const name of ['codex', 'claude', 'antigravity']) {
      const result = await run({ ...options, suite: false, dir: join(dir, 'plugins', name) });
      for (const { level, subject, status, rule, message } of result.results)
        out.scope(level, subject || name)[status](rule, message);
    }
    return out.finish('coda-plugins');
  }
  let context, pluginId = null;
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    pluginId = manifest.id ?? manifest.name;
    if (typeof pluginId !== 'string' || !pluginId) {
      pluginId = null;
      throw new Error('package.json 缺少插件 id 或 name');
    }
    context = runtime(dir, manifest);
  } catch (error) {
    out.scope('manifest').fail('manifest.read', error.message);
    return out.finish(pluginId);
  }
  async function check(level, fn) {
    const say = out.scope(level);
    try { await fn(say); }
    catch (error) { say.fail(`${level}.check`, error.message); }
  }

  try {
    if (options.module) await check('module', async say => {
      const { checkModule } = await import('./lib/plugin-runtime/module.mjs');
      await checkModule(context, context.workspace(), say);
    });
    if (options.resources) await check('resources', async say => {
      const { resourceRecords } = await import('./lib/plugin-runtime/resources.mjs');
      const workspace = context.workspace();
      await bindTools(context, workspace);
      const records = await resourceRecords(dir, { manifest: context.manifest, env: workspace.env, processes: context.processes });
      say.pass('resources.records', `${records.length} 条记录符合 coda/resource@1`);
    });
    if (options.agent || options.live) await check('agent', async () => {
      const { checkAgents } = await import('./lib/plugin-runtime/agent.mjs');
      await checkAgents(context, options, out);
    });
    if (options.sealed) await check('sealed-boundary', async () => {
      const { checkSealed } = await import('./lib/plugin-runtime/sealed.mjs');
      await checkSealed(context, options, out);
    });
  } finally {
    await check('cleanup', () => context.close());
  }
  return out.finish(pluginId);
}

async function main() {
  let options;
  try { options = argumentsOf(process.argv.slice(2)); }
  catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const result = await run(options);
  console.log(options.json ? JSON.stringify(result, null, 2) : formatReport(result));
  return result.ok ? 0 : 1;
}

process.exitCode = await main();
