// 可分享的原生模型服务（lib/model-targets.mjs）与清单：好友模型分享只走宿主原生一条路，好友插件不再声明模型桥、通知种类或好友流。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { MODEL_APIS, received, targets } from '../../../plugins/friends/lib/model-targets.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
const HOLDER = '9f0c0a9e-6d0b-4a4c-9a36-0c4b8ae7e0d1', A = '3b8e1c52-1f0a-4f6e-9d7c-2a5b8c9d0e1f', B = '7d2a4c1e-0b3f-4a5d-8e6c-1f2a3b4c5d6e';
const C = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f', D = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const CHAT = 'openai-completions', RESPONSES = 'openai-responses', ANTHROPIC = 'anthropic-messages', SPEECH = 'openai-speech';

test('清单：没有 friends/model-share@1 协议、实现与好友流，没有保留种类 friends/model-use-notice，不读 model-router/source@1；宿主须 Level 89', () => {
  const text = JSON.stringify(manifest);
  assert.ok(!text.includes('friends/model-share@1'));
  assert.ok(!text.includes('friends/model-use-notice'));
  assert.ok(!text.includes('model-router/source@1'));
  assert.equal(manifest.engines.coda, 102);
});

test('可分享的原生模型服务（targets）：只留 Chat、Responses、Anthropic、Speech 四种接口，持有机记为 holder，不带地址与 Key', async () => {
  const leaf = (kind, id, owner, more = {}) => ({ kind, id, name: `models/s-${id.slice(0, 4)}`, owner, location: 'Mac Studio', ref: 'magpie/x', title: `服务 ${kind}`,
    url: 'http://127.0.0.1:9/v1', path: '/v1', stamp: 's', local: false, offline: false, heardAt: 1, ...more });
  const coda = { modelServices: { listPhysical: async () => [leaf(CHAT, C, HOLDER), leaf(RESPONSES, A, HOLDER, { offline: true }), leaf(ANTHROPIC, B, HOLDER, { local: true }),
    leaf(SPEECH, D, HOLDER), leaf('gemini-generate', D, HOLDER)] } };
  const listed = await targets(coda);
  assert.deepEqual(MODEL_APIS, [CHAT, RESPONSES, ANTHROPIC, SPEECH]);
  assert.deepEqual(listed.map(one => [one.kind, one.id, one.holder, one.offline, one.local]),
    [[CHAT, C, HOLDER, false, false], [RESPONSES, A, HOLDER, true, false], [ANTHROPIC, B, HOLDER, false, true], [SPEECH, D, HOLDER, false, false]]);
  assert.deepEqual(Object.keys(listed[0]).sort(), ['holder', 'id', 'kind', 'local', 'location', 'name', 'offline', 'ref', 'title']);
  assert.ok(!JSON.stringify(listed).includes('127.0.0.1'), '不带地址');
});

test('只读投影核对好友、单一受众、通知版本和目标，不透传范围摘要或其他记录', async () => {
  const author = 'ed25519:' + '1'.repeat(64), recipient = 'ed25519:' + '2'.repeat(64);
  const status = { certificate: { root: recipient, active: true }, friends: [{ author, certified: true, bound: true }] };
  const coda = { get: async ref => {
    assert.deepEqual(ref, { kind: 'coda/accord@1', id: 'local' });
    return { spec: { author: recipient }, status };
  } };
  const kind = 'coda/model-use-notice', target = { kind: CHAT, id: B, holder: HOLDER };
  const body = { v: 3, capability: 'model-use', api: CHAT, grantId: A, target, displayName: 'Huihui', scope: 'a'.repeat(64) };
  const row = { author, kind, id: A, version: 7, audience: [recipient], body };
  const gateway = { pages: async input => {
    assert.deepEqual(input, { kind, author, includeAudience: true });
    return { records: [row, { ...row, author: recipient }, { ...row, audience: [] }, { ...row, audience: [recipient, author] },
      { ...row, audience: [author] }, { ...row, id: D }, { ...row, body: { ...body, v: 2 } },
      { ...row, body: { ...body, api: RESPONSES } }, { ...row, body: { ...body, scope: 'bad' } }], truncated: true };
  } };
  assert.deepEqual(await received(coda, gateway, { author, recipient }), {
    services: [{ api: CHAT, id: B, holder: HOLDER, version: 7, name: 'Huihui' }], truncated: true, apis: MODEL_APIS,
  });
  await assert.rejects(received(coda, gateway, { author, recipient: author }), /身份/);
  status.friends[0].certified = false;
  await assert.rejects(received(coda, gateway, { author, recipient }), /好友通道/);
});
