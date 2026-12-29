// 静态校验入口：缺 contributes 的清单、成了普通文件的 .coda/workflows 判失败，合法的最小插件通过。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { contributionProblem, SCHEMAS } from '@coda-console/protocol/validate';
import { coenabledProblems, COPIES, copyProblems, nocturneProblems, observeLockProblems, OBSERVE_LOCKS, platformPackage, platformProblems, pluginProblems } from '../scripts/check-plugins.mjs';
import { LOCK, packageId } from '../scripts/lib/observe-vm.mjs';
import { archiveProblems, NOCTURNE_PACKAGES, NOCTURNE_RELEASES } from '../scripts/lib/platform-package.mjs';
import { pluginDir } from './plugins/plugin.mjs';
import { generate } from '../plugins/nocturne/scripts/generate-artifacts.mjs';

const manifest = { name: '@coda-console/demo', id: 'demo', displayName: 'Demo', description: 'demo', version: '0.1.0', contributes: { protocolImplementations: ['coda/group@1'] } };

function plugin(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'check-plugins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); }
  return dir;
}

test('a valid minimal plugin passes', async t => {
  const dir = plugin(t, { 'package.json': JSON.stringify(manifest) });
  assert.deepEqual(await pluginProblems(dir, 'demo'), []);
});

test('a manifest without contributes fails', async t => {
  const { contributes, ...rest } = manifest;
  for (const body of [rest, { ...rest, contributes: {} }]) {
    const dir = plugin(t, { 'package.json': JSON.stringify(body) });
    assert.match((await pluginProblems(dir, 'demo'))[0], /contributes/);
  }
});

test('static instructions use the host length limit', async t => {
  for (const length of [200, 201]) {
    const instructions = '字'.repeat(length);
    const dir = plugin(t, { 'package.json': JSON.stringify({ ...manifest, contributes: { ...manifest.contributes, instructions } }) });
    const problems = await pluginProblems(dir, 'demo');
    if (length === 200) assert.deepEqual(problems, []);
    else assert.match(problems[0], /contributes\.instructions.*200/);
  }
});

test('.coda/workflows being a regular file fails', async t => {
  const dir = plugin(t, { 'package.json': JSON.stringify(manifest), '.coda/workflows': 'x' });
  const problems = await pluginProblems(dir, 'demo');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /\.coda\/workflows/);
});

test('a join trigger condition is checked with the workflow', async t => {
  const workflow = (join, script = '') => `<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:coda="https://coda.pub/schema/bpmn/1.0" xmlns:trigger="https://coda.pub/schema/trigger/1.0" id="run-definitions" targetNamespace="https://coda.pub/workflows/demo">
  <process id="run" isExecutable="true">
    <extensionElements><coda:join hook="check" ${join} /></extensionElements>
    <startEvent id="start" />
    <sequenceFlow id="to-test" sourceRef="start" targetRef="test" />
    <scriptTask id="test" scriptFormat="bash" ${script}><script>true</script></scriptTask>
    <sequenceFlow id="to-end" sourceRef="test" targetRef="end" />
    <endEvent id="end" />
  </process>
</definitions>`;
  const problems = text => pluginProblems(plugin(t, { 'package.json': JSON.stringify(manifest), '.coda/workflows/run.bpmn': text }), 'demo');
  assert.deepEqual(await problems(workflow('trigger:when="=event.repo = source.repo"')), []);
  for (const [text, expected] of [
    [workflow('trigger:when="=event.typo = source.repo"'), /event\.typo/],
    [workflow('trigger:when="=event.repo"'), /true 或 false/],
    [workflow('', 'trigger:when="=event.repo = source.repo"'), /coda:join/],
  ]) {
    const found = await problems(text);
    assert.equal(found.length, 1);
    assert.match(found[0], /^plugins\/demo\/\.coda\/workflows\/run\.bpmn：/);
    assert.match(found[0], expected);
    t.diagnostic(found[0]);
  }
});

test('every Agent plugin declares the API Level 21 modes the protocol accepts', async () => {
  const ids = ['antigravity', 'claude', 'codex', 'cursor', 'grok', 'kimi', 'opencode'];
  for (const id of ids) {
    const dir = pluginDir(id);
    assert.deepEqual(await pluginProblems(dir, id), []);
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    assert.equal(manifest.engines.coda >= 21, true, id);
    assert.equal(contributionProblem(SCHEMAS['agents.json'], manifest, 'agents', dir), null, id);
  }
});

