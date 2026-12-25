// How the wrapper reads a command line as the native feishu-cli does (plugins/feishu/lib/native-command.mjs, with the table of its
// release, lib/commands.json) and what it does about the command's identity (lib/cli-runner.mjs): which it is told, by its own
// `--as`, and which commands are refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, resolveIdentity, run } from '../../../plugins/feishu/lib/cli-runner.mjs';
import { VERSION } from '../../../plugins/feishu/lib/install.mjs';
import { TABLE, parseNative } from '../../../plugins/feishu/lib/native-command.mjs';

test('the table is of the release that is installed, and says of its commands what their source does', () => {
  assert.equal(TABLE.version, VERSION, '升级原生 feishu-cli 后重跑 node scripts/feishu-commands.mjs');
  const { commands } = TABLE;
  for (const name of ['perm add', 'vc search', 'vc detail', 'vc recording', 'vc notes', 'vc note detail', 'vc meeting list-active', 'minutes search', 'minutes get', 'minutes download',
    'minutes apply-permission', 'drive import', 'api', 'okr cycle list', 'user info']) assert.equal(commands[name].as, true, name);
  for (const name of ['approval get', 'mail send', 'search docs', 'file quota', 'wiki space-create', 'vc note transcript']) assert.equal(commands[name].only, 'user', name);
  for (const name of ['chat create', 'msg edit', 'msg merge-forward', 'user list', 'vc bot meeting-join']) assert.equal(commands[name].only, 'bot', name);
  for (const name of ['doc create', 'doc import', 'msg send', 'doc get', 'auth status', 'comment delete']) assert.deepEqual([commands[name].as, commands[name].only], [undefined, undefined], name);
});

test('a command line is read as the native CLI reads it: the command past flags and aliases, its --as and never another flag\'s value', () => {
  const read = argv => { const { path, after, as } = parseNative(argv); return [path, after, as]; };
  assert.deepEqual(read(['drive', 'import', '--as', 'bot']), ['drive import', 2, 'bot']);
  assert.deepEqual(read(['--as', 'bot', 'perm', 'add', 'doc']), ['perm add', 4, 'bot']);
  assert.deepEqual(read(['perm', '--as=user', 'add', '--as', 'bot']), ['perm add', 3, 'bot'], 'the last one');
  assert.deepEqual(read(['-o', 'json', 'att', 'stats', 'query']), ['attendance user-stats query', 5, undefined]);
  assert.deepEqual(read(['--output', 'perm', 'drive', 'import']), ['drive import', 4, undefined]);
  assert.deepEqual(read(['api', 'GET', '/x', '--dry-run', '--as', 'bot']), ['api', 1, 'bot'], 'a switch takes no value');
  assert.deepEqual(read(['perm', '--dry-run', '--as', 'add', 'update', '--as=user', 'bot']), ['perm update', 5, 'user'], 'a command\'s word is taken out before the flags are read');
  // The text of another flag, what follows `--`, and an `--as` of a command that has none are no identity.
  assert.deepEqual(read(['drive', 'import', '--name', '--as=bot']), ['drive import', 2, undefined]);
  assert.deepEqual(read(['drive', 'import', '--name', '--as', 'bot']), ['drive import', 2, undefined]);
  assert.deepEqual(read(['perm', 'add', '--', '--as=bot']), ['perm add', 2, undefined]);
  assert.deepEqual(read(['doc', 'create', '--title', '--as=bot']), ['doc create', 2, undefined]);
  assert.deepEqual(read(['nothing', 'known']), ['', 0, undefined]);
  assert.deepEqual(read([]), ['', 0, undefined]);
  // What the native CLI takes for the bot too; `auto`, nothing or a word it refuses is left to it.
  for (const [as, identity] of [['bot', 'bot'], [' Bot', 'bot'], ['tenant', 'bot'], ['app', 'bot'], ['USER', 'user'], ['auto', undefined], ['', undefined], ['x', undefined]])
    assert.equal(resolveIdentity(parseNative(['api', 'GET', '/x', `--as=${as}`]), {}), identity, as);
  assert.equal(resolveIdentity(parseNative(['doc', 'create', '--title', '--as=bot']), { CODA_FEISHU_IDENTITY: 'user' }), 'user');
});

test('a command that shows a token is refused wherever the native CLI would find it', () => {
  for (const argv of [['--as', 'bot', 'auth', 'token'], ['--as=bot', 'auth', 'token'], ['--bind-legacy-app', 'x', 'auth', 'token'], ['--name', 'x', 'config', 'get', 'app_secret'], ['--name', 'x', 'profile', 'ls']])
    assert.equal(classify(argv).kind, 'blocked', argv.join(' '));
  assert.equal(classify(['doc', 'create', '--title', 'auth token']).kind, 'lease');
});

