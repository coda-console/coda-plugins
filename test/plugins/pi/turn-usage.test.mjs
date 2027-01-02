// The agent over ACP with a stand-in Pi, through both entries. What a turn used goes with its answer or its error
// (`result.usage`, `error.data._meta.coda.usage`), and the context meter (`usage_update`) follows a turn that settles, whether
// it ended well or failed late.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentProcess } from "../../helpers/agent.mjs";
import { WEB_CHAT, WEB_MODEL } from "../../../plugins/pi/agent/config-options.mjs";
import { MIN_PI_VERSION } from "../../../plugins/pi/agent/pi-command.mjs";

const pluginPath = join(dirname(fileURLToPath(import.meta.url)), "../../../plugins/pi");

// Plays `<its path>.json`: each prompt emits the records of the next turn, then settles (or, as the turn's `end` says,
// stays until `abort`, whose records are `onAbort`, or exits). A prompt's response, its records and the settle go out in
// one write, as a busy Pi's may arrive: the agent reads them all before any promise of its own runs. A message without a `timestamp` has none, as from Pi it never does:
// the agent takes the time it read it.
const FAKE_PI = `#!${process.execPath}
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log(${JSON.stringify(MIN_PI_VERSION)}); process.exit(0); }
const script = JSON.parse(readFileSync(process.argv[1] + ".json", "utf8"));
const models = script.models ?? [{ provider: "p", id: "m", name: "m" }];
const sessionId = process.argv[process.argv.indexOf("--session-id") + 1];
if (process.env.PI_SESSION_TOOLS) {
  rmSync(process.env.PI_SESSION_TOOLS);
  writeFileSync(process.env.PI_SESSION_CATALOG, JSON.stringify(models.map(m => ({ id: m.provider + "/" + m.id, name: m.name, efforts: [] }))));
}
const out = record => process.stdout.write(JSON.stringify(record) + "\\n");
let model = models[0], turn;
createInterface({ input: process.stdin }).on("line", line => {
  const command = JSON.parse(line);
  const answer = data => out({ type: "response", id: command.id, command: command.type, success: true, data });
  if (command.type === "abort") {
    for (const record of turn.onAbort ?? []) out(record);
    out({ type: "agent_settled", aborted: true });
    return answer({});
  }
  if (command.type === "set_model") model = models.find(m => m.provider === command.provider && m.id === command.modelId);
  const data = {
    get_state: { model, thinkingLevel: "off", sessionId },
    set_model: model,
    prompt: { disposition: "started" },
    get_available_models: { models },
    get_available_thinking_levels: { levels: ["off"] },
    get_commands: { commands: [] },
    get_session_stats: { cost: 0.25, tokens: { total: 900 }, contextUsage: { tokens: 400, contextWindow: 1000, percent: 40 } },
  };
  if (command.type !== "prompt") return answer(data[command.type] ?? {});
  turn = script.turns.shift();
  const records = [{ type: "response", id: command.id, command: command.type, success: true, data: data.prompt }, ...turn.records,
    ...(turn.end ? [] : [{ type: "agent_settled", aborted: false }])];
  process.stdout.write(records.map(record => JSON.stringify(record) + "\\n").join(""), () => { if (turn.end === "exit") process.exit(1); });
});
`;

// One model request's message, as Pi ends it: `tokens` are its input, output, cacheRead and cacheWrite.
function assistant(tokens, { reasoning, ...message } = {}) {
  const [input, output, cacheRead, cacheWrite] = tokens;
  return { role: "assistant", provider: "p", model: "m", stopReason: "stop", content: [], ...message,
    usage: { input, output, cacheRead, cacheWrite, ...(reasoning === undefined ? {} : { reasoning }),
      totalTokens: input + output + cacheRead + cacheWrite, cost: { total: 0 } } };
}
const ended = message => ({ type: "message_end", message });
const runEnd = (messages, willRetry = false) => ({ type: "agent_end", willRetry, messages });
// A run of the agent loop as Pi tells it: each message as it ends, then all of them again in `agent_end`.
const run = (messages, willRetry) => [...messages.map(ended), runEnd(messages, willRetry)];
const chunk = { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "…" } };

// What Coda's usage says for counts given as [input, output, cacheRead, cacheWrite].
const counts = ([inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens]) =>
  ({ inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens });
const told = (tokens, extra) => ({ totalTokens: tokens.reduce((a, b) => a + b), ...counts(tokens), ...extra });

