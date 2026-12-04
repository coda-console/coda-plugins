import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { packageFor } from '../../../plugins/friends/agent-workspace/directory-mirror.mjs';
import { WorkspaceCache } from '../../../plugins/friends/lib/workspace-cache.mjs';

test('a cache replacement reserves space for its temporary copy before writing', t => {
  const root = mkdtempSync(join(tmpdir(), 'friends-workspace-cap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = new WorkspaceCache(root), grant = randomUUID(), project = 'a'.repeat(64);
  const old = cache.file(grant, project), victim = cache.file(grant, 'b'.repeat(64));
  mkdirSync(dirname(old), { recursive: true });
  for (const [file, size] of [[old, 64], [victim, 192]]) {
    writeFileSync(file, '');
    truncateSync(file, size * 1024 * 1024);
  }
  const workspace = join(root, 'work');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'small.txt'), 'replacement');
  cache.put(grant, project, packageFor(workspace, []));
  assert.equal(existsSync(victim), false);
  assert.ok(cache.get(grant, project));
});
