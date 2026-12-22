import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import sandbox from '@coda-console/protocol/schemas/protocol/v1/agent-sandbox.json' with { type: 'json' };
import resource from '@coda-console/protocol/schemas/protocol/v1/resource.json' with { type: 'json' };
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';

const darwin = 'darwin/arm64', linux = 'linux/x64', pkg = '@coda-console/nocturne-darwin-arm64';
const digest = data => createHash('sha256').update(data).digest('hex');
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const act = { action: 'recheck', args: {} };

const initCheck = (setupRequirements, reasonCode) => ({ schema: 'nocturne-lend-init-check@1', setupRequirements, reasonCode });
const optional = { item: 'hidepid', state: 'missing' };
const enable = value => ({ 'nocturne.linuxEnabled': value });
const complete = initCheck([{ item: 'dedicated-uid', state: 'present' }, optional]);

// 在不同 CI 机器上都走一遍正式开放平台和未开放平台的启动默认值。
async function load(platform) {
  const { platform: os, arch } = process;
  const set = (platform, arch) => Object.defineProperties(process, { platform: { value: platform }, arch: { value: arch } });
  try {
    set(...platform.split('/'));
    return await import(`../../../plugins/nocturne/main.mjs?platform=${platform}`);
  } finally { set(os, arch); }
}

function fixture(t, { platform = darwin, version, command, release, init = complete, initCommand, unsupported = false, settings } = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'nocturne-resource-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const name = platform === linux ? '@coda-console/nocturne-linux-x64' : pkg;
  const packageVersion = platform === linux ? '2.0.1' : '2.0.2';
  const checkFile = join(temp, 'init.json');
  write(checkFile, init);
  const root = join(temp, 'plugin'), dir = join(root, 'node_modules', name), log = join(temp, 'calls');
  const protectedRoot = join(temp, 'protected');
  mkdirSync(dir, { recursive: true });
  write(join(root, 'package.json'), { name: '@coda-console/nocturne' });
  write(join(dir, 'package.json'), { name, version: packageVersion });
  const output = { schema: 'nocturne-lend-version@1', version: '911e471', protocols: ['lend@1'], features: ['workspace'], ...version };
  const files = ['nocturne-lend', 'nocturne'].map(name => {
    const body = name === 'nocturne' ? 'exit 1' : command ?? `case "$*" in
      "init --check --json") ${initCommand ?? `cat "${checkFile}"`} ;;
      "version --json") printf '%s\\n' '${JSON.stringify(output)}' ;;
      *) exit 1 ;;
    esac`;
    // 平台包和受保护目录里是同一份程序，按所在目录分清调用的是哪一份。
    const data = `#!/bin/sh\ncase "$0" in "${protectedRoot}"/*) echo "protected/${name} $*";; *) echo "${name} $*";; esac >> "${log}"\n${body}\n`;
    writeFileSync(join(dir, name), data, { mode: 0o755 });
    return { name, path: name, size: Buffer.byteLength(data), sha256: digest(data) };
  });
  const manifest = { schema: 'nocturne-release@1', artifacts: files, harnesses: { antigravity: true, claude: false } };
  release?.(manifest);
  write(join(dir, 'manifest.json'), manifest);
  // cpSync 新建目录按 umask，可能组可写。
  cpSync(dir, protectedRoot, { recursive: true });
  chmodSync(protectedRoot, 0o755);
  chmodSync(join(protectedRoot, 'manifest.json'), 0o644);
  const item = { package: name, version: packageVersion, manifestSha256: digest(readFileSync(join(dir, 'manifest.json'))) };
  write(join(root, 'artifacts.json'), { schema: 'nocturne-artifacts@1', platforms: unsupported ? {} : { [platform]: item } });
  const host = createMockCoda({ plugin: { id: 'nocturne', path: root }, protocols: [sandbox, resource], settings });
  t.after(() => host.close());
  const get = async kind => {
    const entries = await host.coda.list(kind);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].key, 'nocturne');
    return entries[0];
  };
  return {
    host, root, dir, log, temp, item, checkFile, protectedRoot,
    start: async () => {
      const plugin = await load(platform);
      t.after(() => plugin.deactivate());
      await plugin.activate(host.coda, { protectedRoot });
    },
    sandbox: () => get(sandbox.name), resource: () => get(resource.name),
    async call(protocol, input, caller) {
      const { id } = await get(protocol.name);
      return host.call({ kind: protocol.name, id }, protocol === sandbox ? 'recheck' : 'act', input, { caller });
    },
  };
}

