// 开场指令（scripts/instructions.mjs）与 Skill（skills/research-memory/SKILL.md）的契约测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOOK_OPERATIONS } from '../../../plugins/memory/lib/definitions.mjs';
import { childEnv, temporary } from './helpers.mjs';

const PLUGIN = fileURLToPath(new URL('../../../plugins/memory/', import.meta.url));
const SCRIPT = join(PLUGIN, 'scripts/instructions.mjs');
const SKILL = join(PLUGIN, 'skills/research-memory/SKILL.md');
const manifest = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8'));
const ADDRESS = 'coda://memory-1book-21/3f04c463-c9d1-44e9-af0c-6df94081109d';
// 在一个仍放着旧声明文件的工作区里运行；父进程的 Node 配置与别的变量都不进入脚本。
function run(t, settings) {
  const root = temporary(t);
  mkdirSync(join(root, '.coda'));
  writeFileSync(join(root, '.coda', 'memory.json'), '{"name":"old-declared"}');
  return spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: 'utf8',
    env: childEnv({ CODA_WORKSPACE: root, ...settings && { CODA_PLUGIN_SETTINGS: JSON.stringify(settings) } }) });
}

test('没选记忆：stdout 零字节，仓里有 .coda/memory.json 也一样', t => {
  for (const settings of [undefined, {}, { 'memory.book': '', 'memory.wakeLines': 96 }]) {
    const child = run(t, settings);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout + child.stderr, '');
  }
});

test('选了记忆：不超过 5 行，写明地址、每次带 target、续读、压缩、子 Agent 红线与 forbidden 的处理，不看仓里的声明', t => {
  const child = run(t, { 'memory.book': ADDRESS });
  assert.equal(child.status, 0, child.stderr);
  assert.ok(child.stdout.trimEnd().split('\n').length <= 5);
  for (const text of [`target=${ADDRESS}`, '每次调用都带 target', 'memory_book_wake，按 next 续读到 awake 为 true', '返回 blocked 时先按 nap', '立刻调 memory_book_nap',
    'memory_book_note', '仓内出处', '子 Agent 不写记忆（不调 note、nap、forget）', '返回 forbidden 就跳过', 'research-memory']) assert.ok(child.stdout.includes(text), text);
  assert.doesNotMatch(child.stdout, /old-declared|memory_engine_/);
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

test('SKILL.md 正文契约：全部工具名、每次带 target、next 原样续读、收到 nap 立刻压缩、子 Agent 红线，没有旧机制的字样', () => {
  const text = readFileSync(SKILL, 'utf8');
  for (const tool of [...BOOK_OPERATIONS.map(name => `memory_book_${name}`), 'memory_engine_create']) assert.ok(text.includes(`\`${tool}\``), tool);
  assert.match(text, /\*\*每次都带 `target`\*\*/);
  for (const field of ['part', 'snapshot', 'digest', 'wakeLines']) assert.match(text, new RegExp(`\`next\`[^\\n]*\`${field}\``));
  assert.match(text, /读到 `awake` 为 `true`/);
  assert.match(text, /`blocked`[^\n]*先按[^\n]*`nap`/);
  assert.match(text, /560 字节/);
  assert.match(text, /\*\*立刻\*\*调 `memory_book_nap`/);
  for (const tool of ['note', 'nap', 'forget']) assert.match(text, new RegExp(`子 Agent[^\\n]*memory_book_${tool}`), tool);
  assert.match(text, /写入时机[^\n]*默认分支[^\n]*更正/);
  assert.match(text, /不能手工编辑/);
  assert.doesNotMatch(text, /memory_engine_(?!create)|memory\.json|disabledNames|name_conflict|holder_offline|discovery_incomplete|name_required|existing/);
});
