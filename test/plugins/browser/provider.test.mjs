import assert from 'node:assert/strict';
import test from 'node:test';
import readExcelFile from 'read-excel-file/node';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { activate, deactivate } from '../../../plugins/browser/lib/provider.mjs';
import { WorkbookDelivery } from '../../../plugins/browser/lib/workbook-delivery.mjs';
import { canonical, digest } from '../../../plugins/browser/lib/task-policy.mjs';
import manifest from '../../../plugins/browser/package.json' with { type: 'json' };
import vector from '../../../plugins/browser/protocol/v1.json' with { type: 'json' };

const { thread, act, entry, freeze, claim, report } = vector;
const { site } = act, { scope, view } = freeze;
const { kind } = entry;
const hash = value => 'sha256:' + digest(value);
const denied = { code: 'DENIED' };
const caller = { machine: TEST_OWNER, principal: { owner: true, subject: vector.intentResult.owner },
  parent: { kind: 'coda/thread@1', id: thread } };

test('published vectors match the host JCS digests and session grants are disjoint', () => {
  assert.equal(manifest.id, 'agent-browser');
  const [definition] = manifest.contributes.protocols;
  assert.equal(definition.name, 'agent-browser/task@1');
  assert.deepEqual(definition.resource.columns, ['title', 'pending', 'controls']);
  assert.deepEqual(Object.values(definition.permissions).filter(g => g.sessions).flatMap(g => g.operations), ['act']);
  assert.deepEqual(definition.permissions.native.operations, ['exchange']);
  for (const op of Object.values(definition.operations)) assert.ok(!op.safe && !op.run);
  const [{ call, match }] = JSON.parse(entry.spec.pending), { taskId } = vector.intentResult;
  assert.equal(match, hash([thread, call]));
  assert.deepEqual(vector.discover, { site, range: hash({ purpose: 'intent', thread, call }) });
  assert.equal(hash(vector.discover), vector.discoverDigest);
  assert.deepEqual(vector.grant, { site, range: hash({ taskId, thread, scope }) });
  assert.equal(hash(vector.grant), vector.grantDigest);
  assert.equal(hash(vector.resource), vector.resourceDigest);
  const { source } = vector.claimResult;
  assert.deepEqual(vector.activate, { purpose: 'activate', call, version: 1, document: view.document, snapshot: view.snapshot, value: {} });
  assert.deepEqual(vector.activateResult, { status: 'active', version: 1, source });
  assert.deepEqual(JSON.parse(vector.controls), [{ call, source, match, version: 1 }]);
  assert.deepEqual(vector.stop, { purpose: 'stop', call, source, thread, version: 1, reason: 'paused', value: {} });
  assert.deepEqual(vector.handback, { ...vector.activate, version: 2, snapshot: 2, source });
  assert.deepEqual(vector.handbackResult, { ...vector.activateResult, version: 2 });
  assert.deepEqual(vector.revoke, { ...vector.stop, version: 2, reason: 'revoked' });
  assert.equal(digest([taskId, vector.activeIntentResult.step]), claim.fingerprint);
  assert.equal(digest(report.content), report.receipt.sha256);
  assert.equal(Buffer.byteLength(canonical(report.content)), report.receipt.bytes);
});

