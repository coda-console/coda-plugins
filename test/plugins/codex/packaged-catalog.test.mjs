// The packaged catalog (isolated-config.mjs packagedCatalog): the locked CLI's own models with this machine's account speeds from
// models_cache.json, and every native tool and prompt still locked whatever the cache says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packagedCatalog } from '../../../plugins/codex/agent/isolated-config.mjs';
import { codexSpeedOption } from '../../../plugins/codex/agent/options.mjs';

const fast = { id: 'priority', name: 'Fast', description: '2x speed, increased usage' };
const ultra = { id: 'ultrafast', name: 'Ultrafast', description: 'The fastest available responses for latency-sensitive work.' };
// As `codex debug models --bundled` of 0.172.0 declares them (the fields that matter here).
const bundledModel = (slug, priority, tiers = [fast], extra = ['fast']) => ({ slug, priority, display_name: slug,
  base_instructions: 'You are Codex, a coding agent.', model_messages: { instructions_template: 'x' },
  shell_type: 'shell_command', apply_patch_tool_type: 'freeform', tool_mode: 'code_mode', experimental_supported_tools: ['js_repl'],
  supports_search_tool: true, multi_agent_version: 'v2', node_repl_disabled: false,
  include_skills_usage_instructions: true, include_plugin_usage_instructions: true, include_apps_usage_instructions: true,
  service_tiers: tiers, additional_speed_tiers: extra });
const bundled = () => ({ models: [bundledModel('gpt-6.2-sol', 0), bundledModel('gpt-6.2-astra', 1), bundledModel('gpt-daybreak', 2, [], [])] });
const LOCKED = { base_instructions: 'Use the available tools when needed to answer the user.', model_messages: null,
  shell_type: 'disabled', apply_patch_tool_type: null, tool_mode: 'direct', experimental_supported_tools: [],
  supports_search_tool: false, multi_agent_version: 'disabled', node_repl_disabled: true,
  include_skills_usage_instructions: false, include_plugin_usage_instructions: false, include_apps_usage_instructions: false };
const assertLocked = catalog => {
  for (const model of catalog.models.filter(model => model.slug.startsWith('gpt-6') || model.slug === 'gpt-daybreak'))
    for (const [key, value] of Object.entries(LOCKED)) assert.deepEqual(model[key], value, `${model.slug}.${key}`);
};
const bySlug = (catalog, slug) => catalog.models.find(model => model.slug === slug);

test('the account\'s cached speeds reach the packaged catalog, and nothing else of the cache does', () => {
  const cached = { models: [
    { slug: 'gpt-6.2-sol', service_tiers: [fast, { ...ultra, extra: 'dropped' }], additional_speed_tiers: ['fast', 'ultrafast'],
      // A cache that would give the native tools and Codex's prompt back.
      base_instructions: 'HOST-CACHE-PROMPT', model_messages: { instructions_template: 'HOST' }, shell_type: 'shell',
      apply_patch_tool_type: 'freeform', tool_mode: 'code_mode', experimental_supported_tools: ['js_repl'], supports_search_tool: true,
      multi_agent_version: 'v2', node_repl_disabled: false, include_skills_usage_instructions: true,
      include_plugin_usage_instructions: true, include_apps_usage_instructions: true, display_name: 'HOST-NAME', context_window: 1 },
    { slug: 'gpt-only-in-cache', service_tiers: [ultra], additional_speed_tiers: ['ultrafast'] },
  ] };
  const catalog = packagedCatalog(bundled(), [], cached);
  const sol = bySlug(catalog, 'gpt-6.2-sol');
  assert.deepEqual(sol.service_tiers, [fast, ultra]);
  assert.deepEqual(sol.additional_speed_tiers, ['fast', 'ultrafast']);
  assert.equal(sol.display_name, 'gpt-6.2-sol');
  assert.equal(sol.context_window, undefined);
  assert.deepEqual(bySlug(catalog, 'gpt-6.2-astra').service_tiers, [fast], 'a model the cache does not list keeps its own');
  assert.equal(bySlug(catalog, 'gpt-only-in-cache'), undefined, 'the cache adds no model');
  assertLocked(catalog);
  assert.ok(!JSON.stringify(catalog).includes('HOST'));
  // As offered in a session: codex-acp's `serviceTiers` of the model.
  const option = codexSpeedOption({ serviceTiers: sol.service_tiers }, 'ultrafast');
  assert.deepEqual(option.options.map(each => each.value), ['default', 'priority', 'ultrafast']);
  assert.equal(option.options.at(-1).name, '超高速');
  assert.equal(option.currentValue, 'ultrafast');
});

test('invalid cached speeds are left out entry by entry, and a cache with none valid keeps the CLI\'s own', () => {
  const cached = { models: [
    { slug: 'gpt-6.2-sol', service_tiers: [null, 'ultrafast', { id: '' , name: 'x', description: 'x' }, { id: 'u', name: 1, description: 'x' },
      { id: 'ultrafast', name: 'Ultrafast' }, ultra, { ...ultra, name: 'Duplicate' }], additional_speed_tiers: ['fast', 3] },
    { slug: 'gpt-6.2-astra', service_tiers: [], additional_speed_tiers: [] },
    { slug: 'gpt-daybreak', service_tiers: 'priority', additional_speed_tiers: 'fast' },
    null, 'gpt-6.2-sol', { slug: 7, service_tiers: [ultra] },
  ] };
  const catalog = packagedCatalog(bundled(), [], cached);
  assert.deepEqual(bySlug(catalog, 'gpt-6.2-sol').service_tiers, [ultra]);
  assert.deepEqual(bySlug(catalog, 'gpt-6.2-sol').additional_speed_tiers, ['fast'], 'a list with one invalid entry is not taken');
  assert.deepEqual(bySlug(catalog, 'gpt-6.2-astra').service_tiers, [fast]);
  assert.deepEqual(bySlug(catalog, 'gpt-6.2-astra').additional_speed_tiers, ['fast']);
  assert.deepEqual(bySlug(catalog, 'gpt-daybreak').service_tiers, []);
  assertLocked(catalog);
});

test('no cache, or one that is no catalog, is the CLI\'s own catalog', () => {
  const own = packagedCatalog(bundled(), ['served-model']);
  assertLocked(own);
  assert.deepEqual(bySlug(own, 'gpt-6.2-sol').service_tiers, [fast]);
  assert.equal(bySlug(own, 'served-model').priority, 3);
  for (const cached of [undefined, null, 0, 'not json', [], {}, { models: null }, { models: {} }, { models: 'gpt-6.2-sol' }])
    assert.deepEqual(packagedCatalog(bundled(), ['served-model'], cached), own, JSON.stringify(cached));
});
