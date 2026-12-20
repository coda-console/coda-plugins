import { lstat, readFile } from 'node:fs/promises';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const installationIdRelativePath = '.gemini/antigravity-cli/installation_id';
const installationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_INSTALLATION_ID_BYTES = 1024;

const valid = value => {
  const id = value.trim();
  return Buffer.byteLength(value) <= MAX_INSTALLATION_ID_BYTES && installationIdPattern.test(id) ? id : null;
};

export function readInstallationIdSync(homeDir = homedir(), { lstat: inspect = lstatSync, readFile: read = readFileSync } = {}) {
  const path = join(homeDir, installationIdRelativePath);
  try {
    const info = inspect(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_INSTALLATION_ID_BYTES) return null;
    return valid(read(path, { encoding: 'utf8' }));
  } catch {
    return null;
  }
}

export async function readInstallationId(homeDir = homedir(), { lstat: inspect = lstat, readFile: read = readFile } = {}) {
  const path = join(homeDir, installationIdRelativePath);
  try {
    const info = await inspect(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_INSTALLATION_ID_BYTES) return null;
    return valid(await read(path, { encoding: 'utf8' }));
  } catch {
    return null;
  }
}
