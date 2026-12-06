import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentGateway, RUNTIME_GATEWAY } from '../../../plugins/friends/lib/agent-gateway.mjs';

test('Core 60 can ask Friends to route a runtime stream', async t => {
  const handlers = new Map();
  const gateway = createAgentGateway({
    handle: async () => ({ dispose() {} }),
    stream: async () => ({ dispose() {} }),
    protocols: { register(kind, key, handler) {
      const name = `${kind}/${key}`;
      handlers.set(name, handler);
      return { dispose: () => handlers.delete(name) };
    } },
    get: async () => null,
    put: async () => ({ id: 'gateway-record', owner: 'project-machine' }),
  });
  t.after(() => gateway.stop());
  await gateway.start();

  const route = handlers.get(`${RUNTIME_GATEWAY}/route`);
  assert.equal(typeof route, 'function', 'Core 60 needs the Friends route participant');
  assert.equal(await route({ record: { kind: RUNTIME_GATEWAY, id: 'gateway-record' },
    caller: { machine: 'project-machine', role: 'client' }, stream: 'runtime-out', input: { target: 'unknown' } }), null);
});
