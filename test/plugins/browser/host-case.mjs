import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import readExcelFile from 'read-excel-file/node';
import { strFromU8, unzipSync } from 'fflate';
import { canonical } from '../../../plugins/browser/lib/task-policy.mjs';

function checkVectors(vector, { verifyPersonProof, verifyActionTicket, decodeWirePayload, sha256Body, ticketDigest, MAX_PROOF_BYTES }, derivedUUID) {
  const targetMachine = vector.wire.activate.body.input.ticket.audience.machine;
  const now = 1900000000000, adminRoot = vector.intentResult.owner;
  for (const [name, { body, person }] of Object.entries(vector.wire)) {
    const options = { now, targetMachine, requestId: body.requestId, path: '/v1/calls', method: 'POST' };
    const owner = decodeWirePayload(person, MAX_PROOF_BYTES);
    assert.ok(verifyPersonProof(owner, { ...options, expectedSubject: adminRoot, bodyHash: sha256Body(JSON.stringify(body)) }).ok);
    const { proof, ...input } = body.input;
    const { ticket, scope, ...fields } = input;
    assert.deepEqual(fields, name === 'recover' ? vector.workbook.recover : vector[name]);
    assert.equal(fields.call, derivedUUID('hosted-call', vector.intentResult.machine + '/host', fields.source ?? vector.activateResult.source));
    if (name === 'stop') continue;
    assert.ok(verifyPersonProof(proof, { ...options, expectedSubject: vector.resource.instance, bodyHash: ticketDigest({ ...body, input }) }).ok);
    const resource = ticketDigest({ ...vector.resource, record: body.record, device: body.parent.id, scope });
    assert.ok(verifyActionTicket(ticket, { now, targetMachine, adminRoot, requireAdmin: true, action: 'native.execute',
      requestId: ticketDigest(scope), binding: { thread: vector.thread }, operation: body.operation, resource }).ok);
  }
}

