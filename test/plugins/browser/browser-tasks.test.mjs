import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openBrowserTasks } from '../../../plugins/browser/lib/browser-tasks.mjs';

const scope = {
  device: 'phone', browser: 'app', profile: 'work', page: 'catalog', sites: ['https://shop.example'],
  actions: ['navigate', 'observe', 'input', 'select', 'click', 'scroll', 'wait', 'extract', 'preview'],
  returns: ['elements', 'text', 'preview'],
};
const native = {
  self: true, owner: 'alice', session: 'chat', agent: 'agent', lineage: 'original',
  native: true, anchor: { call: 'first', source: 'source' }, instance: 'window1', device: 'phone', browser: 'app', profile: 'work', page: 'catalog',
  site: scope.sites[0], document: 'doc1', snapshot: 1, connected: true, continuous: true, foreground: true,
  capabilities: scope.actions, risk: 'low', permitted: true, ordinaryField: true,
};
const ok = { outcome: 'ok' };
const click = { kind: 'click', ref: 'next' };
const denied = { code: 'DENIED' };

function fixture(t, changes = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'browser-tasks-'));
  const ctx = Symbol();
  const h = {
    dir, ctx, facts: { ...native }, now: Date.now(),
    open() {
      h.db = openBrowserTasks(dir, {
        now: () => h.now,
        verify(context, check) {
          if (context !== ctx) return;
          h.check = check;
          return h.facts;
        },
      });
    },
    approve(version = 1) {
      const { instance, document, snapshot, site } = h.facts;
      h.facts.binding = 'sha256:' + String(version).padStart(64, '0');
      h.facts.until = h.scope.expiresAt;
      h.facts.approval = { taskId: h.task, version, instance, document, snapshot, site };
    },
    activate(version = 1) {
      h.approve(version);
      assert.deepEqual(h.db.activate(ctx, h.task), { status: 'active', version });
      h.facts.grant = { taskId: h.task, version };
    },
    step(id = 'next', action = click) {
      return { id, action, version: h.facts.grant?.version ?? 1, document: h.facts.document, snapshot: h.facts.snapshot };
    },
    prepare(step = h.step()) { return h.db.prepare(ctx, h.task, step); },
    claim(step = h.step()) { return h.db.claim(ctx, h.task, step); },
    issue(step = h.step()) {
      assert.equal(h.prepare(step).status, 'unissued');
      assert.deepEqual(h.claim(step), { status: 'issued', action: step.action });
      h.facts.reportedFingerprint = h.check.fingerprint;
      h.facts.receiptAllowed = true;
    },
    report(id = 'next', receipt = ok) { return h.db.report(ctx, h.task, id, receipt); },
    inspect(id = 'next') { return h.db.inspect(ctx, h.task, id); },
    stop(reason) {
      h.facts.control = { ...native.anchor, version: h.facts.grant.version, taskId: h.task, reason };
      assert.deepEqual(h.db.stop(ctx, h.task, reason), { status: reason });
    },
  };
  h.open();
  t.after(() => {
    h.db.close();
    rmSync(dir, { recursive: true });
  });
  h.scope = { ...scope, expiresAt: h.now + 60000, ...changes };
  const request = h.db.request(ctx, h.scope);
  assert.equal(request.status, 'pending');
  h.task = request.taskId;
  return h;
}

test('catalog search, select, paginate, extract and preview in one grant', t => {
  const h = fixture(t);
  assert.deepEqual(h.claim(), denied);
  h.activate();
  const actions = [
    { kind: 'navigate', url: 'https://shop.example/catalog' }, { kind: 'observe' },
    { kind: 'input', ref: 'search', text: '蓝色样品' }, { kind: 'select', ref: 'sort', option: 'price' },
    click, { kind: 'scroll', dy: -300 }, { kind: 'wait', ms: 500 },
    { kind: 'extract', ref: 'price' }, { kind: 'preview' },
  ];
  for (const [index, action] of actions.entries()) {
    const step = h.step(String(index), action);
    h.issue(step);
    assert.deepEqual(h.claim(step), denied);
    assert.deepEqual(h.prepare(h.step('overtake')), denied);
    assert.equal(h.inspect(step.id).action, 'unknown');
    h.facts.snapshot++;
    if (action.kind === 'navigate') h.facts.document = 'doc2';
    const result = { observe: 'elements', extract: 'text', preview: 'preview' }[action.kind];
    const receipt = result ? { ...ok, result, bytes: 128, sha256: 'a'.repeat(64) } : ok;
    assert.equal(h.report(step.id, receipt).status, 'reported');
    assert.equal(h.report(step.id, receipt).status, 'reported');
    assert.equal(h.inspect(step.id).outcome, 'ok');
    assert.deepEqual(h.report(step.id, { outcome: 'failed' }), { code: 'CONFLICT' });
  }
  h.stop('ended');
  assert.deepEqual(h.prepare(), denied);
  assert.deepEqual(h.db.activate(h.ctx, h.task), denied);
});

