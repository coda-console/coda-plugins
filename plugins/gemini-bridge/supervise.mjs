import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const entry = fileURLToPath(new URL('./scripts/gateway.mjs', import.meta.url));

// 普通插件子进程跟随宿主换代。退出后重新申请监听；端口冲突时不接管现有进程。
export function supervise(coda, record) {
  let stopped = false, child, timer, prefix, revision, starting;
  let delay = 1000;
  async function run() {
    try {
      child = await coda.spawn(process.execPath, [entry]);
      child.stdin.end();
      child.stderr.resume();
      if (stopped) child.kill();
      const output = createInterface({ input: child.stdout });
      let first = true;
      output.on('line', line => {
        if (first) {
          first = false;
          const [path, loaded] = line.split(' ');
          if (!stopped && /^\/[a-f0-9-]{36}$/.test(path)) {
            prefix = path;
            revision = loaded;
            delay = 1000;
          }
          return;
        }
        // 网关被终止时可能只留下半行。记录出错不能波及正在服务的请求。
        try {
          const event = JSON.parse(line);
          record?.(event.turn, event);
        } catch {}
      });
      await child.exited;
      output.close();
    } catch {
      console.error('无法启动 Gemini 网页桥，请检查插件准备状态');
    } finally {
      child = prefix = revision = undefined;
      if (!stopped) {
        timer = setTimeout(() => { starting = run(); }, delay);
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }
  starting = run();
  return {
    get prefix() { return prefix; },
    get revision() { return revision; },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      child?.kill();
      await starting;
    },
  };
}