test('workbook wire vectors cover frozen facts, each signed page, and the exact bytes of the download', async () => {
  const { facts, grant, grantDigest, resourceDigest, scope, steps, artifact, read, readResult } = vector.workbook;
  const { taskId } = vector.intentResult;
  for (const [key, fact] of Object.entries(facts)) assert.equal(scope.workbook[key], hash(fact));
  assert.deepEqual(grant, { site, range: hash({ taskId, thread, scope }) });
  assert.equal(hash(grant), grantDigest);
  assert.equal(hash({ ...vector.resource, scope: grant }), resourceDigest);
  const rows = [];
  for (const { step, issued, report } of steps) {
    assert.equal(step.id, report.call);
    assert.equal(issued.source, report.source);
    assert.deepEqual(step.action, issued.action);
    assert.equal(report.purpose, 'receipt');
    const { fingerprint, receipt, content } = report.value;
    assert.equal(fingerprint, digest([taskId, step]));
    if (!content) continue;
    assert.deepEqual(payload(receipt.result, content).receipt, receipt);
    if (receipt.result === 'table') {
      assert.deepEqual(content.series, scope.workbook);
      if (!rows.length) rows.push(content.data.headers);
      rows.push(...content.data.rows);
    }
  }
  const { call, source, bytes, sha256, id } = artifact;
  assert.equal(call, steps.at(-1).step.id);
  assert.equal(source, steps.at(-1).issued.source);
  assert.deepEqual(vector.workbook.reportResult, { status: 'reported', artifact });
  assert.deepEqual(vector.workbook.recover, { purpose: 'read', call, source, value: { op: 'artifact', version: 1 } });
  assert.deepEqual(vector.workbook.recoverResult, { artifact });
  const meta = { artifact: id, bytes, sha256, part: 0, offset: 0 };
  assert.deepEqual(read, { purpose: 'read', call, source, value: { op: 'read', version: 1, ...meta } });
  const { data, ...rest } = readResult;
  assert.deepEqual(rest, meta);
  const buffer = Buffer.from(data, 'base64');
  assert.equal(buffer.length, bytes);
  assert.equal(createHash('sha256').update(buffer).digest('hex'), sha256);
  assert.deepEqual((await readExcelFile(buffer))[0].data, rows);
});