test('only coenabled plugins must use distinct workflow and capability names', t => {
  const dir = plugin(t, {
    'a/.coda/workflows/run.bpmn': '', 'b/.coda/workflows/run.bpmn': '',
    'a/.coda/capabilities/check.bpmn': '', 'b/.coda/capabilities/check.bpmn': '',
    'a/.coda/workflows/build.bpmn': '', 'b/.coda/capabilities/build.bpmn': '',
    'c/.coda/workflows/other.bpmn': '', 'c/.coda/workflows/run.md': '',
  });
  assert.deepEqual(coenabledProblems(dir, [['a', 'c']]), []);
  assert.deepEqual(coenabledProblems(dir, [['a', 'b']]), [
    'plugins/a/.coda/workflows/run.bpmn 与 plugins/b/.coda/workflows/run.bpmn 共同启用时名称冲突',
    'plugins/a/.coda/workflows/build.bpmn 与 plugins/b/.coda/capabilities/build.bpmn 共同启用时名称冲突',
    'plugins/a/.coda/capabilities/check.bpmn 与 plugins/b/.coda/capabilities/check.bpmn 共同启用时名称冲突',
  ]);
});

test('composer and review can be enabled together', async () => {
  assert.deepEqual(coenabledProblems(), []);
  assert.deepEqual(await pluginProblems(pluginDir('review'), 'review'), []);
});

test('copies shared between plugins must stay identical', t => {
  const dir = plugin(t, { 'a/x.mjs': 'same', 'b/x.mjs': 'same', 'c/x.mjs': 'other' });
  assert.deepEqual(copyProblems(dir, [['a/x.mjs', 'b/x.mjs']]), []);
  assert.deepEqual(copyProblems(dir, [['a/x.mjs', 'c/x.mjs']]), ['plugins/a/x.mjs 与 plugins/c/x.mjs 须逐字相同，改一份要同步另一份']);
  assert.deepEqual(copyProblems(), []);
  assert.ok(COPIES.some(([source, copy]) => source === 'observe/producer/observe-producer.mjs' && copy === '../examples/observe-producer/lib/observe-producer.mjs'));
});

test('constructed acceptance and floating character code must stay identical in their respective plugins', t => {
  const dir = plugin(t, {
    'codex/agent/project-context.mjs': 'same', 'pi/agent/project-context.mjs': 'same', 'claude/agent/project-context.mjs': 'same',
    'antigravity/agent/lend.mjs': 'same', 'codex/agent/lend.mjs': 'same', 'claude/agent/lend.mjs': 'same',
    'antigravity/agent/lend-file.mjs': 'one', 'codex/agent/lend-file.mjs': 'two', 'claude/agent/lend-file.mjs': 'three',
    'desktop-pet/view/float.js': 'one', 'space-butler/view/float.js': 'two',
    'composer/scripts/details.mjs': '', 'review/scripts/details.mjs': '',
    'composer/scripts/constructed-acceptance.mjs': 'one',
    'review/scripts/constructed-acceptance.mjs': 'two',
    ...Object.fromEntries(['details', 'owner-decisions', 'delivery-baseline'].flatMap(name => ['composer', 'canon'].map(id => [`${id}/scripts/${name}.mjs`, '']))),
  });
  // 副本在 plugins/ 之外（examples/）的那条不在这个临时目录里。
  assert.deepEqual(copyProblems(dir, COPIES.filter(([, copy]) => !copy.startsWith('../'))), [
    'plugins/antigravity/agent/lend-file.mjs 与 plugins/codex/agent/lend-file.mjs 须逐字相同，改一份要同步另一份',
    'plugins/antigravity/agent/lend-file.mjs 与 plugins/claude/agent/lend-file.mjs 须逐字相同，改一份要同步另一份',
    'plugins/desktop-pet/view/float.js 与 plugins/space-butler/view/float.js 须逐字相同，改一份要同步另一份',
    'plugins/composer/scripts/constructed-acceptance.mjs 与 plugins/review/scripts/constructed-acceptance.mjs 须逐字相同，改一份要同步另一份',
  ]);
});

