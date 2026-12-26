// Portable input for Nocturne's lend/testdata/antigravity.json. No local
// executable, installation id, login or project is read when generating it.
import { antigravityAdapter } from '../../../plugins/antigravity/agent/lend-adapter.mjs';

export function workspaceExample() {
  return antigravityAdapter({
    source: '/Users/lender/.local/bin/agy',
    storage: { platform: 'test', homeDir: '/Users/lender' },
    installationIdRead: { lstat: () => ({ isFile: () => false }) },
  });
}

if (import.meta.main) console.log(JSON.stringify(workspaceExample().descriptor, null, 2));
