// The real Pi (the plugin's devDependency) against a stand-in model service: the events a turn's usage is read from are
// Pi's own, as are the counts it makes of what the service answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { json } from "node:stream/consumers";
import { AgentProcess } from "../../helpers/agent.mjs";

const pluginPath = resolve(import.meta.dirname, "../../../plugins/pi");
const pi = join(pluginPath, "node_modules/.bin/pi");

// An OpenAI chat stream of one answer, its usage last: `sent` input tokens of which `cached` were read back.
const stream = (delta, finish, { sent, cached = 0, out, reasoning = 0 }) => [
  { choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  { choices: [], usage: { prompt_tokens: sent, completion_tokens: out, prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: reasoning } } },
].map(chunk => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "org/a", ...chunk })}\n\n`).join("") + "data: [DONE]\n\n";
const toolCall = { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"true"}' } }] };

test("the real Pi's turns report what its requests used: a tool step, a retried attempt, a compaction, a stop",
  { skip: !existsSync(pi) && "install Pi devDependency", timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-real-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The answers a turn's requests get, in order; `null` never answers. A summary request is a compaction's.
  const answers = [], seen = [];
  let held;
  const server = createServer(async (req, res) => {
    if (req.method === "GET") return res.end(JSON.stringify({ data: [{ id: "org/a" }] }));
    const body = await json(req);
    const send = text => res.writeHead(200, { "content-type": "text/event-stream" }).end(text);
    // A title is asked with no tools, as a summary is: told apart by what Pi says it is.
    if (!body.tools?.length) {
      const summary = /summar/i.test(JSON.stringify(body.messages[0]));
      seen.push(summary ? "summary" : "title");
      return send(stream({ content: "摘要" }, "stop", summary ? { sent: 40, out: 4 } : { sent: 999, out: 999 }));
    }
    seen.push("turn");
    const answer = answers.shift();
    if (answer) return send(answer);
    held?.resolve();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const uuid = randomUUID();
  await mkdir(join(dir, "agent"), { recursive: true });
  await writeFile(join(dir, "agent", "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
    compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 1 } }));
  const agent = new AgentProcess({
    command: `exec "${process.execPath}" "${join(pluginPath, "agent", "entry.mjs")}"`,
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: join(dir, "agent"), PI_OFFLINE: "1", CODA_NODE: process.execPath,
      CODA_PLUGIN_PATH: pluginPath, CODA_PLUGIN_STATE: join(dir, "state"),
      CODA_PLUGIN_SETTINGS: JSON.stringify({ "pi.commandPath": pi, "pi.providers": { router: { source: "models/l-router", contextWindow: 100000 } } }),
      CODA_MODEL_PROVIDERS: JSON.stringify({ "models/l-router": { api: "openai-completions",
        url: `http://127.0.0.1:${server.address().port}/resources/openai-completions/${uuid}/v1` } }) },
  });
  t.after(() => agent.kill());
  const request = (method, params) => agent.request(method, params, { timeout: 30000 });
  await request("initialize", { protocolVersion: 1 });
  const { result: { sessionId } } = await request("session/new", { cwd: dir, mcpServers: [] });
  await request("session/set_config_option", { sessionId, configId: "model", value: "router/org/a" });
  const prompt = () => request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
  const identity = { service: `coda://openai-completions/${uuid}`, asked: "org/a" };
  const told = (inputTokens, outputTokens, cachedReadTokens, extra) => ({ totalTokens: inputTokens + outputTokens + cachedReadTokens,
    inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens: 0, ...extra, ...identity });
  // The usage without a breakdown: a run that falls across a ten-minute boundary has one, which is not what is tested here.
  const usageOf = answer => { const { breakdown, ...usage } = answer.result?.usage ?? answer.error?.data?._meta?.coda?.usage ?? {}; return usage; };

  // A tool step, then an answer that costs and fails (Pi retries it), then the answer.
  answers.push(stream(toolCall, "tool_calls", { sent: 100, cached: 30, out: 20, reasoning: 5 }),
    stream({ content: "…" }, "network_error", { sent: 50, out: 2 }),
    stream({ content: "done" }, "stop", { sent: 200, cached: 100, out: 10 }));
  const first = await prompt();
  assert.equal(first.result?.stopReason, "end_turn", JSON.stringify(first) + agent.stderr);
  assert.deepEqual(usageOf(first), told(220, 32, 130, { thoughtTokens: 5 }));

  // An error Pi does not retry.
  answers.push(stream({ content: "…" }, "content_filter", { sent: 60, out: 6 }));
  const failed = await prompt();
  assert.ok(failed.error, JSON.stringify(failed));
  assert.deepEqual(usageOf(failed), told(60, 6, 0));

  // Past the context window: Pi compacts before the turn settles, and the summary's request is the turn's too.
  answers.push(stream({ content: "long" }, "stop", { sent: 99950, out: 30 }));
  const compacted = await prompt();
  assert.ok(seen.includes("summary"), seen.join() + agent.stderr);
  const summaries = seen.filter(kind => kind === "summary").length;
  assert.deepEqual(usageOf(compacted), told(99950 + 40 * summaries, 30 + 4 * summaries, 0));

  // Stopped while the second request is still out: the first one is told.
  held = Promise.withResolvers();
  answers.push(stream(toolCall, "tool_calls", { sent: 70, out: 7 }), null);
  const pending = prompt();
  await held.promise;
  agent.notify("session/cancel", { sessionId });
  const stopped = await pending;
  assert.equal(stopped.result?.stopReason, "cancelled", JSON.stringify(stopped));
  assert.deepEqual(usageOf(stopped), told(70, 7, 0));
});
