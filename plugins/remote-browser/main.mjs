// 远程浏览器的插件入口：随后端启动，写资源行与自己的记录，登记两个入口：给机主的服务 page，给好友的流 page。浏览器有人连上才开。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Launcher } from './lib/launch.mjs';
import { friend, Remote } from './lib/remote.mjs';
import { BROWSER, resourceSpec, KEY, RESOURCE } from './lib/resource.mjs';

let running = null, stop = () => {};

export async function activate(coda, { platform = process.platform, ...options } = {}) {
  coda.views.register('browser', { open() {} });
  if (platform !== 'linux') {
    await coda.serve('page', () => Response.json({ error: { code: 'unsupported', message: '远程浏览器只能开在 Linux 机器上' } }, { status: 503 }));
    return;
  }

  let settings = await coda.settings.get();
  const setting = (name, otherwise) => settings[`remote-browser.${name}`] ?? otherwise;
  const file = person => join(coda.plugin.state, person ? `pages-${person}.json` : 'pages.json');
  const launcher = new Launcher(coda, () => ({ path: setting('path', '').trim(), memory: setting('memoryLimit', 0) }), options);
  const remote = running = new Remote({
    launcher,
    pages: {
      load(person) { try { return JSON.parse(readFileSync(file(person), 'utf8')); } catch { return {}; } },
      save(person, pages) { writeFileSync(file(person), JSON.stringify(pages), { mode: 0o600 }); },
    },
    idleMinutes: () => setting('idleMinutes', 10),
    changed: () => publish(),
  });

  // 资源行：状态一变就写；写着「多久」的每分钟看一次，字没变不写。
  let written = null;
  const publish = () => {
    const spec = resourceSpec(remote.status, remote.problem), text = JSON.stringify(spec);
    if (text === written) return;
    written = text;
    coda.put({ kind: RESOURCE, key: KEY }, { spec }).catch(error => { written = null; console.error(`远程浏览器：资源行没有写成：${error.message}`); });
  };
  const minutely = setInterval(publish, 60_000);
  const check = () => launcher.check().then(() => { remote.problem = null; }, error => { remote.problem = error.message; }).then(publish);
  const watching = coda.settings.onChange(next => {
    const path = setting('path', '');
    settings = next;
    remote.rearm();
    if (setting('path', '') !== path && remote.status.state === 'free') check();
  });
  stop = () => { clearInterval(minutely); watching.dispose(); };

  await coda.serve('page', (request, context) => remote.handle(request, context));
  await coda.stream(BROWSER, 'page', (request, context) => remote.handle(request, context, friend), { ended: who => remote.ended(who) });
  await coda.put({ kind: BROWSER, key: 'local' }, { spec: { name: '远程浏览器' } });
  publish();
  check();
}
export async function deactivate() {
  stop();
  await running?.close();
  running = null;
}
