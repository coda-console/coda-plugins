// Only test processes preload this module. Substitute the release location, leaving all verification and execution intact.
import { registerHooks } from 'node:module';

export function layerFixture(path, sha256) {
  const url = new URL(import.meta.url);
  url.searchParams.set('path', path);
  url.searchParams.set('sha256', sha256);
  return { NODE_OPTIONS: `--import=${url}` };
}

const params = new URL(import.meta.url).searchParams;
if (params.has('path')) registerHooks({
  resolve(id, context, next) {
    const resolved = next(id, context);
    if (id !== './lend.mjs') return resolved;
    const source = `export * from ${JSON.stringify(resolved.url)};
      export const resolveLayer = () => (${JSON.stringify(Object.fromEntries(params))});`;
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  },
});
