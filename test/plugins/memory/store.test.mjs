import assert from 'node:assert/strict';
import {
  appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { CONFIG_FILE, DEFAULT_MEMORY_DIR, KNOBS, LOG_FILE, LOG_REC, TREE_DIR, TREE_REC } from '../../../plugins/memory/lib/definitions.mjs';
import { encodeLog, encodeTree } from '../../../plugins/memory/lib/optmem.mjs';
import { withProjectLock } from '../../../plugins/memory/lib/queue.mjs';
import { wake } from '../../../plugins/memory/lib/service.mjs';
import {
  importLegacy, logAppend, logCount, logExists, logPrepare, logScan, logSlice, openStore, repoBind, repoGet, treeCount, treeDrop, treeGet, treePut,
} from '../../../plugins/memory/lib/store.mjs';

const date = '2026-11-29';
const first = { lo: 0, hi: 2 }, second = { lo: 2, hi: 4 };
const corrupt = { code: 'store_corrupt' }, invalid = { code: 'invalid_argument' };

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'memory-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), dir = join(repo, DEFAULT_MEMORY_DIR), state = join(root, 'state');
  mkdirSync(repo);
  mkdirSync(state);
  return {
    root, repo, state, dir, log: join(dir, LOG_FILE), tree: join(dir, TREE_DIR), config: join(dir, CONFIG_FILE),
    open: (rel = DEFAULT_MEMORY_DIR, options = {}) => openStore(repo, rel, options),
    locked: fn => withProjectLock(state, 'research', fn),
  };
}

// 同时比较名字、类型、链接目标和文件字节；mtime 还可发现把相同内容重写一遍的情况。
function snapshot(path) {
  const info = lstatSync(path, { bigint: true });
  if (info.isSymbolicLink()) return { target: readlinkSync(path), mtime: info.mtimeNs };
  if (info.isDirectory()) {
    const entries = readdirSync(path).sort().map(name => [name, snapshot(join(path, name))]);
    return { entries, mtime: info.mtimeNs };
  }
  return { bytes: readFileSync(path), mtime: info.mtimeNs };
}

test('空库的全部只读操作不创建目录，过短的日志快照报错', async t => {
  const w = workspace(t);
  const before = snapshot(w.repo);
  const store = await w.open('notes/nested');
  assert.equal(await logCount(store), 0);
  assert.deepEqual(await logSlice(store, 0, 0), []);
  assert.deepEqual(await Array.fromAsync(logScan(store, 0)), []);
  await assert.rejects(logSlice(store, 0, 1), corrupt);
  await assert.rejects(Array.fromAsync(logScan(store, 1)), corrupt);
  assert.equal(await treeCount(store, 2), 0);
  assert.equal(await treeGet(store, first), null);
  assert.deepEqual(snapshot(w.repo), before);
});

test('定宽日志与树按字节 seek，中文长文本与出处逐字读回', async t => {
  const w = workspace(t), store = await w.open();
  const reference = '[docs/x.md]';
  const texts = ['汉'.repeat(186), '研'.repeat(183) + reference, '究'.repeat(180) + ' ' + reference, '𠮷🧠'];
  assert.equal(Buffer.byteLength(texts[1]), 560);
  await w.locked(async lock => {
    for (const [id, text] of texts.entries()) {
      assert.equal(await logAppend(store, lock, date, text), id);
      assert.equal(statSync(w.log).size, (id + 1) * 600);
    }
    for (const [i, block] of [first, second].entries()) {
      assert.equal(await treePut(store, lock, block, texts[i]), true);
      assert.equal(statSync(join(w.tree, '2')).size, (i + 1) * 568);
    }
    const before = snapshot(w.repo);
    const tooLong = texts[0] + reference;
    assert.equal(Buffer.byteLength(tooLong), 569);
    await assert.rejects(logAppend(store, lock, date, tooLong), { ...invalid, message: /569.*560/ });
    assert.deepEqual(snapshot(w.repo), before);
  });
  const before = snapshot(w.repo);
  const log = readFileSync(w.log), tree = readFileSync(join(w.tree, '2'));
  for (let i = 1; i <= texts.length; i++) assert.equal(log[i * 600 - 1], 0x0a);
  for (let i = 1; i <= 2; i++) assert.equal(tree[i * 568 - 1], 0x0a);
  const entries = texts.map((text, id) => ({ id, date, text }));
  assert.equal(await logCount(store), entries.length);
  assert.deepEqual(await logSlice(store, 1, 3), entries.slice(1, 3));
  assert.deepEqual(await Array.fromAsync(logScan(store, entries.length)), entries);
  assert.equal(await treeCount(store, 2), 2);
  assert.equal(await treeGet(store, first), texts[0]);
  assert.equal(await treeGet(store, second), texts[1]);
  assert.deepEqual(snapshot(w.repo), before);
});

