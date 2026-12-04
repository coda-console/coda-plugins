import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const KIND = 'friends/workspace-relay@1';
const SETTING = 'friends-github-relay.repository';
const PREFIX = 'coda-friend-workspace-v1-';
const TITLE = 'Coda encrypted friend workspace';
const MAX_BYTES = 88 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const validRepo = name => /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[-_.A-Za-z0-9]{1,100}$/.test(name);
let current;

async function gh(coda, args, signal, { debug = false } = {}) {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  stop.throwIfAborted();
  const child = await coda.spawn('gh', args, { env: { GH_PROMPT_DISABLED: '1', GH_DEBUG: debug ? 'api' : '', NO_COLOR: '1' } });
  const abort = () => child.kill();
  if (stop.aborted) abort();
  else stop.addEventListener('abort', abort, { once: true });
  const collect = async stream => {
    const parts = [];
    let size = 0;
    for await (const part of stream) {
      size += part.length;
      if (size <= 256 * 1024) parts.push(part);
    }
    if (size > 256 * 1024) throw new Error('GitHub 中转返回过大');
    return Buffer.concat(parts).toString('utf8');
  };
  try {
    const [status, stdout, stderr] = await Promise.all([child.exited, collect(child.stdout), collect(child.stderr)]);
    stop.throwIfAborted();
    if (status.code !== 0) throw new Error('GitHub 中转请求失败，请检查仓库与账号权限');
    return debug ? stderr : stdout;
  } finally { stop.removeEventListener('abort', abort); }
}

