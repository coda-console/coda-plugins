import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pluginDir } from '../plugin.mjs';
import { resourceRecords } from '../../helpers/resources.mjs';
import { harnessRegistration } from '../../../plugins/nocturne/scripts/resource-lib.mjs';

function fixture(t, { artifact = true, harnesses } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nocturne-resource-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(pluginDir('nocturne'), dir, { recursive: true });
  if (!artifact) {
    writeFileSync(join(dir, 'artifacts.json'), JSON.stringify({ schema: 'nocturne-artifacts@1', platforms: {} }));
    return dir;
  }
  const packageName = `@coda-console/nocturne-${process.platform}-${process.arch}`;
  const packageRoot = join(dir, 'node_modules', ...packageName.split('/'));
  mkdirSync(packageRoot, { recursive: true });
  const manifest = { harnesses };
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: packageName, version: '2.0.1' }));
  writeFileSync(join(packageRoot, 'manifest.json'), JSON.stringify(manifest));
  const version = { schema: 'nocturne-lend-version@1', version: '2.0.1', protocols: ['lend@1'], features: [
    'credentials', 'credential-writeback', 'idle-snapshot', 'workspace', 'transparent-stdio', 'project-root', 'mcp-forward'
  ] };
  writeFileSync(join(packageRoot, 'nocturne-lend'), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ ...version, ...(harnesses === undefined ? {} : { harnesses }) })}'\n`, { mode: 0o755 });
  const manifestSha256 = createHash('sha256').update(readFileSync(join(packageRoot, 'manifest.json'))).digest('hex');
  writeFileSync(join(dir, 'artifacts.json'), JSON.stringify({ schema: 'nocturne-artifacts@1', platforms: {
    [`${process.platform}/${process.arch}`]: { package: packageName, version: '2.0.1', manifestSha256 }
  }}));
  return dir;
}

test('Nocturne resource reports unknown when harness registration is absent', () => {
  assert.equal(harnessRegistration(undefined), '未知');
  assert.equal(harnessRegistration({}), '未知');
});

test('Nocturne resource renders harness registration read from the release data', () => {
  assert.equal(harnessRegistration({ antigravity: true, claude: false }), 'antigravity：已登记、claude：未登记');
});

test('Nocturne resource with an artifact conforms to the resource protocol', async t => {
  const [record] = await resourceRecords(fixture(t, { harnesses: { antigravity: true, claude: false } }));
  assert.deepEqual(record.spec.resources[0].values.map(({ label, value }) => [label, value]), [
    ['平台包版本', '2.0.1'], ['运行器版本', '2.0.1'], ['协议', 'lend@1'],
    ['特性', 'credentials、credential-writeback、idle-snapshot、workspace、transparent-stdio'],
    [undefined, 'project-root、mcp-forward'], ['制品核验', '已通过'],
    ['harness 登记', 'antigravity：已登记、claude：未登记']
  ]);
});

test('Nocturne resource reports when this platform has no artifact', async t => {
  const [record] = await resourceRecords(fixture(t, { artifact: false }));
  assert.deepEqual(record.spec.resources, [{ name: 'Nocturne', values: [{ value: '本平台没有 Nocturne 制品' }], buttons: [] }]);
});

test('Nocturne resource leaves harness registration unknown when release data cannot provide it', async t => {
  const [record] = await resourceRecords(fixture(t));
  assert.equal(record.spec.resources[0].values.at(-1).value, '未知');
});
