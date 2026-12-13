import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { activate, deactivate } from '../../../plugins/browser/lib/provider.mjs';
import { canonical, digest } from '../../../plugins/browser/lib/task-policy.mjs';
import manifest from '../../../plugins/browser/package.json' with { type: 'json' };
import vector from '../../../plugins/browser/protocol/v1.json' with { type: 'json' };

const { thread, act, entry, authorize, claim, report } = vector;
const { site } = act, { scope, view } = authorize;
const { kind } = entry;
const hash = value => 'sha256:' + digest(value);
const denied = { code: 'DENIED' };
const caller = { machine: TEST_OWNER, principal: { owner: true, subject: vector.intentResult.owner },
  parent: { kind: 'coda/thread@1', id: thread } };

test('published vectors match the host JCS digests and session grants are disjoint', () => {
  assert.equal(manifest.id, 'agent-browser');
  const [definition] = manifest.contributes.protocols;
  assert.equal(definition.name, 'agent-browser/task@1');
  assert.deepEqual(definition.resource.columns, ['title']);
  assert.deepEqual(Object.values(definition.permissions).filter(g => g.sessions).flatMap(g => g.operations), ['act']);
  assert.deepEqual(definition.permissions.native.operations, ['exchange']);
  for (const op of Object.values(definition.operations)) assert.ok(!op.safe && !op.run);
  const [{ call, match }] = entry.status.locators, { taskId } = vector.intentResult;
  assert.equal(match, hash([thread, call]));
  assert.deepEqual(vector.discover, { site, range: hash({ purpose: 'intent', thread, call }) });
  assert.equal(hash(vector.discover), vector.discoverDigest);
  assert.deepEqual(vector.grant, { site, range: hash({ taskId, thread, scope }) });
  assert.equal(hash(vector.grant), vector.grantDigest);
  assert.equal(hash(vector.resource), vector.resourceDigest);
  assert.equal(digest([taskId, vector.authorizeResult.step]), claim.fingerprint);
  assert.equal(digest(report.content), report.receipt.sha256);
  assert.equal(Buffer.byteLength(canonical(report.content)), report.receipt.bytes);
});

