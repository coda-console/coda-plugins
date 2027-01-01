// A Nocturne release for the antigravity tests: its manifest and artifacts, `nocturne-lend` a shell script.
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// A version probe with all features or a single missing requirement; `run` is the shell that stands for `nocturne-lend run`.
export async function release(dir, missing, run) {
  const hash = data => createHash('sha256').update(data).digest('hex');
  const features = ['credentials', 'credential-writeback', 'workspace', 'transparent-stdio', 'project-root', 'linux-native', 'exec-read',
    'startup-files', 'mcp-forward'].filter(name => name !== missing);
  const version = { schema: 'nocturne-lend-version@1', version: '6ca095a', protocols: ['lend@1'], features };
  const script = run ? `if [ "$1" = run ]; then ${run}; fi\n` : '';
  const binary = `#!/bin/sh\n${script}echo '${JSON.stringify(version)}'\n`;
  const artifacts = [];
  for (const [name, data] of [['nocturne', 'nocturne'], ['nocturne-lend', binary]]) {
    await writeFile(join(dir, name), data, { mode: 0o700 });
    artifacts.push({ name, path: name, size: Buffer.byteLength(data), sha256: hash(data) });
  }
  const path = join(dir, 'manifest.json');
  const bytes = JSON.stringify({ schema: 'nocturne-release@1', artifacts });
  await writeFile(path, bytes);
  return { path, sha256: hash(bytes) };
}
