import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import readExcelFile from 'read-excel-file/node';
import { strFromU8, unzipSync } from 'fflate';
import { canonical } from '../../../plugins/browser/lib/task-policy.mjs';

export async function check(t, world, { ticketDigest: hash, derivedUUID, exchange, until }) {
  const { w, service, thread, record, locate, scope, instance, phone, other, grant, envelope, send, denied } = world;
  const plugin = service.plugins.catalog.get('agent-browser');
  assert.equal(plugin.version, '0.4.0');
  assert.equal(plugin.main, 'lib/provider.mjs');
  const sum = createHash('sha256');
  for (const file of ['package.json', ...readdirSync(join(plugin.dir, 'lib')).sort().map(name => 'lib/' + name)]) {
    const bytes = readFileSync(join(plugin.dir, file));
    assert.deepEqual(bytes, readFileSync(new URL('../../../plugins/browser/' + file, import.meta.url)));
    sum.update(bytes);
  }
  t.diagnostic('candidate ' + plugin.version + ' sha256 ' + sum.digest('hex'));
  const { site } = scope;
  const series = { dataset: hash('catalog'), query: hash({ sort: 'newest' }), revision: hash('v1'), pageCount: 2 };
  const choice = { device: 'phone', browser: 'app', profile: 'work', page: 'catalog', sites: [site],
    actions: ['observe', 'click', 'extract'], returns: ['elements', 'table'], workbook: series, expiresAt: Date.now() + 90000 };
  const view = { device: 'phone', browser: 'app', profile: 'work', page: 'catalog', site, document: 'doc1',
    snapshot: 1, connected: true, foreground: true, continuous: true, capabilities: choice.actions };
  const tool = 'agent-browser_task_act';
  let ticket, call, source, pending, taskId, fingerprint, as;
  const request = (purpose, value, fields) => envelope(phone, ticket, instance,
    { purpose, value, call, ...(purpose === 'issue' ? {} : { source }), ...fields });
  async function native(purpose, value, fields) {
    const reply = await send(phone, request(purpose, value, fields));
    assert.ok(reply.result, JSON.stringify(reply.error));
    return reply.result;
  }
  async function begin(action) {
    as = randomUUID();
    const input = { site, action, ...(taskId ? { taskId, version: 1, snapshot: view.snapshot, document: view.document } : {}) };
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
      ({ fingerprint } = await native('issue', { op: 'authorize', version: 1, scope: choice, view }));
    } else fingerprint = intent.fingerprint;
    assert.equal(fingerprint, hash([taskId, { id: call, action, document: view.document, snapshot: view.snapshot, version: 1 }]).slice(7));
  }
  async function issue(action) {
    await begin(action);
    const claim = { op: 'claim', version: 1, view, fingerprint, risk: 'low', target: 'allowed', field: 'none', decision: 'automatic' };
    source = derivedUUID('session-tool', thread, 'shim-1', as);
    for (const purpose of ['receipt', 'read']) assert.equal((await native(purpose, claim)).code, 'DENIED');
    if (action.kind === 'click') {
      assert.equal((await native('issue', claim)).status, 'needsConfirmation');
      claim.decision = 'confirmed';
    }
    assert.deepEqual(await native('issue', claim), { status: 'issued', action, source });
    assert.equal((await native('issue', claim)).code, 'DENIED');
  }
  function report(result, content) {
    const receipt = { outcome: 'ok', ...(content ? { result, bytes: Buffer.byteLength(canonical(content)), sha256: hash(content).slice(7) } : {}) };
    return { op: 'report', version: 1, view, fingerprint, receipt, release: 'checked', ...(content ? { content } : {}) };
  }
  async function finish(value) {
    assert.equal((await native('issue', value)).code, 'DENIED');
    assert.equal((await native('receipt', value)).status, 'reported');
    const answer = await pending;
    assert.ok(!answer.isError, answer.content[0].text);
    assert.equal((await native('receipt', value)).status, 'reported');
    return JSON.parse(answer.content[0].text);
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
    assert.equal((await native('read', read, prior)).code, 'DENIED');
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

  const small = await collect(2, 6000);
  const large = await collect(14, 90000);
  await delay(Math.max(0, small.original.ticket.exp - Date.now()));
  await denied(phone, request('read', small.read, small.original));
  const wrong = await w.created(w.admin, { ...w.fresh(), packaged: undefined });
  await denied(phone, request('read', large.read, { ticket: grant(phone, { binding: { thread: wrong, project: null, run: null } }) }));
  await service.stop(thread);
  await until(() => !service.runs.get(thread)?.turn, 'original turn ended');
  service.sessionPrincipals.sweep();
  assert.ok((await native('read', large.read)).data);
  await w.ask(w.admin, 'POST', '/v1/threads/' + thread + '/messages', { requestId: randomUUID(), text: 'output-hold' });
  await w.working(thread);
  await begin(observe);
  // Ending act can win the host's final issue liveness check. Verify the actual effect on both paths.
  const stopped = await send(phone, request('issue', { op: 'stop', version: 1, reason: 'revoked' }));
  if (stopped.error) {
    assert.equal(stopped.error.code, 'forbidden');
    assert.equal(stopped.error.effects, 'unknown');
  } else assert.equal(stopped.result.status, 'revoked');
  assert.equal(JSON.parse((await pending).content[0].text).status, 'revoked');
  assert.equal((await native('read', { ...large.read, part: 1, offset: 524288 }, large.original)).code, 'DENIED');

  taskId = undefined;
  await issue(observe);
  const late = report('elements', { state: 'complete', data: [{ ref: 'x', label: '合成', role: 'table', disabled: false }] });
  await exchange(service, { thread, token: service.runs.get(thread).token, shim: 'shim-1',
    message: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: as } } });
  assert.match((await pending).content[0].text, /^canceled: /);
  await until(async () => !JSON.parse((await locate()).spec.pending).some(x => x.call === call), 'cancel reached provider');
  await denied(phone, request('issue', { op: 'intent' }));
  for (let i = 0; i < 2; i++) assert.deepEqual(await native('receipt', late), { status: 'reported' });
  t.diagnostic('expired ticket, wrong origin/device/thread, revocation and cancellation checked, late receipt idempotent');
}
