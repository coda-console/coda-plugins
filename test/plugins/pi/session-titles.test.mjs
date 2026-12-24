// The agent over ACP with a stand-in Pi: after a session's first turn that ends well, the
// plugin names the session with the model's own summary (agent/titles.mjs): a `pi --print`
// child of its own answers, the name is set with set_session_name, and Pi's
// session_info_changed hands it to Coda as a session_info_update.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WEB_CHAT, WEB_MODEL } from "../../../plugins/pi/agent/config-options.mjs";
import { BRIDGE, WebChat } from "../../../plugins/model-router/lib/webchat.mjs";
import { MIN_PI_VERSION } from "../../../plugins/pi/agent/pi-command.mjs";

const pluginPath = join(dirname(fileURLToPath(import.meta.url)), "../../../plugins/pi");

// The stand-in Pi answers the startup commands; a prompt ends well. Called with --print (the
// plugin's summary child), it checks its explicit model extensions and answers a short title.
// FAKE_TITLE_BLOCK_MS makes that child hang so shutdown can be tested during naming.
// set_session_name is answered and confirmed with the session_info_changed a real Pi emits.
const FAKE_PI = `#!${process.execPath}
import { appendFileSync, existsSync, openSync, writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log(${JSON.stringify(MIN_PI_VERSION)}); process.exit(0); }
if (process.argv.includes("--print")) {
  const extensions = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === "--extension") extensions.push(process.argv[i + 1]);
  }
  if (!extensions.some(path => path?.includes("agent/providers.mjs")) ||
      !extensions.some(path => path?.includes("model-provider.mjs"))) {
    process.exit(2);
  }
  // The test signals as soon as the pid file appears, so the handler goes in first.
  if (process.env.FAKE_TITLE_SIGNALS_FILE) {
    process.on("SIGTERM", () => appendFileSync(process.env.FAKE_TITLE_SIGNALS_FILE, "TERM\\n"));
  }
  if (process.env.FAKE_TITLE_PID_FILE) {
    writeSync(openSync(process.env.FAKE_TITLE_PID_FILE, "w"), process.env.FAKE_TITLE_RUN_ID ?? String(process.pid));
  }
  if (process.env.FAKE_TITLE_BLOCK_MS) await delay(Number(process.env.FAKE_TITLE_BLOCK_MS));
  process.stdout.write("插件打包与发布");
  if (!process.env.FAKE_TITLE_BLOCK_MS) process.exit(0);
}
const out = record => process.stdout.write(JSON.stringify(record) + "\\n");
const data = {
  get_state: { model: { provider: "p", id: "m" }, thinkingLevel: "off", sessionName: null },
  get_available_models: { models: [{ provider: "p", id: "m", name: "m" }] },
  get_available_thinking_levels: { levels: ["off"] },
  get_commands: { commands: [] },
};
const web = { provider: process.env.WEB_PROVIDER, id: process.env.WEB_MODEL_ID || "gemini-web", webBinding: process.env.WEB_BINDING };
const initial = data.get_state.model;
if (web.provider) data.get_available_models.models.push(web);
if (process.env.WEB_LEVEL) {
  data.get_state.model = web;
  data.get_state.thinkingLevel = process.env.WEB_LEVEL;
  data.get_available_thinking_levels.levels = ["low", "medium", "high"];
}
createInterface({ input: process.stdin }).on("line", line => {
  const command = JSON.parse(line);
  const restarts = process.env.WEB_RESTART_LOG;
  if (restarts) {
    if (command.type === "set_model" && command.provider === web.provider && existsSync(restarts)) {
      out({ type: "response", id: command.id, command: command.type, success: false, error: "web unavailable" });
      return;
    }
    if (command.type === "set_thinking_level") appendFileSync(restarts, command.level + "\\n");
    if (command.type === "prompt") {
      appendFileSync(restarts, data.get_state.model.id + "\\n");
      process.exit(1);
    }
  }
  if (web.provider && command.type === "set_model") {
    data.get_state.model = command.provider === web.provider ? web : initial;
    const named = data.get_state.model === web && web.id !== "gemini-web";
    data.get_state.thinkingLevel = named ? "low" : "off";
    data.get_available_thinking_levels.levels = named ? ["low", "medium", "high"] : ["off"];
  }
  if (web.provider && command.type === "set_thinking_level") {
    // 模拟 Pi 接受了设置，但实际强度没有生效。
    if (command.level !== "medium") data.get_state.thinkingLevel = command.level;
  }
  if (web.provider && command.type === "abort_retry") {
    out({ type: "response", id: command.id, command: command.type, success: true, data: {} });
    out({ type: "auto_retry_end", success: false, finalError: "Retry cancelled" });
    out({ type: "agent_settled", aborted: false });
    data.get_state.model = initial;
    return;
  }
  if (command.type === "set_session_name") {
    out({ type: "response", id: command.id, command: command.type, success: true, data: {} });
    out({ type: "session_info_changed", name: command.name });
    return;
  }
  out({ type: "response", id: command.id, command: command.type, success: true, data: command.type === "prompt" ? { disposition: "started" } : data[command.type] ?? {} });
  if (command.type !== "prompt") return;
  if (web.provider) {
    appendFileSync(process.env.WEB_PROMPTS, data.get_state.model.provider + "\\n");
    if (data.get_state.model === web) {
      out({ type: "agent_end", willRetry: true, messages: [] });
      out({ type: "auto_retry_start", delayMs: 2000, attempt: 1 });
      return;
    }
  }
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "已经安排好了。" } });
  out({ type: "agent_end", willRetry: false, messages: [{ role: "assistant", stopReason: "stop" }] });
  out({ type: "agent_settled", aborted: false });
});
`;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const exists = async path => {
  try { await readFile(path); return true; } catch { return false; }
};
const alive = pid => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const waitForExit = async (pid, timeout = 500) => {
  const deadline = Date.now() + timeout;
  while (alive(pid) && Date.now() < deadline) await delay(10);
  return !alive(pid);
};
const killIfAlive = pid => {
  if (!pid || !alive(pid)) return;
  try { process.kill(pid, "SIGKILL"); } catch {}
};

