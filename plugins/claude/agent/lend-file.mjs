// Both independently published plugins carry this file (scripts/check-plugins.mjs).
import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export async function replaceCredentialFile(path, bytes, signal, revision) {
  const parent = dirname(path);
  const temporary = join(parent, '.auth-' + randomUUID());
  await using file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(bytes, { signal });
    await file.sync();
    signal?.throwIfAborted();
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  await using directory = await open(parent);
  await directory.sync();
  return await revision?.(file);
}