test('按 I3 读取已有的 600 字节记录，186 个汉字与出处原样返回', async t => {
  const w = workspace(t);
  mkdirSync(w.dir);
  const text = '汉'.repeat(186) + '[docs/x.md]';
  const line = Buffer.from(`#0 ${date} ${text}`);
  // 单独构造已有磁盘记录。写入口的 560 字节上限由上一用例验证。
  writeFileSync(w.log, Buffer.concat([line, Buffer.alloc(LOG_REC - line.length - 1, 0x20), Buffer.from('\n')]));
  const before = snapshot(w.repo), store = await w.open();
  const expected = [{ id: 0, date, text }];
  assert.deepEqual(await logSlice(store, 0, 1), expected);
  assert.deepEqual(await Array.fromAsync(logScan(store, 1)), expected);
  assert.deepEqual(snapshot(w.repo), before);
});

test('流式读固定快照，扫描跨过多个读块时并发追加也不越过快照', async t => {
  const w = workspace(t), store = await w.open(), T = 5000;
  mkdirSync(w.dir);
  const texts = Array.from({ length: T }, (_, id) => '第' + id + '条🧠');
  writeFileSync(w.log, Buffer.concat(texts.map((text, id) => encodeLog(id, date, text))));
  let count = 0;
  for await (const record of logScan(store, T)) {
    assert.deepEqual(record, { id: count, date, text: texts[count] });
    if (++count === 1) assert.equal(await w.locked(lock => logAppend(store, lock, date, '快照之后')), T);
  }
  assert.equal(count, T);
  assert.equal(await logCount(store), T + 1);
});

test('日志残尾只在追加时修复，截在 UTF-8 字符中间也能找回正确编号', async t => {
  const w = workspace(t), store = await w.open();
  mkdirSync(w.dir);
  for (const entries of [[], ['已有🧠', '已有𠮷']]) {
    const prefix = Buffer.concat(entries.map((text, id) => encodeLog(id, date, text)));
    const id = entries.length;
    const partial = encodeLog(id, date, '汉').subarray(0, Buffer.byteLength(`#${id} ${date} `) + 1);
    for (const tail of [Buffer.from('partial'), partial]) {
      writeFileSync(w.log, Buffer.concat([prefix, tail]));
      const before = snapshot(w.repo);
      assert.equal(await logCount(store), id);
      const expected = entries.map((text, i) => ({ id: i, date, text }));
      assert.deepEqual(await logSlice(store, 0, id), expected);
      assert.deepEqual(await Array.fromAsync(logScan(store, id)), expected);
      await assert.rejects(logSlice(store, 0, id + 1), corrupt);
      await assert.rejects(Array.fromAsync(logScan(store, id + 1)), corrupt);
      await assert.rejects(w.locked(lock => logAppend(store, lock, 'bad-date', '新记录')), invalid);
      assert.deepEqual(snapshot(w.repo), before);
      assert.equal(await w.locked(lock => logAppend(store, lock, date, '新记录')), id);
      assert.deepEqual(readFileSync(w.log), Buffer.concat([prefix, encodeLog(id, date, '新记录')]));
    }
  }
});