// Supply just the two IPC contexts the pinned host sends. No verifier or store is mocked.
async function fixture(t, changes = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: scope.expiresAt - 120000 });
  const state = mkdtempSync(join(tmpdir(), 'agent-browser-'));
  const mock = createMockCoda({ plugin: { id: manifest.id, state, protocols: manifest.contributes.protocols } });
  const handlers = {}, published = [];
  let record;
  await activate({ ...mock.coda,
    async put(key, body) {
      const written = await mock.coda.put(key, body);
      record = { ...key, id: written.id };
      published.push(body);
      return written;
    },
    handle(protocol, name, fn) {
      assert.equal(protocol, kind);
      handlers[name] = fn;
      return mock.coda.handle(protocol, name, fn);
    },
  });
  t.after(async () => { await deactivate(); mock.close(); rmSync(state, { recursive: true, force: true }); });
  assert.deepEqual(mock.registered(), { operations: [kind + '/act', kind + '/exchange'], streams: [] });
  assert.deepEqual(published, [{ spec: entry.spec, status: { locators: [] } }]);
  const choice = { ...scope, ...changes };
  const h = {
    state, published, choice, view: { ...view, capabilities: choice.actions }, version: 1,
    context(overrides) { return { caller, record, id: randomUUID(), signal: new AbortController().signal,
      deadline: Date.now() + 300000, ...overrides }; },
    act(input, overrides) { return handlers.act(input, h.context(overrides)); },
    begin(input = act, overrides) {
      h.call = randomUUID();
      h.controller = new AbortController();
      h.pending = h.act(input, { id: h.call, signal: h.controller.signal, ...overrides });
    },
    send(value, execution, overrides) {
      return handlers.exchange(structuredClone(value), h.context({ caller: { machine: TEST_OWNER,
        execution: { call: h.call, binding: hash('ticket'), scope: h.grant, expiresAt: choice.expiresAt, ...execution } }, ...overrides }));
    },
    discover() {
      h.begin();
      h.discovery = hash({ site, range: hash({ purpose: 'intent', thread, call: h.call }) });
      const intent = h.send(vector.intent, { scope: h.discovery, binding: hash('discovery') });
      assert.deepEqual(intent, { ...vector.intentResult, taskId: intent.taskId, call: h.call, machine: TEST_OWNER });
      h.taskId = intent.taskId;
      h.grant = hash({ site, range: hash({ taskId: h.taskId, thread, scope: choice }) });
    },
    start() {
      h.discover();
      const result = h.send({ ...authorize, scope: choice, view: h.view });
      assert.equal(result.status, 'active');
      h.fingerprint = result.fingerprint;
    },
    input(action) { return { taskId: h.taskId, site, version: h.version, document: h.view.document, snapshot: h.view.snapshot, action }; },
    next(action) {
      h.begin(h.input(action));
      const intent = h.send(vector.intent);
      assert.deepEqual(intent.step, { action, id: h.call, version: h.version, document: h.view.document, snapshot: h.view.snapshot });
      h.fingerprint = digest([h.taskId, intent.step]);
      assert.equal(intent.fingerprint, h.fingerprint);
    },
    claim(fields) { return { ...claim, version: h.version, view: h.view, fingerprint: h.fingerprint, ...fields }; },
    issue(fields) {
      assert.equal(h.send(h.claim(fields)).status, 'issued');
      assert.deepEqual(h.send(h.claim(fields)), denied);
    },
    report(fields) { return { ...report, version: h.version, view: h.view, fingerprint: h.fingerprint, ...fields }; },
    async finish(value) {
      assert.deepEqual(h.send(value), vector.reportResult);
      assert.deepEqual(h.send(value), denied);
      return h.pending;
    },
    async observed() {
      h.start();
      h.issue();
      assert.deepEqual(await h.finish(h.report()), { ...vector.actResult, taskId: h.taskId });
    },
  };
  return h;
}

function payload(result, content) {
  return { receipt: { outcome: 'ok', result, bytes: Buffer.byteLength(canonical(content)), sha256: digest(content) }, content };
}

test('locators do not authorize, and ordinary JSON never supplies an execution or a principal', async t => {
  const h = await fixture(t);
  for (const who of [null, {}, { ...caller, plugin: 'other' }, { ...caller, machine: 'other' },
    { ...caller, principal: { ...caller.principal, owner: false } }, { ...caller, parent: { kind: 'devices', id: thread } }])
    assert.deepEqual(await h.act(act, { caller: who }), denied);
  for (const input of [{ ...act, caller }, { ...act, confirmed: true }, { ...act, site: site + '/' },
    { ...act, action: { kind: 'click', ref: 'x' } }, { ...act, action: { kind: 'observe', script: 'no' } }])
    assert.deepEqual(await h.act(input), denied);
  h.discover();
  await setImmediate();
  assert.deepEqual(h.published.at(-1).status.locators, [{ call: h.call, match: hash([thread, h.call]) }]);
  const forged = { ...authorize, execution: { binding: hash('ticket'), scope: h.grant, call: h.call, expiresAt: scope.expiresAt } };
  assert.deepEqual(h.send(forged, {}, { caller }), denied);
  assert.deepEqual(h.send(forged), denied);
  for (const e of [{ call: 'other' }, { scope: h.discovery }, { expiresAt: Date.now() }, { expiresAt: Date.now() + 300001 },
    { binding: true }, { scope: hash({ site, range: hash({ taskId: h.taskId, thread: 'other', scope }) }) }])
    assert.deepEqual(h.send(authorize, e), denied);
  for (const value of [{ ...authorize, scope: { ...scope, actions: ['observe'] } }, { ...authorize, version: 2 },
    { ...authorize, view: { ...view, device: 'other' } }, { ...authorize, view: { ...view, foreground: false } }])
    assert.deepEqual(h.send(value), denied);
  assert.deepEqual(h.send({ op: 'decline' }, { scope: h.discovery }), { status: 'declined' });
  assert.deepEqual(await h.pending, { status: 'notGranted' });
  assert.deepEqual(h.send(authorize), denied);
});