// Supply just the two IPC contexts the pinned host sends. No verifier or store is mocked.
async function fixture(t, changes = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: scope.expiresAt - 120000 });
  const state = mkdtempSync(join(tmpdir(), 'agent-browser-'));
  const mock = createMockCoda({ plugin: { id: manifest.id, state, protocols: manifest.contributes.protocols } });
  const handlers = {}, published = [];
  let record;
  const load = () => activate({ ...mock.coda,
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
  await load();
  t.after(async () => { await deactivate(); mock.close(); rmSync(state, { recursive: true, force: true }); });
  assert.deepEqual(mock.registered(), { operations: [kind + '/act', kind + '/exchange'], streams: [] });
  assert.deepEqual(published, [{ spec: { title: '浏览器', pending: '[]', controls: '[]' }, status: {} }]);
  const choice = { ...scope, ...changes };
  const h = {
    async restart() { await deactivate(); mock.close(); await load(); },
    state, published, choice, view: { ...view, capabilities: choice.actions }, version: 1,
    context(overrides) { return { caller, record, id: randomUUID(), signal: new AbortController().signal,
      deadline: Date.now() + 300000, ...overrides }; },
    act(input, overrides) { return handlers.act(input, h.context(overrides)); },
    begin(input = act, overrides) {
      h.call = randomUUID();
      h.source = randomUUID();
      h.controller = new AbortController();
      h.pending = h.act(input, { id: h.call, signal: h.controller.signal, ...overrides });
    },
    send(value, execution, overrides) {
      return handlers.exchange(structuredClone(value), h.context({ caller: { machine: TEST_OWNER,
        execution: { purpose: value.op === 'report' ? 'receipt' : ['read', 'artifact'].includes(value.op) ? 'read' : 'issue',
          thread, source: h.source, call: h.call, binding: h.binding, instance: vector.resourceDigest, scope: h.grant, expiresAt: h.until, ...execution } }, ...overrides }));
    },
    stop(reason, changes = {}, value = {}) {
      return handlers.exchange(value, h.context({ caller: { machine: TEST_OWNER, execution: {
        purpose: 'stop', thread, ...h.first, reason, version: h.version, expiresAt: Date.now() + 30000, ...changes,
      } } }));
    },
    activate(changes = {}, fields = {}, value = {}) {
      const approval = { version: h.version, site, document: h.view.document, snapshot: h.view.snapshot, ...fields };
      return h.send(value, { purpose: 'activate', ...h.first, approval, ...changes });
    },
    discover() {
      h.version = 1;
      h.binding = hash('ticket');
      h.until = choice.expiresAt;
      h.begin();
      h.first = { call: h.call, source: h.source };
      h.discovery = hash({ site, range: hash({ purpose: 'intent', thread, call: h.call }) });
      const intent = h.send(vector.intent, { scope: h.discovery, binding: hash('discovery') });
      assert.deepEqual(intent, { ...vector.intentResult, taskId: intent.taskId, call: h.call, machine: TEST_OWNER });
      h.taskId = intent.taskId;
      h.grant = hash({ site, range: hash({ taskId: h.taskId, thread, scope: choice }) });
    },
    start() {
      h.discover();
      assert.deepEqual(h.send({ ...freeze, scope: choice, view: h.view }), vector.freezeResult);
      assert.deepEqual(h.activate(), { ...vector.activateResult, source: h.source });
      h.fingerprint = h.send(vector.intent).fingerprint;
    },
    input(action) { return { taskId: h.taskId, site, version: h.version, document: h.view.document, snapshot: h.view.snapshot, action }; },
    next(action, input = h.input(action)) {
      h.begin(input);
      const intent = h.send(vector.intent);
      assert.deepEqual(intent.step, { action, id: h.call, version: h.version, document: h.view.document, snapshot: h.view.snapshot });
      h.fingerprint = digest([h.taskId, intent.step]);
      assert.equal(intent.fingerprint, h.fingerprint);
    },
    claim(fields) { return { ...claim, version: h.version, view: h.view, fingerprint: h.fingerprint, ...fields }; },
    issue(fields) {
      const issued = h.send(h.claim(fields));
      assert.equal(issued.status, 'issued');
      assert.equal(issued.source, h.source);
      assert.deepEqual(h.send(h.claim(fields)), denied);
    },
    report(fields) { return { ...report, version: h.version, view: h.view, fingerprint: h.fingerprint, ...fields }; },
    async finish(value) {
      const received = await h.send(value);
      assert.equal(received.status, 'reported');
      assert.deepEqual(h.send(value), vector.reportResult);
      const answer = await h.pending;
      assert.deepEqual(received, answer.artifact ? { ...vector.reportResult, artifact: answer.artifact } : vector.reportResult);
      return answer;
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
  assert.deepEqual(JSON.parse(h.published.at(-1).spec.pending), [{ call: h.call, match: hash([thread, h.call]) }]);
  const forged = { ...freeze, execution: { binding: hash('ticket'), scope: h.grant, call: h.call, expiresAt: scope.expiresAt } };
  assert.deepEqual(h.send(forged, {}, { caller }), denied);
  assert.deepEqual(h.send(forged), denied);
  for (const e of [{ call: 'other' }, { scope: h.discovery }, { expiresAt: Date.now() }, { expiresAt: Date.now() + 300001 },
    { binding: true }, { scope: hash({ site, range: hash({ taskId: h.taskId, thread: 'other', scope }) }) }])
    assert.deepEqual(h.send(freeze, e), denied);
  for (const value of [{ ...freeze, scope: { ...scope, actions: ['observe'] } }, { ...freeze, version: 2 },
    { ...freeze, view: { ...view, device: 'other' } }, { ...freeze, view: { ...view, foreground: false } }])
    assert.deepEqual(h.send(value), denied);
  assert.deepEqual(h.send({ op: 'decline' }, { scope: h.discovery }), { status: 'declined' });
  assert.deepEqual(await h.pending, { status: 'notGranted' });
  assert.deepEqual(h.send(freeze), denied);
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
  assert.deepEqual(JSON.parse(h.published.at(-1).spec.pending), []);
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

test('freeze is inert and only the exact host approval activates the original waiting call', async t => {
  const h = await fixture(t);
  h.discover();
  assert.deepEqual(h.activate(), denied);
  for (const extra of [{ instance: undefined }, { instance: 'window' }, { scope: hash('other') }, { source: 'wrong' }])
    assert.deepEqual(h.send(freeze, extra), denied);
  assert.deepEqual(h.send(freeze), { status: 'pending' });
  assert.deepEqual(h.send(freeze), denied);
  assert.deepEqual(h.send(vector.intent).status, 'pending');
  assert.deepEqual(h.send(claim), denied);
  assert.deepEqual(h.stop('revoked'), denied);
  for (const op of ['authorize', 'handback', 'stop']) assert.deepEqual(h.send({ ...freeze, op, version: 1 }), denied);
  for (const extra of [{ binding: hash('different') }, { instance: hash('other') }, { source: 'other' }, { thread: 'other' },
    { scope: hash('other') }, { approval: undefined }, { expiresAt: scope.expiresAt - 1 }, { reason: 'paused' }])
    assert.deepEqual(h.activate(extra), denied);
  for (const fields of [{ version: 2 }, { document: 'wrong' }, { site: 'http://shop.example' }, { snapshot: 2 }, { extra: true }])
    assert.deepEqual(h.activate({}, fields), denied);
  assert.deepEqual(h.activate({}, {}, { op: 'authorize' }), denied);
  h.controller.abort();
  assert.equal((await h.pending).status, 'cancelled');
  assert.deepEqual(h.activate(), denied);
});

test('only the original control pair narrows, each handback needs the same window and a fresh grant', async t => {
  const h = await fixture(t);
  h.start();
  h.issue();
  const oldReport = h.report(), original = h.binding;
  assert.deepEqual(h.stop('takenOver'), { status: 'takenOver' });
  assert.equal((await h.pending).outcome, 'unknown');
  assert.deepEqual(h.send(oldReport), denied);
  for (const reason of ['takenOver', 'paused', 'background']) {
    const previous = h.input(act.action);
    assert.deepEqual(await h.act(previous), { status: reason });
    assert.deepEqual(h.send({ op: 'handback', version: h.version + 1, view: h.view }), denied);
    h.version++;
    const binding = hash(h.version);
    assert.deepEqual(h.activate({ binding }), denied);
    h.view.snapshot++;
    for (const extra of [{ binding: original }, { binding: h.binding }, { instance: hash('other') },
      { expiresAt: h.until + 1 }, { thread: 'wrong' }, { scope: hash('other') }, { call: 'wrong' }, { source: 'wrong' }])
      assert.deepEqual(h.activate({ binding, ...extra }), denied);
    h.binding = binding;
    h.until--;
    assert.deepEqual(h.activate(), { status: 'active', version: h.version, source: h.first.source });
    assert.deepEqual(h.send(oldReport, h.first), denied);
    assert.deepEqual(await h.act(h.input({ kind: 'wait', ms: 5 })), denied);
    h.next(act.action, previous);
    for (const extra of [{ version: 1 }, { binding }, { instance: hash('other') }, { source: h.source }, { thread: 'wrong' },
      { call: h.call, source: h.source }, { expiresAt: Date.now() }]) assert.deepEqual(h.stop('revoked', extra), denied);
    assert.deepEqual(h.stop('invalid'), denied);
    assert.deepEqual(h.stop('paused', {}, { op: 'stop' }), denied);
    assert.deepEqual(h.send(h.claim(), { binding: original }), denied);
    assert.deepEqual(h.send(h.claim({ version: 1 })), denied);
    if (reason === 'paused') assert.deepEqual(h.send(h.claim({ view: { ...h.view, foreground: false } })), { status: 'background' });
    else assert.ok(h.stop(reason === 'takenOver' ? 'paused' : 'revoked').status);
    await h.pending;
  }
  assert.deepEqual(await h.act(h.input(act.action)), { status: 'revoked' });
  assert.deepEqual(h.activate({ binding: hash('renew') }, { version: h.version + 1, snapshot: 10 }), denied);
});

test('shorter ticket limits later approvals, delivery and the lifetime of the control locator', async t => {
  const h = await fixture(t);
  await h.observed();
  assert.deepEqual(h.stop('paused'), vector.stopResult);
  h.version++;
  h.view.snapshot++;
  h.until = Date.now() + 50;
  h.binding = hash('short');
  assert.equal(h.activate().status, 'active');
  assert.deepEqual(h.stop('takenOver'), { status: 'takenOver' });
  h.version++;
  h.view.snapshot++;
  h.binding = hash('third');
  assert.deepEqual(h.activate({ expiresAt: h.until + 1 }), denied);
  t.mock.timers.tick(50);
  await setImmediate();
  assert.equal(h.published.at(-1).spec.controls, '[]');
  assert.deepEqual(h.activate({ expiresAt: scope.expiresAt }), denied);
  assert.deepEqual(await h.act(h.input(act.action)), { status: 'expired' });
});

test('a signed confirmation from a stopped step cannot issue on a new call', async t => {
  const h = await fixture(t);
  await h.observed();
  h.next(vector.next.action);
  assert.equal(h.send(h.claim({ field: 'ordinary' })).status, 'needsConfirmation');
  const confirmation = h.claim({ field: 'ordinary', decision: 'confirmed' });
  assert.deepEqual(h.stop('paused'), vector.stopResult);
  const previous = await h.pending;
  assert.equal(previous.status, 'paused');
  h.version++;
  h.view.snapshot++;
  h.binding = hash('new');
  assert.equal(h.activate().status, 'active');
  h.next(act.action);
  assert.deepEqual(h.send(confirmation), denied);
  h.issue();
  await h.finish(h.report());
  h.next(vector.next.action);
  assert.deepEqual(h.send({ ...confirmation, version: h.version, view: h.view }), denied);
  assert.equal(h.send(h.claim({ field: 'ordinary' })).status, 'needsConfirmation');
  assert.deepEqual(h.stop('revoked'), vector.revokeResult);
  assert.equal((await h.pending).status, 'revoked');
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
  assert.deepEqual(h.send(h.report()), vector.reportResult);
  assert.deepEqual(h.send(h.report()), vector.reportResult);
  assert.deepEqual(await h.act(h.input({ kind: 'wait', ms: 5 })), { status: 'disconnected' });
  assert.deepEqual(h.activate({ binding: hash('new') }, { version: 2, snapshot: 2 }), denied);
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
    if (format === 'preview') {
      const large = value({ width: 128, height: 120, rgb: 'AAAA'.repeat(128 * 120) });
      assert.ok(large.receipt.bytes > 61440);
      assert.deepEqual(h.send(large), denied);
    }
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
  assert.equal(JSON.parse(h.published.at(-1).spec.pending).length, 2);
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

test('execution is closed, purpose specific, and bound to the first host source even before issue', async t => {
  const h = await fixture(t);
  h.start();
  for (const execution of [{ purpose: 'read' }, { purpose: 'receipt' }, { purpose: 'other' }, { source: randomUUID() },
    { thread: 'other' }, { extra: true }, ...['purpose', 'thread', 'source', 'call', 'expiresAt', 'binding', 'scope'].map(k => ({ [k]: undefined }))]) {
    assert.deepEqual(h.send(h.claim(), execution), denied);
  }
  h.issue();
  for (const execution of [{ purpose: 'read' }, { purpose: 'issue' }, { thread: 'other' }, { source: 'wrong' }])
    assert.deepEqual(h.send(h.report(), execution), denied);
  assert.deepEqual(h.send(h.report({ purpose: 'receipt' })), denied);
  const original = h.report();
  h.controller.abort();
  assert.deepEqual(await h.pending, { status: 'unknown' });
  assert.deepEqual(h.send(original, { thread: 'other' }), denied);
  assert.deepEqual(h.send(original, { binding: hash('other') }), denied);
  assert.deepEqual(h.send(original, { source: randomUUID() }), denied);
  assert.deepEqual(h.send(original), vector.reportResult);
  assert.deepEqual(h.send(original, { purpose: 'issue' }), denied);
  assert.deepEqual(h.send(h.report({ view: { ...h.view, capabilities: ['observe'] } })), { code: 'CONFLICT' });
  assert.deepEqual(h.send(h.claim()), denied);
});

const workbook = { dataset: hash('items'), query: hash('sorted'), revision: hash('v1'), pageCount: 2 };
const table = n => ({ kind: 'extract', format: 'table', page: n, ref: 't' + n });
const elements = n => payload('elements', { state: 'complete', data: [
  { role: 'table', ref: 't' + n, disabled: false, label: '合成' },
] });
function page(h, n, changes = {}) {
  return h.report(payload('table', { state: 'complete', series: h.choice.workbook, data: {
    tableId: 't' + n, page: n, pageCount: h.choice.workbook.pageCount, headers: ['列1', '列2'],
    rows: [['=危险公式', n], ['相同', true]], truncated: false,
  }, ...changes }));
}
async function startTable(h) {
  h.start();
  h.issue();
  await h.finish(h.report(elements(1)));
  h.next(table(1));
  h.issue();
}
async function turnPage(h, allowed = true) {
  h.next({ kind: 'wait', ms: 5 });
  h.issue();
  h.view.snapshot++;
  h.view.document = 'doc2';
  const value = h.report({ receipt: { outcome: 'ok' } });
  delete value.content;
  await h.finish(value);
  assert.deepEqual(await h.act(h.input(table(2))), denied);
  h.next(act.action);
  h.issue();
  await h.finish(h.report(elements(2)));
  assert.deepEqual(await h.act(h.input({ ...table(2), ref: 't1' })), denied);
  if (!allowed) return assert.deepEqual(await h.act(h.input(table(2))), denied);
  h.next(table(2));
  h.issue();
}

test('only signed consecutive fresh observations can produce an original-call workbook', async t => {
  const h = await fixture(t, { workbook });
  await startTable(h);
  const first = { call: h.call, source: h.source };
  const value = page(h, 1);
  assert.deepEqual(h.send(page(h, 1, { series: { ...workbook, other: true } })), denied);
  assert.deepEqual(h.send(page(h, 1, { data: { ...value.content.data, page: 2 } })), denied);
  const one = await h.finish(value);
  assert.equal(one.page, 1);
  assert.ok(!one.content && !one.artifact);
  assert.deepEqual(await h.act(h.input({ ...table(2), rows: [['fake']] })), denied);
  for (const step of [table(1), table(2), { ...table(2), ref: 't1' }, table(3)])
    assert.deepEqual(await h.act(h.input(step)), denied);
  await turnPage(h);
  const final = page(h, 2);
  assert.deepEqual(h.send(final, first), denied);
  const { artifact: a } = await h.finish(final);
  assert.equal(a.kind, 'agent-browser/workbook@1');
  assert.equal(a.rowCount, 4);
  assert.equal(a.call, h.call);
  assert.equal(a.source, h.source);
  assert.equal(a.filename, 'table.xlsx');
  const read = { op: 'read', artifact: a.id, part: 0, offset: 0, bytes: a.bytes, sha256: a.sha256, version: 1 };
  for (const extra of [{ artifact: 'other' }, { part: -1 }, { part: 1, offset: a.partBytes }, { part: 0.5 },
    { bytes: a.bytes + 1 }, { sha256: 'other' }, { offset: 1 }, { version: 2 }, { purpose: 'read' }, { path: 'x' }])
    assert.deepEqual(h.send({ ...read, ...extra }), denied);
  for (const e of [first, { source: randomUUID() }, { thread: randomUUID() }, { purpose: 'receipt' }, { purpose: 'issue' },
    { expiresAt: scope.expiresAt - 1 }, { binding: hash('new') }, { scope: hash('other') }])
    assert.deepEqual(h.send(read, e), denied);
  const recover = { op: 'artifact', version: 1 };
  assert.deepEqual(h.send(recover), { artifact: a });
  for (const other of [h.first, first, { source: first.source }, { call: first.call }, { thread: 'other' },
    { instance: hash('another') }, { binding: hash('other') }, { purpose: 'receipt' }]) assert.deepEqual(h.send(recover, other), denied);
  const result = h.send(read);
  assert.deepEqual(h.send(read), result);
  assert.equal(Buffer.from(result.data, 'base64').length, a.bytes);
  for (const file of readdirSync(h.state)) assert.doesNotMatch(readFileSync(join(h.state, file), 'utf8'), /危险公式|相同|table.xlsx/);
  t.mock.timers.tick(scope.expiresAt - Date.now());
  assert.deepEqual(h.send(read), denied);
});

test('changed series, page count, columns, hidden or truncated cells break collection', async t => {
  const h = await fixture(t, { workbook });
  for (const patch of [{ dataset: hash('other') }, { query: hash('other') }, { revision: hash('other') }, { pageCount: 3 },
    'headers', 'pageCount', 'redacted', 'truncated']) {
    await startTable(h);
    await h.finish(page(h, 1));
    await turnPage(h);
    const { data } = page(h, 2).content;
    const value = patch === 'redacted' ? h.report(payload('table', { state: patch })) :
      page(h, 2, patch === 'headers' ? { data: { ...data, headers: data.headers.toReversed() } } :
        patch === 'pageCount' ? { data: { ...data, pageCount: 3 } } :
        patch === 'truncated' ? { state: patch, data: { ...data, truncated: true } } :
        { series: { ...workbook, ...patch } });
    const answer = await h.finish(value);
    assert.equal(answer.status, 'failed');
    assert.ok(!answer.artifact && !answer.content);
    assert.deepEqual(await h.act(h.input(table(2))), denied);
  }
});

test('conflicting signed receipts invalidate the collection without replacing the first page', async t => {
  const h = await fixture(t, { workbook });
  await startTable(h);
  const value = page(h, 1);
  await h.finish(value);
  assert.deepEqual(h.send(page(h, 1, { data: { ...value.content.data, rows: [['other', false]] } })), { code: 'CONFLICT' });
  await turnPage(h, false);
});

test('receipt deadline after commit ends the waiting act without advancing the workbook on retry', async t => {
  const h = await fixture(t, { workbook });
  await startTable(h);
  await h.finish(page(h, 1));
  await turnPage(h);
  const last = page(h, 2);
  const append = t.mock.method(WorkbookDelivery.prototype, 'append');
  const build = t.mock.method(WorkbookDelivery.prototype, 'build');
  const close = t.mock.method(WorkbookDelivery.prototype, 'close');
  // Advance only past the receipt deadline, immediately after SQLite commits it.
  const { exec } = DatabaseSync.prototype;
  const transaction = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    exec.call(this, sql);
    if (sql === 'COMMIT') t.mock.timers.tick(1);
  });
  assert.deepEqual(h.send(last, {}, { deadline: Date.now() + 1 }), denied);
  transaction.mock.restore();
  assert.deepEqual(await Promise.race([h.pending, setImmediate('still waiting')]), {
    taskId: h.taskId, site, version: 1, document: h.view.document, snapshot: h.view.snapshot, status: 'failed',
  });
  assert.deepEqual(h.send(last), vector.reportResult);
  assert.deepEqual(h.send(h.claim()), denied);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(append.mock.callCount(), 0);
  assert.equal(build.mock.callCount(), 0);
});

test('cancel, revoke or hand back during compression cannot publish the old workbook', async t => {
  const h = await fixture(t, { workbook: { ...workbook, pageCount: 1 } });
  for (const reason of ['cancel', 'revoked', 'paused']) {
    await startTable(h);
    const old = h.pending;
    const result = h.send(page(h, 1));
    assert.ok(result instanceof Promise);
    assert.deepEqual(h.send(page(h, 1)), vector.reportResult);
    if (reason === 'cancel') h.controller.abort();
    else assert.deepEqual(h.stop(reason), { status: reason });
    assert.ok(!(await old).artifact);
    if (reason === 'paused') {
      h.view.snapshot++;
      assert.equal(h.activate({ binding: hash('second') }, { version: 2 }).version, 2);
    }
    assert.deepEqual(await result, denied);
  }
});

test('module restart cannot revive old tasks, receipts or artifacts from the same database', async t => {
  const h = await fixture(t, { workbook: { ...workbook, pageCount: 1 } });
  await startTable(h);
  const last = page(h, 1);
  const { artifact: a } = await h.finish(last);
  const read = { op: 'read', artifact: a.id, part: 0, offset: 0, bytes: a.bytes, sha256: a.sha256, version: 1 };
  assert.ok(h.send(read).data);
  await h.restart();
  assert.deepEqual(h.send(read), denied);
  assert.deepEqual(h.send(last), denied);
  assert.deepEqual(await h.act(h.input(act.action)), denied);
});

test('an oversized collection cannot be published even when each signed page fits', async t => {
  const h = await fixture(t, { workbook });
  await startTable(h);
  const many = n => page(h, n, { data: { ...page(h, n).content.data, rows: Array(5001).fill([0, 0]) } });
  assert.equal((await h.finish(many(1))).page, 1);
  await turnPage(h);
  const rejected = await h.finish(many(2));
  assert.equal(rejected.status, 'failed');
  assert.ok(!rejected.artifact);
});
