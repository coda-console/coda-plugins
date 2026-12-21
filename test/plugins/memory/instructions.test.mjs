// 开场指令（scripts/instructions.mjs）与 Skill（skills/research-memory/SKILL.md）的契约测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPERATIONS } from '../../../plugins/memory/lib/definitions.mjs';
import { formatInstructions, membersFromEnv } from '../../../plugins/memory/scripts/instructions.mjs';

import { childEnv, temporary } from './helpers.mjs';

const PLUGIN = fileURLToPath(new URL('../../../plugins/memory/', import.meta.url));
const SCRIPT = join(PLUGIN, 'scripts/instructions.mjs');
const SKILL = join(PLUGIN, 'skills/research-memory/SKILL.md');
const manifest = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8'));
const lines = text => text.split('\n').filter(Boolean);
// 只传本用例给的两个工作区变量；父进程的 Node 配置与别的变量都不进入脚本。
const run = (env = {}) => spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: childEnv(env) });
const declare = (dir, value) => {
  mkdirSync(join(dir, '.coda'), { recursive: true });
  writeFileSync(join(dir, '.coda', 'memory.json'), typeof value === 'string' ? value : JSON.stringify(value));
};

test('没有工作区或没有声明：stdout 零字节，退出码 0', t => {
  const root = temporary(t), bare = join(root, 'bare'), empty = join(root, 'empty');
  mkdirSync(bare);
  mkdirSync(join(empty, '.coda'), { recursive: true });
  writeFileSync(join(empty, '.coda', 'other.json'), '{}');
  for (const env of [{}, { CODA_WORKSPACE: '' }, { CODA_WORKSPACE: 'relative/path' }, { CODA_WORKSPACE_MEMBERS: '["self"]' },
    { CODA_WORKSPACE: bare }, { CODA_WORKSPACE: empty }, { CODA_WORKSPACE: join(root, 'missing') },
    { CODA_WORKSPACE: root, CODA_WORKSPACE_MEMBERS: '["bare","empty"]' }]) {
    const child = run(env);
    assert.equal(child.status, 0, JSON.stringify(env));
    assert.equal(child.stdout, '', JSON.stringify(env));
  }
  assert.equal(formatInstructions([]), '');
});

test('开场脚本不继承调用者的环境与 Node 参数', t => {
  const root = temporary(t);
  declare(root, { name: 'parent-only' });
  const variables = { CODA_WORKSPACE: root, NODE_OPTIONS: '--require=/memory-test-missing-parent-preload.cjs' };
  const original = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, variables);
  const child = run();
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '');
});

test('单仓声明一本：说明含名字、wake 到 awake、nap、写入时机、子 Agent 红线与 Skill 名，不超过 5 行', t => {
  const root = temporary(t);
  declare(root, { name: 'company-knowledge' });
  const child = run({ CODA_WORKSPACE: root });
  assert.equal(child.status, 0, child.stderr);
  const text = child.stdout.trimEnd();
  assert.equal(text, formatInstructions(['company-knowledge']));
  assert.ok(lines(text).length <= 5);
  for (const pattern of [/company-knowledge/, /memory_engine_wake（省略 name）/, /awake/, /blocked/, /memory_engine_nap/, /默认分支/, /出处/,
    /子 Agent 不得写记忆（不调 note、nap、forget）/, /research-memory/]) assert.match(text, pattern);
  assert.doesNotMatch(text, /books|多本/);
  assert.doesNotMatch(text, /每个会话|target|project|插件状态目录/);
});

test('复合环境只读成员根的声明：多本列出全部名字并要求逐本带 name，不读容器根，同名合并', t => {
  const root = temporary(t);
  declare(root, { name: 'container-root' });
  declare(join(root, 'self'), { name: 'zeta-notes' });
  declare(join(root, 'backend'), { name: 'alpha-notes' });
  declare(join(root, 'plugins'), { name: 'zeta-notes' });
  mkdirSync(join(root, 'plugins', 'nested'), { recursive: true });
  declare(join(root, 'plugins', 'nested'), { name: 'deep-notes' });
  const child = run({ CODA_WORKSPACE: root, CODA_WORKSPACE_MEMBERS: '["self","backend","plugins"]' });
  assert.equal(child.status, 0, child.stderr);
  const text = child.stdout.trimEnd();
  assert.equal(text, formatInstructions(['alpha-notes', 'zeta-notes']));
  assert.match(text, /alpha-notes、zeta-notes/);
  assert.match(text, /books/);
  assert.match(text, /state 为 pending 的每本依次调 wake[^\n]*跳过 deferred/);
  assert.match(text, /都要带 name/);
  assert.doesNotMatch(text, /container-root|deep-notes/);
  assert.ok(lines(text).length <= 5);
  // 没有 members 时只读容器根。
  assert.match(run({ CODA_WORKSPACE: root }).stdout, /container-root/);
});

