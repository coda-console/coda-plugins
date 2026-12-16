// A stand-in for `agy acp` under the friend runtime (friend-runtime.mjs), which plays the turns of FRIEND_TURNS (a JSON array, one item per
// `session/prompt`, the last one repeated): {updates, steps, stopReason, error, hold}. `updates` are sent as session updates of the session (an item
// with a `method` is sent as it is), `steps` are appended to the session's transcript.jsonl under its HOME (as agy writes them), and the prompt is
// answered `end_turn`, `stopReason`, or the JSON-RPC `error`; with `hold` it is answered `cancelled` only when a `session/cancel` comes.
// A session it opens is answered with what it was given (`received`).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const SESSION = '11111111-1111-4111-8111-111111111111';
const turns = JSON.parse(process.env.FRIEND_TURNS ?? '[]');
const file = join(process.env.HOME, '.gemini/antigravity-cli/brain', SESSION, '.system_generated/logs/transcript.jsonl');
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
let count = 0, holding = null;
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === 'session/new') {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '');
    send({ id, result: { sessionId: SESSION, received: params } });
  } else if (method === 'session/cancel') {
    if (holding) { send({ id: holding, result: { stopReason: 'cancelled' } }); holding = null; }
  } else if (method === 'session/prompt') {
    const turn = turns[Math.min(count++, turns.length - 1)] ?? {};
    for (const update of turn.updates ?? []) send(update.method ? update : { method: 'session/update', params: { sessionId: SESSION, update } });
    for (const step of turn.steps ?? []) appendFileSync(file, `${JSON.stringify(step)}\n`);
    if (turn.hold) holding = id;
    else send({ id, ...(turn.error ? { error: turn.error } : { result: { stopReason: turn.stopReason ?? 'end_turn', received: params } }) });
  }
});