test('observe → confirm filter → wait → new snapshot → table page, no content on directory or in SQLite', async t => {
  const h = await fixture(t);
  await h.observed();
  const select = vector.next.action;
  const old = h.input(select);
  h.next(select);
  assert.deepEqual(await h.act(old), { code: 'BUSY' });
  assert.deepEqual(await h.act(old, { caller: { ...caller, parent: { ...caller.parent, id: 'elsewhere' } } }), denied);
  assert.deepEqual(h.send(h.claim()), denied);
  const fields = { field: 'ordinary', decision: 'confirmed' };
  assert.deepEqual(h.send(h.claim(fields)), { status: 'needsConfirmation' });
  assert.deepEqual(h.send(h.claim(fields), { binding: hash('other') }), denied);
  assert.deepEqual(h.send(h.claim({ ...fields, fingerprint: hash('other') })), denied);
  h.issue(fields);
  const plain = () => ({ op: 'report', receipt: { outcome: 'ok' }, view: h.view, release: 'checked',
    version: h.version, fingerprint: h.fingerprint });
  assert.deepEqual(h.send(plain()), denied);
  h.view.snapshot++;
  assert.equal((await h.finish(plain())).snapshot, 2);
  assert.deepEqual(await h.act(old), { code: 'STALE' });
  h.next({ kind: 'wait', ms: 100 });
  h.issue();
  h.view.snapshot++;
  assert.equal((await h.finish(plain())).snapshot, 3);
  h.next(act.action);
  h.issue();
  const elements = { state: 'complete', data: [{ ref: 'catalog', label: '合成目录', role: 'table', disabled: false }] };
  assert.deepEqual((await h.finish(h.report(payload('elements', elements)))).content, elements);
  h.next({ kind: 'extract', ref: 'catalog', format: 'table' });
  h.issue();
  const data = { tableId: 'catalog', headers: ['名称', '库存'], rows: [['合成商品', null]], page: 1, pageCount: 1, truncated: false };
  const page = (d, state = 'complete') => h.report(payload('table', { state, data: d }));
  for (const changes of [{ tableId: 'other' }, { page: 2, pageCount: 2 }, { rows: [[null]] }, { headers: [1, 2] },
    { rows: [['合成商品', { hidden: true }]] }, { truncated: true }, { html: 'unsafe' }])
    assert.deepEqual(h.send(page({ ...data, ...changes })), denied);
  assert.deepEqual(h.send(page(data, 'truncated')), denied);
  assert.deepEqual(h.send(page(data, 'redacted')), denied);
  const answer = await h.finish(page(data));
  assert.deepEqual(answer.content, { state: 'complete', data });
  await setImmediate();
  assert.deepEqual(h.published.at(-1).status.locators, []);
  assert.doesNotMatch(JSON.stringify(h.published), /shop|catalog|排序|合成|ed25519|profile|taskId|fingerprint/);
  for (const file of readdirSync(h.state)) assert.doesNotMatch(readFileSync(join(h.state, file), 'utf8'), /排序|合成商品|合成目录/);
});