test('only verified origin and a native approval for this exact task and view activate', t => {
  const h = fixture(t);
  const activate = () => h.db.activate(h.ctx, h.task);
  assert.deepEqual(h.db.request(native, h.scope), denied);
  assert.deepEqual(h.db.request(h.ctx, { ...h.scope, approved: true }), denied);
  assert.deepEqual(activate(), denied);
  h.approve();
  assert.deepEqual(h.db.activate(h.facts, h.task), denied);
  for (const [key, value] of Object.entries({
    self: false, native: false, owner: 'guest', agent: 'other', lineage: 'forwarded', session: 'wrong',
    device: 'tablet', browser: 'other', profile: 'wrong', page: 'other', instance: 'window2',
    site: 'https://other.example', snapshot: 2, document: 'doc2', connected: false, foreground: false,
  })) {
    const original = h.facts[key];
    h.facts[key] = value;
    assert.deepEqual(activate(), denied, key);
    delete h.facts[key];
    assert.deepEqual(activate(), denied, key);
    h.facts[key] = original;
  }
  h.facts.approval.taskId = 'another';
  assert.deepEqual(activate(), denied);
  h.activate();
  h.prepare();
  for (const key of ['session', 'agent', 'lineage', 'instance', 'device', 'browser']) {
    h.facts[key] = 'wrong';
    assert.deepEqual(h.claim(), denied, key);
    h.facts[key] = native[key];
  }
  assert.deepEqual(h.db.stop(h.ctx, h.task, 'ended'), denied);
  assert.deepEqual(h.db.claim(h.facts, h.task, h.step()), denied);
  assert.equal(h.inspect().action, 'unissued');
});

test('bounded scope, capability, strict payload and ordinary fields only', t => {
  const h = fixture(t, { returns: ['text'], actions: scope.actions.filter(a => a !== 'wait') });
  for (const change of [{ sites: ['http://shop.example'] }, { sites: ['https://shop.example/path'] },
    { actions: ['script'] }, { returns: ['cookies'] }, { expiresAt: h.now + 300001 }])
    assert.deepEqual(h.db.request(h.ctx, { ...h.scope, ...change }), denied);
  h.activate();
  for (const action of [
    { kind: 'script' }, { kind: 'fetch' }, { kind: 'storage' }, { kind: 'credentials' },
    { kind: 'navigate', url: 'javascript:alert(1)' }, { kind: 'navigate', url: 'https://shop.example.evil/' },
    { kind: 'navigate', url: 'https://user:pw@shop.example/' }, { kind: 'navigate', url: 'https://shop.example/?token=x' },
    { kind: 'input', ref: 'x', text: 'a'.repeat(257) }, { kind: 'select', ref: 'x', option: '#secret' },
    { kind: 'scroll', dy: 2001 }, { kind: 'wait', ms: 500 }, { kind: 'preview' }, { kind: 'observe' },
    { ...click, approved: true }, { ...click, ref: 'input[type=password]' },
  ]) assert.deepEqual(h.prepare(h.step('x', action)), denied);
  assert.deepEqual(h.prepare({ ...h.step(), self: true }), denied);
  const input = h.step('input', { kind: 'input', ref: 'q', text: 'sample' });
  h.facts.ordinaryField = false;
  assert.deepEqual(h.prepare(input), denied);
  h.facts.ordinaryField = true;
  h.prepare(input);
  for (const change of [{ ordinaryField: false }, { permitted: false }, { capabilities: [] }, { risk: 'blocked' }]) {
    h.facts = { ...h.facts, ...change };
    assert.deepEqual(h.claim(input), denied);
    Object.assign(h.facts, native);
  }
  assert.equal(h.inspect('input').action, 'unissued');
});

