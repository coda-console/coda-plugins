import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ENTRY_MAX, LOG_REC, TREE_REC } from '../../../plugins/memory/lib/definitions.mjs';
import { decodeLog, encodeLog, encodeTree } from '../../../plugins/memory/lib/optmem.mjs';
import { memoryRel, projectDir, safeProjectId, withProjectLock } from '../../../plugins/memory/lib/queue.mjs';
import { forget, nap, note, owner, recall, wake, zoom } from '../../../plugins/memory/lib/service.mjs';
import { readSettings } from '../../../plugins/memory/lib/settings.mjs';
import { fileHash, snapshot, temporary } from './helpers.mjs';

import { interceptFs, trackWrites } from './fs-fixture.mjs';
import { withChildren } from './process-fixture.mjs';

const date = '2026-11-29';
const localMidnight = new Date(2026, 10, 29, 0, 1);
const invalid = { code: 'invalid_argument' };
const child = fileURLToPath(new URL('./note-child.mjs', import.meta.url));
const memoryText = id => `记忆 ${id} 🧠`;
const raw = (id, text = memoryText(id)) => `#${id} ${date} ${text}`;
const label = (lo, size) => `${lo}-${lo + size - 1}`;
const summary = block => `摘要 ${block}`;
const summaryLine = block => `#${block} ${summary(block)}`;
const range = (count, fn) => Array.from({ length: count }, (_, i) => fn(i));

function workspace(t, root = temporary(t)) {
  const repoDir = join(root, '研究仓'), stateDir = join(root, 'state');
  mkdirSync(repoDir);
  mkdirSync(stateDir);
  trackWrites(t, root);
  const ctx = { projectId: 'research', repoDir, stateDir, settings: readSettings(), now: localMidnight };
  const dir = join(stateDir, memoryRel(ctx.projectId));
  return { ctx, root, repoDir, dir, log: join(dir, 'LOG.txt'), tree: join(dir, 'TREE'), config: join(dir, 'config') };
}

function seed(w, count, textAt = memoryText) {
  mkdirSync(w.dir, { recursive: true });
  writeFileSync(w.log, Buffer.concat(range(count, id => encodeLog(id, date, textAt(id)))));
}

function seedLayer(w, size, count, textForBlock = summary) {
  mkdirSync(w.tree, { recursive: true });
  writeFileSync(join(w.tree, String(size)), Buffer.concat(range(count, i => encodeTree(textForBlock(label(i * size, size))))));
}

// 只让指定文件的句柄在 fsync 时失败，其他层继续实际同步。
function failSync(t, path) {
  let pending = true;
  return interceptFs(t, 'open', target => target === path, async (open, ...args) => {
    const handle = await open(...args);
    const sync = handle.sync.bind(handle);
    handle.sync = () => {
      if (!pending) return sync();
      pending = false;
      throw Object.assign(new Error('文件同步失败'), { code: 'EIO' });
    };
    return handle;
  });
}

// 在取得指定层的真实长度后执行一次外部文件变动。
function afterLayerStat(t, path, change) {
  let changed = false;
  const restore = interceptFs(t, 'lstat', target => target === path, async (lstat, ...args) => {
    const info = await lstat(...args);
    if (!changed) { changed = true; change(); }
    return info;
  });
  t.after(restore);
}

test('空库提示第一条的记法；首条以本机日期写入并逐字读回', async t => {
  const w = workspace(t);
  const before = snapshot(w.root);
  const empty = await wake(w.ctx, { part: 7 });
  assert.deepEqual(empty, { awake: true, total: 0, text: empty.text });
  assert.doesNotMatch(empty.text, /\.memory/);
  assert.match(empty.text, /memory_engine_note/);
  await assert.rejects(wake(w.ctx, { snapshot: 1 }), invalid);
  assert.deepEqual(snapshot(w.root), before);

  const text = '研究记忆定宽存储验证'.repeat(18) + ' [docs/a.md]';
  assert.deepEqual(await note(w.ctx, { text: `  ${text}  ` }), { id: 0, total: 1, date });
  assert.deepEqual(await wake(w.ctx), { awake: true, total: 1, snapshot: 1, part: 1, parts: 1, text: raw(0, text) });
  assert.deepEqual(await nap(w.ctx), { done: true });
});

test('owner 报告条数与归属：空库无归属也不建目录；非空首次带 repo 在锁内写下，之后不改、以原值为准', async t => {
  const w = workspace(t);
  assert.deepEqual(await owner(w.ctx), { total: 0, repo: null }); // 空库：不建任何东西
  assert.equal(existsSync(w.dir), false);
  await note(w.ctx, { text: '第一条' });
  assert.deepEqual(await owner(w.ctx), { total: 1, repo: null }); // 没给 repo 就不写归属
  assert.equal(existsSync(join(w.dir, 'REPO')), false);
  const digest = 'c'.repeat(32);
  assert.deepEqual(await owner(w.ctx, digest), { total: 1, repo: digest }); // 首次确认：锁内独占写下
  assert.equal(readFileSync(join(w.dir, 'REPO'), 'utf8'), `${digest}\n`);
  assert.deepEqual(await owner(w.ctx), { total: 1, repo: digest });
  assert.deepEqual(await owner(w.ctx, 'd'.repeat(32)), { total: 1, repo: digest }); // 归属一经写下不改，换摘要也返回原值
  assert.equal(readFileSync(join(w.dir, 'REPO'), 'utf8'), `${digest}\n`);
});

test('note 首写带 repo 时在同一把项目锁内持久化归属：不靠之后的扫描；换来源的续写被挡、不带 repo 的写照常', async t => {
  const w = workspace(t), digest = 'e'.repeat(32);
  assert.equal((await note({ ...w.ctx, repo: digest }, { text: '第一条' })).id, 0);
  assert.equal(readFileSync(join(w.dir, 'REPO'), 'utf8'), `${digest}\n`); // 条目与归属同一次调用落盘
  // 换一个来源再记：既有归属与本次确认不同，不写入、不改归属（原仓的日志不交给别的来源续写）。
  await assert.rejects(note({ ...w.ctx, repo: 'f'.repeat(32) }, { text: '换个来源' }), { code: 'repo_mismatch' });
  assert.equal(readFileSync(join(w.dir, 'REPO'), 'utf8'), `${digest}\n`);
  assert.equal(readFileSync(w.log).length, 600);
  // 不带 repo 的写（调用方没确认来源，如显式共享路径）：也不改归属。
  assert.equal((await note(w.ctx, { text: '第三条' })).id, 1);
  assert.equal(readFileSync(join(w.dir, 'REPO'), 'utf8'), `${digest}\n`);
  assert.deepEqual(await owner(w.ctx), { total: 2, repo: digest });
});