test('首次激活在 darwin/arm64 默认放行，按双协议写入沙箱与资源', async t => {
  const f = fixture(t);
  await f.start();
  const { spec, status } = await f.sandbox();
  assert.deepEqual(spec, {
    implementation: 'nocturne', interface: 'lend@1', isolation: 'vm', workspace: 'native-fs', platform: darwin,
    features: ['workspace'], artifact: { ...f.item, manifest: `node_modules/${pkg}/manifest.json` },
  });
  assert.deepEqual(status, { enabled: true, state: 'ready', checkedAt: new Date(status.checkedAt).toISOString() });
  assert.deepEqual((await f.resource()).spec, {
    type: 'nocturne', title: 'Nocturne', resources: [{
      name: 'Nocturne', buttons: [{ label: '重新检查', action: 'recheck' }],
      values: [
        { label: '平台包版本', value: '2.0.2' }, { label: '运行器版本', value: '911e471' },
        { label: '协议', value: 'lend@1' }, { label: '特性', value: 'workspace' },
        { label: '制品核验', value: '已通过' }, { label: 'harness 登记', value: 'antigravity：已登记、claude：未登记' },
        { label: '沙箱状态', value: '已就绪' },
      ],
    }],
  });
  assert.equal(readFileSync(f.log, 'utf8'), 'nocturne-lend version --json\n');
});

test('Linux 默认不放行，兼容 files，特性过滤去重后最多 64 个', async t => {
  const names = Array.from({ length: 65 }, (_, i) => 'feature-' + i);
  const f = fixture(t, {
    platform: 'linux/x64', version: { features: ['Bad', '', 'a'.repeat(65), 3, 'feature-0', ...names] },
    release(m) { m.files = m.artifacts; delete m.artifacts; delete m.harnesses; },
  });
  await f.start();
  const { spec, status } = await f.sandbox();
  assert.equal(status.enabled, false);
  assert.equal(status.reasonCode, 'not-enabled');
  assert.equal(spec.isolation, 'process-sandbox');
  assert.deepEqual(spec.features, names.slice(0, 64));
  assert.equal((await f.resource()).spec.resources[0].values.at(-2).value, '未知');
});

test('Linux 初始化冲突优先于默认未放行，复检保持设置值和可选项', async t => {
  const setupRequirements = [
    optional, { item: 'dedicated-uid', state: 'missing' }, { item: 'cgroup-v2-delegation', state: 'conflict' },
    ...['apparmor-profile', 'fuse', 'service-unit'].map(item => ({ item, state: 'present' })),
  ];
  const f = fixture(t, { platform: linux, init: initCheck(setupRequirements, 'not-enabled') });
  await f.start();
  const { status } = await f.sandbox();
  assert.equal(status.enabled, false);
  assert.equal(status.state, 'needs-setup');
  assert.equal(status.reasonCode, 'limits-unavailable');
  assert.match(status.message, /冲突/);
  assert.deepEqual(status.setupRequirements, setupRequirements);
  const [main, card] = (await f.resource()).spec.resources;
  assert.equal(main.name, 'Nocturne');
  assert.equal(card.name, '系统初始化');
  assert.deepEqual(card.buttons, [{ label: '重新检查', action: 'recheck' }]);
  assert.match(card.values[0].label, /hidepid.*可选/);
  assert.deepEqual(card.values.slice(0, -1).map(row => row.value), ['缺失', '缺失', '冲突', '已就绪', '已就绪', '已就绪']);
  assert.match(card.values.at(-1).value, /本机管理员.*sudo nocturne-lend init.*重新检查/);

  write(f.checkFile, complete);
  for (const enabled of [false, true]) {
    await f.host.setSettings(enable(enabled));
    await f.host.settled();
    const result = await f.call(sandbox);
    assert.deepEqual(result, (await f.sandbox()).status);
    assert.deepEqual(result, {
      enabled, checkedAt: result.checkedAt, state: enabled ? 'ready' : 'unavailable',
      setupRequirements: complete.setupRequirements,
      ...(!enabled && { reasonCode: 'not-enabled', message: '本机尚未放行' }),
    });
    assert.equal((await f.resource()).spec.resources[1].values.length, 2);
  }
  assert.equal(readFileSync(f.log, 'utf8'), 'nocturne-lend version --json\nprotected/nocturne-lend init --check --json\n'.repeat(5));
});

