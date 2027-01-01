#!/usr/bin/env node
// Default: publish versions not on npm yet. --bootstrap: reserve missing names at 0.0.0 and configure trusted publishing.
// Run bootstrap only after publish.yml is on main, then dispatch it within npm's two-day validation window.
// --emit-plan prints the packages whose version is not on npm yet as JSON ([{ name, version }]): what publish.yml is about to publish.
// --plan <file> takes that list back: --dry-run and the real publish then handle exactly the listed packages and never ask the registry which ones to do,
// so every job of publish.yml works on the one list. Without it, --dry-run inspects every package and a plain run asks the registry.
// --package <name> narrows any mode to one package of this repo. --deprecate --package <name> --version <v> --message <m>
// deprecates exactly one version and verifies it; the package may already be gone from plugins/ if its registry repository is this repo.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { ptyCommand } from './npm-pty.mjs';
import { archiveProblems, platformPackages } from './lib/platform-package.mjs';

const platformOf = name => platformPackages.find(pkg => pkg.name === name);

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const REGISTRY = 'https://registry.npmjs.org';
export const REPO = 'coda-console/coda-plugins';
export const WORKFLOW = 'publish.yml';
const NAME = /^@coda-console\/[a-z][a-z0-9-]*$/;
// A user or isolated .npmrc may point the @coda-console scope elsewhere; the scope flag wins over it and keeps the npmrc credentials.
export const REGISTRY_FLAGS = [`--registry=${REGISTRY}`, `--@coda-console:registry=${REGISTRY}`];
// npm trust rejects any flag it does not define (EUSAGE Unknown flag), the scope flag included.
export const TRUST_FLAGS = [`--registry=${REGISTRY}`];

// `private: true` 的包不发布（同 npm 自己的语义：npm publish 对它报 EPRIVATE），也不要求公开包名。
const isPrivate = ({ manifest }) => manifest.private === true;

export function packages(root = ROOT) {
  return readdirSync(join(root, 'plugins')).sort().map(id => `plugins/${id}`).map(path => {
    const dir = resolve(root, path), manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    if (manifest.private !== true && (!NAME.test(manifest.name) || manifest.publishConfig?.access !== 'public'))
      throw new Error(`${path} 没有公开的 @coda-console 包名`);
    return { dir, manifest };
  }).filter(entry => !isPrivate(entry));
}

// Only a registry 404 means absent; authentication, network and server failures must stop the release.
export function published(spec, run = spawnSync) {
  const result = run('npm', ['view', spec, 'version', '--json', ...REGISTRY_FLAGS], { encoding: 'utf8' });
  if (result.status === 0) return true;
  let error;
  try { error = JSON.parse(result.stdout).error; } catch {}
  if (error?.code === 'E404') return false;
  throw new Error(`读取 ${spec} 失败：${result.error?.message ?? result.stderr ?? result.stdout}`);
}

// npm's own words for a version that is already there; a bare E403 may be missing permission and must still fail.
const EXISTS = /Cannot publish over previously staged version|You cannot publish over the previously published versions?/;

// The registry can lag behind a version published moments ago, so `published` says absent. If npm then refuses it as existing,
// it is published; any other failure stops the release.
export function publish(spec, cwd, run = spawnSync) {
  const result = run('npm', ['publish', '--access=public', '--ignore-scripts', ...REGISTRY_FLAGS], { cwd, encoding: 'utf8' });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status === 0) return false;
  const exists = EXISTS.exec(`${result.stderr ?? ''}\n${result.stdout ?? ''}`);
  if (!exists) throw new Error(`发布 ${spec} 失败：${result.error?.message ?? `npm 退出码 ${result.status}`}`);
  console.log(`${spec} 已在 npm 上（${exists[0]}），当作已发布`);
  return true;
}

