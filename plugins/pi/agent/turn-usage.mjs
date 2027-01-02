// What a turn used, as Coda's `PromptResponse.usage` says it (coda-protocol docs/agent-protocol.md「每轮的用量」), for both entries.
// Pi tells each model request's own counts as it makes it: an assistant message as it ends (a step, a retried or stopped
// attempt, what a steered message led to), a tool result for the requests the tool made itself, a compaction, and an entry
// Pi adds for a cache refresh. `agent_end` says the same messages again and is not read, so nothing is counted twice.
// Pi's `output` already holds the reasoning (pi-ai `Usage`), so `thoughtTokens` is only its part; its `input` is the
// uncached input. A tool's and a compaction's counts name no model: they are the calling message's and the session's.
//
// The model a request is told by: the ID Pi asked for, with the service when the row its provider is chooses a model service
// of Coda's (`source`: the reference the injected address gives). An address the user typed or Pi's own login says the ID
// alone. Where a turn used more than one, the breakdown parts them and the top says the one the turn was last on (the row Coda
// counts the turn on); where it did not all happen in the ten minutes (UTC) it is answered in, the breakdown says when.
// The Gemini web chat's figures are estimates and are left out.
import { WEB_CHAT, parseModelValue } from './config-options.mjs';
import { endpointOf } from './providers.mjs';

const FIELDS = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens'];
const SLOT_MS = 600_000;
const slotOf = time => Math.floor(time / SLOT_MS);
const count = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const modelId = value => typeof value === 'string' && value.length <= 200 && value.trim() && !value.includes('\0') ? value : undefined;
const sum = (a, b) => Object.fromEntries([...FIELDS, 'thoughtTokens'].map(field => [field, a[field] + b[field]]));
const four = value => Object.fromEntries(FIELDS.map(field => [field, value[field]]));

// The resource reference (`coda://<接口种类>/<UUID>`) of the model service an address Coda injected is, from its
// `…/resources/<接口种类>/<UUID><路径>` (Coda's docs/plugins.md「模型服务」); null for an address of another shape.
export function serviceReference(url) {
  let path;
  try { path = new URL(url).pathname; } catch { return null; }
  const found = /^\/resources\/(openai-completions|openai-responses|anthropic-messages|openai-speech|gemini-generate)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i.exec(path);
  return found ? `coda://${found[1]}/${found[2].toLowerCase()}` : null;
}

// The providers of `pi.providers` that are on a model service of Coda's, by the name Pi knows each by.
export function providerServices(env = process.env) {
  let rows;
  try { rows = JSON.parse(env.CODA_PLUGIN_SETTINGS || '{}')['pi.providers'] ?? {}; } catch { return new Map(); }
  return new Map(Object.entries(rows).flatMap(([name, row]) => {
    const service = row?.source && serviceReference(endpointOf(name, row, env)?.url);
    return service ? [[name, service]] : [];
  }));
}

export class TurnUsage {
  // `services`: providerServices(). `requests`: what each counted, `{ provider, model, answer, at, value }`, `answer` true
  // of an assistant message's. `caller`: the model of the assistant message last ended.
  requests = []; caller = null;
  constructor(services, { now = Date.now } = {}) { this.services = services; this.now = now; }

  // A record of Pi's event stream; `current`: the session's model as `<provider>/<model ID>`.
  record(record, current) {
    const session = () => {
      if (!current) return {};
      const { provider, modelId: model } = parseModelValue(current);
      return { provider, model };
    };
    if (record.type === 'message_end') {
      const { message } = record;
      if (message?.role === 'assistant') {
        this.caller = { provider: message.provider, model: message.model };
        this.add({ ...this.caller, answer: true }, message.usage, message.timestamp);
      } else if (message?.role === 'toolResult') this.add(this.caller ?? session(), message.usage, message.timestamp);
    } else if (record.type === 'compaction_end') this.add(session(), record.result?.usage);
    else if (record.type === 'entry_appended' && record.entry?.type === 'usage')
      this.add(record.entry, record.entry.usage, Date.parse(record.entry.timestamp));
  }

  add({ provider, model, answer }, usage, at) {
    if (provider === WEB_CHAT || !usage) return;
    const value = { inputTokens: count(usage.input), outputTokens: count(usage.output), cachedReadTokens: count(usage.cacheRead),
      cachedWriteTokens: count(usage.cacheWrite), thoughtTokens: count(usage.reasoning) };
    if (FIELDS.every(field => !value[field])) return;
    this.requests.push({ provider, model, answer, at: at > 0 ? at : this.now(), value });
  }

  // The usage of what was counted since the last take, or null where nothing was.
  take() {
    const requests = this.requests.splice(0);
    if (!requests.length) return null;
    const identity = ({ provider, model }) => {
      const service = this.services.get(provider), asked = modelId(model);
      return { ...(service ? { service } : {}), ...(asked ? { asked } : {}) };
    };
    const now = slotOf(this.now()), timed = requests.some(({ at }) => slotOf(at) !== now);
    const parts = new Map(), identities = new Set();
    for (const request of requests) {
      const label = identity(request), name = JSON.stringify(label), slot = timed ? slotOf(request.at) : null;
      identities.add(name);
      const key = `${slot} ${name}`, before = parts.get(key);
      parts.set(key, { label, at: Math.max(request.at, before?.at ?? 0), value: before ? sum(before.value, request.value) : request.value });
    }
    const all = requests.map(({ value }) => value).reduce(sum);
    // An entry of a breakdown must say whose it is: one with no model to name leaves the turn as a total alone.
    const named = [...parts.values()].every(({ label }) => label.service || label.asked);
    const breakdown = named && (timed || identities.size > 1)
      ? [...parts.values()].map(({ label, at, value }) => ({ ...label, ...(timed ? { at: new Date(at).toISOString() } : {}), ...four(value) }))
      : null;
    return {
      totalTokens: FIELDS.reduce((total, field) => total + all[field], 0), ...four(all),
      ...(all.thoughtTokens ? { thoughtTokens: all.thoughtTokens } : {}),
      // Of a counted request: with no breakdown Coda puts every token on what the top says.
      ...identity(requests.findLast(request => request.answer) ?? requests.at(-1)),
      ...(breakdown ? { breakdown } : {}),
    };
  }
}

// A prompt's answer, and its error, with what it used (`usage`, as `take` gave it: null adds nothing).
export const answeredWith = (result, usage) => usage ? { ...result, usage } : result;

// An error's data with the usage beside whatever else it says (`_meta.coda.failure`).
export const failedWith = (data, usage) => usage
  ? { ...data, _meta: { ...data?._meta, coda: { ...data?._meta?.coda, usage } } } : data;