test('wake 分页以 snapshot 渲染，total 跟随追加，最后一片带当前压缩提示', async t => {
  const w = workspace(t);
  seed(w, 5);
  writeFileSync(w.config, 'PART_LINES=2\n');
  const first = await wake(w.ctx);
  const digest = first.next.digest;
  assert.match(digest, /^[0-9a-f]{16}$/);
  assert.deepEqual(first, { awake: false, total: 5, snapshot: 5, part: 1, parts: 3,
    text: [raw(0), raw(1)].join('\n'), next: { part: 2, snapshot: 5, digest } });
  const added = await note(w.ctx, { text: memoryText(5) });
  assert.equal(added.id, 5);
  assert.equal(added.nap.limit, ENTRY_MAX);
  assert.equal(added.nap.remaining, 3);
  const second = await wake(w.ctx, first.next);
  assert.deepEqual(second, { awake: false, total: 6, snapshot: 5, part: 2, parts: 3,
    text: [raw(2), raw(3)].join('\n'), next: { part: 3, snapshot: 5, digest } });
  const last = await wake(w.ctx, second.next);
  assert.deepEqual(last, { awake: true, total: 6, snapshot: 5, part: 3, parts: 3, text: raw(4), nap: last.nap });
  assert.equal(last.nap.remaining, 3);
  assert.equal(last.nap.text, [raw(0), raw(1)].join('\n'));
  assert.deepEqual(await wake(w.ctx, { snapshot: 1 }), { awake: true, total: 6, snapshot: 1, part: 1, parts: 1, text: raw(0), nap: added.nap });
  for (const input of [{ part: 4 }, { snapshot: 7 }, { part: 0 }, { part: 1.5 }, { snapshot: null }, { snapshot: 0 }, { part: '2' }]) {
    await assert.rejects(wake(w.ctx, input), invalid);
  }
});

test('wake 拒绝翻页期间变化的预算或正文，从新首片可以读回 #1', async t => {
  const w = workspace(t);
  seed(w, 4);
  writeFileSync(w.config, 'PART_LINES=1\n');
  const first = await wake(w.ctx);
  assert.equal(first.text, raw(0));
  const changed = { ...invalid, message: /记忆在翻页期间变了，请不带 part\/snapshot 从第 1 页重新 wake/ };
  writeFileSync(w.config, 'PART_LINES=2');
  await assert.rejects(wake(w.ctx, first.next), changed);
  assert.equal((await wake(w.ctx)).text, [raw(0), raw(1)].join('\n'));
  for (const config of ['PART_LINES=1\nPART_CHARS=100', 'PART_LINES=1\nWAKE_LINES=8']) {
    writeFileSync(w.config, config);
    await assert.rejects(wake(w.ctx, first.next), changed);
  }
  writeFileSync(w.config, 'PART_LINES=1\n');
  seed(w, 4, id => id === 3 ? '只有最后一片的原文变化' : memoryText(id));
  await assert.rejects(wake(w.ctx, first.next), changed);
  const current = await wake(w.ctx);
  assert.equal((await wake(w.ctx, current.next)).text, raw(1));
  for (const digest of [undefined, 17, 'ABCDE', 'f'.repeat(16)]) {
    await assert.rejects(wake(w.ctx, { ...current.next, digest }), invalid);
  }
});

test('翻页期间从 4 条追加到 6 条，最后一页的 nap 照抄即可提交', async t => {
  const w = workspace(t);
  seed(w, 4);
  seedLayer(w, 2, 2);
  writeFileSync(w.config, 'PART_LINES=2');
  const first = await wake(w.ctx);
  await note(w.ctx, { text: memoryText(4) });
  await note(w.ctx, { text: memoryText(5) });
  const last = await wake(w.ctx, first.next);
  assert.equal(last.text, [raw(2), raw(3)].join('\n'));
  assert.equal(last.awake, true);
  const saved = await nap(w.ctx, { block: last.nap.block, summary: '新追加的两条记忆' });
  assert.equal(saved.status, 'saved');
  assert.equal(saved.block, '4-5');
});

test('wake 显示旧快照的缺块时，blocked 待办数和 nap 与当前计划一致', async t => {
  const w = workspace(t);
  seed(w, 6);
  seedLayer(w, 2, 2);
  writeFileSync(w.config, 'WAKE_LINES=1');
  const result = await wake(w.ctx, { snapshot: 4 });
  assert.deepEqual(result.blocked, { block: '0-3', pending: 2 });
  assert.deepEqual(result.nap, (await nap(w.ctx)).nap);
});

test('wake 发现缺摘要后若最后一块已补齐，重读同一快照即可返回', async t => {
  const w = workspace(t);
  seed(w, 2);
  writeFileSync(w.config, 'WAKE_LINES=1\n');
  seedLayer(w, 2, 0);
  const layer = join(w.tree, '2');
  afterLayerStat(t, layer, () => appendFileSync(layer, encodeTree('刚刚补齐')));
  assert.deepEqual(await wake(w.ctx), { awake: true, total: 2, snapshot: 2, part: 1, parts: 1, text: '#0-1 刚刚补齐' });
});

