// The Magpie plugin's operation `names` of `magpie/models@1` and the one record it is asked of, run as Coda runs them from the manifest,
// from a copy of the plugin whose model services point at a gateway the test stands in, with a magpie command and settings of its own
// in a home directory of its own: nothing of the machine's Magpie is read.
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { barePath, manifest, pluginEnv, run } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { NO_MAGPIE } from '../../../plugins/magpie/scripts/setup.mjs';

const SECRET = 'sk-this-is-not-to-be-read';
// `magpie group show group/<id>` as Magpie prints it (see the fixtures).
const group = (id, members) => `  ${id}  group/${id}\n  routing   order\n  stays     off\n  models    ${members.map((member, i) => `${i + 1} ${member}  Some · Model`).join('\n            ')}\n`;
const GROUPS = {
  same: group('same', ['opencode-go/deepseek-v4.1-flash', 'workbuddy/deepseek-v4.1-flash:fast', 'auto/deepseek-v4.1-flash']),
  differ: group('differ', ['opencode-go/deepseek-v4.1-flash', 'workbuddy/deepseek-v4.1-pro']),
  free: group('free', ['opencode-zen/deepseek-v4.1-flash-free', 'opencode-go/deepseek-v4.1-flash:free', 'workbuddy/deepseek-v4.1-flash']),
  declared: group('declared', ['rig/opencode-go/deepseek-v4.1-flash', 'workbuddy/deepseek-v4.1-flash']),
  patterns: readFileSync(new URL('../../fixtures/magpie/group-show-rules-patterns.txt', import.meta.url), 'utf8').replace('group/t1', 'group/patterns'),
};
const IDS = ['group/same', 'group/differ', 'group/free', 'group/declared', 'group/patterns', 'group/gone', 'auto/deepseek-v4.1-flash', 'opencode-go/deepseek-v4.1-flash', 'opencode-go/deepseek-v4.1-flash-free', 'opencode-zen/deepseek-v4.1-flash-free', 'workbuddy/deepseek-v4.1-flash'];
// What `coda resources list <api>` and `explain <ref>` say of the model services: this machine's Magpie ones, another machine's, another plugin's.
const U = n => `00000000-0000-4000-8000-00000000000${n}`;
const SERVICES = {
  'openai-completions': [[U(1), 'magpie/openai', '本机', 'Magpie · OpenAI Chat'], [U(2), 'cliproxy/cliproxy', '本机', 'CLIProxy'], [U(3), 'magpie/openai', 'macmini2，上次同步 2026-11-25 23:13', 'Magpie · OpenAI Chat'],
    [U(6), 'cliproxy/other', '本机', 'Magpie · OpenAI Chat']],   // another plugin's, however it is titled: its `ref` says
  'openai-responses': [[U(4), 'magpie/responses', '本机', 'Magpie · OpenAI Responses']],
  'anthropic-messages': [[U(5), 'magpie/anthropic', '本机', 'Magpie · Anthropic']],
};
const LOCAL = [U(1), U(4), U(5)].map((uuid, i) => `coda://${['openai-completions', 'openai-responses', 'anthropic-messages'][i]}/${uuid}`);

