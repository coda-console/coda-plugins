// What the four agents that tell their usage as a turn goes are tested by (test/plugins/*/live-usage.test.mjs). The schema and the vectors
// are the protocol repository's, copied (test/fixtures/live-usage): the `@coda-console/protocol` installed here is from before them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { agentMessageProblem } from '@coda-console/protocol/agent';
import { newAjv } from '@coda-console/protocol/validate';
import { builtinPrices } from '../../plugins/friends/lib/prices.mjs';
import { priceUsage } from '../../plugins/friends/lib/packet-settlement.mjs';

const read = name => JSON.parse(readFileSync(new URL(`../fixtures/live-usage/${name}.json`, import.meta.url), 'utf8'));
export const VECTORS = read('vectors');
const ajv = newAjv();
ajv.addKeyword({ keyword: 'x-sum-max', schemaType: 'number' });
ajv.addKeyword({ keyword: 'x-length', type: 'string', schemaType: 'number', validate: (most, text) => text.length <= most });
ajv.addFormat('model-service', /^coda:\/\/(openai-completions|openai-responses|anthropic-messages|openai-speech|gemini-generate)\/[0-9a-f-]{36}(\?[^#]*)?$/);
ajv.addSchema(read('prompt-usage'));
export const valid = ajv.compile(read('live-usage'));
// An `initialize` of a Coda that takes it.
export const TAKES = { protocolVersion: 1, clientCapabilities: { _meta: { coda: { liveUsage: {} } } } };

export const liveOf = message => message?.method === 'session/update' && message.params.update.sessionUpdate === 'session_info_update' ? message.params.update._meta?.coda?.liveUsage : undefined;
const FIELDS = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens'];
// The batch a message hands over: an answer's, an error's or a report's usage.
export const usageIn = message => message.method === '_coda/wait' ? message.params.usage : message.method ? undefined : message.result?.usage ?? message.error?.data?._meta?.coda?.usage;
export const validWait = ({ method, params }) => method === '_coda/wait' && agentMessageProblem(method, params) === null && valid(params.usage);
export const tokens = usage => FIELDS.reduce((sum, field) => sum + (usage?.[field] ?? 0), 0);
// `messages`: all an agent wrote, in order; `prompts`: the IDs of Coda's prompts. Each value told is one the protocol takes, and right
// after each batch comes one of the same session; what was handed over and what is told as left never come to less than before, nor,
// at a batch, to more than was told after it. Answers with the values told and the batches, in order: `['live', usage]`,
// `['batch', usage]` (undefined where an answer had none).
export function audit(messages, prompts, sessionId) {
  const told = []; let handed = 0, owed = false, most = 0;
  for (const message of messages) {
    const live = liveOf(message), answer = message.method === undefined && prompts.includes(message.id);
    const usage = answer || message.method ? usageIn(message) : undefined;
    if (owed) assert.notEqual(live, undefined, `right after a batch comes what is left, not ${JSON.stringify(message)}`);
    owed = false;
    if (live !== undefined) {
      assert.equal(message.params.sessionId, sessionId);
      assert.deepEqual(Object.keys(message.params.update).sort(), ['_meta', 'sessionUpdate']);
      assert.ok(valid(live), JSON.stringify([live, valid.errors]));
      assert.ok(handed + tokens(live) >= most, `${handed} + ${tokens(live)} < ${most}`);
      most = handed + tokens(live); told.push(['live', live]);
    } else if (answer || usage) {
      if (usage) assert.ok(valid(usage), JSON.stringify([usage, valid.errors]));
      handed += tokens(usage); most = Math.max(most, handed); owed = true; told.push(['batch', usage]);
    }
  }
  assert.equal(owed, false, 'the last batch is followed by what is left');
  return told;
}

// NODE_OPTIONS for an entry whose clock stands at CLOCK[0], and goes on ten minutes each time it has told what is used as the turn goes: of a turn
// with two requests the first is of CLOCK[0]'s ten minutes, the second and the answer of CLOCK[1]'s, however long they take.
export const CLOCK = ['2026-12-31T10:05:00.000Z', '2026-12-31T10:15:00.000Z'];
export const CLOCKED = `--import=data:text/javascript,${encodeURIComponent(`let now = ${Date.parse(CLOCK[0])}; Date.now = () => now;
  const { write } = process.stdout; process.stdout.write = function (data, ...rest) { if (String(data).includes('"liveUsage":{"')) now += 600_000; return write.call(this, data, ...rest); };`)}`;

// What a turn lent is settled by, of its `usage` and the model its session is on (the backend's shared/domain/usage.mjs normalizeTurnUsage and
// session-config/runtime-executions.mjs withModel, told again here): the counts by model, each model's added up whatever their times, named by
// the session's model where the usage names none; and what the friends plugin charges for it.
const PRICES = await builtinPrices();
export function settled(usage, model) {
  const names = ['service', 'asked', 'served', 'model'], pick = (from, fields) => Object.fromEntries(fields.filter(field => from[field] != null).map(field => [field, from[field]]));
  const counted = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens'], rows = new Map();
  const given = usage.breakdown ?? [{ ...pick(usage, [...names, ...counted]), ...(usage.asked === undefined && { asked: model }) }];
  for (const item of given) {
    const key = JSON.stringify(pick(item, names)), row = rows.get(key) ?? rows.set(key, pick(item, names)).get(key);
    for (const field of counted) if (item[field] != null) row[field] = (row[field] ?? 0) + item[field];
  }
  const { microUsd, priceSource, rates } = priceUsage({ breakdown: [...rows.values()].map(({ inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, ...row }) => ({ ...row, input: inputTokens, output: outputTokens, cacheRead: cachedReadTokens, cacheWrite: cachedWriteTokens })) }, PRICES);
  return { rows: [...rows.values()], microUsd, priceSource, rates };
}