async function runAgent(dir, extraEnv = {}) {
  const fakePi = join(dir, "pi");
  await writeFile(fakePi, FAKE_PI);
  await chmod(fakePi, 0o755);
  const agent = spawn(process.execPath, [join(pluginPath, "agent", "entry.mjs")], {
    cwd: dir,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, CODA_PLUGIN_PATH: pluginPath, CODA_PLUGIN_STATE: join(dir, "state"),
      CODA_PLUGIN_SETTINGS: JSON.stringify({
        "pi.commandPath": fakePi,
        "pi.providers": { magpie: { url: "http://127.0.0.1:3425/v1" } },
        "pi.extraArgs": "--extension /models/model-provider.mjs",
      }),
      ...extraEnv,
    },
  });
  const messages = [];
  let pending = "";
  let stderr = "";
  const waiters = [];
  agent.stderr.on("data", chunk => { stderr += chunk; });
  agent.stdout.on("data", chunk => {
    pending += chunk;
    let newline;
    while ((newline = pending.indexOf("\n")) >= 0) {
      messages.push(JSON.parse(pending.slice(0, newline)));
      pending = pending.slice(newline + 1);
    }
    for (const waiter of [...waiters]) if (waiter.found()) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(); }
  });
  const until = found => found() ? Promise.resolve() : new Promise((resolve, reject) => {
    waiters.push({ found, resolve });
    setTimeout(() => reject(new Error(`timed out; got ${JSON.stringify(messages)}; stderr: ${stderr}`)), 10000).unref();
  });
  const request = (id, method, params) => agent.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return { agent, messages, until, request };
}