// The plugin and the machine it runs on: the gateway's model list (`answer`: none, nothing listens; `hang`: it never answers), the
// settings Magpie keeps, the magpie command Coda hands over (`binary`: false for none; either way another one, which is not to be
// run, is in ~/.local/bin and on the PATH) and what it is asked, `coda` and what it says of the services. Runs `file` of the plugin once. `slow`: `magpie group show` never ends, after
// the gateway's model list has been read, which the reading's 8 seconds (a signal of the test's) end. `written`: the plugin setting
// `magpie.modelNames` as Coda gives it to the command (`CODA_PLUGIN_SETTINGS`).
async function ran(t, { answer = { data: IDS.map(id => ({ id })) }, settings = {}, binary = true, slow = false, written, file = 'scripts/names.mjs', refOf = (api, uuid) => `coda://${api}/${uuid}` } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'coda-magpie-names-')), gate = join(home, 'gate'), asked = join(home, 'asked');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let address = '127.0.0.1:9';
  if (answer) {
    const server = createServer((req, res) => {
      if (req.url !== '/v1/models') { res.statusCode = 404; res.end(); return; }
      if (answer.hang) { writeFileSync(gate, ''); return; }
      res.end(JSON.stringify(answer));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    address = `127.0.0.1:${server.address().port}`;
  }
  const copy = join(home, 'plugin'), preload = join(home, 'preload.mjs'), bin = join(home, 'bin');
  cpSync(pluginDir('magpie'), copy, { recursive: true });
  const changed = manifest('magpie');
  for (const provider of changed.contributes.modelProviders) provider.url = provider.url.replace('127.0.0.1:3425', address);
  writeFileSync(join(copy, 'package.json'), JSON.stringify(changed));
  mkdirSync(join(home, '.config/magpie'), { recursive: true });
  writeFileSync(join(home, '.config/magpie/settings.json'), JSON.stringify({ theme: 'dark', apiKey: SECRET, ...settings }));
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(home, 'tools'), { recursive: true });
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  for (const decoy of [join(home, '.local/bin/magpie'), join(bin, 'magpie')])
    writeFileSync(decoy, `#!/bin/sh\necho '["decoy"]' >> '${asked}'\n`, { mode: 0o755 });
  if (binary) {
    writeFileSync(join(home, 'tools/magpie'), `#!${process.execPath}
import { appendFileSync, writeFileSync } from 'node:fs';
const [command, verb, id, ...rest] = process.argv.slice(2), groups = ${JSON.stringify(GROUPS)};
appendFileSync(${JSON.stringify(asked)}, JSON.stringify([command, verb, id, rest.length, process.env.MAGPIE_NO_ACCOUNTS]) + '\\n');
if (${JSON.stringify(slow)}) { writeFileSync(${JSON.stringify(gate)}, ''); setInterval(() => {}, 1000); } else {
  const name = String(id).replace('group/', '');
  if (command !== 'group' || verb !== 'show' || !Object.hasOwn(groups, name)) { console.error('magpie: no group ' + id); process.exit(1); }
  process.stdout.write(groups[name]);
}
`);
    chmodSync(join(home, 'tools/magpie'), 0o755);
  }
  writeFileSync(join(bin, 'coda'), `#!${process.execPath}
const [command, verb, target] = process.argv.slice(2), services = ${JSON.stringify(SERVICES)}, refOf = ${refOf};
if (command !== 'resources') process.exit(2);
if (verb === 'list') {
  const rows = services[target] ?? [];
  console.log(target + '（' + target + '）\\n' + rows.map(([uuid, , source, title]) => '  ' + refOf(target, uuid) + '  ' + title + ' · ' + source).join('\\n'));
} else {
  const row = Object.entries(services).flatMap(([kind, rows]) => rows.filter(([uuid]) => refOf(kind, uuid) === target))[0];
  if (!row) { console.error('这台找不到 ' + target); process.exit(1); }
  console.log('Title：x\\n字段：\\n  name  models/s-x\\n  ref  ' + row[1] + '\\n  title  Title\\n来源：' + row[2]);
}
`);
  chmodSync(join(bin, 'coda'), 0o755);
  // The reading's 8 seconds are a signal of the test's: it ends once the gateway has the request in hand, or magpie has (the file `gate`).
  writeFileSync(preload, `import { existsSync } from 'node:fs';
const timeout = AbortSignal.timeout, budget = new AbortController();
AbortSignal.timeout = ms => ms === 8_000 ? budget.signal : timeout.call(AbortSignal, ms);
setInterval(() => { if (existsSync(process.env.TEST_GATE)) budget.abort(new DOMException('', 'TimeoutError')); }, 10).unref();
`);
  const env = { ...pluginEnv('magpie', { CODA_NODE: process.execPath }), CODA_PLUGIN_PATH: copy, ...(binary ? { CODA_TOOLS: JSON.stringify({ magpie: join(home, 'tools/magpie') }) } : {}), CODA_PLUGIN_SETTINGS: JSON.stringify(written === undefined ? {} : { 'magpie.modelNames': written }), HOME: home, PATH: await barePath(home, bin), TEST_GATE: gate, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
  const result = await run(join(copy, file), env);
  return { ...result, asked: existsSync(asked) ? readFileSync(asked, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [] };
}

test('the manifest defines the protocol, a safe query of it run by a command, and its one record', () => {
  const { contributes } = manifest('magpie');
  const protocol = contributes.protocols.find(one => one.name === 'magpie/models@1');
  assert.equal(protocol.operations.names.safe, true);
  assert.deepEqual(protocol.capabilities.read.operations, ['names']);
  assert.equal(protocol.capabilities.read.read, true);
  assert.deepEqual(protocol.capabilities.read.audiences, { plugin: {} });
  assert.deepEqual(contributes.protocolImplementations.find(one => one.kind === 'magpie/models@1'), { kind: 'magpie/models@1', commands: { names: 'scripts/names.mjs' } });
  assert.deepEqual(contributes.records.find(one => one.kind === 'magpie/models@1'), { kind: 'magpie/models@1', command: 'scripts/models.mjs' });
  assert.equal(manifest('token-board').optionalUses['magpie/models@1'][0], 'read');
});

test('the record is one per machine', async t => {
  const { code, stdout } = await ran(t, { file: 'scripts/models.mjs' });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout), [{ key: 'local', spec: { version: 1 } }]);
});

