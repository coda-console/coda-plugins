// 开场指令（scripts/instructions.mjs）与 Skill（skills/research-memory/SKILL.md）的契约测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPERATIONS } from '../../../plugins/memory/lib/definitions.mjs';
import { readSettings } from '../../../plugins/memory/lib/settings.mjs';
import { openStore } from '../../../plugins/memory/lib/store.mjs';
import { formatInstructions, settingsFromEnv } from '../../../plugins/memory/scripts/instructions.mjs';

import { childEnv, temporary } from './helpers.mjs';

const PLUGIN = fileURLToPath(new URL('../../../plugins/memory/', import.meta.url));
const SCRIPT = join(PLUGIN, 'scripts/instructions.mjs');
const ON = { 'memory.enabled': true };
const manifest = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8'));
const lines = text => text.split('\n').filter(Boolean);
// 只传本用例提供的设置和状态；父进程的 Node 配置也不会进入脚本。
const run = (settings, stateDir) => spawnSync(process.execPath, [SCRIPT], {
  encoding: 'utf8',
  env: childEnv({ CODA_PLUGIN_SETTINGS: settings, CODA_PLUGIN_STATE: stateDir }),
});

test('未启用：输出空串，退出码 0', () => {
  for (const settings of [readSettings(), readSettings({ 'memory.enabled': false }), readSettings({ 'memory.enabled': 'true' }), readSettings({ 'memory.enabled': 1 })]) {
    assert.equal(formatInstructions(settings), '');
  }
  for (const raw of [undefined, '', '{}', '{"memory.enabled":false}', '{"memory.enabled":"true"}', '{坏的', 'null']) {
    const child = run(raw);
    assert.equal(child.status, 0, String(raw));
    assert.equal(child.stdout, '', String(raw));
  }
});