test("a session is named from its first finished turn, and the name reaches Coda", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-titles-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { agent, messages, until, request } = await runAgent(dir);
  t.after(() => agent.kill("SIGKILL"));
  request(1, "initialize", { protocolVersion: 1 });
  await until(() => messages.some(m => m.id === 1));
  request(2, "session/new", { cwd: dir, mcpServers: [] });
  await until(() => messages.some(m => m.id === 2));
  const { sessionId } = messages.find(m => m.id === 2).result;
  request(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "看一下怎么把这个插件打包发布" }] });
  await until(() => messages.some(m => m.id === 3));
  await until(() => messages.some(m => m.params?.update?.sessionUpdate === "session_info_update"));
  const titles = messages.filter(m => m.params?.update?.sessionUpdate === "session_info_update").map(m => m.params.update.title);
  assert.deepEqual(titles, ["插件打包与发布"]);
});

test("shutdown reaps a title child that is still running", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-title-shutdown-"));
  const titlePidFile = join(dir, "title.pid");
  const titleSignalsFile = join(dir, "title.signals");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { agent, messages, until, request } = await runAgent(dir, {
    FAKE_TITLE_BLOCK_MS: "60000",
    FAKE_TITLE_PID_FILE: titlePidFile,
    FAKE_TITLE_SIGNALS_FILE: titleSignalsFile,
  });
  t.after(async () => {
    agent.kill("SIGKILL");
    try {
      const pid = Number(await readFile(titlePidFile, "utf8"));
      if (pid) process.kill(pid, "SIGKILL");
    } catch {}
  });
  request(1, "initialize", { protocolVersion: 1 });
  await until(() => messages.some(m => m.id === 1));
  request(2, "session/new", { cwd: dir, mcpServers: [] });
  await until(() => messages.some(m => m.id === 2));
  const { sessionId } = messages.find(m => m.id === 2).result;
  request(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "看一下怎么把这个插件打包发布" }] });
  await until(() => messages.some(m => m.id === 3));
  while (!(await exists(titlePidFile))) await delay(10);
  const titlePid = Number(await readFile(titlePidFile, "utf8"));
  assert.equal(alive(titlePid), true);

  const started = Date.now();
  agent.kill("SIGTERM");
  const [code] = await once(agent, "close");
  assert.equal(code, 0);
  assert.ok(Date.now() - started >= 450, "shutdown gave the title child a TERM grace");
  assert.equal(await waitForExit(titlePid), true, "the title child was reaped");
  assert.equal(await readFile(titleSignalsFile, "utf8"), "TERM\n");
});

test("closing stdin during naming reaps the title child and lets the agent exit", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-title-stdin-close-"));
  const titlePidFile = join(dir, "title.pid");
  let titlePid;
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { agent, messages, until, request } = await runAgent(dir, {
    FAKE_TITLE_BLOCK_MS: "60000",
    FAKE_TITLE_PID_FILE: titlePidFile,
  });
  let stderr = "";
  agent.stderr.on("data", chunk => { stderr += chunk; });
  t.after(() => {
    agent.kill("SIGKILL");
    killIfAlive(titlePid);
  });
  request(1, "initialize", { protocolVersion: 1 });
  await until(() => messages.some(m => m.id === 1));
  request(2, "session/new", { cwd: dir, mcpServers: [] });
  await until(() => messages.some(m => m.id === 2));
  const { sessionId } = messages.find(m => m.id === 2).result;
  request(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "看一下怎么把这个插件打包发布" }] });
  await until(() => messages.some(m => m.id === 3));
  while (!(await exists(titlePidFile))) await delay(10);
  titlePid = Number(await readFile(titlePidFile, "utf8"));
  assert.equal(alive(titlePid), true);

  const started = Date.now();
  agent.stdin.end();
  const [code] = await once(agent, "close");
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(stderr, /TypeError/);
  assert.ok(Date.now() - started >= 450, "stdin close gave the title child a TERM grace");
  assert.equal(await waitForExit(titlePid), true, "the title child was reaped");
});