test('names: by the gateway\'s models, the user\'s declarations and the members of the groups made by hand, read-only and without a key', async t => {
  const settings = { modelSameAs: { 'rig/opencode-go/deepseek-v4.1-flash': 'deepseek-v4.1-flash' } };
  const { code, stdout, stderr, asked } = await ran(t, { settings });
  assert.equal(code, 0, stderr);
  const { names, normalized } = JSON.parse(stdout);
  assert.equal(normalized, true, 'the names are final: token-board does not take -free off them again');
  assert.deepEqual(names, {
    'auto/deepseek-v4.1-flash': 'deepseek-v4.1-flash', 'opencode-go/deepseek-v4.1-flash': 'deepseek-v4.1-flash', 'opencode-go/deepseek-v4.1-flash-free': 'deepseek-v4.1-flash',
    'opencode-zen/deepseek-v4.1-flash-free': 'deepseek-v4.1-flash', 'group/free': 'deepseek-v4.1-flash',
    'workbuddy/deepseek-v4.1-flash': 'deepseek-v4.1-flash', 'group/same': 'deepseek-v4.1-flash', 'group/declared': 'deepseek-v4.1-flash', 'rig/opencode-go/deepseek-v4.1-flash': 'deepseek-v4.1-flash' });
  for (const id of ['group/differ', 'group/patterns', 'group/gone']) assert.equal(names[id], undefined, `${id} stays its own: members of different models, a pattern that matches nothing, no output`);
  assert.ok(!stdout.includes(SECRET) && !stderr.includes(SECRET));
  // Only `magpie group show group/<id>` for each group, with the agents' sign-ins unread.
  assert.deepEqual(asked.map(([command, verb, id]) => [command, verb, id]).sort(), ['declared', 'differ', 'free', 'gone', 'patterns', 'same'].map(id => ['group', 'show', `group/${id}`]));
  assert.ok(asked.every(([, , , rest, accounts]) => rest === 0 && accounts === '1'));
});

test('the services are this machine\'s own of this plugin\'s, by the `ref` Coda says and where it is held: none of another machine\'s Magpie or another plugin\'s', async t => {
  const { code, stdout, stderr } = await ran(t);
  assert.equal(code, 0, stderr);
  assert.deepEqual(JSON.parse(stdout).services.sort(), [...LOCAL].sort());
});

test('the services listed by their new addresses are the same ones, given by the interface asked for and the `ref` as before', async t => {
  const { code, stdout, stderr } = await ran(t, { refOf: (api, uuid) => 'coda://coda.model/source/' + uuid });
  assert.equal(code, 0, stderr);
  assert.deepEqual(JSON.parse(stdout).services.sort(), [...LOCAL].sort());
});

test('a listed reference of another type or interface, or with parameters, is none of the services', async t => {
  for (const refOf of [(api, uuid) => 'coda://coda.model/receiver/' + uuid, (api, uuid) => 'coda://coda.model/source/' + uuid + '?model=x', (api, uuid) => 'coda://' + api + '/' + uuid + '?model=x',
    (api, uuid) => 'coda://alice.model/source/' + uuid, (api, uuid) => 'coda://gemini-generate/' + uuid]) {
    const { code, stdout, stderr } = await ran(t, { refOf });
    assert.equal(code, 0, stderr);
    assert.deepEqual(JSON.parse(stdout).services, [], String(refOf));
  }
});

test('without a declaration, a peer\'s model is what follows its first provider: its group does not merge', async t => {
  const { names } = JSON.parse((await ran(t)).stdout);
  assert.equal(names['group/declared'], undefined);
  assert.equal(names['rig/opencode-go/deepseek-v4.1-flash'], undefined, 'not listed by the gateway nor declared: not asked for');
});

test('no magpie handed over: none other is run, standard error says where to repair it, and what needs no group is still named', async t => {
  const { code, stdout, stderr, asked } = await ran(t, { binary: false });
  assert.equal(code, 0);
  assert.equal(stderr.trim(), NO_MAGPIE);
  assert.deepEqual(asked, []);
  const { names, services } = JSON.parse(stdout);
  assert.equal(names['opencode-go/deepseek-v4.1-flash'], 'deepseek-v4.1-flash');
  assert.equal(names['auto/deepseek-v4.1-flash'], 'deepseek-v4.1-flash');
  assert.equal(Object.keys(names).some(id => id.startsWith('group/')), false);
  assert.equal(services.length, 3);
});

