// 路由轨迹的有界滚动落盘：JSONL 内容、按大小轮转、队列有界、磁盘错误不影响路由、关闭时排空。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Cooldowns, RouterServer } from '../../../plugins/model-router/lib/router.mjs';
import { TRACE, TraceLog } from '../../../plugins/model-router/lib/trace-log.mjs';
import { groups, json, leaf, upstream } from './harness.mjs';

const dirOf = t => { const dir = mkdtempSync(join(tmpdir(), 'trace-log-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const lines = file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const record = n => ({ n, pad: 'x'.repeat(60) });   // 序列化后约 80 字节

test('默认单文件上限 2 MiB、队列上限 200', () => {
  assert.deepEqual([TRACE.maxBytes, TRACE.maxQueue], [2 * 1024 * 1024, 200]);
});

test('每条记录追加一行 JSON；目录不存在会自动创建；flush 之后内容完整且按写入顺序', async t => {
  const dir = join(dirOf(t), 'nested', 'state');
  const log = new TraceLog({ dir });
  for (let n = 1; n <= 5; n++) log.write(record(n));
  await log.flush();
  assert.deepEqual(lines(join(dir, 'route-trace.jsonl')).map(({ n }) => n), [1, 2, 3, 4, 5]);
  assert.deepEqual(readdirSync(dir), ['route-trace.jsonl']);
});

test('超过 maxBytes 轮转成 route-trace.1.jsonl，磁盘上至多两份，旧的 .1 被覆盖', async t => {
  const dir = dirOf(t), maxBytes = 400;
  const log = new TraceLog({ dir, maxBytes });
  for (let n = 1; n <= 20; n++) { log.write(record(n)); await log.flush(); }
  assert.deepEqual(readdirSync(dir).sort(), ['route-trace.1.jsonl', 'route-trace.jsonl']);
  const current = lines(join(dir, 'route-trace.jsonl')), rotated = lines(join(dir, 'route-trace.1.jsonl'));
  assert.ok(statSync(join(dir, 'route-trace.jsonl')).size <= maxBytes && statSync(join(dir, 'route-trace.1.jsonl')).size <= maxBytes);
  assert.equal(current.at(-1).n, 20);
  assert.equal(rotated.at(-1).n + 1, current[0].n);   // .1 紧接在当前文件之前，更早的已被覆盖
  assert.ok(rotated[0].n > 1);
});

test('首次写入前按已有文件的字节数校准：重启后接着写，满了就轮转', async t => {
  const dir = dirOf(t);
  const old = `${JSON.stringify(record(0))}\n`.repeat(4);
  writeFileSync(join(dir, 'route-trace.jsonl'), old);
  const log = new TraceLog({ dir, maxBytes: Buffer.byteLength(old) + 10 });
  log.write(record(1));
  await log.flush();
  assert.equal(readFileSync(join(dir, 'route-trace.1.jsonl'), 'utf8'), old);
  assert.deepEqual(lines(join(dir, 'route-trace.jsonl')).map(({ n }) => n), [1]);
});

test('队列有界：写入慢于产生时溢出丢最旧的未写项，不崩', async t => {
  const dir = dirOf(t), log = new TraceLog({ dir, maxQueue: 3 });
  for (let n = 1; n <= 10; n++) log.write(record(n));   // 第 1 条已被取走在写，其后只留最新 3 条
  await log.flush();
  assert.deepEqual(lines(join(dir, 'route-trace.jsonl')).map(({ n }) => n), [1, 8, 9, 10]);
});

test('磁盘出错：不抛、不挂住 flush，同一轮故障只告警一次', async t => {
  const dir = dirOf(t), blocker = join(dir, 'file');
  writeFileSync(blocker, 'x');
  const logs = [], log = new TraceLog({ dir: join(blocker, 'state'), log: text => logs.push(text) });
  for (let n = 1; n <= 5; n++) log.write(record(n));
  await log.flush();
  log.write(record(6));
  await log.close();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /路由轨迹写不进/);
});

test('出错后恢复：目录能写了就继续落盘，并重新量文件大小', async t => {
  const dir = dirOf(t), logs = [], log = new TraceLog({ dir, log: text => logs.push(text) });
  rmSync(dir, { recursive: true });
  writeFileSync(dir, 'not a directory');   // 先让状态目录是个文件
  log.write(record(1));
  await log.flush();
  assert.equal(logs.length, 1);
  rmSync(dir);
  log.write(record(2));
  await log.flush();
  assert.deepEqual(lines(join(dir, 'route-trace.jsonl')).map(({ n }) => n), [2]);
  log.write(record(3));
  await log.flush();
  assert.equal(logs.length, 1);
});

test('单条超过 maxBytes：告警一次后丢弃，不轮转已有日志、不写超限文件；空文件与已有文件两种情形', async t => {
  const big = { n: 0, pad: 'x'.repeat(500) };
  // 空文件：什么都不写，连文件都不创建。
  const empty = dirOf(t), logs = [], emptyLog = new TraceLog({ dir: empty, maxBytes: 300, log: text => logs.push(text) });
  emptyLog.write(big); emptyLog.write(big);
  await emptyLog.flush();
  assert.deepEqual(readdirSync(empty), []);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /超过上限/);
  // 已有日志：原样保留，不被轮转；之后的正常记录照写。
  const dir = dirOf(t), keep = new TraceLog({ dir, maxBytes: 300, log: () => {} });
  keep.write(record(1));
  await keep.flush();
  const before = readFileSync(join(dir, 'route-trace.jsonl'), 'utf8');
  keep.write(big);
  await keep.flush();
  assert.deepEqual(readdirSync(dir), ['route-trace.jsonl']);
  assert.equal(readFileSync(join(dir, 'route-trace.jsonl'), 'utf8'), before);
  keep.write(record(2));
  await keep.flush();
  assert.deepEqual(lines(join(dir, 'route-trace.jsonl')).map(({ n }) => n), [1, 2]);
});

async function server(t, { stateDir, ...extra } = {}) {
  const up = await upstream(json(200, { ok: true }));
  const policy = { version: { generation: 1, editor: 'a' }, groups: groups({ g: { tiers: [{ name: '免费', members: [[1, 'm']] }] } }) };
  const router = new RouterServer({ getPolicy: () => policy, getLeaves: () => [leaf(1, `${up.url}/v1`)], cooldowns: new Cooldowns(), stateDir, ...extra });
  const port = await router.listen();
  t.after(async () => { await router.close(); await up.close(); });
  const ask = async () => { const response = await fetch(`http://127.0.0.1:${port}/openai/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'g', messages: [{ role: 'user', content: 'private prompt' }] }) }); await response.text(); return response; };
  return { router, ask };
}

test('转发的请求完成后只落一条完整记录；close() 等队列排空；没有 stateDir 不落盘', async t => {
  const dir = dirOf(t), { router, ask } = await server(t, { stateDir: dir });
  const ids = [(await ask()).headers.get('x-coda-router-request'), (await ask()).headers.get('x-coda-router-request')];
  await router.close();
  const written = lines(join(dir, 'route-trace.jsonl'));
  assert.deepEqual(written.map(({ requestId }) => requestId), ids);
  assert.deepEqual(written.map(({ status, streamBroken, attempts }) => [status, streamBroken, attempts]), [[200, false, 1], [200, false, 1]]);
  assert.doesNotMatch(readFileSync(join(dir, 'route-trace.jsonl'), 'utf8'), /private prompt/);

  const none = await server(t);
  await none.ask();
  await none.router.close();
  assert.equal(none.router.recent().length, 1);
  assert.equal(none.router.trace, null);
});

test('磁盘写不了不影响路由：照常转发、回关联号，recent 仍有记录；轮转也走同一条路径', async t => {
  const dir = dirOf(t), blocker = join(dir, 'file'), logs = [];
  writeFileSync(blocker, 'x');
  const broken = await server(t, { stateDir: join(blocker, 'state'), log: text => logs.push(text) });
  const response = await broken.ask();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('x-coda-router-request'), /^[0-9a-f]{12}$/);
  await broken.router.close();
  assert.equal(broken.router.recent().length, 1);
  assert.equal(logs.filter(text => text.includes('路由轨迹写不进')).length, 1);

  const rolling = await server(t, { stateDir: join(dir, 'ok'), maxBytes: 600 });
  for (let i = 0; i < 6; i++) await rolling.ask();
  await rolling.router.close();
  assert.deepEqual(readdirSync(join(dir, 'ok')).sort(), ['route-trace.1.jsonl', 'route-trace.jsonl']);
  assert.ok(statSync(join(dir, 'ok', 'route-trace.jsonl')).size <= 600);
});
