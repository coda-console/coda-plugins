import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFile, cp, open, rename, lstat, mkdir, mkdtemp, realpath, rm, readFile, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// The pinned SDK indexes JSONL transcripts by canonical cwd (including its long-path suffix).
export function project(dir) {
  const slug = dir.replace(/[^a-zA-Z0-9]/g, '-');
  if (slug.length <= 200) return slug;
  let hash = 0;
  for (let i = 0; i < dir.length; i++) hash = (31 * hash + dir.charCodeAt(i)) | 0;
  return slug.slice(0, 200) + '-' + Math.abs(hash).toString(36);
}

export async function privateLayout(env, borrowed) {
  const thread = env.CODA_THREAD_ID;
  const managed = borrowed ?? (thread && env.CODA_PLUGIN_STATE
    ? join(env.CODA_PLUGIN_STATE, 'packaged', createHash('sha256').update(thread).digest('hex'))
    : env.CODA_SESSION_TMP ?? env.CODA_ISOLATED_DIR);
  const root = managed ?? await mkdtemp(join(env.CODA_PLUGIN_STATE ?? tmpdir(), 'sealed-'));
  const directory = async path => {
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory()) throw new Error('Claude 私有目录无效');
    return realpath(path);
  };
  const base = await directory(join(await directory(root), 'claude-private'));
  const HOME = await directory(join(base, 'home'));
  const CLAUDE_CONFIG_DIR = await directory(join(HOME, '.claude'));
  const TMPDIR = await directory(join(borrowed ?? env.CODA_SESSION_TMP ?? base, 'claude-tmp'));
  const cwd = await directory(join(base, 'workspace'));
  // Only the native credential store is shared. Settings, history and scratch space stay private.
  const legacyConfig = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
  const storage = env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? legacyConfig;
  return { cwd, legacyConfig, env: { HOME, PWD: cwd, CLAUDE_CONFIG_DIR, TMPDIR, CLAUDE_CODE_TMPDIR: TMPDIR, CLAUDE_SECURESTORAGE_CONFIG_DIR: storage },
    cleanup: managed ? undefined : () => rm(root, { recursive: true, force: true }) };
}

// Only the dedicated ACP process changes process.env. SDK history helpers read it directly.
export async function prepareEntry(borrowed) {
  const layout = await privateLayout(process.env, borrowed);
  await copyNativeIdentity(layout, process.env);
  if (borrowed) {
    const old = join(layout.legacyConfig, 'projects', project(await realpath(borrowed)));
    const target = join(layout.env.CLAUDE_CONFIG_DIR, 'projects', project(layout.cwd));
    const info = await lstat(old).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (info?.isDirectory()) await cp(old, target, { recursive: true, force: false,
      filter: async path => !(await lstat(path)).isSymbolicLink() });
  }
  Object.assign(process.env, layout.env);
  return layout;
}

const nativeIdentityFields = ['userID', 'machineID', 'machineId', 'deviceID', 'deviceId'];
const MAX_NATIVE_CONFIG_BYTES = 1024 * 1024;

async function nativeIdentity(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > MAX_NATIVE_CONFIG_BYTES) throw new Error('invalid native Claude config');
    const config = JSON.parse(await readFile(path, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('invalid native Claude config');
    return Object.fromEntries(nativeIdentityFields
      .filter(field => typeof config[field] === 'string' && config[field].length > 0)
      .map(field => [field, config[field]]));
  } catch (error) {
    if (error.code !== 'ENOENT') process.stderr.write('Claude 原生身份配置不可读，跳过借用身份同步\n');
    return {};
  }
}

async function copyNativeIdentity(layout, sourceEnv) {
  const source = join(sourceEnv.CLAUDE_CONFIG_DIR || sourceEnv.HOME || homedir(), '.claude.json');
  const identity = await nativeIdentity(source);
  if (!Object.keys(identity).length) return;
  const target = join(layout.env.CLAUDE_CONFIG_DIR, '.claude.json');
  let config = {};
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.size > MAX_NATIVE_CONFIG_BYTES) return;
    config = JSON.parse(await readFile(target, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) return;
  } catch (error) {
    if (error.code !== 'ENOENT') return;
  }
  await writeFile(target, JSON.stringify({ ...config, ...identity }) + '\n', { mode: 0o600 });
}

// A legacy packaged project also holds unrelated sessions. Only the host's load request names a transcript to import.
export async function migratePackaged(layout, cwd, id) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return;
  const target = join(layout.env.CLAUDE_CONFIG_DIR, 'projects', project(layout.cwd), id + '.jsonl');
  const info = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (await info(target)) return;
  const original = await realpath(cwd).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!original) return;
  const old = join(layout.legacyConfig, 'projects', project(original));
  const source = join(old, id + '.jsonl');
  if (!(await info(old))?.isDirectory() || !(await info(source))?.isFile()) return;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await copyFile(source, target, constants.COPYFILE_EXCL);
}

// A transcript's line, without the tools a prompt_snapshot recorded.
export function withoutTools(line) {
  if (!line.includes('"prompt_snapshot"')) return line;
  const row = JSON.parse(line);
  if (row.attachment?.type !== 'prompt_snapshot' || !row.attachment.tools?.length) return line;
  row.attachment.tools = [];
  return JSON.stringify(row);
}

// CLI 2.1.333 reuses declarations from prompt_snapshot by name even if tools/list
// supplied a new schema. Invalidate just that cache before a cold resume.
export async function refreshTools(layout, id, cwd = layout.cwd) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) return;
  const file = join(layout.env.CLAUDE_CONFIG_DIR, 'projects', project(cwd), id + '.jsonl');
  const source = await open(file, 'r').catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!source) return;
  const temp = file + '.' + randomUUID();
  try {
    const output = await open(temp, 'wx', 0o600);
    let changed = false;
    try {
      for await (const line of source.readLines()) {
        const fresh = withoutTools(line);
        changed ||= fresh !== line;
        await output.writeFile(fresh + '\n');
      }
    } finally { await output.close(); }
    if (changed) await rename(temp, file);
  } finally {
    await source.close();
    await rm(temp, { force: true });
  }
}
