// 这台机器上怎么装浏览器：用哪个包管理器、装什么、手动装时粘贴哪条命令。全是写死的，没有来自请求的内容。
import { readFileSync } from 'node:fs';
import { located } from './launch.mjs';

// 装完大约占多少，给人看，MB：浏览器 470，中文字体 100，它要的包看机器上缺多少（全新的 Ubuntu 要 600）。
export const SIZE = 1000;
// 不问问题，也不顺手重启别的服务：Ubuntu 24.04 默认装完就重启用到旧库的服务，可能连 Coda 后端一起重启。
export const QUIET = ['DEBIAN_FRONTEND=noninteractive', 'NEEDRESTART_SUSPEND=1'];
const OWN_WAY = '请用系统自带的方式安装 Chrome 或 Chromium';
const CHROME = 'https://dl.google.com/linux/direct/google-chrome-stable_current_';

// 预演的输出里，要升级、删掉或替换掉的已有的包。dnf 是分段的清单，段里每个包另起一行、缩进一格；它替换掉谁，写在下面缩进更深的 replacing 行，哪一段都可能有。
const aptTouched = text => [...text.matchAll(/^(?:Inst (\S+) \[|Remv (\S+))/gm)].map(([, upgraded, removed]) => upgraded ?? removed);
function dnfTouched(text) {
  let on = false;
  return [...new Set(text.split('\n').flatMap(line => {
    if (/^\S/.test(line) || !line.trim()) on = /^(?:Upgrading|Downgrading|Reinstalling|Removing.*):$/.test(line);
    const replaced = line.match(/^ {2,}replacing +(\S+?)(?:\.(?:noarch|x86_64|aarch64|i686))? /)?.[1];
    return replaced ?? (on ? line.match(/^ (\S+)/)?.[1] ?? [] : []);
  }))];
}

// `refresh` 失败不要紧，用旧的清单接着试；`check` 看别的安装占没占着、上次装完没有；`dry` 预演，`rehearsed` 认出预演成了；`real` 正式装。
const MANAGERS = {
  'apt-get': { options: [], refresh: 'update', check: 'check', dry: '-s', real: ['--no-remove', '-y'], rehearsed: ({ code }) => code === 0, touched: aptTouched, fonts: 'fonts-noto-cjk',
    file: 'chrome.deb', url: `${CHROME}amd64.deb`, chromium: 'debian',
    // 机器上未必有 curl；下载的东西放在只有管理员能写的临时目录里。
    command: yes => `apt-get update && apt-get install ${yes}curl && d=$(mktemp -d) && curl -fLo $d/chrome.deb ${CHROME}amd64.deb && apt-get install ${yes}$d/chrome.deb; rm -rf "$d"` },
  // 默认会一直等别的 dnf，改成马上说，由我们来等。
  dnf: { options: ['--setopt=exit_on_lock=True'], refresh: 'makecache', dry: '--assumeno', real: ['-y'], rehearsed: ({ code, text }) => code === 0 || text.includes('Operation aborted'), touched: dnfTouched, fonts: 'google-noto-sans-cjk-ttc-fonts',
    file: 'chrome.rpm', url: `${CHROME}x86_64.rpm`, chromium: 'fedora',
    command: yes => `dnf install ${yes}${CHROME}x86_64.rpm` },
};

const release = () => { try { return /^ID="?([^"\n]*)/m.exec(readFileSync('/etc/os-release', 'utf8'))?.[1]; } catch { return ''; } };

// 能装的给 { manager, name, command(yes), … }，`command(false)` 是动手前会问的那种；不能装的给 { reason }。
export function recipe({ arch = process.arch, system = release(), has = name => located([name]).length > 0 } = {}) {
  const manager = Object.keys(MANAGERS).find(has), way = MANAGERS[manager];
  if (!way || !['x64', 'arm64'].includes(arch)) return { reason: `这台机器的系统不支持在这里安装，${OWN_WAY}` };
  // arm64 没有官方的 Chrome，只有 Debian 与 Fedora 自己的源里有 Chromium；Ubuntu 的是 snap，RHEL 一系的要加第三方源。
  if (arch === 'arm64' && system !== way.chromium) return { reason: `这台机器是 ARM 架构，系统自带的软件源里没有能直接装的浏览器，${OWN_WAY}` };
  const chrome = arch === 'x64';
  return { ...way, manager, name: chrome ? 'Google Chrome' : 'Chromium', ...!chrome && { url: null },
    command(yes = true) {
      const y = yes ? '-y ' : '', main = chrome ? way.command(y) : `${manager} ${way.refresh} && ${manager} install ${y}chromium`;
      return `sudo sh -c 'export ${QUIET.join(' ')}; ${main}; ${manager} install ${y}${way.fonts}'`;
    } };
}