test('signed checks, receipt hash, limits and snapshot must all match the issued operation', async t => {
  const h = await fixture(t);
  h.start();
  for (const extra of [{ version: 2 }, { target: 'unknown' }, { field: 'ordinary' }, { risk: 'safe' },
    { permitted: true }, { confirmed: h.fingerprint }, { view: { ...view, device: 'wrong' } },
    { view: { ...view, continuous: undefined } }, { view: { ...view, capabilities: [] } }])
    assert.deepEqual(h.send(h.claim(extra)), denied);
  assert.deepEqual(h.send(h.claim({ risk: 'unknown' })), { status: 'needsConfirmation' });
  assert.deepEqual(h.send(h.claim()), { status: 'needsConfirmation' });
  h.issue({ decision: 'confirmed' });
  const { receipt } = report;
  for (const extra of [{ receiptAllowed: true }, { release: 'unchecked' }, { fingerprint: 'bad' },
    { view: { ...view, snapshot: 2 } }, { receipt: { ...receipt, result: 'text' } },
    { receipt: { ...receipt, sha256: digest('wrong') } }, { receipt: { ...receipt, bytes: receipt.bytes + 1 } },
    { receipt: { outcome: 'failed' } }, { content: undefined },
    payload('elements', { state: 'complete', data: [{ ...report.content.data[0], value: 'secret' }] }),
    payload('elements', { state: 'complete', data: Array.from({ length: 150 }, (_, i) =>
      ({ ref: 'e' + i, role: 'text', label: 'x'.repeat(250), disabled: false })) })])
    assert.deepEqual(h.send(h.report(extra)), denied);
  assert.deepEqual(h.send(h.report(), { binding: hash('new-device') }), denied);
  assert.equal((await h.finish(h.report())).status, 'ok');
  for (const action of [{ kind: 'preview' }, { kind: 'extract', ref: 'x', format: 'text' },
    { kind: 'script' }, { kind: 'select', ref: 'x', option: 'y', confirmed: true }])
    assert.deepEqual(await h.act(h.input(action)), denied);
});

test('foreground loss, takeover and pause require explicit handback, unknown effects are never replayed', async t => {
  const h = await fixture(t);
  h.start();
  h.issue();
  const oldReport = h.report(), oldCall = h.call;
  assert.deepEqual(h.send({ op: 'stop', version: 1, reason: 'takenOver' }), { status: 'takenOver' });
  assert.equal((await h.pending).outcome, 'unknown');
  assert.deepEqual(h.send(oldReport), denied);
  for (const reason of ['takenOver', 'paused', 'background']) {
    assert.deepEqual(await h.act(h.input({ kind: 'wait', ms: 5 })), denied);
    h.next(act.action);
    assert.equal(h.send(vector.intent).status, reason);
    assert.deepEqual(h.send(h.claim()), denied);
    const handback = { op: 'handback', version: h.version + 1, view: h.view };
    assert.deepEqual(h.send(handback), denied);
    h.view.snapshot++;
    assert.deepEqual(h.send(handback, { binding: hash('new') }), denied);
    const grant = h.send(handback);
    assert.equal(grant.version, ++h.version);
    h.fingerprint = grant.fingerprint;
    assert.deepEqual(h.send(oldReport, { call: oldCall }), denied);
    assert.deepEqual(h.send(oldReport), denied);
    assert.deepEqual(h.send(h.claim({ version: 1 })), denied);
    if (reason === 'paused') assert.deepEqual(h.send(h.claim({ view: { ...h.view, foreground: false } })), { status: 'background' });
    else assert.ok(h.send({ op: 'stop', version: h.version, reason: reason === 'takenOver' ? 'paused' : 'revoked' }).status);
    await h.pending;
  }
  assert.deepEqual(await h.act(h.input(act.action)), { status: 'revoked' });
});

test('stale native view invalidates the step and a cancelled or expired call cannot receive late data', async t => {
  const h = await fixture(t);
  h.start();
  assert.deepEqual(h.send(h.claim({ view: { ...view, snapshot: 2 } })), denied);
  assert.equal((await h.pending).status, 'pageLost');
  h.begin();
  h.controller.abort();
  assert.equal((await h.pending).status, 'cancelled');
  h.begin(act, { deadline: Date.now() + 20 });
  t.mock.timers.tick(20);
  assert.equal((await h.pending).status, 'expired');
  h.start();
  h.issue();
  h.controller.abort('private');
  assert.deepEqual(await h.pending, { status: 'unknown' });
  assert.deepEqual(h.send(h.report()), denied);
  assert.deepEqual(await h.act(h.input(act.action)), { status: 'ended' });
  h.start();
  h.issue();
  t.mock.timers.tick(scope.expiresAt - Date.now());
  assert.deepEqual(await h.pending, { status: 'unknown' });
  assert.deepEqual(h.send(h.report()), denied);
  assert.deepEqual(await h.act(h.input(act.action)), { status: 'expired' });
});

