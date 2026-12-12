// Run in the plugin's process environment, where Coda supplies the currently configured model services.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isRemoteMode, usesManagedStore } from '../lib/config.mjs';
import { authOf, paths, peekAccounts, selection } from '../scripts/manager.mjs';
import { sourceOf } from './accounts.mjs';
import { keychainItem } from './keychain.mjs';
import { chosenServices, ServiceModels } from './providers.mjs';
import { hostCodexHome, prepareSealedRoot, readSealedCatalog } from './sealed-catalog.mjs';

const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)]);
const directory = process.argv[2];
const bounded = value => [...value].slice(0, 200).join('');
const validId = id => id && id === bounded(id);

// The probe may ask /models, and never writes the last-listed cache or opens a thread.
const services = new ServiceModels(chosenServices());
async function credentials() {
  // ServiceModels here has no cache. Only an answer from a selected Responses service counts.
  if (services.models.length) return 'ready';
  try {
    if (isRemoteMode()) return await sourceOf(process.env).selected() ? 'ready' : 'missing';
    if (usesManagedStore()) {
      // chosen() can import a login on first use. Discovery must remain read-only.
      const at = paths(), selected = selection(at);
      return selected && peekAccounts(at).some(account => account.identity === selected) ? 'ready' : 'missing';
    }
    const home = hostCodexHome(process.env);
    let text;
    try { text = readFileSync(join(home, 'auth.json'), 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      let path = home;
      try { path = realpathSync(home); } catch {}
      const key = createHash('sha256').update(path).digest('hex').slice(0, 16);
      text = keychainItem('Codex Auth', 'cli|' + key).read();
      if (text === null) return process.env.OPENAI_API_KEY?.trim() ? 'ready' : 'missing';
    }
    const auth = JSON.parse(text);
    if ((auth.auth_mode === 'apikey' || !auth.tokens) && auth.OPENAI_API_KEY?.trim()) return 'ready';
    const account = authOf(auth);
    return account.expires > Date.now() || auth.tokens.refresh_token ? 'ready' : 'missing';
  } catch (error) { return error.code === 'no_selection' ? 'missing' : 'error'; }
}

let entries = [], failed = false;
try { ({ models: entries } = await readSealedCatalog(prepareSealedRoot(directory), { services, signal })); }
catch { signal.throwIfAborted(); failed = true; }
const models = entries.filter(model => model.visibility === 'list' && validId(model.slug))
  .sort((a, b) => a.priority - b.priority)
  .map(model => ({ id: model.slug, name: bounded(model.display_name),
    efforts: model.supported_reasoning_levels.map(({ effort: id }) => ({ id })) }));
for (const { id, displayName } of services.models) {
  if (validId(id)) models.push({ id, name: bounded(displayName), efforts: [] });
}
const preferred = models[0];
process.stdout.write(JSON.stringify({ models, defaultModel: preferred?.id ?? '', efforts: preferred?.efforts ?? [],
  credentials: await credentials(), failed }));
