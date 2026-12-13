// Optional siblings of the closed v1 isolatedRuntime offer. Validate each independently.
import { RUNTIME_CATALOG_FIELDS } from '@coda-console/protocol/protocol';
import { pointProblem } from '@coda-console/protocol/validate';

export function runtimeMetadata(spec) {
  const fields = {};
  for (const [name, schema] of Object.entries(RUNTIME_CATALOG_FIELDS)) {
    if (spec?.[name] && !pointProblem(schema, spec[name], name)) fields[name] = spec[name];
  }
  return fields;
}
