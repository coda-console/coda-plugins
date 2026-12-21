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
    return result;
  } catch {
    return { artifact, harnesses, reasonCode: 'probe-failed', message: 'Nocturne 运行器探测失败' };
  }
}
