// lib/declarations.mjs：工作区记忆声明的发现与解析（Level 71 三行契约、路径边界、文件类型与大小、封闭格式、诊断不带内容）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDeclarations } from '../../../plugins/memory/lib/declarations.mjs';

import { interceptFs } from './fs-fixture.mjs';
import { snapshot, temporary } from './helpers.mjs';

const declare = (dir, value) => {
  mkdirSync(join(dir, '.coda'), { recursive: true });
  writeFileSync(join(dir, '.coda', 'memory.json'), typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
};

test('缺工作区根没有声明；有根无 members 只读根下的 .coda/memory.json；缺文件静默跳过', async t => {
  const root = temporary(t);
  for (const missing of [undefined, null, '', 'relative/dir', 42]) assert.deepEqual(await readDeclarations(missing), { names: [], problems: [] });
  assert.deepEqual(await readDeclarations(root), { names: [], problems: [] });
  mkdirSync(join(root, '.coda'));
  assert.deepEqual(await readDeclarations(root), { names: [], problems: [] });
  declare(root, '{\n  "name": "company-knowledge"\n}\n');
  declare(join(root, 'nested'), { name: 'nested-notes' });
  assert.deepEqual(await readDeclarations(root), { names: ['company-knowledge'], problems: [] });
  assert.deepEqual(await readDeclarations(join(root, 'gone')), { names: [], problems: ['工作区根读不了（ENOENT）'] });
});

test('有 members 时只按成员读各自根下的声明：不递归、不读容器根，同名去重、按名字排序；成员缺失静默跳过', async t => {
  const root = temporary(t);
  declare(root, { name: 'container-root' });
  declare(join(root, 'self'), { name: 'zeta' });
  declare(join(root, 'backend'), { name: 'alpha' });
  declare(join(root, 'plugins'), { name: 'zeta' });
  declare(join(root, 'plugins', 'deep'), { name: 'deep' });
  mkdirSync(join(root, 'docs'));
  const before = snapshot(root);
  const found = await readDeclarations(root, ['self', 'backend', 'plugins', 'docs', 'missing']);
  assert.deepEqual(found, { names: ['alpha', 'zeta'], problems: [] });
  assert.deepEqual(snapshot(root), before);
});

test('members 不合规就报错停下，什么都不读，不回退去遍历目录', async t => {
  const root = temporary(t);
  declare(root, { name: 'container-root' });
  declare(join(root, 'self'), { name: 'self-notes' });
  for (const members of [null, 'self', [], ['self', 'self'], ['..'], ['.'], ['a/b'], ['a\\b'], ['.hidden'], [''], [1], ['x'.repeat(256)], { 0: 'self' }]) {
    const found = await readDeclarations(root, members);
    assert.equal(found.invalid, true, JSON.stringify(members));
    assert.deepEqual(found.names, []);
    assert.match(found.problems.join(), /成员清单/);
  }
});

test('成员目录、.coda、memory.json 都不得是符号链接，真实路径须在根内；根本身是链接时按真实路径判断', async t => {
  const base = temporary(t), root = join(base, 'workspace'), outside = join(base, 'outside');
  mkdirSync(root);
  declare(outside, { name: 'outside-notes' });
  symlinkSync(outside, join(root, 'linked-member'), 'dir');
  mkdirSync(join(root, 'linked-coda'));
  symlinkSync(join(outside, '.coda'), join(root, 'linked-coda', '.coda'), 'dir');
  mkdirSync(join(root, 'linked-file', '.coda'), { recursive: true });
  symlinkSync(join(outside, '.coda', 'memory.json'), join(root, 'linked-file', '.coda', 'memory.json'), 'file');
  writeFileSync(join(root, 'plain-file'), '不是目录');
  declare(join(root, 'self'), { name: 'self-notes' });
  const found = await readDeclarations(root, ['self', 'linked-member', 'linked-coda', 'linked-file', 'plain-file']);
  assert.deepEqual(found.names, ['self-notes']);
  assert.deepEqual(found.problems, [
    'linked-member/.coda/memory.json：成员目录是符号链接',
    'linked-coda/.coda/memory.json：.coda是符号链接',
    'linked-file/.coda/memory.json：是符号链接',
    'plain-file/.coda/memory.json：成员目录不是目录',
  ]);
  const alias = join(base, 'alias');
  symlinkSync(root, alias, 'dir');
  assert.deepEqual((await readDeclarations(alias, ['self'])).names, ['self-notes']);
});

test('memory.json 须是不超过 16 KiB 的普通文件，内容恰为 {"name":"<规范名>"}；诊断只给相对路径与原因，不带内容', async t => {
  const root = temporary(t), secret = 'SECRET-内容-不得回显';
  const cases = [
    ['too-large', `{"name":"${'a'.repeat(16 * 1024)}"}`, '超过 16 KiB'],
    ['not-utf8', Buffer.from([0x7b, 0xff, 0x7d]), '不是合法的 UTF-8 JSON'],
    ['not-json', `{"name": ${secret}`, '不是合法的 UTF-8 JSON'],
    ['array', `["${secret}"]`, '格式应为'],
    ['extra-key', { name: 'ok', secret }, '格式应为'],
    ['no-name', { title: secret }, '格式应为'],
    ['null', 'null', '格式应为'],
    ['upper', { name: secret }, '名字须为'],
    ['reserved', { name: 'con' }, '名字须为'],
    ['too-long', { name: 'a'.repeat(65) }, '名字须为'],
    ['not-string', { name: 7 }, '名字须为'],
  ];
  for (const [mount, value] of cases) declare(join(root, mount), value);
  mkdirSync(join(root, 'directory', '.coda', 'memory.json'), { recursive: true });
  mkdirSync(join(root, 'fifo', '.coda'), { recursive: true });
  assert.equal(spawnSync('mkfifo', [join(root, 'fifo', '.coda', 'memory.json')]).status, 0);
  declare(join(root, 'edge'), { name: 'a'.repeat(64) });
  const mounts = [...cases.map(([mount]) => mount), 'directory', 'fifo', 'edge'];
  const found = await readDeclarations(root, mounts);
  assert.deepEqual(found.names, ['a'.repeat(64)]);
  assert.equal(found.problems.length, cases.length + 2);
  cases.forEach(([mount, , reason], i) => {
    assert.ok(found.problems[i].startsWith(`${mount}/.coda/memory.json：`), found.problems[i]);
    assert.ok(found.problems[i].includes(reason), found.problems[i]);
  });
  assert.deepEqual(found.problems.slice(-2), ['directory/.coda/memory.json：不是普通文件', 'fifo/.coda/memory.json：不是普通文件']);
  assert.doesNotMatch(found.problems.join('\n'), new RegExp(secret));
});

test('memory.json 正好 16 KiB 可读、多一字节拒绝；打开前被替换的文件不读；打开后并发增长也至多读入上限加一字节', async t => {
  const root = temporary(t), MAX = 16 * 1024;
  const padded = (name, size) => { const text = JSON.stringify({ name }); return text + ' '.repeat(size - text.length); };
  declare(join(root, 'exact'), padded('exact-limit', MAX));
  declare(join(root, 'over'), padded('over-limit', MAX + 1));
  assert.deepEqual(await readDeclarations(root, ['exact', 'over']), { names: ['exact-limit'], problems: ['over/.coda/memory.json：超过 16 KiB'] });

  const file = mount => join(root, mount, '.coda', 'memory.json');
  declare(join(root, 'swapped'), { name: 'checked' });
  writeFileSync(join(root, 'replacement'), JSON.stringify({ name: 'replaced' }));
  const restore = interceptFs(t, 'open', path => path === file('swapped'), async (open, path, ...args) => {
    renameSync(join(root, 'replacement'), path);
    return open(path, ...args);
  });
  assert.deepEqual(await readDeclarations(root, ['swapped']), { names: [], problems: ['swapped/.coda/memory.json：打开时已不是边界核查过的那个普通文件'] });
  restore();

  declare(join(root, 'growing'), { name: 'growing' });
  let read = 0;
  interceptFs(t, 'open', path => path === file('growing'), async (open, ...args) => {
    const handle = await open(...args), stat = handle.stat.bind(handle), readInto = handle.read.bind(handle);
    handle.stat = async (...input) => {
      const info = await stat(...input);
      appendFileSync(file('growing'), ' '.repeat(MAX * 4));
      return info;
    };
    handle.read = async (...input) => {
      const result = await readInto(...input);
      read += result.bytesRead;
      return result;
    };
    handle.readFile = () => assert.fail('不得无界读入');
    return handle;
  });
  assert.deepEqual(await readDeclarations(root, ['growing']), { names: [], problems: ['growing/.coda/memory.json：超过 16 KiB'] });
  assert.equal(read, MAX + 1);
});

test('真实路径核查通过后、打开之前把 .coda 或成员目录换成指向工作区外的链接：拒绝，不采纳外部声明', async t => {
  const base = temporary(t), root = join(base, 'workspace'), outside = join(base, 'outside');
  mkdirSync(root);
  declare(outside, { name: 'outside-notes' });
  declare(join(root, 'coda-swap'), { name: 'inside-coda' });
  declare(join(root, 'member-swap'), { name: 'inside-member' });
  const swaps = new Map([
    [join(root, 'coda-swap', '.coda', 'memory.json'), [join(root, 'coda-swap', '.coda'), join(outside, '.coda')]],
    [join(root, 'member-swap', '.coda', 'memory.json'), [join(root, 'member-swap'), outside]],
  ]);
  interceptFs(t, 'realpath', path => swaps.has(path), async (realpath, path, ...args) => {
    const real = await realpath(path, ...args), swap = swaps.get(path);
    if (swap) {
      swaps.delete(path);
      renameSync(swap[0], `${swap[0]}-moved`);
      symlinkSync(swap[1], swap[0], 'dir');
    }
    return real;
  });
  assert.deepEqual(await readDeclarations(root, ['coda-swap', 'member-swap']), { names: [], problems: [
    'coda-swap/.coda/memory.json：打开时已不是边界核查过的那个普通文件',
    'member-swap/.coda/memory.json：打开时已不是边界核查过的那个普通文件',
  ] });
});
