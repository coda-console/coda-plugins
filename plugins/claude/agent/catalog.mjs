// Claude Code's public model catalog, read without a login. The list Claude Code gives a login has each family's latest model
// alone; the others it can run are taken from here (README「模型名单」). Kept in the plugin's state directory (CODA_PLUGIN_STATE),
// asked again every six hours; nothing of it fails a session.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const ADDRESS = 'https://downloads.claude.ai/model-catalog/v1/catalog.json';
const FRESH_MS = 6 * 3600_000, RETRY_MS = 600_000, WAIT_MS = 3000, FETCH_MS = 10_000;
const ID = /^claude-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const log = text => process.stderr.write(`[claude-agent] ${text}\n`);
// A model's ID without the context variant it selects (`[1m]`).
export const baseModel = id => id.replace(/\[[^\]]+\]$/, '');

// Whether this environment leaves Claude Code's list as it is: the catalog off, no traffic beyond what Claude Code needs, or
// an API other than Anthropic's.
export const catalogOff = (env = {}) => env.CLAUDE_CODE_MODEL_CATALOG === 'off'
  || /^(1|true|yes|on)$/i.test(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? '')
  || !!env.ANTHROPIC_BASE_URL && URL.parse(env.ANTHROPIC_BASE_URL)?.hostname !== 'api.anthropic.com';

// The first-party models of the catalog's body, in its order. A body without any is no catalog.
function catalogModels(body) {
  const rows = body?.surfaces?.cc?.model_selector_config?.[0]?.models;
  const models = (Array.isArray(rows) ? rows : []).filter(row => row && !row.disabled && Array.isArray(row.offered_on) && row.offered_on.includes('first_party')
    && typeof row.id === 'string' && row.id.length <= 80 && ID.test(row.id) && typeof row.name === 'string' && /^[^\p{Cc}]{1,60}$/u.test(row.name)
    && typeof row.runtime?.family === 'string')
    .map(({ id, name, runtime: { family, effort_levels: efforts }, min_claude_code_version: minVersion }) => ({ id, name, family,
      efforts: (Array.isArray(efforts) ? efforts : []).filter(effort => typeof effort === 'string' && /^[a-z]{1,16}$/.test(effort)),
      ...(typeof minVersion === 'string' && { minVersion }) }));
  if (!models.length) throw new Error('回答不是模型目录');
  return models;
}

// What is kept: `{ next, models }`, the models last had and when to ask again. One with a model not whole is none.
const whole = model => typeof model?.id === 'string' && typeof model.name === 'string' && typeof model.family === 'string' && Array.isArray(model.efforts);
function read(path) {
  try {
    const kept = JSON.parse(readFileSync(path, 'utf8'));
    if (Array.isArray(kept?.models) && kept.models.every(whole)) return kept;
  } catch { /* Nothing kept. */ }
  return { next: 0, models: [] };
}

// Asks, and keeps what came of it, whole: another session's process may read it meanwhile. A failure keeps what was had;
// one given up by `signal` is none, and nothing of it is kept.
async function refresh(path, fetcher, now, signal) {
  let models, wait = FRESH_MS;
  try {
    const response = await fetcher(ADDRESS, { signal: AbortSignal.any([AbortSignal.timeout(FETCH_MS), ...signal ? [signal] : []]) });
    if (!response.ok) throw new Error(`回答 ${response.status}`);
    models = catalogModels(await response.json());
  } catch (error) {
    if (signal?.aborted) return read(path).models;
    log(`取不到模型目录：${error.message}`);
    models = read(path).models; wait = RETRY_MS;
  }
  if (path) try {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ next: now() + wait, models })); renameSync(temporary, path);
  } catch (error) { log(`存不下模型目录：${error.message}`); }
  return models;
}

const storeOf = state => state && join(state, 'model-catalog.json');

// The catalog's models: as kept until it is time to ask again; then still as kept, asked behind; with none kept, awaited for
// `wait` at most. [] where there is none. `awaited`: the asking is waited for to its end instead.
export async function publicCatalog(state, { fetcher = fetch, now = Date.now, wait = WAIT_MS, awaited = false, signal } = {}) {
  const path = storeOf(state);
  const { next, models } = read(path);
  if (now() < next) return models;
  const asked = refresh(path, fetcher, now, signal);
  if (awaited) return asked;
  return models.length ? models : Promise.race([asked, delay(wait, models, { ref: false })]);
}

// For a process that holds on to what it made of the catalog (the lending catalog, friend-runtime.mjs): once told the models
// that was made of (`madeOf`), it looks then and each time the catalog is to be asked again, taking what another process has
// had since or asking itself, and calls `changed` for models other than those, once for each such list. `stop` ends it, a
// request under way included.
export function followCatalog(state, changed) {
  const stopped = new AbortController();
  let made, told, timer, looking;
  const look = async () => {
    clearTimeout(timer);
    const models = await publicCatalog(state, { awaited: true, signal: stopped.signal });
    if (stopped.signal.aborted) return;
    // What could not be kept is asked for again as a failure is.
    const due = read(storeOf(state)).next - Date.now();
    timer = setTimeout(follow, Math.min(due > 0 ? due : RETRY_MS, FRESH_MS));
    timer.unref?.();
    const found = JSON.stringify(models);
    if (models.length && found !== made && found !== told) { told = found; changed(); }
  };
  const follow = () => { looking ??= look().finally(() => { looking = undefined; }); };
  return {
    madeOf(models) { if (!stopped.signal.aborted) { made = JSON.stringify(models); follow(); } },
    stop() { stopped.abort(); clearTimeout(timer); return looking; },
  };
}

// Claude Code's `rows` (SDK ModelInfo) with the catalog's models after them, those of the families it lists that Claude Code
// `version` can run; the rows it has are named with their version (the default's row is left to claudeModels, which names it
// by the row of its model). Null where the list is the account's own, whole already: the default's model is then labelled
// with its version, as Claude Code's default list does not.
export function catalogRows(rows, catalog, version = '0') {
  const known = new Map(catalog.map(model => [model.id, model]));
  const resolved = row => baseModel(row.resolvedModel ?? row.value ?? '');
  const long = row => row.displayName?.match(/\s*\(1m context\)/i)?.[0] ?? '';
  const preferred = rows.find(row => row.value === 'default')?.resolvedModel;
  if (preferred && rows.some(row => row.value !== 'default' && resolved(row) === baseModel(preferred)
    && /\d/.test(row.displayName?.replace(long(row), '')))) return null;
  const families = new Set(rows.map(row => known.get(resolved(row))?.family).filter(Boolean));
  return [...rows.map(row => {
    const model = row.value !== 'default' && known.get(resolved(row));
    return model ? { ...row, displayName: model.name + long(row) } : row;
  }), ...catalog.filter(({ family, minVersion }) => families.has(family) && !(minVersion?.localeCompare(version, undefined, { numeric: true }) > 0))
    .map(({ id, name, efforts }) => ({ value: id, resolvedModel: id, displayName: name, supportedEffortLevels: efforts }))];
}
