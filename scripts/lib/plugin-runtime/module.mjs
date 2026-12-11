import { fileURLToPath } from 'node:url';
import { bindTools } from './environment.mjs';
import { lastLine } from './process.mjs';

const RUNNER = fileURLToPath(new URL('./module-runner.mjs', import.meta.url));

export async function checkModule(context, workspace, say, timeoutMs = 10_000) {
  const { dir, manifest, settings, processes } = context;
  if (!manifest.main) return say.fail('module.load', '插件清单没有 main');
  await bindTools(context, workspace);
  const child = processes.spawn(process.execPath, [RUNNER], {
    cwd: workspace.cwd, env: workspace.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '', step = 'load', timer;
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  try {
    await new Promise(resolve => {
      const finish = message => {
        if (message) say.fail(`module.${step}`, message);
        clearTimeout(timer);
        resolve();
      };
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(`${step} 超时（${timeoutMs / 1000} 秒）`), timeoutMs);
      };
      child.on('message', message => {
        if (message.done) finish();
        else if (message.step) { step = message.step; arm(); }
        else say[message.status](message.rule, message.message);
      });
      child.once('error', error => finish(`${step} 没有完成：${error.message}`));
      child.once('exit', (code, signal) => finish(`${step} 提前退出（${signal ?? code}）${stderr.trim() ? `：${lastLine(stderr)}` : ''}`));
      child.send({ dir, manifest, settings }, () => {});
      arm();
    });
  } finally {
    child.removeAllListeners('message');
    child.removeAllListeners('exit');
    await processes.stop(child);
    child.stderr.destroy();
    if (child.connected) child.disconnect();
  }
}