// Opens a session on the entry `entry` with the stand-in Pi and hands `body` what drives it.
async function withAgent(script, body, { entry = "entry.mjs", settings = {}, services } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-turn-usage-"));
  const fakePi = join(dir, "pi");
  await writeFile(fakePi, FAKE_PI);
  await chmod(fakePi, 0o755);
  await writeFile(fakePi + ".json", JSON.stringify(script));
  const updates = [];
  const waiters = new Set();
  const isolated = entry === "isolated-entry.mjs";
  const agent = new AgentProcess({
    command: `exec "${process.execPath}" "${join(pluginPath, "agent", entry)}"`,
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, CODA_PLUGIN_PATH: pluginPath, CODA_PLUGIN_STATE: join(dir, "state"),
      CODA_PLUGIN_SETTINGS: JSON.stringify({ "pi.commandPath": fakePi, ...settings }),
      ...(services ? { CODA_MODEL_PROVIDERS: JSON.stringify(services) } : {}),
      ...(isolated ? { CODA_ISOLATED_DIR: dir, CODA_ISOLATED_MCP: "http://127.0.0.1:1" } : {}) },
    onMessage: message => {
      const update = message.params?.update;
      if (!update) return;
      updates.push(update);
      for (const waiter of waiters) if (waiter.found(update)) { waiters.delete(waiter); waiter.resolve(); }
    },
  });
  const until = found => updates.some(found) ? Promise.resolve() : new Promise((resolve, reject) => {
    waiters.add({ found, resolve });
    setTimeout(() => reject(new Error(`timed out; got ${JSON.stringify(updates)} ${agent.stderr}`)), 10000).unref();
  });
  const request = (method, params) => agent.request(method, params, { timeout: 10000 });
  try {
    await request("initialize", { protocolVersion: 1 });
    const opened = await request("session/new", { cwd: dir, mcpServers: [] });
    assert.ifError(opened.error && new Error(opened.error.message + "\n" + agent.stderr));
    const { sessionId } = opened.result;
    return await body({
      prompt: () => request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] }),
      cancel: () => agent.notify("session/cancel", { sessionId }),
      set: (configId, value) => request("session/set_config_option", { sessionId, configId, value }),
      updates, until,
    });
  } finally {
    agent.kill();
    await agent.exited;
    await rm(dir, { recursive: true, force: true });
  }
}

const oneTurn = (turn, options, script) => withAgent({ ...script, turns: [turn] }, agent => agent.prompt(), options);

const meter = { sessionUpdate: "usage_update", used: 400, size: 1000, cost: { amount: 0.25, currency: "USD" } };

for (const [how, stopReason, answered] of [["ends well", "stop", answer => assert.equal(answer.result.stopReason, "end_turn")],
  ["fails after costing something", "error", answer => assert.equal(answer.error.message, "upstream failed")]]) {
  test(`a turn that ${how} reports the context meter after its answer`, async () => {
    const message = assistant([1, 2, 0, 0], { stopReason, ...(stopReason === "error" ? { errorMessage: "upstream failed" } : {}) });
    await withAgent({ turns: [{ records: run([message]) }] }, async ({ prompt, updates, until }) => {
      answered(await prompt());
      await until(update => update.sessionUpdate === "usage_update");
      assert.deepEqual(updates.filter(u => u.sessionUpdate === "usage_update").map(({ _meta, ...u }) => u), [meter]);
    });
  });
}

const failedAttempt = assistant([7, 1, 0, 0], { stopReason: "error", errorMessage: "529 overloaded" });
// Two steps around a tool, an attempt Pi retries, and a message steered in that the run goes on with.
const manySteps = [
  ended({ role: "user", content: [] }),
  ...run([assistant([100, 20, 1000, 50], { stopReason: "toolUse", reasoning: 5 }), { role: "toolResult", content: [] }, failedAttempt], true),
  { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 0, errorMessage: "529 overloaded" },
  ...run([assistant([200, 30, 1100, 0], { stopReason: "toolUse", reasoning: 0 }), { role: "user", content: [] },
    assistant([300, 40, 1200, 0], { reasoning: 9 })]),
];
const manyStepsUsage = told([607, 91, 3300, 50], { thoughtTokens: 14, asked: "m" });

test("a turn's answer says what every model request of it used, each once", async () => {
  const answer = await oneTurn({ records: manySteps });
  assert.deepEqual(answer.result, { stopReason: "end_turn", usage: manyStepsUsage });
});