test('单本与多本开场仅在机主身份被拒时跳过记忆，跨机 forget 和暂态错误仍须处理', () => {
  for (const names of [['a'], ['a', 'b']]) {
    const text = formatInstructions(names);
    assert.match(text, /仅当.*forbidden 且提示「只接受本机机主会话的调用」.*跳过本轮研究记忆.*不重试.*不换方式读取.*继续正常任务/);
    assert.match(text, /其他错误按提示处理或转告用户.*forget 只能在持有机本机使用.*service_unavailable/);
    assert.match(text, /访客能否使用以宿主答复为准，访客事件派生的会话不可用/);
    assert.match(text, /其他 forbidden 按提示改用列出的本名或放弃这一步，不原样重试/);
    assert.match(text, /blocked.*nap.*重调/);
  }
});

test('成员清单不合规：报错（退出码 1），stdout 零字节，不回退去读容器根', t => {
  const root = temporary(t);
  declare(root, { name: 'container-root' });
  declare(join(root, 'self'), { name: 'self-notes' });
  for (const members of ['{坏的', '"self"', '[]', '["self","self"]', '["../self"]', '["a/b"]', '[".."]', '[1]', 'null', '{"self":1}']) {
    const child = run({ CODA_WORKSPACE: root, CODA_WORKSPACE_MEMBERS: members });
    assert.equal(child.status, 1, members);
    assert.equal(child.stdout, '', members);
    assert.match(child.stderr, /成员清单/, members);
  }
  assert.equal(membersFromEnv(undefined), undefined);
  assert.deepEqual(membersFromEnv('["self"]'), ['self']);
  assert.equal(membersFromEnv('{坏的'), '{坏的');
});

test('坏声明跳过并给出相对路径与原因，绝不回显文件内容；只有坏声明时 stdout 零字节', t => {
  const root = temporary(t), secret = 'TOP-SECRET-文件内容';
  declare(join(root, 'self'), { name: 'good-notes' });
  declare(join(root, 'backend'), `{"name":"${secret}"`);
  declare(join(root, 'plugins'), { name: 'ok', note: secret });
  const child = run({ CODA_WORKSPACE: root, CODA_WORKSPACE_MEMBERS: '["self","backend","plugins"]' });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /good-notes/);
  assert.match(child.stdout, /backend\/\.coda\/memory\.json：不是合法的 UTF-8 JSON/);
  assert.match(child.stdout, /plugins\/\.coda\/memory\.json：格式应为/);
  assert.doesNotMatch(child.stdout + child.stderr, new RegExp(secret));
  const only = run({ CODA_WORKSPACE: root, CODA_WORKSPACE_MEMBERS: '["backend","plugins"]' });
  assert.equal(only.status, 0);
  assert.equal(only.stdout, '');
  assert.match(only.stderr, /backend\/\.coda\/memory\.json/);
  assert.doesNotMatch(only.stderr, new RegExp(secret));
});

test('清单：skills、instructions、files 指向真实存在的文件', () => {
  const { skills, instructions } = manifest.contributes;
  assert.deepEqual(skills, ['skills/research-memory']);
  for (const skill of skills) assert.ok(existsSync(join(PLUGIN, skill, 'SKILL.md')), skill);
  assert.equal(instructions.command, '"$CODA_NODE" "$CODA_PLUGIN_PATH/scripts/instructions.mjs"');
  assert.ok(existsSync(SCRIPT));
  for (const file of manifest.files) assert.ok(existsSync(join(PLUGIN, file)), file);
});

