// What the plugin's module answers its processes through `coda self` (plugins/review/main.mjs): `coda/workflow-run@2` records, read only,
// against a coda that stands in for Coda's.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { activate, deactivate } from '../../../plugins/review/main.mjs';

const manifest = JSON.parse(readFileSync(new URL('../../../plugins/review/package.json', import.meta.url), 'utf8'));
const URL_ = 'https://github.com/Acme/App/pull/7';
const run = (id, spec, state = 'running', local = true) => ({ id, local, plugin: 'coda', spec: { project: 'p1', name: spec.workflow, commit: null, ref: null, inputs: {}, origin: { by: 'user' }, ...spec }, status: { state } });
const RECORDS = [
  run('deliver-1', { workflow: 'deliver', plugin: 'composer' }),
  { ...run('check-1', { workflow: 'check', plugin: null, commit: 'a'.repeat(40) }), status: { state: 'succeeded', outputs: { ownerDecisions: '["改了发布权限"]' } } },
  run('pr-plugin', { workflow: 'pull-request', plugin: 'review', key: URL_.toLowerCase() }, 'waiting'),
  run('pr-project', { workflow: 'pull-request', key: URL_.toLowerCase() }, 'cancelling'),
  run('pr-other-session', { workflow: 'pull-request', plugin: 'review', key: URL_.toLowerCase(), origin: { by: 'event', session: 'other' } }),
  run('pr-ended', { workflow: 'pull-request', plugin: 'review', key: URL_.toLowerCase() }, 'succeeded'),
  run('pr-failed', { workflow: 'pull-request', plugin: 'review', key: URL_.toLowerCase() }, 'failed'),
  run('pr-cancelled', { workflow: 'pull-request', plugin: 'review', key: URL_.toLowerCase() }, 'cancelled'),
  run('pr-other-pr', { workflow: 'pull-request', plugin: 'review', key: 'https://github.com/acme/app/pull/8' }),
  run('pr-other-project', { workflow: 'pull-request', plugin: 'review', key: URL_.toLowerCase(), project: 'p2' }),
  run('review-only', { workflow: 'pull-request-review', plugin: 'review', key: URL_.toLowerCase() }),
  run('simple-1', { workflow: 'simple', plugin: 'review' }),
  // Runs of no repository (the machine's root): `coda/workflow-run@2` leaves their project out.
  run('no-repo', { workflow: 'review-clean-acceptance', plugin: 'review', project: undefined }),
  run('no-repo-pr', { workflow: 'pull-request', plugin: 'review', project: undefined, key: URL_.toLowerCase() }),
];

async function module(t) {
  const handlers = new Map(), reads = [];
  const coda = {
    self: { handle: (name, handler) => { handlers.set(name, handler); return { dispose() { handlers.delete(name); } }; } },
    get: async ref => { reads.push(['get', ref]); return RECORDS.find(record => record.id === ref.id && ref.kind === 'coda/workflow-run@2') ?? null; },
    list: async (kind, filter) => { reads.push(['list', kind, filter]); return RECORDS; },
  };
  await activate(coda);
  t.after(deactivate);
  return { ask: (name, input) => handlers.get(name)(input), handlers, reads };
}

test('the module answers one run by its ID, with the project, the provider, whether it is this machine\'s, its commit and its end outputs', async t => {
  const { ask, reads } = await module(t);
  assert.deepEqual(await ask('run', { run: 'deliver-1' }), { id: 'deliver-1', local: true, project: 'p1', plugin: 'composer', workflow: 'deliver', state: 'running', commit: null, outputs: undefined });
  assert.deepEqual(await ask('run', { run: 'pr-project' }), { id: 'pr-project', local: true, project: 'p1', plugin: null, workflow: 'pull-request', state: 'cancelling', commit: null, outputs: undefined });
  assert.deepEqual(await ask('run', { run: 'check-1' }), { id: 'check-1', local: true, project: 'p1', plugin: null, workflow: 'check', state: 'succeeded',
    commit: 'a'.repeat(40), outputs: { ownerDecisions: '["改了发布权限"]' } });
  assert.deepEqual(reads, ['deliver-1', 'pr-project', 'check-1'].map(id => ['get', { kind: 'coda/workflow-run@2', id }]));
  assert.deepEqual(await ask('run', { run: 'no-repo' }), { id: 'no-repo', local: true, project: null, plugin: 'review', workflow: 'review-clean-acceptance', state: 'running', commit: null, outputs: undefined });
  for (const input of [{ run: 'missing' }, { run: '' }, { run: 7 }, {}, undefined]) await assert.rejects(ask('run', input), /运行不存在/, JSON.stringify(input));
});

test('the module lists the project\'s runs that follow a pull request and have not ended, of any session and either provider, by the address in lower case', async t => {
  const { ask, reads } = await module(t);
  const { runs } = await ask('pull-request-runs', { project: 'p1', url: URL_ });
  assert.deepEqual(runs, [{ id: 'pr-plugin', plugin: 'review', state: 'waiting' }, { id: 'pr-project', plugin: null, state: 'cancelling' }, { id: 'pr-other-session', plugin: 'review', state: 'running' }]);
  assert.deepEqual(reads, [['list', 'coda/workflow-run@2', { scope: 'local' }]]);
  assert.deepEqual((await ask('pull-request-runs', { project: 'p2', url: URL_.toLowerCase() })).runs.map(r => r.id), ['pr-other-project']);
  assert.deepEqual((await ask('pull-request-runs', { project: 'p1', url: 'https://github.com/acme/app/pull/9' })).runs, []);
  for (const input of [{ project: 'p1' }, { url: URL_ }, { project: '', url: URL_ }, undefined]) await assert.rejects(ask('pull-request-runs', input), /需要 project 与 url/, JSON.stringify(input));
});

test('deactivating stops answering; the manifest asks to read workflow run records, names the module and ships it', async t => {
  const { handlers } = await module(t);
  assert.deepEqual([...handlers.keys()].sort(), ['pull-request-runs', 'run']);
  await deactivate();
  assert.equal(handlers.size, 0);
  assert.deepEqual([manifest.uses, manifest.main, manifest.engines.coda, manifest.version], [{ 'coda/workflow-run@2': ['read'], 'github/pull-request@1': ['pull-requests'] }, 'main.mjs', 114, '5.10.1']);
  assert.ok(manifest.files.includes('main.mjs') && manifest.activationEvents.includes('onStartupFinished'));
});
