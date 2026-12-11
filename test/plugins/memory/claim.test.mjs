// 一次性认领旧库：scripts/claim.mjs（CLI）、lib/service.mjs 的 claim、lib/store.mjs 的 checkStore 与 copyStore。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOG_REC } from '../../../plugins/memory/lib/definitions.mjs';
import { encodeLog, encodeTree } from '../../../plugins/memory/lib/optmem.mjs';
import { legacyRel, memoryRel } from '../../../plugins/memory/lib/queue.mjs';
import { claim, note, wake } from '../../../plugins/memory/lib/service.mjs';
import { readSettings } from '../../../plugins/memory/lib/settings.mjs';
import { parseArgs } from '../../../plugins/memory/scripts/claim.mjs';

import { interceptFs, trackWrites } from './fs-fixture.mjs';
import { childEnv, snapshot, temporary } from './helpers.mjs';

const SCRIPT = fileURLToPath(new URL('../../../plugins/memory/scripts/claim.mjs', import.meta.url));
const date = '2026-11-29', project = '项目/0.5 旧库', name = 'company-knowledge';

// 0.5 留下的项目记忆：8 条日志、两层摘要、config 与 REPO。
function legacy(t) {
  const stateDir = temporary(t), source = join(stateDir, legacyRel(project));
  trackWrites(t, stateDir);
  mkdirSync(join(source, 'TREE'), { recursive: true });
  writeFileSync(join(source, 'LOG.txt'), Buffer.concat(Array.from({ length: 8 }, (_, id) => encodeLog(id, date, `旧结论 ${id}`))));
  writeFileSync(join(source, 'TREE', '2'), Buffer.concat(Array.from({ length: 4 }, (_, i) => encodeTree(`两条摘要 ${i}`))));
  writeFileSync(join(source, 'TREE', '4'), encodeTree('四条摘要'));
  writeFileSync(join(source, 'config'), 'PART_LINES=7\n');
  writeFileSync(join(source, 'REPO'), `${'a'.repeat(32)}\n`);
  return { stateDir, source, target: join(stateDir, memoryRel(name)) };
}

test('默认演练：校验源与目标、报告会复制什么，一个字节都不写', async t => {
  const w = legacy(t), before = snapshot(w.stateDir);
  const report = await claim({ stateDir: w.stateDir, project, name });
  assert.deepEqual(report, {
    name, project, source: legacyRel(project), target: memoryRel(name), total: 8, layers: 2, config: true, applied: false,
  });
  assert.deepEqual(snapshot(w.stateDir), before);
});

