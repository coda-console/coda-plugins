#!/usr/bin/env node
// 生成飞书插件的 lib/commands.json：固定版原生 feishu-cli（plugins/feishu/lib/install.mjs 的 VERSION）的命令表，
// 包装器靠它知道一行命令是哪个子命令、哪些参数不带值、有没有 --as、是不是只能用一种身份（lib/native-command.mjs）。
//   node scripts/feishu-commands.mjs [源码目录]   不给目录就从 GitHub 取那个版本的标签；要有 git 和 go
// 命令、别名与参数由那一版自己的 cobra 命令树导出，不解析帮助文本。没有 --as 的命令用哪种身份，看它的实现走到哪个令牌解析函数。
// 升 VERSION 时重跑一遍；test/plugins/feishu/native-command.test.mjs 核对版本一致。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../plugins/feishu/lib/install.mjs';

const OUT = fileURLToPath(new URL('../plugins/feishu/lib/commands.json', import.meta.url));
// 每条命令都有的、不带值的参数。
const COMMON = ['debug', 'h', 'help', 'yes'];
// 必须有用户令牌的解析函数；能不带用户令牌的解析函数。
const REQUIRED = ['resolveRequiredUserToken'];
const OPTIONAL = ['resolveOptionalUserToken', 'resolveFlagUserToken', 'resolveAutoUserToken', 'resolveOptionalUserTokenForDestructive', 'resolveOptionalUserTokenWithFallback', 'resolveIdentityToken'];
// 不访问飞书业务的命令组，和只打印指引的 comment delete：不分身份。
const NEUTRAL = /^(auth|completion|config|doctor|event|help|profile|schema|skills|update)( |$)|^comment delete$/;
// 收用户令牌但只以机器人执行的。
const IGNORES_USER = ['msg merge-forward'];

const DUMP = `package cmd

import (
	"encoding/json"
	"os"
	"reflect"
	"runtime"
	"testing"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

type codaCommand struct {
	Path, File string
	Line       int
	Aliases    []string
	Switches   []string
	As, Run    bool
}

func TestCodaDumpCommands(t *testing.T) {
	var out []codaCommand
	rootCmd.InitDefaultHelpCmd()
	rootCmd.InitDefaultCompletionCmd()
	var walk func(c *cobra.Command)
	walk = func(c *cobra.Command) {
		c.InitDefaultHelpFlag()
		c.InitDefaultVersionFlag()
		c.InheritedFlags()
		each := codaCommand{Path: c.CommandPath(), Aliases: c.Aliases, As: c.Flag("as") != nil, Run: c.Runnable()}
		c.Flags().VisitAll(func(f *pflag.Flag) {
			if f.NoOptDefVal == "" {
				return
			}
			each.Switches = append(each.Switches, f.Name)
			if f.Shorthand != "" {
				each.Switches = append(each.Switches, f.Shorthand)
			}
		})
		var run any
		if c.RunE != nil {
			run = c.RunE
		} else if c.Run != nil {
			run = c.Run
		}
		if run != nil {
			fn := runtime.FuncForPC(reflect.ValueOf(run).Pointer())
			each.File, each.Line = fn.FileLine(fn.Entry())
		}
		out = append(out, each)
		for _, sub := range c.Commands() {
			walk(sub)
		}
	}
	walk(rootCmd)
	text, err := json.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(os.Getenv("CODA_DUMP"), text, 0o600); err != nil {
		t.Fatal(err)
	}
}
`;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')}：${result.error?.message ?? (result.stderr || result.stdout).trim()}`);
}

const temp = mkdtempSync(join(tmpdir(), 'feishu-commands-'));
try {
  const source = process.argv[2] ?? join(temp, 'source');
  if (!process.argv[2]) run('git', ['clone', '-q', '--depth', '1', '-b', VERSION, 'https://github.com/riba2534/feishu-cli.git', source]);
  const probe = join(source, 'cmd', 'coda_dump_test.go'), dump = join(temp, 'commands.json');
  writeFileSync(probe, DUMP);
  try { run('go', ['test', './cmd', '-run', '^TestCodaDumpCommands$', '-count=1'], { cwd: source, env: { ...process.env, CODA_DUMP: dump } }); } finally { rmSync(probe, { force: true }); }

  const files = Object.fromEntries(readdirSync(join(source, 'cmd')).filter(name => name.endsWith('.go') && !name.endsWith('_test.go'))
    .map(name => [name, readFileSync(join(source, 'cmd', name), 'utf8')]));
  const functions = new Map(Object.values(files).flatMap(text => [...text.matchAll(/^func (?:\([^)]*\) )?(\w+)\([\s\S]*?^}/gm)].map(found => [found[1], found[0]])));
  // 一段代码（连同它用到的本包函数）里用到的令牌解析函数。
  const reach = (text, seen = new Set()) => new Set([...new Set(text.match(/\b\w+\b/g))].flatMap(name => {
    if (REQUIRED.includes(name) || OPTIONAL.includes(name) || name === 'rejectVCBotUserToken') return [name];
    if (!functions.has(name) || seen.has(name)) return [];
    seen.add(name);
    return [...reach(functions.get(name), seen)];
  }));
  // 从这一行开始的函数，到同一缩进的右花括号。
  const bodyAt = (file, line) => {
    const lines = files[basename(file)].split('\n').slice(line - 1), indent = /^\s*/.exec(lines[0])[0];
    return lines[0].trimEnd().endsWith('{') ? lines.slice(0, lines.findIndex((each, i) => i > 0 && each.startsWith(`${indent}}`)) + 1).join('\n') : lines[0];
  };
  const onlyOf = (path, { File, Line }) => {
    if (NEUTRAL.test(path)) return null;
    if (IGNORES_USER.includes(path)) return 'bot';
    const found = reach(bodyAt(File, Line));
    if (!found.size || found.has('rejectVCBotUserToken')) return 'bot';
    return [...found].every(name => REQUIRED.includes(name)) ? 'user' : null;
  };

  const commands = {}, aliases = {};
  for (const each of JSON.parse(readFileSync(dump, 'utf8')).sort((a, b) => a.Path < b.Path ? -1 : 1)) {
    const path = each.Path.split(' ').slice(1).join(' '), parent = path.split(' ').slice(0, -1);
    const switches = (each.Switches ?? []).filter(name => !COMMON.includes(name)).sort();
    const only = each.Run && !each.As ? onlyOf(path, each) : null;
    commands[path] = { ...(each.As ? { as: true } : {}), ...(only ? { only } : {}), ...(switches.length ? { switches } : {}) };
    for (const alias of each.Aliases ?? []) aliases[[...parent, alias].join(' ')] = path;
  }
  const lines = value => Object.entries(value).map(([name, each]) => `    ${JSON.stringify(name)}: ${JSON.stringify(each)}`).join(',\n');
  writeFileSync(OUT, `{\n  "version": ${JSON.stringify(VERSION)},\n  "switches": ${JSON.stringify(COMMON)},\n  "aliases": {\n${lines(aliases)}\n  },\n  "commands": {\n${lines(commands)}\n  }\n}\n`);
  const count = only => Object.values(commands).filter(each => each.only === only).length;
  console.log(`${VERSION}：${Object.keys(commands).length} 个命令，只能用用户身份的 ${count('user')} 个，只能用机器人身份的 ${count('bot')} 个`);
} finally { rmSync(temp, { recursive: true, force: true }); }
