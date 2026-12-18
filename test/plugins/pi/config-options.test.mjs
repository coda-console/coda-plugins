import { test } from "node:test";
import assert from "node:assert/strict";
import { buildConfigOptions, isDefaultSentinel, modelValue, parseModelValue, DEFAULT_OPTION, PI_MODE, WEB_MODEL } from "../../../plugins/pi/agent/config-options.mjs";

const session = (overrides = {}) => ({
  models: [{ provider: "anthropic", id: "claude-x", name: "Claude X" }],
  currentModelValue: "anthropic/claude-x",
  thinkingLevels: ["off", "medium", "high"],
  currentThinkingLevel: "medium",
  defaultModelValue: "anthropic/claude-x",
  defaultThinkingLevel: "medium",
  ...overrides,
});

test("model value encodes a model and parses back", () => {
  assert.equal(modelValue({ provider: "anthropic", id: "claude-x" }), "anthropic/claude-x");
  assert.deepEqual(parseModelValue("anthropic/claude-x"), { provider: "anthropic", modelId: "claude-x" });
});

test("a model id may contain slashes", () => {
  assert.deepEqual(parseModelValue("openrouter/x/y"), { provider: "openrouter", modelId: "x/y" });
});

test("model and thinking options lead with the Pi default sentinel", () => {
  const opts = buildConfigOptions(session());
  const model = opts.find(o => o.id === "model");
  const thinking = opts.find(o => o.id === "thinking");
  assert.deepEqual(model.options[0], DEFAULT_OPTION);
  assert.deepEqual(thinking.options[0], DEFAULT_OPTION);
  assert.deepEqual(DEFAULT_OPTION._meta, { coda: { default: true } });
  assert.equal(model.options[1].value, "anthropic/claude-x");
});

test("currentValue reports the real state, not the sentinel", () => {
  const opts = buildConfigOptions(session({ currentThinkingLevel: null }));
  assert.equal(opts.find(o => o.id === "model").currentValue, "anthropic/claude-x");
  assert.equal(opts.find(o => o.id === "thinking").currentValue, "medium");
});

test("the sentinel option is recognized as the no-explicit-choice value", () => {
  assert.equal(isDefaultSentinel("default"), true);
  assert.equal(isDefaultSentinel("anthropic/claude-x"), false);
});

test("thinking select is skipped when the model has no reasoning", () => {
  const opts = buildConfigOptions(session({ thinkingLevels: ["off"] }));
  assert.deepEqual(opts.map(o => o.id), ["mode", "model"]);
});

test("one fixed work mode is always reported, so Coda keeps the session as a shortcut", () => {
  const mode = buildConfigOptions(session()).find(o => o.id === "mode");
  assert.equal(mode.category, "mode");
  assert.equal(mode.currentValue, PI_MODE);
  assert.deepEqual(mode.options.map(o => o.value), [PI_MODE]);
  assert.equal(buildConfigOptions(session({ models: [] }))[0].id, "mode");
});

test("the sentinel choice only appears when the baseline is known", () => {
  const opts = buildConfigOptions(session({ defaultModelValue: null, defaultThinkingLevel: null }));
  assert.deepEqual(opts.find(o => o.id === "model").options.map(o => o.value), ["anthropic/claude-x"]);
  assert.deepEqual(opts.find(o => o.id === "thinking").options.map(o => o.value), ["off", "medium", "high"]);
});

test("a current model outside the list is appended as its own choice", () => {
  const opts = buildConfigOptions(session({ currentModelValue: "gone/removed-model" }));
  const model = opts.find(o => o.id === "model");
  assert.equal(model.currentValue, "gone/removed-model");
  assert.deepEqual(model.options.find(o => o.value === "gone/removed-model"), { value: "gone/removed-model", name: "gone/removed-model" });
  assert.deepEqual(model.options[0], DEFAULT_OPTION);
});

test("a current thinking level outside the list is appended too", () => {
  const opts = buildConfigOptions(session({ currentThinkingLevel: "xhigh" }));
  const thinking = opts.find(o => o.id === "thinking");
  assert.equal(thinking.currentValue, "xhigh");
  assert.ok(thinking.options.some(o => o.value === "xhigh" && o.name === "xhigh"));
});

test("a model-only baseline still offers the sentinel for thinking when the level is known", () => {
  const opts = buildConfigOptions(session({ defaultThinkingLevel: null }));
  assert.ok(opts.find(o => o.id === "model").options[0]._meta.coda.default);
  assert.deepEqual(opts.find(o => o.id === "thinking").options.map(o => o.value), ["off", "medium", "high"]);
});

test("the thinking sentinel only shows on the baseline model", () => {
  const opts = buildConfigOptions(session({ currentModelValue: "openai/gpt-y" }));
  const thinking = opts.find(o => o.id === "thinking");
  assert.deepEqual(thinking.options.map(o => o.value), ["off", "medium", "high"]);
  const baseline = buildConfigOptions(session());
  assert.deepEqual(baseline.find(o => o.id === "thinking").options[0], DEFAULT_OPTION);
});

test("a model that can turn thinking off lists off with the other levels and offers it as a choice", () => {
  // GPT-6.1 Terra reports off first, then the levels it supports.
  const levels = ["off", "low", "medium", "high", "xhigh", "max"];
  const thinking = buildConfigOptions(session({ thinkingLevels: levels, currentThinkingLevel: "off" }))
    .find(o => o.id === "thinking");
  assert.deepEqual(thinking.options.map(o => o.value), ["default", ...levels]);
  assert.equal(thinking.currentValue, "off");
  assert.equal(thinking.options.find(o => o.value === "off").name, "off");
  // Switching away from off and back keeps off listed once, as a plain choice.
  const back = buildConfigOptions(session({ thinkingLevels: levels, currentThinkingLevel: "high" })).find(o => o.id === "thinking");
  assert.equal(back.currentValue, "high");
  assert.equal(back.options.filter(o => o.value === "off").length, 1);
  // off plus one other level is still a choice worth showing; off alone is not.
  const two = buildConfigOptions(session({ thinkingLevels: ["off", "high"], currentThinkingLevel: "off" })).find(o => o.id === "thinking");
  assert.deepEqual(two.options.map(o => o.value), ["default", "off", "high"]);
  assert.equal(buildConfigOptions(session({ thinkingLevels: ["off"], currentThinkingLevel: "off" })).find(o => o.id === "thinking"), undefined);
});

test("网页推理强度使用实际三档和中文标签，不为未知值补默认档", () => {
  const options = (currentThinkingLevel, currentModelValue = WEB_MODEL + "-neon") =>
    buildConfigOptions(session({ currentModelValue, currentThinkingLevel,
      thinkingLevels: ["off", "minimal", "low", "medium", "high", "max"] })).find(o => o.id === "thinking");
  const slider = options("medium");
  assert.equal(slider.category, "thought_level");
  assert.equal(slider.currentValue, "medium");
  assert.deepEqual(slider.options, [
    { value: "low", name: "低" }, { value: "medium", name: "中" }, { value: "high", name: "高" },
  ]);
  for (const current of [null, "off", "max"]) assert.equal(options(current), undefined);
  assert.equal(options("high", WEB_MODEL), undefined);
});