test('observe 的 VictoriaMetrics 平台子包按纯 npm 包校验：不要求 contributes，仓里三个都通过', () => {
  assert.equal(platformPackage('metrics'), undefined);
  const platforms = Object.keys(LOCK.platforms);
  for (const platform of platforms) {
    assert.equal(platformPackage(packageId(platform)).platform, platform);
    const dir = new URL(`../plugins/${packageId(platform)}`, import.meta.url).pathname;
    assert.deepEqual(platformProblems(dir, platformPackage(packageId(platform))), []);
  }
});

test('纯 npm 包自己的检查：名字、版本、os / cpu、files、contributes 或缺 README 都报', t => {
  const real = JSON.parse(readFileSync(new URL('../plugins/observe-vm-linux-x64/package.json', import.meta.url), 'utf8'));
  const problems = (over, files = { 'README.md': '# x' }) => platformProblems(plugin(t, { 'package.json': JSON.stringify({ ...real, ...over }), ...files }), platformPackage('observe-vm-linux-x64'));
  assert.deepEqual(problems({}), []);
  assert.match(problems({ name: '@coda-console/observe-vm-linux-arm64' })[0], /name 须为 @coda-console\/observe-vm-linux-x64/);
  assert.match(problems({ os: ['darwin'] })[0], /os 须为/);
  assert.match(problems({ cpu: ['arm64'] })[0], /cpu 须为/);
  assert.match(problems({ files: ['bin', 'LICENSE', 'README.md'] })[0], /files 须为/);
  assert.match(problems({ contributes: { configuration: {} } })[0], /不应有 contributes/);
  assert.match(problems({ scripts: { postinstall: 'curl x' } })[0], /不应有 scripts/);
  assert.match(problems({}, {})[0], /缺少说明文件/);
  // npm 版本是独立编号，与上游版本无关；只要是 x.y.z。
  for (const version of ['1.0.0', '1.0.1', '2.3.4']) assert.deepEqual(problems({ version }), []);
  for (const version of [LOCK.version.replace(/\d+$/, 'x'), '1.2', '1.0.0-1']) assert.match(problems({ version })[0], /version 须是 x\.y\.z/);
});

test('observe 的两份锁：仓里的钉版本、package-lock.json 与 npm-shrinkwrap.json 三个平台条目都核对通过', () => {
  assert.deepEqual(observeLockProblems(new URL('../plugins/observe', import.meta.url).pathname), []);
});

test('observe 的两份锁：钉得不精确、条目的任何一项不符或两份不一致都报', t => {
  const read = file => readFileSync(new URL(`../plugins/observe/${file}`, import.meta.url), 'utf8');
  const platform = 'linux-x64', key = `node_modules/@coda-console/observe-vm-${platform}`;
  // changes：对清单与两份锁（解析后的对象）各做一处修改，再写进临时目录。
  const problems = ({ manifest = () => {}, lock = () => {}, only } = {}) => {
    const files = { 'package.json': JSON.parse(read('package.json')) };
    for (const file of OBSERVE_LOCKS) files[file] = JSON.parse(read(file));
    manifest(files['package.json']);
    for (const file of OBSERVE_LOCKS) if (!only || only === file) lock(files[file]);
    return observeLockProblems(plugin(t, Object.fromEntries(Object.entries(files).map(([file, body]) => [file, JSON.stringify(body)]))));
  };
  assert.deepEqual(problems(), []);
  assert.match(problems({ manifest: m => { m.optionalDependencies[`@coda-console/observe-vm-${platform}`] = '^1.0.0'; } })[0], /钉成精确版本/);
  assert.match(problems({ manifest: m => { delete m.optionalDependencies[`@coda-console/observe-vm-${platform}`]; } })[0], /钉成精确版本/);
  assert.match(problems({ manifest: m => { m.optionalDependencies.left = '1.0.0'; } })[0], /只能是三个平台子包/);
  assert.match(problems({ manifest: m => { m.files = m.files.filter(file => file !== 'npm-shrinkwrap.json'); } })[0], /files 须含 npm-shrinkwrap\.json/);
  assert.match(problems({ manifest: m => { m.version = '9.9.9'; } })[0], /version 须与 package.json 的 9\.9\.9 一致/);
  for (const [field, value, expected] of [['version', '1.0.1', /version 须为钉住的 1\.0\.0/], ['resolved', 'https://example.test/x.tgz', /resolved 不是 registry/],
    ['integrity', 'sha1-abc', /integrity 须是 sha512/], ['optional', undefined, /optional: true/], ['os', ['darwin'], /os \/ cpu/], ['cpu', ['arm64'], /os \/ cpu/]]) {
    const found = problems({ lock: l => { if (value === undefined) delete l.packages[key][field]; else l.packages[key][field] = value; } });
    assert.match(found.join('\n'), expected, field);
  }
  assert.match(problems({ lock: l => { delete l.packages[key]; } }).join('\n'), /缺少 @coda-console\/observe-vm-linux-x64/);
  assert.match(problems({ lock: l => { l.packages['node_modules/left'] = { version: '1.0.0' }; } }).join('\n'), /多出条目 node_modules\/left/);
  // 只改了其中一份的摘要（格式仍合法）：两份不一致。
  const other = 'sha512-' + 'A'.repeat(86) + '==';
  assert.match(problems({ only: 'npm-shrinkwrap.json', lock: l => { l.packages[key].integrity = other; } }).join('\n'), /在 package-lock\.json 与 npm-shrinkwrap\.json 里不一致/);
});