test('64 条记忆的 63 个块按层提交，wake 指出最旧的缺块，之后渲染全部原文与摘要行', async t => {
  const w = workspace(t);
  seed(w, 64);
  writeFileSync(w.config, 'WAKE_LINES=8\nENTRY_CHARS=80\n');
  const blocked = await wake(w.ctx);
  let state = await nap(w.ctx);
  assert.deepEqual(blocked, { awake: false, blocked: { block: '0-31', pending: 63 }, nap: state.nap });

  let steps = 0;
  for (const size of [2, 4, 8, 16, 32, 64]) {
    for (let lo = 0; lo < 64; lo += size) {
      const block = label(lo, size);
      const text = size <= 16 ? range(size, i => raw(lo + i)).join('\n')
        : [label(lo, size / 2), label(lo + size / 2, size / 2)].map(summaryLine).join('\n');
      assert.equal(state.done, false);
      assert.deepEqual(state.nap, { block, limit: 80, source: size <= 16 ? 'raw' : 'summaries',
        text, remaining: 62 - steps, instruction: state.nap.instruction });
      for (const hint of ['一行', '80', '长期', '不要编造', 'memory_engine_nap']) assert.ok(state.nap.instruction.includes(hint));
      state = await nap(w.ctx, { block, summary: summary(block) });
      assert.equal(state.status, 'saved');
      assert.equal(state.block, block);
      steps++;
    }
  }
  assert.equal(steps, 63);
  assert.deepEqual(state, { status: 'saved', block: '0-63', done: true });
  assert.deepEqual(await nap(w.ctx), { done: true });
  const lines = ['0-31', '32-47', '48-55', '56-59'].map(summaryLine).concat(range(4, i => raw(60 + i)));
  assert.deepEqual(await wake(w.ctx), { awake: true, total: 64, snapshot: 64, part: 1, parts: 1, text: lines.join('\n') });
});

test('nap 对比块后才校验摘要，重复提交可重放，错误给出正确块', async t => {
  const w = workspace(t);
  seed(w, 2);
  const before = snapshot(w.ctx.repoDir);
  for (const input of [{ block: '0-1' }, { summary: '单给摘要' }, { block: '1-2', summary: '未对齐' }, { block: '0-1', summary: '' }]) {
    await assert.rejects(nap(w.ctx, input), invalid);
  }
  await assert.rejects(nap(w.ctx, { block: '2-3', summary: '' }), { code: 'wrong_block', message: /0-1/ });
  assert.deepEqual(snapshot(w.ctx.repoDir), before);
  const input = { block: '0-1', summary: '正确的摘要' };
  const [first, duplicate] = await Promise.all([nap(w.ctx, input), nap(w.ctx, { ...input, summary: '另一个答案' })]);
  assert.deepEqual(first, { status: 'saved', done: true, block: '0-1' });
  assert.deepEqual(duplicate, { status: 'already_settled', done: true, block: '0-1' });
  assert.equal((await zoom(w.ctx, { block: '0-3' })).text, '#0-1 正确的摘要');
  await assert.rejects(nap(w.ctx, { block: '0-3', summary: '超前' }), { code: 'wrong_block', message: /没有待压缩/ });
});

test('nap 比对后另一写方补上同块，返回 raced 和最新提示，保留对方的摘要', async t => {
  const w = workspace(t);
  seed(w, 4);
  seedLayer(w, 2, 1);
  const layer = join(w.tree, '2');
  afterLayerStat(t, layer, () => appendFileSync(layer, encodeTree('另一写方的摘要')));
  const result = await nap(w.ctx, { block: '2-3', summary: '本次提交' });
  assert.deepEqual(result, { status: 'raced', block: '2-3', done: false, nap: result.nap });
  assert.equal(result.nap.block, '0-3');
  assert.equal(result.nap.remaining, 0);
  assert.equal((await zoom(w.ctx, { block: '0-3' })).text, '#0-1 摘要 0-1\n#2-3 另一写方的摘要');
});

test('大块提示读取时缺少半边，给出 summary_corrupt、具体块和修复工具', async t => {
  const w = workspace(t);
  seed(w, 32);
  for (const size of [2, 4, 8, 16]) seedLayer(w, size, 32 / size);
  const path = join(w.tree, '16');
  afterLayerStat(t, path, () => truncateSync(path, TREE_REC));
  await assert.rejects(nap(w.ctx), { code: 'summary_corrupt', message: /16-31.*memory_engine_forget/ });
});