test('Linux 必需项冲突优先于缺失，hidepid 冲突不阻塞', async t => {
  const missing = { item: 'dedicated-uid', state: 'missing' };
  const hidepid = { item: 'hidepid', state: 'conflict' };
  const f = fixture(t, { platform: linux, init: initCheck([missing, { item: 'apparmor-profile', state: 'conflict' }]) });
  await f.start();
  const { status } = await f.sandbox();
  assert.equal(status.message, '本机系统初始化配置冲突');
  assert.equal(status.reasonCode, 'sandbox-unavailable');

  write(f.checkFile, initCheck([hidepid, missing]));
  const result = await f.call(sandbox);
  assert.equal(result.message, '本机缺少系统初始化配置');
  assert.equal(result.reasonCode, 'identity-unavailable');

  write(f.checkFile, initCheck([hidepid]));
  assert.equal((await f.call(sandbox)).reasonCode, 'not-enabled');
});

test('Linux 已放行仍报告冲突，优先用合法原因码，否则按阻塞项映射', async t => {
  const f = fixture(t, { platform: linux, settings: enable(true) });
  await f.start();
  for (const [item, expected, reason = 'unknown'] of [
    ['fuse', 'userns-unavailable', 'userns-unavailable'], ['fuse', 'fuse-unavailable'],
    ['cgroup-v2-delegation', 'limits-unavailable'], ['apparmor-profile', 'sandbox-unavailable'],
    ['service-unit', 'sandbox-unavailable'],
  ]) {
    write(f.checkFile, initCheck([{ item, state: 'conflict' }], reason));
    const status = await f.call(sandbox);
    assert.equal(status.state, 'needs-setup');
    assert.equal(status.enabled, true);
    assert.equal(status.reasonCode, expected);
    assert.match(status.message, /冲突/);
  }
});

for (const [label, options, expected = 'probe-failed'] of [
  ['退出 66', { initCommand: 'exit 66' }, 'platform-unsupported'],
  ['退出 70', { initCommand: 'exit 70' }],
  ['非法 JSON', { initCommand: 'echo private-detail' }],
  ['错误 schema', { init: { ...complete, schema: 'other' } }],
  ['空列表', { init: initCheck([]) }],
  ['非数组', { init: initCheck(optional) }],
  ['重复项', { init: initCheck([optional, optional]) }],
  ['未知项', { init: initCheck([{ ...optional, item: 'other' }]) }],
  ['未知状态', { init: initCheck([{ ...optional, state: 'other' }]) }],
  ['额外属性', { init: initCheck([{ ...optional, detail: 'private-detail' }]) }],
]) test(`Linux 预检${label}：硬失败优先于未放行`, async t => {
  const f = fixture(t, { platform: linux, ...options });
  await f.start();
  const { status } = await f.sandbox();
  assert.equal(status.enabled, false);
  assert.equal(status.state, 'unavailable');
  assert.equal(status.reasonCode, expected);
  assert.doesNotMatch(status.message, /private-detail/);
  assert.ok(!('setupRequirements' in status));
  assert.equal((await f.resource()).spec.resources.length, 1);
});

