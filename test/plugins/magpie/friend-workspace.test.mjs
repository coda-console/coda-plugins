import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { workspaceServer } from '../../../plugins/magpie/agent/workspace.mjs';

test('borrowed tools stay in the controller project and Bash needs a matching approval', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'magpie-project-')));
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'magpie-outside-')));
  t.after(async () => { await rm(root, { recursive: true }); await rm(outside, { recursive: true }); });
  await writeFile(join(outside, 'private.txt'), 'private');
  await symlink(outside, join(root, 'link'));
  const checked = [], life = new AbortController();
  const server = await workspaceServer(root, (command, cwd) => {
    checked.push({ command, cwd });
    return command === 'printf approved > result.txt';
  }, life.signal, () => life.signal);
  t.after(() => server.close());
  const call = async (name, input) => {
    const response = await fetch(server.url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } }),
    });
    return (await response.json()).result;
  };
  assert.equal((await call('write_file', { path: 'note.txt', text: 'main' })).isError, undefined);
  assert.equal((await call('read_file', { path: 'note.txt' })).content[0].text, 'main');
  assert.equal((await call('read_file', { path: 'link/private.txt' })).isError, true);
  assert.equal((await call('write_file', { path: 'link/private.txt', text: 'bad' })).isError, true);
  assert.equal((await call('bash', { cwd: 'link', command: 'printf bad' })).isError, true);
  assert.equal((await call('bash', { command: 'printf denied > denied.txt' })).isError, true);
  assert.equal((await call('bash', { command: 'printf approved > result.txt' })).isError, undefined);
  assert.equal(await readFile(join(root, 'result.txt'), 'utf8'), 'approved');
  await assert.rejects(readFile(join(root, 'denied.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(join(outside, 'private.txt'), 'utf8'), 'private');
  assert.deepEqual(checked, [{ command: 'printf denied > denied.txt', cwd: root }, { command: 'printf approved > result.txt', cwd: root }]);
});
