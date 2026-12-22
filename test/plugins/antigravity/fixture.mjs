// A stand-in for `agy acp` that declares the additionalDirectories capability in both spellings, as agy does (and
// `_meta.antigravity.systemPrompt.append` when FAKE_AGY_SYSTEM_PROMPT is set), and
// answers a session request with the params it received. It also keeps a mode per session like agy (default, accept-edits,
// auto, plan; anything else is -32602), and has four test-only methods: `fake/mode` has it announce a mode of its own,
// `fake/refuse` has it refuse the next mode change of a session, and `fake/permission` has it ask the client for a
// permission and answer with what comes back, `fake/updates` has it send the given session updates and then answer, and `fake/exit` has it end with the given code.
// Its models are as agy's are: `m` with low/medium/high thinking, `xh` with xhigh as well, `none` with no thinking level
// (FAKE_AGY_EXTRA_MODEL adds `extra`). `agy --version` says FAKE_AGY_VERSION (1.5.9); each native session/new is a line
// `new <cwd>` in the file FAKE_AGY_LOG, after FAKE_AGY_DELAY ms; FAKE_AGY_HOLD_CONFIG has the collection's agy (run in the catalog's directory) never answer a set_config_option; FAKE_AGY_FAIL_MODEL is a model it refuses to switch to,
// FAKE_AGY_SIGNED_OUT has session/new answer -32000, FAKE_AGY_BAD_LEVEL is a model whose thinking level it says is `ultra`,
// which is not one of the model's. Each session keeps its model and thinking level as set (a level not of its model is -32602; a
// model set anew goes back to its default level), and a set is answered with them as they now are. A `session/prompt` is answered
// `end_turn` (or its params' `stopReason`) with the model and thinking level it ran under (`config`), after it has appended the steps of
// FAKE_AGY_TURN ({file, steps, files, updates, error}) to the transcript file, and written the JSON of `files` (path -> value); an item of `updates` with a
// `method` is sent as that message of its own (a request to the client, say), and `error` answers the prompt with that JSON-RPC error. A list of
// turns is one for each prompt in order, the last for those after it; `result` is added to the answer, `hold` has the prompt wait for `session/cancel` and
// answer then (`cancelled`, unless `result` or `error` says otherwise), `exit` has agy end with that code instead of answering. FAKE_AGY_PROMPTS is a file that gains each prompt as it was sent. `agy models` lists each model and level as agy does (`<id>-<level>\t<name>`, its progress
// line on the standard error), a line `models` in FAKE_AGY_LOG_MODELS each time; FAKE_AGY_MODELS_FAIL has it fail.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { CLEAN, session } from './ids.mjs';