test('a gateway that does not answer, answers what is not a model list or never answers: no names, not an error, and the services asked apart', async t => {
  for (const answer of [null, { data: 'no' }, { hang: true }]) {
    const { code, stdout, stderr } = await ran(t, { answer });
    assert.equal(code, 0, stderr);
    const { names, services } = JSON.parse(stdout);
    assert.deepEqual(names, {}, JSON.stringify(answer));
    // The test's 8 seconds end as the gateway has the request: the services, asked beside it, may or may not have been had.
    if (!answer?.hang) assert.deepEqual(services.sort(), [...LOCAL].sort(), JSON.stringify(answer));
  }
});

test('one reading has one deadline: a command that does not end by it makes the names none, not what was read before', async t => {
  const { code, stdout, stderr } = await ran(t, { slow: true });
  assert.equal(code, 0, stderr);
  assert.deepEqual(JSON.parse(stdout).names, {});
});

test('settings that cannot be read declare nothing', async t => {
  const { code, stdout } = await ran(t, { settings: { modelSameAs: 'nope' } });
  assert.equal(code, 0);
  assert.equal(JSON.parse(stdout).names['group/declared'], undefined);
  assert.equal(JSON.parse(stdout).names['group/same'], 'deepseek-v4.1-flash');
});

test('what the user wrote (magpie.modelNames) is over the rules: written, over the rules\' own, none for its own name, bad entries ignored', async t => {
  const written = {
    'group/differ': 'deepseek-v4.1-flash',                                       // the rules gave none
    'group/free': 'group/free', 'opencode-zen/deepseek-v4.1-flash-free': 'opencode-zen/deepseek-v4.1-flash-free',   // its own name: not merged (a free copy the user keeps apart stays in the result)
    'group/same': 'my-flash', 'opencode-go/deepseek-v4.1-flash': 'my-flash',   // the rules gave another
    'auto/deepseek-v4.1-flash': 'auto/deepseek-v4.1-flash',                    // its own name: not merged, whatever the rules gave
    'group/not-listed': 'deepseek-v4.1-flash',                                 // not in the gateway's list: still written
    'group/empty': '', 'group/number': 5, 'group/long': 'x'.repeat(201), '': 'x',
  };
  const { code, stdout, stderr } = await ran(t, { written });
  assert.equal(code, 0, stderr);
  const { names, services } = JSON.parse(stdout);
  assert.deepEqual(names, {
    'group/differ': 'deepseek-v4.1-flash', 'group/same': 'my-flash', 'opencode-go/deepseek-v4.1-flash': 'my-flash', 'group/not-listed': 'deepseek-v4.1-flash',
    'opencode-go/deepseek-v4.1-flash-free': 'deepseek-v4.1-flash', 'workbuddy/deepseek-v4.1-flash': 'deepseek-v4.1-flash',
    'opencode-zen/deepseek-v4.1-flash-free': 'opencode-zen/deepseek-v4.1-flash-free' });
  assert.equal(Object.hasOwn(names, 'group/free'), false, 'written as its own name: not merged');
  assert.equal(names['opencode-zen/deepseek-v4.1-flash-free'], 'opencode-zen/deepseek-v4.1-flash-free', 'a free-tier ID written as its own name stays, as final: token-board does not take -free off it');
  assert.deepEqual(services.sort(), [...LOCAL].sort());
});

test('without Magpie (no gateway, none that answers in time, no command) what the user wrote is still given, with the services', async t => {
  const written = { 'group/ds-flash': 'deepseek-v4.1-flash', 'group/off': 'group/off' };
  for (const options of [{ answer: null }, { answer: { hang: true } }, { slow: true }, { binary: false, answer: null }]) {
    const { code, stdout, stderr } = await ran(t, { written, ...options });
    assert.equal(code, 0, stderr);
    const { names, services } = JSON.parse(stdout);
    assert.equal(names['group/ds-flash'], 'deepseek-v4.1-flash', JSON.stringify(options));
    assert.equal(Object.hasOwn(names, 'group/off'), false);
    if (!options.slow && !options.answer?.hang) assert.deepEqual(services.sort(), [...LOCAL].sort());
  }
});

test('a setting that is not a table of texts writes nothing', async t => {
  for (const written of ['nope', 5, null, []]) {
    const { code, stdout, stderr } = await ran(t, { written });
    assert.equal(code, 0, stderr);
    assert.equal(JSON.parse(stdout).names['group/same'], 'deepseek-v4.1-flash', JSON.stringify(written));
    assert.equal(Object.hasOwn(JSON.parse(stdout).names, '0'), false);
  }
});