test("what Pi asks of a model besides its answers counts: a tool's own requests, a compaction, a cache refresh", async () => {
  const { usage } = assistant([1000, 100, 0, 0]);
  const answer = await oneTurn({ records: [
    ended(assistant([10, 1, 0, 0], { stopReason: "toolUse" })),
    ended({ role: "toolResult", content: [], usage }),
    { type: "compaction_start", reason: "threshold" },
    { type: "compaction_end", reason: "threshold", aborted: false, willRetry: false, result: { summary: "s", usage: assistant([200, 20, 0, 0]).usage } },
    { type: "entry_appended", entry: { type: "usage", kind: "cache_warm", provider: "p", model: "m", usage: assistant([0, 1, 30, 0]).usage } },
    // An entry an extension keeps for itself is no model request.
    { type: "entry_appended", entry: { type: "custom", usage: assistant([5, 5, 5, 5]).usage } },
    ...run([assistant([20, 2, 0, 0])]),
  ] });
  assert.deepEqual(answer.result.usage, told([1230, 124, 30, 0], { asked: "m" }));
});

test("a turn that fails tells what it had used beside the failure, and the error is otherwise the same", async () => {
  const last = assistant([20, 0, 5, 0], { stopReason: "error", errorMessage: "529 overloaded" });
  const answer = await oneTurn({ records: [...run([failedAttempt], true), ...run([last])] });
  assert.deepEqual(answer.error, { code: -32603, message: "529 overloaded",
    data: { _meta: { coda: { failure: { kind: "service_unavailable", input: "accepted" }, usage: told([27, 1, 5, 0], { asked: "m" }) } } } });
});

test("an error with no category still tells what was used, as does Pi exiting in the middle of a turn", async () => {
  const unknown = assistant([3, 4, 0, 0], { stopReason: "error", errorMessage: "something odd" });
  const answer = await oneTurn({ records: run([unknown]) });
  assert.deepEqual(answer.error, { code: -32603, message: "something odd", data: { _meta: { coda: { usage: told([3, 4, 0, 0], { asked: "m" }) } } } });

  const exited = await oneTurn({ records: [ended(assistant([8, 9, 0, 0], { stopReason: "toolUse" }))], end: "exit" });
  assert.match(exited.error.message, /意外退出/);
  assert.deepEqual(exited.error.data, { _meta: { coda: { usage: told([8, 9, 0, 0], { asked: "m" }) } } });
});

test("a turn the user stops tells what it used, the request it stopped too", async () => {
  const turn = { end: "hold", records: [ended(assistant([50, 5, 0, 0], { stopReason: "toolUse" })), chunk],
    onAbort: run([assistant([60, 2, 0, 0], { stopReason: "aborted" })]) };
  await withAgent({ turns: [turn] }, async ({ prompt, cancel, until }) => {
    const answer = prompt();
    await until(update => update.sessionUpdate === "agent_message_chunk");
    cancel();
    assert.deepEqual((await answer).result, { stopReason: "cancelled", usage: told([110, 7, 0, 0], { asked: "m" }) });
  });
});

test("a turn that used nothing says no usage, and one turn's usage is not the next one's", async () => {
  const nothing = assistant([0, 0, 0, 0], { stopReason: "error", errorMessage: "529 overloaded" });
  await withAgent({ turns: [{ records: run([assistant([1, 1, 0, 0])]) }, { records: run([assistant([0, 0, 0, 0])]) }, { records: run([nothing]) }] },
    async ({ prompt }) => {
      assert.deepEqual((await prompt()).result.usage, told([1, 1, 0, 0], { asked: "m" }));
      assert.deepEqual((await prompt()).result, { stopReason: "end_turn" });
      assert.deepEqual((await prompt()).error.data, { _meta: { coda: { failure: { kind: "service_unavailable", input: "accepted" } } } });
    });
});

// A provider row on a model service of Coda's, one with the user's own address, and Pi's own login.
const uuid = randomUUID();
const providerOptions = {
  settings: { "pi.providers": { router: { source: "models/l-router" }, mine: { url: "https://example.com/v1" },
    forged: { url: `http://127.0.0.1:1/resources/openai-completions/${randomUUID()}/v1` } } },
  services: { "models/l-router": { api: "openai-completions", url: `http://127.0.0.1:1/resources/openai-completions/${uuid}/v1` } },
};
const service = `coda://openai-completions/${uuid}`;
const identities = async entry => {
  const answer = model => ({ records: run([assistant([1, 2, 0, 0], model)]) });
  await withAgent({ models: [{ provider: "router", id: "org/a", name: "a" }], turns: [
    answer({ provider: "router", model: "org/a" }),
    answer({ provider: "mine", model: "b" }),
    // An address the user typed is theirs, whatever its shape.
    answer({ provider: "forged", model: "c" }),
    { records: run([assistant([1, 0, 0, 0], { provider: "router", model: "org/a" }), assistant([2, 0, 0, 0], { provider: "anthropic", model: "claude" }),
      assistant([4, 0, 0, 0], { provider: "router", model: "org/a" })]) },
  ] }, async ({ prompt }) => {
    assert.deepEqual((await prompt()).result.usage, told([1, 2, 0, 0], { service, asked: "org/a" }));
    assert.deepEqual((await prompt()).result.usage, told([1, 2, 0, 0], { asked: "b" }));
    assert.deepEqual((await prompt()).result.usage, told([1, 2, 0, 0], { asked: "c" }));
    // Two models in a turn are told apart; the turn itself is on the one it ended on.
    assert.deepEqual((await prompt()).result.usage, told([7, 0, 0, 0], { service, asked: "org/a", breakdown: [
      { service, asked: "org/a", ...counts([5, 0, 0, 0]) },
      { asked: "claude", ...counts([2, 0, 0, 0]) },
    ] }));
  }, { ...providerOptions, entry });
};

