// What a prompt used, as Coda's `PromptResponse.usage` names it (docs/plugins.md「Coda 的用量记录」): the main wire's
// `usage.record` events of the prompt's own user turn, summed over its steps — Kimi writes one a step, `usageScope`
// 'turn', naming no turn (it is read into the turn it is written in, observe.mjs); the `step.end` that follows each says
// the same and is not read, so nothing is counted twice. Kimi's fields as Coda names them: `inputOther` the uncached
// input, `output` the output, `inputCacheRead` the cached reads, `inputCacheCreation` the cached writes. This is token
// usage, not the membership's quota (the resource page reads that itself).
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const FIELDS = [
  ['inputOther', 'inputTokens'],
  ['output', 'outputTokens'],
  ['inputCacheRead', 'cachedReadTokens'],
  ['inputCacheCreation', 'cachedWriteTokens'],
];
// A count is a non-negative safe integer or it is nothing.
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

// One `usage.record`'s counts as Coda names them; null where it says no readable count — a field that is there but is
// not a count, an explicit null as much as a negative or a string, makes the whole record none, rather than a count it
// did not say; a field the record does not have at all is none of it, and one with no field said is no record.
export function wireUsage(usage) {
  if (!record(usage)) return null;
  const counts = {};
  let said = false;
  for (const [wire, coda] of FIELDS) {
    if (usage[wire] === undefined) continue;
    if (count(usage[wire]) === null) return null;
    counts[coda] = usage[wire]; said = true;
  }
  return said ? counts : null;
}

// Step over step, one turn's counts.
export function sumUsage(a, b) {
  return Object.fromEntries(FIELDS.map(([, coda]) => [coda, (a?.[coda] ?? 0) + (b?.[coda] ?? 0)]));
}

// The answer carries what its turn's steps used, `totalTokens` the four's sum, every count a non-negative safe integer:
// sums that left that range are told not at all, not distorted. An answer that failed, that says no result, or that
// already carries usage of its own — kept exactly as it is, whatever it says, judged not at all — is passed on
// untouched. `counts`: what was summed, or nothing.
export function withUsage(message, counts) {
  const result = message?.result;
  if (!counts || !record(result) || 'usage' in result) return message;
  const told = Object.fromEntries(FIELDS.map(([, coda]) => [coda, counts[coda]]));
  const total = FIELDS.reduce((sum, [, coda]) => sum + told[coda], 0);
  if (FIELDS.some(([, coda]) => count(told[coda]) === null) || count(total) === null) return message;
  return { ...message, result: { ...result, usage: { totalTokens: total, ...told } } };
}
