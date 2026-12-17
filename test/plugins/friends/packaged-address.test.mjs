import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import locations from '@coda-console/protocol/vectors/friend-packaged-location-v1.json' with { type: 'json' };
import records from '@coda-console/protocol/schemas/friend-packaged-access/records-v1.json' with { type: 'json' };
import { packagedManifest, start } from '../../../plugins/friends/packaged.mjs';
import manifest from '../../../plugins/friends/package.json' with { type: 'json' };
import { createAddressPublisher, gatewayCandidate } from '../../../plugins/friends/lib/packaged-address.mjs';

const { receiver, provider, addresses: { b, replacement, withdrawal } } = locations;
const { root, audience: key, receiver: id, recordId } = receiver.query;
const { root: author, audience: machine } = provider.query;
const roundId = 'a'.repeat(32);
// 这里只隔离地址校验器。真实双端对齐和轮次失效见 packaged-cross-root.mjs。
const facts = {
  allowsIncoming: (_, root, target, supplied, { check }) => root === author && target === machine && supplied === undefined
    && check({ node, mode: 'node', peerNode: 'provider', scope: locations.channel.scope, machine, bound: true, author, until: provider.proof.cert.until }),
  current: () => ({ roundId, signal: new AbortController().signal }),
};
const gateway = { kind: 'friends/packaged-access@1', provider: 'friends', owner: id, id: recordId };
const node = 'node:provider';
function setup(t) {
  t.mock.method(Date, 'now', () => receiver.query.iat);
  const end = new AbortController();
  const evidence = { local: { root, key, id, cert: receiver.proof.cert }, current: true, supported: true,
    peer: { author, rootAuthor: author, bindingAuthor: author, machine, channel: node, endpoint: 'provider', scope: locations.channel.scope, cert: provider.proof.cert },
    signal: end.signal, version: b.version, gateways: [gateway] };
  const calls = [];
  const coda = { async call(ref, name, input) {
    assert.deepEqual(ref, { kind: 'coda/accord@1', id: 'local' });
    assert.equal(name, 'publish');
    calls.push(input);
  } };
  return { end, evidence, calls, coda, publisher: createAddressPublisher(coda, facts, key, machine) };
}

test('the isolated gateway adds only discovery delegation and leaves the shipped manifest intact', () => {
  const base = structuredClone(manifest);
  const trial = packagedManifest(manifest);
  assert.deepEqual(manifest, base);
  assert.equal(base.main, 'main.mjs');
  assert.ok(!base.files.includes('packaged.mjs'));
  assert.ok(!base.uses[records.host.name] && !base.optionalUses[records.host.name]);
  assert.deepEqual(trial.uses, base.uses);
  assert.deepEqual(trial.optionalUses, { ...base.optionalUses, [records.host.name]: ['accept-discovery'] });
  assert.deepEqual(trial.contributes.friendStreams, [...base.contributes.friendStreams, ...records.friendStreams]);
});

test('the locked verifier admits isolated registration but an existing gateway prevents a duplicate', async () => {
  await assert.rejects(start({ list(kind, options) {
    assert.equal(kind, gateway.kind);
    assert.deepEqual(options, { scope: 'local' });
    return [gateway];
  } }), { code: 'conflict' });
});

test('only a current original yields an address, never a fallback after replacement or withdrawal', t => {
  assert.ok(manifest.contributes.reservedAccordKinds.includes(b.kind));
  assert.ok(!manifest.contributes.protocolImplementations.includes(gateway.kind));
  const { evidence, end } = setup(t);
  const read = record => gatewayCandidate({ node, record }, evidence, facts);
  const candidate = read(b);
  assert.equal(candidate.id, provider.query.recordId);
  assert.equal(candidate.roundId, roundId);
  for (const patch of [{ cert: provider.proof.cert }, { kind: 'friends/test-packaged-address' }, { audience: ['public'] },
    { audience: [key, root] }, { body: { id: replacement.body.id } }, { id: root }]) assert.throws(() => read({ ...b, ...patch }));
  evidence.version = replacement.version;
  assert.throws(() => read(b), /binding/);
  assert.equal(read(replacement).id, replacement.body.id);
  evidence.version = withdrawal.version;
  assert.equal(read(withdrawal), null);
  assert.throws(() => read(replacement), /binding/);
  assert.equal(gatewayCandidate(null, evidence, facts), null);
  assert.equal(gatewayCandidate({ gone: true, node, record: b }, evidence, facts), null);
  end.abort();
  assert.equal(candidate.signal.aborted, true);
  assert.throws(() => read(withdrawal), { name: 'AbortError' });
});

test('binding, capability, current certificates and round are independent of the signed address', async t => {
  const { evidence, publisher, calls } = setup(t);
  assert.throws(() => gatewayCandidate({ node, record: b }, evidence, { current: () => null }), /forbidden/);
  for (const patch of [{ current: false }, { supported: undefined },
    { local: { ...evidence.local, root: author } }, { peer: { ...evidence.peer, bindingAuthor: key } }]) {
    const context = { ...evidence, ...patch };
    assert.throws(() => gatewayCandidate({ node, record: b }, context, facts));
    await assert.rejects(publisher.publish(context));
  }
  for (const gateways of [[], [gateway, gateway], ...[{ id }, { id: 'local' }, { owner: provider.query.receiver }, { provider: 'other' }]
    .map(patch => [{ ...gateway, ...patch }])]) await assert.rejects(publisher.publish({ ...evidence, gateways }));
  Date.now.mock.mockImplementation(() => receiver.proof.cert.until);
  await assert.rejects(publisher.publish(evidence), /certificate/);
  assert.throws(() => gatewayCandidate({ node, record: b }, evidence, facts), /certificate/);
  assert.deepEqual(calls, []);
});

test('publishing rechecks the local binding and blocks, including after the write', async t => {
  const { evidence, publisher, calls } = setup(t);
  for (const patch of [{ channel: 'node:other' }, { endpoint: 'other' }, { scope: 'other' }]) {
    await assert.rejects(publisher.publish({ ...evidence, peer: { ...evidence.peer, ...patch } }), /forbidden/);
  }
  const allowed = t.mock.method(facts, 'allowsIncoming', () => false);
  await assert.rejects(publisher.publish(evidence), /forbidden/);
  assert.deepEqual(calls, []);
  allowed.mock.mockImplementationOnce(() => true);
  await assert.rejects(publisher.publish(evidence), /forbidden/);
  assert.deepEqual(calls.map(input => input.audience), [[machine], []]);
});

test('only the latest publication can cancel its row, including cancellation during signing', async t => {
  const { evidence, publisher, calls, end, coda } = setup(t);
  await publisher.publish(evidence);
  const row = { kind: b.kind, id: machine, expectAuthor: key, signer: 'machine' };
  assert.deepEqual(calls, [{ ...row, body: { id: recordId }, audience: [machine] }]);
  const next = new AbortController();
  const another = createAddressPublisher(coda, facts, key, machine);
  await another.publish({ ...evidence, signal: next.signal, gateways: [{ ...gateway, id: replacement.body.id }] });
  end.abort();
  await publisher.withdraw();
  assert.equal(calls.length, 2);
  next.abort();
  await setImmediate();
  assert.deepEqual(calls.slice(1), [{ ...row, body: replacement.body, audience: [machine] }, { ...row, body: {}, audience: [] }]);

  const stop = new AbortController();
  const pending = publisher.publish({ ...evidence, signal: stop.signal });
  await Promise.resolve();
  stop.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(calls.slice(3), [calls[0], { ...row, body: {}, audience: [] }]);
});
