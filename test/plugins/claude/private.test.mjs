import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareEntry, privateLayout, refreshTools } from '../../../plugins/claude/agent/private.mjs';

test('Claude isolates thread homes and migrates only the current participant history', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-history-')));
  const original = process.env;
  process.env = { ...original };
  t.after(async () => { process.env = original; await rm(root, { recursive: true, force: true }); });
  const env = { CODA_PLUGIN_STATE: root, CODA_THREAD_ID: 'first', HOME: '/external' };
  const one = await privateLayout(env);
  assert.equal(one.cwd, (await privateLayout(env)).cwd);
  const two = await privateLayout({ ...env, CODA_THREAD_ID: 'second' });
  for (const key of ['HOME', 'CLAUDE_CONFIG_DIR', 'TMPDIR']) {
    assert.ok(one.env[key].startsWith(root + '/'));
    assert.notEqual(one.env[key], two.env[key]);
  }
  const participant = join(root, 'participant'), id = randomUUID();
  const old = join(root, 'legacy');
  process.env.CLAUDE_CONFIG_DIR = old;
  const project = dir => dir.replace(/[^a-zA-Z0-9]/g, '-');
  const history = join(old, 'projects', project(participant));
  await mkdir(history, { recursive: true });
  const message = JSON.stringify({ type: 'user', message: { content: 'hello' } });
  const snapshot = JSON.stringify({ attachment: { type: 'prompt_snapshot', tools: [{ name: 'old' }] } });
  await writeFile(join(history, id + '.jsonl'), message + '\n' + snapshot + '\n');
  const layout = await prepareEntry(participant);
  assert.deepEqual(await readdir(layout.cwd), []);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, layout.env.CLAUDE_CONFIG_DIR);
  const file = join(layout.env.CLAUDE_CONFIG_DIR, 'projects', project(layout.cwd), id + '.jsonl');
  await refreshTools(layout, id);
  const [saved, revised] = (await readFile(file, 'utf8')).split('\n');
  assert.equal(saved, message);
  assert.deepEqual(JSON.parse(revised).attachment.tools, []);
  process.env.CLAUDE_CONFIG_DIR = old;
  await prepareEntry(participant);
  assert.ok(!(await readFile(file, 'utf8')).includes('"old"'));
});
