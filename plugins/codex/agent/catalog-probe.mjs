// Run in the plugin's process environment, where Coda supplies the currently configured model services.
import { chosenServices, ServiceModels } from './providers.mjs';
import { prepareSealedRoot, readSealedCatalog } from './sealed-catalog.mjs';

const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)]);
const directory = process.argv[2];
const bounded = value => [...value].slice(0, 200).join('');
const validId = id => id && id === bounded(id);

// The probe may ask /models, and never writes the last-listed cache or opens a thread.
const services = new ServiceModels(chosenServices());
const { models: entries } = await readSealedCatalog(prepareSealedRoot(directory), { services, signal });
const models = entries.filter(model => model.visibility === 'list' && validId(model.slug))
  .sort((a, b) => a.priority - b.priority)
  .map(model => ({ id: model.slug, name: bounded(model.display_name),
    efforts: model.supported_reasoning_levels.map(({ effort: id }) => ({ id })) }));
for (const { id, displayName } of services.models) {
  if (validId(id)) models.push({ id, name: bounded(displayName), efforts: [] });
}
const preferred = models[0];
if (preferred) process.stdout.write(JSON.stringify({ models, defaultModel: preferred.id, efforts: preferred.efforts }));
