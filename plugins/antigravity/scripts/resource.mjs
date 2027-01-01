#!/usr/bin/env node
// The `coda/resource@1` record of the「Antigravity」type, printed once. No login here shows no resource (the type is then offered
// under「设置 › 环境 › Antigravity」); a login with no CLI (none in CODA_TOOLS: Coda found none) is one row saying so, and the sign-in stays offered
// (it is how a machine without the CLI gets it). Shown with a login: the quota of each model group (the CLI's own read-only usage
// report, which opens no session and spends nothing) and the CLI's version. There is no cheap, reliable place for the email, so no
// account is shown. What cannot be read otherwise (a keychain that cannot be asked, a CLI that cannot say its version, a usage
// report that fails or has no quota) fails the command (exit 1, the reason on the last line of its standard error), which keeps
// the record Coda has.
import { agyTool, reading, signedIn } from './agy.mjs';
import { windows } from './quota.mjs';

// The whole reading gets 25 of the 30 seconds Coda allows, from here, so that it is printed, with the reason, rather than
// killed by Coda with nothing (agy.mjs `reading`: the version and the quota are asked what is left of it).
const deadline = Date.now() + 25_000;
const line = (text, max = 80) => [...text.replace(/\s+/g, ' ').trim()].slice(0, max).join('');
const fail = reason => { console.error(reason.replace(/\s+/g, ' ').trim()); process.exit(1); };
const problem = error => [{ name: 'Antigravity', values: [], buttons: [], error: line(error) }];
const print = (resources, installed) => console.log(JSON.stringify([{ key: 'account', spec: { type: 'account', title: 'Antigravity', resources,
  signIn: { installed, installable: true, input: 'authorizationCode',
    note: '登录保存在这台机器的系统钥匙串里，由 Antigravity CLI 自己续期；用 Google 账号确认，把授权页给的授权码贴回来。' } } }]));

const binary = agyTool();
let login;
try { login = signedIn(); } catch (error) { fail(error.message); }
if (!login) { print([], binary !== null); process.exit(0); }
if (!binary) { print(problem('这台机器上找不到 Antigravity CLI，用「···」里的「重新登录」安装'), false); process.exit(0); }
const { version, report, failure: why } = reading(binary, deadline);
if (!version) fail(`读不出 Antigravity CLI 的版本（${binary}）`);
if (why) fail(`暂时无法获取额度：${why}`);
const values = report ? windows(report) : [];
if (report && !values.length) fail('暂时无法获取额度：Antigravity CLI 没有给出额度');
// A reading lists 8 values at most: the version is always the last, after at most 7 of the quota.
print([{ name: 'Antigravity', values: [...values.slice(0, 7), { label: 'CLI 版本', value: version }], buttons: [] }], true);