async function saveCiphertext(body, path, signal) {
  let size = 0;
  const limit = new Transform({ transform(chunk, _encoding, callback) {
    size += chunk.length;
    callback(size > MAX_BYTES ? new Error('中转对象太大') : null, chunk);
  } });
  await pipeline(Readable.fromWeb(body), limit, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
  if (!size) throw new Error('不能中转空文件');
  return size;
}

export async function activate(coda) {
  const lifetime = new AbortController(), owned = new Map();
  let repo = '', writes = 0;
  const call = (args, signal = lifetime.signal, options) => gh(coda, args, signal, options);
  const deleteRelease = (repository, release, signal) =>
    call(['api', '-X', 'DELETE', `repos/${repository}/releases/${release}`], signal);
  const report = () => console.error('GitHub 中转：临时附件清理失败，稍后再试');
  const ownCaller = caller => caller?.plugin === 'friends' && caller.machine === owner;
  const settings = (await coda.settings.get()) ?? {};
  const { owner } = await coda.put({ kind: KIND, key: 'local' }, { spec: {}, status: { available: false } });
  async function configure(values) {
    const name = String(values?.[SETTING] ?? '').trim();
    repo = validRepo(name) ? name : '';
    await coda.put({ kind: KIND, key: 'local' }, { spec: {}, status: { available: Boolean(repo) } });
  }
  async function put(request, ctx) {
    if (!ownCaller(ctx.caller)) return new Response(null, { status: 403 });
    const repository = repo || request.headers.get('x-coda-workspace-repository');
    if (!repository || !validRepo(repository)) return new Response(null, { status: 422 });
    if (writes >= 3 || !request.body) return new Response(null, { status: 503 });
    const id = randomUUID(), tag = PREFIX + id, stop = AbortSignal.any([ctx.signal, lifetime.signal]);
    let dir, release, complete = false, phase = '核对仓库权限';
    writes++;
    try {
      const permission = JSON.parse(await call(['api', `repos/${repository}`, '--jq', '{private, push:.permissions.push}'], stop));
      if (permission.private !== true || permission.push !== true) return new Response(null, { status: 422 });
      phase = '接收密文';
      dir = await mkdtemp(join(tmpdir(), 'coda-friend-workspace-'));
      const asset = join(dir, 'workspace.enc'), size = await saveCiphertext(request.body, asset, stop);
      phase = '创建草稿';
      const made = JSON.parse(await call(['api', '-X', 'POST', `repos/${repository}/releases`, '-F', 'draft=true',
        '-f', 'tag_name=' + tag, '-f', 'name=' + TITLE, '--jq', '{id,draft}'], stop));
      if (!Number.isSafeInteger(made.id) || made.draft !== true) throw new Error('GitHub 中转草稿未就绪');
      release = made.id;
      phase = '上传附件';
      await call(['release', 'upload', tag, asset, '--repo', repository], stop);
      const info = JSON.parse(await call(['api', `repos/${repository}/releases/${release}/assets`, '--jq',
        '.[] | select(.name == "workspace.enc") | {id,size}'], stop));
      if (!Number.isSafeInteger(info.id) || info.size !== size) throw new Error('GitHub 中转附件不完整');
      phase = '签发短时链接';
      const trace = await call(['api', '--silent', '-X', 'HEAD', '-H', 'Accept: application/octet-stream',
        `repos/${repository}/releases/assets/${info.id}`], stop, { debug: true });
      const url = new URL(trace.match(/^< Location: (https:\/\/[^\r\n ]+)/mi)?.[1]);
      if (url.origin !== 'https://release-assets.githubusercontent.com' || !url.search || url.username || url.password || url.hash) throw new Error('GitHub 未签发中转链接');
      stop.throwIfAborted();
      owned.set(id, { repository, release, expires: Date.now() + 15 * 60 * 1000 });
      complete = true;
      return Response.json({ id, url: url.href });
    } catch {
      if (phase === '核对仓库权限' && !stop.aborted) return new Response(null, { status: 422 });
      // CLI traces may contain a live signed URL. Keep them out of all diagnostics.
      console.error(`GitHub 中转：${phase}失败，请检查账号与私有仓库设置`);
      return new Response(null, { status: 502 });
    } finally {
      writes--;
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
      if (release && !complete) await deleteRelease(repository, release, AbortSignal.timeout(10_000)).catch(() => {
        owned.set(id, { repository, release, expires: 0 });
        report();
      });
    }
  }
  async function drop(request, ctx) {
    if (!ownCaller(ctx.caller)) return new Response(null, { status: 403 });
    const reader = request.body?.getReader();
    if (!reader) return new Response(null, { status: 400 });
    let text = '', decoder = new TextDecoder();
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        text += decoder.decode(next.value, { stream: true });
        if (text.length > 128) return new Response(null, { status: 400 });
      }
      const { id } = JSON.parse(text + decoder.decode());
      if (!UUID.test(id)) return new Response(null, { status: 400 });
      const object = owned.get(id);
      if (object) {
        await deleteRelease(object.repository, object.release, ctx.signal);
        owned.delete(id);
      }
      return new Response(null, { status: 204 });
    } catch { return new Response(null, { status: 502 }); }
    finally { await reader.cancel().catch(() => {}); }
  }
  async function sweep() {
    for (const [id, entry] of owned) if (entry.expires <= Date.now()) {
      await deleteRelease(entry.repository, entry.release).then(() => owned.delete(id), report);
    }
    if (!repo) return;
    const repository = repo;
    try {
      const drafts = JSON.parse(await call(['api', `repos/${repository}/releases?per_page=100`, '--jq',
        `[.[] | select(.draft and .name == "${TITLE}" and (.tag_name | startswith("${PREFIX}"))) | {id,tag_name,created_at}]`]));
      for (const draft of drafts) if (Number.isSafeInteger(draft.id) && UUID.test(draft.tag_name.slice(PREFIX.length))
          && Date.now() - Date.parse(draft.created_at) > 60 * 60 * 1000) {
        await deleteRelease(repository, draft.id).catch(report);
      }
    } catch { report(); }
  }
  const handles = [await coda.stream(KIND, 'put', put), await coda.stream(KIND, 'drop', drop),
    coda.settings.onChange(values => configure(values).catch(() => console.error('GitHub 中转：无法应用仓库设置')))];
  await configure(settings);
  const timer = setInterval(() => sweep(), 15 * 60 * 1000);
  timer.unref?.();
  current = () => {
    lifetime.abort();
    clearInterval(timer);
    for (const handle of handles) handle.dispose();
  };
}

export function deactivate() {
  current?.();
  current = null;
}