test('启动指令子进程不继承调用者的设置和 Node 参数', t => {
  const variables = {
    CODA_PLUGIN_SETTINGS: JSON.stringify(ON),
    CODA_PLUGIN_STATE: join(temporary(t), '意外状态目录'),
    NODE_OPTIONS: '--require=/memory-test-missing-parent-preload.cjs',
  };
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

test('启用：含 memory_engine_wake、本机存放、写入时机、省略 target、子 Agent 红线、Skill 名，行数不超过 5', () => {
  const text = formatInstructions(readSettings(ON));
  assert.match(text, /memory_engine_wake/);
  assert.match(text, /awake/);
  assert.match(text, /插件状态目录/);
  assert.match(text, /同一 Git 仓库/);
  assert.match(text, /不随仓库提交、没有备份/);
  assert.match(text, /默认分支/);
  assert.doesNotMatch(text, /\.memory|随仓库提交[，；]|git diff/);
  assert.match(text, /memory_engine_nap/);
  assert.match(text, /nap/);
  assert.match(text, /省略 target/);
  assert.match(text, /子 Agent 不得写记忆（不调 note、nap、forget）/);
  assert.match(text, /research-memory/);
  assert.ok(lines(text).length >= 1 && lines(text).length <= 5, text);
  // 先 wake，最后才是红线与 Skill。
  assert.ok(text.indexOf('memory_engine_wake') < text.indexOf('子 Agent'));
  assert.ok(text.indexOf('子 Agent') < text.indexOf('research-memory'));
  // 不留旧引擎的说法。
  assert.doesNotMatch(text, /items\/|refs|mnemon|memory_engine_(?:search|get|remember|link|archive)/);
});

test('启用：旧仓内记忆目录的设置不进指令，仍不超过 5 行', () => {
  const text = formatInstructions(readSettings({ ...ON, 'memory.memoryDir': 'notes/memory' }));
  assert.doesNotMatch(text, /notes\/memory|\.memory/);
  assert.ok(lines(text).length <= 5);
  const child = run('{"memory.enabled":true,"memory.memoryDir":"research/mem"}');
  assert.equal(child.status, 0);
  assert.doesNotMatch(child.stdout, /research\/mem/);
  assert.ok(lines(child.stdout).length <= 5);
});

test('openStore 归一安全相对目录、拒绝越界和跨平台非法写法；开场指令不校验目录', async t => {
  const repo = temporary(t);
  for (const dir of ['cache/../.memory', 'C:/memory', 'd:memory', '//server/share', '\\\\server\\share',
    'a\\b', 'a\0b', '/abs', '../outside', './C:/memory', ' ./d:memory ', '  /abs ', '', '.', './']) {
    const settings = readSettings({ ...ON, 'memory.memoryDir': dir });
    assert.match(formatInstructions(settings), /memory_engine_wake/, JSON.stringify(dir));
    await assert.rejects(openStore(repo, dir, settings), { code: 'memory_dir_invalid' }, JSON.stringify(dir));
  }
  for (const [dir, expected] of [['notes/memory/', 'notes/memory'], ['./x', 'x'], ['a//./b//', 'a/b'],
    ['  memory ', 'memory'], ['研究/..记录', '研究/..记录']]) {
    const settings = readSettings({ ...ON, 'memory.memoryDir': dir });
    const store = await openStore(repo, settings.memoryDir, settings);
    assert.equal(store.rel, expected);
    assert.equal(store.dir, join(repo, expected));
  }
});

test('非法记忆目录：开场指令照常给出正常指引，不提示配置有误', () => {
  for (const dir of ['/', '/abs/dir', '../outside', '..', '.', 'a\\b']) {
    const text = formatInstructions(readSettings({ ...ON, 'memory.memoryDir': dir }));
    assert.match(text, /memory_engine_wake/, dir);
    assert.doesNotMatch(text, /设置有误/, dir);
    assert.ok(lines(text).length <= 5, dir);
    const child = run(JSON.stringify({ 'memory.enabled': true, 'memory.memoryDir': dir }));
    assert.equal(child.status, 0, dir);
    assert.match(child.stdout, /memory_engine_wake/, dir);
    assert.doesNotMatch(child.stdout, /设置有误/, dir);
  }
  // 没启用时，非法目录也不输出任何东西。
  assert.equal(run('{"memory.memoryDir":"../outside"}').stdout, '');
});

test('settingsFromEnv：非法 JSON 与非对象回退默认，目录层的 enabled 照常生效', () => {
  for (const raw of ['{坏的', 'null', '[1]', '"x"', '']) assert.deepEqual(settingsFromEnv(raw), readSettings(), String(raw));
  assert.equal(settingsFromEnv('{"memory.enabled":true}').enabled, true);
  assert.equal(settingsFromEnv('{"memory.memoryDir":"m"}').memoryDir, 'm');
});

test('机器层 memoryDir 优先于目录层覆盖；机器层缺失或损坏时退回目录层', t => {
  const stateDir = temporary(t);
  writeFileSync(join(stateDir, 'machine-settings.json'), JSON.stringify({ memoryDir: 'machine-mem' }));
  const overridden = run('{"memory.enabled":true,"memory.memoryDir":"directory-mem"}', stateDir);
  assert.equal(overridden.status, 0);
  assert.match(overridden.stdout, /memory_engine_wake/);
  assert.equal(settingsFromEnv('{"memory.memoryDir":"directory-mem"}', stateDir).memoryDir, 'machine-mem');
  // 机器层的 enabled 不存在：开关仍按目录层。
  assert.equal(run('{"memory.enabled":false}', stateDir).stdout, '');
  // 机器层的值非法：开场指令照常给出，由工具在导入时报错。
  writeFileSync(join(stateDir, 'machine-settings.json'), JSON.stringify({ memoryDir: '../outside' }));
  assert.match(run('{"memory.enabled":true,"memory.memoryDir":"directory-mem"}', stateDir).stdout, /memory_engine_wake/);
  assert.equal(settingsFromEnv('{"memory.memoryDir":"directory-mem"}', stateDir).memoryDir, '../outside');
  // 文件损坏：退回目录层。
  writeFileSync(join(stateDir, 'machine-settings.json'), '{坏的');
  assert.match(run('{"memory.enabled":true,"memory.memoryDir":"directory-mem"}', stateDir).stdout, /memory_engine_wake/);
  // 状态目录里没有这份文件：同样退回目录层。
  assert.match(run('{"memory.enabled":true,"memory.memoryDir":"directory-mem"}', temporary(t)).stdout, /memory_engine_wake/);
});

test('清单：skills、instructions、files 指向真实存在的文件', () => {
  const { skills, instructions } = manifest.contributes;
  assert.deepEqual(skills, ['skills/research-memory']);
  for (const skill of skills) assert.ok(existsSync(join(PLUGIN, skill, 'SKILL.md')), skill);
  assert.equal(instructions.command, '"$CODA_NODE" "$CODA_PLUGIN_PATH/scripts/instructions.mjs"');
  assert.ok(existsSync(SCRIPT));
  for (const file of manifest.files) assert.ok(existsSync(join(PLUGIN, file)), file);
});

test('SKILL.md：frontmatter 完整，name 与目录一致，description 讲 OptMem 用法', () => {
  const text = readFileSync(join(PLUGIN, 'skills/research-memory/SKILL.md'), 'utf8');
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(match, '缺少 frontmatter');
  assert.match(match[1], /^name: research-memory$/m);
  const description = /^description: (\S.*)$/m.exec(match[1])?.[1];
  assert.ok(description && description.length >= 20, 'description 太短');
  assert.match(description, /OptMem/);
  assert.match(description, /wake/);
  assert.match(description, /nap/);
});

test('SKILL.md 正文契约：7 个工具名、wake 至 awake、收到 nap 立刻压缩、出处写法', () => {
  const text = readFileSync(join(PLUGIN, 'skills/research-memory/SKILL.md'), 'utf8');
  assert.deepEqual(OPERATIONS, ['wake', 'note', 'nap', 'recall', 'zoom', 'forget', 'where']);
  for (const name of OPERATIONS) assert.ok(text.includes(`memory_engine_${name}`), name);
  assert.match(text, /省略 `target`/);
  // wake：分页直到 awake，阻塞时先 nap。
  assert.match(text, /`part`/);
  assert.match(text, /`snapshot`/);
  assert.match(text, /直到 `awake` 为 `true`/);
  assert.match(text, /`blocked`[^\n]*先按[^\n]*`nap`/);
  // note：单行、560 字节、仓内出处。
  assert.match(text, /560 字节/);
  assert.match(text, /\[docs\/[^\]]+\]/);
  assert.match(text, /仓内出处/);
  // nap：立刻压缩，size ≤ 16 读原文、> 16 读两半摘要，limit。
  assert.match(text, /立刻[^\n]*`memory_engine_nap`/);
  assert.match(text, /`size ≤ 16`/);
  assert.match(text, /`size > 16`/);
  assert.match(text, /`limit`/);
  // recall / zoom / forget。
  assert.match(text, /`memory_engine_recall`[^\n]*正则/);
  assert.match(text, /`memory_engine_zoom`[^\n]*下钻/);
  assert.match(text, /`memory_engine_forget`[\s\S]*`memory_engine_nap`[\s\S]*重建/);
  // LOG.txt 与 TREE 不能手工编辑。
  assert.match(text, /`LOG\.txt`/);
  assert.match(text, /`TREE\/`/);
  assert.match(text, /不能手工编辑/);
  assert.match(text, /行尾空格/);
});

test('SKILL.md 红线：子 Agent 不写记忆，只在已启用研究记忆的研究仓用', () => {
  const text = readFileSync(join(PLUGIN, 'skills/research-memory/SKILL.md'), 'utf8');
  assert.match(text, /子 Agent 红线/);
  assert.match(text, /不得写记忆/);
  for (const tool of ['note', 'nap', 'forget']) assert.match(text, new RegExp(`子 Agent[^\\n]*memory_engine_${tool}`), tool);
  assert.match(text, /代码仓红线/);
  assert.match(text, /已启用研究记忆的研究仓/);
  assert.match(text, /不再往仓库里写文件/);
  assert.match(text, /不随仓库提交，没有备份/);
  assert.match(text, /重新注册项目会换项目 ID/);
  assert.match(text, /写入时机[^\n]*默认分支[^\n]*更正/);
  assert.doesNotMatch(text, /绝不擅自创建|跟着工作树走|只在一条分支上写|git diff/);
});

test('SKILL.md 与开场指令不含旧引擎的残留字样', () => {
  const forbidden = /mnemon|embedding|sqlite|autoSync|syncSchedule|lazySync|pull_request|appendToId|supersedes|memory_engine_(?:search|get|remember|link|archive)(?![\w])/i;
  const skill = readFileSync(join(PLUGIN, 'skills/research-memory/SKILL.md'), 'utf8');
  assert.doesNotMatch(skill, forbidden);
  assert.doesNotMatch(readFileSync(SCRIPT, 'utf8'), forbidden);
  assert.doesNotMatch(formatInstructions(readSettings(ON)), forbidden);
});