if (process.argv[2] === '--version') { console.log(process.env.FAKE_AGY_VERSION ?? '1.5.9'); process.exit(0); }
const MODES = ['default', 'accept-edits', 'auto', 'plan'];
const LEVELS = { m: ['low', 'medium', 'high'], xh: ['low', 'medium', 'high', 'xhigh'], none: null, ...(process.env.FAKE_AGY_EXTRA_MODEL && { extra: ['low'] }) };
if (process.argv[2] === 'models') {
  if (process.env.FAKE_AGY_LOG_MODELS) appendFileSync(process.env.FAKE_AGY_LOG_MODELS, 'models\n');
  process.stderr.write('Fetching available models...\n');
  if (process.env.FAKE_AGY_MODELS_FAIL) { process.stderr.write('Error: not signed in\n'); process.exit(1); }
  for (const [model, levels] of Object.entries(LEVELS).reverse()) for (const level of levels ?? [null]) process.stdout.write(level ? `${model}-${level}\t模型 ${model} (${level})\n` : `${model}\t模型 ${model}\n`);
  process.exit(0);
}
// `agy conversations clean --yes -- <id>` as agy 1.5.20 answers it, by the id (ids.mjs): `gone` is not found, `odd` and `mute` exit 0 without the
// confirmation line, `broken` fails with a message, `quiet` exits 3 silent, `killed` ends by SIGKILL, `slow` takes 300 ms; any other is
// deleted (as agy does for a prefix of an id, so a test of the entry sees a run of it in FAKE_AGY_CLEAN_LOG); `noisy` is not found after a line of diagnostics
// before it; `missing2` is not found with exit 2; `twice` (with FAKE_AGY_CLEAN_HOLD, a directory) writes `ready.<pid>` there and ends once `go.<pid>` is
// there (10 s at most, then it fails), whichever of the runs started first. FAKE_AGY_CLEAN_GATE (a path) holds the others until a file is there (10 s at most, then they fail); FAKE_AGY_CLEAN_FAIL fails every one. Each run is a line of its arguments in FAKE_AGY_CLEAN_LOG, and `clean` (`delete-done`
// when it ends) in FAKE_AGY_ORDER.
const note = line => { if (process.env.FAKE_AGY_ORDER) appendFileSync(process.env.FAKE_AGY_ORDER, `${line}\n`); };
if (process.argv[2] === 'conversations') {
  const args = process.argv.slice(3), id = args.at(-1);
  if (process.env.FAKE_AGY_CLEAN_LOG) appendFileSync(process.env.FAKE_AGY_CLEAN_LOG, `${args.join(' ')}\n`);
  note('clean');
  const fail = (text, code = 1) => { process.stderr.write(`${text}\n`); process.exit(code); };
  const done = () => { note('delete-done'); console.log('Deleted 1 conversation(s), reclaimed 416.0 KB.'); process.exit(0); };
  if (process.env.FAKE_AGY_CLEAN_FAIL) fail('Error: storage is locked');
  if (args.slice(0, 3).join(' ') !== 'clean --yes --') fail('Error: unexpected arguments');
  if (id === CLEAN.noisy) fail(`warning: index is rebuilding\nError: conversation "${id}" not found`);
  if (id === CLEAN.gone) fail(`Error: conversation "${id}" not found`);
  if (id === CLEAN.missing2) fail(`Error: conversation "${id}" not found`, 2);
  if (id === CLEAN.odd) { console.log('something else'); process.exit(0); }
  if (id === CLEAN.mute) process.exit(0);
  if (id === CLEAN.broken) fail('Error: storage is locked');
  if (id === CLEAN.quiet) process.exit(3);
  if (id === CLEAN.killed) process.kill(process.pid, 'SIGKILL');
  else if (id === CLEAN.slow) setTimeout(done, 300);
  else if (id === CLEAN.twice) {
    const dir = process.env.FAKE_AGY_CLEAN_HOLD;
    writeFileSync(join(dir, `ready.${process.pid}`), '');
    let waited = 0;
    const hold = setInterval(() => { if (existsSync(join(dir, `go.${process.pid}`))) { clearInterval(hold); done(); } else if ((waited += 20) > 10_000) fail('Error: hold never opened'); }, 20);
  }
  else if (process.env.FAKE_AGY_CLEAN_GATE) {
    let waited = 0;
    const gate = setInterval(() => { if (existsSync(process.env.FAKE_AGY_CLEAN_GATE)) { clearInterval(gate); done(); } else if ((waited += 20) > 10_000) fail('Error: gate never opened'); }, 20);
  } else done();
} else {
const modes = new Map();
const models = new Map();
const thoughts = new Map();
const asking = new Map();
const refusing = new Set();
const held = new Map(); // session -> the answer of the prompt that waits for session/cancel
let prompted = 0;
if (process.env.FAKE_AGY_EXIT_DELAY) process.on('SIGTERM', () => {});
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const announce = (sessionId, modeId) => { modes.set(sessionId, modeId); send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: modeId } } }); };
// The session's model and thinking level as they are now (a model set anew goes back to its default level).
const current = sessionId => {
  const model = models.get(sessionId) ?? 'm', levels = LEVELS[model];
  return { model, levels, thought: levels && (model === process.env.FAKE_AGY_BAD_LEVEL ? 'ultra' : thoughts.get(sessionId) ?? (levels.includes('medium') ? 'medium' : levels[0])) };
};
const configOptions = sessionId => {
  const { model, levels, thought } = current(sessionId);
  return [{ id: 'model', category: 'model', type: 'select', currentValue: model, options: Object.keys(LEVELS).map(value => ({ value, name: `模型 ${value} ☃` })) },
    ...(levels ? [{ id: 'thought_level', category: 'thought_level', type: 'select', currentValue: thought, options: levels.map(value => ({ value, name: value })) }] : []),
    { id: 'mode', category: 'mode', type: 'select', currentValue: modes.get(sessionId) ?? 'default', options: MODES.map(value => ({ value, name: value })) }];
};
const sessionResult = (m, sessionId) => {
  modes.set(sessionId, 'default');
  return { sessionId, received: m.params, modes: { currentModeId: 'default', availableModes: MODES.map(id => ({ id, name: id })) }, configOptions: configOptions(sessionId) };
};
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (!m.method && asking.has(m.id)) { send({ id: asking.get(m.id), result: { answered: m.result } }); asking.delete(m.id); return; }
  if (m.method === 'session/cancel' && held.has(m.params.sessionId)) { send(held.get(m.params.sessionId)); held.delete(m.params.sessionId); }
  if (!('id' in m)) return;
  const sessionId = m.params?.sessionId;
  if (m.method === 'initialize') {
    const sessionCapabilities = { list: {}, additionalDirectories: {} };
    const _meta = process.env.FAKE_AGY_SYSTEM_PROMPT ? { antigravity: { systemPrompt: { append: process.env.FAKE_AGY_SYSTEM_PROMPT === 'true' } } } : undefined;
    send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities, session_capabilities: { ...sessionCapabilities }, ..._meta && { _meta } } } });
  } else if (m.method === 'session/new') {
    if (process.env.FAKE_AGY_SIGNED_OUT) { send({ id: m.id, error: { code: -32000, message: 'Authentication required' } }); return; }
    if (process.env.FAKE_AGY_LOG) appendFileSync(process.env.FAKE_AGY_LOG, `new ${m.params.cwd}\n`);
    const sessionId = session(modes.size + 1);
    setTimeout(() => send({ id: m.id, result: sessionResult(m, sessionId) }), Number(process.env.FAKE_AGY_DELAY ?? 0));
  }
  else if (m.method === 'session/load' || m.method === 'session/resume') send({ id: m.id, result: { ...sessionResult(m, sessionId), sessionId: undefined } });
  else if (m.method === 'session/set_mode' || (m.method === 'session/set_config_option' && m.params.configId === 'mode')) {
    const modeId = m.params.modeId ?? m.params.value;
    if (refusing.delete(sessionId) || !MODES.includes(modeId)) { send({ id: m.id, error: { code: -32602, message: `invalid mode ${modeId}` } }); return; }
    if (m.method === 'session/set_mode' && process.env.FAKE_AGY_EMPTY_SET_MODE) {
      modes.set(sessionId, modeId);
      send({ id: m.id, result: {} });
      return;
    }
    announce(sessionId, modeId);
    send({ id: m.id, result: { received: m.params, ...(m.method === 'session/set_config_option' && { configOptions: configOptions(sessionId) }) } });
  } else if (m.method === 'session/set_config_option') {
    const { configId, value } = m.params;
    if (configId === 'model' && (!(value in LEVELS) || value === process.env.FAKE_AGY_FAIL_MODEL)) { send({ id: m.id, error: { code: -32602, message: `invalid model ${value}` } }); return; }
    if (process.env.FAKE_AGY_HOLD_CONFIG && process.cwd().endsWith('catalog-cwd')) return;
    if (configId === 'thought_level' && !current(sessionId).levels?.includes(value)) { send({ id: m.id, error: { code: -32602, message: `invalid thinking level ${value}` } }); return; }
    if (configId === 'model') {
      models.set(sessionId, value);
      thoughts.delete(sessionId);
    }
    if (configId === 'thought_level') thoughts.set(sessionId, value);
    send({ id: m.id, result: { configOptions: configOptions(sessionId) } });
  }
  else if (m.method === 'session/prompt') {
    let error, result;
    if (process.env.FAKE_AGY_PROMPTS) appendFileSync(process.env.FAKE_AGY_PROMPTS, `${line}\n`);
    if (process.env.FAKE_AGY_TURN) { const turns = [JSON.parse(process.env.FAKE_AGY_TURN)].flat(); const { file, steps = [], files = {}, updates = [], ...turn } = turns[Math.min(prompted++, turns.length - 1)]; ({ error, result } = turn); for (const update of updates) send(update.method ? update : { method: 'session/update', params: { sessionId, update } }); for (const step of steps) appendFileSync(file, `${JSON.stringify(step)}\n`); for (const [path, value] of Object.entries(files)) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value)); } if (turn.hold) { held.set(sessionId, { id: m.id, ...(error ? { error } : { result: { stopReason: 'cancelled', ...result } }) }); return; } if (turn.exit !== undefined) { process.stdout.write('', () => process.exit(turn.exit)); return; } }
    const { model, thought } = current(sessionId);
    send({ id: m.id, ...(error ? { error } : { result: { received: m.params, stopReason: m.params.stopReason ?? 'end_turn', config: { model, thought_level: thought }, ...result } }) });
  }
  else if (m.method === 'session/close') { note('close'); send({ id: m.id, result: {} }); }
  else if (m.method === 'fake/refuse') { refusing.add(sessionId); send({ id: m.id, result: {} }); }
  else if (m.method === 'fake/updates') { for (const update of m.params.updates) send({ method: 'session/update', params: { sessionId, update } }); send({ id: m.id, result: {} }); }
  else if (m.method === 'fake/exit') process.exit(m.params.code ?? 0);
  else if (m.method === 'fake/mode') { announce(sessionId, m.params.modeId); send({ id: m.id, result: {} }); }
  else if (m.method === 'fake/permission') { asking.set(`perm-${m.id}`, m.id); send({ id: `perm-${m.id}`, method: 'session/request_permission', params: { sessionId, toolCall: m.params.toolCall ?? { toolCallId: 't' }, options: m.params.options } }); }
  else send({ id: m.id, result: { received: m.params } });
}).on('close', () => {
  // FAKE_AGY_EXIT_DELAY: it takes that long to end once its input is closed, and does not give way to SIGTERM.
  const delay = Number(process.env.FAKE_AGY_EXIT_DELAY ?? 0);
  // FAKE_AGY_ORPHAN (a path): the collection's agy (it runs in the catalog's directory) leaves a descendant holding its pipes, as agy ends (so with
  // FAKE_AGY_EXIT_DELAY, which keeps it from SIGTERM). It writes its PID to `<path>.ready`, waits for a file at `<path>` (15 seconds at most, so it does
  // not outlive a test that never opens it), and writes `<path>.exited` as it ends.
  if (process.env.FAKE_AGY_ORPHAN && process.cwd().endsWith('catalog-cwd')) {
    const script = 'echo $$ > "$1.ready.tmp" && mv "$1.ready.tmp" "$1.ready"; i=0; while [ ! -e "$1" ] && [ "$i" -lt 150 ]; do sleep 0.1; i=$((i+1)); done; echo done > "$1.exited"';
    spawn('sh', ['-c', script, 'sh', process.env.FAKE_AGY_ORPHAN], { stdio: ['ignore', 'inherit', 'inherit'], detached: true }).unref();
  }
  setTimeout(() => { note('acp-exit'); process.exit(0); }, delay);
});
}
