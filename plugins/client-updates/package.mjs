import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const bundle = 'dev.leavan.coda.preview';
const requirement = 'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists ' +
  'and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "56A739S466" ' +
  'and identifier "' + bundle + '"';

export async function verifyPackage(zip, dir) {
  await run('/usr/bin/ditto', ['-x', '-k', zip, dir]);
  const app = join(dir, 'Coda β.app'), info = join(app, 'Contents/Info.plist');
  if (!(await lstat(app)).isDirectory() || !(await lstat(info)).isFile()) throw new Error('预览版 App 结构不符');
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--all-architectures', app]);
  await run('/usr/bin/codesign', ['--verify', '--all-architectures', '-R=' + requirement, app]);
  const read = async key => (await run('/usr/bin/plutil', ['-extract', key, 'raw', '-n', '-o', '-', info])).stdout;
  if (await read('CFBundleIdentifier') !== bundle) throw new Error('Bundle ID 不符');
  return { version: await read('CFBundleShortVersionString'), build: await read('CFBundleVersion') };
}

// macOS 的 O_NOFOLLOW_ANY 检查路径的每一段，Node 的 fs.constants 只导出 O_NOFOLLOW。
async function copy(cache, key, zip) {
  if (!/^[0-9a-f]{32}$/.test(key)) throw new Error('无效的包缓存键');
  const path = join(cache, key, 'Coda-preview.zip');
  if (await realpath(path) !== path) throw new Error('包缓存路径不能含符号链接');
  const source = await open(path, constants.O_RDONLY | constants.O_NONBLOCK |
    (process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW));
  try {
    const stat = await source.stat();
    if (!stat.isFile() || !stat.size) throw new Error('需要非空 ZIP 文件');
    const hash = createHash('sha256');
    const stream = source.createReadStream({ autoClose: false });
    stream.on('data', chunk => hash.update(chunk));
    await pipeline(stream, createWriteStream(zip, { flags: 'wx', mode: 0o600 }));
    return { sha256: hash.digest('hex'), size: stream.bytesRead };
  } finally {
    await source.close();
  }
}

// 记录提交后清理失败不能把已生效的发布报成失败。下次发布再回收旧包。
async function prune(dir, current, previous) {
  for (const file of await readdir(dir)) {
    if (/^\d+\.zip$/.test(file) && file !== current + '.zip' && file !== previous + '.zip')
      await rm(join(dir, file));
  }
}

export async function publishPackage({ cache, dir, verify, now }, input, previous, save) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(join(dir, 'stage-')), zip = join(work, 'package.zip');
  try {
    const { key, version, build, commit } = input;
    const { size, sha256 } = await copy(cache, key, zip);
    const actual = await verify(zip, join(work, 'unpacked'));
    if (actual.version !== version || actual.build !== build) throw new Error('包内版本或构建号不符');
    const same = previous?.sha256 === sha256;
    const sequence = same ? previous.sequence : Math.max(now(), (previous?.sequence ?? 0) + 1);
    const path = join(dir, sequence + '.zip');
    await rename(zip, path);
    if (same) return { sequence, sha256 };
    try {
      await save({ sequence, version, build, commit, size, sha256 });
    } catch (error) {
      await rm(path);
      throw error;
    }
    // 已打开的文件描述符在 unlink 后仍能读完。
    await prune(dir, sequence, previous?.sequence).catch(error => console.error('回收旧包失败', error.message));
    return { sequence, sha256 };
  } finally {
    await rm(work, { recursive: true, force: true }).catch(error => console.error('清理暂存目录失败', error.message));
  }
}
