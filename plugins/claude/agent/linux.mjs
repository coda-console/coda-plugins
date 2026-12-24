// Claude Code in Nocturne's native sandbox on a Linux x64 lender (README「Linux 原生沙箱」). `nocturne-lend` runs as this
// plugin's own user, so a session's HOME is `<directory>/home`, read and written here between its runs.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { replaceCredentialFile } from './lend-file.mjs';
import { project, withoutTools } from './private.mjs';

const UNREADABLE = '无法读写 Nocturne 里的 Claude 会话历史';

export const linuxNative = () => process.platform === 'linux' && process.arch === 'x64';

export const bindingPath = (directory, id) => join(directory, 'sandbox-' + id + '.json');

// `description` goes to descriptor 3. Settles once the runner has ended, killed where it outran `timeout`.
export async function lendCommand(runner, args, { directory, description, signal, timeout = 30_000 }) {
  // Not spawn's own `timeout`: its timer holds the process up after a runner that did not start.
  const deadline = AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
  // XDG_RUNTIME_DIR: where the runner finds this user's systemd manager.
  const env = { ...directory && { CODA_ISOLATED_DIR: directory },
    ...process.env.XDG_RUNTIME_DIR && { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } };
  const child = spawn(runner, args, { env, signal: deadline, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'inherit', 'pipe'] });
  let failure;
  child.once('error', error => { failure = error; });
  const closed = new Promise(resolve => child.once('close', resolve));
  // A refusal can close the pipe before the write completes.
  child.stdio[3]?.on('error', () => {}).end(description);
  const [stdout, code] = await Promise.all([buffer(child.stdout), closed]);
  if (failure) throw failure;
  return { stdout, code };
}

// A session's native history in the sandbox's HOME, and what the lender keeps of the session beside its binding (`metadata`:
// `cwd`, `hasHistory`, `title`). To SessionTitle it is the SDK.
export class SandboxHistory {
  saving = Promise.resolve();
  constructor({ directory, signal, metadata = {} }) { Object.assign(this, { directory, signal, metadata }); }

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

  // The transcript and its path; nothing where there is none. The guest writes in its HOME and may leave links there: none is
  // followed, on the way or at the end, so nothing outside the HOME is read or written for it.
  async transcript(id, cwd) {
    if (!/^[a-f0-9-]{36}$/i.test(id)) return;
    let path = this.directory;
    try {
      for (const name of ['home', '.claude', 'projects', project(cwd)]) {
        path = join(path, name);
        if (!(await lstat(path)).isDirectory()) throw new Error(path + ' 不是目录');
      }
      path = join(path, id + '.jsonl');
      // Non-blocking: a FIFO left there is opened, seen and refused.
      await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (!(await file.stat()).isFile()) throw new Error(path + ' 不是普通文件');
      return { path, text: await file.readFile({ encoding: 'utf8', signal: this.signal }) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(UNREADABLE, { cause: error });
    }
  }
  // The file's word, not `hasHistory`: it may be gone since.
  async exists(id, cwd) { return !!await this.transcript(id, cwd); }

  // private.mjs refreshTools, in the sandbox's HOME.
  async refreshTools(id, cwd) {
    const found = await this.transcript(id, cwd);
    if (!found) return;
    const lines = found.text.split('\n'), fresh = lines.map(withoutTools);
    if (fresh.every((line, i) => line === lines[i])) return;
    await mkdir(dirname(found.path), { recursive: true, mode: 0o700 });
    await replaceCredentialFile(found.path, fresh.join('\n'), this.signal);
  }
}
