// The host starts one workspace driver per borrowed connection. Its two directories
// are supplied once at launch, and no request can change them.
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { decode, digestOf, LIMITS, packageFor, receive } from './directory-mirror.mjs';
import { restoreClaudeTimers, saveClaudeTimers } from './claude-timers.mjs';
import { forgetOrigin, rememberOrigin } from './relay-origin.mjs';

const [root, candidates, options] = process.argv.slice(2);
const { agent, stateDirectory } = JSON.parse(options ?? '{}');
const localState = stateDirectory && agent === 'claude-sdk' ? {
  restore: () => restoreClaudeTimers(root, stateDirectory), save: () => saveClaudeTimers(root, stateDirectory),
} : null;
let base = [], sent = null, initialized = false, originPending = false;

function clearOrigin() {
  if (originPending) forgetOrigin(candidates);
  originPending = false;
}

// Only send an opaque cache key. Worktrees of the same repository share a
// Git common directory, while nested directories get distinct cache keys.
function projectKey() {
  const markerText = file => {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid Git marker');
    return readFileSync(file, 'utf8');
  };
  for (let parent = root; ; parent = dirname(parent)) {
    const marker = join(parent, '.git');
    try {
      const git = lstatSync(marker).isDirectory() ? marker :
        resolve(parent, markerText(marker).match(/^gitdir: (.+)$/m)[1].trim());
      let common = git;
      try { common = resolve(git, markerText(join(git, 'commondir')).trim()); } catch { /* regular checkout */ }
      return hash([realpathSync(common), relative(parent, root)]);
    } catch { /* no usable Git identity */ }
    if (parent === dirname(parent)) return hash([root]);
  }
}

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function githubRepository() {
  try {
    const origin = execFileSync('git', ['config', '--local', '--get-all', 'remote.origin.url'], {
      cwd: root, encoding: 'utf8', timeout: 1500, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[-_.A-Za-z0-9]{1,104})\/?$/.exec(origin);
    const name = match?.[1].replace(/\.git$/, '');
    return name && /^[^/]+\/[-_.A-Za-z0-9]{1,100}$/.test(name) ? name : undefined;
  } catch { return undefined; }
}

function after(before, change) {
  if (change.base !== digestOf(before)) throw new Error('好友目录镜像的基线不一致');
  const entries = new Map(before.map(entry => [entry.path, entry]));
  for (const path of change.deletes) entries.delete(path);
  for (const { data: _, ...entry } of change.puts) entries.set(entry.path, entry);
  return [...entries.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function apply(text, before) {
  const result = receive(root, candidates, text, before);
  if (!result.applied) throw new Error(`目录同步冲突：${result.conflicts.join('、')}（已保留候选 ${result.candidate}）`);
}

function exchange({ op, files }) {
  if (op === 'acknowledge') {
    if (sent === null) throw new Error('目录镜像没有等待确认的请求');
    clearOrigin();
    const next = after(sent, decode(files));
    apply(files, sent);
    base = next;
    sent = null;
    return null;
  }
  if (sent !== null) throw new Error('目录镜像仍在等待上一份回执');
  if (op === 'prepare') {
    if (initialized) localState?.save();
    const change = packageFor(root, base);
    sent = after(base, decode(change));
    if (!stateDirectory && !initialized) {
      initialized = true;
      const relayProject = projectKey(), relayOrigin = rememberOrigin(candidates, relayProject, githubRepository());
      originPending = Boolean(relayOrigin);
      if (originPending) process.once('SIGTERM', () => { clearOrigin(); process.exit(143); });
      const hint = ',' + JSON.stringify({ relayProject, relayOrigin }).slice(1);
      if (Buffer.byteLength(change) + hint.length - 1 <= LIMITS.text) return change.slice(0, -1) + hint;
    }
    return change;
  }
  if (op === 'receive') {
    const incoming = after(base, decode(files));
    apply(files, base);
    if (initialized) localState?.save();
    else {
      localState?.restore();
      initialized = true;
    }
    const change = packageFor(root, incoming);
    base = after(incoming, decode(change));
    return change;
  }
  throw new Error('不支持的目录镜像请求');
}

try {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let reply;
    try { reply = { result: exchange(JSON.parse(line)) }; }
    catch (error) { reply = { error: error.message }; }
    await new Promise((resolve, reject) => process.stdout.write(JSON.stringify(reply) + '\n', error => error ? reject(error) : resolve()));
    if (reply.error) break;
  }
} finally {
  clearOrigin();
  if (initialized) localState?.save();
}
