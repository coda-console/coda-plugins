// Claude Code in Nocturne's native sandbox on a Linux x64 lender (README「Linux 原生沙箱」). `nocturne-lend` keeps a session's
// private HOME under a UID of its own, where neither the SDK nor this plugin can read: what they need of it goes through the
// runner's subcommands, which find the session by CODA_ISOLATED_DIR.
import { spawn } from 'node:child_process';
import { access, constants, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { matches, readBinding } from './lend.mjs';
import { replaceCredentialFile } from './lend-file.mjs';
import { project, withoutTools } from './private.mjs';

const SYSTEM_RUNNER = '/usr/lib/coda/nocturne/nocturne-lend';
// `home get` of a file that is not there.
const MISSING = 2;

export const linuxNative = () => process.platform === 'linux' && process.arch === 'x64';

export const bindingPath = (directory, id) => join(directory, 'sandbox-' + id + '.json');

// `description` goes to descriptor 3. Settles once the runner has ended, killed where it outran `timeout`.
export async function lendCommand(runner, args, { directory, input, description, signal, timeout = 30_000 }) {
  // Not spawn's own `timeout`: its timer holds the process up after a runner that did not start.
  const deadline = AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
  const child = spawn(runner, args, { env: directory ? { CODA_ISOLATED_DIR: directory } : {}, signal: deadline, killSignal: 'SIGKILL',
    stdio: ['pipe', 'pipe', 'inherit', ...(description ? ['pipe'] : [])] });
  let failure;
  child.once('error', error => { failure = error; });
  const closed = new Promise(resolve => child.once('close', resolve));
  // A refusal can close either pipe before the write completes.
  for (const [stream, bytes] of [[child.stdin, input], [child.stdio[3], description]]) stream?.on('error', () => {}).end(bytes);
  const [stdout, code] = await Promise.all([buffer(child.stdout), closed]);
  if (failure) throw failure;
  return { stdout, code };
}

// A session's native history under the runner's UID, and what the lender keeps of the session beside its binding (`metadata`:
// `cwd`, `hasHistory`, `title`). To SessionTitle it is the SDK.
export class SandboxHistory {
  saving = Promise.resolve();
  constructor({ runner, directory, signal, metadata = {} }) { Object.assign(this, { runner, directory, signal, metadata }); }

  save(id, change) {
    const write = async () => {
      const metadata = { ...this.metadata, ...change };
      await replaceCredentialFile(bindingPath(this.directory, id), JSON.stringify(metadata), this.signal);
      this.metadata = metadata;
    };
    this.saving = this.saving.then(write, write);
    return this.saving;
  }
  // A turn that succeeded is in the transcript.
  recorded(id) {
    if (!this.metadata.hasHistory) this.save(id, { hasHistory: true }).catch(error => process.stderr.write(`Claude 会话记录写入失败：${error.message}\n`));
  }
  async getSessionInfo() { return { customTitle: this.metadata.title }; }
  renameSession(id, title) { return this.save(id, { title }); }

  async home(operation, id, cwd, input) {
    const path = `.claude/projects/${project(cwd)}/${id}.jsonl`;
    const { stdout, code } = await lendCommand(this.runner, ['home', operation, path], { directory: this.directory, input, signal: this.signal });
    if (code === 0) return stdout;
    if (operation !== 'get' || code !== MISSING) throw new Error('无法读写 Nocturne 里的 Claude 会话历史');
  }
  // The runner's word, not `hasHistory`: the file may be gone since.
  async exists(id, cwd) { return !!await this.home('get', id, cwd); }

  // private.mjs refreshTools, across the UIDs.
  async refreshTools(id, cwd) {
    const lines = (await this.home('get', id, cwd))?.toString('utf8').split('\n');
    const fresh = lines?.map(withoutTools);
    if (fresh?.some((line, i) => line !== lines[i])) await this.home('put', id, cwd, fresh.join('\n'));
  }
}

const executable = path => access(path, constants.X_OK).then(() => true, () => false);

// What the runner's UID keeps of the sessions bound in `directory`, each by the runner of its own binding among Core's last
// `candidates`, else the system's.
export async function forgetSandbox(directory, candidates, systemRunner = SYSTEM_RUNNER) {
  const runners = new Set();
  for (const name of await readdir(directory)) {
    if (!/^sandbox-.+\.json$/.test(name)) continue;
    const binding = await readBinding(join(directory, name));
    const runner = candidates.find(({ provider, spec, verified }) => verified === true
      && matches(binding, { provider, implementation: spec.implementation }))?.resolved?.binaries?.['nocturne-lend'];
    runners.add(runner && await executable(runner) ? runner : systemRunner);
  }
  // With no runner to start this throws: the bindings stay for another try.
  for (const runner of runners) {
    const { code } = await lendCommand(runner, ['forget'], { directory });
    if (code !== 0) throw new Error('nocturne-lend forget: ' + code);
  }
}