test('frozen parameters and per-step native confirmation survive risk reclassification', t => {
  const h = fixture(t);
  h.activate();
  h.facts.risk = 'sensitive';
  h.facts.canConfirm = true;
  assert.equal(h.prepare().status, 'needsConfirmation');
  const first = h.check.fingerprint;
  h.facts.risk = 'low';
  assert.equal(h.claim().status, 'needsConfirmation');
  h.facts.confirmed = first;
  assert.equal(h.claim(h.step('next', { ...click, ref: 'different' })).code, 'CONFLICT');
  assert.equal(h.claim().status, 'issued');
  Object.assign(h.facts, { receiptAllowed: true, reportedFingerprint: first, risk: 'unknown' });
  assert.equal(h.report().status, 'reported');
  const second = h.step('second');
  assert.equal(h.prepare(second).status, 'needsConfirmation');
  h.facts.confirmed = h.check.fingerprint;
  h.stop('revoked');
  assert.deepEqual(h.claim(second), denied);
  assert.equal(h.inspect('second').action, 'cancelled');
  h.approve(2);
  assert.deepEqual(h.db.activate(h.ctx, h.task), denied);
});

test('handoff, explicit new approval and fresh snapshot fence all old work', t => {
  const h = fixture(t);
  h.activate();
  const old = h.step();
  h.facts.risk = 'unknown';
  assert.equal(h.prepare().status, 'takenOver');
  assert.equal(h.inspect().action, 'cancelled');
  h.approve(2);
  assert.deepEqual(h.db.activate(h.ctx, h.task), denied);
  h.facts.snapshot++;
  assert.deepEqual(h.db.activate(h.ctx, h.task), denied);
  h.activate(2);
  h.facts.risk = 'low';
  assert.deepEqual(h.claim(old), denied);
  assert.equal(h.prepare().code, 'CONFLICT');
  assert.deepEqual(h.prepare({ ...h.step('old'), snapshot: 1 }), denied);
  assert.deepEqual(h.prepare({ ...h.step('old'), version: 1 }), denied);
  h.issue(h.step('fresh'));
});

test('live invalidations cancel unissued actions permanently, including expiry at the boundary', t => {
  for (const [status, change] of [
    ['paused', { grant: undefined }], ['paused', { grant: { taskId: 'other', version: 1 } }],
    ['profileChanged', { profile: 'personal' }], ['background', { foreground: false }],
    ['pageLost', { page: 'other' }], ['pageLost', { site: 'https://other.example' }],
    ['pageLost', { document: 'doc2' }], ['pageLost', { snapshot: 2 }],
    ['disconnected', { connected: false }], ['disconnected', { continuous: false }], ['expired', {}],
  ]) {
    const h = fixture(t);
    h.activate();
    h.prepare();
    if (status === 'expired') h.now = h.scope.expiresAt;
    const original = h.facts;
    h.facts = { ...original, ...change };
    assert.deepEqual(h.claim(), denied);
    h.facts = original;
    assert.equal(h.inspect().status, status);
    assert.equal(h.inspect().action, 'cancelled');
    assert.deepEqual(h.claim(), denied);
  }
});

test('late metadata must match the original instance, exact issuance and current permission', t => {
  const h = fixture(t);
  h.activate();
  h.issue(h.step('next', { kind: 'extract', ref: 'summary' }));
  h.stop('disconnected');
  assert.deepEqual(h.prepare(h.step('another')), denied);
  const receipt = { outcome: 'ok', result: 'text', bytes: 23, sha256: 'b'.repeat(64) };
  for (const change of [{ result: 'preview' }, { bytes: 65537 }, { sha256: 'invalid' }, { data: 'private' }])
    assert.deepEqual(h.report('next', { ...receipt, ...change }), denied);
  const original = h.facts;
  for (const change of [
    { instance: 'window2' }, { session: 'wrong' }, { self: false }, { connected: false },
    { reportedFingerprint: 'wrong' }, { receiptAllowed: false }, { capabilities: [] },
    { grant: { taskId: h.task, version: 2 } }, { document: 'other' }, { site: 'https://other.example' },
  ]) {
    h.facts = { ...original, ...change };
    assert.deepEqual(h.report('next', receipt), denied);
  }
  h.facts = original;
  assert.equal(h.inspect().action, 'unknown');
  assert.equal(h.report('next', receipt).status, 'reported');
  assert.equal(h.report('next', { ...receipt, bytes: 24 }).code, 'CONFLICT');
  assert.equal(h.inspect().status, 'disconnected');
  h.stop('revoked');
  assert.deepEqual(h.report('next', receipt), denied);
});