test('320 宽、编号错位、编辑器删行尾空格均报损坏，修复候选残尾也保留原字节', async t => {
  const w = workspace(t), store = await w.open();
  mkdirSync(w.dir);
  const good = encodeLog(0, date, '原文');
  const legacy = Buffer.alloc(320, 0x20);
  legacy.write('#0 ' + date + ' 旧宽度');
  legacy[319] = 0x0a;
  const shortened = Buffer.concat([good.subarray(0, -2), Buffer.from('\n')]);
  const duplicate = Buffer.concat([good, encodeLog(0, date, '第二条却重复 #0')]);
  const cases = [
    legacy, Buffer.concat(Array(15).fill(legacy)), duplicate, Buffer.concat([duplicate, Buffer.from('tail')]),
    shortened, Buffer.concat([good, shortened]), Buffer.from('#0 ' + date + ' 旧记录\n'),
  ];
  for (const bytes of cases) {
    writeFileSync(w.log, bytes);
    const before = snapshot(w.repo);
    // 旧仓内记忆损坏：首次导入就报错，什么都不进项目级记忆。
    await assert.rejects(wake({ projectId: 'research', repoDir: w.repo, stateDir: w.state, settings: { memoryDir: DEFAULT_MEMORY_DIR } }), corrupt);
    assert.equal(existsSync(join(w.state, 'projects', 'research', 'memory')), false);
    const prefixCount = Math.floor(bytes.length / LOG_REC);
    if (bytes.subarray(prefixCount * LOG_REC).includes(0x0a)) {
      await assert.rejects(logCount(store), corrupt);
      for (const count of new Set([0, prefixCount])) {
        await assert.rejects(logSlice(store, 0, count), corrupt);
        await assert.rejects(Array.fromAsync(logScan(store, count)), corrupt);
      }
    }
    await assert.rejects(logSlice(store, 0, Math.ceil(bytes.length / LOG_REC)), corrupt);
    await assert.rejects(w.locked(lock => logAppend(store, lock, date, '新记录')), corrupt);
    assert.deepEqual(snapshot(w.repo), before);
  }
});

test('树的残尾读作未建；前置块缺失、已建或文本无效时不修尾，匹配稠密前缀才追加', async t => {
  const w = workspace(t), store = await w.open();
  const beforeCreating = snapshot(w.repo);
  assert.equal(await w.locked(lock => treePut(store, lock, second, '跳过前块')), false);
  assert.deepEqual(snapshot(w.repo), beforeCreating);
  mkdirSync(w.tree, { recursive: true });
  const file = join(w.tree, '2'), prefix = encodeTree('第一块');
  writeFileSync(file, Buffer.concat([prefix, encodeTree('🧠').subarray(0, 2)]));
  const before = snapshot(w.repo);
  assert.equal(await treeCount(store, 2), 1);
  assert.equal(await treeGet(store, first), '第一块');
  assert.equal(await treeGet(store, second), null);
  await w.locked(async lock => {
    chmodSync(file, 0o444);
    assert.equal(await treePut(store, lock, first, '重复'), false);
    assert.equal(await treePut(store, lock, { lo: 4, hi: 6 }, '缺块'), false);
    chmodSync(file, 0o644);
    await assert.rejects(treePut(store, lock, second, ' 非规范'), invalid);
    assert.deepEqual(snapshot(w.repo), before);
    assert.equal(await treePut(store, lock, second, '补齐🧠'), true);
  });
  assert.deepEqual(readFileSync(file), Buffer.concat([prefix, encodeTree('补齐🧠')]));
  assert.equal(await treeGet(store, second), '补齐🧠');
});

