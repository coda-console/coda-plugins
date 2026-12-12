// Optional siblings of the closed v1 isolatedRuntime offer. Validate each independently.
import { pointProblem } from '@coda-console/protocol/validate';

const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const flag = { type: 'boolean' };
const label = { type: 'string', minLength: 1, maxLength: 200 };
const status = (...states) => object({ state: { enum: states }, reason: label }, ['state']);
const schemas = {
  capabilities: object({
    isolation: { enum: ['app-sealed', 'os-sandbox'] },
    mcpReload: { enum: ['dynamic', 'cold-reload', 'session-locked'] },
    systemPrompt: flag, modalities: object({ imageInput: flag, imageToolResult: flag }),
    residualMetaTools: { type: 'array', maxItems: 32, items: label },
  }),
  readiness: object({
    installed: flag, published: flag,
    credentials: status('ready', 'missing', 'error'),
    catalog: status('probing', 'ready', 'empty', 'error'),
  }),
};

export function runtimeMetadata(spec) {
  const fields = {};
  for (const [name, schema] of Object.entries(schemas)) {
    if (spec?.[name] && !pointProblem(schema, spec[name], name)) fields[name] = spec[name];
  }
  return fields;
}