test('handback before receipt releases the old issuance without replay or interference', t => {
  for (const reason of ['disconnected', 'takenOver']) {
    const h = fixture(t);
    h.activate();
    const old = h.step();
    h.issue(old);
    h.stop(reason);
    h.db.close();
    h.open();
    h.facts.snapshot++;
    h.activate(2);
    assert.deepEqual(h.claim(old), denied);
    assert.equal(h.prepare(h.step(old.id)).code, 'CONFLICT');
    const fresh = h.step('fresh');
    assert.deepEqual(h.prepare(fresh), { status: 'unissued' });
    assert.deepEqual(h.report(old.id), denied);
    assert.deepEqual(h.inspect(old.id), { status: 'active', version: 2, action: 'unknown', outcome: undefined });
    assert.equal(h.claim(fresh).status, 'issued');
    h.facts.reportedFingerprint = h.check.fingerprint;
    assert.equal(h.report(fresh.id).status, 'reported');
  }
});

test('revoked, expired and reauthorized grants reject unresolved receipts without inferring success', t => {
  for (const status of ['revoked', 'expired', 'takenOver']) {
    const h = fixture(t);
    h.activate();
    h.issue();
    if (status === 'expired') h.now = h.scope.expiresAt;
    else h.stop(status);
    if (status === 'takenOver') {
      h.facts.snapshot++;
      h.activate(2);
    }
    assert.deepEqual(h.report(), denied);
    assert.equal(h.inspect().action, 'unknown');
    assert.equal(h.inspect().outcome, undefined);
    h.now = h.scope.expiresAt + 86400000;
    assert.deepEqual(h.inspect(), denied);
  }
});

test('private database, error paths and status omit input, navigation paths and host evidence', t => {
  const h = fixture(t);
  h.activate();
  const secret = 'sample-private-47921';
  const step = h.step('x', { kind: 'input', text: secret, ref: 'q' });
  h.facts.extra = secret;
  h.issue(step);
  assert.equal(h.report('x').status, 'reported');
  h.issue(h.step('y', { kind: 'navigate', url: scope.sites[0] + '/' + secret }));
  const broken = openBrowserTasks(h.dir, { verify() { throw new Error(secret); } });
  assert.deepEqual(broken.inspect(h.ctx, h.task), { code: 'UNAVAILABLE' });
  broken.close();
  assert.deepEqual(h.inspect('x'), { status: 'active', version: 1, action: 'reported', outcome: 'ok' });
  for (const file of readdirSync(h.dir))
    assert.equal(readFileSync(join(h.dir, file)).includes(secret), false);
});

// All children open the same WAL and signal readiness before any can start.
async function race(h, calls) {
  const clients = calls.map(([operation, args, facts = {}]) => {
    const child = fork(new URL('./task-client.mjs', import.meta.url));
    const ready = once(child, 'message');
    const exit = once(child, 'exit');
    child.send({ dir: h.dir, facts: { ...h.facts, ...facts }, operation, args: [h.task, ...args] });
    return { child, ready, exit };
  });
  await Promise.all(clients.map(c => c.ready));
  return Promise.all(clients.map(async ({ child, exit }) => {
    const result = once(child, 'message');
    child.send('start');
    const [message] = await result;
    assert.deepEqual(await exit, [0, null]);
    return message;
  }));
}

test('two devices, two windows and duplicate claimants contend, process reopen never reissues', async t => {
  const h = fixture(t);
  h.activate();
  h.prepare();
  const fingerprint = h.check.fingerprint;
  const claim = ['claim', [h.step()]];
  const results = await race(h, [
    [...claim, { device: 'tablet' }], [...claim, { instance: 'window2' }],
    claim, claim, ['claim', [h.step('next', { ...click, ref: 'changed' })]],
  ]);
  assert.deepEqual(results.slice(0, 2), [denied, denied]);
  assert.equal(results.filter(r => r.status === 'issued').length, 1);
  assert.equal(results[4].code, 'CONFLICT');
  h.db.close();
  h.open();
  assert.equal(h.inspect().action, 'unknown');
  assert.deepEqual(h.claim(), denied);
  assert.deepEqual(h.prepare(h.step('another')), denied);
  h.facts.receiptAllowed = true;
  h.facts.reportedFingerprint = fingerprint;
  assert.equal(h.report('next', { outcome: 'failed' }).status, 'reported');
  assert.equal(h.inspect().outcome, 'failed');
  assert.deepEqual(h.claim(), denied);
});

test('stop and claim serialize across processes with no revival or late delivery', async t => {
  for (const reason of ['revoked', 'pageLost', 'paused']) {
    const h = fixture(t);
    h.activate();
    h.prepare();
    h.facts.reportedFingerprint = h.check.fingerprint;
    h.facts.receiptAllowed = true;
    const [stop, claim] = await race(h, [
      ['stop', [reason], { control: { ...native.anchor, version: 1, taskId: h.task, reason } }], ['claim', [h.step()]],
    ]);
    assert.equal(stop.status, reason);
    assert.equal(h.inspect().status, reason);
    if (claim.status === 'issued') assert.equal(h.inspect().action, 'unknown');
    else {
      assert.deepEqual(claim, denied);
      assert.equal(h.inspect().action, 'cancelled');
    }
    assert.deepEqual(h.claim(), denied);
    assert.deepEqual(h.report(), denied);
  }
});

