import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decode, packageFor } from '../../../plugins/friends/agent-workspace/directory-mirror.mjs';
import { takeOrigin } from '../../../plugins/friends/agent-workspace/relay-origin.mjs';

const program = fileURLToPath(new URL('../../../plugins/friends/agent-workspace/entry.mjs', import.meta.url));

test('the borrower driver keeps the GitHub origin out of frames even when a gateway forwards them unchanged', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-workspace-origin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', root]);
  const workspace = join(root, 'subdir');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'file'), 'fixture');

  const prepare = async origin => {
    if (origin) execFileSync('git', ['config', '--local', 'remote.origin.url', origin], { cwd: root });
    const candidates = mkdtempSync(join(tmpdir(), 'coda-origin-candidates-'));
    t.after(() => rmSync(candidates, { recursive: true, force: true }));
    const child = spawn(process.execPath, [program, workspace, candidates], { env: {}, stdio: ['pipe', 'pipe', 'inherit'] });
    const done = once(child, 'close'), lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    try {
      child.stdin.write('{"op":"prepare"}\n');
      const { result } = JSON.parse((await lines.next()).value);
      assert.deepEqual(decode(result).puts.map(put => put.path), ['file']);
      assert.equal(result.includes('example/private'), false);
      assert.equal(result.includes('secret'), false);
      const { relayProject, relayOrigin } = JSON.parse(result);
      assert.equal(takeOrigin(relayOrigin, 'different-project'), undefined);
      const repository = takeOrigin(relayOrigin, relayProject);
      assert.equal(takeOrigin(relayOrigin, relayProject), undefined);
      return { relayProject, repository };
    } finally {
      child.stdin.end();
      assert.deepEqual(await done, [0, null]);
    }
  };
  const withoutOrigin = await prepare();
  for (const origin of ['https://github.com/example/private.git', 'git@github.com:example/private.git', 'ssh://git@github.com/example/private.git']) {
    const snapshot = await prepare(origin);
    assert.equal(snapshot.repository, 'example/private');
    assert.equal(snapshot.relayProject, withoutOrigin.relayProject);
  }
  for (const origin of ['https://name:secret@github.com/example/private.git', 'https://github.com.evil.test/example/private', 'git@elsewhere:example/private'])
    assert.equal((await prepare(origin)).repository, undefined);
});

test('a rebuilt workspace restores private timer state without sending it to the peer', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-workspace-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = name => { const path = join(root, name); mkdirSync(path); return path; };
  const project = dir('project'), peer = dir('peer'), stateDirectory = dir('state');
  const files = packageFor(peer, []), timer = join(project, '.claude', 'scheduled_tasks.json');
  const value = '{"tasks":[{"id":"one"}]}';

  async function open() {
    const child = spawn(process.execPath, [program, project, join(root, 'candidates'),
      JSON.stringify({ agent: 'claude-sdk', stateDirectory })], { stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const done = once(child, 'close');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stdin.write(JSON.stringify({ op: 'receive', files }) + '\n');
    const reply = JSON.parse((await lines.next()).value);
    assert.ok(reply.result, JSON.stringify(reply));
    assert.equal(decode(reply.result).puts.some(entry => entry.path.endsWith('scheduled_tasks.json')), false);
    return async () => {
      child.stdin.end();
      assert.deepEqual(await done, [0, null]);
    };
  }

  const close = await open();
  mkdirSync(join(project, '.claude'));
  writeFileSync(timer, value);
  await close();
  rmSync(timer);
  const reopened = await open();
  assert.equal(readFileSync(timer, 'utf8'), value);
  await reopened();
});