test('坏摘要报块号与 forget 补救方式，仍可丢弃和重建', async t => {
  const w = workspace(t), store = await w.open();
  mkdirSync(w.tree, { recursive: true });
  const file = join(w.tree, '2'), prefix = encodeTree('完好');
  for (const bad of [Buffer.alloc(TREE_REC, 0xff), Buffer.concat([Buffer.alloc(TREE_REC - 1, 0x20), Buffer.from('\n')])]) {
    writeFileSync(file, Buffer.concat([prefix, bad]));
    const before = snapshot(w.repo);
    await assert.rejects(treeGet(store, second), { code: 'summary_corrupt', message: /2-3.*memory_engine_forget/ });
    assert.deepEqual(snapshot(w.repo), before);
    await w.locked(async lock => {
      assert.deepEqual(await treeDrop(store, lock, second, 4), [second]);
      assert.deepEqual(readFileSync(file), prefix);
      assert.equal(await treePut(store, lock, second, '重建'), true);
    });
    assert.equal(await treeGet(store, second), '重建');
  }
});

test('树层短记录含换行时读取和追加报损坏，forget 可连同子层和父层后缀一起丢弃', async t => {
  const w = workspace(t), store = await w.open();
  mkdirSync(w.tree, { recursive: true });
  const child = join(w.tree, '2');
  const layer = join(w.tree, '4'), prefix = encodeTree('父块');
  const badTail = Buffer.from('被删掉行尾空格的摘要\n');
  for (const count of [0, 1]) {
    writeFileSync(child, encodeTree('子块'));
    writeFileSync(layer, count ? Buffer.concat([prefix, badTail]) : badTail);
    const before = snapshot(w.repo), block = { lo: 4 * count, hi: 4 * count + 4 };
    const damaged = { code: 'summary_corrupt' };
    await assert.rejects(treeCount(store, 4), damaged);
    await assert.rejects(treeGet(store, block), damaged);
    await assert.rejects(treeGet(store, { lo: 0, hi: 4 }), damaged);
    await w.locked(async lock => {
      await assert.rejects(treePut(store, lock, block, '新摘要'), damaged);
      assert.deepEqual(snapshot(w.repo), before);
      const dropped = await treeDrop(store, lock, first, 8);
      assert.deepEqual(dropped, [first, { lo: 0, hi: 4 }, ...(count ? [block] : [])]);
    });
    assert.equal(statSync(child).size, 0);
    assert.equal(statSync(layer).size, 0);
  }
});

test('forget 可从指定块清除仅剩的短记录，保留此前的完整摘要', async t => {
  const w = workspace(t), store = await w.open();
  mkdirSync(w.tree, { recursive: true });
  const file = join(w.tree, '2'), prefix = encodeTree('保留');
  for (const tail of [Buffer.from('少了行尾空格\n'), encodeTree('🧠').subarray(0, 2)]) {
    writeFileSync(file, Buffer.concat([prefix, tail]));
    assert.deepEqual(await w.locked(lock => treeDrop(store, lock, second, 4)), [second]);
    assert.deepEqual(readFileSync(file), prefix);
  }
});

test('forget 在任何截断前校验各层保留区，指出应先丢弃的坏块', async t => {
  const w = workspace(t), store = await w.open();
  mkdirSync(w.tree, { recursive: true });
  const leaves = join(w.tree, '2'), parents = join(w.tree, '4');
  writeFileSync(leaves, Buffer.concat(Array(8).fill(encodeTree('子块'))));
  const firstParent = encodeTree('第一个父块');
  // 4-7 落在 12-13 的截断边界前。覆盖中间的坏定宽记录和提前结束的坏短记录。
  for (const suffix of [Buffer.concat([Buffer.alloc(TREE_REC, 0xff), encodeTree('第三个父块'), encodeTree('待丢弃')]),
    Buffer.from('删掉了行尾空格\n')]) {
    writeFileSync(parents, Buffer.concat([firstParent, suffix]));
    const before = snapshot(w.repo);
    await assert.rejects(w.locked(lock => treeDrop(store, lock, { lo: 12, hi: 14 }, 16)),
      { code: 'summary_corrupt', message: /memory_engine_forget.*4-7/ });
    assert.deepEqual(snapshot(w.repo), before);
    await w.locked(lock => treeDrop(store, lock, { lo: 4, hi: 8 }, 16));
    assert.deepEqual(readFileSync(parents), firstParent);
  }
});

