#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { harnessRegistration } from './resource-lib.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const artifacts = JSON.parse(readFileSync(join(root, 'artifacts.json'), 'utf8'));
const platform = `${process.platform}/${process.arch}`;
const item = artifacts.platforms?.[platform];
const empty = resources => console.log(JSON.stringify([{ key: 'nocturne', spec: { type: 'nocturne', title: 'Nocturne', resources } }]));
const featureValues = features => features.reduce((values, feature) => {
  const current = values.at(-1);
  const value = current ? `${current}、${feature}` : feature;
  if (current && value.length <= 80) values[values.length - 1] = value;
  else values.push(feature);
  return values;
}, []);
const noArtifact = () => empty([{ name: 'Nocturne', values: [{ value: '本平台没有 Nocturne 制品' }], buttons: [] }]);
if (!item) noArtifact();
else try {
  const pluginPackage = join(root, 'package.json');
  const resolve = createRequire(pluginPackage);
  const packageJson = resolve.resolve(`${item.package}/package.json`);
  const packageRoot = dirname(packageJson);
  const expected = JSON.parse(readFileSync(packageJson, 'utf8'));
  if (expected.version !== item.version) throw new Error('平台包版本与制品索引不一致');
  const releaseManifest = JSON.parse(readFileSync(join(packageRoot, 'manifest.json'), 'utf8'));
  const manifestSha256 = createHash('sha256').update(readFileSync(join(packageRoot, 'manifest.json'))).digest('hex');
  if (manifestSha256 !== item.manifestSha256) throw new Error('制品清单摘要不符');
  const runner = join(packageRoot, 'nocturne-lend');
  const version = JSON.parse(execFileSync(runner, ['version', '--json'], { encoding: 'utf8', timeout: 20_000 }));
  if (version.schema !== 'nocturne-lend-version@1' || !Array.isArray(version.protocols) || !Array.isArray(version.features)) throw new Error('无法查询 Nocturne 运行器版本');
  const harnesses = version.harnesses ?? version.harness ?? releaseManifest.harnesses;
  const harnessValue = harnessRegistration(harnesses);
  const features = featureValues(version.features).map((value, index) => ({ label: index === 0 ? '特性' : undefined, value }));
  empty([{ name: 'Nocturne', values: [
    { label: '平台包版本', value: expected.version },
    { label: '运行器版本', value: version.version ?? '未知' },
    { label: '协议', value: version.protocols.join('、') },
    ...features,
    { label: '制品核验', value: '已通过' },
    { label: 'harness 登记', value: harnessValue }
  ], buttons: [] }]);
} catch (error) {
  if (error?.code === 'MODULE_NOT_FOUND' || error?.code === 'ERR_MODULE_NOT_FOUND') {
    noArtifact();
    process.exit(0);
  }
  console.error(String(error.message).replace(/\s+/g, ' ').trim());
  process.exit(1);
}
