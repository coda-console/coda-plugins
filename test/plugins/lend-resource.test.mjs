import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { runResourceProbe } from './lend-resource-probes.mjs';

const release = process.env.LEND_E2E_RELEASE;
const claude = join(resolve('plugins/claude'), 'node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude');
const commonMissing = !release || !process.env.CODA_TEST_CODA_BACKEND || !process.env.CODA_TEST_NOCTURNE;
const options = { timeout: 4 * 3600_000 };

test('T0 出借资源体检：Antigravity 长会话、峰值余量与收尾审计', { ...options, skip: commonMissing || !process.env.CODA_TEST_AGY ? '需要 HVF、LEND_E2E_RELEASE、nocturne、backend 与 agy' : false }, async t => {
  const result = await runResourceProbe(t, { agent: 'antigravity' });
  t.diagnostic(JSON.stringify({ agent: result.agent, version: process.env.CODA_TEST_AGY, totalCalls: result.totalCalls,
    peak: result.report.peak, remoteSpawns: result.remoteSpawns }));
});

// Claude 的 Bash 工具走项目机的 coda.workspace-files MCP。旧制品 c550e9c 的 301 次证据中没有 lend.json 或客体 audit.jsonl，事件描述符、Sockets、子进程、线程和堆累计均为 0，故只做正向体检，客体资源负向关卡由 Antigravity 覆盖。
test('T0 出借资源体检：Claude 长会话、峰值余量与收尾审计', { ...options, skip: commonMissing || !existsSync(claude) ? '需要 HVF、LEND_E2E_RELEASE、nocturne、backend 与 Claude CLI' : false }, async t => {
  const result = await runResourceProbe(t, { agent: 'claude' });
  t.diagnostic(JSON.stringify({ agent: result.agent, version: process.env.CODA_TEST_CLAUDE ?? 'SDK CLI', totalCalls: result.totalCalls,
    peak: result.report.peak, remoteSpawns: result.remoteSpawns }));
});

test('T0 出借资源体检：旧制品必须在长会话探测失败', { ...options, skip: commonMissing || !process.env.CODA_TEST_AGY || !process.env.LEND_E2E_OLD_RELEASE ? '需要旧制品、HVF、nocturne、backend 与 agy' : false }, async t => {
  await assert.rejects(runResourceProbe(t, { agent: 'antigravity', release: process.env.LEND_E2E_OLD_RELEASE }), /资源审计|工具调用|快照|verify|EMFILE|fork|malloc/i);
});

test('T0 出借资源体检：旧制品 Claude 必须拒绝 app-sealed 回退', { ...options, skip: commonMissing || !existsSync(claude) || !process.env.LEND_E2E_OLD_RELEASE ? '需要旧制品、HVF、nocturne、backend 与 Claude CLI' : false }, async t => {
  await assert.rejects(runResourceProbe(t, { agent: 'claude', release: process.env.LEND_E2E_OLD_RELEASE }), /未在 Nocturne 客体中运行|app-sealed|出借端 Nocturne 缺少 transparent-stdio/i);
});