test('forget 按层截断同层后续兄弟与祖先，返回丢弃顺序，日志和低层保留', async t => {
  const w = workspace(t), store = await w.open(), T = 16;
  mkdirSync(w.dir);
  const log = Buffer.concat(Array.from({ length: T }, (_, i) => encodeLog(i, date, '第' + i + '条')));
  writeFileSync(w.log, log);
  await w.locked(async lock => {
    for (let size = 2; size <= T; size *= 2) {
      for (let lo = 0; lo < T; lo += size) {
        assert.equal(await treePut(store, lock, { lo, hi: lo + size }, '块' + lo), true);
      }
    }
    const low = readFileSync(join(w.tree, '2'));
    const keep = readFileSync(join(w.tree, '4')).subarray(0, TREE_REC);
    appendFileSync(join(w.tree, '4'), Buffer.from('残尾'));
    const target = { lo: 4, hi: 8 };
    const dropped = await treeDrop(store, lock, target, T);
    assert.deepEqual(dropped, [target, { lo: 8, hi: 12 }, { lo: 12, hi: 16 },
      { lo: 0, hi: 8 }, { lo: 8, hi: 16 }, { lo: 0, hi: 16 }]);
    assert.deepEqual(readFileSync(join(w.tree, '2')), low);
    assert.deepEqual(readFileSync(join(w.tree, '4')), keep);
    for (const size of [8, 16]) assert.equal(statSync(join(w.tree, String(size))).size, 0);
    assert.deepEqual(await treeDrop(store, lock, target, T), []);
    for (const block of dropped) assert.equal(await treePut(store, lock, block, '重建'), true);
  });
  assert.deepEqual(readFileSync(w.log), log);
});

test('forget 在改动第一层前检查所有上层，遇到坏类型保留整棵树', async t => {
  const w = workspace(t), store = await w.open();
  mkdirSync(w.tree, { recursive: true });
  writeFileSync(join(w.tree, '2'), Buffer.concat([encodeTree('甲'), encodeTree('乙'), Buffer.from('尾')]));
  writeFileSync(join(w.tree, '4'), encodeTree('父'));
  mkdirSync(join(w.tree, '8'));
  const before = snapshot(w.repo);
  await assert.rejects(w.locked(lock => treeDrop(store, lock, first, 8)), { ...corrupt, message: /TREE[/\\]8/ });
  assert.deepEqual(snapshot(w.repo), before);
});

test('memoryDir 必须是仓内相对目录，错误发生在创建文件之前', async t => {
  const w = workspace(t), before = snapshot(w.repo);
  for (const rel of [null, '', '   ', '.', '..', '../outside', 'nested/../../outside', 'a/../b', '/abs',
    '  /abs ', 'a\\b', 'C:/abs', '含\0空字节']) {
    await assert.rejects(w.open(rel), { code: 'memory_dir_invalid' }, JSON.stringify(rel));
  }
  assert.deepEqual(snapshot(w.repo), before);
});

test('记忆目录或最深已存在祖先指向仓外、链接悬空时均拒绝', async t => {
  const w = workspace(t), outside = join(w.root, 'repo-outside');
  mkdirSync(outside);
  for (const target of [outside, join(outside, 'missing')]) {
    symlinkSync(target, w.dir, 'dir');
    const before = snapshot(w.repo), outsideBefore = snapshot(outside);
    for (const rel of [DEFAULT_MEMORY_DIR, DEFAULT_MEMORY_DIR + '/missing/deeper']) {
      await assert.rejects(w.open(rel), { code: 'memory_dir_outside' });
    }
    assert.deepEqual(snapshot(w.repo), before);
    assert.deepEqual(snapshot(outside), outsideBefore);
    rmSync(w.dir);
  }
});