test('Nocturne Linux x64 纯 npm 包核对平台、成员大小、权限与多余文件', () => {
  const pkg = platformPackage('nocturne-linux-x64'), dir = pluginDir(pkg.id);
  assert.equal(pkg.platform, 'linux-x64');
  assert.deepEqual(platformProblems(dir, pkg), []);
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json')));
  const files = [
    ...Object.entries(NOCTURNE_RELEASES[pkg.id].files).map(([path, { bytes, mode }]) => ({ path, size: bytes, mode: Number.parseInt(mode, 8) })),
    { path: 'package.json' }, { path: 'README.md' }, { path: 'LICENSE' },
  ];
  assert.deepEqual(archiveProblems(pkg, manifest, files), []);
  for (const file of files.filter(file => pkg.assets.includes(file.path))) {
    const changed = files.map(item => item === file ? { ...item, size: 0, mode: 0 } : item);
    assert.deepEqual(archiveProblems(pkg, manifest, changed), [`${file.path} 大小不符`, `${file.path} 权限不符`]);
  }
  assert.deepEqual(archiveProblems(pkg, manifest, [...files, { path: 'release.json' }]), ['包内有多余文件 release.json']);
});

test('Nocturne 平台包可先升版，主包改钉后生成的摘要须与当前发布清单一致', t => {
  const read = file => JSON.parse(readFileSync(join(pluginDir('nocturne'), file)));
  const manifest = read('package.json'), lock = read('package-lock.json');
  const root = join(plugin(t, {}), 'nocturne');
  mkdirSync(root);
  const write = (file, body) => writeFileSync(join(root, file), JSON.stringify(body));
  lock.packages[''].optionalDependencies = manifest.optionalDependencies;
  const pin = (id, name, version) => {
    manifest.optionalDependencies[name] = version;
    const entry = lock.packages[`node_modules/${name}`];
    entry.version = version;
    entry.resolved = `https://registry.npmjs.org/${name}/-/${id}-${version}.tgz`;
    entry.integrity = 'sha512-' + 'A'.repeat(86) + '==';
  };
  const save = () => {
    write('package.json', manifest);
    write('package-lock.json', lock);
    write('npm-shrinkwrap.json', lock);
  };
  for (const { id, name } of NOCTURNE_PACKAGES) {
    mkdirSync(join(root, '..', id));
    write(`../${id}/release.json`, NOCTURNE_RELEASES[id]);
    pin(id, name, JSON.parse(readFileSync(join(pluginDir(id), 'package.json'))).version);
  }
  save();
  const artifacts = generate({ root });
  assert.deepEqual(nocturneProblems(root), []);
  const linux = artifacts.platforms['linux/x64'];
  linux.manifestSha256 = 'a'.repeat(64);
  write('artifacts.json', artifacts);
  assert.match(nocturneProblems(root).join('\n'), /制品摘要/);

  const future = linux.version.replace(/\d+$/, patch => String(Number(patch) + 1));
  pin('nocturne-linux-x64', linux.package, future);
  save();
  generate({ root });
  assert.match(nocturneProblems(root).join('\n'), /高于平台包当前版本/);

  linux.version = '2.0.0';
  pin('nocturne-linux-x64', linux.package, linux.version);
  save();
  write('artifacts.json', artifacts);
  assert.deepEqual(nocturneProblems(root), []);
  writeFileSync(join(root, 'npm-shrinkwrap.json'), JSON.stringify(lock) + '\n');
  assert.match(nocturneProblems(root).join('\n'), /逐字节一致/);
  const entry = lock.packages[`node_modules/${linux.package}`];
  for (const [field, invalid] of [['integrity', 'sha512-abc=='], ['resolved', 'https://example.org/package.tgz']]) {
    const original = entry[field];
    entry[field] = invalid;
    save();
    assert.match(nocturneProblems(root).join('\n'), /平台条目/, field);
    entry[field] = original;
  }
});