// `run` over a native CLI that writes down its arguments and whether it got a user's token; `own` is the account's default identity.
async function machine(t, own) {
  const dir = await mkdtemp(join(tmpdir(), 'coda-feishu-native-')), out = join(dir, 'out');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'bin'));
  await writeFile(join(dir, 'bin', 'feishu-cli'), '#!/bin/sh\n{ echo "${FEISHU_USER_ACCESS_TOKEN-none}"; for arg in "$@"; do echo "$arg"; done; } > "$FAKE_OUT"\n');
  await chmod(join(dir, 'bin', 'feishu-cli'), 0o755);
  return async (argv, chosen) => {
    const said = [], asked = [];
    const { code } = await run(argv, { env: { CODA_PLUGIN_STATE: dir, CODA_PLUGIN_SETTINGS: '{}', TMPDIR: dir, FAKE_OUT: out, ...(chosen ? { CODA_FEISHU_IDENTITY: chosen } : {}) },
      stdout: { write() {} }, stderr: { write: text => said.push(text) }, request: async (_state, { identity = own }) => {
        asked.push(identity);
        return { identity, appId: 'a', appSecret: 's', baseUrl: 'https://open.feishu.cn', ...(identity === 'user' ? { accessToken: 'token' } : {}) };
      } });
    const [token, ...args] = code === 0 ? (await readFile(out, 'utf8')).trimEnd().split('\n') : [];
    return { code, token, args: args.join(' '), stderr: said.join(''), asked };
  };
}

test('the identity chosen is told to a command that has an --as, whatever its own default; one that says it itself, or has none, is left as it is', async t => {
  const user = await machine(t, 'user'), bot = await machine(t, 'bot');
  const ran = async (at, line, chosen) => { const { code, token, args, stderr } = await at(line.split(' '), chosen); assert.equal(code, 0, stderr); return [token, args]; };
  assert.deepEqual(await ran(user, 'perm add d --perm view', 'user'), ['token', 'perm add --as=user d --perm view'], 'its own default is the bot, whatever token it gets');
  assert.deepEqual(await ran(user, 'vc search --query x', 'bot'), ['none', 'vc search --as=bot --query x'], 'its own default is the user');
  assert.deepEqual(await ran(bot, '-o json minutes get m'), ['none', '-o json minutes get --as=bot m'], 'an account that runs as its bot');
  assert.deepEqual(await ran(bot, 'perm add d', 'user'), ['token', 'perm add --as=user d']);
  assert.deepEqual(await ran(user, 'perm add d'), ['token', 'perm add d'], 'an account that runs as its user: the native defaults, as before');
  assert.deepEqual(await ran(user, 'perm add d --as bot', 'user'), ['none', 'perm add d --as bot']);
  assert.deepEqual(await ran(user, 'perm add d --as auto'), ['token', 'perm add d --as auto'], 'left to the native CLI, which takes the user whose token it has');
  assert.deepEqual(await ran(user, 'perm add d --as auto', 'bot'), ['none', 'perm add d --as auto'], 'auto with no user\'s token is the bot');
  assert.deepEqual(await ran(user, 'doc create --title --as=bot'), ['token', 'doc create --title --as=bot'], 'a title is no identity');
  assert.deepEqual(await ran(user, 'doc create --title x', 'bot'), ['none', 'doc create --title x']);
});

test('a command that can only be the other identity is refused and not run; the native CLI\'s own way is left to an account that runs as its user', async t => {
  const user = await machine(t, 'user'), bot = await machine(t, 'bot');
  const mail = await user(['mail', 'send'], 'bot');
  assert.equal(mail.code, 1); assert.match(mail.stderr, /mail send 只能用用户身份.*CODA_FEISHU_IDENTITY=user/); assert.deepEqual(mail.asked, [], 'no lease is asked for');
  const own = await bot(['approval', 'tasks', 'query']);
  assert.equal(own.code, 1); assert.match(own.stderr, /approval task query 只能用用户身份/);
  assert.equal((await bot(['mail', 'send'], 'user')).token, 'token');
  const chat = await user(['chat', 'create'], 'user');
  assert.equal(chat.code, 1); assert.match(chat.stderr, /chat create 只能用机器人身份.*CODA_FEISHU_IDENTITY=bot/);
  assert.equal((await user(['chat', 'create'])).code, 0); assert.equal((await user(['chat', 'create'], 'bot')).token, 'none');
});