test('note 的参数在追加前校验，追加成功后遇到坏摘要则回报已写编号，原文仍可读', async t => {
  const w = workspace(t);
  seed(w, 32);
  writeFileSync(w.config, 'ENTRY_CHARS=12\n');
  const before = snapshot(w.ctx.repoDir);
  for (const text of [undefined, '', '分\n行', '五个中文字']) await assert.rejects(note(w.ctx, { text }), invalid);
  assert.deepEqual(snapshot(w.ctx.repoDir), before);
  for (const size of [2, 4, 8]) seedLayer(w, size, 32 / size);
  const bad = Buffer.alloc(TREE_REC, 0x20);
  bad[TREE_REC - 1] = 0x0a;
  writeFileSync(join(w.tree, '16'), Buffer.concat([encodeTree('左半摘要'), bad]));
  await assert.rejects(note(w.ctx, { text: '最后一条' }), { code: 'summary_corrupt', message: /^已记为 #32，不要重记.*16-31.*memory_engine_forget/ });
  assert.equal(statSync(w.log).size, 33 * LOG_REC);
  assert.equal((await zoom(w.ctx, { block: '32-33' })).text, raw(32, '最后一条'));
  const repair = await forget(w.ctx, { block: '16-31' });
  assert.equal(repair.nap.block, '16-31');
});

test('组装提示遇到坏日志时保留 store_corrupt，并说明已生效的追加、保存和丢弃', async t => {
  const w = workspace(t);
  seed(w, 4);
  const bytes = readFileSync(w.log);
  // 破坏前两块的原文，最后一条仍可通过追加协议的校验。
  for (const id of [0, 2]) bytes[id * LOG_REC] = 0x20;
  writeFileSync(w.log, bytes);
  await assert.rejects(note(w.ctx, { text: '已提交' }), { code: 'store_corrupt', message: /^已记为 #4，不要重记.*#0/ });
  assert.equal(statSync(w.log).size, 5 * LOG_REC);
  await assert.rejects(nap(w.ctx, { block: '0-1', summary: '已压缩' }), { code: 'store_corrupt', message: /^摘要 0-1 已写入，不要重提.*#2/ });
  assert.equal(statSync(join(w.tree, '2')).size, TREE_REC);
  await assert.rejects(forget(w.ctx, { block: '0-1' }), { code: 'store_corrupt', message: /^已从 0-1 丢弃 1 条摘要.*#0/ });
  assert.equal(statSync(join(w.tree, '2')).size, 0);
});

test('note 完整写入后 fsync 失败，返回已写编号和不要重记的提示', async t => {
  const w = workspace(t);
  seed(w, 0);
  const restore = failSync(t, w.log);
  try {
    await assert.rejects(note(w.ctx, { text: '已写原文' }), {
      code: 'EIO', written: { id: 0 }, message: /^已记为 #0，不要重记.*文件同步失败/,
    });
  } finally { restore(); }
  assert.deepEqual(readFileSync(w.log), encodeLog(0, date, '已写原文'));
});

test('nap 完整写入后 fsync 失败，返回已写块和不要重提的提示', async t => {
  const w = workspace(t);
  seed(w, 2);
  const restore = failSync(t, join(w.tree, '2'));
  try {
    await assert.rejects(nap(w.ctx, { block: '0-1', summary: '已写摘要' }), {
      code: 'EIO', written: { block: '0-1' }, message: /^摘要 0-1 已写入，不要重提.*文件同步失败/,
    });
  } finally { restore(); }
  assert.deepEqual(readFileSync(join(w.tree, '2')), encodeTree('已写摘要'));
  assert.deepEqual(await nap(w.ctx), { done: true });
});

test('六个操作校验额外字段，非法输入不改研究仓', async t => {
  const w = workspace(t), before = snapshot(w.ctx.repoDir);
  for (const [operation, input] of [[wake, {}], [note, { text: '测试' }], [nap, {}],
    [recall, { pattern: '.' }], [zoom, { block: '0-1' }], [forget, { block: '0-1' }]]) {
    await assert.rejects(operation(w.ctx, { ...input, target: '别处' }), invalid);
    await assert.rejects(operation(w.ctx, []), invalid);
  }
  assert.deepEqual(snapshot(w.ctx.repoDir), before);
});

test('note 已经落盘但释放项目锁失败时，仍回报已记编号并保留原错误码', async t => {
  const w = workspace(t);
  const lock = join(projectDir(w.ctx.stateDir, w.ctx.projectId), '.lock');
  const restore = interceptFs(t, 'rm', path => path === lock, () => {
    throw Object.assign(new Error('清理项目锁失败'), { code: 'EIO' });
  });
  try {
    await assert.rejects(note(w.ctx, { text: '已追加' }), { code: 'EIO', message: /^已记为 #0，不要重记/ });
    assert.equal((await wake(w.ctx)).text, raw(0, '已追加'));
  } finally { restore(); }
});

test('recall 在 5000 条多字节记录中搜索整行，跨读块匹配并只返回最新 200 条', async t => {
  const w = workspace(t);
  const ids = [0, 255, 256, 4096, 4999];
  const textAt = id => ids.includes(id) ? `缓存 LrU ${id}𠮷` : memoryText(id);
  seed(w, 5000, textAt);
  const lines = indexes => indexes.map(id => raw(id, textAt(id))).join('\n');
  assert.deepEqual(await recall(w.ctx, { pattern: '缓存 lru' }), { matches: 5, shown: 5, truncated: false, text: lines(ids) });
  assert.deepEqual(await recall(w.ctx, { pattern: '^#(255|256) 2026-' }), { matches: 2, shown: 2, truncated: false, text: lines([255, 256]) });
  assert.deepEqual(await recall(w.ctx, { pattern: '𠮷', limit: 2 }), { matches: 5, shown: 2, truncated: true, text: lines(ids.slice(-2)) });
  assert.deepEqual(await recall(w.ctx, { pattern: '^#' }), { matches: 5000, shown: 200, truncated: true, text: lines(range(200, i => 4800 + i)) });
  assert.deepEqual(await recall(w.ctx, { pattern: '𠮷'.repeat(512) }), { matches: 0, shown: 0, truncated: false, text: '' });
  for (const pattern of [undefined, '', 1, '(', '𠮷'.repeat(513)]) await assert.rejects(recall(w.ctx, { pattern }), invalid);
  for (const limit of [null, 0, 1.5, 201, '3']) await assert.rejects(recall(w.ctx, { pattern: '.', limit }), invalid);
});

test('recall 分别受行数及 UTF-8 字节预算（含换行）约束，最新一行也放不下时返回空串', async t => {
  const w = workspace(t);
  seed(w, 8);
  writeFileSync(w.config, 'PART_LINES=3\n');
  assert.deepEqual(await recall(w.ctx, { pattern: '.', limit: 5 }), { matches: 8, shown: 3, truncated: true, text: [raw(5), raw(6), raw(7)].join('\n') });
  const two = Buffer.byteLength(raw(6)) + Buffer.byteLength(raw(7)) + 2;
  for (const [bytes, ids] of [[two, [6, 7]], [two - 1, [7]], [1, []]]) {
    writeFileSync(w.config, `PART_LINES=4\nPART_CHARS=${bytes}\n`);
    assert.deepEqual(await recall(w.ctx, { pattern: '.', limit: 3 }), { matches: 8, shown: ids.length, truncated: true, text: ids.map(id => raw(id)).join('\n') });
  }
});

test('zoom 给出原文、现有摘要、尚未压缩的半边，跳过未来半边并拒绝整块越界', async t => {
  const w = workspace(t);
  seed(w, 5);
  seedLayer(w, 2, 1);
  assert.deepEqual(await zoom(w.ctx, { block: '0-1' }), { block: '0-1', text: [raw(0), raw(1)].join('\n') });
  assert.deepEqual(await zoom(w.ctx, { block: '0-3' }), { block: '0-3', text: '#0-1 摘要 0-1\n#2-3 尚未压缩' });
  await nap(w.ctx, { block: '2-3', summary: '第二块' });
  assert.equal((await zoom(w.ctx, { block: '0-3' })).text, '#0-1 摘要 0-1\n#2-3 第二块');
  assert.deepEqual(await zoom(w.ctx, { block: '4-5' }), { block: '4-5', text: raw(4) });
  assert.deepEqual(await zoom(w.ctx, { block: '4-7' }), { block: '4-7', text: '#4-5 尚未压缩' });
  await assert.rejects(zoom(w.ctx, { block: '8-15' }), { code: 'out_of_range' });
  await assert.rejects(zoom(w.ctx, { block: '1-4' }), invalid);
});

test('三项预算超限时，2000 条中文记忆的 wake 各片、recall、zoom 和 note 均小于 1 MiB', async t => {
  const w = workspace(t), count = 2000, cap = 1024 * 1024;
  const body = '研'.repeat(186) + '"\\';
  seed(w, count, () => body);
  writeFileSync(w.config, 'WAKE_LINES=1001\nPART_CHARS=200001\nPART_LINES=2001');
  for (const size of [2, 4, 8]) seedLayer(w, size, count / size, () => body);
  let lines = 0, page = await wake(w.ctx);
  assert.ok(page.parts > 1);
  for (;;) {
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < cap);
    lines += page.text.split('\n').length;
    if (page.awake) break;
    page = await wake(w.ctx, page.next);
  }
  assert.equal(lines, 1000);
  assert.equal(page.nap.text.split('\n').length, 16);
  const found = await recall(w.ctx, { pattern: '研' });
  assert.equal(found.matches, count);
  assert.equal(found.shown, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(found)) < cap);
  const expanded = await zoom(w.ctx, { block: '0-1' });
  assert.equal(expanded.text, [raw(0, body), raw(1, body)].join('\n'));
  assert.ok(Buffer.byteLength(JSON.stringify(expanded)) < cap);
  const added = await note(w.ctx, { text: body });
  assert.equal(added.id, count);
  assert.equal(added.total, count + 1);
  assert.ok(Buffer.byteLength(JSON.stringify(added)) < cap);
});

test('已有日志中的 JSON 转义和 zoom 回显的长块号也计入 1 MiB', async t => {
  const w = workspace(t), count = 340, cap = 1024 * 1024;
  seed(w, count);
  const records = range(count, id => {
    const record = encodeLog(id, date, 'x'.repeat(560));
    const start = Buffer.byteLength(`#${id} ${date} `);
    return record.fill(1, start, start + 560); // 符合 I3 的已有记录，每个 U+0001 序列化需 6 字节。
  });
  writeFileSync(w.log, Buffer.concat(records));
  writeFileSync(w.config, 'WAKE_LINES=1000\nPART_CHARS=200000\nPART_LINES=2000');
  let lines = 0, page = await wake(w.ctx);
  for (;;) {
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < cap);
    lines += page.text.split('\n').length;
    if (page.awake) break;
    page = await wake(w.ctx, page.next);
  }
  assert.equal(lines, count);
  assert.ok(page.nap);
  assert.ok(Buffer.byteLength(JSON.stringify(await recall(w.ctx, { pattern: '^#' }))) < cap);
  const expanded = await zoom(w.ctx, { block: '0'.repeat(cap) + '-1' });
  assert.ok(Buffer.byteLength(JSON.stringify(expanded)) < cap);
  assert.equal(expanded.text, [raw(0, '\x01'.repeat(560)), raw(1, '\x01'.repeat(560))].join('\n'));
});

test('forget 截断同层后续兄弟和上层摘要，可按提示完整重建，原始日志哈希不变', async t => {
  const w = workspace(t);
  seed(w, 42);
  for (const size of [2, 4, 8, 16, 32]) seedLayer(w, size, Math.floor(42 / size));
  const before = fileHash(w.log);
  const dropped = await forget(w.ctx, { block: '16-23' });
  assert.deepEqual(dropped, { forgotten: 5, from: '16-23', nap: dropped.nap });
  assert.deepEqual([2, 4, 8, 16, 32].map(size => statSync(join(w.tree, String(size))).size / TREE_REC), [21, 10, 2, 1, 0]);
  assert.equal(fileHash(w.log), before);
  const cut = snapshot(w.ctx.repoDir);
  await assert.rejects(forget(w.ctx, { block: '16-23' }), { code: 'not_found' });
  assert.deepEqual(snapshot(w.ctx.repoDir), cut);
  let result = dropped;
  for (const block of ['16-23', '24-31', '32-39', '16-31', '0-31']) {
    assert.equal(result.nap.block, block);
    result = await nap(w.ctx, { block, summary: '重建 ' + block });
  }
  assert.deepEqual(result, { status: 'saved', block: '0-31', done: true });
  assert.equal((await zoom(w.ctx, { block: '0-31' })).text, '#0-15 摘要 0-15\n#16-31 重建 16-31');
  assert.equal(fileHash(w.log), before);
});

test('forget 0-1 可丢弃去掉行尾空格的 2-3 和父摘要，按 nap 重建至 done，日志哈希不变', async t => {
  const w = workspace(t);
  seed(w, 4);
  seedLayer(w, 4, 1);
  const layer = join(w.tree, '2');
  writeFileSync(layer, Buffer.concat([encodeTree(summary('0-1')), Buffer.from(summary('2-3') + '\n')]));
  writeFileSync(w.config, 'WAKE_LINES=1');
  const before = fileHash(w.log);
  await assert.rejects(wake(w.ctx), { code: 'summary_corrupt' });
  let result = await forget(w.ctx, { block: '0-1' });
  assert.equal(result.from, '0-1');
  assert.equal(result.forgotten, 3);
  assert.equal(statSync(layer).size, 0);
  assert.equal(statSync(join(w.tree, '4')).size, 0);
  for (const block of ['0-1', '2-3', '0-3']) {
    assert.equal(result.nap.block, block);
    result = await nap(w.ctx, { block, summary: '重建 ' + block });
    assert.equal(result.status, 'saved');
  }
  assert.equal(result.done, true);
  assert.equal((await wake(w.ctx)).text, '#0-3 重建 0-3');
  assert.equal(fileHash(w.log), before);
});

test('级联丢弃的第二次 fsync 失败，随后按 nap 重建，wake 不再读到旧父摘要', async t => {
  const w = workspace(t);
  seed(w, 16);
  writeFileSync(w.config, 'WAKE_LINES=1');
  const sizes = [2, 4, 8, 16];
  for (const size of sizes) seedLayer(w, size, 16 / size);
  assert.equal((await wake(w.ctx)).text, summaryLine('0-15'));
  const restore = failSync(t, join(w.tree, '8'));
  try { await assert.rejects(forget(w.ctx, { block: '0-1' }), { code: 'EIO' }); }
  finally { restore(); }
  const counts = sizes.map(size => statSync(join(w.tree, String(size))).size / TREE_REC);
  let state = await nap(w.ctx);
  while (!state.done) {
    const block = state.nap.block;
    state = await nap(w.ctx, { block, summary: '重建 ' + block });
  }
  assert.equal((await wake(w.ctx)).text, '#0-15 重建 0-15');
  assert.deepEqual(counts, [8, 4, 0, 0]);
});

test('wake、recall、zoom 和无参 nap 对空仓、已有树及残尾保持整个目录快照', async t => {
  const w = workspace(t);
  writeFileSync(join(w.ctx.repoDir, '研究资料'), '无关内容');
  for (const populated of [false, true]) {
    if (populated) {
      seed(w, 4);
      seedLayer(w, 2, 1);
      appendFileSync(w.log, '残尾');
      appendFileSync(join(w.tree, '2'), '残尾');
    }
    const before = snapshot(w.root);
    for (const read of [() => wake(w.ctx), () => recall(w.ctx, { pattern: '记忆' }), () => nap(w.ctx),
      () => populated ? zoom(w.ctx, { block: '0-3' }) : assert.rejects(zoom(w.ctx, { block: '0-3' }), { code: 'out_of_range' })]) {
      await read();
      assert.deepEqual(snapshot(w.root), before);
    }
  }
});

test('50 个并发 note 和四个子进程各写 25 条，每个返回编号都与真实记录一致', { timeout: 20_000 }, async t => {
  await withChildren(t, async (start, root, stopChildren) => {
    const w = workspace(t, root);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const holding = withProjectLock(w.ctx.stateDir, w.ctx.projectId, async () => {
      entered.resolve();
      await release.promise;
    });
    let local = [];
    try {
      await Promise.race([entered.promise, holding]);
      local = range(50, async i => {
        const text = `本进程记录 ${i}`;
        const { id, date } = await note(w.ctx, { text });
        return { id, date, text };
      });
      const localDone = Promise.all(local);
      localDone.catch(() => {}); // 失败也先完成所有写方的收尾
      const { now } = w.ctx;
      const dateParts = [now.getFullYear(), now.getMonth(), now.getDate()].map(String);
      const writers = range(4, i => start(child, [w.ctx.repoDir, w.ctx.stateDir, w.ctx.projectId, String(i), ...dateParts]));
      const blocked = await Promise.all(writers.map(writer => writer.receive('blocked')));
      assert.deepEqual(blocked.map(message => message.owner), writers.map(() => process.pid));
      assert.equal(existsSync(w.log), false);
      release.resolve();
      await holding;
      const batches = [await localDone];
      for (const writer of writers) {
        await writer.send('retry');
        const { entries } = await writer.receive('written');
        assert.equal(entries.length, 25);
        assert.deepEqual(await writer.closed, { code: 0, signal: null });
        batches.push(entries);
      }
      for (const entries of batches) {
        for (let i = 1; i < entries.length; i++) assert.ok(entries[i - 1].id < entries[i].id);
      }
      const all = batches.flat().sort((a, b) => a.id - b.id);
      assert.deepEqual(all.map(entry => entry.id), range(150, i => i));
      const bytes = readFileSync(w.log);
      assert.equal(bytes.length, 150 * LOG_REC);
      for (const [id, entry] of all.entries()) {
        assert.equal(entry.date, date);
        assert.deepEqual(decodeLog(bytes.subarray(id * LOG_REC, (id + 1) * LOG_REC), id), entry);
      }
    } finally {
      release.resolve();
      await stopChildren();
      await Promise.allSettled([holding, ...local]);
    }
  });
});

// ---- 按项目存放：记忆在插件状态目录里，不在检出目录里 ----

// 同一个项目、另一个检出目录（另一个会话的 worktree）。
function otherCheckout(w) {
  const repoDir = join(w.root, '另一个检出');
  mkdirSync(repoDir);
  return { ...w.ctx, repoDir };
}

// 旧版（0.2.x）把记忆写在检出目录的 <memoryDir>/ 里。
function legacy(w, count, { repoDir = w.repoDir, dir = w.ctx.settings.memoryDir, textAt = id => `旧记忆 ${id}` } = {}) {
  const old = join(repoDir, dir);
  mkdirSync(join(old, 'TREE'), { recursive: true });
  writeFileSync(join(old, 'LOG.txt'), Buffer.concat(range(count, id => encodeLog(id, date, textAt(id)))));
  writeFileSync(join(old, 'TREE', '2'), Buffer.concat(range(Math.floor(count / 2), i => encodeTree(summary(label(i * 2, 2))))));
  writeFileSync(join(old, 'config'), 'PART_LINES=7\n');
  return old;
}

test('同一项目 ID、不同检出路径共用记忆：一边写，另一边立刻读到', async t => {
  const w = workspace(t), other = otherCheckout(w);
  assert.deepEqual(await note(w.ctx, { text: '甲检出写的 [a.md]' }), { id: 0, date, total: 1 });
  assert.match((await wake(other)).text, /^#0 .* 甲检出写的 \[a\.md\]$/);
  assert.equal((await recall(other, { pattern: '甲检出' })).matches, 1);
  const { id, nap: prompt } = await note(other, { text: '乙检出写的' });
  assert.equal(id, 1);
  assert.equal((await nap(w.ctx, { block: prompt.block, summary: '两条摘要' })).status, 'saved');
  assert.deepEqual(await nap(other), { done: true });
  assert.equal((await zoom(other, { block: '0-1' })).text.includes('乙检出写的'), true);
  assert.equal(readFileSync(join(w.ctx.stateDir, memoryRel('research'), 'LOG.txt')).length, 2 * LOG_REC);
  // 不同项目 ID 各是各的。
  assert.equal((await wake({ ...w.ctx, projectId: 'another' })).total, 0);
});

test('项目 ID 转目录沿用 safeProjectId，路径穿越进不来', async t => {
  const w = workspace(t), projectId = '../../a b/项目';
  const ctx = { ...w.ctx, projectId };
  await note(ctx, { text: '怪名字的项目' });
  assert.equal(safeProjectId(projectId), '%2E%2E%2F%2E%2E%2Fa%20b%2F%E9%A1%B9%E7%9B%AE');
  assert.equal(projectDir(ctx.stateDir, projectId), join(ctx.stateDir, 'projects', safeProjectId(projectId)));
  assert.equal(existsSync(join(projectDir(ctx.stateDir, projectId), 'memory', 'LOG.txt')), true);
  assert.deepEqual(readdirSync(join(ctx.stateDir, 'projects')), [safeProjectId(projectId)]);
  assert.deepEqual(readdirSync(w.root).sort(), ['state', '研究仓']);
});

test('note、nap、forget 之后检出目录里不产生任何文件', async t => {
  const w = workspace(t), other = otherCheckout(w);
  const repos = [snapshot(w.repoDir), snapshot(other.repoDir)];
  for (let id = 0; id < 4; id++) await note(w.ctx, { text: memoryText(id) });
  for (const block of ['0-1', '2-3', '0-3']) await nap(w.ctx, { block, summary: summary(block) });
  assert.equal((await forget(w.ctx, { block: '0-3' })).forgotten, 1);
  await wake(other);
  assert.deepEqual([snapshot(w.repoDir), snapshot(other.repoDir)], repos);
  assert.deepEqual(readdirSync(w.repoDir), []);
  assert.deepEqual(readdirSync(w.ctx.stateDir), ['projects']);
});

test('没有旧记忆时，空库的只读操作什么都不创建（状态目录和检出目录都不变）', async t => {
  const w = workspace(t), before = snapshot(w.root);
  assert.equal((await wake(w.ctx)).total, 0);
  assert.deepEqual(await recall(w.ctx, { pattern: '.' }), { matches: 0, shown: 0, truncated: false, text: '' });
  assert.deepEqual(await nap(w.ctx), { done: true });
  assert.deepEqual(snapshot(w.root), before);
});

test('旧仓内记忆在项目第一次调用时导入，之后只读项目级记忆，不写、不删仓内文件', async t => {
  const w = workspace(t), old = legacy(w, 5);
  const repoBefore = snapshot(w.repoDir);
  const first = await wake(w.ctx);   // 只读工具也会触发导入
  assert.equal(first.total, 5);
  assert.match(first.text, /旧记忆 4$/);
  const base = join(w.ctx.stateDir, memoryRel('research'));
  for (const name of ['LOG.txt', 'config', 'TREE/2']) assert.deepEqual(readFileSync(join(base, name)), readFileSync(join(old, name)), name);
  assert.deepEqual(snapshot(w.repoDir), repoBefore);
  assert.deepEqual(readdirSync(join(w.ctx.stateDir, 'projects', 'research')).sort(), ['memory']);
  // 项目级 config 随导入生效：PART_LINES=7 之外没有别的尺寸被改。
  assert.equal((await note(w.ctx, { text: '导入后接着写' })).id, 5);
  // 只导一次：导入后改仓内文件（追加、改 config、删除）都不影响项目级记忆。
  appendFileSync(join(old, 'LOG.txt'), encodeLog(5, date, '仓内偷偷追加'));
  writeFileSync(join(old, 'config'), 'ENTRY_CHARS=999');
  assert.equal((await wake(w.ctx)).total, 6);
  assert.match((await recall(w.ctx, { pattern: '偷偷' })).text, /^$/);
  rmSync(old, { recursive: true });
  assert.equal((await wake(w.ctx)).total, 6);
  // 另一个检出目录里的旧记忆也不会再导入。
  legacy(w, 9, { repoDir: otherCheckout(w).repoDir });
  assert.equal((await wake({ ...w.ctx, repoDir: join(w.root, '另一个检出') })).total, 6);
  assert.deepEqual(readdirSync(w.ctx.stateDir), ['projects']);
});

test('写工具首先触发导入：旧记忆原样带进来，新记录接在后面', async t => {
  const w = workspace(t);
  legacy(w, 3);
  assert.deepEqual(await note(w.ctx, { text: '第四条' }), { id: 3, date, total: 4, nap: (await nap(w.ctx)).nap });
  assert.match((await recall(w.ctx, { pattern: '旧记忆' })).text, /#0 .*旧记忆 0\n#1 .*旧记忆 1\n#2 .*旧记忆 2$/);
});

test('项目级记忆已存在时不导入；旧记忆损坏时报错且不留半份', async t => {
  const w = workspace(t);
  await note(w.ctx, { text: '项目里已有' });
  legacy(w, 4);
  assert.equal((await wake(w.ctx)).total, 1);

  const bad = workspace(t), old = legacy(bad, 4);
  const log = readFileSync(join(old, 'LOG.txt'));
  writeFileSync(join(old, 'LOG.txt'), Buffer.concat([log.subarray(0, 2 * LOG_REC), log.subarray(3 * LOG_REC)]));  // 编号错位
  const before = snapshot(bad.repoDir);
  for (const call of [() => wake(bad.ctx), () => note(bad.ctx, { text: '不会写进去' }), () => recall(bad.ctx, { pattern: '.' })]) {
    await assert.rejects(call(), { code: 'store_corrupt' });
    assert.deepEqual(snapshot(bad.repoDir), before);
    assert.equal(existsSync(join(bad.ctx.stateDir, memoryRel('research'))), false);
    assert.deepEqual(readdirSync(join(bad.ctx.stateDir, 'projects', 'research')).filter(name => name !== '.lock'), []);
  }
  // 旧文件修好后下一次调用就能导入。
  writeFileSync(join(old, 'LOG.txt'), log);
  assert.equal((await wake(bad.ctx)).total, 4);

  const invalidConfig = workspace(t);
  writeFileSync(join(legacy(invalidConfig, 2), 'config'), 'ENTRY_CHARS=561');
  await assert.rejects(wake(invalidConfig.ctx), { code: 'config_invalid' });
  assert.equal(existsSync(join(invalidConfig.ctx.stateDir, memoryRel('research'))), false);
});

test('导入在最终发布那一步失败：记忆目录不存在、暂存目录清掉，重试从头完整导入', async t => {
  const w = workspace(t), old = legacy(w, 4), project = join(w.ctx.stateDir, 'projects', 'research');
  let attempts = 0;
  const restore = interceptFs(t, 'rename', (_from, to) => to === join(project, 'memory'), () => {
    attempts++;
    throw Object.assign(new Error('发布失败'), { code: 'EIO' });
  });
  try {
    await assert.rejects(wake(w.ctx), { code: 'EIO' });
    assert.equal(attempts, 1);
  } finally { restore(); }
  assert.equal(existsSync(join(project, 'memory')), false);
  assert.deepEqual(readdirSync(project).filter(name => name !== '.lock'), []);
  assert.equal((await wake(w.ctx)).total, 4);
  for (const name of ['LOG.txt', 'config', 'TREE/2']) assert.deepEqual(readFileSync(join(project, 'memory', name)), readFileSync(join(old, name)), name);
  assert.deepEqual(readdirSync(project).filter(name => name !== '.lock'), ['memory']);
});

test('旧目录设置无效：只在需要解析旧目录时由工具报错，项目已有记忆后不再受影响', async t => {
  const w = workspace(t);
  w.ctx.settings.memoryDir = '../outside';
  await assert.rejects(wake(w.ctx), { code: 'memory_dir_invalid' });
  await assert.rejects(note(w.ctx, { text: '写不进去' }), { code: 'memory_dir_invalid' });
  assert.deepEqual(readdirSync(w.ctx.stateDir).filter(name => name !== 'projects'), []);
  w.ctx.settings.memoryDir = '.memory';
  await note(w.ctx, { text: '有了项目级记忆' });
  w.ctx.settings.memoryDir = '../outside';
  assert.equal((await wake(w.ctx)).total, 1);
});

test('项目级记忆目录里已有文件但没有 LOG.txt：不导入、不动它，清掉暂存目录并报错', async t => {
  const w = workspace(t), project = join(w.ctx.stateDir, 'projects', 'research');
  mkdirSync(w.dir, { recursive: true });
  writeFileSync(w.config, 'PART_LINES=3\n');
  legacy(w, 4);
  for (const call of [() => wake(w.ctx), () => note(w.ctx, { text: '写不进去' })]) {
    await assert.rejects(call(), { code: 'memory_dir_not_empty', message: /手工处理/ });
    assert.equal(readFileSync(w.config, 'utf8'), 'PART_LINES=3\n');
    assert.deepEqual(readdirSync(w.dir), ['config']);
    assert.deepEqual(readdirSync(project).filter(name => name !== '.lock'), ['memory']);
  }
  rmSync(w.config);
  assert.equal((await wake(w.ctx)).total, 4);  // 目录空了就能导入
});

test('owner 经导入路径带 repo：导入完成时归属已随整份记忆可见，不再等之后的绑定；不带 repo 只导日志', async t => {
  const w = workspace(t), digest = 'a'.repeat(32);
  seedLegacyDir(w.repoDir, 1, '0.4 的旧结论'); // repoDir 下有 0.2.x 的仓内记忆
  assert.deepEqual(await owner({ ...w.ctx, repo: digest }), { total: 1, repo: digest });
  assert.equal(readFileSync(join(w.dir, 'REPO'), 'utf8'), `${digest}\n`); // 归属随导入的目录一起发布
  assert.match((await wake(w.ctx)).text, /0\.4 的旧结论/);
  // 不带 repo 的导入路径不写归属（留待调用方明确来源时再绑）。
  const w2 = workspace(t);
  seedLegacyDir(w2.repoDir, 1, '另一份 0.4 旧库');
  assert.deepEqual(await owner(w2.ctx), { total: 1, repo: null });
  assert.equal(existsSync(join(w2.dir, 'REPO')), false);
});

test('note 首写的归属发布中断：条目还没写（无「已记为」，可安全重记），重试时归属与条目一起补上', async t => {
  const w = workspace(t), digest = 'c'.repeat(32);
  const restore = interceptFs(t, 'rename', (_from, to) => to === join(w.dir, 'REPO'), () => {
    throw Object.assign(new Error('发布归属失败'), { code: 'EIO' });
  });
  try {
    await assert.rejects(note({ ...w.ctx, repo: digest }, { text: '第一条' }), { code: 'EIO' });
  } finally { restore(); }
  assert.equal(existsSync(w.log), false); // 条目没写：重记安全，不会另起一份带归属之外内容的东西
  assert.equal(existsSync(join(w.dir, 'REPO')), false); // 归属发布中断：没有半份
  // 重试即恢复：归属与条目一起落盘；换来源的续写被挡，之后的写照常沿用原归属。
  assert.equal((await note({ ...w.ctx, repo: digest }, { text: '第一条' })).id, 0);
  assert.equal(readFileSync(join(w.dir, 'REPO'), 'utf8'), `${digest}\n`);
  await assert.rejects(note({ ...w.ctx, repo: 'f'.repeat(32) }, { text: '换个来源' }), { code: 'repo_mismatch' });
  assert.equal((await note(w.ctx, { text: '第二条' })).id, 1);
  assert.deepEqual(await owner(w.ctx), { total: 2, repo: digest });
});

// 0.2.x 的仓内记忆：repoDir 下的 .memory/LOG.txt（encodeLog 直写），供导入路径。
function seedLegacyDir(repoDir, count, text) {
  mkdirSync(join(repoDir, '.memory'), { recursive: true });
  writeFileSync(join(repoDir, '.memory/LOG.txt'), Buffer.concat(range(count, id => encodeLog(id, date, `${text} ${id}`))));
}

test('空库上留下的既有归属（条目未写）：与本次确认不同就不写，新仓不能认领或续写', async t => {
  const w = workspace(t), digestA = 'a'.repeat(32), digestB = 'b'.repeat(32);
  mkdirSync(w.dir, { recursive: true });
  writeFileSync(join(w.dir, 'REPO'), `${digestA}\n`); // 首写归属先行的边界：归属已发布而条目中断
  await assert.rejects(note({ ...w.ctx, repo: digestB }, { text: '新仓想认领' }), { code: 'repo_mismatch' });
  assert.equal(existsSync(w.log), false); // 没写条目
  assert.equal(readFileSync(join(w.dir, 'REPO'), 'utf8'), `${digestA}\n`); // 归属不被覆盖
  // 与归属一致的写入照常。
  assert.equal((await note({ ...w.ctx, repo: digestA }, { text: '原仓的首写' })).id, 0);
  assert.match((await wake(w.ctx)).text, /原仓的首写/);
});