async function webSession(t, model, extraEnv = {}, load) {
  const dir = load?.dir ?? await mkdtemp(join(tmpdir(), "pi-web-model-"));
  // Cold loads share a directory. Let every ACP process reap its Pi and any
  // pending title writer before removing that directory, exactly once.
  const agents = load?.agents ?? [];
  if (!load) t.after(async () => {
    await Promise.all(agents.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.stdin.end();
      await exited;
    }));
    await rm(dir, { recursive: true, force: true });
  });
  const prompts = join(dir, "prompts"), titles = join(dir, "titles");
  const uuid = "00000000-0000-4000-8000-000000000001";
  const url = "http://127.0.0.1:12345/resources/openai-completions/" + uuid + "/webchat/" + (load?.binding ?? uuid) + "/v1";
  const { agent, messages, until, request } = await runAgent(dir, {
    WEB_PROVIDER: WEB_CHAT, WEB_MODEL_ID: model.split("/").at(-1), WEB_PROMPTS: prompts, FAKE_TITLE_PID_FILE: titles,
    ...extraEnv,
    CODA_MODEL_PROVIDERS: JSON.stringify({ [WEB_CHAT]: { api: "openai-completions", url } }),
  });
  agents.push(agent);
  let id = 0;
  const call = async (method, params) => {
    request(++id, method, params);
    await until(() => messages.some(m => m.id === id));
    return messages.find(m => m.id === id);
  };
  await call("initialize", { protocolVersion: 1 });
  const result = (await call(load ? "session/load" : "session/new", { cwd: dir, mcpServers: [], sessionId: load?.sessionId })).result;
  const sessionId = load?.sessionId ?? result.sessionId;
  if (!load && !extraEnv.WEB_LEVEL) assert.equal(result.configOptions.find(c => c.id === "model").currentValue, "p/m");
  const choose = value => call("session/set_config_option", { sessionId, configId: "model", value });
  const prompt = () => call("session/prompt", { sessionId, prompt: [{ type: "text", text: "合成请求" }] });
  const effort = value => call("session/set_config_option", { sessionId, configId: "thinking", value });
  return { choose, effort, prompt, prompts, titles, dir, sessionId, agent, agents, options: result.configOptions };
}

test("网页模型恢复失败后显式改选普通模型，重启不再套用网页强度", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-restore-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "restarts");
  const model = WEB_MODEL + "-neon";
  const { choose, effort, prompt } = await webSession(t, model, { WEB_RESTART_LOG: log });
  assert.ok((await choose(model)).result);
  assert.ok((await effort("high")).result);
  assert.ok((await prompt()).error);
  assert.match((await prompt()).error.message, /网页 Chat 暂不可用/);
  assert.ok((await choose("p/m")).result);
  assert.ok((await prompt()).error);
  assert.ok((await prompt()).error);
  assert.equal(await readFile(log, "utf8"), "high\ngemini-web-neon\nm\nm\n");
});

for (const model of [WEB_MODEL, WEB_MODEL + "-neon"]) test(model + " 仅允许机主显式选择，失败中止重试，选模漂移时拒发且不另发标题请求", async t => {
  const { choose, effort, prompt, prompts, titles } = await webSession(t, model);
  const chosen = (await choose(model)).result;
  assert.ok(chosen);
  if (model !== WEB_MODEL) {
    const levels = chosen.configOptions.find(c => c.id === "thinking");
    assert.deepEqual(levels.options.map(o => o.value), ["low", "medium", "high"]);
    assert.ok((await effort("max")).error);
    assert.deepEqual(levels.options.map(o => o.name), ["低", "中", "高"]);
    assert.match((await effort("medium")).error.message, /未生效/);
    assert.match((await prompt()).error.message, /选择已失效/);
    assert.equal(await exists(prompts), false);
    assert.ok((await effort("high")).result);
  }
  assert.match((await prompt()).error.message, /停止重试/);
  for (let i = 0; i < 2; i++) assert.match((await prompt()).error.message, /选择已失效/);
  assert.equal(await readFile(prompts, "utf8"), WEB_CHAT + "\n");
  assert.equal(await exists(titles), false);
  assert.ok((await choose("default")).result);
  assert.equal((await prompt()).result.stopReason, "end_turn");
  assert.equal(await readFile(prompts, "utf8"), WEB_CHAT + "\np\n");
});