test('--apply：持锁逐字节复制 LOG.txt、TREE、config 并原子发布，源（连同 REPO）原样保留，认领后照常读写', async t => {
  const w = legacy(t), source = snapshot(w.source);
  const report = await claim({ stateDir: w.stateDir, project, name, apply: true });
  assert.equal(report.applied, true);
  assert.equal(report.total, 8);
  assert.deepEqual(snapshot(w.source), source);
  for (const file of ['LOG.txt', 'TREE/2', 'TREE/4', 'config']) assert.deepEqual(readFileSync(join(w.target, file)), readFileSync(join(w.source, file)), file);
  assert.deepEqual(readdirSync(w.target).sort(), ['LOG.txt', 'TREE', 'config']);
  assert.deepEqual(readdirSync(join(w.stateDir, 'memories')), [name]);
  assert.deepEqual(readdirSync(join(w.stateDir, 'locks')), [name]);
  const ctx = { name, stateDir: w.stateDir, settings: readSettings() };
  const woken = await wake(ctx);
  assert.equal(woken.total, 8);
  assert.match(woken.text, /^#0 2026-11-29 旧结论 0\n/);
  assert.equal((await note(ctx, { text: '认领后的新结论' })).id, 8);
  assert.deepEqual(snapshot(w.source), source);
});

test('目标已存在（哪怕是空目录）一律不覆盖；名字、项目不合规与源缺失都在写之前拒绝', async t => {
  const w = legacy(t);
  mkdirSync(w.target, { recursive: true });
  const before = snapshot(w.stateDir);
  await assert.rejects(claim({ stateDir: w.stateDir, project, name }), { code: 'target_exists' });
  assert.deepEqual(snapshot(w.stateDir), before);
  await assert.rejects(claim({ stateDir: w.stateDir, project, name, apply: true }), { code: 'target_exists' });
  assert.deepEqual(readdirSync(w.target), []);
  assert.deepEqual(readdirSync(join(w.stateDir, 'memories')), [name]);
  for (const bad of ['Company', 'con', '', 'a/b', '../x']) await assert.rejects(claim({ stateDir: w.stateDir, project, name: bad, apply: true }), { code: 'invalid_argument' });
  await assert.rejects(claim({ stateDir: w.stateDir, project: '', name: 'other', apply: true }), { code: 'invalid_argument' });
  await assert.rejects(claim({ stateDir: w.stateDir, project: '没有这个项目', name: 'other', apply: true }), { code: 'source_missing' });
  assert.equal(existsSync(join(w.stateDir, memoryRel('other'))), false);
});

test('源不是本引擎写出的整条记录就拒绝认领，目标不出现、暂存不留', async t => {
  const corruptions = [
    ['日志不是整条记录', w => writeFileSync(join(w.source, 'LOG.txt'), Buffer.concat([readFileSync(join(w.source, 'LOG.txt')), Buffer.from('残尾')])), 'store_corrupt'],
    ['日志编号错位', w => writeFileSync(join(w.source, 'LOG.txt'), Buffer.concat([encodeLog(0, date, '甲'), encodeLog(0, date, '乙')])), 'store_corrupt'],
    ['日志是符号链接', w => { const log = join(w.source, 'LOG.txt'); writeFileSync(`${log}.real`, readFileSync(log)); rmSync(log); symlinkSync(`${log}.real`, log); }, 'store_corrupt'],
    ['摘要层不是整条记录', w => writeFileSync(join(w.source, 'TREE', '4'), '短'), 'store_corrupt'],
    ['摘要层名字不对', w => writeFileSync(join(w.source, 'TREE', '3'), encodeTree('三')), 'store_corrupt'],
    ['摘要层超出日志末尾', w => {
      writeFileSync(join(w.source, 'LOG.txt'), encodeLog(0, date, '只有一条'));
      writeFileSync(join(w.source, 'TREE', '2'), encodeTree('覆盖到 #1 的摘要'));
      rmSync(join(w.source, 'TREE', '4'));
    }, 'store_corrupt'],
    ['摘要记录坏了', w => writeFileSync(join(w.source, 'TREE', '4'), Buffer.alloc(568, 0xff)), 'summary_corrupt'],
    ['config 写错', w => writeFileSync(join(w.source, 'config'), 'ENTRY_CHARS=999\n'), 'config_invalid'],
  ];
  for (const [what, corrupt, code] of corruptions) {
    await t.test(what, async t => {
      const w = legacy(t);
      corrupt(w);
      for (const apply of [false, true]) await assert.rejects(claim({ stateDir: w.stateDir, project, name, apply }), { code });
      assert.equal(existsSync(w.target), false);
      assert.deepEqual(existsSync(join(w.stateDir, 'memories')) ? readdirSync(join(w.stateDir, 'memories')) : [], []);
    });
  }
});

test('发布前复验暂存库：初检之后、复制期间源出现残尾、坏 config 或新增条目，拒绝发布，目标与暂存都不留', async t => {
  const changes = [
    ['日志多出残尾', 'LOG.txt', w => appendFileSync(join(w.source, 'LOG.txt'), '残尾'), 'store_corrupt'],
    ['日志新增一条', 'LOG.txt', w => appendFileSync(join(w.source, 'LOG.txt'), encodeLog(8, date, '复制期间新增')), 'store_corrupt'],
    ['config 写坏', 'config', w => writeFileSync(join(w.source, 'config'), 'ENTRY_CHARS=999\n'), 'config_invalid'],
  ];
  for (const [what, file, change, code] of changes) {
    await t.test(what, async t => {
      const w = legacy(t);
      let changed = false;
      const restore = interceptFs(t, 'copyFile', from => from === join(w.source, file), async (copy, ...args) => {
        if (!changed) { changed = true; change(w); }
        return copy(...args);
      });
      try {
        await assert.rejects(claim({ stateDir: w.stateDir, project, name, apply: true }), { code });
      } finally { restore(); }
      assert.equal(changed, true);
      assert.equal(existsSync(w.target), false);
      assert.deepEqual(readdirSync(join(w.stateDir, 'memories')), []);
    });
  }
});

test('发布那一步失败：目标不存在、暂存清掉，原样重试即成', async t => {
  const w = legacy(t);
  const restore = interceptFs(t, 'rename', (_from, to) => to === w.target, () => { throw Object.assign(new Error('发布失败'), { code: 'EIO' }); });
  try {
    await assert.rejects(claim({ stateDir: w.stateDir, project, name, apply: true }), { code: 'EIO' });
  } finally { restore(); }
  assert.equal(existsSync(w.target), false);
  assert.deepEqual(readdirSync(join(w.stateDir, 'memories')), []);
  assert.equal((await claim({ stateDir: w.stateDir, project, name, apply: true })).applied, true);
  assert.equal(readFileSync(join(w.target, 'LOG.txt')).length, 8 * LOG_REC);
});

test('CLI：参数严格解析，默认演练，--apply 写入；失败退出码 1，用法错误退出码 2', t => {
  const w = legacy(t), args = ['--state-dir', w.stateDir, '--project', project, '--name', name];
  assert.deepEqual(parseArgs(args), { stateDir: w.stateDir, project, name, apply: false });
  assert.deepEqual(parseArgs([...args, '--dry-run']), { stateDir: w.stateDir, project, name, apply: false });
  assert.deepEqual(parseArgs(['--apply', ...args]), { stateDir: w.stateDir, project, name, apply: true });
  for (const bad of [[], args.slice(0, 4), [...args, '--apply', '--dry-run'], [...args, '--name', 'again'], [...args, '--force'], ['--name'], [...args.slice(0, 5), '']]) {
    assert.equal(parseArgs(bad), null, JSON.stringify(bad));
  }
  const cli = extra => spawnSync(process.execPath, [SCRIPT, ...args, ...extra], { encoding: 'utf8', env: childEnv() });
  const dry = cli([]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).applied, false);
  assert.equal(existsSync(w.target), false);
  const usage = spawnSync(process.execPath, [SCRIPT, '--name', name], { encoding: 'utf8', env: childEnv() });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /用法/);
  const applied = cli(['--apply']);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).applied, true);
  const again = cli(['--apply']);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /^target_exists：/);
});