test('仓内链接可读写，Store 保留用户选择的路径；链接改指仓外后旧 Store 也重新校验', async t => {
  const w = workspace(t), inner = join(w.repo, 'inner'), outside = join(w.root, 'outside');
  mkdirSync(inner);
  mkdirSync(outside);
  const repoAlias = join(w.root, 'checkout');
  symlinkSync(w.repo, repoAlias, 'dir');
  symlinkSync(inner, w.dir, 'dir');
  const rel = DEFAULT_MEMORY_DIR + '/nested';
  const store = await openStore(repoAlias, rel, {});
  assert.equal(store.rel, rel);
  assert.equal(store.dir, join(repoAlias, rel));
  assert.equal(existsSync(join(inner, 'nested')), false);
  assert.equal(await w.locked(lock => logAppend(store, lock, date, '从别名写')), 0);
  assert.deepEqual(readFileSync(join(inner, 'nested', LOG_FILE)), encodeLog(0, date, '从别名写'));
  assert.deepEqual(await logSlice(store, 0, 1), [{ id: 0, date, text: '从别名写' }]);
  rmSync(w.dir);
  symlinkSync(outside, w.dir, 'dir');
  const before = snapshot(outside);
  await assert.rejects(logCount(store), { code: 'memory_dir_outside' });
  await assert.rejects(w.locked(lock => logAppend(store, lock, date, '拒绝')), { code: 'memory_dir_outside' });
  assert.deepEqual(snapshot(outside), before);
});

test('记忆目录与祖先须为目录，LOG.txt、config、TREE 的类型与符号链接逐一校验', async t => {
  const w = workspace(t);
  writeFileSync(w.dir, '普通文件');
  await assert.rejects(w.open(), corrupt);
  await assert.rejects(w.open(DEFAULT_MEMORY_DIR + '/nested'), corrupt);
  rmSync(w.dir);
  mkdirSync(w.dir);
  const target = join(w.root, 'target');
  writeFileSync(target, '真实文件');
  for (const path of [w.log, w.tree, w.config]) {
    for (const destination of [path === w.tree ? w.root : target, join(w.root, 'missing')]) {
      symlinkSync(destination, path, path === w.tree ? 'dir' : 'file');
      const before = snapshot(w.repo);
      await assert.rejects(w.open(), corrupt);
      assert.deepEqual(snapshot(w.repo), before);
      rmSync(path);
    }
    if (path === w.tree) writeFileSync(path, '应当是目录');
    else mkdirSync(path);
    await assert.rejects(w.open(), corrupt);
    rmSync(path, { recursive: true });
  }
});

test('读写时再次 lstat 日志、TREE 和树层，链接目标的字节保留', async t => {
  const w = workspace(t), store = await w.open(), outside = join(w.root, 'outside');
  mkdirSync(w.dir);
  mkdirSync(outside);
  writeFileSync(join(outside, LOG_FILE), encodeLog(0, date, '外部日志'));
  writeFileSync(join(outside, '2'), encodeTree('外部摘要'));
  const before = snapshot(outside);
  symlinkSync(join(outside, LOG_FILE), w.log, 'file');
  await assert.rejects(logCount(store), corrupt);
  await assert.rejects(logSlice(store, 0, 1), corrupt);
  await assert.rejects(Array.fromAsync(logScan(store, 1)), corrupt);
  await assert.rejects(w.locked(lock => logAppend(store, lock, date, '拒绝')), corrupt);
  for (const linkTree of [true, false]) {
    if (linkTree) symlinkSync(outside, w.tree, 'dir');
    else {
      mkdirSync(w.tree);
      symlinkSync(join(outside, '2'), join(w.tree, '2'), 'file');
    }
    const repoBefore = snapshot(w.repo);
    await assert.rejects(treeCount(store, 2), corrupt);
    await assert.rejects(treeGet(store, first), corrupt);
    await assert.rejects(w.locked(lock => treePut(store, lock, second, '拒绝')), corrupt);
    await assert.rejects(w.locked(lock => treeDrop(store, lock, first, 2)), corrupt);
    assert.deepEqual(snapshot(w.repo), repoBefore);
    rmSync(w.tree, { recursive: true });
  }
  assert.deepEqual(snapshot(outside), before);
});