test('Nocturne 模块须随启动维护双协议，平台包精确钉版且与发布清单一致', t => {
  assert.deepEqual(nocturneProblems(), []);
  const check = (edit, file = 'package.json') => {
    const files = {};
    for (const name of ['package.json', 'artifacts.json', 'package-lock.json', 'npm-shrinkwrap.json']) {
      const body = JSON.parse(readFileSync(join(pluginDir('nocturne'), name)));
      if (name === file) edit(body);
      files[name] = JSON.stringify(body);
    }
    return nocturneProblems(plugin(t, files)).join('\n');
  };
  assert.equal(check(() => {}), '');
  assert.match(check(m => delete m.main), /main.mjs/);
  assert.match(check(m => delete m.activationEvents), /启动/);
  assert.match(check(m => m.engines.coda = 95), /96/);
  for (const kind of ['coda/resource@1', 'coda/agent-sandbox@1'])
    assert.ok(check(m => m.contributes.protocolImplementations = [kind]).includes('缺少 coda/'));
  for (const file of ['main.mjs', 'npm-shrinkwrap.json'])
    assert.ok(check(m => m.files = m.files.filter(name => name !== file)).includes(file));
  for (const field of ['records', 'commands', 'protocols', 'resolve', 'friendCapabilities'])
    assert.match(check(m => m.contributes[field] = []), /不允许/);
  assert.match(check(m => m.contributes.configuration = { properties: {} }), /不得声明 contributes\.configuration/);
  assert.match(check(m => m.dependencies = {}), /不允许/);
  assert.match(check(m => m.optionalDependencies.extra = '1.0.0'), /只能是/);
  assert.match(check(a => a.schema = 'invalid', 'artifacts.json'), /schema/);
  assert.match(check(a => a.platforms.extra = {}, 'artifacts.json'), /artifacts\.json/);
  for (const { name, platform } of NOCTURNE_PACKAGES) {
    assert.match(check(m => delete m.optionalDependencies[name]), /未精确/);
    assert.match(check(m => m.optionalDependencies[name] = '^2.0.0'), /未精确/);
    const key = platform.replace('-', '/');
    for (const field of ['package', 'version', 'manifestSha256'])
      assert.match(check(a => a.platforms[key][field] = 'invalid', 'artifacts.json'), /artifacts\.json/);
    for (const file of ['package-lock.json', 'npm-shrinkwrap.json']) {
      assert.match(check(l => delete l.packages[`node_modules/${name}`], file), /平台条目/);
      for (const field of ['version', 'resolved', 'integrity', 'optional', 'os', 'cpu'])
        assert.ok(check(l => delete l.packages[`node_modules/${name}`][field], file).includes(file), field);
    }
  }
  for (const file of ['package-lock.json', 'npm-shrinkwrap.json']) {
    assert.match(check(l => l.version = '1.0.2', file), /根条目/);
    assert.match(check(l => l.packages[''].version = '1.0.2', file), /根条目/);
    assert.match(check(l => delete l.packages[''].optionalDependencies, file), /根条目/);
  }
});