// With --package, the name must be one of this repo's public packages; nothing else is touched.
export function selectPackages(all, name) {
  if (name === undefined) return all;
  const found = all.filter(({ manifest }) => manifest.name === name);
  if (!found.length) throw new Error(`--package ${JSON.stringify(name)} 不在本仓公开包清单里：${all.map(({ manifest }) => manifest.name).join('、')}`);
  return found;
}

// Runs npm with the caller's environment (npm_config_* included) and output; a non-zero exit stops the run.
const npm = (run, args, cwd, what, positionals = [], flags = REGISTRY_FLAGS) => {
  const result = run('npm', [...args, ...flags, ...positionals], { cwd, stdio: 'inherit', encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${what} 失败：${result.error?.message ?? `npm 退出码 ${result.status}`}`);
};

// npm --json buffers the web 2FA URL until the command exits. Stream the text-mode
// PTY output so Safari can authorize the request, then parse the returned records.
async function runTrustList(args) {
  const [command, argv] = ptyCommand('npm', args);
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, { stdio: ['inherit', 'pipe', 'inherit'] });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.once('error', reject);
    child.once('close', status => resolve({ status, stdout }));
  });
}

const TRUST_PERMISSION_LABELS = new Map([['publish', 'createPackage'], ['stage publish', 'createStagedPackage']]);

function parseTrust(output, name) {
  const text = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // BSD script echoes EOF as ^D with backspaces, while util-linux may echo ^@.
    .replace(/^(?:\^D\x08*|\^@)+/gm, '')
    .replace(/^Authenticate your account at:\r?\nhttps:\/\/www\.npmjs\.com\/auth\/cli\/\S+\r?$/gm, '')
    .split(/\r?\n/)
    .filter(line => !/^npm (?:notice|warn)\b|^Press ENTER to open in the browser\.\.\.$/.test(line.trim()))
    .join('\n').trim();
  if (text === `No trust configurations found for package (${name})`) return [];
  const bad = () => new Error(`无法解析 npm trust list 输出：${text}`);
  return text.split(/\n(?:[ \t]*\n)+/).map(block => {
    const fields = new Map();
    for (const line of block.split('\n')) {
      const field = /^([A-Za-z][A-Za-z0-9_]*): (\S.*)$/.exec(line.trim());
      if (!field || fields.has(field[1])) throw bad();
      fields.set(field[1], field[2]);
    }
    if (!fields.has('type') || !fields.has('id')) throw bad();
    return {
      type: fields.get('type'),
      repository: fields.get('repository'),
      file: fields.get('file'),
      environment: fields.get('environment'),
      permissions: (fields.get('permissions')?.split(', ') ?? []).map(p => TRUST_PERMISSION_LABELS.get(p) ?? p),
    };
  });
}

// `npm trust github --allow-publish` grants createPackage; npm 11 reads it back together with createStagedPackage.
const PERMISSIONS = ['createPackage', 'createStagedPackage'];

function trustDifferences(trust) {
  const differences = [];
  if (trust.type !== 'github') differences.push(`provider：预期 github，实际 ${trust.type}`);
  if (trust.repository !== REPO) differences.push(`repository：预期 ${REPO}，实际 ${trust.repository}`);
  if (trust.file !== WORKFLOW) differences.push(`workflow file：预期 ${WORKFLOW}，实际 ${trust.file}`);
  if (trust.environment) differences.push(`environment：预期 无，实际 ${trust.environment}`);
  const missing = trust.permissions.includes('createPackage') ? [] : ['createPackage'];
  const extra = trust.permissions.filter(permission => !PERMISSIONS.includes(permission));
  if (missing.length || extra.length) differences.push(`permissions：预期含 createPackage、只在 ${PERMISSIONS.join(',')} 之内，`
    + `缺少 ${missing.join(',') || '无'}，多出 ${extra.join(',') || '无'}，实际 ${trust.permissions.join(',') || '无'}`);
  return differences;
}

// Reserve a missing name with a 0.0.0 placeholder, then make sure its trust connection is this repo's publish.yml and nothing else.
export async function bootstrap({ dir, manifest: { name, repository } }, run = spawnSync, listTrust = runTrustList) {
  const settle = () => {
    if (process.env.CODA_NPM_AUTH_SETTLE_MARKER) console.log(process.env.CODA_NPM_AUTH_SETTLE_MARKER);
  };
  // A previous attempt can leave a placeholder even when the default tag does not resolve.
  if (!published(name, run) && !published(`${name}@0.0.0`, run)) {
    const stage = mkdtempSync(join(tmpdir(), 'coda-npm-bootstrap-'));
    try {
      writeFileSync(join(stage, 'package.json'), `${JSON.stringify({ name, version: '0.0.0', description: 'Reserved for the first Coda plugin release.',
        license: 'MIT', repository, publishConfig: { access: 'public' } }, null, 2)}\n`);
      writeFileSync(join(stage, 'README.md'), `# ${name}\n\nBootstrap placeholder. The usable release will be published by ${REPO}.\n`);
      writeFileSync(join(stage, 'LICENSE'), readFileSync(join(ROOT, 'LICENSE')));
      npm(run, ['publish', '--access=public', '--tag=bootstrap', '--ignore-scripts'], stage, `发布 ${name}@0.0.0 占位`);
    } finally { rmSync(stage, { recursive: true, force: true }); }
    settle();
  }
  const listed = await listTrust(['trust', 'list', name, '--no-json', ...TRUST_FLAGS]);
  if (listed.status !== 0) throw new Error(`读取 ${name} 可信发布配置失败：npm 退出码 ${listed.status}`);
  settle();
  const trusts = parseTrust(listed.stdout, name);
  if (!trusts.length) return npm(run, ['trust', 'github', name, '--repo', REPO, '--file', WORKFLOW, '--allow-publish', '--yes'], dir, `配置 ${name} 可信发布`, [], TRUST_FLAGS);
  const differences = trusts.flatMap(trustDifferences);
  if (differences.length) throw new Error(`${name} 已有的可信发布配置与预期不符（预期 GitHub ${REPO} 的 ${WORKFLOW}，允许发布）：\n${differences.map(line => `  ${line}`).join('\n')}`);
  console.log(`${name} 已有匹配的可信发布配置（GitHub ${REPO} ${WORKFLOW}），复用`);
}