test('四个写入口首先断言锁凭证；未获锁、锁已释放或输入无效都不建库', async t => {
  const w = workspace(t), store = await w.open(), before = snapshot(w.repo);
  const released = await w.locked(lock => lock);
  for (const lock of [undefined, null, { held: false }, released]) {
    for (const call of [() => logAppend(null, lock, '', ''), () => treePut(null, lock, null, ''),
      () => treeDrop(null, lock, null, 2), () => importLegacy(null, lock, '', '')]) {
      await assert.rejects(call, { name: 'AssertionError' });
    }
  }
  await w.locked(async lock => {
    await assert.rejects(logAppend(store, lock, 'bad-date', '新记录'), invalid);
    await assert.rejects(logAppend(store, lock, date, ' 非规范'), invalid);
    await assert.rejects(treePut(store, lock, first, '\ud800'), invalid);
  });
  assert.deepEqual(snapshot(w.repo), before);
});

test('logPrepare 独占建出空 LOG.txt 作已准备标记：需要锁凭证，已存在不改，之后照常追加', async t => {
  const w = workspace(t), store = await w.open();
  assert.equal(await logExists(store), false);
  await assert.rejects(logPrepare(store, null), { name: 'AssertionError' });
  assert.equal(await logExists(store), false);
  await w.locked(lock => logPrepare(store, lock));
  assert.equal(await logExists(store), true);
  assert.equal(readFileSync(w.log).length, 0);
  assert.equal(await logCount(store), 0);
  const before = snapshot(w.dir);
  await w.locked(lock => logPrepare(store, lock));
  assert.deepEqual(snapshot(w.dir), before);
  assert.equal(await w.locked(lock => logAppend(store, lock, date, '准备后的第一条')), 0);
});

