import { GitProvider } from './lib/provider.mjs';
let provider;
export async function activate(coda) {
  provider = new GitProvider(coda);
  try { await provider.start(); } catch (error) {
    await provider.stop().catch(failure => console.error(`[git] 启动失败后的回收出错：${failure?.message ?? failure}`));
    throw error;
  }
}
export async function deactivate() {
  const current = provider;
  provider = null;
  await current?.stop();
}