test('only the pending receipt advances the document, reconnect cannot silently resume', t => {
  const h = fixture(t);
  h.activate();
  const step = h.step();
  h.issue(step);
  h.facts.document = 'new';
  h.facts.snapshot++;
  assert.deepEqual(h.claim(step), denied);
  assert.deepEqual(h.prepare(h.step('another')), denied);
  assert.equal(h.inspect().status, 'active');
  h.facts.continuous = false;
  assert.equal(h.report().status, 'reported');
  assert.equal(h.inspect().status, 'disconnected');
  h.facts.continuous = true;
  assert.deepEqual(h.prepare(h.step('another')), denied);
});

test('confirmation cannot be bypassed on a repeated prepare or by changing the action after prepare', t => {
  const h = fixture(t);
  h.activate();
  const step = h.step();
  assert.equal(h.prepare(step).status, 'unissued');
  h.facts.risk = 'unknown';
  h.facts.canConfirm = true;
  assert.equal(h.prepare(step).status, 'needsConfirmation');
  h.facts.risk = 'low';
  assert.equal(h.claim(step).status, 'needsConfirmation');
  h.facts.confirmed = h.check.fingerprint;
  step.action = { kind: 'click', ref: 'other' };
  assert.equal(h.claim(step).code, 'CONFLICT');
  assert.equal(h.claim().status, 'issued');
});

test('a full task cannot grow beyond the action budget', t => {
  const h = fixture(t);
  h.activate();
  for (let i = 0; i < 128; i++) {
    h.issue(h.step(String(i)));
    assert.equal(h.report(String(i)).status, 'reported');
  }
  assert.deepEqual(h.prepare(), denied);
});

test('verification cannot change frozen parameters and expiry is checked after verification', t => {
  const h = fixture(t);
  h.activate();
  const step = h.step('q', { kind: 'input', ref: 'search', text: 'original' });
  h.prepare(step);
  const other = openBrowserTasks(h.dir, {
    now: () => h.now,
    verify(ctx, check) {
      if (check.phase === 'claim') {
        step.action.text = 'changed';
        check.step.action.text = 'also changed';
      } else h.now = h.scope.expiresAt;
      return h.facts;
    },
  });
  t.after(() => other.close());
  h.facts.reportedFingerprint = h.check.fingerprint;
  h.facts.receiptAllowed = true;
  const issued = other.claim(h.ctx, h.task, step);
  assert.equal(issued.action.text, 'original');
  assert.deepEqual(other.report(h.ctx, h.task, 'q', ok), denied);
  assert.equal(h.inspect('q').status, 'expired');
  assert.equal(h.inspect('q').action, 'unknown');
});

test('concurrent receipt writers agree on exactly one outcome', async t => {
  const h = fixture(t);
  h.activate();
  h.issue();
  const [success, failure] = await race(h, [
    ['report', ['next', ok]], ['report', ['next', { outcome: 'failed' }]],
  ]);
  const outcome = h.inspect().outcome;
  const [winner, other] = outcome === 'ok' ? [success, failure] : [failure, success];
  assert.equal(winner.status, 'reported');
  assert.equal(other.code, 'CONFLICT');
  assert.equal(h.report('next', { outcome }).status, 'reported');
});

test('version 1 pending extraction retains its text-only receipt and cannot be issued again', t => {
  const h = fixture(t);
  h.activate();
  const step = h.step('x', { kind: 'extract', ref: 'summary' });
  h.issue(step);
  h.db.close();
  const old = new DatabaseSync(join(h.dir, 'browser-tasks.sqlite'));
  old.exec('DROP INDEX original_call; ALTER TABLE actions DROP COLUMN locator; ALTER TABLE actions DROP COLUMN result; PRAGMA user_version=1');
  old.close();
  h.open();
  assert.equal(h.inspect('x').action, 'unknown');
  assert.deepEqual(h.claim(step), denied);
  const receipt = { outcome: 'ok', result: 'text', bytes: 1, sha256: 'a'.repeat(64) };
  assert.deepEqual(h.report('x', { ...receipt, result: 'table' }), denied);
  assert.deepEqual(h.report('x', receipt), { status: 'reported' });
});