test("冷加载 Neon 高同值跳过设置，仍可发送一次", async t => {
  const model = WEB_MODEL + "-neon";
  const session = await webSession(t, model);
  assert.ok((await session.choose(model)).result);
  assert.ok((await session.effort("high")).result);
  session.agent.stdin.end();
  await once(session.agent, "exit");
  const loaded = await webSession(t, model, { WEB_LEVEL: "high" }, session);
  assert.deepEqual(await configure(loaded, model, "high"), []);
  assert.equal(loaded.options.find(c => c.id === "thinking").currentValue, "high");
  assert.match((await loaded.prompt()).error.message, /停止重试/);
  assert.equal(await readFile(session.prompts, "utf8"), WEB_CHAT + "\n");
});

test("冷加载拒绝改绑、档位或模型漂移、跨会话和损坏指纹，显式改选普通模型后清除记录", async t => {
  const model = WEB_MODEL + "-neon";
  const session = await webSession(t, model);
  assert.ok((await session.choose(model)).result);
  assert.ok((await session.effort("high")).result);
  const file = join(session.dir, "state", "webchat", session.sessionId);
  const saved = await readFile(file, "utf8");
  assert.match(saved, /^[0-9a-f]{64}$/);
  await writeFile(join(session.dir, "state", "webchat", "another"), saved);
  for (const [id, level, override] of [
    [model, "high", { binding: "00000000-0000-4000-8000-000000000002" }],
    [model, "high", { sessionId: "another" }],
    [model, "low"], [WEB_MODEL + "-carbon", "high"], [model, ""],
  ]) {
    const loaded = await webSession(t, id, { WEB_LEVEL: level }, { ...session, ...override });
    if (level === "high" && id === model) assert.deepEqual(await configure(loaded, model, "high"), []);
    else await assert.rejects(configure(loaded, model, "high"), /先切换/);
    assert.match((await loaded.prompt()).error.message, /重新选择模型/);
    assert.equal(await readFile(file, "utf8"), saved);
    loaded.agent.stdin.end();
    await once(loaded.agent, "exit");
  }
  await writeFile(file, "invalid");
  assert.match((await session.prompt()).error.message, /重新选择模型/);
  assert.match((await session.choose(model)).error.message, /先切换/);
  const damaged = await webSession(t, model, { WEB_LEVEL: "high" }, session);
  assert.deepEqual(await configure(damaged, model, "high"), []);
  assert.match((await damaged.prompt()).error.message, /重新选择模型/);
  assert.match((await damaged.choose(model)).error.message, /先切换/);
  assert.equal(await readFile(file, "utf8"), "invalid");
  const fallback = await webSession(t, model, {}, session);
  assert.match((await fallback.prompt()).error.message, /重新选择模型/);
  assert.equal(await exists(session.prompts), false);
  assert.deepEqual(await configure(fallback, "p/m"), ["model"]);
  assert.equal(await exists(file), false);
  const ordinary = await webSession(t, model, {}, session);
  assert.equal((await ordinary.prompt()).result.stopReason, "end_turn");
  assert.equal(await readFile(session.prompts, "utf8"), "p\n");
  assert.deepEqual(await configure(fallback, model, "high"), ["model", "thinking"]);
  assert.match((await fallback.prompt()).error.message, /停止重试/);
  assert.equal(await readFile(session.prompts, "utf8"), "p\n" + WEB_CHAT + "\n");
});

// 真实模型路由给出的绑定标识：按次序改来源设置，每步取一个。
async function bindings(t, ...steps) {
  const state = await mkdtemp(join(tmpdir(), "pi-web-binding-"));
  const coda = { plugin: { state }, modelServices: { registerLocal: () => ({ dispose() {} }) } };
  const router = new WebChat(coda, 1, { id: "machine", owner: "owner" });
  t.after(async () => { router.dispose(); await rm(state, { recursive: true, force: true }); });
  return steps.map(source => {
    router.configure({ "model-router.webChat": source });
    return router.binding?.identity;
  });
}

