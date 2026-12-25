import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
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
    layer: verified.get('nocturne'), runner: verified.get('nocturne-lend'), harnesses: release.harnesses,
    binaries: files.filter(({ name }) => name === 'nocturne' || name === 'nocturne-lend'),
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

const hvfReasons = new Map([
  ['not-built', 'Nocturne 制品不含所需引擎'], ['hypervisor-unsupported', '本机不支持 Hypervisor'],
  ['entitlement-missing', 'Nocturne 制品缺少 Hypervisor 授权'], ['hypervisor-unavailable', 'Nocturne 的 HVF 不可用'],
]);

// 版本查询不碰引擎，macOS 上能否起客体由包内 nocturne 自检回答，判定口径同 nocturne-lend 出借前的自检。
async function checkEngine(layer) {
  const failed = { reasonCode: 'probe-failed', message: 'Nocturne 引擎自检失败' };
  try {
    const { stdout } = await run(layer, ['selfcheck', '--json'], { env: {}, timeout: 15_000 });
    const report = JSON.parse(stdout);
    const hvf = report.schema === 'nocturne-selfcheck@1' ? report.engines?.hvf : undefined;
    if (hvf?.available === true) return {};
    if (hvf?.available === false)
      return { reasonCode: 'sandbox-unavailable', message: hvfReasons.get(hvf.reason) ?? 'Nocturne 的 HVF 不可用' };
    return failed;
  } catch (error) {
    // 系统在运行前就杀掉未签名或签名损坏的程序。
    return error.signal === 'SIGKILL' || error.code === 137
      ? { reasonCode: 'artifact-invalid', message: 'Nocturne 制品未签名或签名已损坏' }
      : failed;
  }
}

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

// 系统服务只运行受保护目录里的制品，预检也只执行那一份：先确认它与插件已核验的清单一致。
// root 属主不在这里判断，由 nocturne-lend init --check 自己核验。
async function checkProtected(root, { manifestSha256 }, binaries) {
  const invalid = message => ({ needsSetup: false, reasonCode: 'artifact-invalid', message });
  const pending = message => ({ needsSetup: true, reasonCode: 'sandbox-unavailable', message });
  try {
    for (const name of ['', 'manifest.json', 'nocturne', 'nocturne-lend']) {
      const stat = await lstat(join(root, name));
      if (!(name ? stat.isFile() : stat.isDirectory()) || stat.mode & 0o022
        || (name.startsWith('nocturne') && !(stat.mode & 0o111)))
        return invalid('受保护目录 /usr/lib/coda/nocturne 制品权限或类型无效');
    }
    if (digest(await readFile(join(root, 'manifest.json'))) !== manifestSha256)
      return pending('受保护目录 /usr/lib/coda/nocturne 的制品版本与当前插件不一致，请更新并重新执行 init');
    for (const { name, size, sha256 } of binaries) {
      const data = await readFile(join(root, name));
      if (data.length !== size || digest(data) !== sha256)
        return invalid('受保护目录 /usr/lib/coda/nocturne 制品校验失败');
    }
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error.code)
      ? pending('本机尚未在 /usr/lib/coda/nocturne 安装受保护 Nocturne 制品')
      : invalid('受保护目录 /usr/lib/coda/nocturne 制品权限或类型无效');
  }
  return checkSetup(join(root, 'nocturne-lend'));
}

// `nocturne cache serve` 从 2.8.0 起才有。
function servesCache(version) {
  const [major, minor] = version.split('.').map(Number);
  return major > 2 || (major === 2 && minor >= 8);
}

export async function probe(pluginRoot, platform, { protectedRoot = '/usr/lib/coda/nocturne' } = {}) {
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

  const { layer, runner, binaries, artifact, harnesses } = verified;
  try {
    const { stdout } = await run(runner, ['version', '--json'], { timeout: 20_000 });
    const version = JSON.parse(stdout);
    if (version.schema !== 'nocturne-lend-version@1' || !Array.isArray(version.protocols) || !Array.isArray(version.features))
      throw new Error('无法查询 Nocturne 运行器版本');
    const features = [...new Set(version.features.filter(name => typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name)))].slice(0, 64);
    const result = { artifact, version, features, harnesses: version.harnesses ?? version.harness ?? harnesses };
    if (!version.protocols.includes('lend@1'))
      return { ...result, reasonCode: 'protocol-mismatch', message: 'Nocturne 运行器不支持 lend@1' };
    if (platform.startsWith('linux/')) {
      Object.assign(result, await checkProtected(protectedRoot, artifact, binaries));
      // 期望在跑的缓存服务：程序是运行器在用的那份，tag 认出它是哪一版制品。
      if (!result.reasonCode && servesCache(artifact.version))
        result.cacheServer = { command: join(protectedRoot, 'nocturne'), tag: artifact.manifestSha256 };
    }
    if (platform.startsWith('darwin/')) Object.assign(result, await checkEngine(layer));
    return result;
  } catch {
    return { artifact, harnesses, reasonCode: 'probe-failed', message: 'Nocturne 运行器探测失败' };
  }
}
