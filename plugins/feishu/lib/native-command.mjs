// A command line as the native feishu-cli of the fixed release (lib/install.mjs) reads it: which of its commands it is and what its
// `--as` says, by that release's own table of commands (lib/commands.json, made by scripts/feishu-commands.mjs of this
// repository). Read as its parsers (cobra, pflag) do: a flag takes the next argument as its value unless it is one of the
// command's `switches` or carries `=`, so that the text of another flag (`--title --as=bot`) is never taken for a flag.
import { readFileSync } from 'node:fs';

export const TABLE = JSON.parse(readFileSync(new URL('./commands.json', import.meta.url), 'utf8'));
const common = new Set(TABLE.switches);
const switchesOf = path => { const { switches = [] } = TABLE.commands[path]; return name => common.has(name) || switches.includes(name); };
const child = (path, word) => {
  const name = path ? `${path} ${word}` : word, known = Object.hasOwn(TABLE.aliases, name) ? TABLE.aliases[name] : name;
  return Object.hasOwn(TABLE.commands, known) ? known : null;
};

// What `argv[i]`, which begins with `-` and is not `--`, sets under `isSwitch`: `{ name, value, next }`, `next` the index after it and its
// value; no `value` for a switch or when the line ends first.
function flagAt(argv, i, isSwitch) {
  const arg = argv[i], at = arg.indexOf('=');
  if (arg.startsWith('--')) {
    if (at > 0) return { name: arg.slice(2, at), value: arg.slice(at + 1), next: i + 1 };
    return isSwitch(arg.slice(2)) ? { name: arg.slice(2), next: i + 1 } : { name: arg.slice(2), value: argv[i + 1], next: i + 2 };
  }
  // Short flags, several in one: up to the first that takes a value, which is what is left of the argument or the next one.
  for (let at = 1; at < arg.length; at++)
    if (!isSwitch(arg[at])) return { name: arg[at], ...(at + 1 < arg.length ? { value: arg.slice(at + 1).replace(/^=/, ''), next: i + 1 } : { value: argv[i + 1], next: i + 2 }) };
  return { name: arg.at(-1), next: i + 1 };
}

// `{ path, after, command, as }`: the command's canonical path ('' for the program itself), the index in `argv` just after its last
// word, its entry in the table (`as`: it has an `--as`; `only`: `user` or `bot`, the one identity it can run as; `switches`), and
// the value of its `--as`, undefined when none is written or it has none.
export function parseNative(argv) {
  let path = '', after = 0;
  // The line without the command's words, which cobra takes out as it finds them, each with its index in `argv`.
  const rest = argv.map((arg, index) => ({ arg, index }));
  for (;;) {
    // The command of the next level: the first argument that is neither a flag nor a flag's value.
    const args = rest.map(each => each.arg), isSwitch = switchesOf(path);
    let i = 0;
    while (i < args.length && args[i] !== '--' && (args[i] === '' || args[i].startsWith('-')))
      // Looking for it, cobra takes the next argument for a value after one short flag only, not after several in one.
      i = args[i].startsWith('--') || args[i].length === 2 ? flagAt(args, i, isSwitch).next : i + 1;
    const next = i < args.length && args[i] !== '--' ? child(path, args[i]) : null;
    if (next === null) break;
    path = next;
    after = rest.splice(i, 1)[0].index + 1;
  }
  const command = TABLE.commands[path], args = rest.map(each => each.arg), isSwitch = switchesOf(path);
  let as;
  if (command.as) for (let i = 0; i < args.length && args[i] !== '--';) {
    if (!args[i].startsWith('-') || args[i] === '-') { i++; continue; }
    const { name, value, next } = flagAt(args, i, isSwitch);
    if (name === 'as' && value !== undefined) as = value;
    i = next;
  }
  return { path, after, command, as };
}
