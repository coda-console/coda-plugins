import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const common = { kind: 'coda/agent-sandbox@1', verified: true,
  status: { enabled: true, state: 'ready', checkedAt: new Date().toISOString() } };
const platform = process.platform + '/' + process.arch;
export const mcp = { ...common, provider: 'coda', key: 'mcp', id: 'builtin',
  spec: { implementation: 'mcp', interface: 'mcp-builtin', workspace: 'mcp-tools', isolation: 'app-sealed', platform, features: [] } };

export function candidate({ path, sha256 }) {
  const manifestPath = realpathSync(path), manifestDir = dirname(manifestPath);
  const binaries = Object.fromEntries(['nocturne', 'nocturne-lend'].map(name => [name, join(manifestDir, name)]));
  return { ...common, provider: 'nocturne', key: 'nocturne', id: 'external',
    spec: { implementation: 'nocturne', interface: 'lend@1', workspace: 'native-fs', isolation: 'vm', platform,
      features: ['workspace', 'transparent-stdio', 'credentials', 'credential-writeback', 'idle-snapshot', 'mcp-forward'],
      artifact: { manifest: basename(path), manifestSha256: sha256, version: 'test' } },
    resolved: { versionRoot: manifestDir, manifestDir, manifestPath, manifestSha256: sha256, binaries } };
}

// The trial mark in the record's features; the runner's `version` does not announce it.
export const mirrored = item => ({ ...item, spec: { ...item.spec, features: [...item.spec.features, 'engine-mirror'] } });

export function layerFixture(path, sha256) {
  return { CODA_AGENT_SANDBOX_CANDIDATES: JSON.stringify([mcp, candidate({ path, sha256 })]) };
}

export async function probe(host, candidates) {
  const kind = 'coda/agent-runtime@1';
  const [record] = await host.coda.list(kind);
  await host.contribute(kind, 'sandbox-catalog', { record: { kind, id: record.id }, candidates });
  return (await host.coda.list(kind))[0].spec;
}
