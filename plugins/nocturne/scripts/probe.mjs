import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function check(valid) {
  if (!valid) throw new Error('Nocturne 制品校验失败');
}

async function verify(root, item, packageJson) {
  const dir = await realpath(dirname(packageJson));
  check(dir.startsWith(root + sep));
  const pkg = JSON.parse(await readFile(packageJson));
  check(pkg.version === item.version && typeof item.version === 'string' && item.version.length > 0 && item.version.length <= 64);
  const path = await realpath(join(dir, 'manifest.json'));
  check(path.startsWith(root + sep));
  const manifest = relative(root, path).split(sep).join('/');
  check(manifest.length <= 256 && !isAbsolute(manifest) && !/^[a-z]:\//i.test(manifest) && !manifest.includes('\\') && !manifest.split('/').includes('..'));
  const bytes = await readFile(path);
  check(digest(bytes) === item.manifestSha256);
  const release = JSON.parse(bytes);
  check(('files' in release) !== ('artifacts' in release));
  const files = release.files ?? release.artifacts;
  check(release.schema === 'nocturne-release@1' && Array.isArray(files));
  const directory = dirname(path), verified = new Map();
  for (const { name, path: file = name, size, sha256 } of files) {
    check(typeof name === 'string' && name.length > 0 && !verified.has(name));
    check(basename(file) === file && !file.includes('\\'));
    const target = await realpath(join(directory, file));
    check(dirname(target) === directory);
    const data = await readFile(target);
    check(size > 0 && data.length === size && digest(data) === sha256);
    verified.set(name, target);
  }
  check(verified.has('nocturne') && verified.has('nocturne-lend') && verified.get('nocturne') !== verified.get('nocturne-lend'));
  return {
    runner: verified.get('nocturne-lend'), harnesses: release.harnesses,
    artifact: { manifest, version: item.version, manifestSha256: item.manifestSha256, package: item.package },
  };
}

const setupReasons = new Map([
  ['dedicated-uid', 'identity-unavailable'], ['cgroup-v2-delegation', 'limits-unavailable'],
  ['apparmor-profile', 'sandbox-unavailable'], ['fuse', 'fuse-unavailable'],
  ['service-unit', 'sandbox-unavailable'], ['hidepid', null],
]);
const allowedReasons = new Set([
  'landlock-unavailable', 'seccomp-unavailable', 'pidfd-unavailable', 'identity-unavailable',
  'limits-unavailable', 'fuse-unavailable', 'sandbox-unavailable', 'userns-unavailable', 'view-unavailable',
  'probe-failed', 'artifact-missing', 'artifact-invalid', 'protocol-mismatch', 'platform-unsupported',
]);

async function checkSetup(runner) {
  try {
    const { stdout } = await run(runner, ['init', '--check', '--json'], { timeout: 20_000 });
    const { schema, setupRequirements, reasonCode } = JSON.parse(stdout);
    check(schema === 'nocturne-lend-init-check@1' && Array.isArray(setupRequirements)
      && setupRequirements.length > 0 && setupRequirements.length <= 16);
    const seen = new Set();
    for (const entry of setupRequirements) {
      const { item, state } = entry;
      check(Object.keys(entry).length === 2 && setupReasons.has(item) && !seen.has(item)
        && ['missing', 'conflict', 'present'].includes(state));
      seen.add(item);
    }
    const blocker = setupRequirements.find(({ item, state }) => setupReasons.get(item) && state === 'conflict')
      ?? setupRequirements.find(({ item, state }) => setupReasons.get(item) && state === 'missing');
    if (!blocker) return { needsSetup: false, setupRequirements };
    return {
      needsSetup: true, setupRequirements,
      reasonCode: allowedReasons.has(reasonCode) ? reasonCode : setupReasons.get(blocker.item),
      message: blocker.state === 'conflict' ? '本机系统初始化配置冲突' : '本机缺少系统初始化配置',
    };
  } catch (error) {
    return error.code === 66
      ? { reasonCode: 'platform-unsupported', message: '本平台不支持 Nocturne 系统初始化' }
      : { reasonCode: 'probe-failed', message: 'Nocturne 系统初始化预检失败' };
  }
}

export async function probe(pluginRoot, platform) {
  let verified;
  try {
    const root = await realpath(pluginRoot);
    const index = JSON.parse(await readFile(join(root, 'artifacts.json')));
    check(index.schema === 'nocturne-artifacts@1');
    const item = index.platforms?.[platform];
    if (!item) return { reasonCode: 'platform-unsupported', message: '本平台没有 Nocturne 制品' };
    check(typeof item.package === 'string' && item.package.length <= 128 && /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(item.package));
    const packageJson = createRequire(join(root, 'package.json')).resolve(`${item.package}/package.json`);
    verified = await verify(root, item, packageJson);
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND')
      return { reasonCode: 'artifact-missing', message: '本机尚未安装 Nocturne 平台制品' };
    return { reasonCode: 'artifact-invalid', message: 'Nocturne 制品校验失败' };
  }

  const { runner, artifact, harnesses } = verified;
  try {
    const { stdout } = await run(runner, ['version', '--json'], { timeout: 20_000 });
    const version = JSON.parse(stdout);
    if (version.schema !== 'nocturne-lend-version@1' || !Array.isArray(version.protocols) || !Array.isArray(version.features))
      throw new Error('无法查询 Nocturne 运行器版本');
    const features = [...new Set(version.features.filter(name => typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name)))].slice(0, 64);
    const result = { artifact, version, features, harnesses: version.harnesses ?? version.harness ?? harnesses };
    if (!version.protocols.includes('lend@1'))
      return { ...result, reasonCode: 'protocol-mismatch', message: 'Nocturne 运行器不支持 lend@1' };
    if (platform.startsWith('linux/')) Object.assign(result, await checkSetup(runner));
    return result;
  } catch {
    return { artifact, harnesses, reasonCode: 'probe-failed', message: 'Nocturne 运行器探测失败' };
  }
}