// Exact SemVer 2.0.0 without build metadata: npm ignores `+build` and would match a different version.
const EXACT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
const ATTEMPTS = 5;

// npm view --json redacts values that look like secrets, so read the public registry document of the version directly.
// A non-200 answer comes back as { status }.
export async function registryVersion(name, version, fetch) {
  const response = await fetch(`${REGISTRY}/${name.replace('/', '%2F')}/${encodeURIComponent(version)}`);
  // status 只取 HTTP 状态，包自己的同名字段不能把 200 变成 404。
  return response.status === 200 ? { ...await response.json(), status: undefined } : { status: response.status };
}

// The input rules of --deprecate (also npm-admin.mjs preflight): the message only has to be non-blank and is used verbatim.
export function deprecateInput({ name, version, message }) {
  if (!NAME.test(name ?? '')) throw new Error(`--deprecate 需要 @coda-console/* 的 --package：${name}`);
  if (!EXACT_VERSION.test(version ?? '')) throw new Error(`--deprecate 需要精确的单个 semver --version（不含 +build），不接受范围、通配符或 dist-tag：${version}`);
  if (typeof message !== 'string' || message.trim().length === 0) throw new Error('--deprecate 需要非空的 --message');
  return message;
}

// The `repository` of a package.json or registry document names this repo: an npm shorthand, a github.com URL or an scp-style git address.
export function ownRepository(repository) {
  const raw = typeof repository === 'string' ? repository : repository?.url;
  const match = typeof raw !== 'string' ? null
    : /^(?:github:|(?:git\+)?(?:https?|ssh|git):\/\/(?:git@)?github\.com\/|git@github\.com:)?([^/:\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(raw.trim());
  return match?.[1].toLowerCase() === REPO;
}

// --deprecate only touches this repo's packages: one listed in plugins/, or one retired from plugins/ whose registry version names this repo.
export function assertOwned(name, doc, all) {
  if (all.some(({ manifest }) => manifest.name === name) || ownRepository(doc.repository)) return;
  throw new Error(`${name} 不在本仓公开包清单里，registry 上该版本的 repository 也不指向 github.com/${REPO}（${JSON.stringify(doc.repository ?? null)}），不废弃`);
}

// Deprecate exactly one version that exists, then read it back; the registry may take a moment to show it. The package may be retired from plugins/.
export async function deprecate({ name, version, message }, run = spawnSync, sleep = delay, fetch = globalThis.fetch, list = packages) {
  const text = deprecateInput({ name, version, message });
  const existing = await registryVersion(name, version, fetch);
  if (existing.version !== version) throw new Error(`${name}@${version} 在 npm 上不存在（registry 返回 ${existing.status ?? JSON.stringify(existing.version)}）`);
  assertOwned(name, existing, list());
  npm(run, ['deprecate'], undefined, `废弃 ${name}@${version}`, ['--', `${name}@${version}`, text]);
  let problem;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const data = await registryVersion(name, version, fetch);
      if (data.version === version && data.deprecated === text) { console.log(`${name}@${version} 已废弃：${text}`); return; }
      problem = data.version === version ? `实际 ${JSON.stringify(data.deprecated)}` : `读取失败：${data.status ?? data.version}`;
    } catch (error) { problem = `读取失败：${error.message}`; }
    if (attempt < ATTEMPTS) await sleep(2000);
  }
  throw new Error(`${name}@${version} 废弃核验失败：预期 ${JSON.stringify(text)}，${problem}`);
}