test("usage on a model service of Coda's says the service and the model asked of it; another address only the model", () => identities("entry.mjs"));

test("a turn across ten-minute spans says when each part was used; one within a span does not", async () => {
  const at = text => ({ timestamp: Date.parse(text) });
  const answer = await oneTurn({ records: run([
    assistant([1, 0, 0, 0], at("2026-12-31T23:51:00Z")),
    assistant([2, 0, 0, 0], at("2026-12-31T23:59:30Z")),
    assistant([4, 0, 0, 0], at("2027-01-01T00:00:30Z")),
  ]) });
  assert.deepEqual(answer.result.usage, told([7, 0, 0, 0], { asked: "m", breakdown: [
    { asked: "m", at: "2026-12-31T23:59:30.000Z", ...counts([3, 0, 0, 0]) },
    { asked: "m", at: "2027-01-01T00:00:30.000Z", ...counts([4, 0, 0, 0]) },
  ] }));
  // All used in one span that is past as the turn is answered: still told when.
  const earlier = await oneTurn({ records: run([assistant([1, 0, 0, 0], at("2026-12-31T23:51:00Z"))]) });
  assert.deepEqual(earlier.result.usage.breakdown, [{ asked: "m", at: "2026-12-31T23:51:00.000Z", ...counts([1, 0, 0, 0]) }]);
  const now = await oneTurn({ records: run([assistant([1, 0, 0, 0]), assistant([2, 0, 0, 0])]) });
  assert.equal("breakdown" in now.result.usage, false);
});

test("the Gemini web chat's figures are estimates and are not reported", async t => {
  const web = { provider: WEB_CHAT, id: WEB_MODEL.slice(WEB_CHAT.length + 1), name: "web" };
  const url = `http://127.0.0.1:1/resources/openai-completions/${randomUUID()}/webchat/${randomUUID()}/v1`;
  const webAnswer = assistant([900, 90, 0, 0], { provider: WEB_CHAT, model: web.id });
  await withAgent({ models: [{ provider: "p", id: "m", name: "m" }, web], turns: [
    { records: run([assistant([1, 1, 0, 0])]) }, { records: run([webAnswer]) },
  ] }, async ({ prompt, set }) => {
    assert.deepEqual((await prompt()).result.usage, told([1, 1, 0, 0], { asked: "m" }));
    const chosen = await set("model", WEB_MODEL);
    assert.ifError(chosen.error && new Error(chosen.error.message));
    assert.deepEqual((await prompt()).result, { stopReason: "end_turn" });
  }, { services: { [WEB_CHAT]: { api: "openai-completions", url } } });
});

const isolated = { entry: "isolated-entry.mjs" };

test("the isolated entry reports a turn's usage the same way", async () => {
  assert.deepEqual((await oneTurn({ records: manySteps }, isolated, { models: [{ provider: "p", id: "m", name: "m" }] })).result,
    { stopReason: "end_turn", usage: manyStepsUsage });
  await identities("isolated-entry.mjs");
});

test("the isolated entry tells what a failed and a stopped turn had used", async () => {
  const failed = assistant([3, 4, 0, 0], { stopReason: "error", errorMessage: "something odd" });
  const answer = await oneTurn({ records: run([failed]) }, isolated);
  assert.equal(answer.error.message, "something odd");
  assert.deepEqual(answer.error.data, { _meta: { coda: { usage: told([3, 4, 0, 0], { asked: "m" }) } } });

  const turn = { end: "hold", records: [ended(assistant([50, 5, 0, 0], { stopReason: "toolUse" })), chunk],
    onAbort: run([assistant([60, 2, 0, 0], { stopReason: "aborted" })]) };
  await withAgent({ turns: [turn] }, async ({ prompt, cancel, until }) => {
    const stopped = prompt();
    await until(update => update.sessionUpdate === "agent_message_chunk");
    cancel();
    assert.deepEqual((await stopped).result, { stopReason: "cancelled", usage: told([110, 7, 0, 0], { asked: "m" }) });
  }, isolated);
});