test('Linux 放行只由本机设置决定，随改随刷新，不沿用记录里的旧放行位', async t => {
  const f = fixture(t, { platform: linux });
  await f.start();
  const { id, status: { enabled, reasonCode } } = await f.sandbox();
  assert.deepEqual({ enabled, reasonCode }, { enabled: false, reasonCode: 'not-enabled' });
  assert.equal(readFileSync(f.log, 'utf8'), 'nocturne-lend version --json\nprotected/nocturne-lend init --check --json\n');
  for (const value of [true, false, 'true']) {
    await f.host.setSettings(enable(value));
    await f.host.settled();
    const { status } = await f.sandbox();
    const expected = value === true ? { enabled: true, state: 'ready' } : { enabled: false, state: 'unavailable', reasonCode: 'not-enabled' };
    assert.deepEqual({ enabled: status.enabled, state: status.state, ...(status.reasonCode && { reasonCode: status.reasonCode }) }, expected);
    f.host.amend(sandbox.name, id, (_, record) => { record.status.enabled = value !== true; });
    assert.equal((await f.call(sandbox)).enabled, value === true);
  }
});

test('激活期间改动设置排在首轮之后生效，停用或再次激活后旧订阅不再触发', async t => {
  const f = fixture(t, { platform: linux });
  const { put } = f.host.coda;
  let changing;
  f.host.coda.put = async (ref, value) => {
    changing ??= f.host.setSettings(enable(true));
    return put(ref, value);
  };
  await f.start();
  await changing;
  await f.host.settled();
  assert.equal((await f.sandbox()).status.state, 'ready');

  const calls = readFileSync(f.log, 'utf8');
  await fixture(t, { platform: linux }).start();
  await f.host.setSettings(enable(false));
  await f.host.settled();
  assert.equal(readFileSync(f.log, 'utf8'), calls);

  const g = fixture(t, { platform: linux });
  await g.start();
  (await load(linux)).deactivate();
  await g.host.setSettings(enable(true));
  await g.host.settled();
  assert.equal((await g.sandbox()).status.enabled, false);
});

// 预检程序旁有 .hold 文件时一直挂起。
const held = { platform: linux, initCommand: 'while [ -e "$0.hold" ]; do sleep 0.02; done; cat "${0%/*}/../init.json"' };
const probing = async (f, count) => {
  while (!existsSync(f.log) || readFileSync(f.log, 'utf8').split('init --check').length <= count) await sleep(10);
};

test('探测挂起期间改动设置，立即按最近结果更新两条记录，探测完成后仍以最新设置为准', async t => {
  const f = fixture(t, { ...held, settings: enable(true) }), hold = join(f.protectedRoot, 'nocturne-lend.hold');
  await f.start();
  const { checkedAt } = (await f.sandbox()).status;
  writeFileSync(hold, '');
  const pending = f.call(sandbox);
  await probing(f, 2);
  for (const enabled of [false, true, false]) {
    await f.host.setSettings(enable(enabled));
    const { status } = await f.sandbox();
    assert.deepEqual([status.enabled, status.state, status.checkedAt], [enabled, enabled ? 'ready' : 'unavailable', checkedAt]);
    assert.equal((await f.resource()).spec.resources[0].values.at(-1).value, enabled ? '已就绪' : '本机尚未放行');
  }
  assert.equal(readFileSync(f.log, 'utf8').split('init --check').length, 3);
  rmSync(hold);
  assert.equal((await pending).enabled, false);
  await f.host.settled();
  assert.equal((await f.sandbox()).status.reasonCode, 'not-enabled');
});

test('首次探测挂起期间改动设置，首次写回即用最新值', async t => {
  const f = fixture(t, held), hold = join(f.protectedRoot, 'nocturne-lend.hold'), { put } = f.host.coda, written = [];
  f.host.coda.put = async (ref, value) => {
    if (ref.kind === sandbox.name) written.push(value.status.enabled);
    return put(ref, value);
  };
  writeFileSync(hold, '');
  const started = f.start();
  await probing(f, 1);
  await f.host.setSettings(enable(true));
  assert.deepEqual(written, []);
  rmSync(hold);
  await started;
  await f.host.settled();
  assert.deepEqual(written, [true, true]);
});