test('REPO 归属：完整写入暂存后原子发布，中断不留半份、可原样重试；有效归属不可覆盖，坏文件如实报损坏', async t => {  const w = workspace(t), store = await w.open();
  assert.equal(await repoGet(store), null);
  await w.locked(lock => logAppend(store, lock, date, '第一条'));
  const digest = 'a'.repeat(32);
  // 发布那一步失败：REPO 没有出现（没有半份归属）、暂存清掉，日志原样，重试即成。
  const rename = fsp.rename;
  const fail = t.mock.method(fsp, 'rename', async (from, to, ...args) => {
    if (to.endsWith('memory/REPO')) throw Object.assign(new Error('发布失败'), { code: 'EIO' });
    return rename(from, to, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(w.locked(lock => repoBind(store, lock, digest)), { code: 'EIO' });
  } finally { fail.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(existsSync(join(w.dir, 'REPO')), false);
  assert.deepEqual(readdirSync(w.dir).filter(name => name.includes('.tmp')), []);
  assert.equal(await logCount(store), 1);
  assert.equal(await w.locked(lock => repoBind(store, lock, digest)), digest);
  assert.equal(readFileSync(join(w.dir, 'REPO'), 'utf8'), `${digest}\n`);
  assert.equal(await repoGet(store), digest);
  // 归属一经写下不改：再 bind 别的摘要原样返回已有的。
  assert.equal(await w.locked(lock => repoBind(store, lock, 'b'.repeat(32))), digest);
  assert.equal(readFileSync(join(w.dir, 'REPO'), 'utf8'), `${digest}\n`);
  // 没有锁凭证不给写。
  await assert.rejects(repoBind(store, null, digest), { name: 'AssertionError' });
  // REPO 不是普通文件或内容不对时报 store_corrupt，不覆盖重建（人工处理）。
  rmSync(join(w.dir, 'REPO'));
  symlinkSync(w.log, join(w.dir, 'REPO'));
  await assert.rejects(repoGet(store), corrupt);
  rmSync(join(w.dir, 'REPO'));
  writeFileSync(join(w.dir, 'REPO'), '不是摘要');
  await assert.rejects(repoGet(store), corrupt);
  await assert.rejects(w.locked(lock => repoBind(store, lock, digest)), corrupt);
});

test('仓内 config 优先于 wakeLines 设置和默认值，尺寸冻结，配置文件只读', async t => {
  const w = workspace(t);
  const defaults = { wakeLines: KNOBS.WAKE_LINES, entryChars: KNOBS.ENTRY_CHARS, partChars: KNOBS.PART_CHARS, partLines: KNOBS.PART_LINES };
  assert.deepEqual((await w.open()).sizes, defaults);
  const options = { wakeLines: 42 };
  assert.deepEqual((await w.open(DEFAULT_MEMORY_DIR, options)).sizes, { ...defaults, wakeLines: 42 });
  assert.equal(existsSync(w.dir), false);
  mkdirSync(w.dir);
  writeFileSync(w.config, 'part_lines=7\n');
  assert.deepEqual((await w.open(DEFAULT_MEMORY_DIR, options)).sizes, { ...defaults, wakeLines: 42, partLines: 7 });
  writeFileSync(w.config, 'WAKE_LINES=4\nENTRY_CHARS=3\nPART_CHARS=19\nPART_LINES=2\n');
  const before = snapshot(w.repo), store = await w.open(DEFAULT_MEMORY_DIR, options);
  assert.deepEqual(store.sizes, { wakeLines: 4, entryChars: 3, partChars: 19, partLines: 2 });
  assert.ok(Object.isFrozen(store) && Object.isFrozen(store.sizes));
  await w.locked(async lock => {
    await assert.rejects(logAppend(store, lock, date, '四字节'), invalid);
    await assert.rejects(treePut(store, lock, first, '过长'), invalid);
  });
  assert.deepEqual(snapshot(w.repo), before);
  for (const bad of [Buffer.from([0xff]), Buffer.from('PART_LINES=-1')]) {
    writeFileSync(w.config, bad);
    const badSnapshot = snapshot(w.repo);
    await assert.rejects(w.open(), { code: 'config_invalid', message: /\.memory[/\\]config/ });
    assert.deepEqual(snapshot(w.repo), badSnapshot);
  }
});

test('importLegacy 带 repo：归属写进暂存目录随整份记忆原子发布，发布中断日志与归属两样都没有、原样重试即成', async t => {
  const w = workspace(t), store = await w.open();
  const legacy = join(w.root, '旧库'), old = join(legacy, DEFAULT_MEMORY_DIR);
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, LOG_FILE), encodeLog(0, date, '0.4 的旧结论'));
  const digest = 'e'.repeat(32);
  // 发布那一步失败：记忆目录没有出现（日志与归属两样都没有），暂存清掉，可原样重试。
  const rename = fsp.rename;
  const fail = t.mock.method(fsp, 'rename', async (from, to, ...args) => {
    if (to.endsWith(DEFAULT_MEMORY_DIR)) throw Object.assign(new Error('发布失败'), { code: 'EIO' });
    return rename(from, to, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(w.locked(lock => importLegacy(store, lock, legacy, DEFAULT_MEMORY_DIR, digest)), { code: 'EIO' });
  } finally { fail.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(existsSync(w.dir), false);
  assert.deepEqual(readdirSync(w.repo).filter(name => name.includes('.import')), []);
  await w.locked(lock => importLegacy(store, lock, legacy, DEFAULT_MEMORY_DIR, digest));
  assert.match(readFileSync(w.log, 'utf8'), /0\.4 的旧结论/);
  assert.equal(readFileSync(join(w.dir, 'REPO'), 'utf8'), `${digest}\n`); // 首条日志可见时其已知来源同见
  assert.equal(await repoGet(await w.open()), digest);
  // 不给 repo（null）只导日志，不写归属。
  const w2 = workspace(t), store2 = await w2.open();
  await w2.locked(lock => importLegacy(store2, lock, legacy, DEFAULT_MEMORY_DIR));
  assert.equal(existsSync(join(w2.dir, 'REPO')), false);
  assert.match(readFileSync(w2.log, 'utf8'), /0\.4 的旧结论/);
});