// 每次取目录顺序中第一个已无同批依赖的包。
function publishOrder(list) {
  const remaining = new Set(list.map(({ manifest }) => manifest.name));
  const queue = list.map(entry => {
    const { dependencies, optionalDependencies, peerDependencies } = entry.manifest;
    return { entry, deps: Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies }) };
  });
  const ordered = [];
  while (queue.length) {
    const index = queue.findIndex(({ deps }) => !deps.some(name => remaining.has(name)));
    if (index < 0) throw new Error(`待发布包存在循环依赖，无法继续排序：${[...remaining].join('、')}`);
    const [{ entry }] = queue.splice(index, 1);
    remaining.delete(entry.manifest.name);
    ordered.push(entry);
  }
  return ordered;
}

function unpublished(list, run) {
  return list.filter(({ manifest: { name, version } }) => {
    if (!published(`${name}@${version}`, run)) return true;
    console.log(`${name}@${version} 已发布，跳过`);
    return false;
  });
}

// CI 要等计划，成批读公开版本文档，避免在关键路径上逐个启动 npm view。
export async function pending(list, fetch = globalThis.fetch) {
  const entries = list.filter(entry => !isPrivate(entry)), missing = [];
  for (let i = 0; i < entries.length; i += 8) {
    const batch = entries.slice(i, i + 8);
    const docs = await Promise.all(batch.map(({ manifest: { name, version } }) => registryVersion(name, version, fetch)));
    for (const [index, doc] of docs.entries()) {
      const { name, version } = batch[index].manifest;
      if (doc.status === 404) missing.push(batch[index]);
      else if (doc.name !== name || doc.version !== version) throw new Error(`读取 ${name}@${version} 失败：${doc.status ?? '包名或版本不符'}`);
    }
  }
  return publishOrder(missing).map(({ manifest }) => ({ name: manifest.name, version: manifest.version }));
}

