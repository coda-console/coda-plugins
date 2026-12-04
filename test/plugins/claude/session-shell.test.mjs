import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sessionShell } from '../../../plugins/claude/agent/session-shell.mjs';

test('normal Claude sessions require no session shell executor', () => {
  assert.equal(sessionShell({}, '/unused'), null);
  assert.throws(() => sessionShell({ CODA_SESSION_SHELL_EXECUTOR: 'bash' }, '/unused'), /绝对路径/);
});

test('the session Shell launcher forwards the native command and writes cwd in its own scratch space', { skip: process.platform !== 'darwin' }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'coda-claude-lent-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'mirror'), scratch = join(root, 'scratch'), config = join(root, 'home');
  const relayDir = join(scratch, 'relay'), next = join(project, 'next');
  for (const path of [relayDir, next, config]) mkdirSync(path, { recursive: true });
  const relay = join(relayDir, 'shell');
  writeFileSync(relay, '#!/bin/dash\nprintf "%s" "$2"\nprintf \'{"cwd":"next"}\' >&3\n', { mode: 0o700 });
  const env = { ...process.env, TMPDIR: scratch, CLAUDE_CONFIG_DIR: config, CODA_SESSION_TMP: scratch, CODA_SESSION_SHELL_EXECUTOR: relay };
  const shell = sessionShell(env, project);
  const receipt = join(scratch, 'claude-123abc-cwd');
  const run = args => spawnSync(shell, args, { cwd: project, env, encoding: 'utf8' });
  const bad = run(['-c', 'unknown wrapper']);
  assert.equal(bad.status, 75, bad.stderr);
  assert.equal(existsSync(receipt), false);
  const command = 'some command with spaces';
  const result = run(['-c', "true && eval '" + command + "' < /dev/null && pwd -P >| " + receipt]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, command);
  assert.equal(readFileSync(receipt, 'utf8'), next + '\n');
});