const swap = path => { renameSync(path, path + '.real'); symlinkSync(path + '.real', path); };
const inside = (name, change) => f => change(join(f.protectedRoot, name));
const missing = ['needs-setup', 'sandbox-unavailable', /尚未在 \/usr\/lib\/coda\/nocturne 安装/];
const outdated = ['needs-setup', 'sandbox-unavailable', /版本与当前插件不一致/];
const unsafe = ['unavailable', 'artifact-invalid', /权限或类型无效/];
const corrupt = ['unavailable', 'artifact-invalid', /制品校验失败/];
for (const [label, change, [state, reasonCode, message]] of [
  ['目录缺失', inside('', path => rmSync(path, { recursive: true })), missing],
  ...['manifest.json', 'nocturne', 'nocturne-lend'].map(name => [`缺少 ${name}`, inside(name, path => rmSync(path)), missing]),
  ['清单是旧版', inside('manifest.json', path => writeFileSync(path, ' ', { flag: 'a' })), outdated],
  ['目录是符号链接', inside('', swap), unsafe],
  ...['manifest.json', 'nocturne', 'nocturne-lend'].map(name => [`${name} 是符号链接`, inside(name, swap), unsafe]),
  ['目录位置是普通文件', inside('', path => { rmSync(path, { recursive: true }); writeFileSync(path, ''); }), unsafe],
  ['清单位置是目录', inside('manifest.json', path => { rmSync(path); mkdirSync(path); }), unsafe],
  ['目录组可写', inside('', path => chmodSync(path, 0o775)), unsafe],
  ['清单其他用户可写', inside('manifest.json', path => chmodSync(path, 0o646)), unsafe],
  ['nocturne-lend 组可写', inside('nocturne-lend', path => chmodSync(path, 0o775)), unsafe],
  ['nocturne 不可执行', inside('nocturne', path => chmodSync(path, 0o644)), unsafe],
  ...['nocturne', 'nocturne-lend'].map(name => [`${name} 大小被改`, inside(name, path => writeFileSync(path, '\n', { flag: 'a' })), corrupt]),
  ['nocturne-lend 等长篡改', inside('nocturne-lend', path => writeFileSync(path, readFileSync(path, 'utf8').replace('exit 1', 'exit 0'))), corrupt],
]) test(`Linux 受保护目录${label}：不执行其中程序，放行与否状态一致`, async t => {
  const f = fixture(t, { platform: linux });
  change(f);
  await f.start();
  for (const enabled of [false, true]) {
    await f.host.setSettings(enable(enabled));
    await f.host.settled();
    const { spec, status } = await f.sandbox();
    assert.deepEqual([status.enabled, status.state, status.reasonCode], [enabled, state, reasonCode]);
    assert.match(status.message, message);
    assert.equal(spec.artifact.manifestSha256, f.item.manifestSha256);
  }
  assert.equal(readFileSync(f.log, 'utf8'), 'nocturne-lend version --json\n'.repeat(3));
});

test('两种重新检查都读取并保留已有放行位，同步更新资源页', async t => {
  const f = fixture(t);
  await f.start();
  const { id } = await f.sandbox();
  for (const protocol of [sandbox, resource]) {
    for (const enabled of [false, true]) {
      f.host.amend(sandbox.name, id, (_, record) => { record.status.enabled = enabled; });
      const result = protocol === sandbox ? await f.call(sandbox) : await f.call(resource, act, { machine: TEST_OWNER });
      const { status } = await f.sandbox();
      assert.deepEqual(result, protocol === sandbox ? status : {});
      assert.deepEqual(status, {
        enabled, checkedAt: status.checkedAt, state: enabled ? 'ready' : 'unavailable',
        ...(!enabled && { reasonCode: 'not-enabled', message: '本机尚未放行' }),
      });
      assert.equal((await f.resource()).spec.resources[0].values.at(-1).value, enabled ? '已就绪' : '本机尚未放行');
    }
  }
  assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 5);
});

test('资源操作拒绝其他目标、非法动作和非本机调用', async t => {
  const f = fixture(t);
  await f.start();
  await assert.rejects(f.host.call({ kind: resource.name, id: 'other' }, 'act', act), /无效/);
  await assert.rejects(f.call(resource, { ...act, action: 'other' }), /无效/);
  for (const caller of [{ local: false }, { device: 'other' }, { machine: 'other' }])
    await assert.rejects(f.call(resource, act, caller), /本机/);
  assert.equal(readFileSync(f.log, 'utf8'), 'nocturne-lend version --json\n');
});

