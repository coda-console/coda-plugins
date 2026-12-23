import { writeFileSync } from 'node:fs';
import { endpointOf, listModels } from './providers.mjs';

const efforts = ['off', 'minimal', 'low', 'medium', 'high'].map(id => ({ id }));

// The probe and the RPC child use the same live directory, never Pi's built-ins or the native cache.
export async function catalog(pi) {
  const rows = JSON.parse(process.env.CODA_PLUGIN_SETTINGS || '{}')['pi.providers'] ?? {};
  let failed = false;
  const listed = await Promise.all(Object.entries(rows).map(async ([name, row]) => {
    const at = name && !name.includes('/') && endpointOf(name, row);
    if (!at) return null;
    try {
      const models = (await listModels({ ...row, ...at }, at.key))
        .filter(model => (name + '/' + model.id).length <= 200);
      if (!models.length) return null;
      // The Anthropic SDK appends /v1/messages to its base URL.
      const baseUrl = at.api === 'anthropic-messages' ? at.url.replace(/\/v1\/?$/, '') : at.url;
      return { name, baseUrl, apiKey: at.key ?? 'none', api: at.api ?? 'openai-completions', models };
    } catch {
      failed = true;
      return null;
    }
  }));
  const found = listed.filter(Boolean);
  // As the settings have them, not as they answered (providers.mjs).
  for (const provider of found) pi?.registerProvider(provider.name, provider);
  const hasVision = found.some(provider => provider.models.some(model => model.input.includes('image')));
  const models = found.flatMap(({ name, models }) => models.map(model => ({
    id: name + '/' + model.id, name: model.name.slice(0, 200), efforts: model.reasoning ? efforts : [],
  })));
  return { models, defaultModel: models[0]?.id ?? '', efforts: models[0]?.efforts ?? [], hasVision,
    credentials: { state: models.length ? 'ready' : failed ? 'error' : 'missing' },
    catalog: { state: models.length ? 'ready' : failed ? 'error' : 'empty' } };
}

export default async function providers(pi) {
  const { models } = await catalog(pi);
  writeFileSync(process.env.PI_SESSION_CATALOG, JSON.stringify(models), { mode: 0o600 });
}