test('SKILL.md：frontmatter 完整，name 与目录一致，description 说明只在开场要求唤醒或用户指定读写时用', () => {
  const text = readFileSync(SKILL, 'utf8');
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(match, '缺少 frontmatter');
  assert.match(match[1], /^name: research-memory$/m);
  const description = /^description: (\S.*)$/m.exec(match[1])?.[1];
  assert.ok(description && Buffer.byteLength(description) <= 384, 'description 须在宿主的提醒线 384 B 以内');
  for (const pattern of [/OptMem/, /具名/, /开场/, /用户指定/, /wake/, /nap/, /只在这两种场合用/]) assert.match(description, pattern);
});

test('SKILL.md 正文契约：8 个工具名、按名读写、省略 name 的声明唤醒、next 原样续读、收到 nap 立刻压缩、出处写法', () => {
  const text = readFileSync(SKILL, 'utf8');
  assert.deepEqual(OPERATIONS, ['list', 'create', 'wake', 'note', 'nap', 'recall', 'zoom', 'forget']);
  for (const name of OPERATIONS) assert.ok(text.includes(`memory_engine_${name}`), name);
  assert.match(text, /\*\*省略 `name`\*\*/);
  assert.match(text, /`declared` 为 `false`/);
  assert.match(text, /`books`[\s\S]*`pending`[\s\S]*`wakeLines`/);
  for (const field of ['name', 'part', 'snapshot', 'digest', 'wakeLines']) assert.match(text, new RegExp(`\`next\`[^\\n]*\`${field}\``));
  assert.match(text, /读到 `awake` 为 `true`/);
  assert.match(text, /`blocked`[^\n]*先按[^\n]*`nap`/);
  assert.match(text, /560 字节/);
  assert.match(text, /\[docs\/[^\]]+\]/);
  assert.match(text, /仓内出处/);
  assert.match(text, /\*\*立刻\*\*调 `memory_engine_nap`/);
  assert.match(text, /`size ≤ 16`/);
  assert.match(text, /`limit`/);
  assert.match(text, /`name`、`block`[^\n]*`summary`/);
  assert.match(text, /`memory_engine_recall`[^\n]*正则/);
  assert.match(text, /`memory_engine_zoom`[^\n]*下钻/);
  assert.match(text, /`memory_engine_forget`[\s\S]*`memory_engine_nap`[\s\S]*重建/);
  for (const code of ['name_conflict', 'holder_offline', 'discovery_incomplete', 'name_disabled', 'name_required', 'book_not_found']) assert.ok(text.includes(`\`${code}\``), code);
  assert.match(text, /`memory\.disabledNames`/);
  assert.match(text, /不能手工编辑/);
  assert.match(text, /行尾空格/);
});

test('SKILL.md 红线：子 Agent 不写记忆，只在开场要求或用户指定时用，不靠 note 建无主的本', () => {
  const text = readFileSync(SKILL, 'utf8');
  assert.match(text, /子 Agent 红线/);
  assert.match(text, /不得写记忆/);
  for (const tool of ['note', 'nap', 'forget']) assert.match(text, new RegExp(`子 Agent[^\\n]*memory_engine_${tool}`), tool);
  assert.match(text, /开场要求唤醒/);
  assert.match(text, /用户指定/);
  assert.match(text, /不建无主的本/);
  assert.match(text, /写入时机[^\n]*默认分支[^\n]*更正/);
  assert.match(text, /访客会话能否使用以宿主答复为准/);
  assert.match(text, /访客事件派生的会话不能调用/);
});

test('SKILL.md 与开场指令不含旧引擎与 0.5 兼容路径的残留字样', () => {
  const forbidden = /mnemon|embedding|sqlite|autoSync|pull_request|memory_engine_(?:search|get|remember|link|archive|where)(?![\w])|memory\.(?:enabled|shared|memoryDir|retired)\b|repository-identity|repo_conflict|`project`|`target`/i;
  assert.doesNotMatch(readFileSync(SKILL, 'utf8'), forbidden);
  assert.doesNotMatch(readFileSync(SCRIPT, 'utf8'), forbidden);
  assert.doesNotMatch(formatInstructions(['a', 'b'], ['x/.coda/memory.json：是符号链接']), forbidden);
});
