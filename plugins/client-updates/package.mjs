import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const run = promisify(execFile);
const bundle = 'dev.leavan.coda.preview';
const requirement = 'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists ' +
  'and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "56A739S466" ' +
  'and identifier "' + bundle + '"';

export async function receive(source, zip) {
  await copyFile(source, zip);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(zip)) hash.update(chunk);
  return hash.digest('hex');
}

export async function info(app, exec) {
  const stat = await lstat(app, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return null;
  if (!stat.isDirectory()) throw new Error('App 是符号链接或不是目录，拒绝替换');
  const plist = join(app, 'Contents/Info.plist');
  if (!(await lstat(plist)).isFile()) throw new Error('预览版 App 结构不符');
  const { stdout } = await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist]);
  const data = JSON.parse(stdout);
  if (data.CFBundleIdentifier !== bundle) throw new Error('Bundle ID 不符，拒绝替换');
  const version = data.CFBundleShortVersionString, build = data.CFBundleVersion;
  if (![version, build].every(value => typeof value === 'string' && value.trim())) throw new Error('缺少版本或构建号');
  return { version, build, inode: String(stat.ino), executable: data.CFBundleExecutable,
    supportsRequest: data.CodaReplaceRequestVersion === 1 };
}

export async function verifyPackage(zip, dir, exec) {
  await exec('/usr/bin/ditto', ['-x', '-k', zip, dir]);
  const entries = await readdir(dir);
  if (entries.length !== 1 || !entries[0].endsWith('.app')) throw new Error('ZIP 内应只有一个 App');
  const app = join(dir, entries[0]);
  const { version, build, inode } = await info(app, exec);
  await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--all-architectures', app]);
  await exec('/usr/bin/codesign', ['--verify', '--all-architectures', '-R=' + requirement, app]);
  return { version, build, inode, app };
}

// Darwin RENAME_SWAP 一次交换两个目录。即使后端在系统调用中退出，目标路径也始终有 App。
// Node 的 rename 没有 flags 参数，通过系统 Ruby 的 Fiddle 调用 libSystem。
const swap = `
require 'fiddle/import'
module Darwin
  extend Fiddle::Importer
  dlload Fiddle::Handle::DEFAULT
  extern 'int renamex_np(const char *, const char *, unsigned int)'
end
if Darwin.renamex_np(ARGV[0], ARGV[1], 2) != 0
  raise SystemCallError.new('renamex_np', Fiddle.last_error)
end`;

export async function replace(stage, app, existing, exec) {
  if (!existing) return rename(stage, app);
  await exec('/usr/bin/ruby', ['-e', swap, stage, app]);
}

export async function processes(app, exec, executable) {
  const { stdout } = await exec('/bin/ps', ['-Aww', '-o', 'pid=,comm='], { env: { LC_ALL: 'en_US.UTF-8' } });
  const path = join(app, 'Contents/MacOS', executable);
  return stdout.split('\n').map(line => line.match(/^\s*(\d+)\s+(.+)$/))
    .filter(row => row?.[2] === path).map(row => row[1]);
}
