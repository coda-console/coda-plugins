import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const MARKER = '.relay-origin';
const HANDLE = /^[A-Za-z0-9_-]{6,128}$/;
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[-_.A-Za-z0-9]{1,100}$/;

const privateToOwner = stat => stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;

// The host gives the driver a private, one-connection scratch directory. The
// mirror can carry its opaque name even if an older gateway forwards it as-is.
export function rememberOrigin(directory, project, repository) {
  const handle = basename(directory);
  if (!repository || !HANDLE.test(handle) || !REPOSITORY.test(repository)) return undefined;
  try {
    const folder = lstatSync(directory);
    if (!folder.isDirectory() || !privateToOwner(folder)) return undefined;
    writeFileSync(join(directory, MARKER), JSON.stringify({ project, repository }), { mode: 0o600, flag: 'wx' });
    return handle;
  } catch { return undefined; }
}

export function forgetOrigin(directory) {
  try { unlinkSync(join(directory, MARKER)); } catch { /* already consumed or removed */ }
}

export function takeOrigin(handle, project) {
  if (typeof handle !== 'string' || !HANDLE.test(handle)) return undefined;
  const directory = join(tmpdir(), handle);
  let file;
  try {
    const folder = lstatSync(directory);
    if (!folder.isDirectory() || !privateToOwner(folder)) return undefined;
    file = openSync(join(directory, MARKER), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(file);
    if (!stat.isFile() || !privateToOwner(stat) || stat.size > 256) return undefined;
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value?.project !== project || typeof value.repository !== 'string' || !REPOSITORY.test(value.repository)) return undefined;
    forgetOrigin(directory);
    return value.repository;
  } catch { return undefined; }
  finally { if (file !== undefined) closeSync(file); }
}