test('results distinguish text, selection, links, controls, preview, hidden, truncated, stale and failed', async t => {
  const h = await fixture(t, { actions: ['observe', 'extract', 'preview'],
    returns: ['elements', 'text', 'selection', 'links', 'controls', 'preview', 'table'] });
  await h.observed();
  const extract = format => ({ kind: 'extract', ref: 'sample', format });
  for (const [format, data, invalid] of [
    ['text', '合成正文', 'x'.repeat(32768)], ['selection', '选区', '\ud800'],
    ['links', [{ ref: 'l', label: '详情', url: site + '/sample' }], [{ ref: 'l', label: 'x', url: site + '/?token=key' }]],
    ['controls', report.content.data, [{ ref: 'p', role: 'password', disabled: false, label: 'key' }]],
    ['preview', { width: 1, height: 1, rgb: 'AQID' }, { width: 2, height: 2, rgb: 'AAAA' }],
  ]) {
    h.next(format === 'preview' ? { kind: 'preview' } : extract(format));
    if (format === 'preview') {
      assert.equal(h.send(h.claim()).status, 'needsConfirmation');
      h.issue({ decision: 'confirmed' });
    } else h.issue();
    const value = data => h.report(payload(format, { state: 'complete', data }));
    assert.deepEqual(h.send(value(invalid)), denied);
    assert.deepEqual((await h.finish(value(data))).content.data, data);
  }
  for (const content of [{ state: 'truncated', data: '片段' }, { state: 'notGranted' }, { state: 'redacted' },
    { state: 'empty' }, { state: 'stale' }]) {
    h.next(extract('text'));
    h.issue();
    if (content.state === 'stale') {
      assert.deepEqual(h.send(h.report(payload('text', content))), denied);
      h.view.snapshot++;
    }
    assert.deepEqual((await h.finish(h.report(payload('text', content)))).content, content);
  }
  h.next({ ...extract('table'), page: 2 });
  h.issue();
  const partial = { state: 'truncated', data: { tableId: 'sample', page: 2, pageCount: 2,
    headers: ['数量'], rows: [[1]], truncated: true } };
  assert.deepEqual((await h.finish(h.report(payload('table', partial)))).content, partial);
  h.next(extract('selection'));
  h.issue();
  const failure = h.report({ receipt: { outcome: 'failed' } });
  delete failure.content;
  assert.equal((await h.finish(failure)).status, 'failed');
});

test('a second live proposal cannot consume the first grant or see its input', async t => {
  const h = await fixture(t, { actions: ['observe', 'input'] });
  await h.observed();
  const action = { kind: 'input', ref: 'q', text: '合成检索词' };
  const input = h.input(action);
  h.begin(input);
  action.text = 'changed';
  const otherCall = randomUUID(), other = h.act(act, { id: otherCall });
  await setImmediate();
  assert.equal(h.published.at(-1).status.locators.length, 2);
  assert.deepEqual(h.send(vector.intent, { call: otherCall }), denied);
  const intent = h.send(vector.intent);
  assert.equal(intent.step.action.text, '合成检索词');
  h.fingerprint = intent.fingerprint;
  assert.deepEqual(h.send(h.claim({ field: 'sensitive', decision: 'confirmed' })), denied);
  assert.equal(h.send(h.claim({ field: 'ordinary' })).status, 'needsConfirmation');
  h.issue({ field: 'ordinary', decision: 'confirmed' });
  assert.equal(h.send(vector.intent).status, 'unknown');
  const discovery = hash({ site, range: hash({ purpose: 'intent', thread, call: otherCall }) });
  assert.equal(h.send({ op: 'decline' }, { call: otherCall, scope: discovery }).status, 'declined');
  assert.deepEqual(await other, { status: 'notGranted' });
  h.controller.abort();
  assert.deepEqual(await h.pending, { status: 'unknown' });
  assert.doesNotMatch(JSON.stringify(h.published), /合成检索词|changed/);
  for (const file of readdirSync(h.state)) assert.doesNotMatch(readFileSync(join(h.state, file), 'utf8'), /合成检索词|changed/);
});