// What `npm pack` would put in the archive; platform packages carry a staged binary that git does not.
export function inspect({ dir, manifest }, run = spawnSync) {
  const { name, version } = manifest;
  const result = run('npm', ['pack', '--dry-run', '--ignore-scripts', '--json', ...REGISTRY_FLAGS], { cwd: dir, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`打包检查 ${name} 失败：${result.error?.message ?? (result.stderr?.trim() || `npm 退出码 ${result.status}`)}`);
  const [archive] = JSON.parse(result.stdout);
  if (!Array.isArray(archive?.files)) throw new Error(`打包检查 ${name} 失败：npm 未返回包里的文件清单`);
  const entry = manifest.contributes?.agentWorkspaceDriver?.entry?.replace(/^\.\//, '');
  if (entry && !archive.files.some(file => file.path === entry)) throw new Error(`打包检查 ${name}@${version} 失败：包内缺少 agentWorkspaceDriver 入口 ${entry}`);
  const platform = platformOf(name), problems = platform ? archiveProblems(platform, manifest, archive.files) : [];
  if (problems.length) throw new Error(`打包检查 ${name}@${version} 失败：\n${problems.map(line => `  ${line}`).join('\n')}`);
  return archive;
}

// The planned name@version set, every entry of which must be a package of this repo at that very version.
export function readPlan(file, all) {
  const entries = JSON.parse(readFileSync(file, 'utf8'));
  for (const { name, version } of entries)
    if (!all.some(({ manifest }) => manifest.name === name && manifest.version === version)) throw new Error(`--plan 里的 ${name}@${version} 不是本仓现在的包与版本`);
  return new Set(entries.map(({ name, version }) => `${name}@${version}`));
}

export async function main(argv = process.argv.slice(2), { run = spawnSync, sleep = delay, list = packages, fetch = globalThis.fetch } = {}) {
  const { values } = parseArgs({ args: argv, options: { bootstrap: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, package: { type: 'string' },
    deprecate: { type: 'boolean' }, version: { type: 'string' }, message: { type: 'string' }, plan: { type: 'string' }, 'emit-plan': { type: 'boolean' } } });
  if (values['emit-plan']) return console.log(JSON.stringify(await pending(selectPackages(list(), values.package), fetch)));
  if (values.plan !== undefined && (values.bootstrap || values.deprecate)) throw new Error('--plan 只用于发布与 --dry-run，不能与 --bootstrap、--deprecate 同用');
  const plan = values.plan === undefined ? undefined : readPlan(values.plan, list());
  if (values.deprecate) {
    if (values.bootstrap || values['dry-run']) throw new Error('--deprecate 不能与 --bootstrap、--dry-run 同用');
    return deprecate({ name: values.package, version: values.version, message: values.message }, run, sleep, fetch, list);
  }
  if (values.version !== undefined || values.message !== undefined) throw new Error('--version、--message 只用于 --deprecate');
  let batch = selectPackages(list(), values.package);
  if (plan) batch = batch.filter(({ manifest }) => plan.has(`${manifest.name}@${manifest.version}`));
  else if (!values.bootstrap && !values['dry-run']) batch = unpublished(batch, run);
  if (!values.bootstrap || values['dry-run']) batch = publishOrder(batch);
  for (const { dir, manifest } of batch) {
    const { name, version } = manifest;
    if (values['dry-run']) {
      const archive = inspect({ dir, manifest }, run);
      console.log(`${name}@${version}（${archive.files.length} 个文件）`);
      continue;
    }
    if (!values.bootstrap) {
      if (platformOf(name)) inspect({ dir, manifest }, run); // 二进制子包：没放进二进制就不能发
      publish(`${name}@${version}`, dir, run);
      continue;
    }
    await bootstrap({ dir, manifest }, run);
    await sleep(2000);
  }
  if (values.bootstrap) console.log('首发占位与配置已处理。请核对所有可信发布配置，再立即运行 gh workflow run publish.yml --repo coda-console/coda-plugins --ref main。');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