test("冷加载认来源绑定：只换入口随机段照常恢复，清空后选回同一来源要重选；入口没换的旧指纹就地沿用", async t => {
  const [source, , rebound] = await bindings(t, BRIDGE, "", BRIDGE);
  const model = WEB_MODEL + "-neon";
  const moved = "00000000-0000-4000-8000-000000000002";
  for (const written of [{ WEB_BINDING: source }, {}]) {
    const session = await webSession(t, model, written);
    assert.ok((await session.choose(model)).result);
    assert.ok((await session.effort("high")).result);
    session.agent.stdin.end();
    await once(session.agent, "exit");
    // 旧指纹（写下时没有绑定）要先在原入口上加载一次，之后才能跟着绑定走。
    const loads = [...(written.WEB_BINDING ? [] : [[source, undefined, /停止重试/]]),
      [source, moved, /停止重试/], [rebound, moved, /重新选择模型/]];
    for (const [WEB_BINDING, binding, expected] of loads) {
      const loaded = await webSession(t, model, { WEB_LEVEL: "high", WEB_BINDING }, { ...session, binding });
      assert.match((await loaded.prompt()).error.message, expected);
      loaded.agent.stdin.end();
      await once(loaded.agent, "exit");
    }
  }
});

test("旧指纹改写不了时按没有指纹处理，会话照常加载", async t => {
  const model = WEB_MODEL + "-neon";
  const session = await webSession(t, model);
  assert.ok((await session.choose(model)).result);
  assert.ok((await session.effort("high")).result);
  session.agent.stdin.end();
  await once(session.agent, "exit");
  const file = join(session.dir, "state", "webchat", session.sessionId);
  await chmod(file, 0o400);
  const loaded = await webSession(t, model, { WEB_LEVEL: "high", WEB_BINDING: "source" }, session);
  assert.match((await loaded.prompt()).error.message, /重新选择模型/);
  assert.equal(await exists(session.prompts), false);
  await chmod(file, 0o600);
  assert.deepEqual(await configure(loaded, model, "high"), ["model", "thinking"]);
  assert.match((await loaded.prompt()).error.message, /停止重试/);
});

// Like the host, compare the model first, then use the returned options for effort.
async function configure(session, model, level) {
  const sent = [];
  for (const [id, value, set] of [["model", model, session.choose], ["thinking", level, session.effort]]) {
    if (!value) continue;
    const option = session.options.find(c => c.id === id);
    if (option.currentValue === value) continue;
    sent.push(id);
    const response = await set(value);
    if (response.error) throw new Error(response.error.message);
    session.options = response.result.configOptions;
  }
  return sent;
}

for (const legacy of [false, true]) test((legacy ? "升级前无指纹旧会话" : "新会话") + "宿主比较后下发同值 Neon 高，未选择时不发送", async t => {
  const model = WEB_MODEL + "-neon";
  const initial = await webSession(t, model, { WEB_LEVEL: "high" });
  if (legacy) {
    initial.agent.stdin.end();
    await once(initial.agent, "exit");
  }
  const session = legacy ? await webSession(t, model, { WEB_LEVEL: "high" }, initial) : initial;
  assert.match((await session.prompt()).error.message, /重新选择模型/);
  assert.equal(await exists(session.prompts), false);
  const option = session.options.find(c => c.id === "model");
  assert.equal(option.currentValue, option.options.find(o => o._meta?.coda?.default).value);
  assert.equal(session.options.some(c => c.id === "thinking"), false);
  assert.match((await session.effort("high")).error.message, /先选择模型/);
  assert.deepEqual(await configure(session, model, "high"), ["model", "thinking"]);
  assert.equal(session.options.find(c => c.id === "thinking").currentValue, "high");
  assert.match((await session.prompt()).error.message, /自动重连只恢复连接/);
  assert.equal(await readFile(session.prompts, "utf8"), WEB_CHAT + "\n");
});
