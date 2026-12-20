#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PLATFORM = '@coda-console/nocturne-darwin-arm64';
export function generate({ root = ROOT, write = writeFileSync } = {}) {
  const plugin = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const release = JSON.parse(readFileSync(join(root, '..', 'nocturne-darwin-arm64', 'release.json'), 'utf8'));
  const version = plugin.optionalDependencies?.[PLATFORM];
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error(`${PLATFORM} 必须钉精确版本`);
  const manifestSha256 = release.files?.['manifest.json']?.sha256;
  if (!/^[0-9a-f]{64}$/.test(manifestSha256 ?? '')) throw new Error('release.json 缺少 manifest.json SHA-256');
  const artifacts = { schema: 'nocturne-artifacts@1', platforms: { 'darwin/arm64': { package: PLATFORM, version, manifestSha256 } } };
  write(join(root, 'artifacts.json'), `${JSON.stringify(artifacts, null, 2)}\n`);
  return artifacts;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) generate();