export async function check(t, world, { signatures, derivedUUID, exchange, until }) {
  const hash = signatures.ticketDigest;
  const { w, service, thread, record, locate, scope, instance, phone, other, grant, envelope, stop, send, denied, second } = world;
  const plugin = service.plugins.catalog.get('agent-browser');
  assert.equal(plugin.version, '0.5.0');
  assert.equal(plugin.main, 'lib/provider.mjs');
  const sum = createHash('sha256');
  for (const file of ['package.json', ...readdirSync(join(plugin.dir, 'lib')).sort().map(name => 'lib/' + name)]) {
    const bytes = readFileSync(join(plugin.dir, file));
    assert.deepEqual(bytes, readFileSync(new URL('../../../plugins/browser/' + file, import.meta.url)));
    sum.update(bytes);
  }
  checkVectors(JSON.parse(readFileSync(join(plugin.dir, 'protocol/v1.json'))), signatures, derivedUUID);
  t.diagnostic('candidate ' + plugin.version + ' sha256 ' + sum.digest('hex'));
  const { site } = scope;
  const series = { dataset: hash('catalog'), query: hash({ sort: 'newest' }), revision: hash('v1'), pageCount: 2 };
  const choice = { device: 'phone', browser: 'app', profile: 'work', page: 'catalog', sites: [site],
    actions: ['observe', 'click', 'extract'], returns: ['elements', 'table'], workbook: series, expiresAt: Date.now() + 90000 };
  const view = { device: 'phone', browser: 'app', profile: 'work', page: 'catalog', site, document: 'doc1',
    snapshot: 1, connected: true, foreground: true, continuous: true, capabilities: choice.actions };
  const tool = 'agent-browser_task_act';
  let ticket, call, source, pending, taskId, fingerprint, as, first, version = 1;
  const lookup = async () => JSON.parse((await locate()).spec.controls).find(c => c.match === hash([thread, first.call]));
  async function interrupt(reason, target = phone) {
    const control = await until(async () => {
      const row = await lookup();
      return row?.version === version && row;
    }, 'current control');
    assert.deepEqual(control, { ...first, match: hash([thread, first.call]), version });
    assert.deepEqual(await send(target, stop(target, reason, version, first)), { result: { status: reason } });
  }
  const approval = () => ({ document: view.document, snapshot: view.snapshot, version, purpose: 'activate', value: {} });
  const request = (purpose, value, fields) => envelope(phone, ticket, instance,
    { purpose, value, call, ...(purpose === 'issue' || purpose === 'activate' ? {} : { source }), ...fields });
  async function native(purpose, value, fields) {
    const reply = await send(phone, request(purpose, value, fields));
    assert.ok(reply.result, JSON.stringify(reply.error));
    return reply.result;
  }
  async function begin(action, previousView) {
    as = randomUUID();
    const input = { site, action, ...(taskId ? { taskId, version, snapshot: view.snapshot, document: view.document, ...previousView } : {}) };
    pending = w.call(thread, tool, input, { as });
    const previous = call;
    call = await until(async () => Promise.race([pending.then(r => assert.fail(r.content[0].text)), locate().then(row => {
      assert.equal(row.id, record.id);
      return JSON.parse(row.spec.pending).find(x => x.call !== previous && x.match === hash([thread, x.call]))?.call;
    })]), 'session act in resource list');
    if (!taskId) {
      scope.range = hash({ purpose: 'intent', thread, call });
      ticket = grant(phone);
    }
    const intent = await native('issue', { op: 'intent' });
    assert.deepEqual(intent.action, action);
    if (!taskId) {
      taskId = intent.taskId;
      scope.range = hash({ taskId, thread, scope: choice });
      ticket = grant(phone, { exp: choice.expiresAt });
      assert.deepEqual(await native('issue', { op: 'freeze', scope: choice, view }), { status: 'pending' });
      assert.equal((await native('issue', { op: 'authorize', version, scope: choice, view })).code, 'DENIED');
      await denied(other, envelope(other, grant(other, { exp: ticket.exp }), instance, { call, ...approval() }));
      await denied(phone, request('activate', {}, { ...approval(), snapshot: view.snapshot + 1 }));
      const active = await native('activate', {}, approval());
      assert.deepEqual(active, { status: 'active', version, source: derivedUUID('session-tool', thread, 'shim-1', as) });
      first = { call, source: active.source };
      ({ fingerprint } = await native('issue', { op: 'intent' }));
    } else fingerprint = intent.fingerprint;
    assert.equal(fingerprint, hash([taskId, { id: call, action, document: view.document, snapshot: view.snapshot, version }]).slice(7));
  }
  async function issue(action, previousView) {
    await begin(action, previousView);
    const claim = { op: 'claim', version, view, fingerprint, risk: 'low', target: 'allowed', field: 'none', decision: 'automatic' };
    source = derivedUUID('session-tool', thread, 'shim-1', as);
    for (const purpose of ['receipt', 'read']) assert.equal((await native(purpose, claim)).code, 'DENIED');
    if (action.kind === 'click') {
      assert.equal((await native('issue', claim)).status, 'needsConfirmation');
      claim.decision = 'confirmed';
    }
    const issued = await native('issue', claim);
    assert.deepEqual(issued, { status: 'issued', action, source });
    source = issued.source;
    assert.equal((await native('issue', claim)).code, 'DENIED');
  }
  function report(result, content) {
    const receipt = { outcome: 'ok', ...(content ? { result, bytes: Buffer.byteLength(canonical(content)), sha256: hash(content).slice(7) } : {}) };
    return { op: 'report', version, view, fingerprint, receipt, release: 'checked', ...(content ? { content } : {}) };
  }
  async function finish(value) {
    assert.equal((await native('issue', value)).code, 'DENIED');
    const received = await native('receipt', value);
    assert.equal(received.status, 'reported');
    const answer = await pending;
    assert.ok(!answer.isError, 'act failed');
    assert.equal((await native('receipt', value)).status, 'reported');
    await until(async () => !JSON.parse((await locate()).spec.pending).some(x => x.call === call), 'act locator cleared');
    const { artifact, ...result } = JSON.parse(answer.content[0].text);
    assert.deepEqual(received.artifact, artifact);
    if (!received.artifact) return result;
    // Recover without using the MCP text or the initial activation pair.
    const recovered = await native('read', { op: 'artifact', version });
    assert.deepEqual(recovered, { artifact: received.artifact });
    return { ...result, ...recovered };
  }
  const observe = { kind: 'observe' };
  const headers = ['文本', '数量', '有效'];
  async function collect(pageCount, ttl) {
    taskId = undefined;
    series.pageCount = pageCount;
    choice.expiresAt = Date.now() + ttl;
    Object.assign(view, { document: 'doc1', snapshot: 1 });
    const expected = [headers];
    let artifact;
    let prior;
    for (let page = 1; page <= series.pageCount; page++) {
      if (page > 1) {
        await issue({ kind: 'click', ref: 'next' });
        view.snapshot++;
        view.document = 'doc' + page;
        assert.equal((await finish(report())).snapshot, page);
      }
      await issue(observe);
      const ref = 'table' + page;
      await finish(report('elements', { state: 'complete', data: [
        { ref, label: '表格', role: 'table', disabled: false }, { ref: 'next', label: '下一页', role: 'button', disabled: false }] }));
      prior = { call, source };
      const rows = [['=1+1', 3, true], ['001', null, false], ['页' + page, page, true]];
      if (pageCount > 2) for (let i = 0; i < 2; i++) rows.push([randomBytes(21000).toString('base64'), i, false]);
      expected.push(...rows);
      await issue({ kind: 'extract', ref, format: 'table', page });
      const answer = await finish(report('table', { state: 'complete', series,
        data: { page, pageCount: series.pageCount, tableId: ref, headers, rows, truncated: false } }));
      assert.equal(answer.status, 'ok');
      assert.equal(answer.content, undefined);
      if (page < series.pageCount) assert.equal(answer.page, page);
      else artifact = answer.artifact;
    }
    assert.equal(artifact.call, call);
    assert.equal(artifact.source, source);
    assert.equal(artifact.filename, 'table.xlsx');
    const { bytes, sha256, partBytes } = artifact;
    assert.equal(partBytes, 524288);
    const read = { op: 'read', version: 1, artifact: artifact.id, bytes, sha256, part: 0, offset: 0 };
    const original = { call, source, ticket, scope: { ...scope } };
    const part = async n => {
      const value = { ...read, part: n, offset: n * partBytes };
      const reply = await native('read', value);
      assert.ok(Buffer.byteLength(JSON.stringify({ result: reply })) <= 1024 ** 2);
      const { data, ...meta } = reply;
      assert.deepEqual(meta, { artifact: read.artifact, part: n, offset: value.offset, bytes, sha256 });
      const chunk = Buffer.from(data, 'base64');
      assert.equal(chunk.length, Math.min(partBytes, bytes - value.offset));
      return chunk;
    };
    const left = await part(0);
    assert.ok(left.equals(await part(0)));
    for (const pair of [first, prior]) {
      assert.equal((await native('read', read, pair)).code, 'DENIED');
      assert.equal((await native('read', { op: 'artifact', version }, pair)).code, 'DENIED');
      await denied(phone, request('read', { op: 'artifact', version }, { source: pair.source }));
    }
    assert.equal((await native('read', read, { ticket: grant(phone, { exp: ticket.exp }) })).code, 'DENIED');
    await denied(phone, request('read', read, { source: randomUUID() }));
    const onOther = otherTicket => envelope(other, otherTicket, instance, { call, source, purpose: 'read', value: read });
    await denied(other, onOther(ticket));
    assert.equal((await send(other, onOther(grant(other, { exp: ticket.exp })))).result?.code, 'DENIED');
    const buffer = pageCount === 2 ? left : Buffer.concat([left, await part(1)]);
    assert.equal(buffer.length, bytes);
    assert.equal(createHash('sha256').update(buffer).digest('hex'), sha256);
    assert.deepEqual((await readExcelFile(buffer))[0].data, expected);
    for (const xml of Object.values(unzipSync(buffer))) assert.doesNotMatch(strFromU8(xml), /<(?:\w+:)?f\b|TargetMode="External"/);
    t.diagnostic(pageCount + ' pages, ' + bytes + ' bytes, ' + Math.ceil(bytes / partBytes) + ' parts, contents and sha256 verified');
    return { original, read };
  }

  const observation = () => report('elements', { state: 'complete', data: [
    { ref: 'next', label: '下一页', role: 'button', disabled: false }] });
  await begin(observe);
  const claim = () => ({ op: 'claim', version, view, fingerprint, risk: 'low', target: 'allowed', field: 'none', decision: 'automatic' });
  const compete = (target, signer) => send(target, envelope(target, grant(target, { exp: ticket.exp }, record, signer), signer,
    { call, value: claim() }));
  const race = await Promise.all([compete(other, instance), compete(phone, second),
    send(phone, request('issue', claim())), send(phone, request('issue', claim()))]);
  assert.deepEqual(race.slice(0, 2).map(x => x.result.code), ['DENIED', 'DENIED']);
  assert.equal(race.filter(x => x.result.status === 'issued').length, 1);
  source = first.source;
  await finish(observation());
  await issue(observe);
  await finish(observation());
  await denied(phone, stop(phone, 'paused', version, { call, source }));
  const initial = ticket;
  for (const reason of ['paused', 'takenOver']) {
    await interrupt(reason, other);
    const previous = { version, snapshot: view.snapshot };
    const old = ticket;
    version++;
    view.snapshot++;
    const renew = { ...approval(), ...first };
    ticket = grant(phone, { exp: old.exp - 1 });
    for (const pass of [initial, old, grant(phone, { exp: old.exp + 1 })])
      await denied(phone, request('activate', {}, { ...renew, ticket: pass }));
    for (const [target, signer] of [[other, instance], [phone, second]])
      await denied(target, envelope(target, grant(target, { exp: ticket.exp }, record, signer), signer, renew));
    await denied(phone, request('activate', {}, { ...renew, snapshot: previous.snapshot }));
    assert.deepEqual(await native('activate', {}, renew), { status: 'active', version, source: first.source });
    await denied(phone, stop(phone, 'revoked', previous.version, first));
    await denied(phone, request('issue', claim(), { call: first.call }));
    await issue(observe, previous);
    assert.equal((await native('issue', claim(), { ticket: old })).code, 'DENIED');
    assert.equal((await finish(observation())).snapshot, view.snapshot);
  }
  await begin({ kind: 'click', ref: 'next' });
  assert.deepEqual(await native('issue', claim()), { status: 'needsConfirmation' });
  await interrupt('revoked');
  assert.equal(JSON.parse((await pending).content[0].text).status, 'revoked');
  await denied(phone, request('issue', { ...claim(), decision: 'confirmed' }));
  t.diagnostic('spec.pending cleared, spec.controls retained first pair, concurrent claims issued once, pause/takeover/renew and confirmation revocation verified');
  version = 1;
  const small = await collect(2, 6000);
  const large = await collect(14, 90000);
  const crossTask = { call: small.original.call, source: small.original.source };
  assert.equal((await native('read', { op: 'artifact', version }, crossTask)).code, 'DENIED');
  assert.equal((await native('read', small.read)).code, 'DENIED');
  await delay(Math.max(0, small.original.ticket.exp - Date.now()));
  await denied(phone, request('read', small.read, small.original));
  const wrong = await w.created(w.admin, { ...w.fresh(), packaged: undefined });
  await denied(phone, request('read', large.read, { ticket: grant(phone, { binding: { thread: wrong, project: null, run: null } }) }));
  await service.stop(thread);
  await until(() => !service.runs.get(thread)?.turn, 'original turn ended');
  service.sessionPrincipals.sweep();
  assert.equal((await native('read', { op: 'artifact', version })).artifact.id, large.read.artifact);
  assert.ok((await native('read', large.read)).data);
  await interrupt('revoked', other);
  await until(async () => !(await lookup()), 'revoked control removed');
  assert.equal((await native('read', { ...large.read, part: 1, offset: 524288 }, large.original)).code, 'DENIED');
  assert.equal((await native('read', { op: 'artifact', version }, large.original)).code, 'DENIED');

  await w.ask(w.admin, 'POST', '/v1/threads/' + thread + '/messages', { requestId: randomUUID(), text: 'output-hold' });
  await w.working(thread);
  taskId = undefined;
  await issue(observe);
  const disconnected = observation();
  await interrupt('disconnected');
  assert.equal(JSON.parse((await pending).content[0].text).outcome, 'unknown');
  await denied(phone, request('issue', claim()));
  assert.deepEqual(await native('receipt', disconnected), { status: 'reported' });
  assert.deepEqual(await native('read', { op: 'artifact', version }), { code: 'DENIED' });
  await interrupt('ended');
  taskId = undefined;
  await issue(observe);
  const late = report('elements', { state: 'complete', data: [{ ref: 'x', label: '合成', role: 'table', disabled: false }] });
  await exchange(service, { thread, token: service.runs.get(thread).token, shim: 'shim-1',
    message: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: as } } });
  assert.match((await pending).content[0].text, /^canceled: /);
  await until(async () => !JSON.parse((await locate()).spec.pending).some(x => x.call === call), 'cancel reached provider');
  await denied(phone, request('issue', { op: 'intent' }));
  for (let i = 0; i < 2; i++) assert.deepEqual(await native('receipt', late), { status: 'reported' });
  await denied(phone, request('activate', {}, { ...approval(), ...first, ticket: grant(phone, { exp: ticket.exp }),
    version: 2, snapshot: view.snapshot + 1 }));
  assert.deepEqual(await native('read', { op: 'artifact', version }), { code: 'DENIED' });
  t.diagnostic('expired ticket, wrong origin/device/thread, revocation and cancellation checked, late receipt idempotent');
}