test('并发操作等上轮两条记录写完才重新探测', async t => {
  const f = fixture(t);
  await f.start();
  const { put } = f.host.coda, writes = [];
  f.host.coda.put = async (ref, value) => {
    writes.push(ref.kind);
    if (writes.length === 1) {
      // 第一次写沙箱期间撤走制品，第二次刷新须看到新状态。
      renameSync(join(f.dir, 'nocturne'), join(f.temp, 'removed'));
    }
    return put(ref, value);
  };
  const [first, second] = await Promise.all([f.call(sandbox), f.call(resource, act)]);
  assert.equal(first.state, 'ready');
  assert.deepEqual(second, {});
  assert.deepEqual(writes, [sandbox.name, resource.name, sandbox.name, resource.name]);
  assert.equal((await f.sandbox()).status.reasonCode, 'artifact-invalid');
  assert.equal((await f.resource()).spec.resources[0].values.at(-1).value, 'Nocturne 制品校验失败');
  assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 2);
});

function escape(f, path) {
  const outside = join(f.temp, 'plugin-outside');
  renameSync(path, outside);
  symlinkSync(outside, path);
}

for (const [label, options, change, reason = 'artifact-invalid'] of [
  ['平台未支持', { unsupported: true }, null, 'platform-unsupported'],
  ['未安装平台包', {}, f => rmSync(f.dir, { recursive: true }), 'artifact-missing'],
  ['包版本不符', {}, f => write(join(f.dir, 'package.json'), { version: '2.0.1' })],
  ['清单摘要不符', {}, f => writeFileSync(join(f.dir, 'manifest.json'), ' ', { flag: 'a' })],
  ['清单 schema 不符', { release: m => m.schema = 'other' }],
  ['同时提供两份列表', { release: m => m.files = m.artifacts }],
  ['额外文件未通过核验', { release: m => m.artifacts.push({ name: 'extra', size: 1, sha256: '0'.repeat(64) }) }],
  ['文件重名', { release: m => m.artifacts.push(m.artifacts[0]) }],
  ['缺少 nocturne', { release: m => m.artifacts.pop() }],
  ['文件大小不符', { release: m => m.artifacts[0].size++ }],
  ['运行器摘要不符', { release: m => m.artifacts[0].sha256 = '0'.repeat(64) }],
  ['最后一件二进制摘要不符', { release: m => m.artifacts[1].sha256 = '0'.repeat(64) }],
  ['平台包越界', {}, f => escape(f, f.dir)],
  ['清单越界', {}, f => escape(f, join(f.dir, 'manifest.json'))],
  ['二进制越界', {}, f => escape(f, join(f.dir, 'nocturne-lend'))],
  ['平台包被提升到父目录', {}, f => renameSync(join(f.root, 'node_modules'), join(f.temp, 'node_modules'))],
]) test(`${label}：省略制品且不执行二进制`, async t => {
  const f = fixture(t, options);
  change?.(f);
  await f.start();
  const { spec, status } = await f.sandbox();
  assert.equal(status.state, 'unavailable');
  assert.equal(status.reasonCode, reason);
  assert.equal(status.enabled, true);
  assert.ok(!('artifact' in spec));
  assert.equal(existsSync(f.log), false);
  assert.equal((await f.resource()).spec.resources[0].values[0].value, status.message);
});

for (const [label, options, reason = 'probe-failed'] of [
  ['协议不匹配', { platform: linux, version: { protocols: ['lend@2'] } }, 'protocol-mismatch'],
  ['运行器失败', { command: 'echo private-detail >&2; exit 1' }],
  ['输出无效', { command: 'echo private-detail' }],
  ['特性字段无效', { version: { features: null } }],
  ['版本 schema 无效', { version: { schema: 'other' } }],
]) test(`${label}：保留已核验的制品，失败消息不含运行器输出`, async t => {
  const f = fixture(t, options);
  await f.start();
  const { spec, status } = await f.sandbox();
  assert.equal(status.state, 'unavailable');
  assert.equal(status.reasonCode, reason);
  assert.doesNotMatch(status.message, /private-detail|\n/);
  assert.equal(spec.artifact.manifestSha256, f.item.manifestSha256);
  assert.equal(readFileSync(f.log, 'utf8'), 'nocturne-lend version --json\n');
});
