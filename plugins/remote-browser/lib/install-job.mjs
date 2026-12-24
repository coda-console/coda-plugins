// 装浏览器的那个进程：node install-job.mjs <目录>。它脱离插件宿主自己跑，插件停用、升级、后端重启都不打断它；
// 做到哪一步、结果怎样写进目录里的 status.json，包管理器的原始输出在 log。装完由插件试开，成了才算装好。
import { closeSync, createWriteStream, existsSync, fstatSync, openSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { QUIET, recipe } from './recipe.mjs';

const MB = 1024 * 1024;
const PAUSE = 3000, WAITS = 20;   // 别的安装占着时，隔多久再试、整个过程一共试几次
const STALL = 30_000;             // 下载这么久没有新数据算断了
// 各处要有多少空着，MB：浏览器在 /opt，别的包在 /usr，下载的包先放 /var，安装包放自己的目录；在同一块磁盘上的加起来。
const NEEDS = { '/opt': 500, '/usr': 900, '/var': 500 }, PACKAGE = 200;
const BUSY = /\block(?:ed)?\b/i, UNREACHABLE = /Failed to (?:fetch|download)|Could not resolve|Cannot download/i, UNFINISHED = /dpkg was interrupted/;

export const statusFile = dir => join(dir, 'status.json');
export function readStatus(dir) { try { return JSON.parse(readFileSync(statusFile(dir), 'utf8')); } catch { return null; } }
export function writeStatus(dir, status) {
  const file = statusFile(dir);
  writeFileSync(`${file}.new`, JSON.stringify(status), { mode: 0o600 });
  renameSync(`${file}.new`, file);
}
// 下载到一半的安装包。
export const sweep = dir => { for (const name of ['chrome.deb', 'chrome.rpm']) rmSync(join(dir, name), { force: true }); };

// 没装成：`command` 是人可以自己粘贴执行的。
class Refused extends Error {
  constructor(message, command) { super(message); this.command = command; }
}
const space = path => {
  const at = existsSync(path) ? path : '/', { bavail, bsize } = statfsSync(at);
  return { disk: statSync(at).dev, free: bavail * bsize / MB };
};
const size = mb => mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`;

function roomy(dir, look) {
  const disks = new Map();
  for (const [path, need] of [...Object.entries(NEEDS), [dir, PACKAGE]]) {
    const { disk, free } = look(path), kept = disks.get(disk) ?? { path, free, need: 0 };
    kept.need += need;
    disks.set(disk, kept);
  }
  const short = [...disks.values()].find(({ free, need }) => free < need);
  if (short) throw new Refused(`磁盘空间不够：${short.path} 所在的磁盘需要 ${size(short.need)}，还剩 ${size(short.free)}`);
}

async function download(url, file, { get, told }) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), STALL);
  try {
    // 不要压缩着传：压了的话 content-length 不是文件的大小，核对不了收没收全。
    const answer = await get(url, { signal: stop.signal, headers: { 'accept-encoding': 'identity' } });
    if (!answer.ok) throw new Error(`回了 ${answer.status}`);
    const total = Number(answer.headers.get('content-length'));
    let got = 0;
    await pipeline(answer.body, async function* (chunks) {
      for await (const chunk of chunks) {
        timer.refresh();
        got += chunk.length;
        if (total) told(Math.floor(got / total * 100));
        yield chunk;
      }
    }, createWriteStream(file, { mode: 0o600 }));
    if (total && got !== total) throw new Error(`只收到 ${got} / ${total} 字节`);
  } catch (error) {
    console.error(error);
    throw new Refused('安装包没有下载完，请检查这台机器的网络后再试');
  } finally { clearTimeout(timer); }
}

// 整个过程；没装成抛出 Refused。`way` 是 recipe() 给的；`run(命令)` 回答 { code, text }；`told(进度)`：{ step, percent? }。
async function install({ way, dir, root, run, told, look = space, get = fetch, pause = sleep }) {
  // 没有时限：装到一半不能掐断。
  const once = (...args) => run([...root ? [] : ['sudo', '-n'], 'env', ...QUIET, 'LC_ALL=C', way.manager, ...way.options, ...args]);
  // 是不是别的安装占着；占着的等一会儿再回答。
  let waits = 0;
  const busy = async ({ code, text }) => {
    if (code === 0 || !BUSY.test(text)) return false;
    if (waits++ === WAITS) throw new Refused('这台机器正在安装别的软件，等它装完再试');
    await pause(PAUSE);
    return true;
  };
  const admin = async (...args) => {
    let done;
    do done = await once(...args); while (await busy(done));
    return done;
  };
  const refused = ({ text }, otherwise, command = way.command()) => UNFINISHED.test(text) ? new Refused('这台机器上次安装软件时中断了。可以在那台机器上执行下面的命令，做完它再点「重试安装」。', 'sudo dpkg --configure -a')
    : UNREACHABLE.test(text) ? new Refused('连不上系统的软件源，请检查这台机器的网络后再试') : new Refused(otherwise, command);
  const add = async what => {
    let done;
    // 别的安装装到一半，apt 的预演照样会成；等它放开，机器上的包可能已经变了，所以从预演重来。
    do {
      const rehearsal = await admin('install', way.dry, what);
      if (!way.rehearsed(rehearsal)) throw refused(rehearsal, '系统的软件源里凑不齐浏览器需要的软件包。可以在那台机器上执行下面的命令自己装，装好后点「重试安装」。');
      const touched = way.touched(rehearsal.text);
      if (touched.length) throw new Refused(`安装会升级或删掉已有的软件包（${touched.slice(0, 3).join('、')}${touched.length > 3 ? ` 等 ${touched.length} 个` : ''}），所以没有装。可以在那台机器上执行下面的命令，它会先列出来问你。`, way.command(false));
      done = await once('install', ...way.real, what);
    } while (await busy(done));
    if (done.code !== 0) throw refused(done, '软件包没有装上。可以在那台机器上执行下面的命令自己装，装好后点「重试安装」。');
  };

  try {
    told({ step: 'check' });
    sweep(dir);
    roomy(dir, look);
    await admin(way.refresh);
    if (way.check) {
      const checked = await admin(way.check);
      if (checked.code !== 0) throw refused(checked, '这台机器有软件包没装好，现在装不了别的。可以在那台机器上执行下面的命令，修好它们再点「重试安装」。', 'sudo apt-get --fix-broken install');
    }
    let what = 'chromium';
    if (way.url) {
      let last = 0;
      what = join(dir, way.file);
      told({ step: 'download', percent: 0 });
      await download(way.url, what, { get, told: percent => { if (percent !== last) told({ step: 'download', percent: last = percent }); } });
    }
    told({ step: 'install' });
    await add(what);
    // 字体装不上不耽误浏览器。
    const { code, text } = await run(['fc-list', ':lang=zh', 'file']);
    if (code !== 0 || !text.trim()) await add(way.fonts).catch(error => console.error(`中文字体没有装上：${error.message}`));
  } finally { sweep(dir); }
}

// 输出直接进文件，不经管道：这个进程万一没了，包管理器也不会因为没人读而中断。
const runner = log => args => new Promise(resolve => {
  writeSync(log, `$ ${args.join(' ')}\n`);
  const from = fstatSync(log).size, end = (code, text = '') => resolve({ code, text: text || readFileSync(LOG).subarray(from).toString() });
  spawn(args[0], args.slice(1), { cwd: '/', stdio: ['ignore', log, log] }).once('error', error => end(-1, error.message)).once('close', code => end(code));
});

// 做完整件事，步骤与结果写进目录里；最后一步 try 由插件接着做。
export async function work(dir, given) {
  const told = now => writeStatus(dir, { state: 'running', pid: process.pid, ...now });
  try {
    await install({ dir, told, ...given });
    told({ step: 'try' });
  } catch (error) {
    console.error(error);
    writeStatus(dir, { state: 'failed', reason: error instanceof Refused ? error.message : '安装没有完成', command: error.command });
  }
}

const [, script, dir] = process.argv, LOG = dir && join(dir, 'log');
if (script === fileURLToPath(import.meta.url)) {
  rmSync(LOG, { force: true });
  const log = openSync(LOG, 'a', 0o600);
  console.error = (...said) => writeSync(log, `${said.map(each => each?.stack ?? each).join(' ')}\n`);
  const working = work(dir, { way: recipe(), root: process.getuid() === 0, run: runner(log) });
  // 起它的 shell 等着这一端关上：关上就说明已经脱离、也写下了第一笔。
  closeSync(1);
  await working;
}
