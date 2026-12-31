// Protect startup (including title generation) and the per-thread config codex-acp
// supplies on start, resume and fork. Leave native rollouts available to thread/resume.
import { cliArgs } from './isolated-config.mjs';

const policy = {
  features: { memories: false, external_agent_memory_import: false },
  memories: { use_memories: false, generate_memories: false, dedicated_tools: false },
  history: { persistence: 'none' },
};
export const memoryArgs = cliArgs(policy);

export function withoutNativeMemory(config) {
  const result = { ...config };
  for (const [section, fields] of Object.entries(policy)) {
    result[section] = { ...config?.[section], ...fields };
    for (const key of Object.keys(fields)) delete result[section + '.' + key];
  }
  return result;
}

// Apply the same static arguments on provider restarts, for both CODEX_PATH and
// the bundled CLI. The account bridge starts its own app-server (accounts.mjs).
export function disableCodexMemory(source) {
  const patches = [
    ['"app-server"], { env: spawnEnv }', '"app-server", ...' + JSON.stringify(memoryArgs) + '], { env: spawnEnv }', 2],
    ['" app-server`, { shell: true, env: spawnEnv }', '" app-server ' + memoryArgs.join(' ') + '`, { shell: true, env: spawnEnv }', 1],
  ];
  for (const [before, after, count] of patches) {
    if (source.split(before).length !== count + 1) throw new Error('codex-acp memory patch no longer matches the locked adapter');
    source = source.replaceAll(before, after);
  }
  return source;
}
